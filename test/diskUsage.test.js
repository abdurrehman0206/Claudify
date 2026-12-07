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

test('nothing that holds a session is ever on the cache list', () => {
  for (const name of ['Local Storage', 'Cookies', 'IndexedDB', 'Session Storage', 'claude-code-sessions', 'vm_bundles']) {
    assert.equal(diskUsage.CACHE_DIRECTORIES.includes(name), false, name);
  }
});
