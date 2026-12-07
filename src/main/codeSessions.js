'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const paths = require('./paths');
const diskUsage = require('./diskUsage');

// Claude Code keeps its transcripts in ~/.claude/projects, which lives in the
// OS home directory rather than the Electron user-data directory. That single
// fact is what makes this work: the store is *already* shared by every Claudify
// profile, so nothing has to be copied between them.
//
// Handing a session to a profile is done by launching that profile with
// Claude's own `claude://resume?session=<id>` deep link, so Claude performs the
// import itself through a supported path.
//
// This module is read-only with exactly one exception: `unarchive` clears the
// isArchived flag on a session record. That write is kept as narrow as the
// problem allows -- one boolean, one file, the original kept beside it, only
// inside a profile's own session folder, and refused while that profile runs.
//
// Everything that reads is asynchronous. This runs in Electron's main process,
// where a synchronous pass over a few hundred files stalls the whole app, and
// the Sessions tab repeats it on a timer for as long as it is open.

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEAD_BYTES = 64 * 1024;

function configRoot() {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  return configDir && configDir.trim()
    ? configDir
    : path.join(os.homedir(), '.claude');
}

function projectsRoot() {
  return path.join(configRoot(), 'projects');
}

const DEFAULT_RETENTION_DAYS = 30;

/**
 * Claude Code deletes transcripts older than `cleanupPeriodDays` (30 by
 * default). That, not profile switching, is what actually loses history for
 * good: once a transcript is pruned there is nothing left to hand to any
 * profile. Surfacing the remaining window is the only useful warning we can
 * give, since the deletion happens outside Claudify entirely.
 */
async function retentionDays() {
  try {
    const raw = await fsp.readFile(path.join(configRoot(), 'settings.json'), 'utf8');
    const value = Number(JSON.parse(raw).cleanupPeriodDays);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_RETENTION_DAYS;
  } catch {
    return DEFAULT_RETENTION_DAYS;
  }
}

function isSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value);
}

/** Reads the first chunk of a transcript without pulling a 40 MB file into memory. */
async function readHead(file) {
  let handle;
  try {
    handle = await fsp.open(file, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } catch {
    return '';
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/** Pulls plain text out of a message body, which may be a string or content blocks. */
function messageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join(' ');
  }
  return '';
}

function summarise(text, limit = 120) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1)}…`;
}

// Both caches are keyed by path and invalidated on mtime or size change, so a
// refresh only re-reads files that actually moved. That is what makes polling
// cheap: a session's record and the head of its transcript are both settled
// long before the session is, and most sessions are not being used right now.
const describeCache = new Map();
const recordCache = new Map();
const sidecarCache = new Map();

/**
 * Size of the folder that sits beside a transcript and shares its id.
 *
 * That folder is where a session's subagents, workflows and saved tool results
 * go, and it is routinely several times the size of the transcript itself. A
 * session's size without it is a small fraction of what the session costs.
 *
 * Remembered against the transcript's own mtime and size - the folder only
 * grows while the session is active, and then the transcript moves too - with
 * a time limit as well, for the subagent that is still writing after the main
 * conversation has gone quiet.
 */
async function sidecarBytes(directory, stat) {
  const hit = sidecarCache.get(directory);
  const fresh =
    hit &&
    hit.mtimeMs === stat.mtimeMs &&
    hit.size === stat.size &&
    Date.now() - hit.at < 10 * 60 * 1000;
  if (fresh) return hit.bytes;

  const bytes = await diskUsage.directorySize(directory);
  sidecarCache.set(directory, { mtimeMs: stat.mtimeMs, size: stat.size, at: Date.now(), bytes });
  return bytes;
}

/**
 * The project a working directory belongs to. A session started in a git
 * worktree runs in <project>/.claude/worktrees/<name>, and grouping those
 * under their own names scatters one project across a dozen entries.
 */
function projectRoot(cwd) {
  if (!cwd) return null;
  const match = cwd.match(/^(.*?)[\\/]\.claude(?:[\\/]|-)worktrees[\\/]/);
  return match ? match[1] : cwd;
}

/** Drops cache entries for files that no longer exist. */
function prune(cache, seen) {
  for (const file of cache.keys()) {
    if (!seen.has(file)) cache.delete(file);
  }
}

async function describeTranscriptCached(file, stat) {
  const hit = describeCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.detail;
  }
  const detail = await describeTranscript(file);
  describeCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, detail });
  return detail;
}

/**
 * Derives what we can from the head of a transcript: the working directory it
 * ran in, the git branch, and the first thing the user actually asked, which
 * makes a far better label than a UUID.
 */
async function describeTranscript(file) {
  const head = await readHead(file);
  if (!head) return {};

  const result = {};
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue; // a trailing partial line from the fixed-size read
    }

    if (!result.cwd && typeof record.cwd === 'string') result.cwd = record.cwd;
    if (!result.gitBranch && record.gitBranch) result.gitBranch = record.gitBranch;
    if (!result.version && record.version) result.version = record.version;
    if (!result.startedAt && record.timestamp) result.startedAt = record.timestamp;

    // Only used when Claude has no title of its own. Compaction preambles
    // ("This session is being continued from a previous conversation…") are
    // user turns the user never wrote, and they open more than half of all
    // transcripts, so taking the first user message naively labelled most
    // sessions identically and uselessly.
    const isSynthetic =
      record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true;

    if (!result.title && record.type === 'user' && record.isSidechain !== true && !isSynthetic) {
      const text = summarise(messageText(record.message));
      // Skip command wrappers and system-injected turns; they make poor titles.
      if (text && !text.startsWith('<') && !/^Caveat: The messages below/i.test(text)) {
        result.title = text;
      }
    }

    if (result.cwd && result.title) break;
  }

  // The biggest sessions tend to open with a line longer than the head - a
  // compaction summary, a pasted file - so no line of it parses and the working
  // directory is never seen. It is still there in the text. An unescaped
  // "cwd":" can only be a real key: inside a string the quotes are escaped.
  for (const [field, key] of [['cwd', 'cwd'], ['gitBranch', 'gitBranch']]) {
    if (result[field]) continue;
    const match = new RegExp(`"${key}":"((?:\\\\.|[^"\\\\])*)"`).exec(head);
    if (!match) continue;
    try {
      result[field] = JSON.parse(`"${match[1]}"`);
    } catch {
      /* not a well-formed string after all */
    }
  }
  return result;
}

/**
 * What Claude itself knows about a session, from one of its own records.
 *
 * Its title is far better than anything derivable from the transcript: it is
 * what the sidebar shows, and it is the one the user set when they renamed a
 * session by hand.
 *
 * The whole file is parsed. Records used to be small enough that their first
 * 64 KB was the whole thing; they now run to a few hundred KB each, most of it
 * an embedded MCP config, and nothing guarantees the fields wanted here stay
 * near the top. Parsing once per change and keeping only these few fields costs
 * less than it sounds and cannot silently start missing titles.
 */
async function readRecord(file) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    recordCache.delete(file);
    return null;
  }

  const hit = recordCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;

  let value = null;
  try {
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      value = {
        cliSessionId: isSessionId(parsed.cliSessionId) ? parsed.cliSessionId : null,
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : null,
        title: typeof parsed.title === 'string' ? parsed.title.trim() : '',
        titleSource: parsed.titleSource || null,
        archived: parsed.isArchived === true,
        cwd: typeof parsed.cwd === 'string' ? parsed.cwd : null,
        lastActivityAt: parsed.lastActivityAt || parsed.createdAt || null,
      };
    }
  } catch {
    value = null; // mid-write, or not a record at all
  }

  recordCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

async function directoriesIn(dir) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Where a profile keeps its session records. */
function recordsRoot(profileId) {
  return path.join(paths.dataDirectory(profileId), 'claude-code-sessions');
}

/**
 * Every session record in every profile: claude-code-sessions/<account>/
 * <workspace>/<record>.json. `profiles` includes the main install.
 */
async function scanRecords(profiles) {
  const found = [];
  const seen = new Set();

  await Promise.all(
    (profiles || []).map(async (profile) => {
      const root = recordsRoot(profile.id);
      for (const account of await directoriesIn(root)) {
        for (const workspace of await directoriesIn(path.join(root, account))) {
          const dir = path.join(root, account, workspace);
          let files;
          try {
            files = await fsp.readdir(dir);
          } catch {
            continue;
          }
          for (const name of files) {
            if (!name.endsWith('.json')) continue;
            const file = path.join(dir, name);
            seen.add(file);
            const record = await readRecord(file);
            if (record) {
              found.push({ file, profileId: profile.id, profileName: profile.name, record });
            }
          }
        }
      }
    })
  );

  prune(recordCache, seen);
  return found;
}

/**
 * Which profiles already hold each transcript. A session that no profile holds
 * is the interesting case: it exists on disk but is not in anyone's list, which
 * is exactly what an account switch strands.
 */
function ownersBySession(records) {
  const owners = new Map();
  const known = new Map(); // cliSessionId -> record

  for (const { profileId, profileName, record } of records) {
    if (!record.cliSessionId) continue;

    const list = owners.get(record.cliSessionId) || [];
    if (!list.some((entry) => entry.id === profileId)) {
      list.push({ id: profileId, label: profileName });
    }
    owners.set(record.cliSessionId, list);

    // Prefer a title the user set themselves over an auto-generated one.
    const existing = known.get(record.cliSessionId);
    const better =
      !existing ||
      (record.titleSource === 'user' && existing.titleSource !== 'user') ||
      (!existing.title && record.title);
    if (better && record.title) known.set(record.cliSessionId, record);
  }
  return { owners, known };
}

/** Every transcript in ~/.claude/projects, or null when there is no store. */
async function scanTranscripts() {
  const root = projectsRoot();
  let projects;
  try {
    projects = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }

  const seen = new Set();
  const seenSidecars = new Set();
  const perProject = await Promise.all(
    projects
      .filter((dir) => dir.isDirectory())
      .map(async (dir) => {
        const projectPath = path.join(root, dir.name);
        let entries;
        try {
          entries = await fsp.readdir(projectPath, { withFileTypes: true });
        } catch {
          return [];
        }

        const found = [];
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const id = entry.name.slice(0, -'.jsonl'.length);
          if (!isSessionId(id)) continue; // skip sidechain/aux files

          const file = path.join(projectPath, entry.name);
          let stat;
          try {
            stat = await fsp.stat(file);
          } catch {
            continue;
          }
          if (stat.size === 0) continue;

          seen.add(file);
          const sidecar = path.join(projectPath, id);
          seenSidecars.add(sidecar);
          found.push({
            id,
            project: dir.name,
            stat,
            detail: await describeTranscriptCached(file, stat),
            sidecarBytes: await sidecarBytes(sidecar, stat),
          });
        }
        return found;
      })
  );

  prune(describeCache, seen);
  prune(sidecarCache, seenSidecars);
  return perProject.flat();
}

/**
 * Everything the Sessions tab shows, from one pass over the disk: every
 * resumable session newest first, and every archived one.
 *
 * `profiles` is every profile including the main install.
 */
async function listSessions(profiles) {
  const [transcripts, records, keepDays] = await Promise.all([
    scanTranscripts(),
    scanRecords(profiles),
    retentionDays(),
  ]);

  const { owners, known } = ownersBySession(records);
  const sessions = (transcripts || []).map(({ id, project, stat, detail, sidecarBytes: sideBytes }) => {
    const record = known.get(id);
    const ageDays = (Date.now() - stat.mtimeMs) / 86400000;
    const transcriptBytes = diskUsage.sizeOf(stat);
    return {
      id,
      project,
      cwd: detail.cwd || null,
      projectRoot: projectRoot(detail.cwd),
      // Claude's own title first: it is what its sidebar shows and what the
      // user set if they renamed the session themselves.
      title: (record && record.title) || detail.title || null,
      titleSource: record ? record.titleSource : null,
      archived: Boolean(record && record.archived),
      gitBranch: detail.gitBranch || null,
      startedAt: detail.startedAt || null,
      lastActivityAt: stat.mtime.toISOString(),
      // What the session takes up: its transcript, plus everything its
      // subagents and tools left in the folder beside it.
      bytes: transcriptBytes + sideBytes,
      transcriptBytes,
      owners: owners.get(id) || [],
      expiresInDays: Math.max(0, Math.ceil(keepDays - ageDays)),
    };
  });
  sessions.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));

  // A name for every session's project, including those whose transcript never
  // says where it ran: the folder it is filed under is a flattened path, and a
  // sibling session usually gives the real one.
  const labelFor = projectLabels(sessions);
  for (const session of sessions) session.projectName = labelFor(session.project);

  // Archived sessions come from the records rather than the transcripts,
  // because archiving is recorded there and an archived session may well have
  // outlived its transcript.
  const withTranscript = new Set(sessions.map((session) => session.id));
  const archived = records
    .filter(({ record }) => record.archived)
    .map(({ file, profileId, profileName, record }) => ({
      file,
      profileId,
      profileName,
      sessionId: record.cliSessionId || record.sessionId || null,
      title: record.title || null,
      cwd: record.cwd,
      lastActivityAt: record.lastActivityAt,
      // Archiving does not stop the transcript being pruned on its own
      // schedule, so an old archived session can come back as an entry with no
      // conversation left behind it. Saying so beats a silent empty session.
      hasTranscript: Boolean(record.cliSessionId && withTranscript.has(record.cliSessionId)),
    }));
  archived.sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt)));

  return {
    available: transcripts !== null,
    root: projectsRoot(),
    retentionDays: keepDays,
    sessions,
    archived,
  };
}

/**
 * Brings an archived session back by clearing the flag on Claude's own record.
 *
 * This is the one place Claudify writes into Claude's storage, so it is kept
 * as narrow as possible: one boolean, on one file, with the original kept
 * beside it. Two refusals guard it. It will not run while that profile is
 * running, because Claude holds its session list in memory and would write it
 * straight back out. And it will only touch a .json file inside that profile's
 * own session folder, whatever path it is handed - the caller is the UI, and
 * "the UI only ever sends sensible paths" is not a guarantee worth relying on
 * for a write.
 */
function unarchive(file, { profileId, profileRunning }) {
  if (profileRunning) {
    return {
      ok: false,
      error: 'Quit that profile first. Claude keeps its session list in memory while running and would undo the change.',
    };
  }

  const root = path.resolve(recordsRoot(profileId));
  const target = path.resolve(String(file || ''));
  if (!target.startsWith(root + path.sep) || !target.endsWith('.json')) {
    return { ok: false, error: 'That is not a session record of this profile.' };
  }

  let record;
  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
    record = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: `Could not read that session record: ${error.message}` };
  }

  if (!record || record.isArchived !== true) {
    return { ok: false, error: 'That session is not archived.' };
  }

  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(`${target}.bak-${stamp}`, raw, 'utf8');
    record.isArchived = false;
    // Written beside the record and renamed over it, so a crash mid-write
    // cannot leave Claude a truncated file to choke on.
    const temp = `${target}.tmp-${stamp}`;
    fs.writeFileSync(temp, JSON.stringify(record, null, 2), 'utf8');
    fs.renameSync(temp, target);
    return { ok: true, title: record.title || null };
  } catch (error) {
    return { ok: false, error: `Could not update that session record: ${error.message}` };
  }
}

/** The deep link Claude itself handles: it imports the session and opens it. */
function resumeURL(sessionId) {
  if (!isSessionId(sessionId)) {
    throw new Error(`Refusing to build a resume link for "${sessionId}".`);
  }
  return `claude://resume?session=${sessionId}`;
}

/**
 * Readable names for the folders under ~/.claude/projects, which are working
 * directories with every separator flattened to "-" and so cannot be turned
 * back into paths. Where a transcript recorded its real directory that is
 * used; otherwise the folder name minus the home prefix is the best there is.
 */
function projectLabels(sessions) {
  const home = os.homedir().replace(/[^A-Za-z0-9]/g, '-');
  const labels = new Map();
  const base = (value) => String(value).split(/[\\/]/).filter(Boolean).pop() || String(value);

  for (const session of sessions || []) {
    if (session.projectRoot) labels.set(session.project, base(session.projectRoot));
  }
  return (folder) => {
    if (labels.has(folder)) return labels.get(folder);
    // A worktree's folder is its project's folder plus a suffix.
    const parent = folder.replace(/--claude-worktrees-.*$/, '');
    if (labels.has(parent)) return labels.get(parent);
    const trimmed = parent.startsWith(home) ? parent.slice(home.length) : parent;
    return trimmed.replace(/^-+/, '') || folder;
  };
}

module.exports = {
  projectsRoot,
  projectRoot,
  projectLabels,
  unarchive,
  retentionDays,
  isSessionId,
  listSessions,
  resumeURL,
};
