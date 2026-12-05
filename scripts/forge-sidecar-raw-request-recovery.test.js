'use strict';
// A milestone execute-task request without `scope`/`phase` once reached the provider
// without the protected owner window, and its receipt bound the raw-request
// fingerprint. Recovery validates the canonical request, so the retained `done`
// response could not be repaired; its large SVN S0 state also exceeded the 16 MB
// recovery reader. Synthetic fixture only: no operator data, no provider call.
const assert = require('assert/strict'), fs = require('fs'), path = require('path');
const side = require('./forge-unit-sidecar'), activity = require('./forge-protected-owner-activity');
const recovery = require('./forge-attempt-recovery'), roots = require('./forge-code-roots');
const support = require('./forge-issues-434-436.test');
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };

function rawOf(request) {
  const raw = { ...request }; delete raw.scope; delete raw.phase; return raw;
}
// Rebind the historical receipt exactly as the adapter wrote it from a raw request.
function asRawReceipt(h) {
  const raw = rawOf(h.request), fingerprint = side.artifactFingerprint(raw);
  assert.notEqual(fingerprint, side.artifactFingerprint(recovery.canonicalRequest(raw)));
  const parent = JSON.parse(fs.readFileSync(h.parentFile, 'utf8'));
  const responseFile = h.request.resultFile + '.returned.json', response = JSON.parse(fs.readFileSync(responseFile, 'utf8'));
  response.request_fingerprint = fingerprint; const bytes = Buffer.from(JSON.stringify(response)); put(responseFile, bytes);
  parent.fingerprint = fingerprint; parent.returned_response = { ...parent.returned_response, sha256: roots.digest(bytes), bytes: bytes.length };
  parent.recovery_baseline.fingerprint = fingerprint;
  put(h.parentFile, JSON.stringify(parent));
  return raw;
}

function fingerprintUnit() {
  const request = { unitType: 'execute-task', milestoneId: 'M001', dispatchId: 'd1', cwd: '/x', contextRoot: '/x', taskId: 'T01' };
  const canonical = recovery.canonicalRequest(request);
  assert.equal(side.receiptFingerprintMatches(side.artifactFingerprint(request), canonical), true, 'raw receipt recognized');
  assert.equal(side.receiptFingerprintMatches(side.artifactFingerprint(canonical), canonical), true, 'canonical receipt unchanged');
  const explicit = { ...request, scope: 'milestone', phase: 'execute', zeta: 1 };
  assert.equal(side.receiptFingerprintMatches(side.artifactFingerprint(rawOf(explicit)), recovery.canonicalRequest(explicit)), false,
    'derived keys in the middle are never stripped');
  assert.equal(side.receiptFingerprintMatches(side.artifactFingerprint({ ...request, taskId: 'T02' }), canonical), false, 'other content refuses');
  const foreign = { ...request, scope: 'standalone-task', phase: 'execute' };
  assert.equal(side.receiptFingerprintMatches(side.artifactFingerprint(request), foreign), false, 'non-derived value refuses');
  assert.equal(side.receiptFingerprintMatches('', canonical), false);
}

async function rawReceiptReconciles() { await support.fixture(async f => {
  const h = support.historical(f), raw = asRawReceipt(h);
  const decision = activity.reconciliationDecision(raw);
  assert.match(decision.decision_set, /^owner-delta\//);
  assert.equal(activity.reconciliationDecision(recovery.canonicalRequest(raw)).delta_sha256, decision.delta_sha256);
  // The same receipt is never recognized for a request that differs in any other byte.
  assert.throws(() => activity.reconciliationDecision({ ...raw, taskId: 'T02' }));
}); }

async function largeStateReconciles() { await support.fixture(async f => {
  const h = support.historical(f), parent = JSON.parse(fs.readFileSync(h.parentFile, 'utf8'));
  const file = parent.recovery_baseline.state_file, state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.pre_dirty = [...(state.pre_dirty || []), ...Array.from({ length: 1 }, () => ({ path: 'big', hash: 'x'.repeat(17 * 1024 * 1024) }))];
  const { reconciliation, ...immutable } = state; put(file, JSON.stringify(state));
  parent.recovery_baseline.state_sha256 = roots.digest(immutable); put(h.parentFile, JSON.stringify(parent));
  assert.ok(fs.statSync(file).size > 16 * 1024 * 1024);
  assert.match(activity.reconciliationDecision(h.request).decision_set, /^owner-delta\//);
}); }

async function freshRawRequestRefused() { await support.fixture(async f => {
  const request = rawOf(require('./forge-issues-429-432.test').activityRequest(f, 'codex'));
  await assert.rejects(side.runUnitSidecar(request, {}), error => error.code === 'execution-request-scope-required' && error.provider_called === false);
  assert.equal(fs.existsSync(request.resultFile + '.receipt.json'), false);
  // A recovery continuation (recoveryStateFile set) is not an original dispatch: the fence lets
  // it reach the ordinary checks instead of refusing with execution-request-scope-required.
  await assert.rejects(side.runUnitSidecar({ ...request, recoveryStateFile: request.resultFile + '.recovery.json',
    resultFile: request.resultFile + '.recovery-c1.json' }, {}), error => error.code !== 'execution-request-scope-required');
}); }

const cases = [{ name: 'receipt-fingerprint-recognition', fn: fingerprintUnit },
  { name: 'raw-receipt-reconciliation', fn: rawReceiptReconciles }, { name: 'large-state-reconciliation', fn: largeStateReconciles },
  { name: 'fresh-raw-request-refused', fn: freshRawRequestRefused }];
async function main() { for (const row of cases) { await row.fn(); console.log('PASS ' + row.name); } }
if (require.main === module) main().catch(error => { console.error(error); process.exit(1); });
module.exports = { cases, main };
