'use strict';
// A complete-slice paused at dispatch (begin opened, worker never launched) and resumed
// with resume_intent:execute has no publication_required, and a native host worker leaves
// no sidecar request/receipt. Its completion must rest on the canonical slice delivery,
// re-read by the owner and bound to the RESUMED begin; never on the caller's status:done.
const assert = require('node:assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const controller = require('./forge-unit-controller'), adapter = require('./forge-long-workflow-adapter'), state = require('./forge-state');
const lease = require('./forge-unit-lease'), delivery = require('./forge-delivery'), completion = require('./fixtures/completion-delivery.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-resumed-complete-slice-'));
const prefsReader = () => ({ ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } });

function fixture(host) {
  fs.mkdirSync(path.join(root, host), { recursive: true });
  const cwd = fs.realpathSync.native(path.join(root, host));
  const milestone = 'M-20261211000000-resumed-slice';
  fs.mkdirSync(path.join(cwd, '.gsd/milestones', milestone), { recursive: true });
  state.write(cwd, { milestone, phase: 'idle', active_slice: 'S01', active_task: '—', auto_mode: 'on' });
  const input = { cwd, milestone, workflow_id: 'resumed-complete-slice', owner_token: 'fixture-owner', inventory: {
    roadmap_exists: true, context_exists: true, research_exists: true,
    slices: [{ id: 'S01', checked: false, plan_exists: true, research_exists: true, tasks: [] }, { id: 'S02', checked: false, plan_exists: false, tasks: [] }] } };
  const options = { prefsReader, inventoryReader: () => input.inventory };
  const call = (command, snapshot, extra = {}) => adapter.invoke(host, 'auto', command, { ...input, ...extra }, snapshot, options).result;
  return { cwd, milestone, input, call };
}
// The completer's canonical slice delivery: a legacy prose S-PLAN aggregating its verified task
// child through the public builder, exactly as shared/forge-completer-slice.md step 5.5 asks.
function publishSliceDelivery(f) {
  const base = `.gsd/milestones/${f.milestone}/slices/S01`;
  completion.publish(f.cwd, { milestone: f.milestone, slice: 'S01', task: 'T01' });
  const planText = '# S01: Fixture slice\n\n## Tasks\n\n- [x] **T01**: Fixture task\n';
  fs.writeFileSync(path.join(f.cwd, base, 'S01-PLAN.md'), planText);
  const input = { schema_version: 1, unit: { type: 'slice', id: 'S01', milestone: f.milestone }, plan: `${base}/S01-PLAN.md`,
    plan_fingerprint: delivery.sha256(planText), bindings: [],
    expected_children: [{ unit: { type: 'task', id: 'T01', slice: 'S01', milestone: f.milestone }, delivery: `${base}/tasks/T01/T01-DELIVERY.json` }],
    facts: { review: { status: 'completed with 0 open', reference: 'S01-REVIEW.md' } } };
  const built = delivery.buildDelivery(input, { ownerRoot: f.cwd, codeDir: f.cwd });
  assert(built.criteria.length && built.criteria.every(c => c.status === 'verificado'), JSON.stringify(built.diagnostics));
  fs.writeFileSync(path.join(f.cwd, base, 'S01-DELIVERY-INPUT.json'), JSON.stringify(input));
  fs.writeFileSync(path.join(f.cwd, base, 'S01-DELIVERY.json'), JSON.stringify(built));
  return [`${base}/S01-DELIVERY-INPUT.json`, `${base}/S01-DELIVERY.json`].map(ref => path.join(f.cwd, ...ref.split('/')));
}

try {
  for (const host of ['claude', 'codex']) {
    const f = fixture(host);
    const selected = f.call('next');
    assert.equal(selected.outcome, 'dispatch_required', JSON.stringify(selected)); assert.equal(selected.unit.key, 'complete-slice/S01');
    // Paused at dispatch: no worker, no partial attempt.
    const paused = f.call('pause', selected.snapshot); assert.equal(paused.lifecycle, 'paused', JSON.stringify(paused));
    const resumed = f.call('resume', paused.snapshot, { resume_intent: 'execute' });
    assert.equal(resumed.outcome, 'dispatch_required', JSON.stringify(resumed)); assert.equal(resumed.unit.key, 'complete-slice/S01');
    const beginKey = resumed.controller_result.details.transaction.idempotency_key;
    assert.match(beginKey, /^forge-orchestrate-resume-execution:/);
    const begin = controller.lookupRecord(f.cwd, 'transaction', beginKey);
    assert(begin.resumed_pause && !begin.resumed_pause.publication_required, 'complete-slice resume carries no owner publication');
    const completions = () => controller.readEvents(controller.eventsFile(f.cwd, f.milestone)).filter(row => row.action === 'complete').length;
    const before = completions();

    // 1. status:done alone (no delivery) never completes, and names its reason.
    const bare = f.call('complete', resumed.snapshot, { result: { status: 'done' } });
    assert.equal(bare.outcome, 'blocked'); assert.equal(bare.reason_code, 'execution-resume-delivery-required', JSON.stringify(bare));
    assert.equal(bare.controller_result.details.delivery.reason, 'delivery-missing');

    // 2. A valid delivery last written BEFORE the resumed begin is not this attempt's publication.
    const files = publishSliceDelivery(f);
    const stale = new Date(Date.parse(begin.created_at) - 60000);
    for (const file of files) fs.utimesSync(file, stale, stale);
    const old = f.call('complete', resumed.snapshot, { result: { status: 'done' } });
    assert.equal(old.reason_code, 'execution-resume-delivery-required');
    assert.equal(old.controller_result.details.delivery.reason, 'delivery-written-before-begin');

    // 3. A delivery whose child inventory does not match the slice plan is refused by the canonical rebuild.
    const now = new Date();
    for (const file of files) fs.utimesSync(file, now, now);
    const planFile = path.join(f.cwd, '.gsd/milestones', f.milestone, 'slices/S01/S01-PLAN.md'), planBytes = fs.readFileSync(planFile);
    fs.appendFileSync(planFile, '- [x] **T02**: Undelivered task\n');
    const drifted = f.call('complete', resumed.snapshot, { result: { status: 'done' } });
    assert.equal(drifted.reason_code, 'execution-resume-delivery-required');
    assert.notEqual(drifted.controller_result.details.delivery.reason, undefined);
    fs.writeFileSync(planFile, planBytes);
    assert.equal(completions(), before, 'refusals record no completion');
    assert.equal(lease.observe(f.cwd, 'complete-slice/S01').lease.generation, begin.lease_generation, 'refusals retain the resumed lease');

    // 4. The fresh canonical delivery completes the resumed begin, without any live inspector.
    const done = f.call('complete', resumed.snapshot, { result: { status: 'done' } });
    assert.equal(done.outcome, 'completed', JSON.stringify(done));
    const tx = controller.lookupRecord(f.cwd, 'transaction', beginKey + ':complete');
    assert.equal(tx.phase, 'committed');
    const proof = tx.result.output.owner_delivery_proof;
    assert.equal(proof.begin_key, beginKey); assert.equal(proof.proof_kind, 'resumed-slice-delivery');
    assert.equal(proof.delivery_fingerprint, JSON.parse(fs.readFileSync(files[1], 'utf8')).delivery_fingerprint);
    assert.equal(lease.observe(f.cwd, 'complete-slice/S01').lease, null, 'completion releases the resumed lease');
    assert.equal(controller.incompleteUnits(f.cwd, f.milestone).length, 0);
    console.log('PASS ' + host + ': dispatch-paused complete-slice resumes and completes natively only on a fresh canonical slice delivery');
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
