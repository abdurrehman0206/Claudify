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

const proc = (commandLine, memoryBytes = 1024) => ({ pid: 1, memoryBytes, image: commandLine, commandLine });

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

test('parsePs reads pid, resident memory and the full command', () => {
  const rows = p.parsePs('  12  2048 /Applications/Claude.app/Contents/MacOS/Claude --x\n\nnot a row\n');
  assert.deepEqual(rows, [{
    pid: 12,
    memoryBytes: 2048 * 1024,
    image: '/Applications/Claude.app/Contents/MacOS/Claude --x',
    commandLine: '/Applications/Claude.app/Contents/MacOS/Claude --x',
  }]);
});

test('parseWindowsProcesses accepts one row or many, and skips unreadable ones', () => {
  const one = JSON.stringify({ ProcessId: 7, WorkingSetSize: 10, ExecutablePath: 'C:\\x\\claude.exe', CommandLine: 'claude' });
  assert.equal(p.parseWindowsProcesses(one).length, 1);
  const many = JSON.stringify([
    { ProcessId: 7, WorkingSetSize: 10, ExecutablePath: 'C:\\x\\claude.exe', CommandLine: null },
    { ProcessId: 8, WorkingSetSize: 10, ExecutablePath: null, CommandLine: 'x' },
  ]);
  assert.deepEqual(p.parseWindowsProcesses(many), [
    { pid: 7, memoryBytes: 10, image: 'C:\\x\\claude.exe', commandLine: '' },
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
  assert.deepEqual(p.usageByOwner(procs, context), { work: { processes: 3, memoryBytes: 700 } });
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
