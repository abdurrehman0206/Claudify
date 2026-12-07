'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tokenUsage = require('../src/main/tokenUsage');

const NOW = Date.parse('2026-12-07T12:00:00Z');
const daysAgo = (days) => new Date(NOW - days * 86400000).toISOString();

function turn(id, at, usage, extra = {}) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: at,
    requestId: `req_${id}`,
    message: {
      id,
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: 10,
        output_tokens: 100,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 10000,
        ...usage,
      },
    },
    ...extra,
  });
}

test('parseUsageLine reads assistant turns and nothing else', () => {
  const record = tokenUsage.parseUsageLine(turn('msg_a', daysAgo(1), {}));
  assert.deepEqual(record, {
    key: 'msg_a',
    at: NOW - 86400000,
    model: 'claude-opus-5-5',
    input: 10,
    output: 100,
    cacheWrite: 1000,
    cacheRead: 10000,
  });

  // A tool result that happens to contain a usage object is a user turn.
  const toolResult = JSON.stringify({
    type: 'user',
    timestamp: daysAgo(1),
    toolUseResult: { usage: { input_tokens: 5, output_tokens: 5 }, role: 'assistant' },
  });
  assert.equal(tokenUsage.parseUsageLine(toolResult), null);
  assert.equal(tokenUsage.parseUsageLine('{"type":"assistant","message":{"id":"msg_x","usage":{'), null, 'half-written line');
  assert.equal(tokenUsage.parseUsageLine(''), null);

  // Synthetic ids are only unique together with their request.
  const synthetic = tokenUsage.parseUsageLine(turn('3f2a', daysAgo(1), {}));
  assert.equal(synthetic.key, '3f2a:req_3f2a');
});

test('the same message seen many times counts once, at its largest', () => {
  const entries = new Map();
  const add = (line) => tokenUsage.merge(entries, tokenUsage.parseUsageLine(line), 'proj');

  // Streamed in three lines: the early ones carry a partial output count.
  assert.equal(add(turn('msg_a', daysAgo(1), { output_tokens: 3 })), true);
  assert.equal(add(turn('msg_a', daysAgo(1), { output_tokens: 250 })), true);
  assert.equal(add(turn('msg_a', daysAgo(1), { output_tokens: 250 })), false);
  // Copied into a forked subagent's transcript.
  assert.equal(add(turn('msg_a', daysAgo(1), { output_tokens: 3 })), false);

  assert.equal(entries.size, 1);
  assert.equal(entries.get('msg_a').output, 250);
  assert.equal(entries.get('msg_a').input, 10);
});

test('summarise splits into week, month and all time, by model and project', () => {
  const entries = new Map();
  const add = (line, project) => tokenUsage.merge(entries, tokenUsage.parseUsageLine(line), project);
  add(turn('msg_recent', daysAgo(2), {}), '-Users-a-app');
  add(turn('msg_month', daysAgo(20), {}), '-Users-a-app--claude-worktrees-x');
  add(turn('msg_old', daysAgo(200), { output_tokens: 7 }), '-Users-a-other');
  add(
    JSON.stringify({ type: 'assistant', timestamp: daysAgo(1), message: { id: 's1', model: '<synthetic>', usage: { output_tokens: 99999 } } }),
    '-Users-a-app'
  );

  const label = (project) => (project.startsWith('-Users-a-app') ? 'app' : 'other');
  const summary = tokenUsage.summarise(entries, NOW, label);

  assert.equal(summary.periods.week.messages, 1);
  assert.equal(summary.periods.month.messages, 2);
  assert.equal(summary.periods.all.messages, 3);
  assert.equal(summary.periods.week.output, 100);
  assert.equal(summary.periods.all.output, 207, 'placeholder turns are not usage');
  assert.equal(summary.periods.month.cacheRead, 20000);
  assert.equal(summary.earliest, NOW - 200 * 86400000);

  // The worktree's usage is the project's usage.
  assert.deepEqual(summary.breakdown.month.projects.map((entry) => [entry.name, entry.output]), [['app', 200]]);
  assert.deepEqual(summary.breakdown.all.projects.map((entry) => entry.name), ['app', 'other']);
  assert.equal(summary.breakdown.all.models[0].name, 'claude-opus-5-5');
});

test('the index survives a round trip to disk', () => {
  const entries = new Map();
  tokenUsage.merge(entries, tokenUsage.parseUsageLine(turn('msg_a', daysAgo(1), {})), 'proj a');
  tokenUsage.merge(entries, tokenUsage.parseUsageLine(turn('msg_b', daysAgo(3), { output_tokens: 5 })), 'proj b');
  const files = { '/x/a.jsonl': [10, 20, 10] };

  const restored = tokenUsage.deserialise(tokenUsage.serialise({ entries, files }));
  assert.deepEqual(restored.files, files);
  assert.deepEqual([...restored.entries], [...entries]);

  assert.equal(tokenUsage.deserialise('').entries.size, 0);
  assert.equal(tokenUsage.deserialise('not json\nx').entries.size, 0);
});

test('refreshIndex reads only what is new, and outlives pruned transcripts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudify-usage-'));
  try {
    const root = path.join(dir, 'projects');
    const indexFile = path.join(dir, 'data', 'usage-index.tsv');
    const session = path.join(root, '-Users-a-app', 'sid.jsonl');
    const subagent = path.join(root, '-Users-a-app', 'sid', 'subagents', 'workflows', 'wf_1', 'agent-1.jsonl');
    fs.mkdirSync(path.dirname(subagent), { recursive: true });

    fs.writeFileSync(session, [
      JSON.stringify({ type: 'user', message: { content: 'x'.repeat(50000) } }),
      turn('msg_1', daysAgo(1), { output_tokens: 3 }),
      turn('msg_1', daysAgo(1), { output_tokens: 80 }),
      turn('msg_2', daysAgo(1), {}),
      '',
    ].join('\n'));
    // The fork starts with a copy of the parent's history, then its own turn.
    fs.writeFileSync(subagent, [
      turn('msg_1', daysAgo(1), { output_tokens: 80 }),
      turn('msg_2', daysAgo(1), {}),
      turn('msg_3', daysAgo(1), { output_tokens: 40 }, { isSidechain: true }),
      '',
    ].join('\n'));

    const read = [];
    const first = await tokenUsage.refreshIndex({ root, indexFile, onProgress: (done, total) => read.push([done, total]) });
    assert.equal(first.entries.size, 3);
    assert.equal(tokenUsage.summarise(first.entries, NOW).periods.all.output, 220);
    assert.equal(first.entries.get('msg_3').project, '-Users-a-app');
    assert.ok(read.length > 0 && read.at(-1)[0] === read.at(-1)[1]);

    // Nothing changed: nothing is read.
    const quiet = [];
    await tokenUsage.refreshIndex({ root, indexFile, onProgress: (...args) => quiet.push(args) });
    assert.deepEqual(quiet, []);

    // A line is appended, and another is only half written.
    fs.appendFileSync(session, `${turn('msg_4', daysAgo(0), { output_tokens: 9 })}\n${turn('msg_5', daysAgo(0), {}).slice(0, 40)}`);
    const appended = [];
    const second = await tokenUsage.refreshIndex({ root, indexFile, onProgress: (done, total) => appended.push(total) });
    assert.equal(second.entries.size, 4, 'the half-written line waits');
    assert.ok(appended[0] < 1000, `only the appended bytes are read, not ${appended[0]}`);

    fs.appendFileSync(session, `${turn('msg_5', daysAgo(0), {}).slice(40)}\n`);
    const third = await tokenUsage.refreshIndex({ root, indexFile });
    assert.equal(third.entries.size, 5, 'and is read whole once finished');

    // Claude prunes the transcripts. The usage is still known.
    fs.rmSync(path.join(root, '-Users-a-app'), { recursive: true });
    const pruned = await tokenUsage.refreshIndex({ root, indexFile });
    assert.equal(pruned.entries.size, 5);
    assert.deepEqual(pruned.files, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
