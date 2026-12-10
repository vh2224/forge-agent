'use strict';
// Host launch guidance for retained interruption custody (follow-up of #614).
// A Claude host on Windows that launches a milestone Codex execute-task without
// enrollment leaves a coordinator exit unrecoverable: abandonment refuses with
// abandon-descendants-unproved and enrollment is never retrospective. The
// executable Branch C mirror and the canonical recovery section must say so, and
// the flag they name must be the one the CLI actually maps to the runtime option.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
let count = 0;
function test(name, fn) { fn(); count++; console.log('PASS ' + name); }

test('Branch C launches a Windows Claude/Codex execute-task with retained custody', () => {
  const doc = read('shared/forge-sidecar-auto.md');
  const branch = doc.slice(doc.indexOf('**Branch C'), doc.indexOf('### Historical raw execute transport notes'));
  assert(branch.includes('--retain-interruption-custody'), 'Branch C names the CLI opt-in');
  assert(branch.includes('retainedInterruptedCustody: true'), 'Branch C names the runtime option');
  assert(branch.includes('recoverInterruptedSidecar'), 'Branch C names the recovery API');
  assert(branch.includes('abandon-descendants-unproved'), 'Branch C states the unenrolled refusal');
  assert(/never retrospective/.test(branch), 'Branch C states enrollment is not retrospective');
});

test('canonical recovery section requires enrollment before the provider', () => {
  const doc = read('shared/forge-bidirectional-sidecar.md');
  const start = doc.indexOf('#### Replay, recusa operacional, abandono e novo begin');
  assert(start > 0);
  const section = doc.slice(start, start + 1200);
  assert(section.includes('--retain-interruption-custody'));
  assert(section.indexOf('--retain-interruption-custody') < section.indexOf('recoverUnitSidecar'));
});

test('the documented flag is the one the CLI maps to retainedInterruptedCustody', () => {
  const source = read('scripts/forge-unit-sidecar.js');
  assert(source.includes("flags.includes('--retain-interruption-custody')"));
  assert(/retainedInterruptedCustody: retainInterruption/.test(source));
  const activity = read('scripts/forge-protected-owner-activity.js');
  assert(activity.includes('runtime.retainedInterruptedCustody === true'), 'the runtime opt-in is what enables retention');
});

console.log(`forge-retained-custody-launch: ${count} passed`);
