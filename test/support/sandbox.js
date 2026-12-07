'use strict';

// Points everything at a throwaway directory before any module under test is
// loaded: Claudify's own data, the "existing Claude install", and the Claude
// Code transcript store. Without this a test run would read - and for the
// write paths, could modify - the real ones on the machine running it.
//
// Electron itself is replaced by the two things the main-process modules ask
// of it, so the suite runs under plain `node --test` with no display.

const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudify-test-'));
const home = path.join(root, 'home');
const userData = path.join(root, 'claudify');
const claudeConfig = path.join(root, 'dot-claude');
for (const dir of [home, userData, claudeConfig]) fs.mkdirSync(dir, { recursive: true });

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
process.env.CLAUDE_CONFIG_DIR = claudeConfig;

const trashed = [];
const electron = {
  app: { getPath: () => userData },
  shell: {
    trashItem: async (target) => {
      trashed.push(target);
      fs.rmSync(target, { recursive: true, force: true });
    },
  },
};

const resolved = require.resolve('electron');
require.cache[resolved] = {
  id: resolved,
  filename: resolved,
  loaded: true,
  exports: electron,
  children: [],
  paths: [],
};

process.on('exit', () => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

module.exports = { root, home, userData, claudeConfig, trashed, writeJSON };
