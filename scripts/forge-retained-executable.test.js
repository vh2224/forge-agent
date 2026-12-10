#!/usr/bin/env node
'use strict';
// Retained custody launches only the native, signed Codex executable. The check is a
// pre-spawn admission: every refusal states provider_called:false (no provider process
// exists yet) and runs before any receipt, so it never leaves an unrecoverable attempt.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const activity = require('./forge-protected-owner-activity');

const NATIVE = path.resolve(path.sep, 'opt', 'codex', 'codex.exe');
const refused = (resolve, verify) => {
  try { activity.retainedExecutable(resolve, verify); } catch (error) { return error; }
  return null;
};
const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('npm wrapper (node + codex.js) refuses before spawn with provider_called false', () => {
  let verified = false;
  const error = refused(() => ({ cmd: process.execPath, prefixArgs: [path.resolve('codex.js')] }), () => { verified = true; return {}; });
  assert.equal(error?.code, 'interrupted-sidecar-executable-unproved');
  assert.strictEqual(error.provider_called, false);
  assert.equal(verified, false, 'a wrapper is never offered to signature verification');
});
test('relative or bare command refuses before spawn', () => {
  for (const cmd of ['codex', 'codex.exe', '']) {
    const error = refused(() => ({ cmd, prefixArgs: [] }), () => ({}));
    assert.equal(error?.code, 'interrupted-sidecar-executable-unproved', cmd);
    assert.strictEqual(error.provider_called, false);
  }
});
test('unsigned or unverifiable native executable refuses before spawn', () => {
  const error = refused(() => ({ cmd: NATIVE, prefixArgs: [] }), () => null);
  assert.equal(error?.code, 'interrupted-sidecar-executable-unproved');
  assert.strictEqual(error.provider_called, false);
});
test('verified native executable is admitted with its identity', () => {
  const identity = { file: NATIVE, unchanged: () => true };
  assert.strictEqual(activity.retainedExecutable(() => ({ cmd: NATIVE, prefixArgs: [] }), file => (file === NATIVE ? identity : null)), identity);
});
test('admission runs in the retained profile check, before the custody vault and any receipt', () => {
  const source = fs.readFileSync(path.join(__dirname, 'forge-protected-owner-activity.js'), 'utf8');
  const profile = source.indexOf("fail('interrupted-sidecar-profile-unsupported');\n    }\n    retainedExecutable();");
  const prepare = source.indexOf('processTreePreparation = await tree.prepareRetainedCustody();');
  assert(profile > 0 && prepare > profile, 'executable admission precedes prepareRetainedCustody');
  assert(!/[^e]fail\('interrupted-sidecar-executable-unproved'\)/.test(source), 'every executable refusal is pre-spawn typed');
});

let failed = 0;
for (const { name, fn } of cases) {
  try { fn(); console.log(`PASS ${name}`); } catch (error) { failed++; console.error(`FAIL ${name}\n${error.stack}`); }
}
console.log(`forge-retained-executable: ${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
