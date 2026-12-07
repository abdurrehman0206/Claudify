'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const sandbox = require('./support/sandbox');
const codeSessions = require('../src/main/codeSessions');

const LIVE = '11111111-1111-4111-8111-111111111111';
const PRUNED = '22222222-2222-4222-8222-222222222222';
const ORPHAN = '33333333-3333-4333-8333-333333333333';

const PROFILE = { id: 'work', name: 'Work' };
const recordsDir = path.join(sandbox.userData, 'Profiles', 'work', 'claude-code-sessions', 'account', 'workspace');
const record = (name) => path.join(recordsDir, name);

function transcript(id, lines) {
  const file = path.join(sandbox.claudeConfig, 'projects', '-Users-a-app', `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'));
}

test.before(() => {
  transcript(LIVE, [{ type: 'user', cwd: '/Users/a/app', gitBranch: 'main', message: { content: 'fix the build' } }]);
  transcript(ORPHAN, [
    { type: 'user', isCompactSummary: true, cwd: '/Users/a/other', message: { content: 'This session is being continued' } },
    { type: 'user', message: { content: [{ type: 'text', text: 'the real first prompt' }] } },
  ]);

  // Real records are a few hundred KB, nearly all of it an embedded MCP
  // config. The fields wanted here are written *after* it, on purpose: this
  // is the layout a head-only read would silently get wrong.
  sandbox.writeJSON(record('live.json'), {
    remoteMcpServersConfig: { padding: 'x'.repeat(200 * 1024) },
    cliSessionId: LIVE,
    title: 'Renamed by hand',
    titleSource: 'user',
    isArchived: false,
  });
  sandbox.writeJSON(record('pruned.json'), {
    cliSessionId: PRUNED,
    title: 'Old archived one',
    isArchived: true,
    cwd: '/Users/a/gone',
    lastActivityAt: 1700000000000,
  });
  fs.writeFileSync(record('half-written.json'), '{"cliSessionId": "');
});

test('one pass lists sessions with owners, titles and the archived group', async () => {
  const result = await codeSessions.listSessions([PROFILE]);
  assert.equal(result.available, true);
  assert.equal(result.retentionDays, 30);

  const byId = new Map(result.sessions.map((session) => [session.id, session]));
  assert.equal(byId.size, 2);

  const live = byId.get(LIVE);
  assert.equal(live.title, 'Renamed by hand');
  assert.equal(live.cwd, '/Users/a/app');
  assert.equal(live.gitBranch, 'main');
  assert.deepEqual(live.owners, [{ id: 'work', label: 'Work' }]);

  const orphan = byId.get(ORPHAN);
  assert.deepEqual(orphan.owners, []);
  assert.equal(orphan.title, 'the real first prompt', 'compaction preambles are not titles');

  assert.equal(result.archived.length, 1);
  assert.equal(result.archived[0].sessionId, PRUNED);
  assert.equal(result.archived[0].hasTranscript, false);
  assert.equal(result.archived[0].profileId, 'work');
});

test('a record that changes on disk is re-read', async () => {
  sandbox.writeJSON(record('live.json'), { cliSessionId: LIVE, title: 'Renamed again', isArchived: true });
  const result = await codeSessions.listSessions([PROFILE]);
  assert.equal(result.sessions.find((session) => session.id === LIVE).title, 'Renamed again');
  assert.equal(result.archived.length, 2);
});

test('unarchive refuses a running profile and anything outside its records', () => {
  const file = record('pruned.json');
  const before = fs.readFileSync(file, 'utf8');

  assert.equal(codeSessions.unarchive(file, { profileId: 'work', profileRunning: true }).ok, false);

  const outside = path.join(sandbox.root, 'victim.json');
  fs.writeFileSync(outside, '{"isArchived":true}');
  assert.equal(codeSessions.unarchive(outside, { profileId: 'work', profileRunning: false }).ok, false);
  assert.equal(codeSessions.unarchive(file, { profileId: 'other', profileRunning: false }).ok, false);
  assert.equal(
    codeSessions.unarchive(path.join(recordsDir, '..', '..', '..', 'config.json'), { profileId: 'work', profileRunning: false }).ok,
    false
  );

  assert.equal(fs.readFileSync(outside, 'utf8'), '{"isArchived":true}');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('unarchive clears one flag and keeps the original beside it', () => {
  const file = record('pruned.json');
  const before = fs.readFileSync(file, 'utf8');

  const result = codeSessions.unarchive(file, { profileId: 'work', profileRunning: false });
  assert.deepEqual(result, { ok: true, title: 'Old archived one' });

  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after, { ...JSON.parse(before), isArchived: false });

  const leftovers = fs.readdirSync(recordsDir).filter((name) => name.startsWith('pruned.json.'));
  assert.equal(leftovers.length, 1);
  assert.match(leftovers[0], /\.bak-/);
  assert.equal(fs.readFileSync(path.join(recordsDir, leftovers[0]), 'utf8'), before);

  assert.equal(codeSessions.unarchive(file, { profileId: 'work', profileRunning: false }).ok, false, 'no longer archived');
});

test('resume links are only built for real session ids', () => {
  assert.equal(codeSessions.resumeURL(LIVE), `claude://resume?session=${LIVE}`);
  assert.throws(() => codeSessions.resumeURL('x --remote-debugging-port=1'));
});
