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
    write('vm_bundles/claudevm.bundle/disk.img', 500000);
    write('Local Storage/leveldb/c', 100000);
    write('Preferences', 50000);
    // Looks like a cache by name, but is not on the list.
    write('Cache Backup/d', 100000);

    const usage = await diskUsage.measure(dir);
    // Allocated size is rounded up to whole blocks, so compare with slack.
    const near = (actual, expected) =>
      assert.ok(actual >= expected && actual < expected + 200000, `${actual} vs ${expected}`);
    near(usage.totalBytes, 1250000);
    near(usage.cacheBytes, 500000);
    near(usage.vmBytes, 500000);

    const caches = await diskUsage.cacheDirectories(dir);
    assert.deepEqual(caches.map((full) => path.basename(full)).sort(), ['Cache', 'Code Cache']);

    assert.deepEqual(await diskUsage.measure(path.join(dir, 'missing')), {
      totalBytes: 0,
      cacheBytes: 0,
      vmBytes: 0,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('nothing that holds a session is ever on the cache list', () => {
  for (const name of ['Local Storage', 'Cookies', 'IndexedDB', 'Session Storage', 'claude-code-sessions', 'vm_bundles']) {
    assert.equal(diskUsage.CACHE_DIRECTORIES.includes(name), false, name);
  }
});
