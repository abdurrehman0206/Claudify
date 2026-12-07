'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

require('./support/sandbox');
const paths = require('../src/main/paths');
const { Store } = require('../src/main/store');

const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

test('making a profile the main install swaps the two folders and their labels', () => {
  const store = new Store();
  const profile = store.add({ name: 'Work', color: 'teal' });
  const profileDir = paths.dataDirectory(profile.id);
  const mainDir = paths.mainClaudeDirectory();

  fs.mkdirSync(mainDir, { recursive: true });
  fs.writeFileSync(path.join(mainDir, 'Cookies'), 'personal account');
  fs.writeFileSync(path.join(profileDir, 'Cookies'), 'work account');
  store.update(paths.MAIN_ID, { name: 'Personal', color: 'slate' });

  const result = store.swapWithMain(profile.id);
  assert.equal(result.ok, true);

  assert.equal(read(mainDir, 'Cookies'), 'work account');
  assert.equal(read(profileDir, 'Cookies'), 'personal account');
  assert.equal(fs.existsSync(`${profileDir}.swapping`), false);

  // The names follow the data, and survive a restart.
  const reloaded = new Store();
  assert.equal(reloaded.mainProfile().name, 'Work');
  assert.equal(reloaded.mainProfile().color, 'teal');
  assert.equal(reloaded.get(profile.id).name, 'Personal');
  assert.equal(reloaded.get(profile.id).color, 'slate');

  // Doing it again puts everything back.
  assert.equal(reloaded.swapWithMain(profile.id).ok, true);
  assert.equal(read(mainDir, 'Cookies'), 'personal account');
  assert.equal(read(profileDir, 'Cookies'), 'work account');
  assert.equal(reloaded.mainProfile().name, 'Personal');
});

test('a swap that cannot finish leaves the main install where it was', () => {
  const store = new Store();
  const profile = store.add({ name: 'Blocked', color: 'red' });
  const profileDir = paths.dataDirectory(profile.id);
  const mainDir = paths.mainClaudeDirectory();
  fs.writeFileSync(path.join(mainDir, 'marker'), 'main');

  // An interrupted earlier swap is not something to pile a second one onto.
  fs.mkdirSync(`${profileDir}.swapping`);
  const result = store.swapWithMain(profile.id);
  assert.equal(result.ok, false);
  assert.match(result.error, /interrupted/);
  assert.equal(read(mainDir, 'marker'), 'main');
  fs.rmdirSync(`${profileDir}.swapping`);

  assert.equal(store.swapWithMain(paths.MAIN_ID).ok, false);
  assert.equal(store.swapWithMain('nope').ok, false);
  assert.equal(read(mainDir, 'marker'), 'main');
});
