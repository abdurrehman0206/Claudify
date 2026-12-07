'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

// Token usage, read out of Claude Code's own transcripts.
//
// Every assistant turn in a transcript carries the usage the API reported for
// it. Adding those up is the whole idea; three things make it less simple than
// it sounds, and each was measured on a real store before this was written.
//
//  1. The same message is written many times. A response is logged once per
//     content block as it streams, each line repeating the message id, and the
//     early lines carry a partial output count. Worse, a forked subagent's
//     transcript starts with a copy of its parent's history. On a store of 1.8
//     million usage lines only 330 thousand were distinct messages - so usage
//     is keyed by message id, across every file, keeping the largest figure
//     seen for each.
//
//  2. The store is large. Subagent and workflow transcripts live in folders
//     beside each session and outweigh the sessions themselves several times
//     over; tens of GB is ordinary. A full read takes about a minute, so it is
//     done once, in slices that leave the app responsive, and after that only
//     the bytes appended since the last read are looked at.
//
//  3. Claude prunes transcripts. The index is Claudify's own file, so a
//     message counted once stays counted after its transcript is gone - which
//     is what lets "all time" mean more than "what is still on disk".
//
// Nothing here writes anywhere but Claudify's own data folder.

const INDEX_VERSION = 1;
const CHUNK_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86400000;

/** One usage record out of a transcript line, or null when it has none. */
function parseUsageLine(line) {
  // Cheap rejection first: most lines are tool output and user turns, some of
  // them megabytes long, and parsing those to find nothing is the whole cost.
  if (line.length < 60 || !line.includes('"usage"') || !line.includes('"assistant"')) {
    return null;
  }

  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (!record || record.type !== 'assistant') return null;

  const message = record.message;
  const usage = message && message.usage;
  if (!usage || typeof message.id !== 'string') return null;

  const at = Date.parse(record.timestamp);
  if (!Number.isFinite(at)) return null;

  const count = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
  return {
    // Real message ids are globally unique. Anything else (a synthetic turn)
    // is only unique together with its request.
    key: message.id.startsWith('msg_') ? message.id : `${message.id}:${record.requestId || ''}`,
    at,
    model: typeof message.model === 'string' ? message.model : 'unknown',
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
  };
}

/**
 * Folds a record into the index, keeping the largest count seen per field.
 * Returns true when it changed anything. Idempotent, which is what makes
 * re-reading a file - or reading the same message from six files - harmless.
 */
function merge(entries, record, project) {
  const existing = entries.get(record.key);
  if (!existing) {
    entries.set(record.key, {
      at: record.at,
      model: record.model,
      project,
      input: record.input,
      output: record.output,
      cacheWrite: record.cacheWrite,
      cacheRead: record.cacheRead,
    });
    return true;
  }

  let changed = false;
  for (const field of ['input', 'output', 'cacheWrite', 'cacheRead']) {
    if (record[field] > existing[field]) {
      existing[field] = record[field];
      changed = true;
    }
  }
  return changed;
}

function emptyTotals() {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, messages: 0 };
}

function addTo(totals, entry) {
  totals.input += entry.input;
  totals.output += entry.output;
  totals.cacheWrite += entry.cacheWrite;
  totals.cacheRead += entry.cacheRead;
  totals.messages += 1;
}

const PERIODS = [
  ['week', 7],
  ['month', 30],
  ['all', Infinity],
];

/**
 * Totals for the last 7 days, the last 30, and everything, each broken down
 * by model and by project. `labelFor` turns a stored project key into
 * something readable.
 */
function summarise(entries, now = Date.now(), labelFor = (project) => project) {
  const periods = {};
  const groups = {};
  for (const [name] of PERIODS) {
    periods[name] = emptyTotals();
    groups[name] = { model: new Map(), project: new Map() };
  }

  let earliest = null;
  for (const entry of entries.values()) {
    // "<synthetic>" turns are Claude Code's own placeholders, not API calls.
    if (entry.model.startsWith('<')) continue;
    if (earliest === null || entry.at < earliest) earliest = entry.at;

    const age = now - entry.at;
    for (const [name, days] of PERIODS) {
      if (age > days * DAY_MS) continue;
      addTo(periods[name], entry);
      for (const [kind, key] of [['model', entry.model], ['project', labelFor(entry.project)]]) {
        const bucket = groups[name][kind];
        if (!bucket.has(key)) bucket.set(key, emptyTotals());
        addTo(bucket.get(key), entry);
      }
    }
  }

  const ranked = (bucket) =>
    [...bucket]
      .map(([name, totals]) => ({ name, ...totals }))
      .sort((a, b) => b.output - a.output);

  const breakdown = {};
  for (const [name] of PERIODS) {
    breakdown[name] = {
      models: ranked(groups[name].model),
      projects: ranked(groups[name].project),
    };
  }
  return { periods, breakdown, earliest, messages: entries.size };
}

// ----------------------------------------------------------- persistence
//
// A header line of JSON, then one line per message. Plain text on purpose:
// it is a few hundred thousand short lines, loads in a fraction of a second,
// and can be read by a person when a number looks wrong.

function serialise(index) {
  const models = [];
  const projects = [];
  const indexOf = (list, value) => {
    let at = list.indexOf(value);
    if (at === -1) at = list.push(value) - 1;
    return at;
  };

  const lines = [];
  for (const [key, e] of index.entries) {
    lines.push(
      [
        key,
        Math.round(e.at / 1000),
        indexOf(models, e.model),
        indexOf(projects, e.project),
        e.input,
        e.output,
        e.cacheWrite,
        e.cacheRead,
      ].join('\t')
    );
  }
  const header = JSON.stringify({ version: INDEX_VERSION, models, projects, files: index.files });
  return `${header}\n${lines.join('\n')}\n`;
}

function deserialise(text) {
  const empty = { entries: new Map(), files: {} };
  const end = text.indexOf('\n');
  if (end === -1) return empty;

  let header;
  try {
    header = JSON.parse(text.slice(0, end));
  } catch {
    return empty;
  }
  if (!header || header.version !== INDEX_VERSION) return empty;

  const entries = new Map();
  for (const line of text.slice(end + 1).split('\n')) {
    if (!line) continue;
    const f = line.split('\t');
    if (f.length !== 8) continue;
    entries.set(f[0], {
      at: Number(f[1]) * 1000,
      model: header.models[Number(f[2])] || 'unknown',
      project: header.projects[Number(f[3])] || '',
      input: Number(f[4]),
      output: Number(f[5]),
      cacheWrite: Number(f[6]),
      cacheRead: Number(f[7]),
    });
  }
  return { entries, files: header.files || {} };
}

async function loadIndex(file) {
  try {
    return deserialise(await fsp.readFile(file, 'utf8'));
  } catch {
    return { entries: new Map(), files: {} };
  }
}

async function saveIndex(file, index) {
  const temp = `${file}.tmp`;
  await fsp.writeFile(temp, serialise(index), 'utf8');
  await fsp.rename(temp, file);
}

// ---------------------------------------------------------------- reading

/** Every transcript under the projects folder, at any depth. */
async function listTranscripts(root) {
  const found = [];
  const queue = [root];
  while (queue.length) {
    const batch = queue.splice(0, 16);
    await Promise.all(
      batch.map(async (dir) => {
        let entries;
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            queue.push(full);
          } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            try {
              const stat = await fsp.stat(full);
              found.push({ file: full, size: stat.size, mtimeMs: stat.mtimeMs });
            } catch {
              /* removed while we were looking */
            }
          }
        }
      })
    );
  }
  return found;
}

/** The project folder a transcript sits under: the first level below `root`. */
function projectOf(root, file) {
  return path.relative(root, file).split(path.sep)[0] || '';
}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Reads a transcript from `from` to its end, folding every usage line into
 * `entries`. Returns the offset just past the last complete line, so a line
 * still being written is picked up whole next time rather than half now.
 */
async function readTranscript(file, from, entries, project, onBytes) {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let position = from;
    let consumed = from;
    let carry = Buffer.alloc(0);
    let changed = false;

    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      position += bytesRead;

      const data = carry.length
        ? Buffer.concat([carry, buffer.subarray(0, bytesRead)])
        : buffer.subarray(0, bytesRead);
      const lastNewline = data.lastIndexOf(10);
      if (lastNewline === -1) {
        carry = Buffer.from(data); // one line longer than a chunk; keep going
        continue;
      }

      for (const line of data.toString('utf8', 0, lastNewline).split('\n')) {
        const record = parseUsageLine(line);
        if (record && merge(entries, record, project)) changed = true;
      }
      consumed += lastNewline + 1;
      carry = Buffer.from(data.subarray(lastNewline + 1));

      if (onBytes) onBytes(bytesRead);
      // Parsing is synchronous work in Electron's main process. Stepping aside
      // after every chunk is what keeps the window responsive through a first
      // read that takes about a minute.
      await yieldToEventLoop();
    }
    return { offset: consumed, changed };
  } finally {
    await handle.close();
  }
}

/**
 * Brings the index up to date with the transcript store and returns it.
 * Only files that grew or changed are read, and those only from where the
 * last read stopped. `onProgress(doneBytes, totalBytes)` is called as it goes.
 */
async function refreshIndex({ root, indexFile, onProgress, index: held }) {
  // `held` is the index from a previous call, when the caller kept it. Loading
  // it is the larger part of a refresh that finds little or nothing new.
  const index = held || (await loadIndex(indexFile));
  const transcripts = await listTranscripts(root);

  const pending = [];
  let totalBytes = 0;
  for (const transcript of transcripts) {
    const known = index.files[transcript.file];
    // [size, mtimeMs, offset]. A file that shrank was rewritten: start over,
    // which costs nothing but time since merging is idempotent.
    const unchanged = known && known[0] === transcript.size && known[1] === transcript.mtimeMs;
    if (unchanged) continue;
    const from = known && transcript.size >= known[2] ? known[2] : 0;
    pending.push({ ...transcript, from });
    totalBytes += transcript.size - from;
  }

  let doneBytes = 0;
  let dirty = false;
  for (const transcript of pending) {
    try {
      const { offset, changed } = await readTranscript(
        transcript.file,
        transcript.from,
        index.entries,
        projectOf(root, transcript.file),
        (bytes) => {
          doneBytes += bytes;
          if (onProgress) onProgress(Math.min(doneBytes, totalBytes), totalBytes);
        }
      );
      index.files[transcript.file] = [transcript.size, transcript.mtimeMs, offset];
      if (changed) dirty = true;
    } catch {
      /* unreadable or gone: try again next time */
    }
  }

  // Forget the bookkeeping for files that no longer exist - but not their
  // messages. Those are the history the store itself no longer has.
  const present = new Set(transcripts.map((transcript) => transcript.file));
  for (const file of Object.keys(index.files)) {
    if (!present.has(file)) {
      delete index.files[file];
      dirty = true;
    }
  }

  if (pending.length || dirty) {
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    await saveIndex(indexFile, index);
  }
  index.changed = Boolean(pending.length || dirty);
  return index;
}

module.exports = {
  parseUsageLine,
  merge,
  summarise,
  serialise,
  deserialise,
  listTranscripts,
  refreshIndex,
};
