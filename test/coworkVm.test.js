'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const coworkVm = require('../src/main/coworkVm');

const posix = process.platform !== 'win32';

// What a settings file looks like after Claude has saved it: the MCP servers
// someone typed in, and a preferences block that is entirely Claude's.
const SAMPLE = {
  coworkUserFilesPath: '/Users/someone/Claude',
  mcpServers: {
    files: { command: 'npx', args: ['-y', 'a-server', '/Users/someone'], env: { TOKEN: 'abc' } },
  },
  preferences: {
    sidebarMode: 'chat',
    menuBarEnabled: true,
    ccMaxWarmWorktrees: 3,
    localAgentModeTrustedFolders: ['/Users/someone/code', '/Users/someone/notes'],
    remoteFolderConsentMemory: { a: [1, 2, { three: null }], 'b c': 'd\u00e9j\u00e0 "quoted"' },
  },
};

const asClaudeWrites = (value) => JSON.stringify(value, null, 2);

/** A throwaway profile folder, removed when the test ends. */
function profile(t, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudify-vm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (config !== undefined) {
    const text = typeof config === 'string' ? config : asClaudeWrites(config);
    fs.writeFileSync(coworkVm.configPathIn(dir), text, { mode: 0o600 });
  }
  return dir;
}

const text = (dir) => fs.readFileSync(coworkVm.configPathIn(dir), 'utf8');
const mode = (file) => fs.statSync(file).mode & 0o777;
const beside = (dir) => fs.readdirSync(dir).filter((name) => name !== coworkVm.FILE_NAME);

test('no settings file and no key both mean the VM is on', (t) => {
  assert.equal(coworkVm.read(profile(t)), 'on');
  assert.equal(coworkVm.read(profile(t, {})), 'on');
  assert.equal(coworkVm.read(profile(t, { preferences: {} })), 'on');
  assert.equal(coworkVm.read(profile(t, SAMPLE)), 'on');
  assert.equal(coworkVm.read(profile(t, { preferences: { [coworkVm.KEY]: true } })), 'on');
  assert.equal(coworkVm.read(profile(t, { preferences: { [coworkVm.KEY]: false } })), 'off');
  // Only the preference counts: the same name anywhere else is not it.
  assert.equal(coworkVm.read(profile(t, { [coworkVm.KEY]: false })), 'on');
});

test('turning the VM off changes that one key and nothing else', (t) => {
  const dir = profile(t, SAMPLE);
  const before = text(dir);

  const result = coworkVm.set(dir, false);
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(coworkVm.read(dir), 'off');

  // Everything that was there is there, in the order it was in, in the layout
  // Claude itself writes - so Claude's next save changes nothing of its own.
  const expected = structuredClone(SAMPLE);
  expected.preferences[coworkVm.KEY] = false;
  assert.equal(text(dir), asClaudeWrites(expected));
  assert.deepEqual(Object.keys(JSON.parse(text(dir))), Object.keys(SAMPLE));

  // The file as it was is kept beside it, and nothing else is left behind.
  assert.deepEqual(beside(dir), [path.basename(result.backup)]);
  assert.match(path.basename(result.backup), /^claude_desktop_config\.json\.bak-/);
  assert.equal(fs.readFileSync(result.backup, 'utf8'), before);

  // It holds a signed-in person's settings: still readable by them alone.
  if (posix) {
    assert.equal(mode(coworkVm.configPathIn(dir)), 0o600);
    assert.equal(mode(result.backup), 0o600);
  }
});

test('turning it back on leaves the file exactly as Claude wrote it', (t) => {
  const dir = profile(t, SAMPLE);
  const before = text(dir);

  assert.equal(coworkVm.set(dir, false).changed, true);
  const result = coworkVm.set(dir, true);
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(coworkVm.read(dir), 'on');
  // Removed rather than set to true: the two mean the same to Claude.
  assert.equal(text(dir), before);

  // Wherever in the block the key sat, its neighbours keep their places.
  const middle = profile(t, { preferences: { a: 1, [coworkVm.KEY]: false, b: 2 } });
  assert.equal(coworkVm.set(middle, true).changed, true);
  assert.equal(text(middle), asClaudeWrites({ preferences: { a: 1, b: 2 } }));
});

test('asking for what is already so writes nothing', (t) => {
  const on = profile(t, SAMPLE);
  const before = fs.statSync(coworkVm.configPathIn(on));
  assert.deepEqual(coworkVm.set(on, true), { ok: true, changed: false, backup: null });
  assert.equal(fs.statSync(coworkVm.configPathIn(on)).mtimeMs, before.mtimeMs);
  assert.deepEqual(beside(on), []);

  // An explicit true is on already, and is left as it was found.
  const explicit = profile(t, { preferences: { [coworkVm.KEY]: true } });
  assert.equal(coworkVm.set(explicit, true).changed, false);
  assert.equal(text(explicit), asClaudeWrites({ preferences: { [coworkVm.KEY]: true } }));
  // ...and off overwrites it in place rather than adding a second key.
  assert.equal(coworkVm.set(explicit, false).changed, true);
  assert.equal(text(explicit), asClaudeWrites({ preferences: { [coworkVm.KEY]: false } }));

  const off = profile(t, { preferences: { [coworkVm.KEY]: false } });
  assert.deepEqual(coworkVm.set(off, false), { ok: true, changed: false, backup: null });
  assert.deepEqual(beside(off), []);
});

test('a profile that has never been opened can have the VM off before it is', (t) => {
  const dir = profile(t);
  // On is what no file already means, so nothing is created for it.
  assert.deepEqual(coworkVm.set(dir, true), { ok: true, changed: false, backup: null });
  assert.deepEqual(fs.readdirSync(dir), []);

  const result = coworkVm.set(dir, false);
  assert.deepEqual(result, { ok: true, changed: true, backup: null });
  assert.equal(text(dir), asClaudeWrites({ preferences: { [coworkVm.KEY]: false } }));
  assert.deepEqual(beside(dir), []);
  if (posix) assert.equal(mode(coworkVm.configPathIn(dir)), 0o600);

  // A settings file with servers and no preferences yet gains the block.
  const servers = profile(t, { mcpServers: {} });
  assert.equal(coworkVm.set(servers, false).changed, true);
  assert.equal(
    text(servers),
    asClaudeWrites({ mcpServers: {}, preferences: { [coworkVm.KEY]: false } })
  );
});

test('a settings file Claude could not load is unknown, and is never written', (t) => {
  const broken = [
    '{ "mcpServers": { "files": { "command": "npx", } } }', // trailing comma
    '{ "preferences": { "sidebarMode": "chat" ',            // cut short
    '// my servers\n{ "mcpServers": {} }',                   // a comment
    '[]',
    '"just text"',
    'null',
    '',
    '{ "preferences": "on" }',
    '{ "preferences": [] }',
  ];
  for (const raw of broken) {
    const dir = profile(t, raw);
    assert.equal(coworkVm.read(dir), 'unknown', raw);
    for (const enabled of [false, true]) {
      const result = coworkVm.set(dir, enabled);
      assert.equal(result.ok, false, raw);
      assert.match(result.error, /left alone/, raw);
    }
    assert.equal(text(dir), raw);
    assert.deepEqual(beside(dir), []);
  }
});

test('a change made on disk by anything else is noticed', (t) => {
  const dir = profile(t, SAMPLE);
  assert.equal(coworkVm.read(dir), 'on');
  assert.equal(coworkVm.read(dir), 'on');

  const edited = structuredClone(SAMPLE);
  edited.preferences[coworkVm.KEY] = false;
  fs.writeFileSync(coworkVm.configPathIn(dir), asClaudeWrites(edited));
  assert.equal(coworkVm.read(dir), 'off');

  fs.rmSync(coworkVm.configPathIn(dir));
  assert.equal(coworkVm.read(dir), 'on');
});

test('a byte order mark and a final newline survive the change', (t) => {
  const raw = `\uFEFF${asClaudeWrites(SAMPLE)}\n`;
  const dir = profile(t, raw);
  assert.equal(coworkVm.read(dir), 'on');
  assert.equal(coworkVm.set(dir, false).changed, true);
  assert.equal(coworkVm.read(dir), 'off');
  assert.ok(text(dir).startsWith('\uFEFF{'));
  assert.ok(text(dir).endsWith('}\n'));
  assert.equal(coworkVm.set(dir, true).changed, true);
  assert.equal(text(dir), raw);
});

test('a settings file that is a link stays a link', { skip: !posix }, (t) => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'claudify-vm-real-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const real = path.join(elsewhere, 'shared-config.json');
  fs.writeFileSync(real, asClaudeWrites(SAMPLE), { mode: 0o600 });

  const dir = profile(t);
  const link = coworkVm.configPathIn(dir);
  fs.symlinkSync(real, link);

  const result = coworkVm.set(dir, false);
  assert.equal(result.changed, true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(coworkVm.read(dir), 'off');
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).preferences[coworkVm.KEY], false);
  // Nothing of the write is left beside the real file, and the copy of how it
  // was sits in the profile, where the other backups are.
  assert.deepEqual(fs.readdirSync(elsewhere), ['shared-config.json']);
  assert.equal(path.dirname(result.backup), dir);
  assert.equal(fs.readFileSync(result.backup, 'utf8'), asClaudeWrites(SAMPLE));
});

test('a settings file that cannot be replaced is reported, not half written', { skip: !posix || process.getuid() === 0 }, (t) => {
  const dir = profile(t, SAMPLE);
  const before = text(dir);
  fs.chmodSync(dir, 0o500); // the folder will not take a new file
  let result;
  try {
    result = coworkVm.set(dir, false);
  } finally {
    fs.chmodSync(dir, 0o700);
  }

  assert.equal(result.ok, false);
  assert.match(result.error, /could not be written/);
  assert.equal(text(dir), before);
  assert.equal(coworkVm.read(dir), 'on');
  assert.deepEqual(beside(dir), []);
});
