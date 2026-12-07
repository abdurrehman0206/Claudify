'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const p = require('../src/main/processes');

// Shapes taken from a real macOS process listing, with the user shortened.
const MAC = { executable: '/Applications/Claude.app/Contents/MacOS/Claude', displayPath: '/Applications/Claude.app' };
const WORK = '/Users/a/Library/Application Support/claudify/Profiles/1111';
const MAIN = '/Users/a/Library/Application Support/Claude';

function macContext() {
  return {
    directories: new Map([[p.fold(MAIN), 'main'], [p.fold(WORK), 'work']]),
    mainId: 'main',
    installation: MAC,
    platform: 'darwin',
    scope: p.installScope(MAC, 'darwin'),
  };
}

let nextPid = 100;
const proc = (commandLine, memoryBytes = 1024, extra = {}) => ({
  pid: nextPid++,
  ppid: 1,
  memoryBytes,
  image: commandLine,
  commandLine,
  ...extra,
});

test('extractDataDir handles the three quoting shapes', () => {
  assert.equal(
    p.extractDataDir('"C:\\App\\claude.exe" "--user-data-dir=C:\\Users\\A B\\P" --flag'),
    'C:\\Users\\A B\\P'
  );
  assert.equal(p.extractDataDir('claude --user-data-dir="/Users/a b/P" --x'), '/Users/a b/P');
  assert.equal(p.extractDataDir('claude --user-data-dir=/Users/a b/P --type=gpu'), '/Users/a b/P');
  assert.equal(p.extractDataDir('claude --user-data-dir=/Users/a b/P'), '/Users/a b/P');
  assert.equal(p.extractDataDir('claude --other'), null);
});

test('parsePs reads pid, parent, resident memory and the full command', () => {
  const rows = p.parsePs('  12   1  2048 /Applications/Claude.app/Contents/MacOS/Claude --x\n\nnot a row\n');
  assert.deepEqual(rows, [{
    pid: 12,
    ppid: 1,
    memoryBytes: 2048 * 1024,
    image: '/Applications/Claude.app/Contents/MacOS/Claude --x',
    commandLine: '/Applications/Claude.app/Contents/MacOS/Claude --x',
  }]);
});

test('parseWindowsProcesses accepts one row or many, and skips unreadable ones', () => {
  const one = JSON.stringify({ ProcessId: 7, WorkingSetSize: 10, ExecutablePath: 'C:\\x\\claude.exe', CommandLine: 'claude' });
  assert.equal(p.parseWindowsProcesses(one).length, 1);
  const many = JSON.stringify([
    { ProcessId: 7, ParentProcessId: 4, WorkingSetSize: 10, ExecutablePath: 'C:\\x\\claude.exe', CommandLine: null },
    { ProcessId: 8, ParentProcessId: 7, WorkingSetSize: 10, ExecutablePath: null, CommandLine: 'x' },
  ]);
  // A process with no readable path is kept: the parent chain runs through it.
  assert.deepEqual(p.parseWindowsProcesses(many), [
    { pid: 7, ppid: 4, memoryBytes: 10, image: 'C:\\x\\claude.exe', commandLine: '' },
    { pid: 8, ppid: 7, memoryBytes: 10, image: '', commandLine: 'x' },
  ]);
  assert.deepEqual(p.parseWindowsProcesses(''), []);
  assert.deepEqual(p.parseWindowsProcesses('not json'), []);
});

test('installScope covers the bundle on macOS and every version on Windows', () => {
  assert.equal(p.installScope(MAC, 'darwin'), '/Applications/Claude.app/');
  assert.equal(
    p.installScope({ executable: '/Applications/Claude.app/Contents/MacOS/Claude', displayPath: '/Applications/Claude.app/Contents/MacOS/Claude' }, 'darwin'),
    '/Applications/Claude.app/'
  );
  assert.equal(
    p.installScope({ executable: 'C:\\Users\\a\\AppData\\Local\\AnthropicClaude\\app-1.2.3\\claude.exe' }, 'win32'),
    'C:\\Users\\a\\AppData\\Local\\AnthropicClaude\\'
  );
  assert.equal(
    p.installScope({ executable: 'C:\\Program Files\\WindowsApps\\Claude_1.2.3.0_x64__abc\\app\\claude.exe' }, 'win32'),
    'C:\\Program Files\\WindowsApps\\Claude_'
  );
  assert.equal(p.installScope(null, 'darwin'), null);
});

test('only the installed executable counts as a top-level Claude', () => {
  const top = (line) => p.isTopLevel(proc(line), MAC, 'darwin');
  assert.equal(top('/Applications/Claude.app/Contents/MacOS/Claude'), true);
  assert.equal(top(`/Applications/Claude.app/Contents/MacOS/Claude --user-data-dir=${WORK}`), true);
  assert.equal(top('/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=gpu-process'), false);
  assert.equal(top('/Applications/Claude.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --database=x'), false);
  // Claude Code's own binary is also called "claude" and has no --type=.
  assert.equal(top(`${WORK}/claude-code/2.1.0/abc/claude.app/Contents/MacOS/claude --output-format stream-json`), false);
});

test('on Windows a Claude Code process is not mistaken for Claude Desktop', () => {
  const installation = { executable: 'C:\\Users\\a\\AppData\\Local\\AnthropicClaude\\app-1.2.3\\claude.exe' };
  const win = (image, commandLine = image) => p.isTopLevel({ pid: 1, memoryBytes: 0, image, commandLine }, installation, 'win32');

  assert.equal(win('C:\\Users\\a\\AppData\\Local\\AnthropicClaude\\app-1.2.3\\claude.exe'), true);
  // Still running from the previous version's folder after an update.
  assert.equal(win('c:\\users\\a\\appdata\\local\\AnthropicClaude\\app-1.2.2\\claude.exe'), true);
  assert.equal(win('C:\\Users\\a\\AppData\\Local\\AnthropicClaude\\app-1.2.3\\claude.exe', 'claude.exe --type=renderer'), false);
  assert.equal(win('C:\\Users\\a\\AppData\\Roaming\\Claudify\\Profiles\\1111\\claude-code\\2.1.0\\claude.exe'), false);
  assert.equal(win('C:\\Users\\a\\.local\\bin\\claude.exe'), false);
});

test('ownerOf attributes helpers, Claude Code, wrappers and the default install', () => {
  const context = macContext();
  const owner = (line) => p.ownerOf(proc(line), context);

  // Helpers carry the switch; note the casing differs from the stored path.
  assert.equal(owner(`/Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer) --type=renderer --user-data-dir=${WORK.replace('claudify', 'Claudify')} --lang=en`), 'work');
  // Helpers of the default install carry the resolved default directory.
  assert.equal(owner(`/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=utility --user-data-dir=${MAIN}`), 'main');
  // Claude Code runs from inside the profile folder, with no switch at all.
  assert.equal(owner(`${WORK}/claude-code/2.1.0/abc/claude.app/Contents/MacOS/claude --output-format stream-json`), 'work');
  assert.equal(owner(`/Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- ${WORK}/claude-code/2.1.0/abc/claude.app/Contents/MacOS/claude`), 'work');
  assert.equal(owner(`/Applications/Claude.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --database=${WORK}/Crashpad`), 'work');
  // The top-level process of the default install has nothing to key on.
  assert.equal(owner('/Applications/Claude.app/Contents/MacOS/Claude'), 'main');
  // An instance pointed at a directory Claudify does not manage.
  assert.equal(owner('/Applications/Claude.app/Contents/MacOS/Claude --user-data-dir=/tmp/elsewhere'), null);
  // In the bundle, but belonging to no instance in particular.
  assert.equal(owner('/Applications/Claude.app/Contents/Helpers/chrome-native-host chrome-extension://abc/'), null);
  assert.equal(owner('/Applications/Claude.app/Contents/Helpers/disclaimer -- /bin/bash -c ls'), null);
});

test('"Claude" does not swallow "Claudify" when matching by folder', () => {
  const context = macContext();
  context.directories.delete(p.fold(WORK));
  const line = `/Applications/Claude.app/Contents/Helpers/disclaimer -- ${WORK.replace('claudify', 'Claudify')}/claude-code/x/claude`;
  assert.equal(p.ownerOf(proc(line), context), null);
});

test('usageByOwner sums memory per profile, Claude Code included', () => {
  const context = macContext();
  const procs = [
    proc(`/Applications/Claude.app/Contents/MacOS/Claude --user-data-dir=${WORK}`, 100),
    proc(`/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=gpu-process --user-data-dir=${WORK}`, 200),
    proc(`${WORK}/claude-code/2.1.0/abc/claude.app/Contents/MacOS/claude`, 400),
    proc('/Applications/Claude.app/Contents/Helpers/chrome-native-host chrome-extension://abc/', 50),
  ];
  assert.deepEqual(p.usageByOwner(procs, context), {
    work: { processes: 3, memoryBytes: 700, appBytes: 700, childBytes: 0, vmBytes: 0 },
  });
});

test('parseTop reads the footprint Activity Monitor shows', () => {
  const footprint = p.parseTop('Processes: 700 total\nPID    MEM\n2243   572M+\n3073   4433M\n9      16K-\n10*    2G\n11     1024B\n');
  assert.equal(footprint.get(2243), 572 * 1024 ** 2);
  assert.equal(footprint.get(3073), 4433 * 1024 ** 2);
  assert.equal(footprint.get(9), 16 * 1024);
  assert.equal(footprint.get(10), 2 * 1024 ** 3);
  assert.equal(footprint.get(11), 1024);
  assert.equal(footprint.size, 5);

  const merged = p.withFootprint([{ pid: 3073, memoryBytes: 36 }, { pid: 5, memoryBytes: 7 }], footprint);
  assert.deepEqual(merged.map((row) => row.memoryBytes), [4433 * 1024 ** 2, 7]);
  assert.equal(p.withFootprint([{ pid: 1, memoryBytes: 7 }], new Map())[0].memoryBytes, 7, 'top failed: keep resident size');
});

test('memory follows child processes and the Cowork VM back to their profile', () => {
  const context = macContext();
  const claude = proc(`/Applications/Claude.app/Contents/MacOS/Claude --user-data-dir=${WORK}`, 400);
  const code = proc(`${WORK}/claude-code/2.1.0/abc/claude.app/Contents/MacOS/claude`, 200, { ppid: claude.pid });
  const shell = proc('/bin/zsh -c npm run dev', 3, { ppid: code.pid });
  const npm = proc('npm exec tsx src/server.ts', 40, { ppid: shell.pid });
  const server = proc('/usr/local/bin/node src/server.ts', 250, { ppid: npm.pid });
  const vm = proc('/System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine', 4000);
  const docker = proc('/System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine', 2000);
  const unrelated = proc('/usr/local/bin/node other.js', 999);
  const editor = proc(`/usr/bin/vim ${WORK}/claude_desktop_config.json`, 50);

  assert.equal(p.isVirtualMachine(vm), true);
  assert.equal(p.isVirtualMachine(server), false);

  const usage = p.usageByOwner(
    [claude, code, shell, npm, server, vm, docker, unrelated, editor],
    context,
    new Map([[vm.pid, 'work'], [docker.pid, null]])
  );
  assert.deepEqual(usage, {
    work: { processes: 6, memoryBytes: 4893, appBytes: 600, childBytes: 293, vmBytes: 4000 },
  });
});

test('a pid cycle in the listing does not hang attribution', () => {
  const a = proc('/bin/a', 1, { pid: 9001, ppid: 9002 });
  const b = proc('/bin/b', 1, { pid: 9002, ppid: 9001 });
  assert.deepEqual(p.usageByOwner([a, b], macContext()), {});
});

test('a VM is attributed by the disk image it holds open', () => {
  const directories = macContext().directories;
  const cowork = `p3073\nfcwd\nn/\nn${WORK.replace('claudify', 'Claudify')}/vm_bundles/claudevm.bundle/rootfs.img\nn/Applications/Claude.app/Contents/Resources/smol-bin.arm64.img\n`;
  const docker = 'p20351\nn/Users/a/Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw\n';
  assert.equal(p.ownerFromOpenFiles(cowork, directories), 'work');
  assert.equal(p.ownerFromOpenFiles(docker, directories), null);
  assert.equal(p.ownerFromOpenFiles('', directories), null);
});

test('isRelevant keeps the install and profile-owned binaries, nothing else', () => {
  const context = macContext();
  assert.equal(p.isRelevant(proc('/Applications/Claude.app/Contents/MacOS/Claude'), context), true);
  assert.equal(p.isRelevant(proc(`${WORK}/claude-code/2.1.0/claude`), context), true);
  assert.equal(p.isRelevant(proc('/Applications/Claude.app2/Contents/MacOS/Claude'), context), false);
  assert.equal(p.isRelevant(proc(`/usr/bin/vim ${WORK}/claude_desktop_config.json`), context), false);
});

test('helperUsesDirectory is the evidence the switch was honoured', () => {
  const helper = (dir) => proc(`/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper --type=gpu-process --user-data-dir=${dir}`);
  assert.equal(p.helperUsesDirectory([helper(WORK)], WORK), true);
  assert.equal(p.helperUsesDirectory([helper(WORK.replace('claudify', 'Claudify'))], `${WORK}/`), true);
  // Claude ignored the switch: its helpers name the default directory.
  assert.equal(p.helperUsesDirectory([helper(MAIN)], WORK), false);
  // The top-level process merely repeating what it was asked proves nothing.
  assert.equal(p.helperUsesDirectory([proc(`/Applications/Claude.app/Contents/MacOS/Claude --user-data-dir=${WORK}`)], WORK), false);
});

test('directoryTouchedSince ignores Claudify\'s own files and old content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudify-touch-'));
  try {
    const own = (name) => name === 'claude_desktop_config.json';
    assert.equal(p.directoryTouchedSince(dir, Date.now()), false);

    fs.writeFileSync(path.join(dir, 'claude_desktop_config.json'), '{}');
    assert.equal(p.directoryTouchedSince(dir, Date.now(), own), false, 'a copied MCP config is not Claude writing');

    fs.writeFileSync(path.join(dir, 'Preferences'), '{}');
    assert.equal(p.directoryTouchedSince(dir, Date.now(), own), true);
    assert.equal(p.directoryTouchedSince(dir, Date.now() + 60000, own), false, 'left over from an earlier launch');
    assert.equal(p.directoryTouchedSince(path.join(dir, 'missing'), 0), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
