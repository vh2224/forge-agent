#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const orchestrate = require('./forge-orchestrate');
const state = require('./forge-state');

const roots = [];
const milestone = 'M-20260804000000-orchestrate-test';
function temp() { const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-orchestrate-Ω-')); roots.push(cwd); return cwd; }
function prefsReader() { return { ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } }; }
function setup() {
  const cwd = temp();
  fs.mkdirSync(path.join(cwd, '.gsd', 'milestones', milestone), { recursive: true });
  state.write(cwd, { milestone, phase: 'idle', active_slice: 'S01', active_task: '—', next_action: 'plan', auto_mode: 'off' });
  return cwd;
}
function nextInput(cwd, host) {
  return {
    cwd, milestone, host_runtime: host, owner_token: 'owner-neutral', idempotency_key: 'next-neutral-1', prefsReader,
    inventory: {
      roadmap_exists: true, context_exists: true, research_exists: true,
      slices: [{ id: 'S01', checked: false, plan_exists: true, research_exists: true, summary_exists: false, tasks: [{ id: 'T01', checked: false }] }],
      milestone_complete: false,
    },
  };
}
function withoutVolatile(value) { const copy = JSON.parse(JSON.stringify(value)); delete copy.details?.project_created; return copy; }

function testTargetSlice() {
  const adapter = require('./forge-long-workflow-adapter');
  const controller = require('./forge-unit-controller');
  const payload = host => {
    const input = nextInput(setup(), host);
    state.write(input.cwd, { ...state.read(input.cwd, milestone), active_slice: 'S02' });
    delete input.idempotency_key;
    input.prefsReader = () => ({ ok: true, prefs: { skip_slice_research: false, workflow: { skip_research: true } } });
    input.inventory.dependency_validation = true;
    input.inventory.slices = [
      { id: 'S01', checked: true, dependency_status: 'valid', dependencies: [] },
      { id: 'S02', dependency_status: 'valid', dependencies: ['S01'], research_exists: true, plan_exists: true, tasks: [{ id: 'T01', checked: true }] },
      { id: 'S03', dependency_status: 'valid', dependencies: [] },
      { id: 'S04', dependency_status: 'valid', dependencies: ['S01', 'S02', 'S03'] },
    ];
    return input;
  };
  for (const host of ['claude', 'codex']) {
    const next = (input, workflow_id) => adapter.invoke(host, 'auto', 'next', { ...input, workflow_id }).result;
    const untargeted = next(payload(host), 'default-slice');
    assert.strictEqual(untargeted.unit.key, 'complete-slice/S02');
    const input = payload(host);
    const preferred = next({ ...input, target_slice: 'S03' }, 'independent-slice');
    assert.strictEqual(preferred.unit.key, 'research-slice/S03');
    const admitted = controller.lookupRecord(input.cwd, 'transaction', preferred.controller_result.details.transaction.idempotency_key);
    assert.strictEqual(admitted.after.state.active_slice, 'S03');
    assert.strictEqual(admitted.workflow_binding.workflow_id, 'independent-slice');
    assert.strictEqual(next({ ...input, target_slice: 'S02' }, 'separate-workflow').reason_code, 'unit-incomplete');

    const refused = [['S04', 'units-blocked'], ['S01', 'target-slice-unavailable'], ['S99', 'target-slice-unavailable'], ['S03/x', 'target-slice-invalid']];
    for (const [target_slice, reason] of refused) {
      const blockedInput = payload(host);
      const blocked = next({ ...blockedInput, target_slice }, 'unavailable-slice');
      assert.strictEqual(blocked.outcome, 'blocked');
      assert.strictEqual(blocked.reason_code, reason);
      assert.strictEqual(controller.pendingTransactions(blockedInput.cwd).length, 0);
      assert.strictEqual(state.read(blockedInput.cwd, milestone).active_slice, 'S02');
    }
  }
}

try {
  testTargetSlice();
  // Real loop normalpath persists its workflow at the canonical BEGIN, not from payload JSON.
  for (const workflow of ['canonical-corre\u00e7\u00e3o', 'canonical-correc\u0327a\u0303o']) for (const mode of ['auto', 'task', 'step']) {
    const loop = require('./forge-loop-controller'), controller = require('./forge-unit-controller');
    const owner = setup(), payload = nextInput(owner, 'claude');
    payload.inventory.slices[0].tasks = [];
    payload.inventory.slices[0].plan_exists = false;
    payload.inventory.slices[0].research_exists = true;
    payload.workflow_id = 'payload-is-not-authority';
    const snapshot = loop.create({ mode, workflow_id: workflow + '-' + mode, host_runtime: 'claude', max_steps: 12 });
    const decision = loop.advance(snapshot, 'next', payload);
    const tx = controller.lookupRecord(owner, 'transaction', payload.idempotency_key);
    assert(tx, 'real loop reached canonical begin');
    assert.strictEqual(tx.workflow_binding.workflow_id, snapshot.workflow_id);
    assert(Buffer.from(tx.workflow_binding.workflow_id).equals(Buffer.from(workflow + '-' + mode)), 'loop/BEGIN preserve exact normalization form');
    assert.strictEqual(tx.workflow_binding.mode, mode);
    assert.notStrictEqual(tx.workflow_binding.workflow_id, payload.workflow_id);
    assert.strictEqual(tx.event.workflow_binding_sha256, controller.recordChecksum(tx.workflow_binding));
    assert(decision.snapshot || decision.workflow_id, 'real loop returned its normal protocol');
    assert.strictEqual(decision.controller_result.details.transaction.workflow_binding_sha256, tx.event.workflow_binding_sha256);
    const before = fs.readFileSync(controller.transactionFile(owner, payload.idempotency_key));
    const retry = orchestrate.next(payload, { workflow: { mode, workflow_id: snapshot.workflow_id, remaining_steps: 1 } });
    assert.notStrictEqual(retry.outcome, 'failed');
    assert(fs.readFileSync(controller.transactionFile(owner, payload.idempotency_key)).equals(before));
  }

  // Synthetic controller failure: retain safe context, never arbitrary exception data.
  const diagnosticRoot = setup(), diagnosticInput = nextInput(diagnosticRoot, 'codex');
  const synthetic = Object.assign(new Error('secret-token C:/private/source payload\n' + 'x'.repeat(10000)),
    { code: 'EPERM', syscall: 'rename', errno: -4048, path: 'C:/private/source', dest: '/private/dest', extra: 'secret-token' });
  const failed = orchestrate.next(diagnosticInput, { failpoint(stage) { if (stage === 'after-intent') throw synthetic; } });
  assert.strictEqual(failed.reason_code, 'EPERM');
  assert.strictEqual(failed.outcome, 'failed');
  assert.strictEqual(failed.diagnostic.stage, 'begin');
  assert.strictEqual(failed.diagnostic.syscall, 'rename');
  assert.strictEqual(failed.diagnostic.errno, -4048);
  assert.strictEqual(failed.diagnostic.message, 'operation not permitted');
  assert.strictEqual(failed.diagnostic.message_source, 'code-summary');
  assert.strictEqual(failed.diagnostic.transaction.phase, 'intent');
  assert.strictEqual(failed.diagnostic.transaction.status, 'observed');
  assert(/^\.gsd\/forge\/transactions\/transaction-v1-[a-f0-9]{64}\.json$/.test(failed.diagnostic.transaction.reference));
  const diagnosticTx = JSON.parse(fs.readFileSync(path.join(diagnosticRoot, failed.diagnostic.transaction.reference), 'utf8'));
  assert.strictEqual(diagnosticTx.phase, 'intent');
  assert.strictEqual(diagnosticTx.idempotency_key, diagnosticInput.idempotency_key);
  const serializedFailure = JSON.stringify(failed.diagnostic);
  for (const secret of ['secret-token', 'private', 'payload', 'xxxxx', 'stack']) assert(!serializedFailure.includes(secret));
  assert(serializedFailure.length < 1000);
  const unknownRoot = setup();
  const unknown = orchestrate.next(nextInput(unknownRoot, 'codex'), { failpoint(stage) {
    if (stage === 'after-intent') throw Object.assign(new Error('secret-token'), { syscall: 'secret-token', errno: Infinity });
  } });
  assert.strictEqual(unknown.reason_code, 'failed');
  assert.strictEqual(unknown.diagnostic.message, 'error details withheld');
  assert.strictEqual(unknown.diagnostic.syscall, null);
  assert.strictEqual(unknown.diagnostic.errno, null);
  assert.strictEqual(unknown.diagnostic.transaction.phase, 'intent');
  const controller = require('./forge-unit-controller');
  const originalLookup = controller.lookupRecord, originalSelect = controller.select;
  try {
    const unreadable = orchestrate.next(nextInput(setup(), 'codex'), { failpoint(stage) {
      if (stage === 'after-intent') {
        controller.lookupRecord = () => { throw new Error('private secondary read failure'); };
        throw synthetic;
      }
    } });
    assert.strictEqual(unreadable.reason_code, 'EPERM');
    assert.strictEqual(unreadable.diagnostic.transaction.status, 'unknown');
    assert.strictEqual(unreadable.diagnostic.transaction.phase, null);
    controller.lookupRecord = originalLookup;
    controller.select = () => { throw synthetic; };
    let stdout = '', stderr = '';
    assert.strictEqual(orchestrate.main(['--next', '--json', JSON.stringify({ cwd: diagnosticRoot, milestone })],
      text => { stdout += text; }, text => { stderr += text; }), 0);
    const publicFailure = JSON.parse(stdout);
    assert.strictEqual(publicFailure.diagnostic.stage, 'select');
    assert.strictEqual(publicFailure.diagnostic.transaction, null);
    assert.strictEqual(publicFailure.reason_code, 'EPERM');
    assert(!stdout.includes('secret-token'));
    assert.strictEqual(stderr, '');
  } finally { controller.lookupRecord = originalLookup; controller.select = originalSelect; }

  // init writes through forge-state and is byte/idempotency stable on retry.
  const cwd = temp();
  const first = orchestrate.init({ cwd, milestone, host_runtime: 'claude', project: 'Fixture', description: 'fixture project' });
  const second = orchestrate.init({ cwd, milestone, host_runtime: 'codex', project: 'Changed', description: 'ignored on retry' });
  assert.strictEqual(first.protocol_version, '1.0.0');
  assert.deepStrictEqual(first, second);
  assert(fs.existsSync(path.join(cwd, '.gsd', 'milestones', milestone, `${milestone}-STATE.md`)));

  // status is pure-read and omits provider/session metadata.
  const status = orchestrate.status({ cwd, milestone, host_runtime: 'codex', session: 'secret-session' });
  assert.strictEqual(status.reason_code, 'status-ready');
  assert.strictEqual(status.state.milestone, milestone);
  assert.strictEqual(status.state.phase, 'idle');
  assert.strictEqual(status.state.next_action, 'plan-milestone');
  assert.strictEqual(status.details.scope, 'inspection');
  assert(!JSON.stringify(status).includes('secret-session'));

  // Implicit status may read a sole personal milestone, never a peer's state.
  const personalFixture = require('./forge-personal-context.test').fixture();
  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const originalRead = fs.readFileSync;
  const deniedReads = [];
  try {
    personalFixture.work('M001', 'milestone');
    personalFixture.work('M002', 'milestone');
    personalFixture.bind('M001');
    personalFixture.bind('M002', { userHome: personalFixture.otherHome });
    Object.assign(process.env, { HOME: personalFixture.home, USERPROFILE: personalFixture.home });
    fs.readFileSync = function (file) {
      const name = String(file);
      if (name.includes('M002') || name.endsWith(path.sep + 'STATE.md') || name.startsWith(personalFixture.otherHome)) {
        deniedReads.push(name);
        throw new Error('unrelated work read');
      }
      return originalRead.apply(this, arguments);
    };
    const personalStatus = orchestrate.status({ cwd: personalFixture.project });
    assert.strictEqual(personalStatus.milestone, 'M001');
    assert.strictEqual(personalStatus.state.next_action, 'Plan slice');
    assert.strictEqual(personalStatus.details.scope, 'personal');
    const explicitStatus = orchestrate.status({ cwd: personalFixture.project, milestone: 'M001' });
    assert.deepStrictEqual(explicitStatus.state, personalStatus.state);
    assert.strictEqual(personalStatus.details.status_schema_version, '2.0.0');
    const originalStateRead = state.read;
    let stateReads = 0;
    try {
      state.read = function () {
        if (++stateReads > 1) throw new Error('status must not reread the snapshot state');
        return originalStateRead.apply(this, arguments);
      };
      assert.deepStrictEqual(orchestrate.status({ cwd: personalFixture.project }).state, personalStatus.state);
      assert.strictEqual(stateReads, 1);
      state.read = () => { throw Object.assign(new Error('fixture denied'), { code: 'EACCES' }); };
      const unreadable = orchestrate.status({ cwd: personalFixture.project });
      assert.strictEqual(unreadable.state, null);
      assert(unreadable.warnings.includes('M001: state-unreadable'));
    } finally { state.read = originalStateRead; }
    const source = path.join(personalFixture.project, '.gsd', 'milestones', 'M001', 'M001-STATE.md');
    const stateBytes = fs.readFileSync(source, 'utf8');
    fs.writeFileSync(source, stateBytes.replace('milestone: M001', 'milestone: M003'));
    const invalid = orchestrate.status({ cwd: personalFixture.project });
    assert.strictEqual(invalid.milestone, 'M001');
    assert.strictEqual(invalid.state, null);
    assert(invalid.warnings.includes('M001: state-invalid'));
    fs.writeFileSync(source, stateBytes);
    require('./forge-personal-context').saveCheckpoint({ ...personalFixture.options, id: 'M001', intent: 'checkpoint',
      checkpoint: { nextAction: [{ text: 'Personal next action', source }] } });
    assert.strictEqual(orchestrate.status({ cwd: personalFixture.project }).state.next_action, 'Personal next action');
    fs.appendFileSync(source, 'changed');
    const stale = orchestrate.status({ cwd: personalFixture.project });
    assert.strictEqual(stale.state, null);
    assert(stale.warnings.includes('M001: needs-reconciliation'));
    assert.strictEqual(stale.details.works[0].nextAction.validity, 'reconciliation-required');
    fs.writeFileSync(source, stateBytes);
    assert.deepStrictEqual(deniedReads, []);
    fs.readFileSync = originalRead;
    Object.assign(process.env, { HOME: personalFixture.otherHome, USERPROFILE: personalFixture.otherHome });
    assert.strictEqual(orchestrate.status({ cwd: personalFixture.project }).milestone, 'M002');
    Object.assign(process.env, { HOME: personalFixture.home, USERPROFILE: personalFixture.home });
    personalFixture.work('M003', 'milestone');
    personalFixture.bind('M003');
    const multiple = orchestrate.status({ cwd: personalFixture.project });
    assert.strictEqual(multiple.milestone, null, 'multiple personal milestones must not choose an arbitrary focus');
    assert.strictEqual(multiple.state, null);
    assert.deepStrictEqual(multiple.details.works.map(work => work.id), ['M001', 'M003']);
  } finally {
    fs.readFileSync = originalRead;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    personalFixture.cleanup();
  }

  // The same normalized next input has identical unit/state/event/outcome for both hosts.
  const claude = setup();
  const codex = setup();
  const left = orchestrate.next(nextInput(claude, 'claude'));
  const right = orchestrate.next(nextInput(codex, 'codex'));
  const neutral = value => ({ ...value, details: { ...value.details, transaction: { ...value.details.transaction,
    generation: '<generation>', begin_checksum: '<begin-checksum>', host_runtime: '<host>' } } });
  assert.deepStrictEqual(neutral(left), neutral(right));
  assert.strictEqual(left.outcome, 'completed');
  assert.strictEqual(left.unit.key, 'execute-task/T01');
  assert.strictEqual(left.events[0].event, 'unit-began');

  // A stale active slice is corrected by the same transaction that leases work.
  const advanced = nextInput(setup(), 'codex');
  advanced.inventory.slices.unshift({ id: 'S00', checked: true });
  advanced.inventory.slices[1].id = 'S02';
  const nextSlice = orchestrate.next(advanced);
  assert.strictEqual(nextSlice.unit.key, 'execute-task/T01');
  assert.strictEqual(nextSlice.state.active_slice, 'S02');
  assert.strictEqual(state.read(advanced.cwd, milestone).active_slice, 'S02');

  // Task IDs repeat across slices; an old completed T01 must not satisfy S02/T01.
  const sequential = nextInput(setup(), 'claude');
  delete sequential.idempotency_key;
  const firstTask = orchestrate.next(sequential);
  const firstKey = firstTask.details.transaction.idempotency_key;
  require('./fixtures/completion-delivery.cjs').publish(sequential.cwd, { milestone, slice: 'S01', task: 'T01' });
  assert.strictEqual(orchestrate.run('complete', { ...sequential, unit: firstTask.unit, begin_key: firstKey, result: { status: 'done' } }).outcome, 'completed');
  sequential.inventory.slices[0].checked = true;
  sequential.inventory.slices.push({ ...sequential.inventory.slices[0], id: 'S02', checked: false });
  const secondTask = orchestrate.next(sequential);
  assert.strictEqual(secondTask.state.active_slice, 'S02');
  assert.notStrictEqual(secondTask.details.transaction.idempotency_key, firstKey);
  assert.deepStrictEqual(orchestrate.next(sequential), secondTask, 'retry within S02 remains idempotent');

  // A crash left by the old release keeps its original key and recovery path.
  const legacy = nextInput(setup(), 'claude');
  legacy.idempotency_key = `forge-orchestrate-next:${milestone}:execute-task/T01`;
  const legacyKey = legacy.idempotency_key;
  assert.throws(() => orchestrate.next(legacy, { failpoint: point => point === 'after-intent' }), /failpoint/);
  delete legacy.idempotency_key;
  const restored = orchestrate.next(legacy);
  assert.strictEqual(restored.details.transaction.idempotency_key, legacyKey);
  assert.strictEqual(restored.state.active_slice, 'S01');
  assert.deepStrictEqual(orchestrate.next(legacy), restored);

  // Retry after a crash between intent and publication recovers the S02 transaction.
  const crash = setup();
  assert.throws(() => orchestrate.next(nextInput(crash, 'claude'), { failpoint: point => point === 'after-intent' }), /failpoint/);
  const recovered = orchestrate.next(nextInput(crash, 'codex'));
  const repeated = orchestrate.next(nextInput(crash, 'claude'));
  assert.strictEqual(recovered.outcome, 'completed');
  assert.deepStrictEqual(recovered, repeated);
  const eventFile = path.join(crash, '.gsd', 'milestones', milestone, `${milestone}-events.jsonl`);
  const events = fs.readFileSync(eventFile, 'utf8').trim().split(/\r?\n/).map(JSON.parse).filter((item) => item.idempotency_key === 'next-neutral-1');
  assert.strictEqual(events.length, 1);

  // A response without a durable boundary cannot be accepted as a resume.
  const needs = orchestrate.next({ cwd: setup(), milestone, response: { choice: 'x' } });
  assert.strictEqual(needs.outcome, 'blocked');
  assert.strictEqual(needs.reason_code, 'needs-input-boundary');

  // No work is a stable terminal outcome and does not acquire a lease.
  const done = setup();
  const noWork = orchestrate.next({ cwd: done, milestone, owner_token: 'owner-neutral', prefsReader, inventory: { roadmap_exists: true, context_exists: true, research_exists: true, slices: [{ id: 'S01', checked: true, plan_exists: true, research_exists: true, tasks: [] }], milestone_complete: true } });
  assert.strictEqual(noWork.outcome, 'no_work');
  assert.strictEqual(noWork.reason_code, 'no-next-unit');
  // Issue 550: the derived key of an administratively released (never invoked) begin is not replayed.
  {
    const runs = require('./forge-runs'), controller = require('./forge-unit-controller'), crypto = require('crypto');
    const sort = v => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v;
    const digest = v => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(sort(v))).digest('hex');
    const previous = process.env.CODEX_THREAD_ID;
    try {
      const released = nextInput(setup(), 'codex');
      delete released.idempotency_key; released.owner_token = 'owner-550-old';
      const first = orchestrate.next(released);
      const oldKey = first.details.transaction.idempotency_key;
      assert.strictEqual(oldKey, `forge-orchestrate-next:${milestone}:execute-task/T01:S01`);
      process.env.CODEX_THREAD_ID = 'issue550-old';
      runs.add(released.cwd, { id: milestone, kind: 'milestone', session_id: 'issue550-old', host_runtime: 'codex', owner_session_source: 'CODEX_THREAD_ID', pending_decisions: [] });
      const begin = controller.lookupRecord(released.cwd, 'transaction', oldKey);
      process.env.CODEX_THREAD_ID = 'issue550-new';
      const settled = runs.settleInterruptedOwner(released.cwd, milestone, { hostRuntime: 'codex', expectedSession: 'issue550-new', prefsReader,
        expectedRecordSha256: digest(fs.readFileSync(runs.runFile(released.cwd, milestone)).toString('utf8')),
        lineage: { begin_key: oldKey, begin_checksum: digest(begin), successors: [] },
        inspectInterruption: ({ begin: b }) => ({ begin_key: b.idempotency_key, begin_checksum: digest(b), invocation_status: 'not-invoked',
          receipt_path: null, saved_response: 'none-observed', roots: [{ root_id: 'primary', path: released.cwd }], pending_questions: [],
          observation_reference: 'disposable fixture: dispatch never started, zero provider calls' }),
        processProbe: () => 'stopped', reconcileRoots: ({ root }) => ({ root_id: root.root_id, process_stopped: true, reconciled: true }),
        attestOwnerInterruption: challenge => ({ challenge_sha256: digest(challenge), previous_owner_stopped: true, workspace_quiescent: true,
          reference: 'disposable fixture trusted-host attestation' }) });
      assert.strictEqual(settled.status, 'interrupted-and-transferred');
      released.owner_token = 'owner-550-new';
      const exactDecision = { unit: begin.unit, details: { transaction: { idempotency_key: oldKey, begin_checksum: digest(begin) } } };
      assert.strictEqual(orchestrate.validatePending(released, exactDecision).released, true, 'exact released decision permits a fresh owner');
      const loop = require('./forge-loop-controller');
      const pending = loop.advance(loop.create({ mode: 'step', workflow_id: 'issue550-binding', host_runtime: 'codex', max_steps: 5 }),
        'next', released, { orchestrate: { run: () => first } });
      for (const kind of ['milestone', 'unit', 'host', 'checksum']) {
        const payload = { ...released }, snapshot = JSON.parse(JSON.stringify(pending.snapshot));
        const decision = snapshot.last_decision.controller_result;
        if (kind === 'milestone') payload.milestone = milestone + '-foreign';
        if (kind === 'unit') decision.unit = { ...decision.unit, id: 'T99', key: 'execute-task/T99' };
        if (kind === 'host') { snapshot.host_runtime = 'claude'; payload.host_runtime = 'claude'; }
        if (kind === 'checksum') decision.details.transaction.begin_checksum = 'f'.repeat(64);
        const beforeDecision = JSON.stringify(snapshot.last_decision), beforeTransactions = fs.readdirSync(controller.transactionDir(released.cwd)).sort();
        let selections = 0;
        const refused = loop.advance(snapshot, 'next', payload, { orchestrate: {
          validatePending: (input, value) => orchestrate.validatePending(input, value),
          run: () => { selections++; throw new Error('foreign released decision must not select'); },
        } });
        assert.strictEqual(refused.outcome, 'blocked', kind); assert.strictEqual(refused.reason_code, 'unit-identity-mismatch', kind);
        assert.strictEqual(selections, 0, kind); assert.strictEqual(JSON.stringify(refused.snapshot.last_decision), beforeDecision, kind + ' preserves pending decision');
        assert.deepStrictEqual(fs.readdirSync(controller.transactionDir(released.cwd)).sort(), beforeTransactions, kind + ' writes no begin');
      }
      const fresh = orchestrate.next(released);
      const freshKey = fresh.details.transaction.idempotency_key;
      assert.strictEqual(freshKey, `${oldKey}:released-${digest(begin).slice(0, 16)}`, 'deterministic successor key');
      const freshBegin = controller.lookupRecord(released.cwd, 'transaction', freshKey);
      assert.strictEqual(freshBegin.action, 'begin'); assert.strictEqual(freshBegin.unit.key, 'execute-task/T01');
      assert.notStrictEqual(freshBegin.owner_digest, begin.owner_digest); assert.notStrictEqual(freshBegin.lease_generation, begin.lease_generation);
      assert.strictEqual(orchestrate.next(released).details.transaction.idempotency_key, freshKey, 'retry replays the successor begin');
    } finally { if (previous === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = previous; }
  }

  console.log('forge-orchestrate tests passed');
} finally {
  for (const cwd of roots) fs.rmSync(cwd, { recursive: true, force: true });
}
