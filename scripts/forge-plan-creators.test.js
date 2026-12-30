#!/usr/bin/env node
'use strict';

// forge-plan-creators.test.js — issue 343 U0e: the owner mutation gates of the direct
// creators (add-task, add-slice, decompose) in scripts/forge-plan-validation.js, driven
// through real subprocesses of its CLI (begin-mutation, finish-mutation, check).
//
//   U0e-1 add-task begin/write/finish admits a valid decimal addition without a new run;
//   U0e-2 a missing-field addition stays unready after restart and creates no receipt;
//   U0e-3 add-slice needs a fully valid graph and decompose keeps the original plan except
//         DECOMPOSED (and only at a safe owner boundary);
//   U0e-4 legacy mixed slice: strict new subset, sequential slice, no backfill;
//   plus the mutation chain itself: exact records bound to their owner, failing closed.
//
// Enrolled slices are planned and completed by the real controller (begin/complete); the
// execute readiness is observed through the real controller begin, in process and in a
// fresh process. The only rewritten records are the named forgeries of the chain test.
// Everything is synthetic and local: no provider, network or operator history.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const controller = require('./forge-unit-controller');
const state = require('./forge-state');
const lease = require('./forge-unit-lease');
const repair = require('./forge-repair');
const pv = require('./forge-plan-validation');

const MODULE = path.join(__dirname, 'forge-plan-validation.js');
const PARALLELISM = path.join(__dirname, 'forge-parallelism.js');
const CONTROLLER = path.join(__dirname, 'forge-unit-controller.js');
const TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-plan-creators-')));
const M = 'M-20261108000000-plan-creators';
const S = 'S01';
const HOST = 'claude';
const LINK = process.platform === 'win32' ? 'junction' : 'dir';
const PREFS = { workflow: { skip_discuss: true, skip_research: true }, plan_gate: { interactive: false, ask_in_auto: false } };
const prefsReader = () => ({ ok: true, prefs: PREFS });

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.log(`  ✗ ${name}`);
    console.log(`      ${error && error.stack ? error.stack : error}`);
  }
}

// ── Small helpers ─────────────────────────────────────────────────────────────

function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}
// The chain record checksum (sha256 of the sorted-key JSON without record_sha256), used only
// to recompose a deliberate self-consistent forgery.
function recordDigest(record) {
  const { record_sha256: _digest, ...content } = record;
  return sha(JSON.stringify(stable(content)));
}
function bytesOf(file) { return fs.existsSync(file) ? sha(fs.readFileSync(file)) : null; }
function held(dir, unit) { return lease.observe(dir, unit).lease; }
// A named refusal of the module API.
function refuses(fn, code, label) {
  let caught = null;
  let value;
  try { value = fn(); } catch (error) { caught = error; }
  assert(caught, `${label}: expected ${code}, got ${JSON.stringify(value)}`);
  assert.strictEqual(caught.code, code, `${label}: ${caught && caught.message}`);
  assert(pv.CODES.includes(code) || code.startsWith('plan-declaration-'), `${label}: ${code} is a named refusal`);
  return caught;
}
// Every file and directory of a tree, with file digests.
function tree(root) {
  const out = {};
  const visit = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out[`${name}/`] = 'directory';
        visit(file, name);
      } else out[name] = sha(fs.readFileSync(file));
    }
  };
  visit(root, '');
  return out;
}
function changes(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]).sort();
}

// ── Synthetic plans ───────────────────────────────────────────────────────────

// A new task plan with explicit declarations and the structured must_haves the strict product
// parser admits. `depends` is the frontmatter line (null omits it), `writes: null` omits the
// writes key and `head` adds frontmatter lines (imported flags, for instance).
function taskPlan(id, options = {}) {
  const file = options.file || `src/${id.toLowerCase().replace('.', '-')}.js`;
  const lines = ['---', 'tier: standard', ...(options.head || [])];
  if (options.depends !== null) lines.push(options.depends || 'depends: []');
  if (options.writes !== null) lines.push('writes:', `  - "${file}"`);
  lines.push('must_haves:', '  truths:', `    - "${id} fixture behavior is observable"`, '  artifacts:', `    - path: "${file}"`,
    '      provides: "fixture module"', '      min_lines: 1', '  key_links: []', 'expected_output:', `  - ${file}`,
    '---', '', `# ${id}: Fixture task`, '', 'Prose never counts as a declaration.', '');
  return lines.join('\n');
}
// The S-plan task list in the forge-status parsePlanTasks grammar.
function slicePlan(ids, slice = S) {
  return [`# ${slice}: Fixture slice`, '', '## Tasks', '', ...ids.map(id => `- [ ] **${id}**: ${id} fixture task`), '', 'Slice prose.', ''].join('\n');
}
const VALID = () => ({ T01: taskPlan('T01'), T02: taskPlan('T02', { depends: 'depends: [T01]' }) });

// ── Owner fixtures ────────────────────────────────────────────────────────────

let sequence = 0;
function owner(label) {
  const dir = path.join(TMP, `${label}-${++sequence}`);
  fs.mkdirSync(path.join(dir, '.gsd', 'milestones', M), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gsd', 'milestones', M, `${M}-ROADMAP.md`), `# Roadmap\n\n- [ ] **${S}: Work** \`depends:[]\`\n`);
  state.write(dir, { milestone: M, kind: 'milestone', phase: 'idle', active_slice: '—', active_task: '—', next_action: 'plan', auto_mode: 'on' });
  return dir;
}
function sliceDir(dir, slice = S) { return path.join(dir, '.gsd', 'milestones', M, 'slices', slice); }
function sliceFile(dir, slice = S) { return path.join(sliceDir(dir, slice), `${slice}-PLAN.md`); }
function taskFile(dir, id, slice = S) { return path.join(sliceDir(dir, slice), 'tasks', id, `${id}-PLAN.md`); }
function writeSlice(dir, content, slice = S) {
  fs.mkdirSync(sliceDir(dir, slice), { recursive: true });
  fs.writeFileSync(sliceFile(dir, slice), content);
}
function writeTask(dir, id, content, slice = S) {
  fs.mkdirSync(path.dirname(taskFile(dir, id, slice)), { recursive: true });
  fs.writeFileSync(taskFile(dir, id, slice), content);
}
function writePlan(dir, tasks, slice = S) {
  writeSlice(dir, slicePlan(Object.keys(tasks), slice), slice);
  for (const [id, content] of Object.entries(tasks)) writeTask(dir, id, content, slice);
}
// An enrolled slice planned and completed by the real controller (the U0d evidence).
function planned(label, tasks) {
  const dir = owner(label), unit = `plan-slice/${S}`;
  const begun = controller.begin(dir, { milestone: M, unit, slice: S, state_patch: { active_slice: S }, host_runtime: HOST,
    owner_token: `owner-${label}`, session: 'session-neutral', idempotency_key: `plan-begin-${label}` }, { prefsReader });
  assert.strictEqual(begun.ok, true, JSON.stringify(begun));
  writePlan(dir, tasks);
  const completed = controller.transition(dir, { action: 'complete', milestone: M, unit, host_runtime: HOST, owner_token: begun.owner_token,
    generation: begun.generation, idempotency_key: `plan-complete-${label}`, result: { status: 'succeeded', summary: 'planned' } }, { prefsReader });
  assert.strictEqual(completed.transaction.phase, 'committed');
  return { dir, validationKey: `plan-complete-${label}` };
}
function beginExecute(dir, task, key) {
  return controller.begin(dir, { milestone: M, unit: `execute-task/${task}`, slice: S, state_patch: { active_slice: S }, host_runtime: HOST,
    owner_token: `owner-${key}`, session: 'session-neutral', idempotency_key: key }, { prefsReader });
}
// Synthetic ready receipt and joined local process, as in the original R9 fixture.
// The real pause API still validates request/plan, owner, workflow and root bindings.
function genuineDecompositionPause(dir, task, key, status = 'done', options = {}) {
  const begun = beginExecute(dir, task, key);
  assert.strictEqual(begun.ok, true, JSON.stringify(begun));
  const record = controller.lookupRecord(dir, 'transaction', key), planFile = taskFile(dir, task);
  const request = { cwd: dir, contextRoot: dir, milestoneId: M, sliceId: S, taskId: task, phase: 'execute', scope: 'milestone',
    unitType: 'execute-task', workflowId: key, dispatchId: key, planFile, route: { host_runtime: HOST, resolved_worker_engine: 'claude' } };
  const roots = require('./forge-code-roots');
  if (options.seal) {
    const init = spawnSync('git', ['init', '-q', dir], { encoding: 'utf8', windowsHide: true });
    assert.strictEqual(init.status, 0, init.stderr);
    request.route.worker_mode = 'sidecar';
    request.execution_contract = roots.singleContract(dir, dir);
  }
  const identity = { dispatch_id: request.dispatchId, fingerprint: require('./forge-unit-sidecar').artifactFingerprint(request),
    recovery_identity_sha256: roots.digest(require('./forge-attempt-recovery').requestIdentity(request)) };
  const originalPlan = fs.readFileSync(planFile, 'utf8');
  let planBinding = { execution: { inputs: { [planFile]: sha(originalPlan) } } };
  if (options.seal) {
    const original = options.seal === 'foreign-plan' ? originalPlan + '\nForeign plan.\n' : originalPlan;
    const sealedIdentity = options.seal === 'foreign-dispatch' ? { ...identity, dispatch_id: 'foreign-dispatch' } : identity;
    const seal = require('./forge-verify').normalizeExecutionVerification(request.execution_contract, original,
      { preferenceCommands: ['node --version'] }, {}, sealedIdentity);
    planBinding = { verification_seal: options.seal === 'digest-only' ? { plan_sha256: sha(originalPlan) } : seal };
  }
  const receipt = path.join(dir, '.gsd', key + '.receipt.json');
  fs.writeFileSync(receipt, JSON.stringify({ phase: 'ready', ...identity, ...planBinding, route: request.route,
    input_pending_questions: options.inputPendingQuestions || [], result: { status, questions: [] } }));
  if (options.repairCounter) repair.incrementRepairCount(planFile);
  const stopped = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });assert.strictEqual(stopped.status, 0);
  const context = { request, receipt_path: receipt, begin_key: key, begin_checksum: controller.recordChecksum(record),
    roots: [{ root_id: 'primary', path: dir }], pending_questions: [] };
  const paused = controller.pauseDecomposition(dir, { milestone: M, unit: `execute-task/${task}`, host_runtime: HOST,
    owner_token: begun.owner_token, generation: begun.generation, begin_key: key, begin_checksum: controller.recordChecksum(record), idempotency_key: `${key}-pause` }, {
    prefsReader, workflow: { mode: 'auto', workflow_id: key, step_count: 1, max_steps: 5 }, inspectAttempt: () => context,
    processProbe: () => stopped.status === 0 ? 'stopped' : 'unknown',
    reconcileRoots: ({ root }) => ({ root_id: root.root_id, process_stopped: root.path === fs.realpathSync.native(dir), reconciled: root.path === fs.realpathSync.native(dir) }),
  });
  assert.strictEqual(paused.transaction.phase, 'committed');
  return { begin: record, pause: controller.lookupRecord(dir, 'transaction', `${key}-pause`) };
}
// The real controller begin in a fresh process (a restart sees only durable records).
function freshExecute(dir, task, key) {
  const script = [
    'const controller = require(process.argv[1]);',
    'const prefsReader = () => ({ ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } });',
    'let out;',
    'try {',
    '  const begun = controller.begin(process.argv[2], { milestone: process.argv[3], unit: "execute-task/" + process.argv[4],',
    '    slice: process.argv[5], state_patch: { active_slice: process.argv[5] }, host_runtime: "claude", owner_token: "owner-" + process.argv[6],',
    '    session: "session-neutral", idempotency_key: process.argv[6] }, { prefsReader });',
    '  out = { ok: begun.ok === true, code: null, stage: null };',
    '} catch (error) {',
    '  const plan = error && error.details && error.details.plan_generation;',
    '  out = { ok: false, code: error && error.code, stage: plan ? plan.stage : null };',
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['-e', script, CONTROLLER, dir, M, task, S, key], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.strictEqual(child.status, 0, child.stderr || String(child.error));
  return JSON.parse(child.stdout);
}
function chainDir(dir, slice = S) { return path.join(dir, '.gsd', 'forge', 'plan-validations', M, slice); }
function chainNames(dir, slice = S) { return fs.existsSync(chainDir(dir, slice)) ? fs.readdirSync(chainDir(dir, slice)).sort() : []; }
function chainFile(dir, number, slice = S) { return path.join(chainDir(dir, slice), `${String(number).padStart(4, '0')}.json`); }
function find(root, predicate) {
  return Object.keys(tree(root)).filter(name => !name.endsWith('/') && predicate(name));
}
function transactionCount(dir) {
  const directory = controller.transactionDir(dir);
  return fs.existsSync(directory) ? fs.readdirSync(directory).length : 0;
}

// ── The real CLI ──────────────────────────────────────────────────────────────

function cli(args) {
  const child = spawnSync(process.execPath, [MODULE, ...args], { encoding: 'utf8', cwd: TMP, timeout: 60000, windowsHide: true });
  let out = null;
  try { out = JSON.parse(child.stdout); } catch (_) { out = null; }
  return { status: child.status, out, stdout: child.stdout, stderr: child.stderr };
}
function begin(dir, operation, tasks, options = {}) {
  return cli(['begin-mutation', '--cwd', dir, '--operation', operation, '--milestone', M, '--slice', options.slice || S,
    ...tasks.flatMap(id => ['--task', id]), ...(options.parent ? ['--parent', options.parent] : []), '--owner', options.owner || dir]);
}
function finish(dir, ref) { return cli(['finish-mutation', '--cwd', dir, '--ref', ref]); }
function check(dir, slice = S) { return cli(['check', '--cwd', dir, '--milestone', M, '--slice', slice]); }
function ok(result, label) {
  assert.strictEqual(result.status, 0, `${label}: ${result.stdout || result.stderr}`);
  assert.strictEqual(result.out && result.out.ok, true, `${label}: ${result.stdout}`);
  return result.out;
}
function refused(result, code, label) {
  assert.strictEqual(result.status, 1, `${label}: expected ${code}, got ${result.stdout || result.stderr}`);
  assert.deepStrictEqual([result.out && result.out.ok, result.out && result.out.code], [false, code], `${label}: ${result.stdout}`);
  assert(pv.CODES.includes(code) || code.startsWith('plan-declaration-'), `${label}: ${code} is a named refusal`);
  return result.out;
}

console.log('\n=== forge-plan-creators.test.js ===\n');

// ── U0e-1 ─────────────────────────────────────────────────────────────────────

test('issue343 U0e-1 add-task begin/write/finish admits a valid decimal addition without a new run', () => {
  const f = planned('u0e1', VALID());
  const dir = f.dir, scope = { milestone: M, slice: S, validation_key: f.validationKey };
  const first = pv.assertCurrentGeneration(dir, scope);
  const before = tree(dir), events = bytesOf(controller.eventsFile(dir, M)), transactions = transactionCount(dir);
  // Begin: the owner intent exists before any plan byte is written.
  const begun = ok(begin(dir, 'add-task', ['T01.1']), 'begin').mutation;
  assert.deepStrictEqual([begun.status, begun.operation, begun.changed_task_ids, begun.parent_task_id, begun.sequence],
    ['begun', 'add-task', ['T01.1'], null, 1]);
  assert.deepStrictEqual([begun.base.kind, begun.base.validation_key, begun.base.semantic_sha256], ['completed', f.validationKey, first.semantic_sha256]);
  assert.deepStrictEqual(begun.targets, { slice_plan: `.gsd/milestones/${M}/slices/${S}/${S}-PLAN.md`,
    task_plans: [{ id: 'T01.1', path: `.gsd/milestones/${M}/slices/${S}/tasks/T01.1/T01.1-PLAN.md` }] });
  assert.match(begun.mutation_ref, new RegExp(`^${M}:${S}:0001:[a-f0-9]{64}$`));
  assert.deepStrictEqual(chainNames(dir), ['0001.json']);
  // While it is open nothing of the milestone is ready, in another process or in this one.
  const pending = refused(check(dir), 'plan-mutation-pending', 'check while open');
  assert.strictEqual(pending.mutation_ref, begun.mutation_ref);
  const blocked = refuses(() => beginExecute(dir, 'T01', 'u0e1-execute-open'), 'plan-mutation-pending', 'execute while open');
  assert.strictEqual(blocked.details.plan_generation.stage, 'execute-begin');
  assert.strictEqual(held(dir, 'execute-task/T01'), null, 'no executor lease');
  assert(!fs.existsSync(controller.transactionFile(dir, 'u0e1-execute-open')), 'no execute record');
  refuses(() => pv.assertCurrentGeneration(dir, scope), 'plan-mutation-pending', 'the generation is in flux');
  // The creator's direct writes: the decimal task between T01 and T02.
  writeTask(dir, 'T01.1', taskPlan('T01.1', { depends: 'depends: [T01]' }));
  writeSlice(dir, slicePlan(['T01', 'T01.1', 'T02']));
  const admission = ok(finish(dir, begun.mutation_ref), 'finish').admission;
  assert.deepStrictEqual([admission.status, admission.operation, admission.sequence, admission.graph_status, admission.task_ids,
    admission.added_task_ids, admission.legacy_task_ids], ['admitted', 'add-task', 2, 'valid', ['T01', 'T01.1', 'T02'], ['T01.1'], []]);
  assert.strictEqual(admission.mutation_ref, begun.mutation_ref, 'the admission names its intent');
  // A repeated finish replays the admission; nothing is appended twice.
  const replayed = ok(finish(dir, begun.mutation_ref), 'replay').admission;
  assert.deepStrictEqual([replayed.status, replayed.admission_sha256], ['replayed', admission.admission_sha256]);
  assert.deepStrictEqual(chainNames(dir), ['0001.json', '0002.json']);
  refused(begin(dir, 'add-task', ['T01.1']), 'plan-mutation-task-exists', 'the admitted task is no longer new');
  // assertCurrentGeneration now considers the last admitted amendment.
  const current = pv.assertCurrentGeneration(dir, scope);
  assert.deepStrictEqual([current.status, current.semantic_sha256, current.task_ids, current.amendment],
    ['current', admission.semantic_sha256, ['T01', 'T01.1', 'T02'], { sequence: 2, admission_sha256: admission.admission_sha256, operation: 'add-task' }]);
  assert.notStrictEqual(current.semantic_sha256, first.semantic_sha256, 'the membership changed by admission');
  const ready = ok(check(dir), 'check after admission');
  assert.deepStrictEqual([ready.readiness.status, ready.mutations.records, ready.mutations.open, ready.mutations.last_admission.sequence],
    ['current', 2, null, 2]);
  // Without a new run: exactly the creator's writes and the two chain records changed.
  const chain = `.gsd/forge/plan-validations`;
  assert.deepStrictEqual(changes(before, tree(dir)), [
    `${chain}/`, `${chain}/.staging/`, `${chain}/${M}/`, `${chain}/${M}/${S}/`, `${chain}/${M}/${S}/0001.json`, `${chain}/${M}/${S}/0002.json`,
    `.gsd/milestones/${M}/slices/${S}/${S}-PLAN.md`, `.gsd/milestones/${M}/slices/${S}/tasks/T01.1/`,
    `.gsd/milestones/${M}/slices/${S}/tasks/T01.1/T01.1-PLAN.md`].sort());
  assert.deepStrictEqual([bytesOf(controller.eventsFile(dir, M)), transactionCount(dir)], [events, transactions], 'no event or controller record');
  assert.deepStrictEqual(find(dir, name => /receipt/i.test(name) || name.startsWith('.gsd/forge/runs/')), [], 'no receipt and no run');
  // An unadmitted semantic edit after the admission is drift.
  const t011 = fs.readFileSync(taskFile(dir, 'T01.1'));
  fs.writeFileSync(taskFile(dir, 'T01.1'), t011.toString('utf8').replace('depends: [T01]', 'depends: []'));
  try { refuses(() => pv.assertCurrentGeneration(dir, scope), 'plan-generation-drift', 'an unadmitted edit'); }
  finally { fs.writeFileSync(taskFile(dir, 'T01.1'), t011); }
  // The admitted decimal task is ready: the real controller begins it.
  const executed = beginExecute(dir, 'T01.1', 'u0e1-execute-decimal');
  assert.strictEqual(executed.ok, true, JSON.stringify(executed));
  assert(held(dir, 'execute-task/T01.1'), 'the decimal task holds its executor lease');
});

// ── U0e-2 ─────────────────────────────────────────────────────────────────────

test('issue343 U0e-2 a missing-field addition stays unready after restart and creates no receipt', () => {
  const f = planned('u0e2', VALID());
  const dir = f.dir;
  const transactions = transactionCount(dir), events = bytesOf(controller.eventsFile(dir, M));
  const begun = ok(begin(dir, 'add-task', ['T03']), 'begin').mutation;
  const intentBytes = fs.readFileSync(chainFile(dir, 1));
  writeSlice(dir, slicePlan(['T01', 'T02', 'T03']));
  // Every missing or invalid declaration refuses by name; nothing is appended, and the intent
  // and the candidate stay for correction. Imported flags waive nothing.
  const cases = [
    ['writes missing', taskPlan('T03', { depends: 'depends: [T02]', writes: null }), 'plan-declaration-writes-missing'],
    ['depends missing', taskPlan('T03', { depends: null }), 'plan-declaration-depends-missing'],
    ['legacy prose without must_haves', '# T03: legacy prose\n\nNo declarations.\n', 'plan-must-haves-legacy'],
    ['imported approved and legacy flags', taskPlan('T03', { depends: 'depends: [T02]', writes: null, head: ['approved: true', 'legacy: true'] }),
      'plan-declaration-writes-missing'],
    ['an unknown reference', taskPlan('T03', { depends: 'depends: [T09]' }), 'plan-dag-invalid'],
    ['a protected product path', taskPlan('T03', { depends: 'depends: [T02]', file: '.gsd/STATE.md' }), 'plan-must-haves-invalid', 'root-path-protected'],
  ];
  for (const [label, content, code, cause] of cases) {
    writeTask(dir, 'T03', content);
    const out = refused(finish(dir, begun.mutation_ref), code, label);
    if (cause) assert.strictEqual(out.cause_code, cause, `${label}: cause`);
    assert.deepStrictEqual(chainNames(dir), ['0001.json'], `${label}: no admission is appended`);
    assert(fs.readFileSync(chainFile(dir, 1)).equals(intentBytes), `${label}: the intent is preserved`);
    assert.strictEqual(fs.readFileSync(taskFile(dir, 'T03'), 'utf8'), content, `${label}: the candidate stays for correction`);
  }
  assert.strictEqual(cli(['finish-mutation', '--cwd', dir, '--ref', begun.mutation_ref, '--approved', 'true']).status, 2, 'no approval flag exists');
  // Restart: fresh processes still see the milestone unready, with no executor lease.
  const pending = refused(check(dir), 'plan-mutation-pending', 'check after restart');
  assert.strictEqual(pending.mutation_ref, begun.mutation_ref, 'the open intent is recoverable by its reference');
  assert.deepStrictEqual(freshExecute(dir, 'T01', 'u0e2-execute-restart'), { ok: false, code: 'plan-mutation-pending', stage: 'execute-begin' });
  assert.strictEqual(held(dir, 'execute-task/T01'), null);
  // The same begin replays the open intent; another mutation of the milestone waits for it.
  const again = ok(begin(dir, 'add-task', ['T03']), 'replayed begin').mutation;
  assert.deepStrictEqual([again.status, again.mutation_ref], ['replayed', begun.mutation_ref]);
  refused(begin(dir, 'add-task', ['T04']), 'plan-mutation-pending', 'another addition while open');
  refused(begin(dir, 'decompose', ['T02.1'], { parent: 'T02' }), 'plan-mutation-pending', 'a decompose while open');
  // No receipt, run, controller record or event was created by the mutation.
  assert.deepStrictEqual(find(dir, name => /receipt/i.test(name) || name.startsWith('.gsd/forge/runs/')), [], 'no receipt and no run');
  assert.deepStrictEqual([transactionCount(dir), bytesOf(controller.eventsFile(dir, M))], [transactions, events]);
  // Correction: a known task's repair_count (bytes, not declarations) may change meanwhile;
  // the corrected candidate is admitted by the same intent, in a fresh process.
  assert.strictEqual(repair.incrementRepairCount(taskFile(dir, 'T01')), 1);
  writeTask(dir, 'T03', taskPlan('T03', { depends: 'depends: [T02]' }));
  const admission = ok(finish(dir, begun.mutation_ref), 'corrected finish').admission;
  assert.deepStrictEqual([admission.status, admission.added_task_ids, admission.graph_status], ['admitted', ['T03'], 'valid']);
  assert.strictEqual(ok(check(dir), 'ready').readiness.status, 'current');
  const executed = freshExecute(dir, 'T01', 'u0e2-execute-ready');
  assert.strictEqual(executed.ok, true, JSON.stringify(executed));
});

// ── U0e-3 ─────────────────────────────────────────────────────────────────────

test('issue343 U0e-3 add-slice needs a fully valid graph and decompose keeps the original plan except DECOMPOSED', () => {
  const f = planned('u0e3', { T01: taskPlan('T01'), T02: taskPlan('T02', { depends: 'depends: [T01]' }),
    T03: taskPlan('T03', { depends: 'depends: [T02]' }) });
  const dir = f.dir, S2 = 'S02';
  // add-slice: only a new slice, admitted only as a complete and fully valid graph.
  refused(begin(dir, 'add-slice', ['T01']), 'plan-mutation-slice-exists', 'an existing slice');
  const created = ok(begin(dir, 'add-slice', ['T01', 'T02'], { slice: S2 }), 'add-slice begin').mutation;
  assert.deepStrictEqual([created.base.kind, created.base.semantic_sha256], ['unenrolled', null]);
  refused(check(dir, S), 'plan-mutation-pending', 'S01 waits for the open S02 creation');
  writeSlice(dir, slicePlan(['T01', 'T02'], S2), S2);
  const invalidSlices = [
    ['an unknown reference', { T01: taskPlan('T01'), T02: taskPlan('T02', { depends: 'depends: [T05]' }) }, 'plan-dag-invalid'],
    ['a cycle', { T01: taskPlan('T01', { depends: 'depends: [T02]' }), T02: taskPlan('T02', { depends: 'depends: [T01]' }) }, 'plan-dag-invalid'],
    ['a task without depends', { T01: taskPlan('T01'), T02: taskPlan('T02', { depends: null }) }, 'plan-declaration-depends-missing'],
    ['a legacy task', { T01: taskPlan('T01'), T02: '# T02: legacy prose\n' }, 'plan-must-haves-legacy'],
  ];
  for (const [label, plans, code] of invalidSlices) {
    for (const [id, content] of Object.entries(plans)) writeTask(dir, id, content, S2);
    refused(finish(dir, created.mutation_ref), code, `add-slice: ${label}`);
    assert.deepStrictEqual(chainNames(dir, S2), ['0001.json'], `add-slice ${label}: nothing is appended`);
  }
  writeSlice(dir, slicePlan(['T01', 'T02', 'T03'], S2), S2);
  writeTask(dir, 'T03', taskPlan('T03'), S2);
  writeTask(dir, 'T01', taskPlan('T01'), S2);
  writeTask(dir, 'T02', taskPlan('T02', { depends: 'depends: [T01]' }), S2);
  refused(finish(dir, created.mutation_ref), 'plan-mutation-delta-mismatch', 'add-slice: an undeclared listed task');
  fs.rmSync(path.dirname(taskFile(dir, 'T03', S2)), { recursive: true, force: true });
  writeSlice(dir, slicePlan(['T01', 'T02'], S2), S2);
  const slice = ok(finish(dir, created.mutation_ref), 'add-slice finish').admission;
  assert.deepStrictEqual([slice.graph_status, slice.task_ids, slice.added_task_ids, slice.legacy_task_ids], ['valid', ['T01', 'T02'], ['T01', 'T02'], []]);
  assert.strictEqual(ok(check(dir, S2), 'the new slice').readiness.status, 'unenrolled');

  // decompose: only at a safe owner boundary. A running execute-task of the milestone defers it.
  const running = beginExecute(dir, 'T02', 'u0e3-execute-running');
  assert.strictEqual(running.ok, true, JSON.stringify(running));
  const deferred = refused(begin(dir, 'decompose', ['T02.1', 'T02.2'], { parent: 'T02' }), 'plan-mutation-boundary-deferred', 'a running executor');
  assert.match(String(deferred.cause_code), /^(begin-open|lease-active|transaction-pending)$/);
  assert.deepStrictEqual(chainNames(dir), [], 'no intent outside a safe boundary');
  const paused = controller.transition(dir, { action: 'pause', milestone: M, unit: 'execute-task/T02', host_runtime: HOST, owner_token: running.owner_token,
    generation: running.generation, idempotency_key: 'u0e3-execute-paused', result: { status: 'cancelled' } }, { prefsReader });
  assert.strictEqual(paused.transaction.phase, 'committed');
  // Malformed requests refuse by name before any intent.
  refused(begin(dir, 'decompose', ['T09.1'], { parent: 'T09' }), 'plan-mutation-parent-invalid', 'an unknown parent');
  refused(begin(dir, 'decompose', ['T03.1'], { parent: 'T02' }), 'plan-mutation-invalid', 'a sub-task of another parent');
  refused(begin(dir, 'decompose', ['T02.1'], { parent: 'T02.1' }), 'plan-mutation-parent-invalid', 'a decimal parent');
  refused(begin(dir, 'decompose', ['T02.1.1'], { parent: 'T02' }), 'plan-task-id-invalid', 'a sub-task id outside the local grammar');
  refused(begin(dir, 'decompose', ['T02.1']), 'plan-mutation-parent-invalid', 'no parent');
  refused(begin(dir, 'add-task', ['T04'], { parent: 'T02' }), 'plan-mutation-invalid', 'a parent outside decompose');
  assert.deepStrictEqual(chainNames(dir), []);
  refused(begin(dir, 'decompose', ['T02.1', 'T02.2'], { parent: 'T02' }), 'plan-mutation-decomposition-pause-required', 'a generic pause is not a decomposition pause');
  genuineDecompositionPause(dir, 'T02', 'u0e3-genuine-decomposition');
  const original = fs.readFileSync(taskFile(dir, 'T02'));
  const siblings = { T01: fs.readFileSync(taskFile(dir, 'T01')), T03: fs.readFileSync(taskFile(dir, 'T03')) };
  const split = ok(begin(dir, 'decompose', ['T02.1', 'T02.2'], { parent: 'T02' }), 'decompose begin').mutation;
  assert.deepStrictEqual(split.targets.task_plans.map(row => row.id), ['T02', 'T02.1', 'T02.2']);
  writeTask(dir, 'T02.1', taskPlan('T02.1', { depends: 'depends: [T01]' }));
  writeTask(dir, 'T02.2', taskPlan('T02.2', { depends: 'depends: [T02.1]' }));
  const container = [`# ${S}: Fixture slice`, '', '## Tasks', '', '- [ ] **T01**: T01 fixture task',
    '- [ ] **T02** *(DECOMPOSED — see sub-tasks below)*', '  - [ ] T02.1: first half', '  - [ ] T02.2: second half',
    '- [ ] **T03**: T03 fixture task', '', 'Slice prose.', ''].join('\n');
  const text = original.toString('utf8');
  const marked = text.replace(/^---\n/, '---\nstatus: DECOMPOSED\n');
  assert.notStrictEqual(marked, text, 'the fixture parent opens with a frontmatter fence');
  const t03 = siblings.T03.toString('utf8');
  const invalidSplits = [
    ['the parent not marked', text, container, t03, 'plan-mutation-parent-altered'],
    ['the parent marked and edited', marked.replace('Prose never counts', 'Edited prose never counts'), container, t03, 'plan-mutation-parent-altered'],
    ['the status below the first line', text.replace('tier: standard\n', 'tier: standard\nstatus: DECOMPOSED\n'), container, t03, 'plan-mutation-parent-altered'],
    ['a sibling changing its declarations', marked, container, t03.replace('depends: [T02]', 'depends: [T01]'), 'plan-mutation-known-changed'],
    ['a container line without DECOMPOSED', marked, container.replace(' *(DECOMPOSED — see sub-tasks below)*', ': split in two'), t03,
      'plan-mutation-substitution-invalid'],
    ['sub-tasks away from their container', marked, [`# ${S}: Fixture slice`, '', '## Tasks', '', '- [ ] **T01**: T01 fixture task',
      '- [ ] **T02** *(DECOMPOSED — see sub-tasks below)*', '- [ ] **T03**: T03 fixture task', '  - [ ] T02.1: first half',
      '  - [ ] T02.2: second half', ''].join('\n'), t03, 'plan-mutation-substitution-invalid'],
    ['an invalid sub-task', marked, container, t03, 'plan-declaration-writes-missing', taskPlan('T02.2', { depends: 'depends: [T02.1]', writes: null })],
  ];
  for (const [label, parent, plan, sibling, code, subtask] of invalidSplits) {
    writeTask(dir, 'T02', parent);
    writeSlice(dir, plan);
    writeTask(dir, 'T03', sibling);
    writeTask(dir, 'T02.2', subtask || taskPlan('T02.2', { depends: 'depends: [T02.1]' }));
    refused(finish(dir, split.mutation_ref), code, `decompose: ${label}`);
    assert.deepStrictEqual(chainNames(dir), ['0001.json'], `decompose ${label}: nothing is appended`);
  }
  writeTask(dir, 'T02', marked);
  writeSlice(dir, container);
  writeTask(dir, 'T03', t03);
  writeTask(dir, 'T02.2', taskPlan('T02.2', { depends: 'depends: [T02.1]' }));
  const admission = ok(finish(dir, split.mutation_ref), 'decompose finish').admission;
  assert.deepStrictEqual([admission.operation, admission.graph_status, admission.task_ids, admission.added_task_ids],
    ['decompose', 'valid', ['T01', 'T02', 'T02.1', 'T02.2', 'T03'], ['T02.1', 'T02.2']]);
  // The original plan is kept except DECOMPOSED: one inserted first line, every other byte identical.
  const after = fs.readFileSync(taskFile(dir, 'T02'));
  const line = Buffer.from('status: DECOMPOSED\n');
  assert(after.subarray(4, 4 + line.length).equals(line), 'the DECOMPOSED status is the first line of the YAML block');
  assert(Buffer.concat([after.subarray(0, 4), after.subarray(4 + line.length)]).equals(original), 'removing it restores the original bytes');
  assert(fs.readFileSync(taskFile(dir, 'T01')).equals(siblings.T01) && fs.readFileSync(taskFile(dir, 'T03')).equals(siblings.T03), 'siblings untouched');
  const current = pv.assertCurrentGeneration(dir, { milestone: M, slice: S, validation_key: f.validationKey });
  assert.deepStrictEqual([current.status, current.semantic_sha256, current.amendment.operation], ['current', admission.semantic_sha256, 'decompose']);
  assert.strictEqual(ok(check(dir, S), 'decomposed slice').readiness.status, 'current');
});

// ── U0e-4 ─────────────────────────────────────────────────────────────────────

test('issue343 historical dependencies survive owner add-task intent, admission and fresh-process replay', () => {
  const dir = owner('historical-depends');
  const original = { T01: taskPlan('T01', { writes: null }),
    T02: taskPlan('T02', { depends: 'depends: [T01]', writes: null }) };
  writePlan(dir, original);
  const intent = ok(begin(dir, 'add-task', ['T03']), 'partial known begin').mutation;
  writeSlice(dir, slicePlan(['T01', 'T02', 'T03']));
  writeTask(dir, 'T03', taskPlan('T03', { depends: 'depends: [T02]' }));
  const first = ok(finish(dir, intent.mutation_ref), 'partial known finish').admission;
  assert.strictEqual(first.graph_status, 'legacy');
  const replay = ok(finish(dir, intent.mutation_ref), 'partial known replay').admission;
  assert.strictEqual(replay.semantic_sha256, first.semantic_sha256);
  assert.strictEqual(ok(check(dir), 'partial known readmission').readiness.status, 'unenrolled');
  for (const [id, bytes] of Object.entries(original)) assert.strictEqual(fs.readFileSync(taskFile(dir, id), 'utf8'), bytes);
});

test('issue343 U0e-4 legacy mixed slice: strict new subset, sequential slice, no backfill', () => {
  // A genuine historical slice: no controller generation, two tasks without declarations
  // (one without any frontmatter) and one explicit task.
  const dir = owner('u0e4');
  const historical = {
    T01: ['---', 'tier: standard', '---', '', '# T01: historical task without declarations', ''].join('\n'),
    T02: '# T02: historical prose plan\n\nNo frontmatter at all.\n',
    T03: taskPlan('T03', { depends: 'depends: [T01]' }),
  };
  writePlan(dir, historical);
  const bytes = Object.fromEntries(Object.keys(historical).map(id => [id, fs.readFileSync(taskFile(dir, id))]));
  assert.strictEqual(pv.classifySliceGeneration(dir, { milestone: M, slice: S }).status, 'unenrolled');
  assert.strictEqual(ok(check(dir), 'historical slice').readiness.status, 'unenrolled');
  const begun = ok(begin(dir, 'add-task', ['T04', 'T05']), 'begin').mutation;
  assert.deepStrictEqual([begun.base.kind, begun.base.generation_key], ['unenrolled', null]);
  writeSlice(dir, slicePlan(['T01', 'T02', 'T03', 'T04', 'T05']));
  // The new subset is strict: each malformed addition refuses by name.
  const invalid = [
    ['a new task without writes', { T04: taskPlan('T04', { depends: 'depends: [T03]', writes: null }), T05: taskPlan('T05') }, 'plan-declaration-writes-missing'],
    ['a new task without depends', { T04: taskPlan('T04'), T05: taskPlan('T05', { depends: null }) }, 'plan-declaration-depends-missing'],
    ['legacy new output', { T04: '# T04: prose only\n', T05: taskPlan('T05') }, 'plan-must-haves-legacy'],
    ['an unknown reference', { T04: taskPlan('T04', { depends: 'depends: [T09]' }), T05: taskPlan('T05') }, 'plan-dag-invalid'],
    ['a cycle in the new subset', { T04: taskPlan('T04', { depends: 'depends: [T05]' }), T05: taskPlan('T05', { depends: 'depends: [T04]' }) }, 'plan-dag-invalid'],
  ];
  for (const [label, plans, code] of invalid) {
    for (const [id, content] of Object.entries(plans)) writeTask(dir, id, content);
    refused(finish(dir, begun.mutation_ref), code, label);
    assert.deepStrictEqual(chainNames(dir), ['0001.json'], `${label}: nothing is appended`);
  }
  // A strict subset referencing legacy and explicit known tasks is admitted; the slice stays legacy.
  writeTask(dir, 'T04', taskPlan('T04', { depends: 'depends: [T02, T03]' }));
  writeTask(dir, 'T05', taskPlan('T05', { depends: 'depends: [T04]' }));
  const admission = ok(finish(dir, begun.mutation_ref), 'finish').admission;
  assert.deepStrictEqual([admission.graph_status, admission.task_ids, admission.legacy_task_ids, admission.added_task_ids],
    ['legacy', ['T01', 'T02', 'T03', 'T04', 'T05'], ['T01', 'T02'], ['T04', 'T05']]);
  const record = JSON.parse(fs.readFileSync(chainFile(dir, 2), 'utf8'));
  assert.deepStrictEqual(record.evidence.declarations.map(entry => (entry ? entry.depends : null)), [null, null, ['T01'], ['T02', 'T03'], ['T04']]);
  // No backfill: the historical bytes stay exactly as they were.
  for (const id of Object.keys(historical)) assert(fs.readFileSync(taskFile(dir, id)).equals(bytes[id]), `${id} is not backfilled`);
  // Sequential: the batch selector keeps one legacy task at a time.
  const selector = spawnSync(process.execPath, [PARALLELISM, '--slice-plan', sliceFile(dir)], { encoding: 'utf8', cwd: TMP, timeout: 60000, windowsHide: true });
  assert.strictEqual(selector.status, 0, selector.stderr);
  const batch = JSON.parse(selector.stdout);
  assert.deepStrictEqual([batch.mode, batch.batch.map(item => item.id)], ['legacy', ['T01']], selector.stdout);
  // The historical slice keeps its execute behavior once the mutation is admitted.
  const ready = ok(check(dir), 'admitted legacy slice');
  assert.deepStrictEqual([ready.readiness.status, ready.mutations.last_admission.graph_status], ['unenrolled', 'legacy']);
  // A malformed known declaration refuses the next mutation before any intent exists.
  fs.writeFileSync(taskFile(dir, 'T01'), historical.T01.replace('tier: standard', 'tier: standard\ndepends: T00'));
  try {
    refused(begin(dir, 'add-task', ['T06']), 'plan-known-invalid', 'a malformed known declaration');
    assert.deepStrictEqual(chainNames(dir), ['0001.json', '0002.json'], 'no intent is published');
  } finally { fs.writeFileSync(taskFile(dir, 'T01'), bytes.T01); }
});

// ── The mutation chain ────────────────────────────────────────────────────────

test('issue343 U0e the mutation chain is exact, bound to its owner and fails closed', () => {
  const f = planned('chain', VALID());
  const dir = f.dir;
  // Requests are closed: no imported field, operation or foreign owner binding is accepted.
  const request = { operation: 'add-task', milestone: M, slice: S, changedTaskIds: ['T03'], ownerBinding: { owner: dir } };
  refuses(() => pv.beginOwnerPlanMutation(dir, { ...request, approved: true }), 'plan-mutation-invalid', 'an imported approved flag');
  refuses(() => pv.beginOwnerPlanMutation(dir, { ...request, operation: 'replace-plan' }), 'plan-mutation-invalid', 'an unknown operation');
  refuses(() => pv.beginOwnerPlanMutation(dir, { ...request, ownerBinding: { owner: TMP } }), 'plan-mutation-owner-mismatch', 'another owner');
  refuses(() => pv.beginOwnerPlanMutation(dir, { ...request, ownerBinding: { owner: dir, legacy: true } }), 'plan-mutation-invalid', 'a binding flag');
  refuses(() => pv.beginOwnerPlanMutation(dir, { ...request, changedTaskIds: ['T01'] }), 'plan-mutation-task-exists', 'a known task as new');
  refuses(() => pv.beginOwnerPlanMutation(dir, { ...request, changedTaskIds: ['../T03'] }), 'plan-task-id-invalid', 'an unsafe task id');
  refuses(() => pv.finishOwnerPlanMutation(dir, 'not-a-reference'), 'plan-mutation-ref-invalid', 'a malformed reference');
  assert.strictEqual(cli(['begin-mutation', '--cwd', dir, '--operation', 'add-task', '--milestone', M, '--slice', S, '--task', 'T03']).status, 2,
    'the owner binding is a required argument');
  assert.strictEqual(cli(['check', '--cwd', dir]).status, 2, 'check requires its slice');
  assert.deepStrictEqual(chainNames(dir), [], 'no refused request wrote a record');
  // One admitted mutation, then named forgeries of its records.
  const begun = ok(begin(dir, 'add-task', ['T03']), 'begin').mutation;
  writeTask(dir, 'T03', taskPlan('T03', { depends: 'depends: [T02]' }));
  writeSlice(dir, slicePlan(['T01', 'T02', 'T03']));
  ok(finish(dir, begun.mutation_ref), 'finish');
  refused(finish(dir, begun.mutation_ref.replace(/[a-f0-9]{64}$/, 'b'.repeat(64))), 'plan-mutation-ref-invalid', 'a reference to another intent');
  const files = [chainFile(dir, 1), chainFile(dir, 2)], original = files.map(file => fs.readFileSync(file));
  const restore = () => files.forEach((file, index) => fs.writeFileSync(file, original[index]));
  const gate = () => pv.assertSliceGeneration(dir, { milestone: M, slice: S });
  assert.strictEqual(gate().status, 'current');
  const forgeries = [
    ['an admission edited under its checksum', 1, record => { record.evidence.graph_status = 'legacy'; }, false, 'plan-mutation-evidence-invalid', 'record-conflict'],
    ['an approved flag on the intent', 0, record => { record.approved = true; }, true, 'plan-mutation-evidence-invalid'],
    ['a forged semantic digest', 1, record => { record.evidence.semantic_sha256 = 'a'.repeat(64); }, true, 'plan-mutation-evidence-invalid'],
    ['a forged declaration', 1, record => { record.evidence.declarations[2].depends = []; }, true, 'plan-mutation-evidence-invalid'],
    ['an imported legacy declaration', 1, record => { record.evidence.declarations[2] = null; }, true, 'plan-mutation-evidence-invalid'],
    ['another admitted task set', 1, record => { record.evidence.added_task_ids = ['T02']; }, true, 'plan-mutation-evidence-invalid'],
    ['another owner', 0, record => { record.owner = 'c:/elsewhere/owner'; }, true, 'plan-mutation-owner-mismatch'],
  ];
  for (const [label, index, mutate, recompose, code, cause] of forgeries) {
    const record = JSON.parse(original[index].toString('utf8'));
    mutate(record);
    if (recompose) record.record_sha256 = recordDigest(record);
    fs.writeFileSync(files[index], `${JSON.stringify(record)}\n`);
    try {
      const error = refuses(() => gate(), code, label);
      if (cause) assert.strictEqual(error.cause_code, cause, `${label}: cause`);
      refused(check(dir), code, `${label}: check`);
    } finally { restore(); }
  }
  assert.strictEqual(gate().status, 'current', 'the genuine chain still holds');
  // Unknown entries, a missing record and a link refuse; nothing is repaired.
  fs.writeFileSync(path.join(chainDir(dir), 'notes.txt'), 'not a record\n');
  try { refuses(() => gate(), 'plan-mutation-evidence-invalid', 'an unknown chain entry'); }
  finally { fs.rmSync(path.join(chainDir(dir), 'notes.txt')); }
  fs.renameSync(files[0], `${files[0]}.moved`);
  try { refuses(() => gate(), 'plan-mutation-evidence-invalid', 'a missing record'); }
  finally { fs.renameSync(`${files[0]}.moved`, files[0]); }
  const chains = path.join(dir, '.gsd', 'forge', 'plan-validations'), foreign = path.join(TMP, `foreign-chains-${++sequence}`);
  fs.renameSync(chains, foreign);
  fs.symlinkSync(foreign, chains, LINK);
  try { assert.strictEqual(refuses(() => gate(), 'plan-mutation-evidence-invalid', 'a linked chain root').cause_code, 'link'); }
  finally { fs.unlinkSync(chains); fs.renameSync(foreign, chains); }
  assert.strictEqual(gate().status, 'current');
  // A copied owner tree never continues or passes a mutation of the original.
  const next = ok(begin(dir, 'add-task', ['T04']), 'second begin').mutation;
  const copied = path.join(TMP, `chain-copy-${++sequence}`);
  fs.cpSync(dir, copied, { recursive: true });
  writeTask(copied, 'T04', taskPlan('T04', { depends: 'depends: [T03]' }));
  writeSlice(copied, slicePlan(['T01', 'T02', 'T03', 'T04']));
  refused(finish(copied, next.mutation_ref), 'plan-mutation-owner-mismatch', 'finish on a copied owner');
  refuses(() => pv.assertSliceGeneration(copied, { milestone: M, slice: S }), 'plan-mutation-owner-mismatch', 'the gate on a copied owner');
  // An interrupted publication (a leftover staging record) is reconciled by the next one.
  const staging = path.join(chains, '.staging'), leftover = path.join(staging, `0004.json.4242.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(leftover, 'interrupted publication\n');
  writeTask(dir, 'T04', taskPlan('T04', { depends: 'depends: [T03]' }));
  writeSlice(dir, slicePlan(['T01', 'T02', 'T03', 'T04']));
  ok(finish(dir, next.mutation_ref), 'finish after an interrupted publication');
  assert(!fs.existsSync(leftover), 'the leftover staging record was reconciled');
  assert.deepStrictEqual([chainNames(dir), fs.readdirSync(staging)], [['0001.json', '0002.json', '0003.json', '0004.json'], []]);
  const current = pv.assertCurrentGeneration(dir, { milestone: M, slice: S, validation_key: f.validationKey });
  assert.deepStrictEqual([current.task_ids, current.amendment.sequence], [['T01', 'T02', 'T03', 'T04'], 4], 'the last admitted amendment is the anchor');
});

test('decompose-pause accepts a settled partial or blocked parent and refuses an unsettled status', () => {
  for (const status of ['partial', 'blocked']) {
    const dir = planned('dp-' + status, VALID()).dir;
    const { begin: parent, pause } = genuineDecompositionPause(dir, 'T01', 'dp-' + status + '-parent', status);
    assert.strictEqual(pause.action, 'pause');assert.strictEqual(pause.result.status, 'cancelled', 'the stopped attempt is never accepted as delivery');
    assert.strictEqual(pause.result.output.decomposition_attempt.begin_key, parent.idempotency_key);
    ok(begin(dir, 'decompose', ['T01.1', 'T01.2'], { parent: 'T01' }), status + ' parent opens the decomposition intent');
  }
  {
    const dir = planned('dp-sealed', VALID()).dir;
    const { pause } = genuineDecompositionPause(dir, 'T01', 'dp-sealed-parent', 'partial', { seal: 'canonical' });
    const proof = pause.result.output.decomposition_attempt;
    assert.strictEqual(proof.original_plan_sha256, sha(fs.readFileSync(taskFile(dir, 'T01'))));
    assert.strictEqual(proof.plan_transition, 'unchanged');
    const changed = planned('dp-repair-counter', VALID()).dir;
    const originalPlanSha = sha(fs.readFileSync(taskFile(changed, 'T01')));
    const repaired = genuineDecompositionPause(changed, 'T01', 'dp-sealed-repair', 'blocked', { seal: 'canonical', repairCounter: true });
    assert.strictEqual(repaired.pause.result.output.decomposition_attempt.original_plan_sha256, originalPlanSha);
    assert.strictEqual(repaired.pause.result.output.decomposition_attempt.plan_transition, 'repair-counter-only');
    for (const seal of ['foreign-plan', 'foreign-dispatch', 'digest-only']) {
      const foreign = planned('dp-' + seal, VALID()).dir;
      assert.throws(() => genuineDecompositionPause(foreign, 'T01', 'dp-' + seal + '-parent', 'partial', { seal }),
        error => error.code === 'attempt-evidence-changed', seal + ' does not prove the original plan');
    }
    const pending = planned('dp-pending-input', VALID()).dir;
    const pendingInput = { id: 'fixture-question', question: 'Which choice is approved?', status: 'pending' };
    assert.throws(() => genuineDecompositionPause(pending, 'T01', 'dp-pending-input-parent', 'blocked',
      { seal: 'canonical', inputPendingQuestions: [pendingInput] }), error => error.code === 'pending-questions');
    assert.strictEqual(controller.lookupRecord(pending, 'transaction', 'dp-pending-input-parent-pause'), null);
  }
  for (const status of ['failed', 'cancelled']) {
    const dir = planned('dp-' + status, VALID()).dir;
    assert.throws(() => genuineDecompositionPause(dir, 'T01', 'dp-' + status + '-parent', status), error => error.code === 'settled-result-required', status + ' is not a settled attempt');
  }
});

test('issue343 R9 single repair decomposes through real auto and next adapter without accepting parent', () => {
  const workflow = require('./forge-long-workflow-adapter'), recovery = require('./forge-attempt-recovery');
  for (const mode of ['auto', 'task']) {
    const r9Plan = (id, opts) => taskPlan(id, opts).replace(/  artifacts:\n    - path:[\s\S]*?  key_links:/, '  artifacts: []\n  key_links:');
    const tasks = { T01: r9Plan('T01'), T02: r9Plan('T02', { depends: 'depends: [T01]' }), ...(mode === 'task' ? { T03: r9Plan('T03') } : {}) };
    const f = planned('r9-' + mode, tasks), dir = f.dir;
    const input = { cwd: dir, milestone: M, owner_token: 'r9-owner-' + mode, workflow_id: 'r9-flow-' + mode, ...(mode === 'auto' ? { max_steps: 5 } : {}) };
    const invoke = (command, snapshot, extra = {}, options = live) => workflow.invoke(HOST, mode, command, { ...input, ...extra }, snapshot, options).result;
    let live = { prefsReader };
    const selected = invoke('next', null);assert.strictEqual(selected.unit?.key, 'execute-task/T01', JSON.stringify(selected));
    selected.snapshot.pending_questions = [{ id: 'r9-kept-answer', question: 'kept fixture decision', status: 'resolved', answer: 'keep' }];
    const original = controller.lookupRecord(dir, 'transaction', selected.controller_result.details.transaction.idempotency_key);
    const request = { cwd: dir, contextRoot: dir, milestoneId: M, sliceId: S, taskId: 'T01', phase: 'execute', scope: 'milestone', unitType: 'execute-task',
      workflowId: input.workflow_id, dispatchId: 'r9-dispatch-' + mode, planFile: taskFile(dir, 'T01'), route: { host_runtime: HOST, resolved_worker_engine: 'claude' } };
    const receipt = path.join(TMP, 'r9-' + mode + '.receipt.json');
    fs.writeFileSync(receipt, JSON.stringify({ phase: 'ready', fingerprint: require('./forge-unit-sidecar').artifactFingerprint(request),
      recovery_identity_sha256: require('./forge-code-roots').digest(recovery.requestIdentity(request)),
      execution: { inputs: { [request.planFile]: sha(fs.readFileSync(request.planFile)) } }, result: { status: 'done', questions: [] } }));
    const receiptBytes = fs.readFileSync(receipt), originalBytes = fs.readFileSync(controller.transactionFile(dir, original.idempotency_key));
    repair.incrementRepairCount(taskFile(dir, 'T01'));
    const stopped = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });assert.strictEqual(stopped.status, 0);
    const context = { request, receipt_path: receipt, begin_key: original.idempotency_key, begin_checksum: controller.recordChecksum(original),
      roots: [{ root_id: 'primary', path: dir }], pending_questions: [] };
    const contexts = new Map([[original.idempotency_key, context]]);
    live = { prefsReader, inspectAttempt: ({ begin }) => contexts.get(begin.idempotency_key), processProbe: () => stopped.status === 0 ? 'stopped' : 'unknown',
      reconcileRoots: ({ root }) => ({ root_id: root.root_id, process_stopped: root.path === fs.realpathSync.native(dir), reconciled: root.path === fs.realpathSync.native(dir) }) };
    const unknown = invoke('decompose-pause', selected.snapshot, {}, { ...live, processProbe: () => 'unknown' });
    assert.strictEqual(unknown.outcome, 'blocked');assert.strictEqual(unknown.snapshot.step_count, 1);
    const foreign = structuredClone(selected.snapshot);foreign.last_decision.controller_result.details.transaction.begin_checksum = '0'.repeat(64);
    assert.strictEqual(invoke('decompose-pause', foreign).reason_code, 'unit-identity-mismatch');
    context.pending_questions = [{ id: 'r9-question', question: 'unresolved fixture decision', status: 'pending' }];
    assert.strictEqual(invoke('decompose-pause', selected.snapshot).reason_code, 'pending-questions');context.pending_questions = [];
    const unverifiedRoot = invoke('decompose-pause', selected.snapshot, {}, { ...live, reconcileRoots: ({ root }) => ({ root_id: root.root_id, process_stopped: true, reconciled: false }) });
    assert.strictEqual(unverifiedRoot.reason_code, 'roots-unreconciled');
    const validParent = fs.readFileSync(taskFile(dir, 'T01'));
    const unanchored = JSON.parse(receiptBytes);delete unanchored.execution;
    fs.writeFileSync(receipt, JSON.stringify(unanchored));
    assert.strictEqual(invoke('decompose-pause', selected.snapshot).reason_code, 'attempt-evidence-missing', 'legacy unknown original plan hash is never backfilled');
    fs.writeFileSync(receipt, receiptBytes);
    fs.writeFileSync(taskFile(dir, 'T01'), validParent.toString('utf8').replace('writes:', 'writes:\n  - foreign.js'));
    assert.strictEqual(invoke('decompose-pause', selected.snapshot).outcome, 'blocked', 'repair_count does not permit a contract rewrite');
    fs.writeFileSync(taskFile(dir, 'T01'), validParent);
    fs.writeFileSync(taskFile(dir, 'T01'), validParent.toString('utf8').replace('fixture behavior is observable', 'rewritten business goal'));
    assert.strictEqual(invoke('decompose-pause', selected.snapshot).reason_code, 'attempt-evidence-changed', 'semantic DAG identity never permits rewriting original must-haves');
    fs.writeFileSync(taskFile(dir, 'T01'), validParent);
    const paused = invoke('decompose-pause', selected.snapshot);assert.strictEqual(paused.lifecycle, 'paused', JSON.stringify(paused));
    assert.strictEqual(paused.snapshot.step_count, 1);assert.strictEqual(controller.incompleteUnits(dir, M).length, 1, 'pause alone cannot select unrelated work');
    assert.strictEqual(state.read(dir, M).auto_mode, 'on', 'administrative repair preserves current auto mode');
    assert.strictEqual(paused.snapshot.pending_questions.find(row => row.id === 'r9-kept-answer')?.answer, 'keep', 'earlier accepted answers survive administrative pause');
    const mutation = pv.beginOwnerPlanMutation(dir, { operation: 'decompose', milestone: M, slice: S, parentTaskId: 'T01', changedTaskIds: ['T01.1', 'T01.2'], ownerBinding: { owner: dir } });
    const parentPlan = fs.readFileSync(taskFile(dir, 'T01'), 'utf8');writeTask(dir, 'T01', parentPlan.replace(/^---\n/, '---\nstatus: DECOMPOSED\n'));
    writeTask(dir, 'T01.1', r9Plan('T01.1', { file: 'src/t01.js' }));writeTask(dir, 'T01.2', r9Plan('T01.2', { depends: 'depends: [T01.1]', file: 'src/t01.js' }));
    writeSlice(dir, `# ${S}: Fixture slice\n\n## Tasks\n\n- [ ] **T01** *(DECOMPOSED — see sub-tasks below)*\n  - [ ] T01.1: first child\n  - [ ] T01.2: second child\n- [ ] **T02**: T02 fixture task\n${mode === 'task' ? '- [ ] **T03**: T03 fixture task\n' : ''}\nSlice prose.\n`);
    pv.finishOwnerPlanMutation(dir, mutation.mutation_ref);
    const noStop = invoke('decompose-continue', paused.snapshot, { mutation_ref: mutation.mutation_ref }, { ...live, processProbe: () => 'unknown' });
    assert.strictEqual(noStop.outcome, 'blocked');assert.strictEqual(noStop.snapshot.step_count, 1);
    const foreignFlow = structuredClone(paused.snapshot);foreignFlow.workflow_id += '-foreign';
    assert.strictEqual(invoke('decompose-continue', foreignFlow, { mutation_ref: mutation.mutation_ref }).reason_code, 'unit-identity-mismatch');
    for (const mutate of [snapshot => { snapshot.step_count = 0; }, snapshot => { snapshot.max_steps += 1; }]) {
      const foreignBudget = structuredClone(paused.snapshot);mutate(foreignBudget);
      assert.strictEqual(invoke('decompose-continue', foreignBudget, { mutation_ref: mutation.mutation_ref }).reason_code, 'unit-identity-mismatch', 'foreign budget cannot mint a replacement step');
    }
    const continued = invoke('decompose-continue', paused.snapshot, { mutation_ref: mutation.mutation_ref });
    assert.strictEqual(continued.outcome, 'dispatch_required', JSON.stringify(continued));assert.strictEqual(continued.unit.key, 'execute-task/T01.1');
    assert.strictEqual(continued.snapshot.step_count, 1);assert.strictEqual(continued.snapshot.workflow_id, selected.snapshot.workflow_id);
    const repeatedContinue = invoke('decompose-continue', paused.snapshot, { mutation_ref: mutation.mutation_ref });
    assert.strictEqual(repeatedContinue.controller_result.details.transaction.idempotency_key, continued.controller_result.details.transaction.idempotency_key);
    assert.strictEqual(repeatedContinue.snapshot.step_count, 1, 'replaying substitution never reuses the reservation twice');
    const child = controller.lookupRecord(dir, 'transaction', continued.controller_result.details.transaction.idempotency_key);
    assert.strictEqual(continued.snapshot.max_steps, selected.snapshot.max_steps);assert.strictEqual(child.decomposition_entry.replaces_parent_step, 1);
    if (mode === 'task') assert.strictEqual(continued.snapshot.max_steps, 1, 'forge-next default is exercised without override');
    const bothBegins = controller.readEvents(controller.eventsFile(dir, M)).filter(row => row.action === 'begin' && [original.idempotency_key, child.idempotency_key].includes(row.idempotency_key));assert.strictEqual(bothBegins.length, 2, 'two real dispatch beginnings remain in history');
    assert.strictEqual(child.decomposition_entry.mutation_ref, mutation.mutation_ref);assert.strictEqual(child.decomposition_entry.parent_begin_key, original.idempotency_key);
    assert(fs.readFileSync(controller.transactionFile(dir, original.idempotency_key)).equals(originalBytes));assert(fs.readFileSync(receipt).equals(receiptBytes));
    const parentTerminal = controller.lookupRecord(dir, 'transaction', child.decomposition_entry.pause_key);assert.strictEqual(parentTerminal.action, 'pause');assert.strictEqual(parentTerminal.result.status, 'cancelled');
    const pending = controller.incompleteUnits(dir, M);assert.deepStrictEqual(pending.map(row => row.unit.key), ['execute-task/T01.1']);
    const replay = invoke('next', continued.snapshot);assert.strictEqual(replay.outcome, 'dispatch_required', JSON.stringify(replay));assert.strictEqual(replay.snapshot.step_count, 1);
    const canonicalPlan = fs.readFileSync(sliceFile(dir));
    try {
      let claimed = canonicalPlan.toString('utf8').replace('- [ ] T01.1:', '- [x] T01.1:').replace('- [ ] T01.2:', '- [x] T01.2:');
      fs.writeFileSync(sliceFile(dir), claimed);
      if (mode === 'task') assert.strictEqual(controller.select(dir, { milestone: M }, { prefsReader }).unit.key, 'execute-task/T03', 'independent work remains selectable');
      claimed = claimed.replace('- [ ] **T03**:', '- [x] **T03**:');fs.writeFileSync(sliceFile(dir), claimed);
      const barrier = controller.select(dir, { milestone: M }, { prefsReader });
      assert.strictEqual(barrier.reason, 'decomposition-verification-required', 'checkboxes never prove parent completion or satisfy its dependents');
      assert(!claimed.includes('- [x] **T01**'), 'parent remains unchecked');
    } finally { fs.writeFileSync(sliceFile(dir), canonicalPlan); }
    {
      const git = args => { const out = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });assert.strictEqual(out.status, 0, out.stderr);return out.stdout; };
      fs.writeFileSync(path.join(dir, '.gitignore'), '.gsd/\n');fs.mkdirSync(path.join(dir, 'src'), { recursive: true });fs.writeFileSync(path.join(dir, 'src/t01.js'), 'module.exports = 0;\n');
      git(['init', '-q']);git(['config', 'core.autocrlf', 'false']);git(['add', '.gitignore', 'src']);git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture base']);
      const verify = require('./forge-verify'), rootApi = require('./forge-code-roots'), delivery = require('./forge-delivery');
      const finishReal = (dispatch, id, value) => {
        fs.writeFileSync(path.join(dir, 'src/t01.js'), 'module.exports = ' + value + ';\n');
        const plan = fs.readFileSync(taskFile(dir, id), 'utf8'), base = '.gsd/milestones/' + M + '/slices/' + S + '/tasks/' + id + '/' + id;
        const contract = rootApi.singleContract(dir, dir), unit = { type: 'task', id, milestone: M, slice: S };
        const command = "node -e \"require('assert/strict').equal(require('./src/t01.js')," + value + ")\"";
        const gate = verify.runRootVerification(contract, { unit, planFingerprint: sha(plan), preferenceCommands: [command] });assert(gate.passed, JSON.stringify(gate));
        const source = base + '-VERIFY-ENVELOPE.json';fs.writeFileSync(path.join(dir, source), JSON.stringify(gate.roots[0]));
        const inputProof = { schema_version: 2, execution_contract: contract, unit, plan: base + '-PLAN.md', plan_fingerprint: sha(plan),
          bindings: [{ criterion: { kind: 'truth', index: 0 }, aspect: 'default', coverage: 'behavioral', source: { kind: 'verification', path: source, check_index: 0 } }] };
        fs.writeFileSync(path.join(dir, base + '-DELIVERY-INPUT.json'), JSON.stringify(inputProof));
        const projected = delivery.buildDelivery(inputProof, { ownerRoot: dir, codeDir: dir });assert(projected.criteria.every(row => row.status === 'verificado'), JSON.stringify(projected));
        fs.writeFileSync(path.join(dir, base + '-DELIVERY.json'), JSON.stringify(projected));
        const begin = controller.lookupRecord(dir, 'transaction', dispatch.controller_result.details.transaction.idempotency_key);
        const currentRequest = { ...request, taskId: id, dispatchId: 'r9-verified-' + id, planFile: taskFile(dir, id) };
        const file = path.join(TMP, 'r9-verified-' + id + '.receipt.json');fs.writeFileSync(file, JSON.stringify({ phase: 'ready', fingerprint: require('./forge-unit-sidecar').artifactFingerprint(currentRequest),
          recovery_identity_sha256: rootApi.digest(recovery.requestIdentity(currentRequest)), result: { status: 'done', questions: [] } }));
        contexts.set(begin.idempotency_key, { request: currentRequest, receipt_path: file, begin_key: begin.idempotency_key, begin_checksum: controller.recordChecksum(begin), roots: [{ root_id: 'primary', path: dir }], pending_questions: [] });
        let container = fs.readFileSync(sliceFile(dir), 'utf8');container = container.replace('- [ ] ' + id + ':', '- [x] ' + id + ':').replace('- [ ] **' + id + '**', '- [x] **' + id + '**');fs.writeFileSync(sliceFile(dir), container);
        const completed = invoke('complete', dispatch.snapshot, { result: { status: 'done' } });assert.strictEqual(completed.outcome, 'completed', JSON.stringify(completed));return completed;
      };
      const firstDone = finishReal(continued, 'T01.1', 1);
      if (mode === 'task') {
        assert.strictEqual(firstDone.lifecycle, 'completed');assert.strictEqual(firstDone.snapshot.step_count, 1);assert.strictEqual(firstDone.snapshot.max_steps, 1);
        assert.strictEqual(controller.incompleteUnits(dir, M).length, 0, 'one genuine substituted child delivery closes forge-next');
      } else {
      const repeatedReservation = workflow => controller.beginSerial(dir, { milestone: M, slice: S, unit: 'execute-task/T01.2', host_runtime: HOST,
        owner_token: input.owner_token, idempotency_key: 'r9-forged-second-slot', state_patch: { active_slice: S },
        decomposition_from: { pause_key: child.decomposition_entry.pause_key, pause_checksum: child.decomposition_entry.pause_checksum, mutation_ref: mutation.mutation_ref } },
      { ...live, workflow });
      assert.throws(() => repeatedReservation({ workflow_id: input.workflow_id, step_count: 1, max_steps: 5 }), error => error.code === 'invalid-request', 'missing workflow mode is rejected before reservation admission');
      assert.throws(() => repeatedReservation({ mode, workflow_id: input.workflow_id, step_count: 1, max_steps: 5 }), error => error.code === 'record-conflict', 'the second child cannot reuse the parent reservation');
      const second = invoke('next', firstDone.snapshot);assert.strictEqual(second.unit.key, 'execute-task/T01.2', JSON.stringify(second));
      const secondDone = finishReal(second, 'T01.2', 2);
      const expectedVerification = controller.select(dir, { milestone: M }, { prefsReader }).decomposition_verification;
      const forgedVerification = structuredClone(expectedVerification);forgedVerification.children_sha256 = '0'.repeat(64);
      assert.throws(() => controller.beginSerial(dir, { milestone: M, slice: S, unit: 'execute-task/T01', host_runtime: HOST, owner_token: input.owner_token,
        idempotency_key: 'r9-forged-parent-proof', state_patch: { active_slice: S }, decomposition_verification_from: forgedVerification }, live),
        error => error.code === 'decomposition-verification-required', 'imported child proof cannot authorize parent verification');
      const verifyParent = invoke('next', secondDone.snapshot);
      assert.strictEqual(verifyParent.outcome, 'dispatch_required', JSON.stringify(verifyParent));assert.strictEqual(verifyParent.unit.key, 'execute-task/T01');
      assert.notStrictEqual(verifyParent.controller_result.details.transaction.idempotency_key, original.idempotency_key, 'parent verification is a fresh actual unit');
      const verificationBegin = controller.lookupRecord(dir, 'transaction', verifyParent.controller_result.details.transaction.idempotency_key);
      assert.strictEqual(verificationBegin.decomposition_verification.children.length, 2);assert.strictEqual(verificationBegin.decomposition_verification.mutation_ref, mutation.mutation_ref);
      assert.strictEqual(controller.lookupRecord(dir, 'transaction', child.decomposition_entry.pause_key).action, 'pause', 'original parent remains cancelled until fresh verification');
      const parentDone = finishReal(verifyParent, 'T01', 2), dependent = invoke('next', parentDone.snapshot);assert.strictEqual(dependent.unit.key, 'execute-task/T02', JSON.stringify(dependent));
      assert.strictEqual(parentDone.snapshot.workflow_id, input.workflow_id);assert.strictEqual(verifyParent.snapshot.step_count, 3, 'one substituted reservation, second child and actual verification only');
      assert(fs.readFileSync(receipt).equals(receiptBytes));assert(fs.readFileSync(controller.transactionFile(dir, original.idempotency_key)).equals(originalBytes));
      }
    }
    const inventorySource = fs.readFileSync(path.join(__dirname, 'forge-milestone-endpoint.test.js'), 'utf8');
    const inventory = inventorySource.match(/assert\.deepEqual\(Object\.keys\(controller\), (\[[^\r\n]*\])\);/);
    assert(inventory);assert.deepStrictEqual(Object.keys(controller), JSON.parse(inventory[1]), 'all382/batch APIs plus explicit R9 API remain in exact inventory');

  }
});

﻿test('issue343 R9 interop382 receipt-only resolves original plan binding with live observer', () => {
  const workflow = require('./forge-long-workflow-adapter'), recovery = require('./forge-attempt-recovery'), retention = require('./forge-request-retention');
  const f = planned('r9-interop382', { T01: taskPlan('T01') }), dir = f.dir;
  const input = { cwd: dir, milestone: M, owner_token: 'r9-interop-owner', workflow_id: 'r9-interop-flow' };
  const selected = workflow.invoke(HOST, 'task', 'next', input, null, { prefsReader }).result;
  assert.strictEqual(selected.unit?.key, 'execute-task/T01', JSON.stringify(selected));
  const begin = controller.lookupRecord(dir, 'transaction', selected.controller_result.details.transaction.idempotency_key);
  const request = { cwd: dir, contextRoot: dir, milestoneId: M, sliceId: S, taskId: 'T01', phase: 'execute', scope: 'milestone', unitType: 'execute-task',
    workflowId: input.workflow_id, dispatchId: 'r9-interop-dispatch', planFile: taskFile(dir, 'T01'), route: { host_runtime: HOST, resolved_worker_engine: 'claude' },
    resultFile: path.join(TMP, 'r9-interop-result.json') };
  const expected = { resultFile: request.resultFile, cwd: dir, contextRoot: dir, unitType: request.unitType, milestoneId: M, sliceId: S, taskId: 'T01', workflowId: request.workflowId, dispatchId: request.dispatchId };
  const originalCallerHash = recovery.callerRequestHash(request), originalPlanHash = sha(fs.readFileSync(request.planFile));
  const retained = retention.retain(request), receiptPath = request.resultFile + '.receipt.json', archivePath = request.resultFile + '.request.json';
  fs.writeFileSync(receiptPath, JSON.stringify({ phase: 'ready', dispatch_id: request.dispatchId, retained_request: retained,
    fingerprint: require('./forge-unit-sidecar').artifactFingerprint(request), recovery_identity_sha256: require('./forge-code-roots').digest(recovery.requestIdentity(request)),
    execution: { inputs: { [request.planFile]: originalPlanHash } }, result: { status: 'done', questions: [] } }));
  const receiptBefore = fs.readFileSync(receiptPath), archiveBefore = fs.readFileSync(archivePath), beginBefore = fs.readFileSync(controller.transactionFile(dir, begin.idempotency_key));
  repair.incrementRepairCount(request.planFile);
  const stopped = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });assert.strictEqual(stopped.status, 0);
  let observations = 0;
  const live = { prefsReader, inspectAttempt: () => ({ receipt_path: receiptPath, roots: [{ root_id: 'primary', path: dir }], pending_questions: [] }),
    observeOriginalAttempt: ({ begin: observed, receiptPath: locator }) => { observations++;assert.strictEqual(observed.idempotency_key, begin.idempotency_key);assert.strictEqual(locator, receiptPath);return expected; },
    processProbe: () => stopped.status === 0 ? 'stopped' : 'unknown', reconcileRoots: ({ root }) => ({ root_id: root.root_id, process_stopped: true, reconciled: true }) };
  const pause = options => workflow.invoke(HOST, 'task', 'decompose-pause', input, selected.snapshot, options).result;
  const absent = { ...live };delete absent.observeOriginalAttempt;
  assert.strictEqual(pause(absent).reason_code, 'attempt-evidence-missing', 'missing real observer never upgrades a receipt-only locator');
  assert.strictEqual(pause({ ...live, observeOriginalAttempt: () => ({ ...expected, dispatchId: 'foreign' }) }).outcome, 'blocked', 'foreign observation refuses');
  assert.strictEqual(pause({ ...live, observeOriginalAttempt: { approved: true } }).outcome, 'blocked', 'serialized approval is not observer');
  assert.strictEqual(pause({ ...live, inspectAttempt: () => ({ receipt_path: receiptPath, begin_key: 'foreign', roots: [{ root_id: 'primary', path: dir }] }) }).reason_code, 'attempt-identity-mismatch', 'foreign provided begin is not repaired');
  const archived = recovery.createArchivedRequestInspector({ observeOriginalAttempt: () => expected }).inspect({ cwd: dir, begin, receiptPath });
  const proof = recovery.revalidateArchivedInspection(archived.archived_inspection, { cwd: dir, begin, receiptPath, request: archived.request });assert.strictEqual(proof.caller_request_sha256, originalCallerHash);
  const paused = pause(live);assert.strictEqual(paused.lifecycle, 'paused', JSON.stringify(paused));assert(observations >= 2, 'both settlement and original-plan binding re-observe the real archived attempt');
  const terminal = controller.lookupRecord(dir, 'transaction', paused.controller_result.details.decomposition_pause.pause_key), binding = terminal.result.output.decomposition_attempt;
  assert.strictEqual(binding.request_sha256, originalCallerHash);assert.strictEqual(binding.original_plan_sha256, originalPlanHash);assert.strictEqual(binding.plan_transition, 'repair-counter-only');
  assert.strictEqual(terminal.result.status, 'cancelled');assert.strictEqual(selected.snapshot.max_steps, 1);assert.strictEqual(paused.snapshot.step_count, 1);
  assert(fs.readFileSync(receiptPath).equals(receiptBefore));assert(fs.readFileSync(archivePath).equals(archiveBefore));assert(fs.readFileSync(controller.transactionFile(dir, begin.idempotency_key)).equals(beginBefore));
});
// ── amend-writes: the owner amends the writes of an admitted, not completed task ──

// The task plan with `extra` added to its writes (an amended plan); depends and roots unchanged.
function withWrites(content, id, extra) {
  const file = `src/${id.toLowerCase().replace('.', '-')}.js`;
  const from = `writes:\n  - "${file}"\n`;
  assert(content.includes(from), `${id} fixture writes`);
  return content.replace(from, `writes:\n  - "${file}"\n${extra.map(item => `  - "${item}"\n`).join('')}`);
}
function pauseExecute(dir, task, key) {
  const begun = beginExecute(dir, task, key);
  assert.strictEqual(begun.ok, true, JSON.stringify(begun));
  const paused = controller.transition(dir, { action: 'pause', milestone: M, unit: `execute-task/${task}`, host_runtime: HOST,
    owner_token: begun.owner_token, generation: begun.generation, idempotency_key: `${key}-pause`,
    result: { status: 'cancelled', summary: 'needs input' } }, { prefsReader });
  assert.strictEqual(paused.transaction.phase, 'committed');
  assert.strictEqual(held(dir, `execute-task/${task}`), null, 'the paused task released its lease');
  return begun;
}

test('issue577 decomposition admission requires current genuine pause and preserves admission replay', () => {
  const request = dir => ({ operation: 'decompose', milestone: M, slice: S, parentTaskId: 'T01',
    changedTaskIds: ['T01.1', 'T01.2'], ownerBinding: { owner: dir } });
  const missing = planned('d577-missing', VALID()).dir;
  refuses(() => pv.beginOwnerPlanMutation(missing, request(missing)), 'plan-mutation-decomposition-pause-required', 'never-started parent');
  assert.deepStrictEqual(chainNames(missing), []);
  genuineDecompositionPause(missing, 'T02', 'd577-other-parent');
  refuses(() => pv.beginOwnerPlanMutation(missing, request(missing)), 'plan-mutation-decomposition-pause-required', 'another parent does not qualify');
  assert.deepStrictEqual(chainNames(missing), []);

  const dir = planned('d577-proof', VALID()).dir, genuine = genuineDecompositionPause(dir, 'T01', 'd577-genuine');
  const pauseFile = controller.transactionFile(dir, genuine.pause.idempotency_key), pauseBytes = fs.readFileSync(pauseFile);
  for (const [label, alter] of [
    ['malformed proof', record => { record.result.output.decomposition_attempt = {}; }],
    ['foreign begin', record => { record.result.output.decomposition_attempt.begin_key = 'another-parent-begin'; }],
    ['foreign slice', record => { record.after.state.active_slice = 'S02'; }],
    ['changed begin checksum', record => { record.result.output.decomposition_attempt.begin_checksum = '0'.repeat(64); }],
    ['different plan', record => { record.result.output.decomposition_attempt.plan_sha256 = '0'.repeat(64); }],
    ['invalid workflow budget', record => { record.result.output.decomposition_attempt.parent_step = 0; }],
  ]) {
    const changed = JSON.parse(pauseBytes);alter(changed);fs.writeFileSync(pauseFile, JSON.stringify(changed));
    try {
      let error;
      try { pv.beginOwnerPlanMutation(dir, request(dir)); } catch (caught) { error = caught; }
      // Canonical journal validation may reject a malformed stored record before
      // the semantic pause guard. Preserve that stronger boundary refusal.
      assert(error && ['plan-mutation-decomposition-pause-required', 'plan-mutation-boundary-deferred'].includes(error.code), label);
      assert.deepStrictEqual(chainNames(dir), [], 'rejected proof publishes no intent');
    } finally { fs.writeFileSync(pauseFile, pauseBytes); }
  }
  // Named synthetic ambiguity: two unconsumed pause records, never operator history.
  const duplicate = JSON.parse(pauseBytes);duplicate.idempotency_key += '-duplicate';duplicate.event.idempotency_key = duplicate.idempotency_key;
  const duplicateFile = controller.transactionFile(dir, duplicate.idempotency_key);fs.writeFileSync(duplicateFile, JSON.stringify(duplicate));
  try {
    let error;try { pv.beginOwnerPlanMutation(dir, request(dir)); } catch (caught) { error = caught; }
    assert(error && ['plan-mutation-decomposition-pause-required', 'plan-mutation-boundary-deferred'].includes(error.code), 'ambiguous journal refuses');
  }
  finally { fs.unlinkSync(duplicateFile); }
  const later = beginExecute(dir, 'T01', 'd577-later');assert.strictEqual(later.ok, true);
  controller.transition(dir, { action: 'pause', milestone: M, unit: 'execute-task/T01', host_runtime: HOST,
    owner_token: later.owner_token, generation: later.generation, idempotency_key: 'd577-later-pause', result: { status: 'cancelled' } }, { prefsReader });
  const stale = refuses(() => pv.beginOwnerPlanMutation(dir, request(dir)), 'plan-mutation-decomposition-pause-required', 'old pause after a newer parent attempt');
  assert.strictEqual(stale.reason_code || stale.details?.reason_code, 'pause-is-not-latest-attempt');
  assert.deepStrictEqual(chainNames(dir), []);

  const pending = planned('d577-pending', VALID()).dir;
  // Assemble an explicit legacy fixture from genuine before/intent/admission
  // snapshots at this same physical owner. No production history is rewritten.
  const savedOwner = path.join(TMP, 'd577-before-pause');fs.cpSync(path.join(pending, '.gsd'), savedOwner, { recursive: true });
  genuineDecompositionPause(pending, 'T01', 'd577-pending-parent');
  const intent = pv.beginOwnerPlanMutation(pending, request(pending)), intentFile = chainFile(pending, 1), intentBytes = fs.readFileSync(intentFile);
  writeTask(pending, 'T01', fs.readFileSync(taskFile(pending, 'T01'), 'utf8').replace(/^---\n/, '---\nstatus: DECOMPOSED\n'));
  writeTask(pending, 'T01.1', taskPlan('T01.1'));writeTask(pending, 'T01.2', taskPlan('T01.2', { depends: 'depends: [T01.1]' }));
  writeSlice(pending, `# ${S}: Fixture slice\n\n## Tasks\n\n- [ ] **T01** *(DECOMPOSED — see sub-tasks below)*\n  - [ ] T01.1: first child\n  - [ ] T01.2: second child\n- [ ] **T02**: T02 fixture task\n`);
  const admitted = pv.finishOwnerPlanMutation(pending, intent.mutation_ref);assert.strictEqual(admitted.status, 'admitted');
  const admissionFile = chainFile(pending, 2), admissionBytes = fs.readFileSync(admissionFile);
  const candidateSlice = fs.readFileSync(sliceFile(pending)), candidatePlans = ['T01', 'T01.1', 'T01.2'].map(id => [id, fs.readFileSync(taskFile(pending, id))]);
  assert(path.resolve(pending).startsWith(path.resolve(TMP) + path.sep));
  fs.rmSync(path.join(pending, '.gsd'), { recursive: true, force: true });fs.cpSync(savedOwner, path.join(pending, '.gsd'), { recursive: true });
  fs.mkdirSync(path.dirname(intentFile), { recursive: true });fs.writeFileSync(intentFile, intentBytes);
  for (const [id, bytes] of candidatePlans) writeTask(pending, id, bytes);writeSlice(pending, candidateSlice);
  assert.strictEqual(pv.beginOwnerPlanMutation(pending, request(pending)).status, 'replayed', 'a legacy open intent remains inspectable');
  refuses(() => pv.finishOwnerPlanMutation(pending, intent.mutation_ref), 'plan-mutation-decomposition-pause-required', 'legacy pending intent cannot gain admission without pause');
  assert(fs.readFileSync(intentFile).equals(intentBytes));assert.deepStrictEqual(chainNames(pending), ['0001.json']);
  fs.writeFileSync(admissionFile, admissionBytes);
  assert.strictEqual(pv.finishOwnerPlanMutation(pending, intent.mutation_ref).status, 'replayed', 'historical admission replay needs no fresh pause');
  assert(fs.readFileSync(admissionFile).equals(admissionBytes));assert.deepStrictEqual(chainNames(pending), ['0001.json', '0002.json']);
});

test('amend-writes admits new writes of a paused task: check current, no drift, the task begins again', () => {
  const f = planned('aw1', VALID()), dir = f.dir, scope = { milestone: M, slice: S, validation_key: f.validationKey };
  const first = pv.assertCurrentGeneration(dir, scope);
  pauseExecute(dir, 'T01', 'aw1-first');
  const original = fs.readFileSync(taskFile(dir, 'T01'), 'utf8'), amended = withWrites(original, 'T01', ['src/types.js', 'src/format.js']);
  // Without an admitted amendment the edited writes are drift: check, the generation and the resume begin refuse.
  fs.writeFileSync(taskFile(dir, 'T01'), amended);
  refuses(() => pv.assertCurrentGeneration(dir, scope), 'plan-generation-drift', 'an unadmitted writes edit');
  refused(check(dir), 'plan-generation-drift', 'check of an unadmitted writes edit');
  const drift = refuses(() => beginExecute(dir, 'T01', 'aw1-drift'), 'plan-generation-drift', 'resume over an unadmitted edit');
  assert.strictEqual(drift.details.plan_generation.stage, 'execute-begin');
  // begin-mutation reads the admitted state, never the drifted bytes.
  refused(begin(dir, 'amend-writes', ['T01']), 'plan-generation-drift', 'begin over drifted bytes');
  fs.writeFileSync(taskFile(dir, 'T01'), original);
  const begun = ok(begin(dir, 'amend-writes', ['T01']), 'begin').mutation;
  assert.deepStrictEqual([begun.status, begun.operation, begun.changed_task_ids, begun.parent_task_id, begun.base.semantic_sha256],
    ['begun', 'amend-writes', ['T01'], null, first.semantic_sha256]);
  assert.deepStrictEqual(begun.targets.task_plans, [{ id: 'T01', path: `.gsd/milestones/${M}/slices/${S}/tasks/T01/T01-PLAN.md` }]);
  const intent = JSON.parse(fs.readFileSync(chainFile(dir, 1), 'utf8'));
  assert.deepStrictEqual(intent.amended_declarations.map(row => [row.task_id, row.writes]), [['T01', ['src/t01.js']]]);
  // While it is open nothing of the milestone is ready.
  refused(check(dir), 'plan-mutation-pending', 'check while open');
  refuses(() => beginExecute(dir, 'T01', 'aw1-open'), 'plan-mutation-pending', 'execute while open');
  refused(begin(dir, 'amend-writes', ['T02']), 'plan-mutation-pending', 'a second amendment while open');
  fs.writeFileSync(taskFile(dir, 'T01'), amended);
  const admission = ok(finish(dir, begun.mutation_ref), 'finish').admission;
  assert.deepStrictEqual([admission.status, admission.operation, admission.sequence, admission.graph_status, admission.task_ids, admission.added_task_ids],
    ['admitted', 'amend-writes', 2, 'valid', ['T01', 'T02'], []]);
  assert.strictEqual(ok(finish(dir, begun.mutation_ref), 'replay').admission.status, 'replayed');
  const current = pv.assertCurrentGeneration(dir, scope);
  assert.deepStrictEqual([current.status, current.semantic_sha256, current.amendment.operation], ['current', admission.semantic_sha256, 'amend-writes']);
  assert.notStrictEqual(current.semantic_sha256, first.semantic_sha256, 'the admitted writes moved the semantic anchor');
  const ready = ok(check(dir), 'check after admission');
  assert.deepStrictEqual([ready.readiness.status, ready.mutations.open, ready.mutations.last_admission.operation], ['current', null, 'amend-writes']);
  // The amended writes are what the next claim derives (the plan writes); the task begins again in a fresh process.
  const admitted = pv.validateNewSlicePlan(pv.collectOwnerSlicePlan(dir, { milestone: M, slice: S }), { owner: current.owner, milestone: M, slice: S });
  assert.deepStrictEqual(admitted.declarations[0].writes, ['src/t01.js', 'src/types.js', 'src/format.js']);
  assert.deepStrictEqual(freshExecute(dir, 'T01', 'aw1-fresh-resume'), { ok: true, code: null, stage: null });
  // A later unadmitted writes edit is drift again.
  fs.writeFileSync(taskFile(dir, 'T02'), withWrites(fs.readFileSync(taskFile(dir, 'T02'), 'utf8'), 'T02', ['src/other.js']));
  refuses(() => pv.assertCurrentGeneration(dir, scope), 'plan-generation-drift', 'a later unadmitted edit');
});

test('issue581 amend-writes checks each changed task and preserves an unchanged historical task', () => {
  const tasks = VALID(), original = tasks.T01;
  tasks.T02 = tasks.T02.replace('expected_output:\n  - src/t02.js\n', 'expected_output: []\n');
  // Seed an actual earlier admission under the former structural rules.
  const currentAdmission = pv.validateNewSlicePlan;
  let f;
  try {
    pv.validateNewSlicePlan = pv.validateSlicePlanStructure;
    f = planned('issue581-amend', tasks);
  } finally { pv.validateNewSlicePlan = currentAdmission; }
  const { dir, validationKey } = f;
  const intent = ok(begin(dir, 'amend-writes', ['T01']), 'amend historical slice').mutation;
  const amended = withWrites(original, 'T01', ['src/supplement.js']);
  for (const [content, code] of [
    [original.replace('writes:\n  - "src/t01.js"\n', 'writes: []\n'), 'plan-execution-writes-required'],
    [amended.replace('expected_output:\n  - src/t01.js\n', 'expected_output: []\n'), 'plan-execution-expected-output-required'],
  ]) {
    writeTask(dir, 'T01', content);
    const before = tree(dir);
    refused(finish(dir, intent.mutation_ref), code, 'amended task is not executable');
    assert.deepStrictEqual(tree(dir), before, 'a refused finish preserves its open intent and plan bytes');
  }
  writeTask(dir, 'T01', amended);
  const admission = ok(finish(dir, intent.mutation_ref), 'amend only the valid changed task').admission;
  assert.strictEqual(admission.status, 'admitted');
  assert.strictEqual(fs.readFileSync(taskFile(dir, 'T02'), 'utf8'), tasks.T02);
  assert.strictEqual(pv.assertCurrentGeneration(dir, { milestone: M, slice: S, validation_key: validationKey }).status, 'current');
  const before = tree(dir);
  const replay = ok(finish(dir, intent.mutation_ref), 'replay the same admission').admission;
  assert.deepStrictEqual([replay.status, replay.admission_sha256], ['replayed', admission.admission_sha256]);
  assert.deepStrictEqual(tree(dir), before);
});

test('amend-writes refuses completed, unknown and unenrolled tasks, and admits only a writes change', () => {
  const f = planned('aw2', { T01: taskPlan('T01'), T02: taskPlan('T02') }), dir = f.dir, scope = { milestone: M, slice: S, validation_key: f.validationKey };
  refused(begin(dir, 'amend-writes', ['T09']), 'plan-mutation-task-unknown', 'an unlisted task');
  refused(begin(dir, 'amend-writes', ['T01'], { parent: 'T01' }), 'plan-mutation-invalid', 'no parent');
  // A task checked in the S-plan is completed.
  const plan = fs.readFileSync(sliceFile(dir), 'utf8');
  fs.writeFileSync(sliceFile(dir), plan.replace('- [ ] **T02**', '- [x] **T02**'));
  refused(begin(dir, 'amend-writes', ['T02']), 'plan-mutation-task-completed', 'a checked task');
  fs.writeFileSync(sliceFile(dir), plan);
  assert.deepStrictEqual(chainNames(dir), [], 'no refused begin publishes an intent');
  // Only writes change: unchanged writes, depends, another task's declarations, traversal or protected
  // paths and membership changes refuse, keeping the intent. (Write overlap between independent tasks
  // stays what the graph rules admit today: a scheduling conflict, serialized, never a new edge.)
  const begun = ok(begin(dir, 'amend-writes', ['T01']), 'begin').mutation;
  const intentBytes = fs.readFileSync(chainFile(dir, 1)), t01 = fs.readFileSync(taskFile(dir, 'T01'), 'utf8'), t02 = fs.readFileSync(taskFile(dir, 'T02'), 'utf8');
  const cases = [
    ['unchanged writes', () => {}, 'plan-mutation-delta-mismatch'],
    ['a depends change', () => fs.writeFileSync(taskFile(dir, 'T01'), withWrites(t01, 'T01', ['src/x.js']).replace('depends: []', 'depends: [T02]')), 'plan-mutation-known-changed'],
    ['another task changed', () => { fs.writeFileSync(taskFile(dir, 'T01'), withWrites(t01, 'T01', ['src/x.js'])); fs.writeFileSync(taskFile(dir, 'T02'), withWrites(t02, 'T02', ['src/y.js'])); }, 'plan-mutation-known-changed'],
    ['a traversal path', () => fs.writeFileSync(taskFile(dir, 'T01'), withWrites(t01, 'T01', ['../outside.js'])), null],
    ['a protected path', () => fs.writeFileSync(taskFile(dir, 'T01'), withWrites(t01, 'T01', ['.gsd/STATE.md'])), null],
    ['a removed task', () => { fs.writeFileSync(taskFile(dir, 'T01'), withWrites(t01, 'T01', ['src/x.js'])); fs.writeFileSync(sliceFile(dir), slicePlan(['T01'])); }, 'plan-mutation-delta-mismatch'],
  ];
  for (const [label, edit, code] of cases) {
    try {
      edit();
      const out = finish(dir, begun.mutation_ref);
      if (code) refused(out, code, label);
      else assert.deepStrictEqual([out.status, out.out && out.out.ok], [1, false], `${label}: ${out.stdout}`);
      assert.deepStrictEqual(chainNames(dir), ['0001.json'], `${label}: no admission`);
      assert(fs.readFileSync(chainFile(dir, 1)).equals(intentBytes), `${label}: the intent is preserved`);
    } finally {
      fs.writeFileSync(taskFile(dir, 'T01'), t01); fs.writeFileSync(taskFile(dir, 'T02'), t02); fs.writeFileSync(sliceFile(dir), plan);
    }
  }
  // Completed meanwhile: the finish refuses too.
  fs.writeFileSync(taskFile(dir, 'T01'), withWrites(t01, 'T01', ['src/x.js']));
  fs.writeFileSync(sliceFile(dir), plan.replace('- [ ] **T01**', '- [x] **T01**'));
  refused(finish(dir, begun.mutation_ref), 'plan-mutation-task-completed', 'completed before the finish');
  fs.writeFileSync(sliceFile(dir), plan);
  const admission = ok(finish(dir, begun.mutation_ref), 'the corrected amendment').admission;
  assert.strictEqual(pv.assertCurrentGeneration(dir, scope).semantic_sha256, admission.semantic_sha256);
  // A forged intent (another admitted declaration, recomposed checksum) breaks the chain by name.
  const forged = JSON.parse(intentBytes.toString('utf8'));
  forged.amended_declarations[0].writes = ['src/forged.js'];
  forged.record_sha256 = recordDigest(forged);
  fs.writeFileSync(chainFile(dir, 1), JSON.stringify(forged) + '\n');
  try { refused(check(dir), 'plan-mutation-evidence-invalid', 'a forged amended declaration'); }
  finally { fs.writeFileSync(chainFile(dir, 1), intentBytes); }
  ok(check(dir), 'the genuine chain verifies again');
  // An unenrolled slice has no admitted writes to amend (and no drift check).
  const legacy = owner('aw2-unenrolled');
  writePlan(legacy, VALID());
  refused(begin(legacy, 'amend-writes', ['T01']), 'plan-mutation-invalid', 'an unenrolled slice');
});

test('amend-writes can extend a strict owner admission without enrolling the slice', () => {
  const dir = owner('aw-admitted-unenrolled');
  writePlan(dir, VALID());
  const add = ok(begin(dir, 'add-task', ['T03']), 'add').mutation;
  writeSlice(dir, slicePlan(['T01', 'T02', 'T03']));
  const before = taskPlan('T03', { depends: 'depends: [T02]' });
  writeTask(dir, 'T03', before);
  assert.strictEqual(ok(finish(dir, add.mutation_ref), 'strict admission').admission.graph_status, 'valid');
  const amended = before.replace('  - "src/t03.js"\nmust_haves:', '  - "src/t03.js"\n  - "src/extra.js"\nmust_haves:');
  assert.notStrictEqual(amended, before);
  writeTask(dir, 'T03', amended);
  refused(begin(dir, 'amend-writes', ['T03']), 'plan-mutation-invalid', 'unadmitted drift');
  writeTask(dir, 'T03', before);
  const amendment = ok(begin(dir, 'amend-writes', ['T03']), 'authoritative admission').mutation;
  writeTask(dir, 'T03', amended);
  assert.strictEqual(ok(finish(dir, amendment.mutation_ref), 'admit writes').admission.graph_status, 'valid');
  assert.strictEqual(ok(check(dir), 'validate').readiness.status, 'unenrolled');
  writeTask(dir, 'T03', before);
  refused(check(dir), 'plan-generation-drift', 'admitted writes cannot regress');
});

test('amend-writes refuses a task with a committed successful execute completion', () => {
  for (const advance of [false, true]) {
    const label = `aw3-${advance ? 'advance' : 'keep'}`, f = planned(label, VALID()), dir = f.dir;
    const begun = beginExecute(dir, 'T01', `${label}-execute`);
    assert.strictEqual(begun.ok, true, JSON.stringify(begun));
    const completed = controller.transition(dir, { action: 'complete', milestone: M, unit: 'execute-task/T01', host_runtime: HOST,
      owner_token: begun.owner_token, generation: begun.generation, idempotency_key: `${label}-complete`,
      ...(advance ? { state_patch: { active_slice: 'S02' } } : {}), result: { status: 'succeeded', summary: 'done' } }, { prefsReader });
    assert.strictEqual(completed.transaction.phase, 'committed');
    assert.strictEqual(controller.lookupRecord(dir, 'transaction', `${label}-complete`).after.state.active_slice, advance ? 'S02' : S);
    refused(begin(dir, 'amend-writes', ['T01']), 'plan-mutation-task-completed', 'the completed task belongs to its begin slice');
    assert.deepStrictEqual(chainNames(dir), []);
  }
});

test('amend-writes preserves a task homonymous with a completion begun in another slice', () => {
  const { dir } = planned('aw4', VALID()), slice = 'S02', unit = `plan-slice/${slice}`;
  const plan = controller.begin(dir, { milestone: M, unit, slice, state_patch: { active_slice: slice }, host_runtime: HOST,
    owner_token: 'owner-aw4-plan', session: 'session-neutral', idempotency_key: 'aw4-plan' }, { prefsReader });
  assert.strictEqual(plan.ok, true, JSON.stringify(plan));
  writePlan(dir, { T01: taskPlan('T01') }, slice);
  controller.transition(dir, { action: 'complete', milestone: M, unit, host_runtime: HOST, owner_token: plan.owner_token,
    generation: plan.generation, idempotency_key: 'aw4-plan-complete', result: { status: 'succeeded', summary: 'planned' } }, { prefsReader });
  const begun = controller.begin(dir, { milestone: M, unit: 'execute-task/T01', slice, state_patch: { active_slice: slice }, host_runtime: HOST,
    owner_token: 'owner-aw4-execute', session: 'session-neutral', idempotency_key: 'aw4-execute' }, { prefsReader });
  assert.strictEqual(begun.ok, true, JSON.stringify(begun));
  const completed = controller.transition(dir, { action: 'complete', milestone: M, unit: 'execute-task/T01', host_runtime: HOST,
    owner_token: begun.owner_token, generation: begun.generation, idempotency_key: 'aw4-complete', state_patch: { active_slice: S },
    result: { status: 'succeeded', summary: 'done in S02' } }, { prefsReader });
  assert.strictEqual(completed.transaction.phase, 'committed');
  assert.strictEqual(ok(begin(dir, 'amend-writes', ['T01']), 'uncompleted S01 task').mutation.status, 'begun');
});


test('legacy recovery admits only prospective parent verification with actual child delivery', () => exerciseLegacyRecovery(false));
test('legacy recovery corrects a paused parent through exact amended writes and a fresh begin', () => exerciseLegacyRecovery(true));

function exerciseLegacyRecovery(correction) {
  const rPlan = id => taskPlan(id, {file:'src/t01.js'}).replace(/  artifacts:\n    - path:[\s\S]*?  key_links:/, '  artifacts: []\n  key_links:');
  const {dir} = planned('legacy-recovery', {T01:rPlan('T01'), T02:rPlan('T02')});
  const old = genuineDecompositionPause(dir, 'T01', 'legacy-original-fixture');
  const mutation = pv.beginOwnerPlanMutation(dir, {operation:'decompose', milestone:M, slice:S, parentTaskId:'T01', changedTaskIds:['T01.1','T01.2'], ownerBinding:{owner:dir}});
  writeTask(dir,'T01',fs.readFileSync(taskFile(dir,'T01'),'utf8').replace(/^---\n/,'---\nstatus: DECOMPOSED\n'));
  writeTask(dir,'T01.1',rPlan('T01.1')); writeTask(dir,'T01.2',rPlan('T01.2'));
  writeSlice(dir, '# S01\n\n## Tasks\n\n- ['+(correction ? 'x' : ' ')+'] **T01** DECOMPOSED\n- [ ] T01.1: first\n- [ ] T01.2: second\n- [x] **T02**: independent fixture\n');
  pv.finishOwnerPlanMutation(dir,mutation.mutation_ref);
  // Synthetic legacy fixture only: emulate an old admitted split that had no parent
  // attempt. Product recovery never removes or rewrites any historical bytes.
  for(const row of [old.begin,old.pause]) {
    fs.unlinkSync(controller.transactionFile(dir,row.idempotency_key));
    const result=controller.resultFile(dir,row.idempotency_key);if(fs.existsSync(result))fs.unlinkSync(result);
  }
  const boundary=controller.boundaryFile(dir,'execute-task/T01');if(fs.existsSync(boundary))fs.unlinkSync(boundary);
  const kept=controller.readEvents(controller.eventsFile(dir,M)).filter(row=>![old.begin.idempotency_key,old.pause.idempotency_key].includes(row.idempotency_key));
  fs.writeFileSync(controller.eventsFile(dir,M),kept.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const git=args=>{const r=spawnSync('git',args,{cwd:dir,encoding:'utf8',windowsHide:true});assert.strictEqual(r.status,0,r.stderr);};
  fs.writeFileSync(path.join(dir,'.gitignore'),'.gsd/\n');fs.mkdirSync(path.join(dir,'src'));fs.writeFileSync(path.join(dir,'src/t01.js'),'module.exports=0;\n');
  git(['init','-q']);git(['add','.gitignore','src']);git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture']);
  const workflow=require('./forge-long-workflow-adapter'), verify=require('./forge-verify'), delivery=require('./forge-delivery'), rootApi=require('./forge-code-roots');
  const input={cwd:dir,milestone:M,owner_token:'legacy-current-owner',workflow_id:'legacy-current-loop',max_steps:10};
  const invoke=(command,snapshot,extra={})=>workflow.invoke(HOST,'auto',command,{...input,...extra},snapshot,{prefsReader}).result;
  const publish=(id,value)=>{
    fs.writeFileSync(path.join(dir,'src/t01.js'),'module.exports='+value+';\n');
    const plan=fs.readFileSync(taskFile(dir,id),'utf8'),base='.gsd/milestones/'+M+'/slices/'+S+'/tasks/'+id+'/'+id;
    const contract=rootApi.singleContract(dir,dir),unit={type:'task',id,milestone:M,slice:S};
    const gate=verify.runRootVerification(contract,{unit,planFingerprint:sha(plan),preferenceCommands:['node -e "require(\'assert/strict\').equal(require(\'./src/t01.js\'),'+value+')"']});
    assert(gate.passed,JSON.stringify(gate));const source=base+'-VERIFY-ENVELOPE.json';fs.writeFileSync(path.join(dir,source),JSON.stringify(gate.roots[0]));
    const proof={schema_version:2,execution_contract:contract,unit,plan:base+'-PLAN.md',plan_fingerprint:sha(plan),bindings:[{criterion:{kind:'truth',index:0},aspect:'default',coverage:'behavioral',source:{kind:'verification',path:source,check_index:0}}]};
    fs.writeFileSync(path.join(dir,base+'-DELIVERY-INPUT.json'),JSON.stringify(proof));
    const projected=delivery.buildDelivery(proof,{ownerRoot:dir,codeDir:dir});assert(projected.criteria.every(row=>row.status==='verificado'),JSON.stringify(projected));
    fs.writeFileSync(path.join(dir,base+'-DELIVERY.json'),JSON.stringify(projected));
  };
  const finish=(dispatch,id,value)=>{
    publish(id,value);
    const result=invoke('complete',dispatch.snapshot,{result:{status:'done'}});assert.strictEqual(result.outcome,'completed',JSON.stringify(result));
    writeSlice(dir,fs.readFileSync(sliceFile(dir),'utf8').replace('- [ ] '+id+':','- [x] '+id+':'));
    return result;
  };
  const request={mutation_ref:mutation.mutation_ref,owner_token:input.owner_token,host_runtime:HOST,authorization_reference:'fixture:explicit-legacy-maintenance'};
  let authorized=true,settled=true,rootMissing=false,pending=false;
  const adapter=controller.createLegacyDecompositionRecovery({attestAuthorization:context=>({authorized,reference:context.authorization_reference}),
    inspectRecovery:context=>({stopped:settled,reconciled:settled,pending_questions:pending?[{id:'unanswered'}]:[],roots:rootMissing?[]:context.roots})});
  assert.throws(()=>controller.createLegacyDecompositionRecovery({}),e=>e.code==='attempt-inspector-required');
  assert.throws(()=>adapter.admit(dir,request,{prefsReader}),e=>e.code==='decomposition-verification-required','checkboxes and plans never replace child deliveries');
  const first=invoke('next',null);assert.strictEqual(first.unit.key,'execute-task/T01.1');
  const firstDone=finish(first,'T01.1',1),second=invoke('next',firstDone.snapshot);assert.strictEqual(second.unit.key,'execute-task/T01.2');
  const secondDone=finish(second,'T01.2',2);
  publish('T01',2); // A valid parent delivery captured BEFORE the new verification begin is insufficient.
  assert.strictEqual(controller.select(dir,{milestone:M},{prefsReader}).reason,'decomposition-verification-required');
  const before=tree(path.join(dir,'.gsd','forge','transactions')),events=fs.readFileSync(controller.eventsFile(dir,M));
  authorized=false;assert.throws(()=>adapter.admit(dir,request,{prefsReader}),e=>e.code==='maintenance-authorization-required');authorized=true;
  settled=false;assert.throws(()=>adapter.admit(dir,request,{prefsReader}),e=>e.code==='roots-unreconciled');settled=true;
  rootMissing=true;assert.throws(()=>adapter.admit(dir,request,{prefsReader}),e=>e.code==='roots-unreconciled');rootMissing=false;
  pending=true;assert.throws(()=>adapter.admit(dir,request,{prefsReader}),e=>e.code==='roots-unreconciled');pending=false;
  const legacyRecords = path.join(dir, '.gsd', 'forge', 'legacy-decomposition-recoveries');
  const beforePublish = point => point === 'after-write-before-rename';
  assert.throws(() => adapter.admit(dir, request, { prefsReader, failpoint: beforePublish }), e => e.code === 'CONTROLLER_FAILPOINT');
  assert.deepStrictEqual(fs.readdirSync(legacyRecords), [], 'an interrupted write leaves the canonical record available for retry');
  const record=adapter.admit(dir,request,{prefsReader});assert.strictEqual(record.kind,'legacy-decomposition-recovery');
  assert.throws(() => controller.begin(dir, {milestone:M, unit:'execute-task/T01', slice:S, host_runtime:HOST,
    owner_token:input.owner_token, idempotency_key:'unbound-legacy-parent', state_patch:{active_slice:S}}, {prefsReader}),
  error => error.code === 'decomposition-verification-required');
  assert.deepStrictEqual(tree(path.join(dir,'.gsd','forge','transactions')),before);assert(fs.readFileSync(controller.eventsFile(dir,M)).equals(events));
  assert.deepStrictEqual(adapter.admit(dir,request,{prefsReader}),record,'replay creates no historical event');
  assert.throws(()=>adapter.admit(dir,{...request,owner_token:'foreign'},{prefsReader}),e=>e.code==='unit-identity-mismatch');
  const selected=controller.select(dir,{milestone:M},{prefsReader});assert.strictEqual(selected.unit.key,'execute-task/T01');assert.strictEqual(selected.decomposition_verification.kind,'legacy-recovery');
  fs.writeFileSync(path.join(dir,'src/t01.js'),'module.exports=99;\n');
  assert.throws(()=>controller.select(dir,{milestone:M},{prefsReader}),e=>e.code==='record-conflict','current child implementation cannot be replaced during recovery');
  fs.writeFileSync(path.join(dir,'src/t01.js'),'module.exports=2;\n');
  const childFile=path.join(dir,'.gsd/milestones',M,'slices',S,'tasks/T01.2/T01.2-DELIVERY.json'),saved=fs.readFileSync(childFile);
  fs.writeFileSync(childFile,JSON.stringify({}));assert.strictEqual(controller.select(dir,{milestone:M},{prefsReader}).reason,'decomposition-verification-required');fs.writeFileSync(childFile,saved);
  const parent=invoke('next',secondDone.snapshot);assert.strictEqual(parent.unit.key,'execute-task/T01');
  const actualBegin=controller.lookupRecord(dir,'transaction',parent.controller_result.details.transaction.idempotency_key);
  assert.throws(() => controller.complete(dir, {milestone:M, unit:'execute-task/T01', host_runtime:'codex',
    owner_token:input.owner_token, generation:actualBegin.lease_generation, result:{status:'succeeded'}}, {prefsReader}),
  error => error.code === 'unit-identity-mismatch');
  assert.throws(()=>controller.complete(dir,{milestone:M,unit:'execute-task/T01',host_runtime:HOST,owner_token:input.owner_token,
    generation:actualBegin.lease_generation,result:{status:'succeeded'}},{prefsReader}),e=>e.code==='execution-delivery-required','direct controller cannot accept the old parent delivery');
  const premature=invoke('complete',parent.snapshot,{result:{status:'done'}});assert.notStrictEqual(premature.outcome,'completed','a recovery admission does not prove the parent contract');
  if (correction) {
    const paused = invoke('pause', parent.snapshot);
    assert.strictEqual(paused.snapshot.lifecycle, 'paused');
    const pauseKey = paused.boundary.idempotency_key;
    const boundary = controller.boundaryFile(dir, 'execute-task/T01');
    const withheld = boundary + '.withheld';
    const admittedMutation = pv.readDecompositionAdmission(dir, mutation.mutation_ref);
    assert.strictEqual(controller.hasPausedLegacyParent(dir, admittedMutation), true);
    fs.renameSync(boundary, withheld);
    try { assert.strictEqual(controller.hasPausedLegacyParent(dir, admittedMutation), false); }
    finally { fs.renameSync(withheld, boundary); }
    const historical = tree(path.join(dir, '.gsd', 'forge', 'transactions'));
    const originalPlan = fs.readFileSync(taskFile(dir, 'T01'), 'utf8');
    const amendment = pv.beginOwnerPlanMutation(dir, {operation:'amend-writes', milestone:M, slice:S,
      changedTaskIds:['T01'], ownerBinding:{owner:dir}});
    writeTask(dir, 'T01', originalPlan.replace('writes:\n  - "src/t01.js"\n', 'writes:\n  - "src/t01.js"\n  - "src/extra.js"\n'));
    pv.finishOwnerPlanMutation(dir, amendment.mutation_ref);
    assert.throws(()=>controller.select(dir,{milestone:M},{prefsReader}),e=>e.code==='plan-mutation-parent-altered');
    const other = path.join(dir, 'src', 'extra.js');
    fs.writeFileSync(other, 'before\n');
    const changes = [
      {root_id:'primary',path:'src/extra.js',before_sha256:sha('before\n'),after_sha256:sha('after\n')},
      {root_id:'primary',path:'src/t01.js',before_sha256:sha('module.exports=2;\n'),after_sha256:sha('module.exports=3;\n')},
    ];
    const correctionInput = {...request, pause_key:pauseKey, original_plan:originalPlan, changes,
      authorization_reference:'fixture:explicit-legacy-correction'};
    assert.throws(()=>adapter.correct(dir,{...correctionInput,pause_key:'foreign'},{prefsReader}),e=>e.code==='unit-identity-mismatch');
    assert.throws(()=>adapter.correct(dir,{...correctionInput,authorization_reference:request.authorization_reference},{prefsReader}),
      e=>e.code==='maintenance-authorization-required');
    assert.throws(()=>adapter.correct(dir,{...correctionInput,changes:[{...changes[0],before_sha256:'0'.repeat(64)}]},{prefsReader}),
      e=>e.code==='attempt-evidence-changed');
    const beforeCorrection = fs.readdirSync(legacyRecords);
    assert.throws(() => adapter.correct(dir, correctionInput, { prefsReader, failpoint: beforePublish }), e => e.code === 'CONTROLLER_FAILPOINT');
    assert.deepStrictEqual(fs.readdirSync(legacyRecords), beforeCorrection, 'a failed staging write neither replaces the original nor consumes the correction');
    const revised = adapter.correct(dir,correctionInput,{prefsReader});
    assert.strictEqual(revised.original_sha256,record.record_sha256);
    assert.deepStrictEqual(tree(path.join(dir,'.gsd','forge','transactions')),historical);
    const recoveries = path.join(dir, '.gsd', 'forge', 'legacy-decomposition-recoveries');
    const originalRecord = fs.readdirSync(recoveries).find(name => name.endsWith('.json') && !name.endsWith('.correction.json'));
    const originalPath = path.join(recoveries, originalRecord);
    const withheldPath = originalPath + '.withheld';
    fs.renameSync(originalPath, withheldPath);
    try {
      assert.throws(() => controller.select(dir, {milestone:M}, {prefsReader}),
        error => error.code === 'plan-mutation-parent-altered');
    } finally {
      fs.renameSync(withheldPath, originalPath);
    }
    assert.throws(()=>controller.begin(dir,{milestone:M,unit:'execute-task/T01',slice:S,host_runtime:HOST,
      owner_token:input.owner_token,idempotency_key:'unbound-corrected-parent',state_patch:{active_slice:S}},{prefsReader}),
      e=>e.code==='decomposition-verification-required');
    const resumed = invoke('resume', paused.snapshot, {resume_intent:'execute'});
    const next = resumed.action === 'dispatch' ? resumed : invoke('next',resumed.snapshot);
    assert.strictEqual(next.unit.key,'execute-task/T01');
    assert(next.controller_result?.details?.transaction,JSON.stringify({resumed:resumed.reason_code,next:next.reason_code,action:next.action,
      outcome:next.outcome,lifecycle:next.snapshot.lifecycle}));
    const fresh = controller.lookupRecord(dir,'transaction',next.controller_result.details.transaction.idempotency_key);
    assert.notStrictEqual(fresh.idempotency_key,actualBegin.idempotency_key);
    assert.strictEqual(fresh.decomposition_verification.recovery_sha256,revised.record_sha256);
    assert.throws(()=>controller.complete(dir,{milestone:M,unit:'execute-task/T01',host_runtime:HOST,owner_token:input.owner_token,
      generation:fresh.lease_generation,result:{status:'succeeded'}},{prefsReader}),e=>e.code==='record-conflict','before bytes must refuse completion');
    fs.writeFileSync(other, 'after\n');
    assert.throws(()=>controller.complete(dir,{milestone:M,unit:'execute-task/T01',host_runtime:HOST,owner_token:input.owner_token,
      generation:fresh.lease_generation,result:{status:'succeeded'}},{prefsReader}),e=>e.code==='record-conflict','mixed source bytes must refuse completion');
    finish(next,'T01',3);
  } else {
    finish(parent,'T01',2);
  }
  assert.notStrictEqual(controller.select(dir,{milestone:M},{prefsReader}).reason,'decomposition-verification-required');
  fs.writeFileSync(path.join(dir,'src/t01.js'),'module.exports=99;\n');
  assert.notStrictEqual(controller.select(dir,{milestone:M},{prefsReader}).reason,'decomposition-verification-required','a later successor code change does not revoke genuine historical parent completion');
}

console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* best-effort cleanup of synthetic fixtures */ }
if (failed) process.exitCode = 1;
