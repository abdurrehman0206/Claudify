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
} = require('electron');

const paths = require('./paths');
const locator = require('./locator');
const mcpConfig = require('./mcpConfig');
const codeSessions = require('./codeSessions');
const diskUsage = require('./diskUsage');
const guard = require('./guard');
const icon = require('./icon');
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

function currentState() {
  const status = launcher.status();
  return {
    platform: process.platform,
    colors: COLORS,
    profiles: store.allProfiles(),
    running: status.running,
    unverified: status.unverified,
    usage: status.usage || {},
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

  // The one write into Claude's own storage: clearing an archive flag.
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

  // Moves a stopped profile's Chromium caches to the Trash. Only ever a
  // profile Claudify created, only ever the fixed list of cache folders, and
  // to the Trash rather than deleted - the same rule as removing a profile.
  handle('profile:clearCache', async (_event, id) => {
    ownedProfile(id);
    if (launcher.isRunning(id)) {
      return { ok: false, error: 'Quit that profile first. Claude is using its cache.' };
    }

    const directory = guard.validateDataDirectory(paths.dataDirectory(id));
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
