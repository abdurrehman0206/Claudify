'use strict';

const fs = require('fs');
const nodePath = require('path');

// Everything here is a pure function of its arguments (the one exception reads
// a directory it is handed), with no Electron dependency. That is deliberate:
// working out which process belongs to which profile is the part of Claudify
// most likely to drift as Claude changes, so it is the part that has tests.

const USER_DATA_FLAG = '--user-data-dir=';
const HELPER_FLAG = '--type=';

function pathFor(platform) {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix;
}

/**
 * Lowercased, with no trailing separator. Both platforms' default filesystems
 * are case-insensitive, and the same folder really does show up in two casings:
 * Electron reports "…/Application Support/claudify" where Finder shows
 * "Claudify".
 */
function fold(value) {
  return String(value || '').replace(/[\\/]+$/, '').toLowerCase();
}

// Pulls the value out of --user-data-dir=... . Three shapes have to work,
// because a profile path contains spaces whenever the account name does:
//   "--user-data-dir=C:\Users\A B\..."   whole argument quoted (Windows)
//   --user-data-dir="/Users/a b/..."     value quoted
//   --user-data-dir=/Users/a b/...       bare, runs to the next switch
function extractDataDir(commandLine) {
  const index = commandLine.indexOf(USER_DATA_FLAG);
  if (index === -1) return null;

  const argumentIsQuoted = index > 0 && commandLine[index - 1] === '"';
  let rest = commandLine.slice(index + USER_DATA_FLAG.length);

  if (argumentIsQuoted) {
    const end = rest.indexOf('"');
    return (end === -1 ? rest : rest.slice(0, end)).trim() || null;
  }

  if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    return end === -1 ? null : rest.slice(1, end);
  }

  const nextSwitch = rest.search(/\s+--/);
  if (nextSwitch !== -1) rest = rest.slice(0, nextSwitch);
  return rest.trim() || null;
}

/**
 * Parses `ps -axww -o pid=,ppid=,rss=,command=`.
 *
 * ps gives no way to tell where the executable path ends and its arguments
 * begin, and Claude's own path contains spaces. So `image` is the whole command
 * line here, and is only ever compared by prefix.
 */
function parsePs(output) {
  const found = [];
  for (const line of String(output || '').split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    found.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      memoryBytes: Number(match[3]) * 1024, // ps reports RSS in KB
      image: match[4],
      commandLine: match[4],
    });
  }
  return found;
}

const TOP_UNITS = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/**
 * Parses `top -l 1 -stats pid,mem` into pid -> bytes.
 *
 * This is the figure Activity Monitor calls "Memory": the physical footprint.
 * Resident size, which is all ps can report, is not a stand-in for it. It
 * counts shared pages once per process, and - the case that matters here - it
 * barely registers a virtual machine at all: a Cowork VM holding 4 GB shows up
 * as a few tens of MB resident.
 */
function parseTop(output) {
  const footprint = new Map();
  for (const line of String(output || '').split('\n')) {
    const match = line.trim().match(/^(\d+)\*?\s+(\d+(?:\.\d+)?)([BKMGT])[+-]?$/);
    if (match) footprint.set(Number(match[1]), Math.round(parseFloat(match[2]) * TOP_UNITS[match[3]]));
  }
  return footprint;
}

/** Replaces resident size with footprint wherever top reported one. */
function withFootprint(procs, footprint) {
  if (!footprint || footprint.size === 0) return procs;
  return procs.map((proc) =>
    footprint.has(proc.pid) ? { ...proc, memoryBytes: footprint.get(proc.pid) } : proc
  );
}

/** Parses `Win32_Process | ConvertTo-Json`, which is an object for one row. */
function parseWindowsProcesses(output) {
  const text = String(output || '').trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const found = [];
  for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!row || !row.ProcessId) continue;
    // System processes come back with no path. They are kept, with an empty
    // one, because the parent chain has to be walkable through them.
    found.push({
      pid: Number(row.ProcessId),
      ppid: Number(row.ParentProcessId) || 0,
      memoryBytes: Number(row.WorkingSetSize) || 0,
      image: String(row.ExecutablePath || ''),
      commandLine: String(row.CommandLine || ''),
    });
  }
  return found;
}

/**
 * The path prefix every process of the Claude Desktop install starts with.
 *
 * Matching on this rather than on the main executable is what makes the memory
 * figure honest: an Electron app spends almost all of its memory in helper
 * processes, and on macOS those are separate binaries under Contents/Frameworks.
 *
 * On Windows it is widened to the whole install rather than one version's
 * folder, because an instance that was running across an update keeps executing
 * from the old `app-<version>` directory until it is restarted.
 */
function installScope(installation, platform) {
  if (!installation || !installation.executable) return null;
  const p = pathFor(platform);
  const executable = installation.executable;

  if (platform === 'darwin') {
    const display = installation.displayPath || '';
    let bundle = display.endsWith('.app') ? display : null;
    if (!bundle) {
      const index = executable.indexOf('/Contents/MacOS/');
      bundle = index === -1 ? p.dirname(executable) : executable.slice(0, index);
    }
    return bundle.endsWith('/') ? bundle : `${bundle}/`;
  }

  // Store install: …\WindowsApps\Claude_<version>_x64__<id>\app\claude.exe
  const store = executable.match(/^(.*[\\/]WindowsApps[\\/]Claude_)/i);
  if (store) return store[1];

  // Standard install: …\AnthropicClaude\app-<version>\claude.exe
  const dir = p.dirname(executable);
  const root = /^app-\d/i.test(p.basename(dir)) ? p.dirname(dir) : dir;
  return root.endsWith(p.sep) ? root : root + p.sep;
}

/** A process that is part of the Claude Desktop install itself. */
function inScope(proc, scope) {
  return Boolean(scope) && proc.image.toLowerCase().startsWith(scope.toLowerCase());
}

/**
 * Worth keeping from a full process listing: anything in the install, plus
 * anything whose own binary lives inside a profile folder.
 */
function isRelevant(proc, { scope, directories, platform }) {
  if (inScope(proc, scope)) return true;
  const image = proc.image.toLowerCase();
  const { sep } = pathFor(platform);
  for (const directory of directories.keys()) {
    if (image.startsWith(directory + sep)) return true;
  }
  return false;
}

/**
 * The one process per instance that is Claude itself rather than a helper.
 *
 * Helpers carry --type=. That alone is not enough: Claude Code's own binary is
 * also called `claude` and also has no --type=, and it runs from inside a
 * profile folder (or from the user's PATH, for the terminal CLI). Requiring the
 * process to be the installed executable keeps a running Code session from
 * being mistaken for a second Claude Desktop.
 */
function isTopLevel(proc, installation, platform) {
  if (!installation || !installation.executable) return false;
  if (proc.commandLine.includes(HELPER_FLAG)) return false;

  const executable = installation.executable.toLowerCase();
  const image = proc.image.toLowerCase();

  if (platform === 'win32') {
    const p = pathFor(platform);
    return (
      p.basename(image) === p.basename(executable) &&
      inScope(proc, installScope(installation, platform))
    );
  }
  return image === executable || image.startsWith(`${executable} `);
}

/** Top-level Claude processes, each with the directory it was pointed at. */
function topLevelProcesses(procs, installation, platform) {
  return procs
    .filter((proc) => isTopLevel(proc, installation, platform))
    .map((proc) => ({
      pid: proc.pid,
      dataDir: proc.commandLine.includes(USER_DATA_FLAG)
        ? extractDataDir(proc.commandLine)
        : null,
    }));
}

/**
 * Which profile a process belongs to, or null when it belongs to none.
 *
 * `directories` maps a folded data directory to a profile id, and must include
 * the main Claude directory.
 *
 * Three signals, strongest first:
 *
 *  1. --user-data-dir. Chromium hands it to every helper it spawns - even when
 *     the top-level process was launched without it, in which case the helpers
 *     carry the resolved default directory. A parent-pid walk would have to
 *     reconstruct this and would get it wrong whenever a helper is reparented.
 *  2. A profile folder appearing in the command line. This is what catches
 *     Claude Code: each session runs a binary Claude downloads *into* the
 *     profile folder, so it is neither inside Claude.app nor carrying the
 *     switch, and it is typically the largest thing an instance runs.
 *  3. Being the top-level process with no switch at all, which is the default
 *     install.
 *
 * A process inside Claude.app that matches none of these (the browser
 * extension's native host, for one) is left uncounted rather than guessed at.
 */
function ownerOf(proc, { directories, mainId, installation, platform }) {
  const p = pathFor(platform);
  const command = proc.commandLine;

  if (command.includes(USER_DATA_FLAG)) {
    const dataDir = extractDataDir(command);
    return (dataDir && directories.get(fold(dataDir))) || null;
  }

  // The earliest mention wins: a wrapper names the binary it runs first, and
  // anything after that is an argument that may point somewhere else entirely.
  const haystack = `${proc.image}\u0000${command}`.toLowerCase();
  let best = null;
  let bestIndex = Infinity;
  for (const [directory, id] of directories) {
    const index = haystack.indexOf(directory + p.sep);
    if (index !== -1 && index < bestIndex) {
      best = id;
      bestIndex = index;
    }
  }
  if (best) return best;

  return isTopLevel(proc, installation, platform) ? mainId : null;
}

const VM_IMAGE = '/System/Library/Frameworks/Virtualization.framework/';

/** A macOS virtual machine host process - Cowork's, Docker's, anyone's. */
function isVirtualMachine(proc) {
  return proc.image.startsWith(VM_IMAGE) && proc.image.includes('VirtualMachine');
}

/**
 * Picks the profile whose folder a set of open file paths falls under, as
 * reported by `lsof -Fn` (one "n<path>" line per open file).
 *
 * This is the only way to tell whose VM a VM is. The host process belongs to
 * the system, is parented to launchd, and names nothing on its command line -
 * but it holds the disk image open, and that sits inside a profile folder.
 */
function ownerFromOpenFiles(lsofOutput, directories, platform = 'darwin') {
  const { sep } = pathFor(platform);
  for (const line of String(lsofOutput || '').split('\n')) {
    if (!line.startsWith('n/')) continue;
    const file = line.slice(1).toLowerCase();
    for (const [directory, id] of directories) {
      if (file.startsWith(directory + sep)) return id;
    }
  }
  return null;
}

/**
 * Memory and process count per profile id, split three ways:
 *
 *   app       Claude itself: its helpers and the Claude Code processes it runs
 *   children  whatever those went on to start - dev servers, test runs, MCP
 *             servers - found by walking parent pids up to something of ours
 *   vm        the Cowork virtual machine, attributed through `vmOwners`
 *             (pid -> profile id), which the caller resolves from open files
 *
 * The total is what quitting that instance gives back, which is the question
 * the number on the card is there to answer.
 */
function usageByOwner(procs, context, vmOwners = new Map()) {
  const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
  const direct = new Map(); // pid -> profile id, by a signal of its own
  for (const proc of procs) {
    // Only a process that is part of Claude, or carries the switch, gets to
    // claim a profile by naming its folder. `vim <profile>/config.json` does
    // not belong to that profile.
    if (isRelevant(proc, context) || proc.commandLine.includes(USER_DATA_FLAG)) {
      const id = ownerOf(proc, context);
      if (id) direct.set(proc.pid, id);
    }
  }

  const inherited = new Map(); // pid -> profile id or null, memoised
  const ancestorOwner = (proc) => {
    const trail = [];
    let current = proc;
    let found = null;
    // The trail guards against a pid cycle, which a listing taken while
    // processes come and go can contain.
    while (current && !trail.includes(current.pid)) {
      if (direct.has(current.pid)) {
        found = direct.get(current.pid);
        break;
      }
      if (inherited.has(current.pid)) {
        found = inherited.get(current.pid);
        break;
      }
      trail.push(current.pid);
      current = byPid.get(current.ppid);
    }
    for (const pid of trail) inherited.set(pid, found);
    return found;
  };

  const usage = {};
  const add = (id, part, proc) => {
    if (!usage[id]) {
      usage[id] = { processes: 0, memoryBytes: 0, appBytes: 0, childBytes: 0, vmBytes: 0 };
    }
    usage[id].processes += 1;
    usage[id].memoryBytes += proc.memoryBytes;
    usage[id][part] += proc.memoryBytes;
  };

  for (const proc of procs) {
    if (direct.has(proc.pid)) {
      add(direct.get(proc.pid), 'appBytes', proc);
    } else if (vmOwners.get(proc.pid)) {
      add(vmOwners.get(proc.pid), 'vmBytes', proc);
    } else {
      const id = ancestorOwner(proc);
      if (id) add(id, 'childBytes', proc);
    }
  }
  return usage;
}

/**
 * True when a helper process is running against `dataDir`.
 *
 * This is the direct evidence that --user-data-dir was honoured. Helpers get
 * the directory Chromium actually resolved, not the one that was asked for, so
 * if Claude ever ignores or overrides the switch its helpers will name some
 * other directory and this comes back false.
 */
function helperUsesDirectory(procs, dataDir) {
  const wanted = fold(dataDir);
  return procs.some(
    (proc) =>
      proc.commandLine.includes(HELPER_FLAG) &&
      proc.commandLine.includes(USER_DATA_FLAG) &&
      fold(extractDataDir(proc.commandLine)) === wanted
  );
}

/**
 * True when something other than Claudify has written into `directory` since
 * `since`. The fallback for helperUsesDirectory, for when the process list
 * could not be read at all.
 *
 * "Is the folder non-empty" is not the question: it is non-empty on every
 * launch after the first, and from the very first one whenever an MCP config
 * was copied in. What matters is whether *this* launch touched it.
 */
function directoryTouchedSince(directory, since, ignore = () => false) {
  let entries;
  try {
    entries = fs.readdirSync(directory);
  } catch {
    return false;
  }
  for (const name of entries) {
    if (ignore(name)) continue;
    try {
      // A couple of seconds of slack for filesystems with coarse timestamps.
      if (fs.statSync(nodePath.join(directory, name)).mtimeMs >= since - 2000) {
        return true;
      }
    } catch {
      /* removed between the listing and the stat */
    }
  }
  return false;
}

module.exports = {
  USER_DATA_FLAG,
  fold,
  extractDataDir,
  parsePs,
  parseTop,
  withFootprint,
  parseWindowsProcesses,
  isVirtualMachine,
  ownerFromOpenFiles,
  installScope,
  inScope,
  isRelevant,
  isTopLevel,
  topLevelProcesses,
  ownerOf,
  usageByOwner,
  helperUsesDirectory,
  directoryTouchedSince,
};
