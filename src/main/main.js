'use strict';

const path = require('path');
const fs = require('fs');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  shell,
  dialog,
  nativeTheme,
  powerSaveBlocker,
} = require('electron');

const paths = require('./paths');
const locator = require('./locator');
const mcpConfig = require('./mcpConfig');
const codeSessions = require('./codeSessions');
const coworkVm = require('./coworkVm');
const diskUsage = require('./diskUsage');
const guard = require('./guard');
const icon = require('./icon');
const tokenUsage = require('./tokenUsage');
const { Store, COLORS } = require('./store');
const { Launcher } = require('./launcher');

let store = null;
let launcher = null;
let mainWindow = null;
let tray = null;
let statusTimer = null;
let refreshTimer = null;
let lastPushed = null;
let lastTraySignature = null;

// How often the process list is read. It costs a process spawn - a cheap `ps`
// on macOS, a PowerShell start on Windows - so it runs at full rate only while
// the window is there to show the result, and just often enough to keep the
// tray menu's running markers believable otherwise.
const REFRESH_VISIBLE_MS = 5000;
const REFRESH_HIDDEN_MS = 30000;
const DISK_USAGE_TTL_MS = 5 * 60 * 1000;

// How long a profile that was asked to quit is given to be gone. Claude with
// work in hand takes several seconds to close, and its Cowork VM is a system
// process that follows a few seconds after that.
const QUIT_WAIT_MS = 20000;
const VM_STOP_WAIT_MS = 15000;

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
}

// ------------------------------------------------------------------ window

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }

  mainWindow = new BrowserWindow({
    width: 760,
    height: 640,
    minWidth: 560,
    minHeight: 460,
    show: false,
    title: 'Claudify',
    icon: process.platform === 'win32' ? icon.appImage() : undefined,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1a1917' : '#faf9f7',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  // Coming back to the window should not mean looking at figures up to half a
  // minute old while the slow clock comes round.
  mainWindow.on('show', () => scheduleRefresh(0));
  mainWindow.on('restore', () => scheduleRefresh(0));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Never let the app navigate itself somewhere else, and send any external
  // link to the real browser instead of opening a window inside Claudify.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  return mainWindow;
}

// -------------------------------------------------------------------- tray

function buildTrayMenu() {
  const profiles = store.allProfiles();
  const items = [];

  if (profiles.length === 0) {
    items.push({ label: 'No profiles yet', enabled: false });
  } else {
    for (const profile of profiles) {
      const running = launcher.isRunning(profile.id);
      items.push({
        label: running ? `${profile.name}  ●` : profile.name,
        click: async () => {
          if (launcher.isRunning(profile.id)) launcher.focus(profile.id);
          else await launcher.launch(profile.id);
          pushState();
        },
      });
    }
  }

  items.push({ type: 'separator' });
  items.push({ label: 'Open Claudify', click: () => createWindow() });
  items.push({ type: 'separator' });
  items.push({ label: 'Quit Claudify', click: () => app.quit() });

  return Menu.buildFromTemplate(items);
}

function createTray() {
  try {
    tray = new Tray(icon.trayImage());
    tray.setToolTip('Claudify');
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', () => {
      if (process.platform === 'win32') createWindow();
    });
  } catch {
    tray = null; // A missing tray is not worth failing the app over.
  }
}

// ------------------------------------------------------------------- state

/** Claude's own Cowork VM setting, per profile: 'on', 'off' or 'unknown'. */
function coworkVmStates() {
  const states = {};
  for (const profile of store.allProfiles()) {
    try {
      states[profile.id] = coworkVm.read(profileDirectory(profile.id));
    } catch {
      states[profile.id] = 'unknown';
    }
  }
  return states;
}

function currentState() {
  const status = launcher.status();
  return {
    platform: process.platform,
    colors: COLORS,
    profiles: store.allProfiles(),
    running: status.running,
    unverified: status.unverified,
    usage: status.usage || {},
    coworkVm: coworkVmStates(),
    installation: status.installation,
    claudePathOverride: store.settings.claudePath || null,
    dataPath: paths.profilesRoot(),
    loadError: store.loadError || null,
  };
}

// Sends state to the window and rebuilds the tray menu, but only when either
// actually changed. This is called on a short timer so that an instance
// quitting shows up promptly; nearly every one of those ticks has nothing to
// report, and rebuilding a menu the user may have open is not free of
// side-effects.
function pushState() {
  const next = currentState();

  if (mainWindow && !mainWindow.isDestroyed()) {
    const serialised = JSON.stringify(next);
    if (serialised !== lastPushed) {
      lastPushed = serialised;
      mainWindow.webContents.send('state', next);
    }
  }

  if (tray) {
    const signature = JSON.stringify(
      next.profiles.map((profile) => [profile.id, profile.name, Boolean(next.running[profile.id])])
    );
    if (signature !== lastTraySignature) {
      lastTraySignature = signature;
      try {
        tray.setContextMenu(buildTrayMenu());
      } catch {
        /* ignore */
      }
    }
  }
}

function windowIsVisible() {
  return Boolean(
    mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      !mainWindow.isMinimized()
  );
}

function scheduleRefresh(delay) {
  if (!launcher) return;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    await launcher.refresh();
    pushState();
    scheduleRefresh(windowIsVisible() ? REFRESH_VISIBLE_MS : REFRESH_HIDDEN_MS);
  }, delay);
}

// ------------------------------------------------------------- validation

// Every id the UI sends is checked here before it reaches the filesystem. The
// UI does only send ids it was given - but a path built from an unchecked id
// is a path anywhere on disk, and the promises Claudify makes about what it
// will and will not touch should not depend on the UI staying well behaved.

function knownProfile(id) {
  const profile = typeof id === 'string' ? store.get(id) : null;
  if (!profile) throw new Error('That profile no longer exists.');
  return profile;
}

/** A profile Claudify created - so never the existing Claude install. */
function ownedProfile(id) {
  if (paths.isMain(id)) {
    throw new Error(
      'That is your existing Claude install, not a profile Claudify created.'
    );
  }
  const profile = knownProfile(id);
  guard.validateDataDirectory(paths.dataDirectory(profile.id));
  return profile;
}

/** Where a profile's data lives, checked: the main install, or inside ours. */
function profileDirectory(id) {
  knownProfile(id);
  return paths.isMain(id)
    ? paths.mainClaudeDirectory()
    : guard.validateDataDirectory(paths.dataDirectory(id));
}

/**
 * Refuses unless the profile is fully stopped - including its Cowork VM, which
 * is a system process that can outlive the window that started it and keeps
 * the disk image open. Reads the process list first, so the answer is current
 * rather than up to thirty seconds old.
 */
async function assertStopped(id, what) {
  await launcher.refresh();
  const name = knownProfile(id).name;
  if (launcher.isRunning(id)) throw new Error(`Quit ${name} first. ${what}`);
  if (launcher.hasVirtualMachine(id)) {
    throw new Error(`${name}'s Cowork VM is still shutting down. Try again in a moment.`);
  }
}

/**
 * Quits a profile and holds the caller until it is really stopped, VM
 * included - then applies the same rule as assertStopped, so a Claude that
 * would not close ("you still have work running") ends in a message rather
 * than in a write underneath it.
 */
async function quitAndAssertStopped(id, what) {
  await launcher.quitAndWait(id, QUIT_WAIT_MS);

  // The VM is a system process that goes a few seconds after the app does.
  // Only that is waited for: a Claude that is itself still there after being
  // given its time is not going to go, and is reported at once.
  const deadline = Date.now() + VM_STOP_WAIT_MS;
  for (;;) {
    await launcher.refresh();
    if (launcher.isRunning(id) || !launcher.hasVirtualMachine(id)) break;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (launcher.isRunning(id)) {
    throw new Error(
      `${knownProfile(id).name} did not close when asked, so nothing was changed. Quit it yourself, then try again.`
    );
  }
  await assertStopped(id, what);
}

// ------------------------------------------------------------- token usage

const usage = { scanning: false, progress: null, summary: null, error: null, updatedAt: null };
let lastUsageSend = 0;

// The index is a few hundred thousand entries. It is kept while the Usage tab
// is being looked at, so that the once-a-minute refresh does not reload it from
// disk each time, and let go a few minutes after the last request.
let usageIndex = null;
let usageIndexTimer = null;
const USAGE_INDEX_IDLE_MS = 5 * 60 * 1000;

function holdUsageIndex(index) {
  usageIndex = index;
  if (usageIndexTimer) clearTimeout(usageIndexTimer);
  usageIndexTimer = setTimeout(() => {
    usageIndex = null;
    usageIndexTimer = null;
  }, USAGE_INDEX_IDLE_MS);
  usageIndexTimer.unref?.();
}

function usageSnapshot() {
  return { ...usage };
}

function sendUsage({ throttle = false } = {}) {
  if (throttle && Date.now() - lastUsageSend < 250) return;
  lastUsageSend = Date.now();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('usage', usageSnapshot());
  }
}

// Brings the usage index up to date in the background and tells the window
// when there is something new. The first run reads the whole transcript store,
// which takes about a minute on a large one; after that it is the appended
// bytes only, and usually nothing at all.
async function refreshUsage() {
  if (usage.scanning) return;
  usage.scanning = true;
  usage.error = null;
  sendUsage();

  // macOS naps an app whose window is not in front, and a napping app reads
  // files at a fraction of the speed. The first index is a minute of work that
  // people will switch away from; without this it took five.
  const awake = powerSaveBlocker.start('prevent-app-suspension');
  try {
    const index = await tokenUsage.refreshIndex({
      root: codeSessions.projectsRoot(),
      indexFile: paths.usageIndexFile(),
      index: usageIndex,
      onProgress: (done, total) => {
        usage.progress = { done, total };
        sendUsage({ throttle: true });
      },
    });
    holdUsageIndex(index);
    // Totals only move when the index did - or slowly, as the clock carries
    // old usage out of the 7 and 30 day windows.
    const stale = !usage.updatedAt || Date.now() - usage.updatedAt > 15 * 60 * 1000;
    if (index.changed || !usage.summary || stale) {
      const { sessions } = await codeSessions.listSessions(store.allProfiles());
      usage.summary = tokenUsage.summarise(
        index.entries,
        Date.now(),
        codeSessions.projectLabels(sessions)
      );
      usage.updatedAt = Date.now();
    }
  } catch (error) {
    usage.error = error.message || String(error);
  } finally {
    powerSaveBlocker.stop(awake);
    usage.scanning = false;
    usage.progress = null;
    sendUsage();
  }
}

// -------------------------------------------------------------- disk usage

const diskUsageCache = new Map(); // profileId -> { at, value, pending }

function measureProfile(id, { fresh = false } = {}) {
  const hit = diskUsageCache.get(id);
  if (hit && hit.pending) return hit.pending;
  if (hit && !fresh && Date.now() - hit.at < DISK_USAGE_TTL_MS) return hit.value;

  const pending = diskUsage.measure(paths.dataDirectory(id)).then((value) => {
    diskUsageCache.set(id, { at: Date.now(), value });
    return value;
  });
  diskUsageCache.set(id, { ...(hit || {}), pending });
  return pending;
}

/**
 * Moves a stopped profile's Cowork VM image to the Trash, leaving the disk
 * its sessions wrote to. What counts as "the image" is Claude's own rule, in
 * diskUsage.vmClearable.
 */
async function moveVmImageToTrash(id, directory) {
  if ((await diskUsage.vmClearable(directory)).length === 0) {
    return { movedBytes: 0, usage: await measureProfile(id) };
  }

  const before = await measureProfile(id, { fresh: true });
  const holding = await diskUsage.gatherVmImage(directory);
  if (holding) await shell.trashItem(holding);
  const after = await measureProfile(id, { fresh: true });
  return {
    movedBytes: Math.max(0, before.totalBytes - after.totalBytes),
    usage: after,
  };
}

// -------------------------------------------------------------------- IPC

function registerIPC() {
  // A handler that throws should reach the UI as a message it can show, not as
  // a rejected promise every call site would have to guard against.
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        return await fn(event, ...args);
      } catch (error) {
        return { ok: false, error: error.message || String(error) };
      }
    });
  };

  handle('state:get', () => currentState());

  handle('profile:add', (_event, payload) => {
    const options = payload || {};
    // Checked before the profile is created, so a bad source cannot leave a
    // half-made profile behind.
    if (options.copyMcpFrom) knownProfile(options.copyMcpFrom);
    const profile = store.add(options);

    // A brand-new profile starts with no MCP servers, because Claude reads them
    // from inside the user-data directory. Copying them across on creation is
    // what makes a new profile feel like signing in as another account rather
    // than starting from nothing.
    let mcp = null;
    if (options.copyMcpFrom) {
      mcp = mcpConfig.copyInto(profile.id, options.copyMcpFrom);
    }

    pushState();
    return { ok: true, profile, mcp };
  });

  // Claude Code transcripts live in ~/.claude/projects, outside the user-data
  // directory, so every profile already sees the same store. Listing is
  // read-only; handing one to a profile goes through Claude's own deep link.
  handle('sessions:list', () => codeSessions.listSessions(store.allProfiles()));

  // One of the two things Claudify edits in place inside Claude's own storage
  // (the other is the Cowork VM setting, below): clearing an archive flag.
  // Refused while that profile runs, and confined to its session folder.
  handle('sessions:unarchive', (_event, payload) => {
    const { file, profileId } = payload || {};
    knownProfile(profileId);
    const result = codeSessions.unarchive(file, {
      profileId,
      profileRunning: launcher.isRunning(profileId),
    });
    pushState();
    return result;
  });

  handle('sessions:open', async (_event, payload) => {
    const { profileId, sessionId } = payload || {};
    knownProfile(profileId);
    const result = await launcher.openSession(profileId, sessionId);
    pushState();
    return result;
  });

  handle('mcp:sources', (_event, excludeProfileId) =>
    mcpConfig.listSources(store.list(), excludeProfileId)
  );

  handle('mcp:copy', (_event, payload) => {
    const { profileId, sourceId } = payload || {};
    ownedProfile(profileId);
    knownProfile(sourceId);
    const result = mcpConfig.copyInto(profileId, sourceId);
    pushState();
    return result;
  });

  handle('profile:update', (_event, payload) => {
    const { id, name, color } = payload || {};
    knownProfile(id);
    store.update(id, { name, color });
    pushState();
    return { ok: true };
  });

  handle('profile:remove', async (_event, id) => {
    await launcher.quitAndWait(id);
    const result = await store.remove(id);
    diskUsageCache.delete(id);
    pushState();
    return result;
  });

  handle('profile:launch', async (_event, id) => {
    const result = await launcher.launch(id);
    pushState();
    return result;
  });

  handle('profile:focus', (_event, id) => launcher.focus(id));

  handle('profile:quit', (_event, id) => {
    const result = launcher.quit(id);
    pushState();
    return result;
  });

  handle('profile:reveal', (_event, id) => {
    knownProfile(id);
    const dir = paths.dataDirectory(id);
    fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
    return { ok: true };
  });

  // Each profile has its own claude_desktop_config.json, because Claude reads
  // it from inside the user-data directory. Create an empty one on demand so
  // there is always something to open.
  handle('profile:openMcpConfig', (_event, id) => {
    knownProfile(id);
    const dir = paths.dataDirectory(id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'claude_desktop_config.json');
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, '{\n  "mcpServers": {}\n}\n', 'utf8');
    }
    shell.openPath(file);
    return { ok: true };
  });

  // Measuring walks tens of thousands of files, so it is asynchronous, shared
  // between concurrent callers, and remembered for a few minutes.
  handle('profile:usage', (_event, payload) => {
    const { id, fresh } = payload || {};
    knownProfile(id);
    return measureProfile(id, { fresh: Boolean(fresh) });
  });

  // Moves a stopped profile's Chromium caches to the Trash. Only ever the
  // fixed list of cache folders, and to the Trash rather than deleted - the
  // same rule as removing a profile.
  handle('profile:clearCache', async (_event, id) => {
    const directory = profileDirectory(id);
    await assertStopped(id, 'Claude is using its cache.');
    const before = await measureProfile(id, { fresh: true });
    for (const cache of await diskUsage.cacheDirectories(directory)) {
      await shell.trashItem(cache);
    }
    const after = await measureProfile(id, { fresh: true });
    return {
      ok: true,
      movedBytes: Math.max(0, before.totalBytes - after.totalBytes),
      usage: after,
    };
  });

  // Moves what is left of a stopped profile's Cowork VM image to the Trash.
  // Refused while the VM is on. Claude treats a missing image as something to
  // repair: the folder still holds what tells it this profile uses the VM, so
  // the next start downloads all of it again, and clearing it has cost a
  // 12 GB download to free nothing for longer than the profile stayed closed.
  handle('profile:clearVm', async (_event, id) => {
    const directory = profileDirectory(id);
    const profile = knownProfile(id);
    if (coworkVm.read(directory) !== 'off') {
      throw new Error(
        `Turn off the Cowork VM for ${profile.name} first. While it is on, Claude downloads the image again the next time the profile opens.`
      );
    }
    await assertStopped(id, 'Claude may still be removing the image itself.');
    return { ok: true, ...(await moveVmImageToTrash(id, directory)) };
  });

  // Turns Claude's Cowork VM off, or back on, for one profile - the main
  // install included, because that is where the other copy of the image is.
  // It is Claude's own setting (see coworkVm.js), written only while that
  // profile is closed: Claude reads it at startup and saves over it while it
  // runs. `quit` is the window saying the person was told the profile is open
  // and agreed to have it closed; without it a running profile is refused.
  //
  // Off also moves the image to the Trash. With the setting off Claude would
  // delete most of it at its next start anyway, and the reason for asking is
  // to have the space back now.
  handle('profile:setCoworkVm', async (_event, payload) => {
    const { id, enabled, quit } = payload || {};
    const on = enabled === true;
    const directory = profileDirectory(id);
    const profile = knownProfile(id);
    const why = 'Claude reads this setting when it starts, and saves over it while it runs.';

    if (quit === true) await quitAndAssertStopped(id, why);
    else await assertStopped(id, why);

    const written = coworkVm.set(directory, on);
    if (!written.ok) {
      throw new Error(`The Cowork VM setting for ${profile.name} was not changed. ${written.error}`);
    }

    let cleared = { movedBytes: 0, usage: null };
    let clearError = null;
    if (!on) {
      try {
        cleared = await moveVmImageToTrash(id, directory);
      } catch (error) {
        clearError = error.message || String(error);
      }
    }

    pushState();
    return {
      ok: true,
      enabled: on,
      changed: written.changed,
      movedBytes: cleared.movedBytes,
      clearError,
      usage: cleared.usage || (await measureProfile(id)),
    };
  });

  // Makes a profile the main Claude install by swapping the two data folders.
  // See Store.swapWithMain for what that means and why it is safe.
  handle('profile:makeMain', async (_event, id) => {
    ownedProfile(id);
    await assertStopped(paths.MAIN_ID, 'Both have to be closed to trade places.');
    await assertStopped(id, 'Both have to be closed to trade places.');

    const result = store.swapWithMain(id);
    diskUsageCache.delete(id);
    diskUsageCache.delete(paths.MAIN_ID);
    pushState();
    return result;
  });

  // Answers at once with whatever is known and starts bringing it up to date;
  // the window hears about the result on the 'usage' channel.
  handle('usage:get', () => {
    refreshUsage();
    return usageSnapshot();
  });

  handle('settings:chooseClaude', async () => {
    const isMac = process.platform === 'darwin';
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Locate Claude Desktop',
      defaultPath: isMac ? '/Applications' : process.env.LOCALAPPDATA,
      properties: ['openFile'],
      filters: isMac
        ? [{ name: 'Applications', extensions: ['app'] }]
        : [{ name: 'Programs', extensions: ['exe'] }],
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };

    const chosen = result.filePaths[0];
    if (!locator.inspect(chosen)) {
      return {
        ok: false,
        error: 'That does not look like a launchable Claude Desktop.',
      };
    }
    store.setClaudePath(chosen);
    launcher.refreshInstallation();
    pushState();
    return { ok: true };
  });

  handle('settings:clearClaude', () => {
    store.setClaudePath(null);
    launcher.refreshInstallation();
    pushState();
    return { ok: true };
  });

  handle('settings:recheck', () => {
    launcher.refreshInstallation();
    pushState();
    return { ok: true };
  });

  handle('settings:revealRoot', () => {
    paths.ensureDirectories();
    shell.openPath(paths.profilesRoot());
    return { ok: true };
  });
}

// ------------------------------------------------------------- lifecycle

app.on('second-instance', () => createWindow());

app.whenReady().then(async () => {
  store = new Store();
  launcher = new Launcher(store);

  registerIPC();
  createWindow();
  createTray();

  await launcher.refresh();
  pushState();

  // Noticing that an instance has exited costs nothing - it is a signal-0 to a
  // known pid - so that runs on a short timer, and pushState drops the tick
  // when nothing changed. Reading the process list is the expensive part and
  // keeps its own, slower, visibility-aware clock.
  statusTimer = setInterval(pushState, 2500);
  scheduleRefresh(REFRESH_VISIBLE_MS);

  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(
        nativeTheme.shouldUseDarkColors ? '#1a1917' : '#faf9f7'
      );
    }
  });

  app.on('activate', () => createWindow());
});

app.on('window-all-closed', () => {
  // Claudify keeps living in the tray / menu bar so profiles stay one click
  // away, matching how launchers behave on both platforms.
  if (process.platform !== 'darwin' && !tray) app.quit();
});

app.on('before-quit', () => {
  if (statusTimer) clearInterval(statusTimer);
  if (refreshTimer) clearTimeout(refreshTimer);
});
