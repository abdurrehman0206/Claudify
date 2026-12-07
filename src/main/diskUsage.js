'use strict';

const fsp = require('fs/promises');
const path = require('path');

// A profile is a full Claude Desktop data directory, and those are large: on a
// profile that has used Cowork, the VM image alone runs past 10 GB. Nothing
// about a profile card suggests that, so the size is measured and shown.

// Chromium rebuilds every one of these on demand, which is what makes them the
// only part of a profile that is safe to remove without asking what is in it.
// Deliberately an allow-list of exact names: nothing that holds a session,
// settings, or anything Claude downloaded is ever on it.
const CACHE_DIRECTORIES = [
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GraphiteDawnCache',
];

// Reported separately because it is most of the total, and because knowing
// that is the difference between "this profile is broken" and "this profile
// has Cowork set up". Never removed here.
const VM_DIRECTORIES = ['vm_bundles'];

/**
 * Space actually allocated, not the file's nominal length. A VM disk image is
 * sparse, so its length overstates what it occupies by a wide margin. Windows
 * does not report blocks, and falls back to the length.
 */
function sizeOf(stat) {
  return typeof stat.blocks === 'number' && stat.blocks > 0
    ? stat.blocks * 512
    : stat.size;
}

/** Total size of everything under `root`. Symlinks are not followed. */
async function directorySize(root) {
  let total = 0;
  const queue = [root];

  // In batches rather than all at once: a profile holds tens of thousands of
  // files, and that many concurrent handles is its own problem.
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
          } else if (entry.isFile()) {
            try {
              total += sizeOf(await fsp.lstat(full));
            } catch {
              /* removed while we were looking */
            }
          }
        }
      })
    );
  }
  return total;
}

/** Size of a profile directory, with the cache and VM image broken out. */
async function measure(directory) {
  const result = { totalBytes: 0, cacheBytes: 0, vmBytes: 0 };

  let entries;
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    let bytes = 0;
    if (entry.isDirectory()) {
      bytes = await directorySize(full);
    } else if (entry.isFile()) {
      try {
        bytes = sizeOf(await fsp.lstat(full));
      } catch {
        bytes = 0;
      }
    }
    result.totalBytes += bytes;
    if (CACHE_DIRECTORIES.includes(entry.name)) result.cacheBytes += bytes;
    if (VM_DIRECTORIES.includes(entry.name)) result.vmBytes += bytes;
  }
  return result;
}

/** The cache directories that exist in a profile, as full paths. */
async function cacheDirectories(directory) {
  const found = [];
  for (const name of CACHE_DIRECTORIES) {
    const full = path.join(directory, name);
    try {
      if ((await fsp.lstat(full)).isDirectory()) found.push(full);
    } catch {
      /* not there */
    }
  }
  return found;
}

module.exports = {
  CACHE_DIRECTORIES,
  sizeOf,
  directorySize,
  measure,
  cacheDirectories,
};
