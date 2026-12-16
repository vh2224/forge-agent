#!/usr/bin/env node
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const clock = require('./forge-milestone-time-clock');
const phase = require('./forge-phase-cost');
const time = require('./forge-milestone-time');
const delivery = require('./forge-delivery');
const controller = require('./forge-unit-controller');
const questions = require('./forge-pending-questions');
const fixture = require('./fixtures/milestone-time/clock-cases.json');
const BASE = Date.parse('2026-11-01T12:00:00.000Z'), M = 'M001';
const roots = [];
let count = 0;
const iso = ms => new Date(BASE + ms).toISOString();
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function test(name, fn) { fn(); count++; console.log('PASS ' + name); }
function root() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-clock-')); roots.push(dir); return dir; }
function write(cwd, ref, value) {
  const file = path.join(cwd, ref); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value) + '\n'); return file;
}
function contract() {
  return { schema_version: 1, milestone: M, clock_policy: { id: clock.CLOCK_POLICY.id, version: 1 },
    option: { id: 'balanced', options_sha256: 'a'.repeat(64), label: 'Entrega verificada' },
    activated_at: iso(0), preselection_started_at: iso(-4), ceiling_ms: 100,
    endpoint: { kind: 'verified-integrated-delivery', items: Object.fromEntries(time.ENDPOINT_ITEMS.map(k => [k, 'pending'])) },
    allocation: null, linked_task: null, chain_forecast: null,
    decision: { reference: 'fixture-only', question: { identity_sha256: 'b'.repeat(64), id: 'q1' },
      answer: 'option:balanced', source: 'user-text', resolved_at: iso(0), request_sha256: 'c'.repeat(64) } };
}
function event(eventName, unit, at, extra = {}) {
  return { event: eventName, milestone: M, unit: unit.includes('/') ? unit : 'execute-task/' + unit,
    host_runtime: 'codex', action: eventName === 'unit-began' ? 'begin' : 'complete', ts: iso(at), ...extra };
}
function inputOf(data) {
  const rows = [], journal = [];
  for (const [unit, start, end] of data.units || []) {
    rows.push(event('unit-began', unit, start)); if (end !== null) rows.push(event('unit-transition', unit, end));
  }
  for (const [first, second, end] of data.ambiguous || []) rows.push(event('unit-began', 'T90', first),
    event('unit-began', 'T90', second), event('unit-transition', 'T90', end));
  for (const [unit, at] of data.pauses || []) {
    const existing = rows.find(r => r.unit === 'execute-task/' + unit && r.ts === iso(at) && r.event === 'unit-transition');
    if (existing) existing.action = 'pause'; else rows.push(event('unit-transition', unit, at, { action: 'pause' }));
  }
  for (const [at, session, boundary] of data.presence || []) journal.push({ type: 'presence', at: iso(at), boundary,
    session_sha256: session === null ? null : hash(session) });
  for (const [index, [kind, start, end, sourceKind, ref]] of (data.waits || []).entries()) {
    const record = { type: 'wait-start', at: iso(start), class: kind, wait_id: 'wait-' + index, source: { kind: sourceKind, ref } };
    journal.push(record); if (end !== null) journal.push({ ...record, type: 'wait-end', at: iso(end) });
  }
  rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)); journal.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const bytes = Buffer.from(rows.map(JSON.stringify).join('\n') + (rows.length ? '\n' : ''));
  return { contract: contract(), now: BASE + data.now_ms, events: phase.analyzeEventIntervals(bytes), journal, pending: data.pending || [], rows };
}
function setup(data = { now_ms: 12 }) {
  const cwd = root(), input = inputOf(data);
  write(cwd, '.gsd/forge/time/M001/contract.json', input.contract);
  if (input.journal.length) write(cwd, '.gsd/forge/time/M001/journal.jsonl', input.journal.map(JSON.stringify).join('\n') + '\n');
  if (input.rows.length) write(cwd, '.gsd/milestones/M001/M001-events.jsonl', input.rows.map(JSON.stringify).join('\n') + '\n');
  return { cwd, milestone: M, now: input.now, input };
}
function snapshot(cwd) {
  const result = {};
  function visit(dir) { for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name), stat = fs.lstatSync(file), ref = path.relative(cwd, file);
    result[ref] = [stat.mtimeMs, stat.isFile() ? hash(fs.readFileSync(file)) : stat.isSymbolicLink() ? fs.readlinkSync(file) : 'directory'];
    if (stat.isDirectory() && !stat.isSymbolicLink()) visit(file);
  } }
  visit(cwd); return result;
}
// Explicit filesystem seam for pure fixtures. Production uses forge-vcs.hashPath
// (including Git's configured clean normalization), never this fixture helper.
function fixtureCurrentHash(cwd, relative) {
  const bytes = fs.readFileSync(path.join(cwd, relative));
  return { ok: true, hash: crypto.createHash('sha1').update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex') };
}
function deliveredFixture({ sources = ['scripts/result.js'], dirtyMetadata = [], sourceContents = {} } = {}) {
  const f = setup(), cwd = f.cwd;
  const source = write(cwd, 'scripts/result.js', 'module.exports = 1;\n');
  for (const relative of sources.filter(p => p !== 'scripts/result.js')) write(cwd, relative, sourceContents[relative] ?? 'module.exports = 1;\n');
  const planRef = '.gsd/milestones/M001/slices/S01/S01-PLAN.md';
  let plan = '---\nid: S01\nwrites:\n  - scripts/result.js\nmust_haves:\n  truths:\n    - observable fixture behavior\n  artifacts:\n    - path: scripts/result.js\n      provides: result\n      min_lines: 1\n  key_links: []\nexpected_output:\n  - scripts/result.js\n---\n';
  plan = plan.replace('writes:\n  - scripts/result.js', 'writes:\n' + sources.map(p => '  - ' + p).join('\n'));
  write(cwd, planRef, plan);
  const unit = { type: 'slice', id: 'S01', milestone: M };
  const contents = fs.readFileSync(source), blob = crypto.createHash('sha1').update(Buffer.from(`blob ${contents.length}\0`)).update(contents).digest('hex');
  const envelope = { schema_version: 1, kind: 'verification', unit, plan_fingerprint: hash(plan), code_dir: cwd,
    revision: 'fixture-revision', workspace: [...sources.map(p => ({ path: p, hash: p === 'scripts/result.js' ? blob : fixtureCurrentHash(cwd, p).hash })), ...dirtyMetadata], environment: 'hermetic-fixture', captured_at: iso(1),
    result: { passed: true, checks: [{ command: 'fixture-observable-result', exit_code: 0 }] } };
  const envelopeRef = '.gsd/milestones/M001/slices/S01/verify.json'; write(cwd, envelopeRef, envelope);
  const input = { schema_version: 1, unit, plan: planRef, plan_fingerprint: hash(plan), bindings: [
    { criterion: { kind: 'truth', index: 0 }, aspect: 'default', coverage: 'behavioral', source: { kind: 'verification', path: envelopeRef, check_index: 0 } },
    { criterion: { kind: 'artifact', index: 0 }, aspect: 'declared-property', coverage: 'structural', source: { kind: 'verification', path: envelopeRef, check_index: 0 } },
  ] };
  const deliveryRef = '.gsd/milestones/M001/slices/S01/S01-DELIVERY.json';
  write(cwd, deliveryRef.replace('-DELIVERY.json', '-DELIVERY-INPUT.json'), input);
  const projection = delivery.buildDelivery(input, { ownerRoot: cwd, codeDir: cwd });
  assert(projection.criteria.every(c => c.status === 'verificado'), JSON.stringify(projection.diagnostics));
  write(cwd, deliveryRef, projection);
  require('./forge-state').write(cwd, { milestone: M, kind: 'milestone', phase: 'complete-slice', active_slice: 'S01', active_task: '—', next_action: 'complete', auto_mode: 'on' });
  const request = { milestone: M, slice: 'S01', unit: 'complete-slice/S01', host_runtime: 'codex', owner_token: 'fixture-owner', session: 'fixture' };
  const options = { now: () => BASE + 1, prefsReader: () => ({ ok: true, prefs: {} }), inventoryReader: () => ({ slices: [{ id: 'S01', tasks: [] }] }) };
  const begun = controller.begin(cwd, { ...request, idempotency_key: 'fixture-begin' }, options);
  const completed = controller.complete(cwd, { ...request, generation: begun.generation, idempotency_key: 'fixture-complete', result: { status: 'succeeded' } }, options);
  assert.equal(completed.transaction.phase, 'committed');
  return { ...f, deliveryRef, envelopeRef, envelope, projection, deliveryInput: input, source, planRef, currentHashReader: fixtureCurrentHash };
}
// Real Git plus canonical verification envelopes, delivery projections and
// controller completions. A and B intentionally own the same source in sequence.
function overlapFixture() {
  const cwd = fs.realpathSync.native(root()), git = args => require('./forge-git-process').git(cwd, args);
  git(['init', '--quiet']);
  write(cwd, '.gitignore', '.gsd/\n');
  write(cwd, 'scripts/result.js', 'module.exports = 1;\n');
  write(cwd, 'scripts/check.js', "require('assert/strict').equal(require('./result'), Number(process.argv[2])); console.log('PASS overlap-source-behavior');\n");
  git(['add', '.']);
  const commit = message => git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', message]);
  commit('initial fixture');
  const dir = '.gsd/milestones/M001/slices/S01', children = [], envelopes = [];
  const inventoryReader = () => ({ slices: [{ id: 'S01', tasks: [{ id: 'T01' }, { id: 'T02' }] }] });
  const finish = (unit, slice, at) => {
    require('./forge-state').write(cwd, { milestone: M, kind: 'milestone', phase: unit.split('/')[0],
      active_slice: slice, active_task: unit.startsWith('execute-task/') ? unit.split('/')[1] : '—', next_action: 'complete', auto_mode: 'on' });
    const request = { milestone: M, slice, unit, host_runtime: 'codex', owner_token: 'fixture-owner' };
    const opts = { now: () => at, prefsReader: () => ({ ok: true, prefs: {} }), inventoryReader };
    const begin = controller.begin(cwd, { ...request, idempotency_key: unit + ':begin' }, opts);
    const completed = controller.complete(cwd, { ...request, generation: begin.generation,
      idempotency_key: unit + ':complete', result: { status: 'succeeded' } }, opts);
    assert.equal(completed.transaction.phase, 'committed');
  };
  for (const [index, id] of ['T01', 'T02'].entries()) {
    if (index) { write(cwd, 'scripts/result.js', 'module.exports = 2;\n'); commitAfterSource(); }
    const unit = { type: 'task', id, slice: 'S01', milestone: M }, base = `${dir}/tasks/${id}/${id}`;
    const plan = `---\nid: ${id}\nwrites: [scripts/result.js]\nmust_haves:\n  truths: [observed overlapping source behavior]\n  artifacts: []\n  key_links: []\nverify:\n  - node scripts/check.js ${index + 1}\n---\n`;
    write(cwd, base + '-PLAN.md', plan);
    const contract = require('./forge-code-roots').singleContract(cwd, cwd);
    const gate = require('./forge-verify').runRootVerification(contract, { unit, planFingerprint: hash(plan),
      taskPlanVerify: `node scripts/check.js ${index + 1}`, commandTimeoutMs: 10000 });
    assert.equal(gate.passed, true, JSON.stringify(gate));
    const envelope = gate.roots[0], envelopeRef = base + '-VERIFY-ENVELOPE.json';
    assert.equal(path.resolve(envelope.code_dir), path.resolve(cwd), 'canonical capture physical root');
    assert.match(envelope.revision, /^[a-f0-9]{40}$/); assert(Array.isArray(envelope.workspace));
    write(cwd, envelopeRef, envelope); envelopes.push({ envelopeRef, envelope });
    const input = { schema_version: 1, unit, plan: base + '-PLAN.md', plan_fingerprint: hash(plan), bindings: [
      { criterion: { kind: 'truth', index: 0 }, aspect: 'default', coverage: 'behavioral',
        source: { kind: 'verification', path: envelopeRef, check_index: 0 } } ] };
    write(cwd, base + '-DELIVERY-INPUT.json', input);
    const projected = delivery.buildDelivery(input, { ownerRoot: cwd, codeDir: cwd });
    assert(projected.criteria.every(row => row.status === 'verificado'));
    write(cwd, base + '-DELIVERY.json', projected);
    children.push({ unit, delivery: base + '-DELIVERY.json' });
    finish('execute-task/' + id, 'S01', Date.now() + 1);
  }
  function commitAfterSource() { git(['add', 'scripts/result.js']); commit('authorized later task changes shared source'); }
  const unit = { type: 'slice', id: 'S01', milestone: M }, planRef = dir + '/S01-PLAN.md';
  const plan = '# Historical complete-slice\n- [x] T01: First verified child\n- [x] T02: Later verified overlapping child\n';
  write(cwd, planRef, plan);
  const input = { schema_version: 1, unit, plan: planRef, plan_fingerprint: hash(plan), expected_children: children, bindings: [] };
  const deliveryRef = dir + '/S01-DELIVERY.json';
  write(cwd, dir + '/S01-DELIVERY-INPUT.json', input);
  const projected = delivery.buildDelivery(input, { ownerRoot: cwd, codeDir: cwd });
  assert(projected.criteria.every(row => row.status === 'verificado'));
  write(cwd, deliveryRef, projected);
  const completedAt = Date.now() + 2; finish('complete-slice/S01', 'S01', completedAt);
  const c = contract(), roadmap = '# Overlap roadmap\n';
  c.activated_at = new Date(completedAt - 1000).toISOString(); c.preselection_started_at = c.activated_at; c.ceiling_ms = 10000;
  c.allocation = { roadmap_sha256: hash(roadmap), items: [{ id: 's1', kind: 'slice', slice: 'S01', ms: 2000 }, { id: 's2', kind: 'slice', slice: 'S02', ms: 2000 }] };
  write(cwd, '.gsd/forge/time/M001/contract.json', c); write(cwd, '.gsd/milestones/M001/M001-ROADMAP.md', roadmap);
  return { cwd, milestone: M, now: completedAt + 10, planRef, deliveryRef, input, children, envelopes };
}
try {
  test('declared-artifact-files-substantive-and-fixture-inputs', () => {
    for (const [file, lines] of [['forge-phase-cost.js', 130], ['forge-phase-cost.test.js', 95],
      ['forge-milestone-time-clock.js', 220], ['forge-milestone-time-clock.test.js', 180], ['fixtures/milestone-time/clock-cases.json', 60]]) {
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
      assert(source.split('\n').length >= lines, file);
      if (!file.endsWith('.test.js')) assert(!/\b(?:TODO|TBD|FIXME)\b/.test(source), file);
    }
    assert.equal(fixture.schema_version, 1); assert(fixture.cases.length >= 8);
    assert.equal(fixture.provenance.renamed_from, 'effort'); assert(fixture.cases.every(row => !Object.hasOwn(row.expect, 'effort')));
    assert(fixture.cases.every(row => row.name && row.input && row.expect));
  });
  test('policy-exports-purity-and-no-implicit-clock', () => {
    for (const name of ['CLOCK_POLICY', 'FORECAST_POLICY', 'computeClock', 'readClock', 'readDeliveries', 'computeForecast', 'readForecast', 'main']) assert(clock[name]);
    assert.equal(clock.CLOCK_POLICY.version, 1); assert.equal(clock.FORECAST_POLICY.version, 1);
    assert.deepEqual(clock.CLOCK_POLICY.priority, ['unit-work', 'owner-session', 'human-wait', 'pause', 'ci-wait', 'external-wait', 'unknown']);
    const input = inputOf(fixture.cases[0].input), before = JSON.stringify(input), saved = Date.now;
    try { Date.now = () => { throw Error('implicit time'); }; assert.equal(clock.computeClock(input).status, 'measured');
      assert.equal(clock.computeForecast({ contract: input.contract }).reason, 'allocation-missing'); }
    finally { Date.now = saved; }
    assert.equal(JSON.stringify(input), before); assert.equal(clock.computeClock({ ...input, now: undefined }).reason, 'clock-now-invalid');
  });
  for (const row of fixture.cases) test('clock-fixture-' + row.name, () => {
    const input = inputOf(row.input), result = clock.computeClock(input), expected = row.expect;
    assert.equal(result.status, 'measured', JSON.stringify(result));
    assert.equal(result.elapsed.since_activation_ms, expected.elapsed); assert.equal(result.elapsed.preselection_ms, 4);
    assert.equal(result.consumption.consumed_ms, expected.consumed); assert.equal(result.consumption.unknown_ms, expected.unknown);
    // Pre-release `effort` expectations were controller unit sums, not worker time.
    assert.equal(result.effort.unit_interval_sum_ms, expected.unit_interval_sum); assert.equal(result.effort.open_units, expected.open || 0);
    assert.equal(result.effort.basis, 'controller-unit-intervals'); assert(!Object.hasOwn(result.effort, 'worker_ms'));
    assert.equal(result.effort.ambiguous_units, expected.ambiguous || 0);
    assert.equal(result.effort.unit_complete, !expected.open && !expected.ambiguous);
    assert.equal(result.effort.worker.status, 'unknown'); assert.equal(result.effort.worker.worker_ms, null);
    assert.equal(result.effort.worker.observed_worker_ms, null);
    if (expected.gap_reason) assert(result.gaps.some(g => g.reason === expected.gap_reason));
    if (expected.wait) assert.equal(result.waits[expected.wait[0]], expected.wait[1]);
    assert.equal(Object.values(result.consumption.by_class).reduce((a, b) => a + b, 0), expected.elapsed);
    assert.equal(result.consumption.consumed_ms, result.consumption.by_class['unit-work'] + result.consumption.by_class['owner-session'] + result.consumption.unknown_ms);
  });
  test('recompute-child-process-identical-after-compaction-and-readonly-sources', () => {
    for (const row of fixture.cases) {
      const f = setup(row.input), before = snapshot(f.cwd), local = clock.readClock(f);
      // Pure pending sources in fixtures are intentionally not forged into real
      // question state; only readClock can confirm a live persisted question.
      const child = spawnSync(process.execPath, ['-e', 'const c=require(process.argv[1]);const o=JSON.parse(process.argv[2]);process.stdout.write(JSON.stringify(c.readClock(o)));',
        require.resolve('./forge-milestone-time-clock'), JSON.stringify({ cwd: f.cwd, milestone: M, now: f.now })], { encoding: 'utf8', timeout: 10000 });
      assert.equal(child.status, 0, child.stderr); assert.deepEqual(JSON.parse(child.stdout), local);
      assert.deepEqual(snapshot(f.cwd), before); assert.equal(local.status, 'measured');
      assert(local.sources.some(s => s.status === 'nested-not-counted' && s.path === '.gsd/forge/events.jsonl'));
      assert(local.sources.some(s => s.status === 'nested-not-counted' && s.path === '.gsd/forge/receipts'));
      assert(!JSON.stringify(local).includes(f.cwd));
    }
  });
  test('human-wait-canonical-continuation-matching-scope-and-missing-end', () => {
    const f = setup(), opened = questions.openQuestions({ cwd: f.cwd, unit: 'milestone-time/M001', milestone: M,
      decision_set: 'milestone-time-clock-fixture', questions: [{ id: 'choice', question: 'Escolha?' }] });
    const wait = { type: 'wait-start', wait_id: 'w1', class: 'human', at: iso(3), source: { kind: 'pending-question', ref: opened.identity_sha256 + ':choice' } };
    write(f.cwd, '.gsd/forge/time/M001/journal.jsonl', JSON.stringify(wait) + '\n');
    const before = snapshot(f.cwd), pending = clock.readClock(f);
    assert.equal(pending.waits['human-wait'], 9); assert.equal(pending.consumption.consumed_ms, 3);
    assert.deepEqual(snapshot(f.cwd), before);
    questions.answer({ cwd: f.cwd, identity: opened.identity_sha256, answers: [{ id: 'choice', answer: 'respondido', source: 'user-text' }] });
    const answered = clock.readClock(f); assert.equal(answered.consumption.unknown_ms, 12); assert(answered.gaps.some(g => g.reason === 'wait-end-missing'));
    const foreign = questions.openQuestions({ cwd: f.cwd, unit: 'milestone-time/M002', milestone: 'M002', decision_set: 'milestone-time-clock-fixture', questions: [{ id: 'choice', question: 'Outra?' }] });
    wait.source.ref = foreign.identity_sha256 + ':choice'; write(f.cwd, '.gsd/forge/time/M001/journal.jsonl', JSON.stringify(wait) + '\n');
    assert.equal(clock.readClock(f).consumption.unknown_ms, 12);
  });
  test('source-absent-zero-invalid-corrupt-conflicting-and-limit-unknown-without-partial-numbers', () => {
    const absent = { cwd: root(), milestone: M, now: BASE + 12 }; assert.equal(clock.readClock(absent).status, 'no-contract');
    const f = setup(), empty = clock.readClock(f); assert.equal(empty.status, 'measured');
    assert(empty.sources.some(s => s.status === 'absent' && s.path.endsWith('events.jsonl')));
    const eventRef = '.gsd/milestones/M001/M001-events.jsonl'; write(f.cwd, eventRef, '');
    assert(clock.readClock(f).sources.some(s => s.status === 'valid' && s.records === 0 && s.path.endsWith('events.jsonl')));
    for (const [contents, reason] of [['{', 'phase-cost-json-invalid'], [Buffer.alloc(phase.MAX_BYTES + 1), 'clock-source-limit'],
      [[event('unit-began', 'T01', 0, { idempotency_key: 'x' }), event('unit-began', 'T01', 1, { idempotency_key: 'x' })].map(JSON.stringify).join('\n'), 'phase-cost-conflicting-id'],
      [JSON.stringify(event('unit-transition', 'T01', 0, { milestone: 'M002' })), 'clock-event-milestone-mismatch'],
      [JSON.stringify(event('unit-began', 'T01', 0, { ts: 'invalid' })), 'phase-cost-lifecycle-invalid']]) {
      write(f.cwd, eventRef, contents); const result = clock.readClock(f);
      assert.equal(result.status, 'unknown'); assert.equal(result.reason, reason); assert.equal(result.consumption, undefined);
    }
    write(f.cwd, eventRef, ''); write(f.cwd, '.gsd/forge/time/M001/journal.jsonl', '{}\n');
    assert.equal(clock.readClock(f).reason, 'time-journal-record-invalid');
    write(f.cwd, '.gsd/forge/time/M001/journal.jsonl', ''); write(f.cwd, '.gsd/forge/time/M001/contract.json', '{}');
    assert.equal(clock.readClock(f).status, 'unknown');
    const malformed = { ...contract(), milestone: 'M002' }; write(f.cwd, '.gsd/forge/time/M001/contract.json', malformed);
    assert.equal(clock.readClock(f).reason, 'time-contract-milestone-mismatch');
    assert.equal(clock.readClock({ ...f, milestone: '../outside' }).status, 'unknown');
    const unreadable = setup({ now_ms: 12, units: [['T01', 0, 7]] }), originalOpen = fs.openSync;
    try {
      fs.openSync = function(file, ...args) { if (String(file).endsWith('M001-events.jsonl')) throw Object.assign(Error('fixture-denied'), { code: 'EACCES' }); return originalOpen.call(this, file, ...args); };
      const result = clock.readClock(unreadable); assert.equal(result.reason, 'clock-source-unreadable'); assert.equal(result.consumption, undefined);
    } finally { fs.openSync = originalOpen; }
    const linkRoot = root(), target = setup(); fs.mkdirSync(path.join(linkRoot, '.gsd'), { recursive: true });
    // Directory junctions are available to ordinary Windows users too.
    fs.symlinkSync(path.join(target.cwd, '.gsd/forge'), path.join(linkRoot, '.gsd/forge'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(clock.readClock({ ...f, cwd: linkRoot }).status, 'unknown');
  });
  test('forecast-v1-all-classes-no-double-unknown-and-no-duration-constant', () => {
    const c = contract(), measured = { status: 'measured', consumption: { consumed_ms: 12, unknown_ms: 5 } };
    const proven = { status: 'observed', proven: [{ slice: 'S01' }] }, none = { status: 'observed', proven: [] };
    const forecast = (ceiling, consumed = 12) => clock.computeForecast({ contract: { ...c, ceiling_ms: ceiling }, clock: { ...measured, consumption: { consumed_ms: consumed, unknown_ms: 5 } }, deliveries: proven });
    assert.equal(forecast(100).reason, 'allocation-missing');
    c.allocation = { roadmap_sha256: 'd'.repeat(64), items: [{ id: 'prep', kind: 'preparation', ms: 2 }, { id: 's1', kind: 'slice', slice: 'S01', ms: 4 }, { id: 's2', kind: 'slice', slice: 'S02', ms: 10 }] };
    let result = forecast(40); assert.equal(result.status, 'fits'); assert.equal(result.burn_ratio, 2); assert.equal(result.remaining_ms, 28);
    assert.deepEqual(result.projection, { low_ms: 10, high_ms: 20 });
    assert.equal(forecast(27).status, 'at-risk'); assert.equal(forecast(21).status, 'exceeds');
    assert.equal(forecast(32).status, 'fits'); assert.equal(forecast(22).status, 'at-risk');
    result = forecast(100, 3); assert.equal(result.burn_ratio, 0.5); assert.deepEqual(result.projection, { low_ms: 5, high_ms: 10 });
    assert.equal(clock.computeForecast({ contract: c, clock: measured, deliveries: none }).reason, 'no-proven-delivery');
    assert.equal(clock.computeForecast({ contract: { ...c, ceiling_ms: 20 }, clock: measured, deliveries: none }).status, 'exceeds');
    assert.equal(clock.computeForecast({ contract: c, clock: { status: 'unknown' }, deliveries: proven }).reason, 'clock-unknown');
    assert.equal(clock.computeForecast({ contract: c, clock: measured, deliveries: { status: 'unknown' } }).reason, 'deliveries-unknown');
    assert.equal(forecast(10).status, 'exceeds');
  });
  test('delivery-large-workspace-metadata-small-declared-scope-and-replay', () => {
    const sources = ['scripts/result.js', ...Array.from({ length: 4 }, (_, i) => `scripts/scoped-${i}.js`)];
    const metadata = Array.from({ length: 755 }, (_, i) => ({ path: `preexisting/deleted-${i}.txt`, hash: null }));
    const f = deliveredFixture({ sources, dirtyMetadata: metadata }), options = { ...f, slices: ['S01'] };
    assert.equal(f.envelope.workspace.length, 760);
    const originalPlan = fs.readFileSync(path.join(f.cwd, f.planRef), 'utf8');
    const envelopeBytes = fs.readFileSync(path.join(f.cwd, f.envelopeRef)), before = snapshot(f.cwd);
    for (const read of [clock.readDeliveries, clock.readHistoricalDeliveries, clock.readDeliveries]) {
      const result = read(options); assert.equal(result.proven.length, 1, JSON.stringify(result));
      const capture = result.proven[0].captures[0];
      assert.equal(capture.workspace.length, 5); assert.equal(capture.source_bindings.length, 5);
      assert.deepEqual(capture.source_bindings.map(row => row.path).sort(), sources.slice().sort());
      assert.equal(capture.sha256, hash(envelopeBytes));
    }
    assert(fs.readFileSync(path.join(f.cwd, f.envelopeRef)).equals(envelopeBytes));
    assert.deepEqual(snapshot(f.cwd), before, 'ordinary and replay readers never rewrite retained evidence');
    const publish = (envelope, plan = originalPlan) => {
      write(f.cwd, f.planRef, plan);
      const input = { ...f.deliveryInput, plan_fingerprint: hash(plan) };
      write(f.cwd, f.envelopeRef, { ...envelope, plan_fingerprint: hash(plan) });
      write(f.cwd, f.deliveryRef.replace('-DELIVERY.json', '-DELIVERY-INPUT.json'), input);
      write(f.cwd, f.deliveryRef, delivery.buildDelivery(input, { ownerRoot: f.cwd, codeDir: f.cwd }));
    };
    for (const [envelope, reason] of [
      [{ ...f.envelope, workspace: [...f.envelope.workspace, metadata[0]] }, 'delivery-workspace-conflicting-path'],
      [{ ...f.envelope, workspace: [...f.envelope.workspace, f.envelope.workspace[0]] }, 'delivery-workspace-conflicting-path'],
      [{ ...f.envelope, workspace: [...f.envelope.workspace, { path: '../escape', hash: null }] }, 'clock-path-invalid'],
      [{ ...f.envelope, workspace: f.envelope.workspace.map(row => row.path === sources[0] ? { ...row, hash: 'bad' } : row) }, 'delivery-current-source-binding-missing'],
      [{ ...f.envelope, captured_at: iso(2) }, 'delivery-capture-time-invalid'],
      [{ ...f.envelope, workspace: Array.from({ length: 65537 }, () => ({ path: 'x' })) }, 'delivery-current-source-binding-missing'],
    ]) {
      publish(envelope); const result = clock.readHistoricalDeliveries(options);
      assert.equal(result.proven.length, 0); assert.equal(result.unproven[0].reason, reason);
    }
    publish({ ...f.envelope, padding: 'x'.repeat(1024 * 1024) });
    assert.equal(clock.readHistoricalDeliveries(options).unproven[0].reason, 'clock-source-limit');
    const tooMany = Array.from({ length: 257 }, (_, i) => `scripts/declared-${i}.js`);
    const widePlan = originalPlan.replace('writes:\n' + sources.map(p => '  - ' + p).join('\n'),
      'writes:\n' + tooMany.map(p => '  - ' + p).join('\n'));
    assert.notEqual(widePlan, originalPlan); publish(f.envelope, widePlan);
    assert.equal(clock.readHistoricalDeliveries(options).unproven[0].reason, 'delivery-current-source-binding-missing');
    publish({ ...f.envelope, workspace: f.envelope.workspace.filter(row => sources.includes(row.path)) });
    assert.equal(clock.readDeliveries(options).proven.length, 1, 'old small envelopes retain their behavior');
    publish(f.envelope); const original = fs.readFileSync(f.source); write(f.cwd, sources[0], 'module.exports = 99;\n');
    assert.equal(clock.readDeliveries(options).unproven[0].reason, 'delivery-current-source-changed');
    assert.equal(clock.readHistoricalDeliveries(options).proven.length, 1, 'historical evidence never claims current acceptance');
    fs.writeFileSync(f.source, original); publish({ ...f.envelope, code_dir: root() });
    assert.equal(clock.readHistoricalDeliveries(options).proven.length, 0, 'foreign physical root remains refused');
  });
  test('canonical-delivery-revalidation-committed-completion-and-current-sources', () => {
    const f = deliveredFixture(), before = snapshot(f.cwd), result = clock.readDeliveries({ ...f, slices: ['S01'] });
    assert.deepEqual(result.unproven, [], JSON.stringify(result)); assert.equal(result.proven.length, 1);
    assert.deepEqual(snapshot(f.cwd), before);
  });
  test('isolated-code-dir-delivery-resolves-retained-physical-root-for-ordinary-owner-only-readers', () => {
    const f = setup(), owner = f.cwd, code = fs.realpathSync.native(root()), git = args => require('./forge-git-process').git(code, args);
    git(['init', '--quiet']);
    const source = write(code, 'scripts/result.js', 'module.exports = 1;\n');
    const planRef = '.gsd/milestones/M001/slices/S01/S01-PLAN.md';
    const plan = '---\nid: S01\nwrites:\n  - scripts/result.js\nmust_haves:\n  truths:\n    - observable isolated behavior\n  artifacts: []\n  key_links: []\n---\n';
    write(owner, planRef, plan);
    const unit = { type: 'slice', id: 'S01', milestone: M }, contents = fs.readFileSync(source);
    const blob = crypto.createHash('sha1').update(Buffer.from(`blob ${contents.length}\0`)).update(contents).digest('hex');
    const envelope = { schema_version: 1, kind: 'verification', unit, plan_fingerprint: hash(plan), code_dir: code,
      revision: 'fixture-revision', workspace: [{ path: 'scripts/result.js', hash: blob }], environment: 'hermetic-fixture', captured_at: iso(1),
      result: { passed: true, checks: [{ command: 'fixture-observable-result', exit_code: 0 }] } };
    const envelopeRef = '.gsd/milestones/M001/slices/S01/verify.json'; write(owner, envelopeRef, envelope);
    const input = { schema_version: 1, unit, plan: planRef, plan_fingerprint: hash(plan), bindings: [
      { criterion: { kind: 'truth', index: 0 }, aspect: 'default', coverage: 'behavioral', source: { kind: 'verification', path: envelopeRef, check_index: 0 } } ] };
    const deliveryRef = '.gsd/milestones/M001/slices/S01/S01-DELIVERY.json';
    write(owner, deliveryRef.replace('-DELIVERY.json', '-DELIVERY-INPUT.json'), input);
    const projection = delivery.buildDelivery(input, { ownerRoot: owner, codeDir: code });
    assert(projection.criteria.every(c => c.status === 'verificado'), JSON.stringify(projection.diagnostics)); write(owner, deliveryRef, projection);
    require('./forge-state').write(owner, { milestone: M, kind: 'milestone', phase: 'complete-slice', active_slice: 'S01', active_task: '—', next_action: 'complete', auto_mode: 'on' });
    const request = { milestone: M, slice: 'S01', unit: 'complete-slice/S01', host_runtime: 'codex', owner_token: 'fixture-owner', session: 'fixture' };
    const opts = { now: () => BASE + 1, prefsReader: () => ({ ok: true, prefs: {} }), inventoryReader: () => ({ slices: [{ id: 'S01', tasks: [] }] }) };
    const begun = controller.begin(owner, { ...request, idempotency_key: 'isolated-begin' }, opts);
    assert.equal(controller.complete(owner, { ...request, generation: begun.generation, idempotency_key: 'isolated-complete', result: { status: 'succeeded' } }, opts).transaction.phase, 'committed');
    assert(!fs.existsSync(path.join(owner, 'scripts')), 'no duplicate worker tree under the owner');
    const ordinary = { cwd: owner, milestone: M, now: f.now, slices: ['S01'] };
    const historical = clock.readHistoricalDeliveries(ordinary);
    assert.equal(historical.proven.length, 1, JSON.stringify(historical)); assert.equal(historical.proof_kind, 'historical-delivery');
    assert.equal(historical.proven[0].captures?.[0]?.source_bindings?.[0]?.hash ?? blob, blob);
    assert.equal(clock.readDeliveries({ ...ordinary, currentHashReader: fixtureCurrentHash }).proven.length, 1, 'strict current binding uses the retained root');
    write(code, 'scripts/result.js', 'module.exports = 2;\n');
    assert.equal(clock.readDeliveries({ ...ordinary, currentHashReader: fixtureCurrentHash }).unproven[0].reason, 'delivery-current-source-changed');
    assert.equal(clock.readHistoricalDeliveries(ordinary).proven.length, 1, 'historical proof survives later drift');
    assert.equal(clock.readForecast({ cwd: owner, milestone: M, now: f.now }).deliveries?.[0]?.proof_kind ?? 'historical-delivery', 'historical-delivery');
    write(code, 'scripts/result.js', 'module.exports = 1;\n');
    write(owner, envelopeRef, { ...envelope, code_dir: root() });
    assert.equal(clock.readHistoricalDeliveries(ordinary).proven.length, 0, 'a non-checkout root is refused');
    write(owner, envelopeRef, envelope);
    assert.equal(clock.readHistoricalDeliveries(ordinary).proven.length, 1);
    assert.deepEqual(Object.keys(snapshot(owner)).filter(k => k.startsWith('scripts')), [], 'readers never create a worker tree under the owner');
  });
  test('historical-overlap-real-git-canonical-children-forecast-without-current-acceptance', () => {
    const f = overlapFixture(), before = snapshot(f.cwd);
    const historical = clock.readHistoricalDeliveries(f), strict = clock.readDeliveries(f);
    assert.equal(historical.proof_kind, 'historical-delivery'); assert.equal(historical.proven.length, 1, JSON.stringify(historical));
    assert.equal(historical.proven[0].coverage.status, 'complete'); assert.equal(historical.proven[0].coverage.units, 3);
    assert.equal(historical.proven[0].coverage.captures, 2); assert.equal(historical.proven[0].coverage.criteria, 2);
    assert.equal(strict.proven.length, 0); assert.equal(strict.current_source_conformity, 'changed');
    assert.equal(strict.unproven[0].reason, 'delivery-current-source-changed');
    assert.deepEqual(clock.readDeliveries({ ...f, proofMode: 'current-source-strict' }), strict);
    assert.equal(historical.current_source_conformity, 'not-evaluated');
    assert.equal(historical.current_integrated_acceptance, 'not-evaluated');
    const captures = historical.proven[0].captures;
    assert(captures.every(row => row.captured_at && row.revision && row.sha256.length === 64 && row.source_bindings.length === 1));
    assert.notEqual(captures[0].revision, captures[1].revision);
    assert(historical.limitations.includes('workspace-and-capture-time-are-recorded-metadata-not-fully-bound-by-delivery-fingerprint'));
    const forecast = clock.readForecast(f); assert.equal(forecast.reason, 'evidence-based-projection');
    assert.deepEqual(forecast.deliveries.map(row => row.slice), ['S01']); assert.deepEqual(forecast.pending.map(row => row.slice), ['S02']);
    assert.equal(forecast.deliveries[0].proof_kind, 'historical-delivery'); assert.equal(forecast.status, 'fits');
    assert(!JSON.stringify(historical).includes(f.cwd)); assert.deepEqual(snapshot(f.cwd), before);
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require(process.argv[1]).readHistoricalDeliveries(JSON.parse(process.argv[2]))));',
      require.resolve('./forge-milestone-time-clock'), JSON.stringify({ cwd: f.cwd, milestone: M, now: f.now })], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr); assert.deepEqual(JSON.parse(child.stdout), historical);
    assert.deepEqual(snapshot(f.cwd), before);
    const consumption = clock.readClock(f).consumption;
    fs.unlinkSync(path.join(f.cwd, 'scripts/result.js'));
    assert.equal(clock.readHistoricalDeliveries(f).proven.length, 1, 'historical capture does not read current child sources');
    assert.deepEqual(clock.readClock(f).consumption, consumption);
  });
  test('historical-proof-rejects-unknown-mode-and-immutable-history-tampering', () => {
    const f = overlapFixture(), read = () => clock.readHistoricalDeliveries(f);
    assert.equal(clock.readDeliveries({ ...f, proofMode: 'approved' }).reason, 'delivery-proof-mode-invalid');
    assert.equal(clock.readDeliveries({ ...f, proofMode: 'approved' }).proven.length, 0);
    const mutations = [
      [f.envelopes[0].envelopeRef, value => ({ ...value, unit: { ...value.unit, milestone: 'M002' } })],
      [f.envelopes[0].envelopeRef, value => ({ ...value, result: { passed: false, checks: [{ command: 'changed-check', exitCode: 1 }] } })],
      [f.envelopes[0].envelopeRef, value => ({ ...value, captured_at: new Date(f.now + 1).toISOString() })],
      [f.children[0].delivery.replace('-DELIVERY.json', '-DELIVERY-INPUT.json'), value => ({ ...value, bindings: value.bindings.map(row => ({ ...row, source: { ...row.source, path: f.envelopes[1].envelopeRef } })) })],
      [f.deliveryRef.replace('-DELIVERY.json', '-DELIVERY-INPUT.json'), value => ({ ...value, expected_children: value.expected_children.slice(1) })],
    ];
    for (const [ref, mutate] of mutations) {
      const original = fs.readFileSync(path.join(f.cwd, ref));
      write(f.cwd, ref, mutate(JSON.parse(original))); assert.equal(read().proven.length, 0, ref);
      fs.writeFileSync(path.join(f.cwd, ref), original); assert.equal(read().proven.length, 1);
    }
    for (const ref of [f.planRef, f.children[0].delivery, f.envelopes[0].envelopeRef,
      path.relative(f.cwd, controller.transactionFile(f.cwd, 'complete-slice/S01:complete'))]) {
      const file = path.join(f.cwd, ref), original = fs.readFileSync(file);
      fs.unlinkSync(file); assert.equal(read().proven.length, 0, 'missing ' + ref);
      fs.writeFileSync(file, '{'); assert.equal(read().proven.length, 0, 'corrupt ' + ref);
      fs.writeFileSync(file, original); assert.equal(read().proven.length, 1);
    }
  });
  test('delivery-negatives-forged-pending-foreign-stale-corrupt-and-event-only', () => {
    const f = deliveredFixture(), read = () => clock.readDeliveries({ ...f, slices: ['S01'] });
    const deliveryFile = path.join(f.cwd, f.deliveryRef), original = fs.readFileSync(deliveryFile);
    for (const projection of [{ generated_by: 'forge-delivery', unit: f.projection.unit },
      delivery.finalizeOutput({ ...f.projection, unit: { ...f.projection.unit, milestone: 'M002' } }),
      delivery.finalizeOutput({ ...f.projection, criteria: f.projection.criteria.map(c => ({ ...c, status: 'verificado', pending: ['unbound'] })) })]) {
      write(f.cwd, f.deliveryRef, projection); assert.equal(read().proven.length, 0);
    }
    write(f.cwd, f.deliveryRef, original);
    const envelopeFile = path.join(f.cwd, f.envelopeRef), savedEnvelope = fs.readFileSync(envelopeFile);
    write(f.cwd, f.envelopeRef, { ...f.envelope, result: { passed: false, checks: [{ command: 'fixture-observable-result', exit_code: 1 }] } });
    assert.equal(read().proven.length, 0); write(f.cwd, f.envelopeRef, savedEnvelope);
    write(f.cwd, 'scripts/result.js', 'module.exports = 2;\n'); assert.equal(read().unproven[0].reason, 'delivery-current-source-changed');
    write(f.cwd, 'scripts/result.js', 'module.exports = 1;\n');
    write(f.cwd, f.envelopeRef, { ...f.envelope, workspace: [] });
    const changed = delivery.buildDelivery(f.deliveryInput, { ownerRoot: f.cwd, codeDir: f.cwd }); write(f.cwd, f.deliveryRef, changed);
    assert.equal(read().unproven[0].reason, 'delivery-current-source-binding-missing');
    write(f.cwd, f.envelopeRef, savedEnvelope); write(f.cwd, f.deliveryRef, original);
    const tx = controller.transactionFile(f.cwd, 'fixture-complete'), txOriginal = fs.readFileSync(tx);
    const raw = controller.lookupRecord(f.cwd, 'transaction', 'fixture-complete'); raw.phase = 'intent'; controller.writeAtomic(tx, raw);
    assert.equal(read().unproven[0].reason, 'delivery-completion-unproven');
    fs.writeFileSync(tx, txOriginal); const corrupt = JSON.parse(txOriginal); corrupt.phase = 'intent'; write(f.cwd, path.relative(f.cwd, tx), corrupt);
    assert.equal(read().proven.length, 0); fs.writeFileSync(tx, txOriginal);
    const boundary = controller.boundaryFile(f.cwd, 'complete-slice/S01'), savedBoundary = fs.readFileSync(boundary);
    fs.unlinkSync(boundary); assert.equal(read().proven.length, 1, 'committed transaction retains the historical boundary'); fs.writeFileSync(boundary, savedBoundary);
    const plan = fs.readFileSync(path.join(f.cwd, f.planRef)); write(f.cwd, f.planRef, plan.toString() + 'changed\n');
    assert.equal(read().proven.length, 0); write(f.cwd, f.planRef, plan);
    write(f.cwd, f.deliveryRef, Buffer.alloc(1024 * 1024 + 1)); assert.equal(read().proven.length, 0);
    write(f.cwd, f.deliveryRef, '{'); assert.equal(read().proven.length, 0);
  });
  test('record-candidate-seam-is-the-controller-addressing-and-refuses-other-kinds', () => {
    const f = setup();
    for (const kind of ['transaction', 'result']) {
      const candidates = controller.recordCandidatePaths(f.cwd, kind, 'fixture-complete');
      assert(Object.isFrozen(candidates)); assert.equal(candidates.length, 2);
      assert.equal(candidates[0], kind === 'transaction' ? controller.transactionFile(f.cwd, 'fixture-complete') : controller.resultFile(f.cwd, 'fixture-complete'));
      assert.throws(() => candidates.push('foreign'), TypeError);
      assert.deepEqual(controller.recordCandidatePaths(f.cwd, kind, 'fixture-complete'), candidates);
      assert.equal(controller.recordCandidatePaths(f.cwd, kind, 'x'.repeat(260)).length, 1);
      assert(candidates.length <= 2, 'structural prerequisite only, not an aggregate-guard exercise');
    }
    assert.equal(2 * 1024 * 1024, phase.MAX_BYTES);
    const legacy = controller.recordCandidatePaths(f.cwd, 'transaction', 'fixture-complete')[1];
    write(f.cwd, path.relative(f.cwd, legacy), {});
    assert.equal(controller.transactionFile(f.cwd, 'fixture-complete'), legacy);
    for (const args of [[f.cwd, 'boundary', 'key'], [f.cwd, 'other', 'key'], [f.cwd, 'transaction', 1],
      ['', 'transaction', 'key'], [f.cwd, 'result', '']]) {
      assert.throws(() => controller.recordCandidatePaths(...args), e => e instanceof controller.ControllerError && e.code === 'invalid-request');
    }
  });
  test('canonical-completion-reads-only-target-candidates-beyond-unrelated-history-limits', () => {
    const f = deliveredFixture(), read = () => clock.readDeliveries({ ...f, slices: ['S01'] });
    assert.equal(read().proven.length, 1);
    const directories = [controller.transactionDir(f.cwd), controller.resultDir(f.cwd)];
    for (const [index, kind] of ['transaction', 'result'].entries()) {
      for (let i = 0; i < 300; i++) fs.writeFileSync(controller.recordCandidatePaths(f.cwd, kind, 'unrelated-' + i)[0], JSON.stringify({ padding: 'x'.repeat(8192) }));
      fs.writeFileSync(controller.recordCandidatePaths(f.cwd, kind, 'unrelated-oversize')[0], Buffer.alloc(1024 * 1024 + 1));
      fs.writeFileSync(controller.recordCandidatePaths(f.cwd, kind, 'unrelated-malformed')[0], '{');
      const names = fs.readdirSync(directories[index]).filter(name => name.endsWith('.json'));
      assert(names.length > 256);
      assert(names.filter(name => !controller.recordCandidatePaths(f.cwd, kind, 'fixture-complete').includes(path.join(directories[index], name)))
        .reduce((bytes, name) => bytes + fs.statSync(path.join(directories[index], name)).size, 0) > phase.MAX_BYTES);
    }
    const before = snapshot(f.cwd), original = fs.readdirSync;
    let recordEnumerations = 0;
    try {
      fs.readdirSync = function(file, ...args) {
        if (directories.includes(path.resolve(String(file)))) recordEnumerations++;
        return original.call(this, file, ...args);
      };
      for (const result of [read(), clock.readHistoricalDeliveries({ ...f, slices: ['S01'] })]) {
        assert.equal(result.proven.length, 1, JSON.stringify(result)); assert.deepEqual(result.unproven, []);
      }
      assert.equal(recordEnumerations, 0);
    } finally { fs.readdirSync = original; }
    assert.deepEqual(snapshot(f.cwd), before);
  });
  test('canonical-completion-legacy-candidates-preserve-compatible-copies', () => {
    const f = deliveredFixture(), read = () => clock.readDeliveries({ ...f, slices: ['S01'] });
    const [hashed, legacy] = controller.recordCandidatePaths(f.cwd, 'transaction', 'fixture-complete');
    const original = fs.readFileSync(hashed), record = controller.lookupRecord(f.cwd, 'transaction', 'fixture-complete');
    assert.equal(read().proven.length, 1);
    try { fs.writeFileSync(legacy, JSON.stringify(record)); assert.equal(read().proven.length, 1, 'identical checksum-free secondary legacy'); }
    finally { fs.unlinkSync(legacy); }
    assert.equal(read().proven.length, 1);
    const anchored = { ...record, legacy_only: true };
    try {
      fs.writeFileSync(legacy, JSON.stringify(anchored));
      controller.writeAtomic(hashed, record, false, { legacyRecordChecksum: controller.recordChecksum(anchored) });
      assert.equal(read().proven.length, 1, 'anchored divergent legacy');
    } finally { fs.writeFileSync(hashed, original); fs.unlinkSync(legacy); }
    assert.equal(read().proven.length, 1);
    fs.renameSync(hashed, legacy);
    try {
      assert.equal(read().proven.length, 1, 'checksummed legacy-only transaction');
      fs.writeFileSync(legacy, JSON.stringify(record));
      assert.equal(read().unproven[0].reason, 'delivery-completion-checksum-missing');
    } finally { fs.writeFileSync(legacy, original); fs.renameSync(legacy, hashed); }
    assert.equal(read().proven.length, 1);
  });
  test('canonical-completion-candidate-negatives-keep-exact-refusals', () => {
    const f = deliveredFixture(), read = () => clock.readDeliveries({ ...f, slices: ['S01'] });
    const [hashed, legacy] = controller.recordCandidatePaths(f.cwd, 'transaction', 'fixture-complete');
    const record = JSON.parse(fs.readFileSync(hashed)), clean = controller.lookupRecord(f.cwd, 'transaction', 'fixture-complete');
    const exercise = (file, contents, reason) => {
      assert.equal(read().proven.length, 1);
      const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
      try {
        fs.writeFileSync(file, Buffer.isBuffer(contents) || typeof contents === 'string' ? contents : JSON.stringify(contents));
        assert.equal(read().unproven[0].reason, reason, file);
      } finally { if (original) fs.writeFileSync(file, original); else fs.unlinkSync(file); }
      assert.equal(read().proven.length, 1);
    };
    exercise(hashed, Buffer.alloc(1024 * 1024 + 1), 'clock-source-limit');
    exercise(legacy, Buffer.alloc(1024 * 1024 + 1), 'clock-source-limit');
    exercise(hashed, '{', 'clock-source-json-invalid');
    exercise(hashed, Buffer.from([255]), 'clock-source-encoding');
    exercise(hashed, clean, 'delivery-completion-checksum-missing');
    exercise(hashed, { ...record, storage_checksum: 'zz' }, 'delivery-completion-checksum-missing');
    exercise(legacy, { ...record, storage_checksum: 'zz' }, 'delivery-completion-checksum-missing');
    exercise(hashed, { ...record, storage_checksum: '0'.repeat(64) }, 'delivery-completion-invalid');
    exercise(legacy, { ...record, storage_checksum: '0'.repeat(64) }, 'delivery-completion-invalid');
    exercise(legacy, { ...clean, divergent: true }, 'delivery-completion-invalid');
    exercise(legacy, null, 'delivery-completion-invalid');
    exercise(hashed, fs.readFileSync(controller.transactionFile(f.cwd, 'fixture-begin')), 'delivery-completion-invalid');
    assert.equal(read().proven.length, 1);
    fs.mkdirSync(legacy);
    try { assert.equal(read().unproven[0].reason, 'clock-source-invalid'); }
    finally { fs.rmdirSync(legacy); }
    assert.equal(read().proven.length, 1);
    for (const kind of ['transaction', 'result']) {
      const files = controller.recordCandidatePaths(f.cwd, kind, 'fixture-complete'), bytes = fs.readFileSync(files[0]);
      assert(!fs.existsSync(files[1])); assert.equal(read().proven.length, 1);
      try { fs.unlinkSync(files[0]); assert.equal(read().unproven[0].reason, 'delivery-completion-record-missing'); }
      finally { fs.writeFileSync(files[0], bytes); }
      assert.equal(read().proven.length, 1);
    }
    const directory = controller.transactionDir(f.cwd), moved = path.join(root(), 'transactions');
    fs.renameSync(directory, moved);
    try { assert.equal(read().unproven[0].reason, 'delivery-completion-record-missing'); }
    finally { fs.renameSync(moved, directory); }
    assert.equal(read().proven.length, 1);
    for (const directoryLink of [false, true]) {
      const linked = deliveredFixture(), observe = () => clock.readDeliveries({ ...linked, slices: ['S01'] });
      assert.equal(observe().proven.length, 1);
      const target = root(), candidate = controller.recordCandidatePaths(linked.cwd, 'transaction', 'fixture-complete')[1];
      const link = directoryLink ? controller.transactionDir(linked.cwd) : candidate;
      const saved = path.join(target, 'transactions');
      if (directoryLink) fs.renameSync(link, saved);
      try {
        fs.symlinkSync(directoryLink ? saved : target, link, process.platform === 'win32' ? 'junction' : 'dir');
        assert.equal(observe().unproven[0].reason, 'clock-path-link');
      } finally {
        fs.unlinkSync(link);
        if (directoryLink) fs.renameSync(saved, link);
      }
      assert.equal(observe().proven.length, 1);
    }
  });
  // Complete public fixtures for many slices of one milestone, each with its own plan,
  // verification envelope, delivery input/projection and controller completion.
  function manySlicesFixture(total) {
    const f = setup(), cwd = f.cwd, ids = [];
    write(cwd, '.gsd/forge/time/M001/contract.json', { ...contract(), ceiling_ms: 1e9 });
    for (let i = 1; i <= total; i++) ids.push('S' + String(i).padStart(3, '0'));
    let tick = 1;
    for (const id of ids) {
      const src = `scripts/result-${id}.js`; write(cwd, src, 'module.exports = 1;\n');
      const planRef = `.gsd/milestones/M001/slices/${id}/${id}-PLAN.md`;
      const plan = `---\nid: ${id}\nwrites:\n  - ${src}\nmust_haves:\n  truths:\n    - observable fixture behavior\n  artifacts:\n    - path: ${src}\n      provides: result\n      min_lines: 1\n  key_links: []\nexpected_output:\n  - ${src}\n---\n`;
      write(cwd, planRef, plan);
      const unit = { type: 'slice', id, milestone: M }, contents = fs.readFileSync(path.join(cwd, src));
      const blob = crypto.createHash('sha1').update(Buffer.from(`blob ${contents.length}\0`)).update(contents).digest('hex');
      const envelopeRef = `.gsd/milestones/M001/slices/${id}/verify.json`;
      write(cwd, envelopeRef, { schema_version: 1, kind: 'verification', unit, plan_fingerprint: hash(plan), code_dir: cwd,
        revision: 'fixture-revision', workspace: [{ path: src, hash: blob }], environment: 'hermetic-fixture', captured_at: iso(1),
        result: { passed: true, checks: [{ command: 'fixture-observable-result', exit_code: 0 }] } });
      const input = { schema_version: 1, unit, plan: planRef, plan_fingerprint: hash(plan), bindings: [
        { criterion: { kind: 'truth', index: 0 }, aspect: 'default', coverage: 'behavioral', source: { kind: 'verification', path: envelopeRef, check_index: 0 } },
        { criterion: { kind: 'artifact', index: 0 }, aspect: 'declared-property', coverage: 'structural', source: { kind: 'verification', path: envelopeRef, check_index: 0 } }] };
      const deliveryRef = `.gsd/milestones/M001/slices/${id}/${id}-DELIVERY.json`;
      write(cwd, deliveryRef.replace('-DELIVERY.json', '-DELIVERY-INPUT.json'), input);
      write(cwd, deliveryRef, delivery.buildDelivery(input, { ownerRoot: cwd, codeDir: cwd }));
      require('./forge-state').write(cwd, { milestone: M, kind: 'milestone', phase: 'complete-slice', active_slice: id, active_task: '—', next_action: 'complete', auto_mode: 'on' });
      const request = { milestone: M, slice: id, unit: 'complete-slice/' + id, host_runtime: 'codex', owner_token: 'fixture-owner', session: 'fixture' };
      const options = { now: () => BASE + 1 + tick++, prefsReader: () => ({ ok: true, prefs: {} }), inventoryReader: () => ({ slices: ids.map(s => ({ id: s, tasks: [] })) }) };
      const begun = controller.begin(cwd, { ...request, idempotency_key: 'begin-' + id }, options);
      const completed = controller.complete(cwd, { ...request, generation: begun.generation, idempotency_key: 'complete-' + id, result: { status: 'succeeded' } }, options);
      assert.equal(completed.transaction.phase, 'committed');
    }
    return { ...f, ids, now: BASE + 100000, currentHashReader: fixtureCurrentHash };
  }
  test('absent-legacy-candidates-do-not-consume-existing-file-cache-slots', () => {
    const f = manySlicesFixture(130), lstat = fs.lstatSync, present = new Set(), missing = new Set();
    let result;
    try {
      fs.lstatSync = function(file, ...args) {
        try {
          const stat = lstat.call(this, file, ...args);
          if (stat.isFile() && path.resolve(String(file)).startsWith(path.resolve(f.cwd) + path.sep)) present.add(path.resolve(String(file)));
          return stat;
        } catch (e) { if (e.code === 'ENOENT') missing.add(path.resolve(String(file))); throw e; }
      };
      result = clock.readDeliveries({ ...f, slices: f.ids });
    } finally { fs.lstatSync = lstat; }
    const cacheable = [...present].filter(file => !/[\\/](?:contract\.json|M001-events\.jsonl|STATE\.md|forge-state\.json)$/.test(file)
      && /[\\/](?:slices|transactions|results)[\\/]|result-S\d+\.js$/.test(file));
    const absent = [...missing].filter(file => /[\\/](?:transactions|results)[\\/]/.test(file));
    // Calibrate the boundary from observed behavior: existing files alone fit in 1024
    // entries while existing plus the absent optional candidates do not.
    assert(cacheable.length < 1024, 'existing delivery sources fit the 1024-file cap: ' + cacheable.length);
    assert(absent.length >= 1 && cacheable.length + absent.length > 1024, `absent candidates would cross the cap: ${cacheable.length}+${absent.length}`);
    assert.equal(result.status, 'observed', JSON.stringify({ status: result.status, reason: result.reason }));
    assert.equal(result.proven.length, f.ids.length); assert.deepEqual(result.unproven, []);
  });
  test('absent-candidate-appearing-before-final-reread-is-detected', () => {
    const f = deliveredFixture(), read = () => clock.readDeliveries({ ...f, slices: ['S01'] });
    assert.equal(read().proven.length, 1);
    const legacy = controller.recordCandidatePaths(f.cwd, 'transaction', 'fixture-complete')[1];
    assert.equal(fs.existsSync(legacy), false);
    const bytes = fs.readFileSync(controller.transactionFile(f.cwd, 'fixture-complete')), lookup = controller.lookupRecord;
    let intercepted = 0;
    try {
      controller.lookupRecord = function(cwd, kind, key, ...args) {
        if (cwd === f.cwd && kind === 'transaction' && key === 'fixture-complete' && !intercepted++) fs.writeFileSync(legacy, bytes);
        return lookup.call(this, cwd, kind, key, ...args);
      };
      const result = read();
      assert.equal(intercepted >= 1, true);
      assert.equal(result.status, 'unknown', JSON.stringify(result.unproven)); assert.equal(result.reason, 'clock-source-unstable'); assert.equal(result.proven.length, 0);
    } finally { controller.lookupRecord = lookup; fs.rmSync(legacy, { force: true }); }
    assert.equal(read().proven.length, 1);
  });
  test('canonical-completion-lookup-divergence-and-unchanged-chronology-checks-fail-closed', () => {
    const f = deliveredFixture(), read = () => clock.readDeliveries({ ...f, slices: ['S01'] });
    const file = controller.transactionFile(f.cwd, 'fixture-complete'), bytes = fs.readFileSync(file);
    const record = controller.lookupRecord(f.cwd, 'transaction', 'fixture-complete'), lookup = controller.lookupRecord;
    for (const changed of [false, true]) {
      assert.equal(read().proven.length, 1);
      let intercepted = 0;
      try {
        controller.lookupRecord = function(cwd, kind, key, ...args) {
          if (cwd !== f.cwd || kind !== 'transaction' || key !== 'fixture-complete') return lookup.call(this, cwd, kind, key, ...args);
          intercepted++;
          try {
            controller.writeAtomic(file, changed ? { ...record, benign_extra: true } : record);
            return lookup.call(this, cwd, kind, key, ...args);
          } finally { fs.writeFileSync(file, bytes); }
        };
        const result = read(); assert.equal(result.status, 'observed', 'restored cache revalidates');
        if (changed) assert.equal(result.unproven[0].reason, 'delivery-completion-unproven');
        else { assert.equal(result.proven.length, 1); assert.deepEqual(result.unproven, []); }
        assert.equal(intercepted, 1);
      } finally { controller.lookupRecord = lookup; }
      assert.equal(read().proven.length, 1);
    }
    const resultFile = controller.resultFile(f.cwd, 'fixture-complete');
    const mutations = [
      [file, value => { value.boundary.committed_at = iso(0); }],
      [file, value => { value.updated_at = iso(0); }],
      [file, value => { value.boundary.handoff_ready = false; }],
      [file, value => { value.boundary.result_ref = '.gsd/forge/results/foreign.json'; }],
      [resultFile, value => { value.milestone = 'M002'; }],
    ];
    for (const [target, mutate] of mutations) {
      assert.equal(read().proven.length, 1);
      const original = fs.readFileSync(target), value = JSON.parse(original); delete value.storage_checksum;
      try {
        mutate(value); controller.writeAtomic(target, value);
        assert.equal(read().unproven[0].reason, 'delivery-completion-unproven');
      } finally { fs.writeFileSync(target, original); }
      assert.equal(read().proven.length, 1);
    }
    const events = controller.eventsFile(f.cwd, M), originalEvents = fs.readFileSync(events);
    try {
      const rows = originalEvents.toString('utf8').trim().split('\n').map(JSON.parse);
      rows.find(row => row.idempotency_key === 'fixture-complete').benign_extra = true;
      fs.writeFileSync(events, rows.map(JSON.stringify).join('\n') + '\n');
      assert.equal(read().unproven[0].reason, 'delivery-completion-unproven');
    } finally { fs.writeFileSync(events, originalEvents); }
    assert.equal(read().proven.length, 1);
  });
  test('delivery-recursive-child-inputs-and-complete-slice-inventory', () => {
    const f = deliveredFixture(), unit = { type: 'task', id: 'T01', slice: 'S01', milestone: M };
    const childPlanRef = '.gsd/milestones/M001/slices/S01/tasks/T01/T01-PLAN.md';
    const plan = fs.readFileSync(path.join(f.cwd, f.planRef), 'utf8').replace('id: S01', 'id: T01');
    write(f.cwd, childPlanRef, plan);
    const childEnvelopeRef = '.gsd/milestones/M001/slices/S01/tasks/T01/verify.json';
    const childEnvelope = { ...f.envelope, unit, plan_fingerprint: hash(plan) }; write(f.cwd, childEnvelopeRef, childEnvelope);
    const childInput = { ...f.deliveryInput, unit, plan: childPlanRef, plan_fingerprint: hash(plan),
      bindings: f.deliveryInput.bindings.map(row => ({ ...row, source: { ...row.source, path: childEnvelopeRef } })) };
    const childRef = '.gsd/milestones/M001/slices/S01/tasks/T01/T01-DELIVERY.json';
    write(f.cwd, childRef.replace('-DELIVERY.json', '-DELIVERY-INPUT.json'), childInput);
    write(f.cwd, childRef, delivery.buildDelivery(childInput, { ownerRoot: f.cwd, codeDir: f.cwd }));
    const parentPlan = fs.readFileSync(path.join(f.cwd, f.planRef), 'utf8') + '- [x] T01: Child evidence\n';
    write(f.cwd, f.planRef, parentPlan); write(f.cwd, f.envelopeRef, { ...f.envelope, plan_fingerprint: hash(parentPlan) });
    const parentInput = { ...f.deliveryInput, plan_fingerprint: hash(parentPlan), expected_children: [{ unit, delivery: childRef }] };
    const publish = input => {
      write(f.cwd, f.deliveryRef.replace('-DELIVERY.json', '-DELIVERY-INPUT.json'), input);
      write(f.cwd, f.deliveryRef, delivery.buildDelivery(input, { ownerRoot: f.cwd, codeDir: f.cwd }));
    };
    publish(parentInput);
    const read = () => clock.readDeliveries({ ...f, slices: ['S01'] });
    assert.equal(read().proven.length, 1, JSON.stringify(read()));
    write(f.cwd, childEnvelopeRef, { ...childEnvelope, result: { passed: false, checks: [{ command: 'fixture-observable-result', exit_code: 1 }] } });
    assert.equal(read().proven.length, 0, 'green saved child cannot hide changed source'); write(f.cwd, childEnvelopeRef, childEnvelope);
    publish({ ...parentInput, expected_children: [] }); assert.equal(read().unproven[0].reason, 'delivery-child-inventory-mismatch');
    const legacy = '# Slice aggregate\n- [x] T01: Child evidence\n'; write(f.cwd, f.planRef, legacy);
    publish({ ...parentInput, plan_fingerprint: hash(legacy), bindings: [] });
    assert.equal(read().proven.length, 1, JSON.stringify(read()));
  });
  test('delivery-clean-revision-blob-seams-dirty-precedence-cache-and-refusals', () => {
    const f = deliveredFixture(), expectedHash = fixtureCurrentHash(f.cwd, 'scripts/result.js').hash;
    const publishEnvelope = envelope => {
      write(f.cwd, f.envelopeRef, envelope);
      write(f.cwd, f.deliveryRef, delivery.buildDelivery(f.deliveryInput, { ownerRoot: f.cwd, codeDir: f.cwd }));
    };
    const clean = { ...f.envelope, revision: 'a'.repeat(40), workspace: [] }; publishEnvelope(clean);
    let revisionReads = 0, currentReads = 0;
    const options = { ...f, slices: ['S01'],
      revisionBlobReader: (cwd, revision, relative) => {
        assert.equal(cwd, f.cwd); assert.equal(revision, clean.revision); assert.equal(relative, 'scripts/result.js');
        revisionReads++; return { ok: true, hash: expectedHash };
      },
      currentHashReader: (...args) => { currentReads++; return fixtureCurrentHash(...args); } };
    const before = snapshot(f.cwd), observed = clock.readDeliveries(options);
    assert.equal(observed.proven.length, 1, JSON.stringify(observed)); assert.equal(revisionReads, 1); assert.equal(currentReads, 1);
    assert.deepEqual(snapshot(f.cwd), before);
    assert.equal(clock.readDeliveries({ ...options, revisionBlobReader: () => ({ ok: false }) }).unproven[0].reason, 'delivery-revision-unreadable');
    assert.equal(clock.readDeliveries({ ...options, revisionBlobReader: () => ({ ok: true, hash: 'bad' }) }).unproven[0].reason, 'delivery-revision-unreadable');
    assert.equal(clock.readDeliveries({ ...options, revisionBlobReader: () => ({ ok: true, hash: 'b'.repeat(40) }) }).unproven[0].reason, 'delivery-current-source-changed');
    assert.equal(clock.readDeliveries({ ...options, currentHashReader: () => ({ ok: false }) }).unproven[0].reason, 'delivery-current-source-unreadable');
    publishEnvelope({ ...clean, revision: 'HEAD' });
    assert.equal(clock.readDeliveries(options).unproven[0].reason, 'delivery-current-source-binding-missing');
    publishEnvelope({ ...clean, code_dir: root() }); assert.equal(clock.readDeliveries(options).proven.length, 0);
    publishEnvelope({ ...clean, workspace: f.envelope.workspace });
    assert.equal(clock.readDeliveries({ ...options, revisionBlobReader: () => { throw Error('dirty path must not read revision'); } }).proven.length, 1);
    publishEnvelope({ ...clean, workspace: [{ path: 'scripts/result.js', hash: 'd'.repeat(40) }] });
    assert.equal(clock.readDeliveries(options).unproven[0].reason, 'delivery-current-source-changed');
    publishEnvelope(clean);
    const unstable = clock.readDeliveries({ ...options, currentHashReader: () => {
      write(f.cwd, 'scripts/result.js', 'changed-during-read'); return { ok: true, hash: expectedHash };
    } });
    assert.equal(unstable.status, 'unknown'); assert.equal(unstable.reason, 'clock-source-unstable'); assert.equal(unstable.proven.length, 0);
  });
  test('forecast-read-cli-and-all-paths-immutable-with-relative-public-sources', () => {
    const f = setup({ now_ms: 12, units: [['T01', 0, 7]] }), c = contract();
    const roadmap = '# Fixture roadmap\n';
    c.allocation = { roadmap_sha256: hash(roadmap), items: [{ id: 'prep', kind: 'preparation', ms: 2 }, { id: 's1', kind: 'slice', slice: 'S01', ms: 10 }] };
    write(f.cwd, '.gsd/forge/time/M001/contract.json', c); write(f.cwd, '.gsd/milestones/M001/M001-ROADMAP.md', roadmap);
    const before = snapshot(f.cwd), forecast = clock.readForecast(f); assert.equal(forecast.reason, 'no-proven-delivery');
    let stdout = '', stderr = '';
    const io = { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } };
    assert.equal(clock.main(['--milestone', M, '--cwd', f.cwd, '--json'], io, { now: f.now }), 0);
    const result = JSON.parse(stdout); assert.equal(result.clock.consumption.consumed_ms, 12);
    assert(!stdout.includes(f.cwd)); assert.equal(stderr, ''); assert.deepEqual(snapshot(f.cwd), before);
    assert.equal(clock.main(['--foreign'], io), 2);
    write(f.cwd, '.gsd/milestones/M001/M001-ROADMAP.md', 'changed'); assert.equal(clock.readForecast(f).reason, 'allocation-roadmap-mismatch');
  });
  test('forecast-structural-allocation-survives-checked-box-and-legacy-keeps-raw-comparison', () => {
    const section = { schema_version: 1, option_id: 'balanced', position_id: 'P0', options_sha256: 'a'.repeat(64), contract_sha256: 'e'.repeat(64),
      allocation: [{ id: 'prep', kind: 'preparation', ms: 2, nodes: [] }, { id: 's1', kind: 'slice', slice: 'S01', ms: 10, nodes: ['N1'] }],
      dependencies: [], deferred: [], linked_task: null };
    const text = box => `# M001: Fixture — Roadmap\n\n- [${box}] **S01: Entrega** \`risk:low\` \`depends:[]\`\n\n## Alocação de tempo\n\n\`\`\`json\n${JSON.stringify(section)}\n\`\`\`\n`;
    const identity = time.roadmapIdentity(text(' '));
    for (const structured of [true, false]) {
      const f = setup({ now_ms: 12, units: [['T01', 0, 7]] }), c = contract();
      c.allocation = { roadmap_sha256: identity.sha256, ...(structured ? { structure_sha256: identity.structure_sha256 } : {}),
        items: section.allocation.map(({ nodes, ...row }) => ({ ...row, nodes })) };
      write(f.cwd, '.gsd/forge/time/M001/contract.json', c); write(f.cwd, '.gsd/milestones/M001/M001-ROADMAP.md', text(' '));
      const same = clock.readForecast(f), clockBefore = clock.readClock(f); assert.equal(same.reason, 'no-proven-delivery');
      write(f.cwd, '.gsd/milestones/M001/M001-ROADMAP.md', text('x'));
      assert.notEqual(hash(fs.readFileSync(path.join(f.cwd, '.gsd/milestones/M001/M001-ROADMAP.md'))), identity.sha256);
      const before = snapshot(f.cwd), checked = clock.readForecast(f);
      if (structured) assert.deepEqual(checked, same, 'a checked box is the same structural allocation');
      else assert.equal(checked.reason, 'allocation-roadmap-mismatch', 'without structure_sha256 the raw comparison is kept');
      assert.deepEqual(clock.readClock(f), clockBefore); assert.deepEqual(snapshot(f.cwd), before);
      for (const changed of [text('x').replace('"ms":10', '"ms":11'), text('x') + '\n## Alocação de tempo\n', 'changed'])
        { write(f.cwd, '.gsd/milestones/M001/M001-ROADMAP.md', changed); assert.equal(clock.readForecast(f).reason, 'allocation-roadmap-mismatch'); }
    }
  });
  // T08: worker effort is observed invocation evidence only. Synthetic records
  // follow the persisted schema; acquisition is covered by the observations test.
  const workers = require('./forge-milestone-worker-observations');
  function observation(unit, invocation, start, end, extra = {}) {
    const row = { schema_version: 1, id: '', milestone: M, unit: 'execute-task/' + unit, kind: 'native-supervision',
      invocation_sha256: hash(invocation), dispatch_sha256: hash('d-' + invocation), request_sha256: hash('r-' + unit), root_sha256: hash('root'),
      source: { kind: 'native-journal', sha256: hash('source-' + invocation), bytes: 128 }, started_at: iso(start), finished_at: iso(end),
      duration_ms: end - start, placement: 'exact', bound: 'complete', terminal: 'terminal', provider_called: true,
      boundary: workers.POLICY.boundaries['native-supervision'], ...extra };
    row.id = hash(JSON.stringify([M, row.kind, row.invocation_sha256])); assert(workers.validObservation(row)); return row;
  }
  function coverage(unit, begin, ids, state = 'complete') {
    const row = { schema_version: 1, id: hash(JSON.stringify([M, 'execute-task/' + unit, begin])), milestone: M, unit: 'execute-task/' + unit,
      begin_sha256: hash(begin), completion: 'complete', coverage: state, inventory: state, observations: ids, not_invoked: 0, successors: 0,
      refused: state === 'complete' ? [] : ['observation-boundary-unavailable'], reader: 'trusted-live' };
    assert(workers.validCoverage(row)); return row;
  }
  function keyedInput() {
    // One controller unit [0,10] and one T02 unit [4,12]; idempotency keys bind coverage.
    const rows = [event('unit-began', 'T01', 0, { idempotency_key: 'begin-T01' }), event('unit-began', 'T02', 4, { idempotency_key: 'begin-T02' }),
      event('unit-transition', 'T01', 10, { idempotency_key: 'begin-T01:complete' }), event('unit-transition', 'T02', 12, { idempotency_key: 'begin-T02:complete' })];
    return { contract: contract(), now: BASE + 12, events: phase.analyzeEventIntervals(Buffer.from(rows.map(JSON.stringify).join('\n') + '\n')), journal: [], pending: [], rows };
  }
  test('parallel-observed-invocations-sum-while-consumption-and-unit-sum-unchanged', () => {
    const input = keyedInput(), without = clock.computeClock(input);
    // Two overlapping invocations inside one controller unit plus one in T02.
    const a = observation('T01', 'a', 1, 7), b = observation('T01', 'b', 2, 9), c = observation('T02', 'c', 5, 11);
    const evidence = { status: 'valid', observations: [a, b, c], coverage: [coverage('T01', 'begin-T01', [a.id, b.id]), coverage('T02', 'begin-T02', [c.id])] };
    const withWorkers = clock.computeClock({ ...input, workers: evidence });
    assert.deepEqual(withWorkers.consumption, without.consumption); assert.equal(withWorkers.consumption.consumed_ms, 12);
    assert.equal(withWorkers.effort.unit_interval_sum_ms, 18); assert.equal(without.effort.unit_interval_sum_ms, 18);
    const worker = withWorkers.effort.worker;
    assert.equal(worker.status, 'complete'); assert.equal(worker.worker_ms, 6 + 7 + 6); assert.equal(worker.observed_worker_ms, 19);
    assert.equal(worker.invocations, 3); assert.equal(worker.coverage.covered, 2); assert.equal(worker.basis, 'observed-invocation-wall-intervals');
    assert(worker.limitations.includes('not-cpu-active-llm-or-billing')); assert(worker.policy.excludes.includes('receipt-lifetime'));
    assert.notEqual(worker.worker_ms, withWorkers.effort.unit_interval_sum_ms, 'never a unit-duration fallback');
  });
  test('absent-partial-and-unusable-worker-evidence-never-zero-or-unit-fallback', () => {
    const input = keyedInput(), a = observation('T01', 'a', 1, 7);
    const partial = clock.computeClock({ ...input, workers: { status: 'valid', observations: [a], coverage: [coverage('T01', 'begin-T01', [a.id])] } });
    assert.equal(partial.effort.worker.status, 'partial'); assert.equal(partial.effort.worker.worker_ms, null);
    assert.equal(partial.effort.worker.observed_worker_ms, 6); assert.equal(partial.effort.worker.coverage.unobserved, 1);
    const incomplete = clock.computeClock({ ...input, workers: { status: 'valid', observations: [a],
      coverage: [coverage('T01', 'begin-T01', [a.id], 'partial'), coverage('T02', 'begin-T02', [], 'partial')] } });
    assert.equal(incomplete.effort.worker.worker_ms, null); assert.equal(incomplete.effort.worker.coverage.partial, 2);
    const empty = clock.computeClock({ ...input, workers: { status: 'valid', observations: [], coverage: [] } });
    assert.equal(empty.effort.worker.status, 'unknown'); assert.equal(empty.effort.worker.observed_worker_ms, null);
    for (const broken of [undefined, { status: 'unknown', reason: 'observation-record-invalid' }, { status: 'valid', observations: null, coverage: [] }]) {
      const result = clock.computeClock({ ...input, workers: broken });
      assert.equal(result.status, 'measured'); assert.equal(result.consumption.consumed_ms, 12);
      assert.equal(result.effort.worker.worker_ms, null); assert.equal(result.effort.worker.observed_worker_ms, null);
    }
    const future = observation('T01', 'f', 3, 13);
    const later = clock.computeClock({ ...input, workers: { status: 'valid', observations: [a, future], coverage: [coverage('T01', 'begin-T01', [a.id, future.id])] } });
    assert.equal(later.effort.worker.observed_worker_ms, 6, 'not yet finished at now is not counted');
    const open = clock.computeClock({ ...inputOf({ now_ms: 12, units: [['T01', 2, null]] }), workers: { status: 'valid', observations: [], coverage: [] } });
    assert.equal(open.effort.worker.worker_ms, null); assert.equal(open.effort.worker.coverage.open_units, 1);
  });
  test('persisted-worker-records-read-separately-damage-leaves-clock-and-consumption', () => {
    const f = setup({ now_ms: 12, units: [['T01', 0, 7]] }), before = clock.readClock(f);
    const dir = '.gsd/forge/time/M001/observations/', a = observation('T01', 'a', 1, 6);
    write(f.cwd, dir + a.id + '.json', a);
    const read = clock.readClock(f);
    assert.equal(read.status, 'measured'); assert.deepEqual(read.consumption, before.consumption);
    assert.equal(read.effort.worker.observed_worker_ms, 5); assert.equal(read.effort.worker.status, 'partial');
    assert(read.sources.some(s => s.path === '.gsd/forge/time/M001/observations' && s.status === 'record-set' && s.records === 1));
    write(f.cwd, dir + a.id + '.json', { ...a, duration_ms: 4 });
    const damaged = clock.readClock(f);
    assert.equal(damaged.status, 'measured'); assert.deepEqual(damaged.consumption, before.consumption);
    assert.equal(damaged.effort.worker.status, 'unknown'); assert.equal(damaged.effort.worker.reason, 'observation-record-invalid');
    write(f.cwd, dir + 'other.json', a); assert.equal(clock.readClock(f).effort.worker.reason, 'observation-record-unreadable');
  });

  // Test-only compilation exposes private readers on a fresh Module, never the public module/cache.
  {
    const Module = require('module'), filename = require.resolve('./forge-milestone-time-clock');
    const isolated = new Module(filename, module); isolated.filename = filename; isolated.paths = Module._nodeModulePaths(path.dirname(filename));
    isolated._compile(fs.readFileSync(filename, 'utf8') + String.fromCharCode(10) + 'module.exports.endpointCacheFixture = { createEndpointDeliveryCaches, createEndpointDeliveryCache, deliverySource, revalidateDeliveryCache, expandedCaptureScope, revalidateGlobScopes, validateCurrentSources, historicalCapture };' + String.fromCharCode(10), filename);
    const cacheApi = isolated.exports.endpointCacheFixture, MB = 1024 * 1024;
    const load = (cache, cwd, file, limit = MB) => cacheApi.deliverySource({ deliveryCache: cache }, cwd, file, limit);
    const revalidate = cache => cacheApi.revalidateDeliveryCache({ deliveryCache: cache });
    const rejected = fn => assert.throws(fn, error => error.code === 'delivery-source-limit');
    test('binary-declared-delivery-completes-and-current-source-drift-is-rejected', () => {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX2kAAAAASUVORK5CYII=', 'base64');
      const f = deliveredFixture({ sources: ['scripts/result.js', 'evidence/result.png'], sourceContents: { 'evidence/result.png': png } });
      assert.equal(clock.readDeliveries(f).proven.length, 1, 'canonical completion and strict current proof accept binary bytes');
      assert.deepEqual(fs.readFileSync(path.join(f.cwd, 'evidence/result.png')), png, 'proof is readonly');
      write(f.cwd, 'evidence/result.png', Buffer.concat([png, Buffer.from([0xff])]));
      assert.equal(clock.readDeliveries(f).unproven[0].reason, 'delivery-current-source-changed');
    });
    test('declared-current-source-over-two-mib-completes-within-the-eight-mib-bound', () => {
      // A generated product file (e.g. a reader snapshot) passes the 2 MiB evidence bound; the task proof keeps the 8 MiB one.
      const big = Buffer.alloc(3 * MB, 0x61);
      const f = deliveredFixture({ sources: ['scripts/result.js', 'manifest/snapshot.json'], sourceContents: { 'manifest/snapshot.json': big } });
      assert.equal(clock.readDeliveries(f).proven.length, 1, 'a 3 MiB declared source is proven');
      write(f.cwd, 'manifest/snapshot.json', Buffer.concat([big, Buffer.from('b')]));
      assert.equal(clock.readDeliveries(f).unproven[0].reason, 'delivery-current-source-changed', 'drift is still rejected');
      const cwd = fs.realpathSync.native(root()), cache = { files: new Map(), hashes: new Map(), blobs: new Map(), bytes: 0 };
      write(cwd, 'huge.bin', Buffer.alloc(8 * MB + 1, 0x61));
      assert.throws(() => cacheApi.deliverySource({ deliveryCache: cache }, cwd, 'huge.bin', 8 * MB, false, true), e => e.code === 'clock-source-limit');
    });
    test('binary-cache-reread-and-text-upgrades-preserve-encoding-and-byte-limits', () => {
      const cwd = fs.realpathSync.native(root()), cache = cacheApi.createEndpointDeliveryCaches().current;
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const raw = (file, limit = MB) => cacheApi.deliverySource({ deliveryCache: cache }, cwd, file, limit, false, true);
      write(cwd, 'image.png', bytes);
      assert.equal(raw('image.png').sha256, hash(bytes)); revalidate(cache);
      const counters = { ...cache.endpointBudget };
      assert.throws(() => raw('image.png', bytes.length - 1), e => e.code === 'delivery-source-limit');
      assert.deepEqual(cache.endpointBudget, counters);
      write(cwd, 'image.png', Buffer.from([0xff, ...bytes.subarray(1)]));
      assert.throws(() => revalidate(cache), e => e.code === 'clock-source-unstable');
      write(cwd, 'image.png', bytes); revalidate(cache);
      for (const json of [false, true]) {
        const file = json ? 'invalid.json' : 'invalid.md';
        write(cwd, file, Buffer.from([0x22, 0xff, 0x22])); raw(file);
        assert.throws(() => cacheApi.deliverySource({ deliveryCache: cache }, cwd, file, MB, json), e => e.code === 'clock-source-encoding');
        const fresh = cacheApi.createEndpointDeliveryCaches().history;
        assert.throws(() => cacheApi.deliverySource({ deliveryCache: fresh }, cwd, file, MB, json), e => e.code === 'clock-source-encoding');
      }
      write(cwd, 'valid.json', '{"ok":true}\n'); raw('valid.json');
      assert.deepEqual(cacheApi.deliverySource({ deliveryCache: cache }, cwd, 'valid.json', MB, true).value, { ok: true });
      write(cwd, 'invalid-syntax.json', '{'); raw('invalid-syntax.json');
      assert.throws(() => cacheApi.deliverySource({ deliveryCache: cache }, cwd, 'invalid-syntax.json', MB, true), e => e.code === 'clock-source-json-invalid');
      write(cwd, 'large.bin', Buffer.alloc(MB + 1, 0xff));
      assert.throws(() => raw('large.bin'), e => e.code === 'clock-source-limit');
      assert.throws(() => raw('../outside'), e => e.code === 'clock-path-invalid');
    });
    test('endpoint-split-cache-real-six-plus-six-MiB-and-cache-hits', () => {
      const cwd = fs.realpathSync.native(root()), pair = cacheApi.createEndpointDeliveryCaches();
      for (let i = 0; i < 6; i++) { const file = 'history/' + i; write(cwd, file, Buffer.alloc(MB, 120)); assert.equal(load(pair.history, cwd, file).bytes, MB); }
      for (let i = 0; i < 3; i++) { const file = 'current/' + i; write(cwd, file, Buffer.alloc(2 * MB, 121)); assert.equal(load(pair.current, cwd, file, 2 * MB).bytes, 2 * MB); }
      assert.equal(pair.history.bytes, 6 * MB); assert.equal(pair.current.bytes, 6 * MB);
      const before = { ...pair.history.endpointBudget }; load(pair.history, cwd, 'history/0'); load(pair.current, cwd, 'current/0', 2 * MB);
      assert.deepEqual(pair.history.endpointBudget, before, 'hits never charge shared counters twice'); revalidate(pair.history); revalidate(pair.current);
    });
    test('endpoint-each-eight-MiB-boundary-plus-one-and-per-file-caps', () => {
      for (const role of ['history', 'current']) {
        const cwd = fs.realpathSync.native(root()), pair = cacheApi.createEndpointDeliveryCaches(), cache = pair[role], limit = role === 'history' ? MB : 2 * MB;
        for (let i = 0; i < 8 * MB / limit; i++) { const file = 'data/' + i; write(cwd, file, Buffer.alloc(limit, 97)); load(cache, cwd, file, limit); }
        assert.equal(cache.bytes, 8 * MB); const before = { ...cache.endpointBudget }; write(cwd, 'plus-one', 'x'); rejected(() => load(cache, cwd, 'plus-one', limit)); assert.deepEqual(cache.endpointBudget, before);
        write(cwd, 'too-large', Buffer.alloc(limit + 1, 98)); assert.throws(() => load(cache, cwd, 'too-large', limit), error => error.code === 'clock-source-limit'); assert.deepEqual(cache.endpointBudget, before);
      }
    });
    test('endpoint-shared-sixteen-MiB-boundary-is-finite', () => {
      const cwd = fs.realpathSync.native(root()), pair = cacheApi.createEndpointDeliveryCaches();
      for (const role of ['history', 'current']) for (let i = 0; i < 8; i++) { const file = role + '/' + i; write(cwd, file, Buffer.alloc(MB, 99)); load(pair[role], cwd, file); }
      assert.equal(pair.history.endpointBudget.bytes, 16 * MB); const before = { ...pair.history.endpointBudget };
      // Production creates exactly two caches; a private third cache exercises the shared guard independently.
      const third = cacheApi.createEndpointDeliveryCache(pair.history.endpointBudget); write(cwd, 'extra-byte', 'x'); rejected(() => load(third, cwd, 'extra-byte')); assert.deepEqual(pair.history.endpointBudget, before); assert.equal(third.files.size, 0);
    });
    test('endpoint-shared-existing-and-absent-entry-caps-and-hit-accounting', () => {
      const cwd = fs.realpathSync.native(root()), pair = cacheApi.createEndpointDeliveryCaches(); fs.mkdirSync(path.join(cwd, 'missing'));
      for (let i = 0; i < 1024; i++) { const cache = i % 2 ? pair.history : pair.current, file = 'files/' + i; write(cwd, file, 'x'); load(cache, cwd, file); load(cache, cwd, 'missing/' + i); }
      assert.equal(pair.history.endpointBudget.existing, 1024); assert.equal(pair.history.endpointBudget.absent, 1024); const before = { ...pair.history.endpointBudget };
      load(pair.current, cwd, 'files/0'); load(pair.current, cwd, 'missing/0'); assert.deepEqual(pair.history.endpointBudget, before);
      write(cwd, 'files/extra', 'x'); rejected(() => load(pair.history, cwd, 'files/extra')); rejected(() => load(pair.current, cwd, 'missing/extra')); assert.deepEqual(pair.history.endpointBudget, before);
    });
    test('endpoint-both-cache-rereads-detect-mutation-removal-and-absent-creation', () => {
      for (const role of ['history', 'current']) {
        const cwd = fs.realpathSync.native(root()), cache = cacheApi.createEndpointDeliveryCaches()[role]; write(cwd, 'present', 'before'); load(cache, cwd, 'present'); load(cache, cwd, 'absent'); revalidate(cache);
        write(cwd, 'present', 'after'); assert.throws(() => revalidate(cache), error => error.code === 'clock-source-unstable'); write(cwd, 'present', 'before'); revalidate(cache);
        fs.unlinkSync(path.join(cwd, 'present')); assert.throws(() => revalidate(cache), error => error.code === 'clock-source-unstable'); write(cwd, 'present', 'before');
        write(cwd, 'absent', 'new'); assert.throws(() => revalidate(cache), error => error.code === 'clock-source-unstable'); fs.unlinkSync(path.join(cwd, 'absent')); revalidate(cache);
      }
    });
    test('endpoint-current-cache-glob-growth-is-revalidated', () => {
      const cwd = fs.realpathSync.native(root()), git = args => require('./forge-git-process').git(cwd, args); git(['init', '--quiet']); write(cwd, 'src/one.js', 'module.exports=1;' + String.fromCharCode(10)); git(['add', '.']); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture']);
      const envelope = { revision: git(['rev-parse', 'HEAD']).trim(), workspace: [] }, pair = cacheApi.createEndpointDeliveryCaches(), options = { deliveryCache: pair.current, proofMode: 'current-source-strict' };
      assert.deepEqual(cacheApi.expandedCaptureScope(options, envelope, cwd, ['src/**']).scope, ['src/one.js']); cacheApi.revalidateGlobScopes(options); write(cwd, 'src/two.js', 'module.exports=2;' + String.fromCharCode(10)); assert.throws(() => cacheApi.revalidateGlobScopes(options), error => error.code === 'delivery-current-source-changed');
    });

    test('endpoint-large-current-source-shares-ordinary-and-endpoint-eight-MiB-limits', () => {
      const cwd = fs.realpathSync.native(root()), git = args => require('./forge-git-process').git(cwd, args), file = 'src/large.txt';
      git(['init', '--quiet']); git(['config', 'core.autocrlf', 'false']); write(cwd, file, Buffer.alloc(2 * MB + 1, 120)); git(['add', '.']); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'large-source-fixture']);
      const envelope = { code_dir: cwd, revision: git(['rev-parse', 'HEAD']).trim(), workspace: [] }, pair = cacheApi.createEndpointDeliveryCaches();
      const options = { cwd, codeDir: cwd, deliveryCache: pair.current, proofMode: 'current-source-strict' };
      cacheApi.validateCurrentSources(options, envelope, [file]); assert.equal(pair.current.files.size, 1); assert.equal(pair.current.bytes, 2 * MB + 1); revalidate(pair.current);
      const ordinary = { files: new Map(), hashes: new Map(), blobs: new Map(), bytes: 0 };
      cacheApi.validateCurrentSources({ ...options, deliveryCache: ordinary }, envelope, [file]); assert.equal(ordinary.files.size, 1); assert.equal(ordinary.bytes, 2 * MB + 1); revalidate(ordinary);
      write(cwd, file, Buffer.alloc(2 * MB + 1, 121)); assert.throws(() => revalidate(pair.current), error => error.code === 'clock-source-unstable');
      const bounded = cacheApi.createEndpointDeliveryCaches(), counters = { ...bounded.current.endpointBudget }; write(cwd, file, Buffer.alloc(8 * MB + 1, 122));
      assert.throws(() => cacheApi.validateCurrentSources({ ...options, deliveryCache: bounded.current }, envelope, [file]), error => error.code === 'clock-source-limit'); assert.equal(bounded.current.files.size, 0); assert.equal(bounded.current.bytes, 0); assert.deepEqual(bounded.current.endpointBudget, counters, 'oversize source is refused before admission');
    });
    test('current-source-binds-clean-tracked-svn-dependencies-outside-the-dirty-overlay', () => {
      const { pathToFileURL } = require('node:url');
      const vcs = require('./forge-vcs'), codeRoots = require('./forge-code-roots');
      const svn = (bin, cwd, args) => {
        const child = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true });
        assert.equal(child.status, 0, child.error?.message || child.stderr);
      };
      const temp = fs.realpathSync.native(root()), repo = path.join(temp, 'repo'), wc = path.join(temp, 'wc');
      svn('svnadmin', temp, ['create', repo]);
      svn('svn', temp, ['checkout', pathToFileURL(repo).href, wc]);
      const dependency = 'LocaleDecimal.cjs', output = 'result.cjs';
      write(wc, dependency, 'module.exports = 7;\n');
      write(wc, output, 'module.exports = 0;\n');
      write(wc, 'check.cjs', "require('node:assert/strict').equal(require('./result.cjs'), 8); console.log('PASS linked dependency returned eight');\n");
      svn('svn', wc, ['add', dependency, output, 'check.cjs']);
      svn('svn', wc, ['commit', '-m', 'seed fixture']);
      svn('svn', wc, ['update']);
      write(wc, output, "module.exports = require('./LocaleDecimal.cjs') + 1;\n");
      const owner = fs.realpathSync.native(wc);
      const contract = codeRoots.validateContract({ schema_version: 2, primary_root_id: 'product', owner,
        code_roots: [{ id: 'product', path: owner, vcs: 'svn' }] });
      const plan = `---
roots_schema: 2
primary_root_id: product
depends: []
code_roots:
  - id: product
    path: "${owner.replace(/\\/g, '/')}"
    vcs: svn
writes:
  - "product::${output}"
verify: "node check.cjs"
must_haves:
  truths:
    - "The linked dependency returns eight."
  artifacts:
    - path: "product::${output}"
      provides: "Linked result"
      min_lines: 1
  key_links:
    - from: "product::${output}"
      to: "product::${dependency}"
      via: "require"
expected_output:
  - "product::${output}"
---\n`;
      const unit = { type: 'task', id: 'T01', slice: 'S01', milestone: 'M001' };
      const capture = require('./forge-verify').captureRootDelivery(contract, plan, { unit });
      assert(capture.passed);
      const gate = capture.gate.roots[0], artifact = capture.artifacts[0];
      assert(!gate.workspace.some(row => row.path === dependency));
      assert.deepEqual(gate.svn_source_bindings.files, [{ path: dependency, hash: hash('module.exports = 7;\n') }]);
      assert.match(gate.svn_source_bindings.baseline_sha256, /^[a-f0-9]{64}$/);
      assert.deepEqual(gate.svn_source_bindings, artifact.svn_source_bindings);
      const scope = [`product::${output}`, `product::${dependency}`];
      const options = () => ({ cwd: owner, codeDir: owner, executionContract: contract, completionAt: Date.now(),
        proofMode: 'current-source-strict', deliveryCache: cacheApi.createEndpointDeliveryCaches().current,
        currentHashReader: (cwd, file) => vcs.hashPath(cwd, file, { vcs: 'svn' }) });
      const read = envelope => cacheApi.validateCurrentSources(options(), envelope, scope, scope);
      assert(read(gate).some(row => row.path === dependency));
      if (process.platform === 'win32') {
        const alias = dependency.toLowerCase();
        const aliasScope = [...scope, `product::${alias}`];
        const linked = cacheApi.validateCurrentSources(options(), gate, aliasScope, aliasScope);
        assert(linked.some(row => row.path === alias && row.hash === gate.svn_source_bindings.files[0].hash));
      }
      const fabricated = structuredClone(gate);
      fabricated.svn_source_bindings.files[0].hash = 'a'.repeat(64);
      assert.throws(() => read(fabricated), error => error.code === 'delivery-source-policy-unproven');
      const { sha256: originalDigest, ...forgedBody } = fabricated.svn_source_bindings;
      fabricated.svn_source_bindings.sha256 = hash(JSON.stringify(forgedBody));
      assert.notEqual(fabricated.svn_source_bindings.sha256, originalDigest);
      assert.throws(() => read(fabricated), error => error.code === 'delivery-current-source-changed');
      const planFile = '.gsd/SVN-PLAN.md', verifyFile = '.gsd/SVN-VERIFICATION.json', artifactFile = '.gsd/SVN-ARTIFACT.json';
      write(wc, planFile, plan);
      const inventory = delivery.inventoryPlan(plan, planFile, unit);
      const input = { schema_version: 2, unit, plan: planFile, plan_fingerprint: hash(plan), execution_contract: contract,
        bindings: inventory.criteria.map(row => row.origin === 'artifact'
          ? { criterion_id: row.id, coverage: 'structural', root_id: 'product', source: { kind: 'artifact', path: artifactFile, property: 'exists', row_index: 0 } }
          : { criterion_id: row.id, coverage: 'behavioral', root_id: 'product', source: { kind: 'verification', path: verifyFile, check_index: 0 } }) };
      const build = (verification, structure) => delivery.buildDelivery(input, { ownerRoot: owner, codeDir: owner,
        sourceEnvelopes: { [verifyFile]: verification, [artifactFile]: structure } });
      const original = build(gate, artifact);
      assert(original.criteria.every(row => row.status === 'verificado'));
      const artifactCriterion = inventory.criteria.find(row => row.origin === 'artifact').id;
      const byCriterion = result => result.criteria.find(row => row.id === artifactCriterion);
      const incomplete = { ...artifact, result: { ...artifact.result, passed: false } };
      assert.equal(byCriterion(build(gate, incomplete)).status, 'verificado');
      incomplete.result.svn_source_bindings_consistent = false;
      assert.notEqual(byCriterion(build(gate, incomplete)).status, 'verificado');
      const forgedArtifact = { ...artifact, svn_source_bindings: fabricated.svn_source_bindings };
      const tampered = build(fabricated, forgedArtifact);
      assert.notEqual(original.delivery_fingerprint, tampered.delivery_fingerprint, 'coherent substitution changes the canonical projection');
      const old = structuredClone(gate);
      delete old.svn_source_bindings;
      assert.throws(() => read(old), error => error.code === 'delivery-current-source-binding-missing');
      const historicalBinding = structuredClone(gate);
      delete historicalBinding.svn_source_bindings.baseline_sha256;
      const { sha256: priorHash, ...priorFields } = historicalBinding.svn_source_bindings;
      historicalBinding.svn_source_bindings.sha256 = hash(JSON.stringify(priorFields));
      assert.notEqual(historicalBinding.svn_source_bindings.sha256, priorHash);
      assert(read(historicalBinding).some(row => row.path === dependency));
      const sourcePolicy = require('./forge-delivery-source-policy');
      const snapshot = () => require('./forge-surgical-reset').captureAttemptSnapshot(wc);
      fs.appendFileSync(path.join(wc, 'check.cjs'), '\n// unrelated revision\n');
      svn('svn', wc, ['commit', 'check.cjs', '-m', 'update unrelated source']);
      const first = snapshot();
      const scopedBefore = sourcePolicy.captureSvnSources(wc, first, [dependency]);
      svn('svn', wc, ['update', '-r', '2', dependency]);
      const second = snapshot();
      const scopedAfter = sourcePolicy.captureSvnSources(wc, second, [dependency]);
      assert.equal(first.start_sha, second.start_sha, 'updating one path preserves the mixed checkout range');
      assert.deepEqual(scopedBefore.files, scopedAfter.files, 'updating the dependency preserves its bytes');
      assert.notEqual(scopedBefore.baseline_sha256, scopedAfter.baseline_sha256);
      assert.notEqual(scopedBefore.sha256, scopedAfter.sha256);
      write(wc, dependency, 'module.exports = 37;\n');
      assert.throws(() => read(gate), error => error.code === 'delivery-current-source-changed');
      const history = cacheApi.historicalCapture(options(), 'evidence.json', { value: gate, sha256: 'a'.repeat(64) }, scope, unit, scope);
      assert.equal(history.revision, gate.revision);
      assert(history.source_bindings.some(row => row.path === dependency && row.hash === hash('module.exports = 7;\n')));
    });
    test('current-source-accepts-a-declared-write-captured-as-removed-only-while-absent', () => {
      const cwd = fs.realpathSync.native(root()), git = args => require('./forge-git-process').git(cwd, args), file = 'src/removed.d.ts';
      git(['init', '--quiet']); write(cwd, file, 'declare module "x";' + String.fromCharCode(10)); write(cwd, 'src/kept.ts', 'export {};' + String.fromCharCode(10)); git(['add', '.']); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'removal-fixture']);
      const revision = git(['rev-parse', 'HEAD']).trim(), fresh = () => ({ files: new Map(), hashes: new Map(), blobs: new Map(), bytes: 0 });
      const options = () => ({ cwd, codeDir: cwd, deliveryCache: fresh(), proofMode: 'current-source-strict' });
      fs.unlinkSync(path.join(cwd, file));
      const snap = require('./forge-surgical-reset').captureAttemptSnapshot(cwd);
      const removed = { code_dir: cwd, revision, workspace: snap.pre_dirty,
        source_inventory: require('./forge-delivery-source-policy').capture(cwd, snap) };
      assert.deepEqual(removed.source_inventory.removed, [file]);
      cacheApi.validateCurrentSources(options(), removed, [file, 'src/kept.ts']);
      const { source_inventory, ...legacy } = removed;
      assert.throws(() => cacheApi.validateCurrentSources(options(), legacy, [file]),
        error => error.code === 'delivery-current-source-binding-missing', 'legacy null alone does not prove removal');
      assert.throws(() => cacheApi.validateCurrentSources(options(), removed, [file, 'src/kept.ts'], [file]),
        error => error.code === 'delivery-current-source-binding-missing', 'a required path stays required when also declared as a write');
      const unknown = 'src/never-tracked.ts';
      assert.throws(() => cacheApi.validateCurrentSources(options(), { ...legacy, workspace: [{ path: unknown, hash: null }] }, [unknown]),
        error => error.code === 'delivery-current-source-binding-missing', 'a null row without a tracked preimage is not a deletion');
      assert.throws(() => cacheApi.validateCurrentSources(options(), { code_dir: cwd, revision, workspace: [] }, [file]), error => error.code === 'delivery-current-source-changed', 'a removal the capture did not record is drift');
      write(cwd, file, 'declare module "y";' + String.fromCharCode(10));
      assert.throws(() => cacheApi.validateCurrentSources(options(), removed, [file]), error => error.code === 'delivery-current-source-changed', 'a captured removal that reappears is drift');
      const history = cacheApi.historicalCapture({ cwd, codeDir: cwd, completionAt: Date.now(), deliveryCache: fresh() }, 'envelope.json', { value: { ...removed, captured_at: new Date(Date.now() - 1000).toISOString() }, sha256: 'a'.repeat(64) }, [file, 'src/kept.ts'], { type: 'task', id: 'T01', slice: 'S01', milestone: 'M001' });
      assert.deepEqual(history.source_bindings.find(b => b.path === file), { path: file, hash: null }, 'the captured removal binds as null');
      assert.match(history.source_bindings.find(b => b.path === 'src/kept.ts').hash, /^[a-f0-9]{40,64}$/);
      assert.throws(() => cacheApi.historicalCapture({ cwd, codeDir: cwd, completionAt: Date.now(), deliveryCache: fresh() }, 'envelope.json', { value: { ...legacy, workspace: [{ path: file, hash: 'not-a-hash' }], captured_at: new Date(Date.now() - 1000).toISOString() }, sha256: 'a'.repeat(64) }, [file], { type: 'task', id: 'T01', slice: 'S01', milestone: 'M001' }), error => error.code === 'delivery-current-source-binding-missing', 'a malformed captured hash still refuses');
    });

    test('current-source-accepts-a-declared-transient-write-absent-at-revision-and-now', () => {
      const cwd = fs.realpathSync.native(root()), git = args => require('./forge-git-process').git(cwd, args), probe = 'src/probe.ts';
      git(['init', '--quiet']);
      const ignored = 'src/ignored.ts';
      write(cwd, '.gitignore', ignored + '\n');
      write(cwd, 'src/kept.ts', 'export {};\n');
      git(['add', '.']);
      git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'transient-fixture']);
      const revision = git(['rev-parse', 'HEAD']).trim(), fresh = () => ({ files: new Map(), hashes: new Map(), blobs: new Map(), bytes: 0 });
      const options = () => ({ cwd, codeDir: cwd, deliveryCache: fresh(), proofMode: 'current-source-strict' });
      write(cwd, probe, 'export {};\n');
      fs.unlinkSync(path.join(cwd, probe));
      write(cwd, ignored, 'export {};\n');
      const snap = require('./forge-surgical-reset').captureAttemptSnapshot(cwd);
      const captured = { code_dir: cwd, revision, workspace: snap.pre_dirty, source_inventory: require('./forge-delivery-source-policy').capture(cwd, snap) };
      fs.unlinkSync(path.join(cwd, ignored));
      assert.deepEqual(captured.workspace.filter(r => r.path === probe), []);
      assert.deepEqual(cacheApi.validateCurrentSources(options(), captured, [probe, 'src/kept.ts']).find(b => b.path === probe), { path: probe, hash: null });
      assert.throws(() => cacheApi.validateCurrentSources(options(), captured, [probe], [probe]),
        error => /^delivery-(current-source-changed|current-source-binding-missing|revision-unreadable)$/.test(error.code), 'a required source must exist');
      const historyOf = (envelope, scope) => cacheApi.historicalCapture(
        { cwd, codeDir: cwd, completionAt: Date.now(), deliveryCache: fresh() },
        'envelope.json', { value: { ...envelope, captured_at: new Date(Date.now() - 1000).toISOString() }, sha256: 'a'.repeat(64) },
        scope, { type: 'task', id: 'T01', slice: 'S01', milestone: 'M001' },
      );
      const history = historyOf(captured, [probe, 'src/kept.ts']);
      assert.deepEqual(history.source_bindings.find(b => b.path === probe), { path: probe, hash: null }, 'the transient write binds as absent');
      assert.throws(() => historyOf({ ...captured, source_inventory: undefined }, [probe]), { code: 'delivery-revision-unreadable' });
      assert.throws(() => historyOf(captured, [ignored]), { code: 'delivery-revision-unreadable' });
      assert.throws(() => cacheApi.validateCurrentSources(options(), captured, [ignored]), { code: 'delivery-current-source-changed' });
      assert.throws(() => historyOf(captured, ['src/kept.ts/other.ts']), { code: 'delivery-revision-unreadable' });
      if (process.platform === 'win32') {
        assert.throws(() => historyOf(captured, ['SRC/KEPT.ts']), { code: 'delivery-revision-unreadable' });
        assert.throws(() => cacheApi.validateCurrentSources(options(), captured, [probe], ['SRC/PROBE.ts']),
          { code: 'delivery-current-source-changed' });
      }
      write(cwd, probe, 'export const left = 1;' + String.fromCharCode(10));
      assert.throws(() => cacheApi.validateCurrentSources(options(), captured, [probe]), error => error.code === 'delivery-current-source-changed', 'a transient write that reappears uncaptured is drift');
    });

    test('historical-source-does-not-promote-a-failed-git-filter-to-removal', () => {
      const cwd = fs.realpathSync.native(root()), git = args => require('./forge-git-process').git(cwd, args), file = 'src/retired.txt';
      git(['init', '--quiet']);
      write(cwd, file, 'original\n');
      git(['add', '.']);
      git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'removal-filter-fixture']);
      write(cwd, '.gitattributes', '*.txt filter=broken\n');
      git(['config', 'filter.broken.clean', 'exit 7']);
      git(['config', 'filter.broken.required', 'true']);
      write(cwd, file, 'modified with the required filter broken\n');
      const snapshot = require('./forge-surgical-reset').captureAttemptSnapshot(cwd);
      assert.deepEqual(snapshot.pre_dirty.find(row => row.path === file), { path: file, hash: null });
      const inventory = require('./forge-delivery-source-policy').capture(cwd, snapshot);
      assert.equal(inventory.removed, undefined);
      const captured = { code_dir: cwd, revision: snapshot.start_sha, workspace: snapshot.pre_dirty,
        source_inventory: inventory, captured_at: new Date().toISOString() };
      assert.throws(() => cacheApi.historicalCapture({ cwd, codeDir: cwd, completionAt: Date.now(),
        deliveryCache: cacheApi.createEndpointDeliveryCache() }, 'envelope.json', { value: captured, sha256: 'a'.repeat(64) },
      [file], { type: 'task', id: 'T01', slice: 'S01', milestone: 'M001' }),
      error => error.code === 'delivery-current-source-binding-missing');
    });
    test('endpoint-caller-cannot-inject-cache-or-budget-overrides', () => {
      const f = setup(), options = { cwd: f.cwd, milestone: M, now: BASE + 12 }, expected = clock.readEndpointProof(options), hostile = { ...options };
      for (const name of ['deliveryCache', 'endpointBudget', 'historyCache', 'currentCache', 'maxBytes']) Object.defineProperty(hostile, name, { get() { throw new Error('caller override must never be read'); } });
      assert.deepEqual(clock.readEndpointProof(hostile), expected);
    });
  }
} finally { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`PASS milestone-clock-complete: ${count} named checks; bounded readonly evidence and temporary real Git, no network`);
