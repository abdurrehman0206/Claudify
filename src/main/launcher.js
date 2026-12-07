'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const paths = require('./paths');
const guard = require('./guard');
const locator = require('./locator');
const codeSessions = require('./codeSessions');
const mcpConfig = require('./mcpConfig');
const processes = require('./processes');

const { USER_DATA_FLAG } = processes;
const VERIFY_DELAY_MS = 20000;
const OPEN_TIMEOUT_MS = 8000;
const PID_POLL_ATTEMPTS = 24;
const PID_POLL_INTERVAL_MS = 250;

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve) => {
    // A full process listing with command lines runs well past Node's 1 MB
    // default, and overflowing it fails the call rather than truncating.
    const defaults = { timeout: 8000, maxBuffer: 64 * 1024 * 1024 };
    execFile(file, args, { ...defaults, ...options }, (error, stdout) => {
      resolve(error ? '' : String(stdout || ''));
    });
  });
}

class Launcher {
  constructor(store) {
    this.store = store;
    this.running = new Map(); // profileId -> { pid, startedAt }
    this.unverified = new Set(); // profileId
    this.installation = null;
    this.usage = {};
    this.refreshing = null;
    this.vmOwners = new Map(); // VM host pid -> profile id, or null for someone else's
    this.refreshInstallation();
  }

  refreshInstallation() {
    this.installation = locator.locate(this.store.settings.claudePath);
    return this.installation;
  }

  // Drops entries whose process has exited. Covers instances Claudify launched
  // and ones it adopted, uniformly.
  reconcile() {
    for (const [id, entry] of this.running) {
      if (!isAlive(entry.pid)) {
        this.running.delete(id);
        this.unverified.delete(id);
      }
    }
  }

  status() {
    this.reconcile();
    const running = {};
    for (const [id, entry] of this.running) running[id] = entry;
    return {
      installation: this.installation,
      running,
      unverified: [...this.unverified],
      usage: this.usage,
    };
  }

  isRunning(id) {
    const entry = this.running.get(id);
    return Boolean(entry && isAlive(entry.pid));
  }

  async launch(id) {
    const profile = this.store.get(id);
    if (!profile) return { ok: false, error: 'That profile no longer exists.' };

    if (!this.installation) {
      return {
        ok: false,
        error: 'Claude Desktop was not found. Choose its location in Settings.',
      };
    }

    if (this.isRunning(id)) {
      this.focus(id);
      return { ok: true, alreadyRunning: true };
    }

    const isMain = paths.isMain(id);

    try {
      // The main profile is the Claude you already had, so it launches with no
      // --user-data-dir at all: that is what makes it the same instance and the
      // same signed-in account you were already using, rather than a new one.
      let dataDir = null;
      const args = [];
      if (!isMain) {
        dataDir = guard.validateDataDirectory(paths.dataDirectory(id));
        fs.mkdirSync(dataDir, { recursive: true });
        args.push(`${USER_DATA_FLAG}${dataDir}`);
      }
      guard.validateArguments(args);

      const launchedAt = Date.now();
      const started = await this.startInstance(args, dataDir);
      if (!started.ok) return started;

      this.running.set(id, { pid: started.pid, startedAt: launchedAt });
      this.unverified.delete(id);
      this.store.markLaunched(id);
      // Only Claudify-managed profiles need the isolation check; the main
      // profile is the default directory by definition.
      if (!isMain) this.scheduleVerification(id, dataDir, launchedAt);

      return { ok: true, pid: started.pid };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  /**
   * Starts one instance and returns the pid of the process that owns `dataDir`
   * (null being the default directory, which is the main profile).
   *
   * On macOS the launch goes through LaunchServices rather than spawning Claude
   * as a child of Claudify. macOS decides privacy access - Documents, Desktop,
   * Downloads, Full Disk Access - against a process's *responsible* process,
   * which a child inherits from whoever spawned it. Spawning Claude directly
   * therefore had every instance Claudify launched asking for file access under
   * Claudify's identity instead of Claude's, and Claudify holds no such grants:
   * a Claude Code session under ~/Documents failed with "macOS blocked Claude
   * Code from reading this folder". An app opened through LaunchServices is
   * responsible for itself, so it gets Claude's own signature and Claude's own
   * grants, exactly as launching from the Dock does.
   *
   * `--args` still delivers --user-data-dir verbatim, so profile isolation is
   * unchanged. What is lost is the pid - `open` reports its own, not the app's -
   * so the instance is found afterwards the way adopt() finds one, by the
   * directory it was pointed at.
   */
  async startInstance(args, dataDir) {
    const bundle = this.macBundlePath();
    if (bundle) {
      const failure = await this.runOpen(bundle, args);
      if (failure) return { ok: false, error: failure };

      // A second launch for a directory that already has an instance hits
      // Electron's single-instance lock: the process it started forwards its
      // argv and exits, so the pid found here is the instance that survived.
      // That also makes a relaunch after a lost pid self-healing rather than a
      // way to end up with two windows on one profile.
      const pid = await this.findInstancePid(dataDir);
      if (!pid) return { ok: false, error: 'Claude Desktop did not start.' };
      return { ok: true, pid };
    }

    // Windows, and any macOS install that is not a bundle: spawn the executable
    // directly so the launched process gets the switch verbatim. Electron's
    // single-instance lock lives inside the user-data directory, so a different
    // directory means a genuinely independent instance rather than a second
    // window of the running one.
    const child = spawn(this.installation.executable, args, {
      detached: true,
      stdio: 'ignore',
      env: guard.cleanEnvironment(),
      windowsHide: false,
    });
    child.on('error', () => {});
    child.unref();

    if (!child.pid) return { ok: false, error: 'Claude Desktop did not start.' };
    return { ok: true, pid: child.pid };
  }

  /**
   * The .app for LaunchServices to open, or null when there is none to use -
   * every non-macOS install, and a macOS one pointed at a loose executable.
   */
  macBundlePath() {
    if (process.platform !== 'darwin' || !this.installation) return null;

    const bundle = this.installation.displayPath || '';
    if (bundle.endsWith('.app')) return bundle;

    // Settings accepts an executable as well as a bundle. When the executable
    // is the one inside a bundle, the bundle is still what `open` needs.
    const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`;
    const index = (this.installation.executable || '').indexOf(marker);
    if (index === -1) return null;
    const root = this.installation.executable.slice(0, index);
    return root.endsWith('.app') ? root : null;
  }

  /**
   * Runs `open`; resolves to an error message, or null once it launched.
   *
   * The environment goes to `open` itself, not to Claude: LaunchServices starts
   * the app from the login session's environment, so nothing of Claudify's own
   * Electron runtime can reach it in the first place.
   */
  runOpen(bundle, args) {
    const openArgs = ['-n', '-a', bundle];
    if (args.length) openArgs.push('--args', ...args);

    return new Promise((resolve) => {
      execFile(
        '/usr/bin/open',
        openArgs,
        { timeout: OPEN_TIMEOUT_MS, env: guard.cleanEnvironment() },
        (error, _stdout, stderr) => {
          if (!error) return resolve(null);
          const detail = String(stderr || '').trim() || error.message;
          resolve(`Claude Desktop did not start: ${detail}`);
        }
      );
    });
  }

  /** Polls for the live top-level Claude process that owns `dataDir`. */
  async findInstancePid(dataDir) {
    const wanted = dataDir === null ? null : processes.fold(path.resolve(dataDir));

    for (let attempt = 0; attempt < PID_POLL_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, PID_POLL_INTERVAL_MS));
      }
      for (const found of this.topLevel(await this.snapshot())) {
        const resolved =
          found.dataDir === null ? null : processes.fold(path.resolve(found.dataDir));
        if (resolved === wanted && isAlive(found.pid)) return found.pid;
      }
    }
    return null;
  }

  // --user-data-dir is not a documented feature of Claude Desktop, so a future
  // build could stop honouring it. That would not fail loudly: Claude would
  // simply start against its default directory, and you would have two windows
  // signed in to the same account while believing they were separate. This is
  // the check that turns that into a visible warning.
  scheduleVerification(id, dataDir, launchedAt) {
    setTimeout(() => {
      this.verify(id, dataDir, launchedAt).catch(() => {});
    }, VERIFY_DELAY_MS).unref?.();
  }

  async verify(id, dataDir, launchedAt) {
    if (!this.isRunning(id)) return;

    // Claudify's own writes into the folder prove nothing about Claude.
    const ownFile = (name) =>
      name === mcpConfig.FILE_NAME || name.startsWith(`${mcpConfig.FILE_NAME}.bak-`);

    const isolated =
      processes.helperUsesDirectory(await this.snapshot(), dataDir) ||
      processes.directoryTouchedSince(dataDir, launchedAt, ownFile);

    if (isolated) this.unverified.delete(id);
    else this.unverified.add(id);
  }

  quit(id) {
    const entry = this.running.get(id);
    if (!entry) return { ok: false, error: 'That profile is not running.' };
    try {
      if (process.platform === 'win32') {
        // Claude spawns a tree of helper processes; /T ends the whole tree.
        execFile('taskkill', ['/PID', String(entry.pid), '/T', '/F'], () => {});
      } else {
        process.kill(entry.pid, 'SIGTERM');
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  /**
   * Hands a Claude Code session to a profile using Claude's own
   * `claude://resume?session=<id>` deep link, so Claude does the import through
   * a supported path and Claudify never touches its session storage.
   *
   * One launch covers both cases. If the profile is not running it cold starts
   * and picks the link out of argv. If it is running, the new process hits
   * Electron's single-instance lock for that user-data directory, the running
   * instance receives the argv through its `second-instance` handler, and the
   * process just started exits. Either way the session lands in the profile
   * that was asked for, not whichever instance happens to own the protocol.
   */
  async openSession(id, sessionId) {
    const profile = this.store.get(id);
    if (!profile) return { ok: false, error: 'That profile no longer exists.' };
    if (!this.installation) {
      return { ok: false, error: 'Claude Desktop was not found.' };
    }

    try {
      let dataDirectory = null;
      const args = [];
      if (!paths.isMain(id)) {
        dataDirectory = guard.validateDataDirectory(paths.dataDirectory(id));
        fs.mkdirSync(dataDirectory, { recursive: true });
        args.push(`${USER_DATA_FLAG}${dataDirectory}`);
      }
      args.push(codeSessions.resumeURL(sessionId));
      guard.validateArguments(args);

      const wasRunning = this.isRunning(id);
      const launchedAt = Date.now();
      const started = await this.startInstance(args, dataDirectory);
      if (!started.ok) return started;

      // Only claim the pid when this launch actually became the instance; when
      // it merely forwarded argv to a running one, the entry already held is
      // the one that owns the profile.
      if (!wasRunning) {
        this.running.set(id, { pid: started.pid, startedAt: launchedAt });
        this.store.markLaunched(id);
        if (dataDirectory) this.scheduleVerification(id, dataDirectory, launchedAt);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  // Terminating is asynchronous on both platforms, and Claude holds file
  // handles inside its profile folder until it is really gone. Anything that
  // touches that folder afterwards has to wait for the process to exit.
  async quitAndWait(id, timeoutMs = 6000) {
    const entry = this.running.get(id);
    if (!entry) return;
    this.quit(id);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && isAlive(entry.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    this.running.delete(id);
    this.unverified.delete(id);
  }

  focus(id) {
    const entry = this.running.get(id);
    if (!entry) return { ok: false, error: 'That profile is not running.' };

    if (process.platform === 'darwin') {
      // Needs one-time Automation permission for System Events; if the user
      // declines, focusing simply does nothing rather than failing loudly.
      execFile(
        'osascript',
        [
          '-e',
          `tell application "System Events" to set frontmost of (first process whose unix id is ${entry.pid}) to true`,
        ],
        () => {}
      );
    } else if (process.platform === 'win32') {
      execFile(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$w = New-Object -ComObject WScript.Shell; $w.AppActivate(${entry.pid}) | Out-Null`,
        ],
        () => {}
      );
    }
    return { ok: true };
  }

  /**
   * One process listing, used for everything that needs one: which instances
   * are running, and what each costs.
   *
   * Keeping the running set honest matters beyond startup. An instance can be
   * started outside Claudify (from Terminal, or by Claude relaunching itself,
   * which it does during startup and after an update - the pid we launched is
   * not always the pid that survives), and one can exit. Without this a profile
   * that is plainly running shows as stopped until Claudify is restarted.
   *
   * Listing processes costs a spawn - a cheap `ps` on macOS, a far from cheap
   * PowerShell on Windows - which is why this is one call rather than one per
   * question, and why the caller slows it down while nobody is looking.
   */
  refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const procs = await this.snapshot();
      this.reconcile();
      this.adopt(procs);
      // An empty listing while instances are running means the listing failed,
      // not that they stopped using memory: keep the previous reading.
      if (procs.length || this.running.size === 0) {
        const vmOwners = await this.resolveVmOwners(procs);
        this.usage = processes.usageByOwner(procs, this.context(), vmOwners);
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  // Re-attaches to Claude instances that are already running under a known
  // profile directory, so restarting Claudify does not lose track of them.
  adopt(procs) {
    if (!this.installation) return;
    const directories = this.directories();

    for (const { pid, dataDir } of this.topLevel(procs)) {
      // No --user-data-dir means the instance is using the default directory,
      // which is the Claude you already had open. Recognising it is what stops
      // Claudify asking you to sign in again for an account already running.
      const id =
        dataDir === null
          ? paths.MAIN_ID
          : directories.get(processes.fold(path.resolve(dataDir)));
      if (id && !this.running.has(id)) {
        this.running.set(id, { pid, startedAt: Date.now() });
      }
    }
  }

  /** Every data directory Claudify knows about, folded, to the profile it is. */
  directories() {
    const directories = new Map();
    directories.set(
      processes.fold(path.resolve(paths.mainClaudeDirectory())),
      paths.MAIN_ID
    );
    for (const profile of this.store.list()) {
      directories.set(
        processes.fold(path.resolve(paths.dataDirectory(profile.id))),
        profile.id
      );
    }
    return directories;
  }

  context() {
    return {
      directories: this.directories(),
      mainId: paths.MAIN_ID,
      installation: this.installation,
      platform: process.platform,
      scope: processes.installScope(this.installation, process.platform),
    };
  }

  topLevel(procs) {
    return processes.topLevelProcesses(procs, this.installation, process.platform);
  }

  /**
   * Whose virtual machine each VM host process is.
   *
   * Asked once per process and remembered for its lifetime: the answer cannot
   * change, and asking means an lsof per VM. Someone else's VM (Docker's, say)
   * is remembered as null so it is not asked about again every few seconds.
   */
  async resolveVmOwners(procs) {
    if (process.platform !== 'darwin') return this.vmOwners;

    const live = new Set();
    const directories = this.directories();
    for (const proc of procs) {
      if (!processes.isVirtualMachine(proc)) continue;
      live.add(proc.pid);
      if (this.vmOwners.has(proc.pid)) continue;
      const output = await execFileAsync('/usr/sbin/lsof', ['-p', String(proc.pid), '-Fn']);
      this.vmOwners.set(proc.pid, processes.ownerFromOpenFiles(output, directories));
    }
    for (const pid of this.vmOwners.keys()) {
      if (!live.has(pid)) this.vmOwners.delete(pid);
    }
    return this.vmOwners;
  }

  /** True when a Cowork VM belonging to this profile is still up. */
  hasVirtualMachine(id) {
    for (const [pid, owner] of this.vmOwners) {
      if (owner === id && isAlive(pid)) return true;
    }
    return false;
  }

  /**
   * Every process on the machine, with the memory figure Activity Monitor
   * shows where the platform can give it.
   *
   * It is the full list rather than just Claude's own because a process has to
   * be traced up through its parents to find the instance that started it, and
   * those parents are shells and package runners that are not Claude's at all.
   */
  async snapshot() {
    if (!this.installation) return [];

    if (process.platform === 'darwin') {
      const [ps, top] = await Promise.all([
        execFileAsync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,rss=,command=']),
        execFileAsync('/usr/bin/top', ['-l', '1', '-stats', 'pid,mem']),
      ]);
      return processes.withFootprint(processes.parsePs(ps), processes.parseTop(top));
    }

    if (process.platform === 'win32') {
      return processes.parseWindowsProcesses(
        await execFileAsync('powershell', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
        ])
      );
    }

    return [];
  }
}

module.exports = { Launcher, isAlive };
