#!/usr/bin/env node
'use strict';
// Retained custody launches only the native, signed Codex executable. The check is a
// pre-spawn admission: every refusal states provider_called:false (no provider process
// exists yet) and runs before any receipt, so it never leaves an unrecoverable attempt.
const assert = require('assert');
const fs = require('fs');
const Module = require('node:module');
const path = require('path');

const NATIVE = path.resolve(path.sep, 'opt', 'codex', 'codex.exe');
const activityFile = require.resolve('./forge-protected-owner-activity');
const activitySource = fs.readFileSync(activityFile, 'utf8');

function copyForTest(filename, source, overrides = {}) {
  const copy = new Module(filename + '#retained-executable-tests', module);
  const actualRequire = Module.createRequire(filename);
  copy.filename = filename;
  copy.require = name => Object.hasOwn(overrides, name) ? overrides[name] : actualRequire(name);
  copy._compile(source, filename);
  return copy.exports;
}

const { retainedExecutable } = copyForTest(activityFile, activitySource + '\nmodule.exports.retainedExecutable = retainedExecutable;');
const refused = (command, verify, excluded = []) => {
  try { retainedExecutable(command, excluded, verify); } catch (error) { return error; }
  return null;
};
const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('npm wrapper (node + codex.js) refuses before spawn with provider_called false', () => {
  let verified = false;
  const error = refused({ cmd: process.execPath, prefixArgs: [path.resolve('codex.js')] }, () => { verified = true; return {}; });
  assert.equal(error?.code, 'interrupted-sidecar-executable-unproved');
  assert.strictEqual(error.provider_called, false);
  assert.equal(verified, false, 'a wrapper is never offered to signature verification');
});
test('relative or bare command refuses before spawn', () => {
  for (const cmd of ['codex', 'codex.exe', '']) {
    const error = refused({ cmd, prefixArgs: [] }, () => ({}));
    assert.equal(error?.code, 'interrupted-sidecar-executable-unproved', cmd);
    assert.strictEqual(error.provider_called, false);
  }
});
test('unsigned or unverifiable native executable refuses before spawn', () => {
  const error = refused({ cmd: NATIVE, prefixArgs: [] }, () => null);
  assert.equal(error?.code, 'interrupted-sidecar-executable-unproved');
  assert.strictEqual(error.provider_called, false);
});
test('verified native executable is admitted with its identity', () => {
  const identity = { file: NATIVE, unchanged: () => true };
  assert.strictEqual(retainedExecutable({ cmd: NATIVE, prefixArgs: [] }, [], file => (file === NATIVE ? identity : null)), identity);
});
test('a native executable in an excluded root is refused on both path checks', () => {
  const excluded = path.dirname(NATIVE);
  const nominal = path.resolve(path.sep, 'installed', 'codex.exe');
  const verified = () => ({ file: NATIVE, unchanged: () => true });
  const direct = refused({ cmd: NATIVE, prefixArgs: [] }, () => assert.fail('excluded command was verified'), [excluded]);
  const resolved = refused({ cmd: nominal, prefixArgs: [] }, verified, [excluded]);
  for (const error of [direct, resolved]) {
    assert.equal(error?.code, 'interrupted-sidecar-executable-unproved');
    assert.strictEqual(error.provider_called, false);
  }
});
test('admission runs in the retained profile check, before the custody vault and any receipt', () => {
  const profile = activitySource.indexOf('admittedExecutable = retainedExecutable(command, excluded);');
  const prepare = activitySource.indexOf('processTreePreparation = await tree.prepareRetainedCustody();');
  const vault = activitySource.indexOf('const vault = tree.retainedCustodyVault(processTreePreparation);');
  const lease = activitySource.indexOf('leaseWindow = lease.open');
  assert(profile > 0 && prepare > profile, 'executable admission precedes prepareRetainedCustody');
  assert(vault > prepare && lease > vault, 'vault exclusion precedes the lease and the receipt-producing callback');
  assert.match(activitySource.slice(0, profile), /\[r\.resultFile, r\.recoveryStateFile\]\.filter\(Boolean\)\s+\.map\(file => roots\.realDirectory\(path\.dirname\(path\.resolve\(file\)\)\)\)/);
  assert.equal(Object.hasOwn(require(activityFile), 'retainedExecutable'), false);
});

test('App Server preserves only the retained executable pre-spawn refusal', async () => {
  const appserverFile = require.resolve('./forge-appserver-client');
  const source = fs.readFileSync(appserverFile, 'utf8');
  const code = 'interrupted-sidecar-executable-unproved';
  const command = { cmd: NATIVE, cwd: __dirname, timeoutMs: 1000, onSpawn: () => assert.fail('spawn observer ran') };
  let ownerScope;
  let invocations = 0;
  const client = copyForTest(appserverFile, source, {
    './forge-protected-owner-activity': { currentScope: () => ownerScope },
    './forge-execution-batch': { currentMemberProcessScope: () => null },
  });
  for (const [retained, details, expected] of [
    [true, { code, provider_called: false }, code],
    [true, { code, provider_called: 'unknown' }, undefined],
    [true, { code: 'generic-spawn-failure' }, undefined],
    [false, { code, provider_called: false }, undefined],
  ]) {
    ownerScope = { retainsInterruptedProducer: retained, spawn() {
      invocations++;
      throw Object.assign(new Error('fixture refusal'), details);
    } };
    await assert.rejects(client.startAppServerTurn(command), error => {
      assert.match(error.message, /spawn failed: fixture refusal/);
      assert.equal(error.code, expected);
      assert.equal(error.provider_called, expected ? false : undefined);
      return true;
    });
  }
  assert.equal(invocations, 4);
});

async function main() {
  let failed = 0;
  for (const { name, fn } of cases) {
    try { await fn(); console.log(`PASS ${name}`); } catch (error) { failed++; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  console.log(`forge-retained-executable: ${cases.length - failed}/${cases.length} passed`);
  process.exitCode = failed ? 1 : 0;
}
main();
