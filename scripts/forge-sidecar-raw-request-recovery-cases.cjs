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
function fingerprintUnit() {
  const request = { unitType: 'execute-task', milestoneId: 'M001', dispatchId: 'd1', cwd: '/x', contextRoot: '/x', taskId: 'T01' };
  const canonical = recovery.canonicalRequest(request);
  assert.deepEqual(side.requestMatchingReceipt(side.artifactFingerprint(request), canonical), request, 'exact raw receipt recognized');
  assert.equal(side.requestMatchingReceipt(side.artifactFingerprint(canonical), canonical), canonical, 'canonical receipt unchanged');
  const explicit = { ...request, scope: 'milestone', phase: 'execute', zeta: 1 };
  assert.equal(side.requestMatchingReceipt(side.artifactFingerprint(rawOf(explicit)), recovery.canonicalRequest(explicit)), null,
    'derived keys in the middle are never stripped');
  assert.equal(side.requestMatchingReceipt(side.artifactFingerprint({ ...request, taskId: 'T02' }), canonical), null, 'other content refuses');
  const foreign = { ...request, scope: 'standalone-task', phase: 'execute' };
  assert.equal(side.requestMatchingReceipt(side.artifactFingerprint(request), foreign), null, 'non-derived value refuses');
  assert.equal(side.requestMatchingReceipt('', canonical), null);
}

async function rawReceiptPublishes() { await support.fixture(async f => {
  const h = support.historical(f, { legacyRequest: true });
  const canonical = recovery.canonicalRequest(h.request);
  assert.notEqual(side.artifactFingerprint(canonical), h.parent.fingerprint);
  const decision = activity.reconciliationDecision(h.request);
  assert.match(decision.decision_set, /^owner-delta\//);
  assert.equal(activity.reconciliationDecision(canonical).delta_sha256, decision.delta_sha256);
  await withoutTransport(async () => {
    const repair = require('./forge-sidecar-verification-repair');
    const cap = repair.create(support.repairOptions(h, { request: canonical }));
    const view = repair.read(cap, canonical);
    const result = await side.runUnitSidecar(canonical, { verificationSuccessor: cap });
    assert.equal(result.status, 'done');
    assert.deepEqual(JSON.parse(fs.readFileSync(view.receiptFile, 'utf8')).result,
      JSON.parse(fs.readFileSync(h.request.resultFile + '.returned.json', 'utf8')).result);
    support.unchanged(f, h);
    require('./forge-request-retention').assertForReceipt(h.request, h.parent);
  });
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

async function withoutTransport(check) {
  const transport = require('./forge-xllm'), original = transport.runExecute;
  let calls = 0;
  transport.runExecute = async () => { calls++; throw new Error('fixture transport must stay offline'); };
  try { await check(); }
  finally {
    transport.runExecute = original;
    assert.equal(calls, 0);
  }
}

async function freshRawRequestRefused() { await support.fixture(f => withoutTransport(async () => {
  const request = rawOf(require('./forge-issues-429-432.test').activityRequest(f, 'codex'));
  for (const input of [request, { ...request, recoveryStateFile: request.resultFile + '.recovery.json' }]) {
    await assert.rejects(side.runUnitSidecar(input), { code: 'execution-request-scope-required', provider_called: false });
    assert.equal(fs.existsSync(input.resultFile + '.receipt.json'), false);
  }
})); }

const cases = [{ name: 'receipt-fingerprint-recognition', fn: fingerprintUnit },
  { name: 'raw-receipt-publication', fn: rawReceiptPublishes }, { name: 'large-state-reconciliation', fn: largeStateReconciles },
  { name: 'fresh-raw-request-refused', fn: freshRawRequestRefused }];
async function main() { for (const row of cases) { await row.fn(); console.log('PASS ' + row.name); } }
if (require.main === module) main().catch(error => { console.error(error); process.exit(1); });
module.exports = { cases, main };
