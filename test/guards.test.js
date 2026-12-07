'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const sandbox = require('./support/sandbox');
const paths = require('../src/main/paths');
const guard = require('../src/main/guard');
const mcpConfig = require('../src/main/mcpConfig');

const profileDir = (id) => path.join(sandbox.userData, 'Profiles', id);

test('refused switches match by prefix, whatever the leading punctuation', () => {
  assert.equal(guard.isRefused('--remote-debugging-port=9222'), true);
  assert.equal(guard.isRefused('/REMOTE-DEBUGGING-PIPE'), true);
  assert.equal(guard.isRefused('--ignore-certificate-errors-spki-list=abc'), true);
  assert.equal(guard.isRefused('--user-data-dir=/x'), false);
  assert.equal(guard.isRefused('claude://resume?session=0e84ec84-3eb2-4f7b-99ee-0e84ec843eb2'), false);
  assert.throws(() => guard.validateArguments(['--user-data-dir=/x', '--disable-web-security']));
  assert.doesNotThrow(() => guard.validateArguments(['--user-data-dir=/x']));
});

test('a data directory must sit inside the profiles folder', () => {
  assert.equal(guard.validateDataDirectory(profileDir('abc')), profileDir('abc'));
  assert.throws(() => guard.validateDataDirectory(paths.profilesRoot()));
  assert.throws(() => guard.validateDataDirectory(paths.dataDirectory('../../elsewhere')));
  assert.throws(() => guard.validateDataDirectory(paths.mainClaudeDirectory()));
});

test('an MCP config is never copied over the existing Claude install', () => {
  const mainConfig = mcpConfig.configPathIn(paths.mainClaudeDirectory());
  fs.mkdirSync(path.dirname(mainConfig), { recursive: true });
  fs.writeFileSync(mainConfig, '{"mcpServers":{"mine":{}}}');
  fs.mkdirSync(profileDir('source'), { recursive: true });
  fs.writeFileSync(mcpConfig.configPathIn(profileDir('source')), '{"mcpServers":{"other":{}}}');

  const result = mcpConfig.copyInto(paths.MAIN_ID, 'source');
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(mainConfig, 'utf8'), '{"mcpServers":{"mine":{}}}');
});

test('an MCP copy cannot be steered outside the profiles folder', () => {
  const result = mcpConfig.copyInto('../../escaped', paths.MAIN_ID);
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(path.join(sandbox.root, 'escaped')), false);
  assert.equal(mcpConfig.copyInto('target', '../../escaped').ok, false);
});

test('an MCP copy keeps the previous file beside the new one', () => {
  const target = mcpConfig.configPathIn(profileDir('target'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{"mcpServers":{"old":{}}}');

  const result = mcpConfig.copyInto('target', paths.MAIN_ID);
  assert.deepEqual(result, { ok: true, servers: ['mine'] });
  assert.equal(fs.readFileSync(target, 'utf8'), '{"mcpServers":{"mine":{}}}');
  const backups = fs.readdirSync(path.dirname(target)).filter((name) => name.includes('.bak-'));
  assert.equal(backups.length, 1);
});
