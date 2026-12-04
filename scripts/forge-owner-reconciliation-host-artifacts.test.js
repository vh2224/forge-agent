'use strict';
// Owner reconciliation of host-session coordination files (compact signal and
// file-lock records written by Claude Code hooks during a protected window).
// Synthetic fixture only; real questions, roots and reconciliation APIs.
const assert = require('assert/strict'), fs = require('fs'), path = require('path');
const activity = require('./forge-protected-owner-activity'), questions = require('./forge-pending-questions');
const roots = require('./forge-code-roots'), support = require('./forge-issues-434-436.test');
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
const HEX = 'a8df6d91da311c293447be0b4934fb2f7700775c0f55c22bd2e5ceaec033fd6e';
const HOST = ['.gsd/forge/compact-signal.json', '.gsd/forge/compact-signal-fixture-session.json',
  `.gsd/forge/file-locks/v2-${HEX}.json`, `.gsd/.locks/filelock-${HEX}/metadata.json`];
function callbacks(h, extra = {}) {
  return { request: h.request, hostRuntime: 'codex', assertAuthority: () => true, attestStoppedWriter: () => true, readPendingQuestions: () => [],
    originalBytes: h.originalBytes, attestChanges: challenge => ({ challenge_sha256: roots.digest(challenge), changes: challenge.changes.map(row => ({ ...row,
      kind: row.path.includes('/questions') ? 'decision-record' : 'operator-reviewed', reference: 'synthetic host hook observation' })) }), ...extra };
}
function approve(f, h, answer = 'aprovar') {
  const opened = questions.openQuestions(activity.reconciliationDecision(h.request));
  questions.answer({ cwd: f.owner, identity: opened.identity_sha256, answers: [{ id: 'owner-delta-approval', answer, source: 'tool-answer' }] });
  return opened.identity_sha256;
}
function writeHost(f) {
  for (const file of HOST) put(path.join(f.owner, file), JSON.stringify({ fixture: file }) + '\n');
  fs.mkdirSync(path.join(f.owner, `.gsd/.locks/filelock-${HEX}/owner-0d5a2a3513274169876d72d4e1720ae5`), { recursive: true });
}
async function accepted() { return support.fixture(async f => {
  const h = support.historical(f); writeHost(f);
  const decision = activity.reconciliationDecision(h.request);
  for (const file of HOST) assert(decision.changes.some(row => row.path === file), file);
  assert(decision.changes.some(row => row.path === `.gsd/.locks/filelock-${HEX}/owner-0d5a2a3513274169876d72d4e1720ae5/`));
  assert(activity.createOwnerReconciliation(callbacks(h, { operatorDecision: approve(f, h) })));
  support.unchanged(f, h);
}); }
async function negatives() { return support.fixture(async f => {
  const h = support.historical(f); writeHost(f);
  assert.throws(() => activity.createOwnerReconciliation(callbacks(h)), /operator-decision-required/, 'no approval');
  assert.throws(() => activity.createOwnerReconciliation(callbacks(h, { operatorDecision: approve(f, h, 'nao') })), /operator-decision-required/, 'refused answer');
  put(path.join(f.owner, '.gsd/forge/file-locks/v1-other.json'), '{}\n');
  put(path.join(f.owner, '.gsd/forge/compact-signal/nested.json'), '{}\n');
  assert.throws(() => activity.createOwnerReconciliation(callbacks(h, { operatorDecision: approve(f, h) })), /operator-decision-required/, 'unrelated paths stay refused');
  for (const file of ['.gsd/forge/compact-signal.json', `.gsd/forge/file-locks/v2-${HEX}.json`, `.gsd/.locks/filelock-${HEX}/`, `.gsd/.locks/filelock-${HEX}/owner-0d5a2a3513274169876d72d4e1720ae5/`])
    assert(activity.hostCoordinationArtifact(file), file);
  for (const file of ['.gsd/forge/file-locks/v1-other.json', '.gsd/forge/compact-signal/nested.json', `.gsd/.locks/filelock-${HEX}/other.json`, '.gsd/forge/runs/M001.json', '.gsd/milestones/M001/slices/S01/S01-PLAN.md'])
    assert(!activity.hostCoordinationArtifact(file), file);
  support.unchanged(f, h);
}); }
const cases = [{ name: 'host-coordination-artifacts-approved', fn: accepted }, { name: 'host-coordination-artifacts-negatives', fn: negatives }];
async function main() { for (const row of require('./forge-ci-units').selectCases(cases)) { await row.fn(); console.log('PASS ' + row.name); } }
module.exports = { cases, main };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });