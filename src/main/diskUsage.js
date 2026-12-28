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
// has Cowork set up".
const VM_DIRECTORY = 'vm_bundles';
const VM_BUNDLE = 'claudevm.bundle';

/**
 * What inside vm_bundles is the VM image, as opposed to what you did with it.
 *
 * This mirrors the rule Claude Desktop itself applies to the folder: anything
 * beside the bundle is disposable, and inside the bundle everything is except
 * `sessiondata.*` (the disk your Cowork sessions wrote to) and the
 * `.cowork-adopted` marker. The image, kernel and initrd are downloads Claude
 * fetches again. Following Claude's own list, rather than guessing from file
 * sizes, is what makes clearing this safe to offer.
 *
 * When it fetches them again is the catch. The keepsakes are also what Claude
 * looks for at startup to decide a profile uses the VM, so with the VM on the
 * image is back the next time the profile opens - which is why clearing is
 * only offered once the VM has been turned off. See coworkVm.js.
 */
function isVmKeepsake(name) {
  return name.startsWith('sessiondata.') || name === '.cowork-adopted';
}

/** Full paths of the parts of a profile's VM folder that can be cleared. */
async function vmClearable(directory) {
  const root = path.join(directory, VM_DIRECTORY);
  const found = [];
  const names = async (dir) => {
    try {
      return await fsp.readdir(dir);
    } catch {
      return [];
    }
  };

  for (const name of await names(root)) {
    if (name === VM_BUNDLE || name === '.DS_Store') continue;
    found.push(path.join(root, name));
  }
  for (const name of await names(path.join(root, VM_BUNDLE))) {
    if (!isVmKeepsake(name)) found.push(path.join(root, VM_BUNDLE, name));
  }
  return found;
}

/**
 * Gathers everything vmClearable names into one folder inside vm_bundles and
 * returns that folder, or null when there was nothing to gather. One folder,
 * so that it arrives in the Trash as a single item that can be put back whole.
 * These are renames within one directory tree, so they take no time and no
 * extra space however large the image is.
 */
async function gatherVmImage(directory, now = new Date()) {
  const targets = await vmClearable(directory);
  if (targets.length === 0) return null;

  const vmRoot = path.join(directory, VM_DIRECTORY);
  const two = (value) => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}${two(now.getMinutes())}`;
  const holding = path.join(vmRoot, `Cowork VM image (cleared ${stamp})`);

  for (const target of targets) {
    // Left here by an attempt earlier in this same minute that got no
    // further: it is already where everything else is going.
    if (target === holding) continue;
    const destination = path.join(holding, path.relative(vmRoot, target));
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    await fsp.rename(target, destination);
  }
  return holding;
}

/** Size of one path, whether it is a file or a directory. */
async function sizeOfPath(target) {
  try {
    const stat = await fsp.lstat(target);
    if (stat.isDirectory()) return directorySize(target);
    return stat.isFile() ? sizeOf(stat) : 0;
  } catch {
    return 0;
  }
}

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
  const result = { totalBytes: 0, cacheBytes: 0, vmBytes: 0, vmClearableBytes: 0 };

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
    if (entry.name === VM_DIRECTORY) result.vmBytes += bytes;
  }

  // What clearing the VM would actually give back, which is a little less
  // than the folder: session data stays.
  for (const target of await vmClearable(directory)) {
    result.vmClearableBytes += await sizeOfPath(target);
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
  vmClearable,
  gatherVmImage,
  isVmKeepsake,
};
