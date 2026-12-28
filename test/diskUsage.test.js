'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const diskUsage = require('../src/main/diskUsage');

test('measure totals a profile and breaks out cache and VM image', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudify-disk-'));
  try {
    const write = (relative, bytes) => {
      const file = path.join(dir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.alloc(bytes, 1));
    };
    write('Cache/Cache_Data/a', 300000);
    write('Code Cache/js/b', 200000);
    write('vm_bundles/claudevm.bundle/rootfs.img', 400000);
    write('vm_bundles/claudevm.bundle/sessiondata.img', 100000);
    write('vm_bundles/claudevm.bundle/.cowork-adopted', 10);
    write('vm_bundles/warm/x', 20000);
    write('Local Storage/leveldb/c', 100000);
    write('Preferences', 50000);
    // Looks like a cache by name, but is not on the list.
    write('Cache Backup/d', 100000);

    const usage = await diskUsage.measure(dir);
    // Allocated size is counted in whole blocks, and how a filesystem rounds
    // is its own business, so compare with slack in both directions.
    const near = (actual, expected) =>
      assert.ok(Math.abs(actual - expected) < 100000, `${actual} vs ${expected}`);
    near(usage.totalBytes, 1270000);
    near(usage.cacheBytes, 500000);
    near(usage.vmBytes, 520000);
    // Session data is not part of what clearing the VM gives back.
    near(usage.vmClearableBytes, 420000);

    const clearable = await diskUsage.vmClearable(dir);
    assert.deepEqual(
      clearable.map((full) => path.relative(dir, full).split(path.sep).join('/')).sort(),
      ['vm_bundles/claudevm.bundle/rootfs.img', 'vm_bundles/warm']
    );

    const caches = await diskUsage.cacheDirectories(dir);
    assert.deepEqual(caches.map((full) => path.basename(full)).sort(), ['Cache', 'Code Cache']);

    assert.deepEqual(await diskUsage.measure(path.join(dir, 'missing')), {
      totalBytes: 0,
      cacheBytes: 0,
      vmBytes: 0,
      vmClearableBytes: 0,
    });
    assert.deepEqual(await diskUsage.vmClearable(path.join(dir, 'missing')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clearing the VM keeps what Cowork sessions wrote', () => {
  assert.equal(diskUsage.isVmKeepsake('sessiondata.img'), true);
  assert.equal(diskUsage.isVmKeepsake('sessiondata.img.bak'), true);
  assert.equal(diskUsage.isVmKeepsake('.cowork-adopted'), true);
  assert.equal(diskUsage.isVmKeepsake('rootfs.img'), false);
  assert.equal(diskUsage.isVmKeepsake('rootfs.img.zst'), false);
});

test('gathering the VM image takes Claude\'s downloads and leaves the keepsakes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudify-disk-'));
  try {
    const write = (relative) => {
      const file = path.join(dir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, relative);
    };
    const bundle = 'vm_bundles/claudevm.bundle';
    // The folder as Claude leaves it, names and all.
    const downloads = [
      'rootfs.img', 'rootfs.img.zst', 'initrd', 'initrd.zst', 'initrd-micro', 'initrd-micro.zst',
      'vmlinuz', 'vmlinuz.zst', '.rootfs.img.origin', '.rootfs.img.zst.origin', '.vmlinuz.origin',
    ];
    const keepsakes = ['sessiondata.img', '.cowork-adopted'];
    for (const name of [...downloads, ...keepsakes]) write(`${bundle}/${name}`);
    write('vm_bundles/warm/abc/rootfs.img.zst.partial');
    write('vm_bundles/.DS_Store');
    write('Preferences');

    const tree = (root) =>
      fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();

    const holding = await diskUsage.gatherVmImage(dir, new Date(2026, 11, 28, 15, 4));
    assert.equal(
      path.relative(dir, holding).split(path.sep).join('/'),
      'vm_bundles/Cowork VM image (cleared 2026-12-28 1504)'
    );
    // One folder, laid out as it was, so putting it back from the Trash is a drag.
    assert.deepEqual(
      tree(holding),
      [...downloads.map((name) => `claudevm.bundle/${name}`), 'warm/abc/rootfs.img.zst.partial'].sort()
    );
    // What is left is exactly what was never Claude's to fetch again.
    fs.rmSync(holding, { recursive: true });
    assert.deepEqual(tree(dir), [
      'Preferences',
      'vm_bundles/.DS_Store',
      ...keepsakes.map((name) => `${bundle}/${name}`).sort(),
    ].sort());

    // Nothing left to gather is not an error, and makes no folder.
    assert.equal(await diskUsage.gatherVmImage(dir), null);
    assert.equal(await diskUsage.gatherVmImage(path.join(dir, 'missing')), null);

    // A folder left by an attempt that got no further is picked up again,
    // whether that was earlier in the same minute or on another day.
    write(`${bundle}/rootfs.img`);
    const first = await diskUsage.gatherVmImage(dir, new Date(2026, 11, 28, 15, 5));
    write(`${bundle}/vmlinuz`);
    const second = await diskUsage.gatherVmImage(dir, new Date(2026, 11, 28, 15, 5));
    assert.equal(second, first);
    assert.deepEqual(tree(second), ['claudevm.bundle/rootfs.img', 'claudevm.bundle/vmlinuz']);
    const later = await diskUsage.gatherVmImage(dir, new Date(2026, 11, 29, 9, 30));
    assert.deepEqual(tree(later), [
      'Cowork VM image (cleared 2026-12-28 1505)/claudevm.bundle/rootfs.img',
      'Cowork VM image (cleared 2026-12-28 1505)/claudevm.bundle/vmlinuz',
    ]);
    assert.equal(fs.existsSync(first), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('nothing that holds a session is ever on the cache list', () => {
  for (const name of ['Local Storage', 'Cookies', 'IndexedDB', 'Session Storage', 'claude-code-sessions', 'vm_bundles']) {
    assert.equal(diskUsage.CACHE_DIRECTORIES.includes(name), false, name);
  }
});
