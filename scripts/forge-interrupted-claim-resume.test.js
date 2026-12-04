'use strict';
// A recipient of an uninvoked-begin interruption may stop before opening its new
// begin. The retained task claim then sits on the verified administrative
// boundary. A later stopped-owner transfer must carry that exact claim, while any
// other claim, a newer re-record or changed evidence still refuses.
// Disposable fixtures only: no native Agent, provider or receipt is involved.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const lab = require('./forge-code-roots.test'), roots = require('./forge-code-roots'), claims = require('./forge-write-claim');
const controller = require('./forge-unit-controller'), runs = require('./forge-runs');

const milestone = 'M001', slice = 'S01', host = 'codex', task = 'T01', unit = 'execute-task/' + task;
const sort = value => Array.isArray(value) ? value.map(sort) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
const digest = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(sort(value))).digest('hex');
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
const prefsReader = () => ({ ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } });

function scenario() {
  const f = lab.fixture(), home = path.join(f.dir, 'home'); fs.mkdirSync(home);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_THREAD_ID: 'claim-owner-a' }); delete process.env.FORGE_HOME;
  const contract = roots.validateContract({ ...f.contract, code_roots: [f.contract.code_roots[0]] });
  put(path.join(f.owner, '.gsd/forge-prefs.jsonc'), '{}');
  put(path.join(f.owner, `.gsd/milestones/${milestone}/slices/${slice}/tasks/${task}/${task}-PLAN.md`), lab.plan(contract).replace('id: T-roots', 'id: ' + task));
  require('./forge-state').write(f.owner, { milestone, phase: 'idle', active_slice: slice, active_task: '—', auto_mode: 'off' });
  runs.add(f.owner, { id: milestone, kind: 'milestone', session_id: process.env.CODEX_THREAD_ID, owner_session_source: 'CODEX_THREAD_ID',
    host_runtime: host, active: true, root: f.owner, cwd: f.owner });
  const claim = claims.normalizeClaim({ schema_version: 2, source: 'plan-writes', unit, execution_contract: contract,
    paths: [{ root_id: contract.primary_root_id, path: 'same.txt' }] });
  runs.update(f.owner, milestone, { write_claim: claim });
  const key = 'interrupted-claim:' + task;
  const begun = controller.begin(f.owner, { milestone, slice, unit, host_runtime: host, owner_token: 'claim-owner-a', idempotency_key: key,
    state_patch: { active_slice: slice } }, { prefsReader });
  assert.equal(begun.ok, true);
  // Session B settles the stopped owner A's never-invoked begin and becomes owner.
  process.env.CODEX_THREAD_ID = 'claim-owner-b';
  const before = runs.inspectOwnerResume(f.owner, milestone, { hostRuntime: host, expectedSession: process.env.CODEX_THREAD_ID });
  const begin = controller.lookupRecord(f.owner, 'transaction', key);
  const settled = runs.settleInterruptedOwner(f.owner, milestone, { hostRuntime: host, expectedSession: process.env.CODEX_THREAD_ID, prefsReader,
    expectedRecordSha256: before.record_sha256, lineage: { begin_key: key, begin_checksum: digest(begin), successors: [] },
    inspectInterruption: ({ begin: row }) => ({ begin_key: row.idempotency_key, begin_checksum: digest(row), invocation_status: 'not-invoked',
      receipt_path: null, saved_response: 'none-observed', roots: [{ root_id: 'owner', path: f.owner }, { root_id: contract.primary_root_id, path: f.a }], pending_questions: [],
      observation_reference: 'disposable fixture: dispatch refused before any native window, zero provider calls' }),
    processProbe: () => 'stopped',
    reconcileRoots: ({ root }) => ({ root_id: root.root_id, process_stopped: true, reconciled: true }),
    attestOwnerInterruption: challenge => ({ challenge_sha256: digest(challenge), previous_owner_stopped: true, workspace_quiescent: true,
      reference: 'disposable fixture trusted-host attestation, not imported consent' }) });
  assert.equal(settled.status, 'interrupted-and-transferred');
  assert.equal(JSON.stringify(runs.get(f.owner, milestone).write_claim), JSON.stringify(claim), 'settle preserves the claim');
  // B stops before its new begin. Session C now takes over.
  process.env.CODEX_THREAD_ID = 'claim-owner-c';
  return { f, claim, contract, terminal: settled.interruption.terminals[0].key };
}
const resume = f => {
  const observed = runs.inspectOwnerResume(f.owner, milestone, { hostRuntime: host, expectedSession: process.env.CODEX_THREAD_ID });
  assert.equal(observed.status, 'transfer-required');
  return runs.resumeOwner(f.owner, milestone, { hostRuntime: host, expectedSession: process.env.CODEX_THREAD_ID,
    expectedRecordSha256: observed.record_sha256, confirmOwnerStopped: true, confirmWorkspaceQuiescent: true });
};

const saved = { ...process.env };
let checks = 0;
try {
  {
    const s = scenario();
    try {
      const retained = JSON.stringify(runs.get(s.f.owner, milestone).write_claim);
      // Negatives first, on the same history; each refusal leaves the owner unchanged.
      for (const [label, change] of [
        ['claim of another task', claim => ({ ...claim, unit: 'execute-task/T02' })],
        ['same task, other paths, original timestamp', claim => ({ ...claim, paths: [{ ...claim.paths[0], path: 'other.txt' }] })],
        ['same task re-recorded with a new generation', claim => ({ ...claim, generation: crypto.randomUUID() })],
        ['legacy claim without the execution contract', claim => { const copy = { ...claim }; delete copy.execution_contract; copy.schema_version = 1; return copy; }],
      ]) {
        runs.update(s.f.owner, milestone, { write_claim: change(JSON.parse(retained)) });
        assert.throws(() => resume(s.f), { code: 'owner-resume-claim-held' }, label);
        assert.equal(runs.get(s.f.owner, milestone).session_id, 'claim-owner-b', label + ': owner unchanged'); checks++;
      }
      runs.update(s.f.owner, milestone, { write_claim: JSON.parse(retained) });
      const moved = resume(s.f);
      assert.equal(moved.status, 'transferred');
      assert.equal(moved.record.session_id, 'claim-owner-c');
      assert.equal(JSON.stringify(moved.record.write_claim), retained, 'retained claim bytes preserved');
      const evidence = moved.record.owner_resume_history.at(-1);
      assert.equal(evidence.kind, 'stopped-owner-transfer'); assert.equal(evidence.boundary.unit, unit); checks++;
      // The new owner opens an ordinary begin of the same task.
      const again = controller.begin(s.f.owner, { milestone, slice, unit, host_runtime: host, owner_token: 'claim-owner-c',
        idempotency_key: 'interrupted-claim:again', state_patch: { active_slice: slice } }, { prefsReader });
      assert.equal(again.ok, true); checks++;
    } finally { s.f.cleanup(); }
  }
  {
    // Changed interruption evidence is never transferable.
    const s = scenario();
    try {
      const tx = controller.lookupRecord(s.f.owner, 'transaction', s.terminal);
      const file = path.join(s.f.owner, tx.boundary.result_ref), bytes = fs.readFileSync(file);
      const changed = JSON.parse(bytes); changed.summary = 'tampered'; fs.writeFileSync(file, JSON.stringify(changed));
      assert.throws(() => resume(s.f), error => ['record-conflict', 'owner-resume-claim-held'].includes(error.code));
      assert.equal(runs.get(s.f.owner, milestone).session_id, 'claim-owner-b'); checks++;
    } finally { s.f.cleanup(); }
  }
  {
    // Without the run's witness of the interruption the boundary is unproven.
    const s = scenario();
    try {
      const record = runs.get(s.f.owner, milestone);
      runs.update(s.f.owner, milestone, { owner_resume_history: record.owner_resume_history.filter(row => row.kind !== 'interrupted-owner-transfer') });
      assert.throws(() => resume(s.f), error => typeof error.code === 'string' && error.code !== 'owner-resume-owner-stop-attestation-required');
      assert.equal(runs.get(s.f.owner, milestone).session_id, 'claim-owner-b'); checks++;
    } finally { s.f.cleanup(); }
  }
  console.log('PASS ' + checks + ' retained claim on an uninvoked interruption boundary: exact claim transfers, others refuse');
} finally { process.env = saved; }
