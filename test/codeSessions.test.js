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

function transcript(id, lines, folder = '-Users-a-app') {
  const file = path.join(sandbox.claudeConfig, 'projects', folder, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'));
}

test.before(() => {
  transcript(LIVE, [{ type: 'user', cwd: '/Users/a/app/.claude/worktrees/brave-rhodes', gitBranch: 'main', message: { content: 'fix the build' } }]);
  // What a session's subagents and tools leave beside its transcript.
  const side = path.join(sandbox.claudeConfig, 'projects', '-Users-a-app', LIVE, 'subagents');
  fs.mkdirSync(side, { recursive: true });
  fs.writeFileSync(path.join(side, 'agent-1.jsonl'), Buffer.alloc(300000, 1));
  transcript(ORPHAN, [
    { type: 'user', isCompactSummary: true, cwd: '/Users/a/app', message: { content: 'This session is being continued' } },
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
  assert.equal(live.cwd, '/Users/a/app/.claude/worktrees/brave-rhodes');
  assert.equal(live.projectRoot, '/Users/a/app', 'a worktree session belongs to its project');
  assert.equal(live.gitBranch, 'main');
  assert.ok(live.bytes >= 300000, 'size counts the folder beside the transcript');
  assert.ok(live.transcriptBytes < 100000);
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

test('project folders get readable names, with worktrees folded in', async () => {
  const { sessions } = await codeSessions.listSessions([PROFILE]);
  const label = codeSessions.projectLabels(sessions);
  assert.equal(label('-Users-a-app'), 'app');
  assert.equal(label('-Users-a-app--claude-worktrees-quiet-fox'), 'app');
  assert.equal(label('-somewhere-else-entirely'), 'somewhere-else-entirely');

  assert.equal(codeSessions.projectRoot('/Users/a/app'), '/Users/a/app');
  assert.equal(codeSessions.projectRoot('/Users/a/app/.claude-worktrees/x'), '/Users/a/app');
  assert.equal(codeSessions.projectRoot(null), null);
});

test('a session that opens with an oversized line still gets its project', async () => {
  const BIG = '44444444-4444-4444-8444-444444444444';
  // The first line alone is longer than the head that is read, so it never
  // parses - which is how the largest sessions used to end up nameless.
  transcript(BIG, [
    { type: 'user', cwd: '/Users/a/big "quoted" project', gitBranch: 'feat/x', message: { content: 'y'.repeat(200 * 1024) } },
  ], '-Users-a-big--quoted--project');
  const { sessions } = await codeSessions.listSessions([PROFILE]);
  const big = sessions.find((session) => session.id === BIG);
  assert.equal(big.cwd, '/Users/a/big "quoted" project');
  assert.equal(big.gitBranch, 'feat/x');
  assert.equal(big.projectName, 'big "quoted" project');
});

test('resume links are only built for real session ids', () => {
  assert.equal(codeSessions.resumeURL(LIVE), `claude://resume?session=${LIVE}`);
  assert.throws(() => codeSessions.resumeURL('x --remote-debugging-port=1'));
});
