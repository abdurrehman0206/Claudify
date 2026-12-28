'use strict';

const fs = require('fs');
const path = require('path');

// Claude Desktop keeps a Linux virtual machine in every data directory that
// has had Cowork: about 12 GB of image that it fetches in the background, and
// fetches again whenever it finds it missing. Moving the image to the Trash
// therefore buys nothing by itself - the folder still holds the marker that
// says "this profile uses the VM", and the next start puts the image back.
//
// What does stop it is Claude's own preference for the VM, in
// claude_desktop_config.json. In Claude's words: "Set to false to turn off the
// workspace VM, and with it tasks on this computer. True is the same as
// unset." With it false Claude will not download the image, will not start
// the VM, and deletes the image it has the next time it opens.
//
// This module reads and writes that one key. It is the only thing Claudify
// changes inside a settings file rather than copying a whole file, and the
// only setting it writes for the main install - so it is deliberately narrow:
// one key, a copy of the file kept beside it first, every other byte of
// meaning left as it was.

const FILE_NAME = 'claude_desktop_config.json';
const SECTION = 'preferences';
const KEY = 'secureVmFeaturesEnabled';
const BOM = '\uFEFF';

function configPathIn(directory) {
  return path.join(directory, FILE_NAME);
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The file as Claude would load it: strict JSON, an object at the top.
 * `null` when there is no file; throws when there is one that cannot be used.
 */
function load(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`The settings file could not be read (${error.code || error.message}).`, {
      cause: error,
    });
  }

  const bom = raw.startsWith(BOM);
  let parsed;
  try {
    parsed = JSON.parse(bom ? raw.slice(1) : raw);
  } catch {
    throw new Error(
      `The settings file, ${FILE_NAME}, is not valid JSON, so it was left alone. Claude cannot load it either; fix it there first.`
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(`The settings file, ${FILE_NAME}, does not hold a settings object, so it was left alone.`);
  }
  if (parsed[SECTION] !== undefined && !isRecord(parsed[SECTION])) {
    throw new Error(`The "${SECTION}" entry in ${FILE_NAME} is not an object, so the file was left alone.`);
  }
  return { raw, bom, parsed };
}

function stateOf(parsed) {
  const preferences = parsed[SECTION];
  return preferences && preferences[KEY] === false ? 'off' : 'on';
}

// The window is told the state of every profile every couple of seconds, and
// a settings file runs to tens of kilobytes. So it is parsed again only when
// it has changed on disk, which while Claude is closed is never.
const remembered = new Map(); // file -> { signature, state }

/**
 * Whether the Cowork VM is on for the profile in `directory`:
 * 'on', 'off', or 'unknown' when the settings file is there but unusable.
 * No file and no key both mean on, because that is Claude's default.
 */
function read(directory) {
  const file = configPathIn(directory);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    remembered.delete(file);
    return error.code === 'ENOENT' ? 'on' : 'unknown';
  }

  const signature = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  const hit = remembered.get(file);
  if (hit && hit.signature === signature) return hit.state;

  let state;
  try {
    const config = load(file);
    state = config ? stateOf(config.parsed) : 'on';
  } catch {
    state = 'unknown';
  }
  remembered.set(file, { signature, state });
  return state;
}

/** Where a write has to land: through a symlink, on the file it points at. */
function writeTarget(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Turns the Cowork VM on or off for the profile in `directory`.
 *
 * The caller must have made sure that profile is not running. Claude reads
 * the setting once, at startup, and writes its whole preferences block back
 * from memory whenever any preference changes - so a change made under a
 * running instance does nothing and is then overwritten.
 *
 * Off writes `false`. On removes the key rather than writing `true`: the two
 * mean the same to Claude, and removing it leaves the file as Claude wrote it.
 *
 * Returns { ok, changed, backup } or { ok: false, error }. Nothing is written
 * when the file already says what was asked for.
 */
function set(directory, enabled) {
  const file = configPathIn(directory);

  let config;
  try {
    config = load(file);
  } catch (error) {
    return { ok: false, error: error.message };
  }

  const current = config ? stateOf(config.parsed) : 'on';
  const wanted = enabled ? 'on' : 'off';
  if (current === wanted) return { ok: true, changed: false, backup: null };

  // Claude's own layout - two-space JSON - so the next save by Claude changes
  // nothing but what Claude itself changed.
  const next = config ? config.parsed : {};
  if (enabled) {
    delete next[SECTION][KEY];
  } else {
    next[SECTION] = { ...(next[SECTION] || {}), [KEY]: false };
  }
  let text = JSON.stringify(next, null, 2);
  if (config && config.bom) text = BOM + text;
  if (config && /\n$/.test(config.raw)) text += '\n';

  const target = writeTarget(file);
  const temporary = `${target}.claudify-${process.pid}.tmp`;
  let backup = null;

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });

    // The file holds a signed-in person's settings, and Claude keeps it
    // readable by its owner alone. Whatever it was, it stays.
    let mode = 0o600;
    if (config) {
      mode = fs.statSync(target).mode & 0o777;
      backup = `${file}.bak-${timestamp()}`;
      fs.writeFileSync(backup, config.raw, { encoding: 'utf8', mode });
      fs.chmodSync(backup, mode);
    }

    // Written beside the file and renamed over it, so there is no moment at
    // which the settings are half there.
    fs.writeFileSync(temporary, text, { encoding: 'utf8', mode });
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* nothing was left behind */
    }
    return { ok: false, error: `The settings file could not be written: ${error.message}` };
  }

  remembered.delete(file);
  if (read(directory) !== wanted) {
    return { ok: false, error: 'The settings file did not keep the change.' };
  }
  return { ok: true, changed: true, backup };
}

module.exports = {
  FILE_NAME,
  KEY,
  configPathIn,
  read,
  set,
};
