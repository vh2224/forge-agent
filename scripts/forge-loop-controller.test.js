#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const loop = require('./forge-loop-controller.js');
const state = require('./forge-state.js');

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'long-workflows', 'platform-vectors.json'), 'utf8'));
const roots = [];
const milestone = 'M-20260804000000-loop-test';
function temp(platform, host) { const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `forge-loop-${platform}-${host}-Ω-`)); roots.push(cwd); return cwd; }
function prefsReader() { return { ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } }; }
function setup(platform, host) {
  const cwd = path.join(temp(platform, host), vectors.path_suffix); fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(cwd, '.gsd', 'milestones', milestone), { recursive: true });
  state.write(cwd, { milestone, phase: 'idle', active_slice: 'S01', active_task: '—', next_action: 'plan', auto_mode: 'off' });
  return cwd;
}
function input(cwd, owner = 'owner-neutral', key = 'loop-neutral-1') {
  return {
    cwd, milestone, owner_token: owner, idempotency_key: key, prefsReader,
    description: vectors.crlf_description,
    inventory: {
      roadmap_exists: true, context_exists: true, research_exists: true,
      slices: [{ id: 'S01', checked: false, plan_exists: true, research_exists: true, summary_exists: false, tasks: [{ id: 'T01', checked: false }] }],
      milestone_complete: false,
    },
  };
}

try {
  {
    const f = require('./forge-loop-failure.test').fixture();
    try {
      const held = require('./forge-unit-lease');
      assert(held.release(f.cwd, f.selected.unit.key, f.input.owner_token, f.begin.generation).ok);
      const repeated = loop.advance(f.selected.snapshot, 'next', { ...f.input, host_runtime: f.host });
      assert.strictEqual(repeated.reason_code, 'lease-owner-mismatch');
      assert.strictEqual(repeated.snapshot.step_count, 1);
    } finally { require('./forge-loop-failure.test').cleanup(f); }
  }
  let cases = 0;
  for (const platform of vectors.platforms) for (const host of vectors.hosts) {
    cases += 1;
    const cwd = setup(platform, host);
    const initial = loop.create({ mode: 'auto', workflow_id: `${platform}-${host}`, host_runtime: host, max_steps: 3 });
    const first = loop.advance(initial, 'next', input(cwd));
    assert.strictEqual(first.outcome, 'dispatch_required');
    assert.strictEqual(first.action, 'dispatch');
    assert.strictEqual(first.unit.key, 'execute-task/T01');
    assert.strictEqual(first.snapshot.step_count, 1);
    assert.strictEqual(first.host_runtime, host);
    const repeated = loop.advance(first.snapshot, 'next', input(cwd));
    assert.deepStrictEqual(repeated, first, `${platform}/${host} retry is idempotent`);

    const paused = loop.advance(first.snapshot, 'pause', input(cwd));
    assert.strictEqual(paused.outcome, 'needs_input');
    assert.strictEqual(paused.lifecycle, 'paused');
    assert(paused.boundary && paused.boundary.idempotency_key);
    const resumed = loop.advance(paused.snapshot, 'resume', { ...input(cwd), host_runtime: host === 'claude' ? 'codex' : 'claude', resume_intent: 'execute' });
    assert.strictEqual(resumed.outcome, 'dispatch_required');
    assert.strictEqual(resumed.lifecycle, 'dispatch_required');
    assert.strictEqual(resumed.host_runtime, host === 'claude' ? 'codex' : 'claude');
    assert.strictEqual(JSON.stringify(resumed).includes(vectors.crlf_description), false);
  }
  assert.strictEqual(cases, 6);

  // A second owner cannot convert an active lease into a new dispatch.
  const contested = setup('win32', 'claude');
  const ownerA = loop.advance(loop.create({ mode: 'auto', workflow_id: 'lease-a', host_runtime: 'claude' }), 'next', input(contested, 'owner-a', 'lease-a'));
  assert.strictEqual(ownerA.outcome, 'dispatch_required');
  const ownerB = loop.advance(loop.create({ mode: 'auto', workflow_id: 'lease-b', host_runtime: 'codex' }), 'next', input(contested, 'owner-b', 'lease-b'));
  assert.strictEqual(ownerB.outcome, 'blocked');
  assert.strictEqual(ownerB.reason_code, 'lease-active');

  // Task mode over a MILESTONE unit: the same controller with a one-unit budget
  // and terminal resume. `input()` supplies a milestone and a milestone-shaped
  // inventory, so this covers the budget/terminal semantics only — never a
  // standalone task. That gap is what let the missing selection path ship green;
  // the block further below is what actually exercises it.
  const taskCwd = setup('darwin', 'codex');
  const task = loop.advance(loop.create({ mode: 'task', workflow_id: 'task-one', host_runtime: 'codex' }), 'pause', input(taskCwd, 'task-owner', 'task-one'));
  assert.strictEqual(task.lifecycle, 'paused');
  const taskDone = loop.advance(task.snapshot, 'resume', { ...input(taskCwd, 'task-owner', 'task-one'), resume_intent: 'execute' });
  assert.strictEqual(taskDone.lifecycle, 'dispatch_required');
  assert.strictEqual(taskDone.action, 'dispatch');
  assert.strictEqual(taskDone.snapshot.step_count, task.snapshot.step_count);
  assert.strictEqual(loop.advance(taskDone.snapshot, 'complete', { ...input(taskCwd, 'task-owner', 'task-one'), result: { status: 'done' } }).reason_code, 'execution-resume-delivery-required');

  // A STANDALONE task (no milestone) has no selectable unit in this layer and is
  // refused by name — not by a generic invalid-request thrown from the delegate.
  const looseCwd = setup('linux', 'claude');
  const loose = { cwd: looseCwd, owner_token: 'loose-owner', idempotency_key: 'loose-1', prefsReader };
  const refused = loop.advance(loop.create({ mode: 'task', workflow_id: 'loose-task', host_runtime: 'claude' }), 'next', loose);
  assert.strictEqual(refused.outcome, 'blocked');
  assert.strictEqual(refused.reason_code, 'task-scope-unsupported');
  assert.strictEqual(refused.action, 'stop');
  assert.strictEqual(refused.unit, null);
  assert.strictEqual(refused.controller_result, null, 'refusal must never reach forge-orchestrate');
  // The request is refused, the workflow is untouched: no transition, no step
  // consumed, and a repeat answers identically instead of decaying to terminal.
  assert.strictEqual(refused.lifecycle, 'idle');
  assert.strictEqual(refused.snapshot.step_count, 0);
  assert.deepStrictEqual(loop.advance(refused.snapshot, 'next', loose), refused);
  assert.strictEqual(loop.advance(loop.create({ mode: 'task', workflow_id: 'loose-pause', host_runtime: 'claude' }), 'pause', loose).reason_code, 'task-scope-unsupported');
  // Nothing durable may be written for a request that was never delegated.
  for (const dir of ['leases', 'transactions', 'boundaries', 'results']) {
    assert.strictEqual(fs.existsSync(path.join(looseCwd, '.gsd', 'forge', dir)), false, `refusal must not write .gsd/forge/${dir}`);
  }
  // `auto` deliberately keeps throwing: there a milestone always exists, so its
  // absence is a caller bug. Asserted so nobody quiets it for symmetry.
  assert.throws(() => loop.advance(loop.create({ mode: 'auto', workflow_id: 'auto-no-milestone', host_runtime: 'claude' }), 'next', loose), (error) => error.code === 'invalid-request');
  // Positive control: the guard must not blanket-refuse task mode. A task unit
  // scoped to a milestone still dispatches exactly as before.
  const scopedCwd = setup('win32', 'codex');
  const scoped = loop.advance(loop.create({ mode: 'task', workflow_id: 'scoped-task', host_runtime: 'codex' }), 'next', input(scopedCwd, 'scoped-owner', 'scoped-1'));
  assert.strictEqual(scoped.outcome, 'dispatch_required');
  assert.strictEqual(scoped.unit.key, 'execute-task/T01');

  assert.throws(() => loop.advance(loop.create({ mode: 'auto', workflow_id: 'host-lock', host_runtime: 'claude' }), 'next', { ...input(setup('linux', 'claude')), host_runtime: 'codex' }), (error) => error.code === 'host-runtime-mismatch');
  assert.throws(() => loop.create({ mode: 'unknown', workflow_id: 'bad', host_runtime: 'claude' }), (error) => error.code === 'invalid-mode');

  // T10: a budget resume after a consumed failure never delegates next. The
  // owner names the linked entry; only an explicit entry continues the unit.
  {
    const calls = [], reconcileRetainedClaim = () => ({});
    const blocked = { ...loop.create({ mode: 'auto', workflow_id: 'budget-linked', host_runtime: 'codex', max_steps: 3 }),
      lifecycle: 'blocked', step_count: 1, time_block: { milestone, contract_version: 1, contract_sha256: 'c'.repeat(64) },
      consumed_failure: { begin: { idempotency_key: 'b' }, unit: { type: 'execute-task', id: 'T01', key: 'execute-task/T01' },
        failure_key: 'consume-failure:f', failure_checksum: 'd'.repeat(64) }, pending_questions: [] };
    const fake = reply => ({ run: (operation, payload, trusted) => { calls.push({ operation, payload, trusted }); return reply(operation, payload); } });
    const required = loop.advance(blocked, 'resume-budget', { cwd: '/fixture', milestone, reconcileRetainedClaim: 'json-is-not-an-adapter' },
      { orchestrate: fake(() => ({ outcome: 'blocked', reason_code: 'linked-reentry-required', details: { failures: [] } })), reconcileRetainedClaim });
    assert.strictEqual(required.reason_code, 'linked-reentry-required');
    assert.strictEqual(required.snapshot.lifecycle, 'blocked'); assert.deepStrictEqual(required.snapshot.time_block, blocked.time_block);
    assert.deepStrictEqual(calls.map(row => row.operation), ['resume-budget']);
    assert.deepStrictEqual(calls[0].payload.consumed_failure, { unit: blocked.consumed_failure.unit,
      failure_key: 'consume-failure:f', failure_checksum: 'd'.repeat(64) });
    assert.strictEqual(calls[0].trusted.reconcileRetainedClaim, reconcileRetainedClaim, 'only the trusted dependency is an adapter');
    calls.length = 0;
    const entry = { entry_id: 'linked-1', authorization_ref: 'live', failure_key: 'consume-failure:f', failure_checksum: 'd'.repeat(64) };
    const entered = loop.advance(blocked, 'resume-budget', { cwd: '/fixture', milestone, unit: blocked.consumed_failure.unit, entry },
      { orchestrate: fake(() => ({ outcome: 'completed', reason_code: 'entry-ready', unit: blocked.consumed_failure.unit,
        details: { transaction: { idempotency_key: 'linked-entry:x' } } })) });
    assert.strictEqual(entered.outcome, 'dispatch_required'); assert.strictEqual(entered.reason_code, 'entry-ready');
    assert.strictEqual(entered.snapshot.step_count, 2); assert.strictEqual(entered.snapshot.last_entry_id, 'linked-1');
    assert.strictEqual(entered.snapshot.time_block, undefined); assert.deepStrictEqual(calls.map(row => row.operation), ['resume-budget']);
    calls.length = 0;
    const exhausted = loop.advance({ ...blocked, step_count: 3 }, 'resume-budget', { cwd: '/fixture', milestone, entry },
      { orchestrate: fake(() => { throw Error('must not delegate'); }) });
    assert.strictEqual(exhausted.reason_code, 'step-budget-exhausted'); assert.strictEqual(calls.length, 0);
    const { consumed_failure: _consumed, ...normal } = blocked;
    const resumed = loop.advance(normal, 'resume-budget', { cwd: '/fixture', milestone },
      { orchestrate: fake(operation => operation === 'resume-budget' ? { outcome: 'completed', reason_code: 'budget-resume-ready' }
        : { outcome: 'completed', reason_code: 'unit-selected', unit: { type: 'execute-task', id: 'T02', key: 'execute-task/T02' } }) });
    assert.strictEqual(resumed.outcome, 'dispatch_required');
    assert.deepStrictEqual(calls.map(row => row.operation), ['resume-budget', 'next'], 'normal boundary path still delegates next');
    assert.strictEqual(calls[0].payload.consumed_failure, undefined);
  }

  // S02/T06: time-option-pending stores a locator block; only the named
  // resume-time-option continues the SAME snapshot, after the owner's check.
  for (const host of ['claude', 'codex']) {
    const calls = [], sha = 'e'.repeat(64);
    let ready = false;
    const fake = { run: (operation, payload) => {
      calls.push({ operation, payload });
      if (operation === 'resume-time-option') return ready ? { outcome: 'completed', reason_code: 'time-option-ready' }
        : { outcome: 'blocked', reason_code: 'time-option-pending', details: { time_options: { status: 'decision-pending', options_sha256: sha } } };
      if (ready) return { outcome: 'completed', reason_code: 'unit-selected', unit: { type: 'plan-milestone', id: milestone, key: `plan-milestone/${milestone}` },
        details: { transaction: { idempotency_key: 'begin-plan' } } };
      return { outcome: 'blocked', reason_code: 'time-option-pending', milestone, details: { time_options: { status: 'decision-pending', options_sha256: sha } } };
    } };
    const initial = loop.create({ mode: 'auto', workflow_id: `time-option-${host}`, host_runtime: host, max_steps: 5 });
    const blocked = loop.advance(initial, 'next', { cwd: '/fixture', milestone }, { orchestrate: fake });
    assert.deepStrictEqual([blocked.outcome, blocked.reason_code, blocked.snapshot.lifecycle], ['blocked', 'time-option-pending', 'blocked']);
    assert.deepStrictEqual(blocked.snapshot.time_option_block, { milestone, options_sha256: sha });
    assert.strictEqual(loop.advance(blocked.snapshot, 'next', { cwd: '/fixture', milestone }, { orchestrate: fake }).reason_code, 'workflow-terminal', 'next alone never continues');
    // Pending: the block is kept and nothing is dispatched.
    calls.length = 0;
    const pending = loop.advance(blocked.snapshot, 'resume-time-option', { cwd: '/fixture', milestone, approved: true,
      time_option_block: { milestone, options_sha256: 'f'.repeat(64) } }, { orchestrate: fake });
    assert.deepStrictEqual([pending.outcome, pending.reason_code, pending.snapshot.lifecycle, pending.snapshot.step_count], ['blocked', 'time-option-pending', 'blocked', 0]);
    assert.deepStrictEqual(pending.snapshot.time_option_block, blocked.snapshot.time_option_block);
    assert.deepStrictEqual(calls.map(row => row.operation), ['resume-time-option']);
    assert.deepStrictEqual(calls[0].payload.time_option_block, { milestone, options_sha256: sha }, 'the snapshot block, never caller JSON, is delegated');
    // Ready: the block is cleared, the same snapshot goes idle and next dispatches once.
    ready = true; calls.length = 0;
    const resumed = loop.advance(blocked.snapshot, 'resume-time-option', { cwd: '/fixture', milestone }, { orchestrate: fake });
    assert.deepStrictEqual([resumed.outcome, resumed.unit.key, resumed.snapshot.step_count, resumed.snapshot.time_option_block, resumed.snapshot.workflow_id],
      ['dispatch_required', `plan-milestone/${milestone}`, 1, undefined, `time-option-${host}`]);
    assert.deepStrictEqual(calls.map(row => row.operation), ['resume-time-option', 'next']);
    // Invalid without a blocked lifecycle and block: no delegation at all.
    calls.length = 0;
    for (const snapshot of [initial, { ...blocked.snapshot, time_option_block: undefined }, { ...blocked.snapshot, lifecycle: 'idle' }]) {
      const invalid = loop.advance(snapshot, 'resume-time-option', { cwd: '/fixture', milestone }, { orchestrate: fake });
      assert.deepStrictEqual([invalid.outcome, invalid.reason_code], ['blocked', 'time-option-resume-invalid']);
    }
    assert.strictEqual(calls.length, 0);
    // A budget block keeps its own continuation; a refused option code is named.
    const refused = loop.advance(blocked.snapshot, 'resume-time-option', { cwd: '/fixture', milestone },
      { orchestrate: { run: () => ({ outcome: 'blocked', reason_code: 'time-options-invalid' }) } });
    assert.strictEqual(refused.reason_code, 'time-options-invalid');
    assert.strictEqual(loop.advance(blocked.snapshot, 'resume-budget', { cwd: '/fixture', milestone }, { orchestrate: fake }).reason_code, 'budget-resume-invalid');
  }
  assert.ok(loop.COMMANDS.includes('resume-time-option'));

  // Issue 343 U1: a dispatched batch is held as current_batch (never current_unit), charges one
  // step per member, replays without a second charge, refuses every single-unit command by name
  // and clears only through batch-ack once the owner reports every member terminal.
  for (const host of ['claude', 'codex']) {
    const calls = [], batchId = `batch-${'1'.repeat(32)}`, digest = '2'.repeat(64);
    let terminal = false;
    const members = ['T01', 'T02'].map(id => ({ unit: { type: 'execute-task', id, key: `execute-task/${id}` },
      transaction: { idempotency_key: `forge-execution-batch:${batchId}:execute-task/${id}` } }));
    const fake = {
      run: (operation, payload, trusted) => {
        calls.push({ operation, payload, trusted });
        if (operation === 'next') return { outcome: 'completed', reason_code: 'batch-selected', unit: null,
          details: { dispatch_batch: { batch_id: batchId, manifest_sha256: digest, members } } };
        if (operation === 'batch-status') return { outcome: 'completed', reason_code: 'batch-status-ready', details: { batch: { terminal } } };
        if (operation === 'batch-ack') return terminal ? { outcome: 'completed', reason_code: 'batch-acked' } : { outcome: 'blocked', reason_code: 'batch-members-pending' };
        throw new Error(`unexpected ${operation}`);
      },
      validatePending: () => ({ ok: true }),
    };
    const initial = loop.create({ mode: 'auto', workflow_id: `batch-${host}`, host_runtime: host, max_steps: 5 });
    const first = loop.advance(initial, 'next', { cwd: '/fixture', milestone }, { orchestrate: fake });
    assert.deepStrictEqual([first.outcome, first.action, first.reason_code, first.unit, first.snapshot.current_unit, first.snapshot.step_count],
      ['dispatch_required', 'dispatch-batch', 'batch-ready', null, null, 2]);
    assert.deepStrictEqual(first.snapshot.current_batch, { batch_id: batchId, manifest_sha256: digest, members: ['execute-task/T01', 'execute-task/T02'] });
    assert.deepStrictEqual(calls[0].trusted.workflow, { mode: 'auto', workflow_id: `batch-${host}`, remaining_steps: 5 }, 'the loop passes its own mode and budget');
    const replayed = loop.advance(first.snapshot, 'next', { cwd: '/fixture', milestone }, { orchestrate: fake });
    assert.deepStrictEqual([replayed.snapshot.step_count, calls.length], [2, 1], 'replay is uncharged and never delegates next again');
    for (const command of ['complete', 'pause', 'resume', 'consume-failure', 'reenter', 'resume-budget', 'resume-time-option']) {
      const refused = loop.advance(first.snapshot, command, { cwd: '/fixture', milestone, response: 'sim', resume_intent: 'execute', result: { status: 'done' } }, { orchestrate: fake });
      assert.deepStrictEqual([refused.outcome, refused.reason_code, refused.controller_result], ['blocked', 'batch-active', null], command);
    }
    assert.strictEqual(calls.length, 1, 'no single-unit command was delegated');
    const pending = loop.advance(first.snapshot, 'batch-ack', { cwd: '/fixture', milestone, approved: true, batch: { batch_id: `batch-${'9'.repeat(32)}` } }, { orchestrate: fake });
    assert.deepStrictEqual([pending.outcome, pending.reason_code, pending.snapshot.current_batch.batch_id], ['blocked', 'batch-members-pending', batchId]);
    assert.deepStrictEqual(calls[calls.length - 1].payload.batch, { batch_id: batchId, manifest_sha256: digest }, 'the snapshot locator, never caller JSON');
    assert.strictEqual(loop.advance(first.snapshot, 'batch-status', { cwd: '/fixture', milestone }, { orchestrate: fake }).action, 'observe');
    terminal = true;
    const acked = loop.advance(first.snapshot, 'batch-ack', { cwd: '/fixture', milestone }, { orchestrate: fake });
    assert.deepStrictEqual([acked.outcome, acked.action, acked.snapshot.lifecycle, acked.snapshot.current_batch, acked.snapshot.last_decision],
      ['completed', 'continue', 'idle', undefined, null]);
    assert.strictEqual(loop.advance(acked.snapshot, 'batch-ack', { cwd: '/fixture', milestone }, { orchestrate: fake }).reason_code, 'batch-not-active');
    // Budget: a batch larger than the remaining steps is never charged partially.
    const tight = loop.advance({ ...initial, step_count: 4 }, 'next', { cwd: '/fixture', milestone }, { orchestrate: fake });
    assert.deepStrictEqual([tight.outcome, tight.reason_code, tight.snapshot.step_count, tight.snapshot.current_batch], ['blocked', 'step-budget-exhausted', 4, undefined]);
    // Snapshot compatibility: older snapshots carry no current_batch; a batch excludes current_unit.
    assert.throws(() => loop.validateSnapshot({ ...first.snapshot, current_unit: members[0].unit }), error => error.code === 'invalid-snapshot');
    assert.throws(() => loop.validateSnapshot({ ...first.snapshot, current_batch: { batch_id: batchId, manifest_sha256: digest, members: [] } }),
      error => error.code === 'invalid-snapshot');
    assert.doesNotThrow(() => loop.validateSnapshot({ ...initial, current_batch: null }));
  }
  assert.ok(loop.COMMANDS.includes('batch-status') && loop.COMMANDS.includes('batch-ack'));
  {
    // Issue 550: a pending single-unit decision whose begin was closed administratively is stale.
    let verdict = { ok: true }, selections = 0;
    const unit = { type: 'execute-task', id: 'T01', key: 'execute-task/T01' };
    const fake = {
      run: operation => { assert.strictEqual(operation, 'next'); selections += 1;
        return { outcome: 'completed', reason_code: 'unit-ready', unit, details: { transaction: { idempotency_key: 'begin-' + selections } } }; },
      validatePending: () => verdict,
    };
    const first = loop.advance(loop.create({ mode: 'step', workflow_id: 'issue550', host_runtime: 'claude', max_steps: 5 }), 'next', { cwd: '/fixture', milestone: 'M-1' }, { orchestrate: fake });
    assert.deepStrictEqual([first.outcome, first.snapshot.step_count, selections], ['dispatch_required', 1, 1]);
    verdict = { ok: false, reason: 'unit-identity-mismatch' };
    const refused = loop.advance(first.snapshot, 'next', { cwd: '/fixture', milestone: 'M-1' }, { orchestrate: fake });
    assert.deepStrictEqual([refused.outcome, refused.reason_code, selections], ['blocked', 'unit-identity-mismatch', 1], 'other refusals still block');
    verdict = { ok: false, reason: 'pending-begin-released', released: true };
    const fresh = loop.advance(first.snapshot, 'next', { cwd: '/fixture', milestone: 'M-1' }, { orchestrate: fake });
    assert.deepStrictEqual([fresh.outcome, fresh.reason_code, fresh.unit, selections], ['dispatch_required', 'unit-ready', unit, 2], 'fresh selection after release');
    assert.strictEqual(fresh.snapshot.last_decision.controller_result.details.transaction.idempotency_key, 'begin-2');
  }

  const source = fs.readFileSync(path.join(__dirname, 'forge-loop-controller.js'), 'utf8');
  assert.strictEqual(/child_process|\bspawn(?:Sync)?\s*\(/.test(source), false, 'controller must not spawn');
  console.log(`forge-loop-controller tests passed (${cases} host/platform vectors)`);
} finally {
  for (const cwd of roots) fs.rmSync(cwd, { recursive: true, force: true });
}
