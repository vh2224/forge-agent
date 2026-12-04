'use strict';
// A run record registered without any host binding (`forge-runs --add` without
// --observed-owner, or an older version) has no canonical way to change owner:
// inspect/resume refuse owner-resume-binding-unknown and the protected sidecar
// window refuses protected-owner-session-required forever. Adoption is explicit:
// --adopt-unbound-binding with both caller attestations binds the observed owner,
// preserving every other field; without the flag the refusal is unchanged.
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const runs = require('../forge-runs'), controller = require('../forge-unit-controller'), state = require('../forge-state');

const base = fs.realpathSync.native(os.tmpdir());
const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'forge-unbound-adoption-')));
const id = 'M-20260801000000-unbound-adoption', session = 'fixture-codex-thread-unbound';
const savedEnv = { thread: process.env.CODEX_THREAD_ID, session: process.env.CODEX_SESSION_ID };
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const options = { prefsReader: () => ({ ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } }) };
const request = (extra = {}) => ({ milestone: id, unit: 'execute-task/T01', host_runtime: 'codex', owner_token: 'unbound-owner',
  session: 'not-used-to-authorize-heartbeat', ...extra });
let serial = 0;

function identity(value = session) {
  delete process.env.CODEX_THREAD_ID; delete process.env.CODEX_SESSION_ID;
  if (value) process.env.CODEX_THREAD_ID = value;
}
// A milestone at a canonical completed boundary whose record then loses every
// binding field, exactly the shape `--add` without --observed-owner writes.
function unboundFixture(label, recordSession = 'prior-ended-' + label, extra = {}) {
  const cwd = path.join(lab, 'owner-' + (++serial)); fs.mkdirSync(path.join(cwd, '.gsd', 'milestones', id), { recursive: true });
  state.write(cwd, { milestone: id, kind: 'milestone', phase: 'execute-task', active_slice: 'S01', active_task: 'T01', next_action: 'execute', auto_mode: 'on' });
  runs.add(cwd, { id, kind: 'milestone', session_id: session, host_runtime: 'codex', owner_session_source: 'CODEX_THREAD_ID', started_at: 1000, last_heartbeat: 1000 });
  const begin = controller.begin(cwd, request({ idempotency_key: label + '-begin' }), options);
  assert.equal(begin.ok, true, label + ' begin');
  const done = controller.complete(cwd, request({ owner_token: begin.owner_token, generation: begin.generation,
    idempotency_key: label + '-complete', result: { status: 'succeeded', output: { files: [] } } }), options);
  assert.equal(done.ok, true, label + ' complete');
  const file = runs.runFile(cwd, id), row = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete row.host_runtime; delete row.owner_session_source;
  Object.assign(row, { session_id: recordSession, active: false, touched: ['src/kept.js'] }, extra);
  fs.writeFileSync(file, JSON.stringify(row, null, 2));
  return cwd;
}
const recordHash = cwd => sha(fs.readFileSync(runs.runFile(cwd, id)));
const inspect = (cwd, extra = {}) => runs.inspectOwnerResume(cwd, id, { hostRuntime: 'codex', ...extra });
function untouched(cwd, fn, reason) {
  const before = recordHash(cwd);
  assert.throws(fn, error => error.code === reason, reason);
  assert.equal(recordHash(cwd), before, reason + ' preserves the record byte for byte');
}

try {
  identity();
  // 1. Without the explicit flag nothing changes: the #367 refusal stands.
  const plain = unboundFixture('plain');
  assert.equal(runs.knownResumeBinding(runs.get(plain, id)), false);
  assert.equal(runs.unboundResumeRecord(runs.get(plain, id)), true);
  untouched(plain, () => inspect(plain), 'owner-resume-binding-unknown');
  untouched(plain, () => runs.resumeOwner(plain, id, { hostRuntime: 'codex', expectedRecordSha256: recordHash(plain),
    confirmOwnerStopped: true, confirmWorkspaceQuiescent: true }), 'owner-resume-binding-unknown');

  // 2. Inspection with the flag reports the adoption and its attestations, read-only.
  const before = recordHash(plain), seen = inspect(plain, { adoptUnboundBinding: true });
  assert.equal(seen.status, 'unbound-adoption');
  assert.equal(seen.previous_host, null);
  assert.equal(seen.record_sha256, before);
  assert.deepEqual(seen.required_attestations, ['owner-stopped', 'workspace-quiescent']);
  assert.equal(recordHash(plain), before, 'inspection never writes');

  // 3. Both attestations stay mandatory, even when the recorded session equals the observer.
  const adoptOptions = cwd => ({ hostRuntime: 'codex', expectedRecordSha256: recordHash(cwd), adoptUnboundBinding: true,
    confirmOwnerStopped: true, confirmWorkspaceQuiescent: true });
  untouched(plain, () => runs.resumeOwner(plain, id, { ...adoptOptions(plain), confirmOwnerStopped: false }), 'owner-resume-owner-stop-attestation-required');
  untouched(plain, () => runs.resumeOwner(plain, id, { ...adoptOptions(plain), confirmWorkspaceQuiescent: false }), 'owner-resume-workspace-quiescent-attestation-required');
  const sameSession = unboundFixture('same-session', session);
  untouched(sameSession, () => runs.resumeOwner(sameSession, id, { ...adoptOptions(sameSession), confirmOwnerStopped: false }),
    'owner-resume-owner-stop-attestation-required');

  // 4. A partially bound record is not "never bound": still refused with the flag.
  const partial = unboundFixture('partial', undefined, { owner_session_source: null });
  untouched(partial, () => inspect(partial, { adoptUnboundBinding: true }), 'owner-resume-binding-unknown');
  untouched(partial, () => runs.resumeOwner(partial, id, adoptOptions(partial)), 'owner-resume-binding-unknown');

  // 5. The usual quiescence rules still apply to an adoption.
  const locked = unboundFixture('file-lock');
  fs.mkdirSync(path.join(locked, '.gsd/forge/file-locks'), { recursive: true });
  fs.writeFileSync(path.join(locked, '.gsd/forge/file-locks/unknown.json'), '{}');
  untouched(locked, () => runs.resumeOwner(locked, id, adoptOptions(locked)), 'owner-resume-file-lock-present');
  const stale = unboundFixture('snapshot-race'), staleOptions = adoptOptions(stale);
  runs.update(stale, id, { last_heartbeat: Date.now() + 1 });
  untouched(stale, () => runs.resumeOwner(stale, id, staleOptions), 'owner-resume-snapshot-changed');

  // 6. Explicit adoption binds the observed owner and keeps everything else.
  const priorRow = runs.get(plain, id), adopted = runs.resumeOwner(plain, id, adoptOptions(plain));
  assert.equal(adopted.status, 'adopted');
  const row = runs.get(plain, id);
  assert.equal(row.session_id, session);
  assert.equal(row.host_runtime, 'codex');
  assert.equal(row.owner_session_source, 'CODEX_THREAD_ID');
  assert.equal(row.active, true);
  assert.deepEqual(row.touched, priorRow.touched, 'unrelated metadata is preserved');
  assert.equal(runs.knownResumeBinding(row), true, 'the adopted record is a known binding from now on');
  const evidence = row.owner_resume_history.at(-1);
  assert.equal(evidence.kind, 'unbound-binding-adoption');
  assert.equal(evidence.previous_host_runtime, null);
  assert.equal(evidence.previous_owner_stopped_attested, true);
  assert.equal(evidence.workspace_quiescent_attested, true);
  assert.equal(evidence.os_process_death_proven, false);
  assert.equal(evidence.previous_record_sha256, before);
  assert.equal(inspect(plain).status, 'same-owner-active', 'after adoption the ordinary owner inspection applies');

  // 7. CLI: the flag is accepted only by inspect/resume and reaches the same code.
  const cli = path.join(__dirname, '..', 'forge-runs.js'), cliCwd = unboundFixture('cli');
  const env = { ...process.env, CODEX_THREAD_ID: session };
  const run = args => spawnSync(process.execPath, [cli, ...args, '--cwd', cliCwd], { env, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const refused = run(['--inspect-owner-resume', id, '--observed-owner', '--host-runtime', 'codex']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /owner-resume-binding-unknown/);
  const shown = run(['--inspect-owner-resume', id, '--observed-owner', '--host-runtime', 'codex', '--adopt-unbound-binding']);
  assert.equal(shown.status, 0, shown.stderr);
  const shownJson = JSON.parse(shown.stdout);
  assert.equal(shownJson.status, 'unbound-adoption');
  const resumed = run(['--resume-owner', id, '--observed-owner', '--host-runtime', 'codex', '--adopt-unbound-binding',
    '--expected-record-sha256', shownJson.record_sha256, '--confirm-owner-stopped', '--confirm-workspace-quiescent']);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).status, 'adopted');
  assert.equal(runs.get(cliCwd, id).host_runtime, 'codex');
  console.log('forge-runs unbound adoption: ok');
} finally {
  if (savedEnv.thread === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = savedEnv.thread;
  if (savedEnv.session === undefined) delete process.env.CODEX_SESSION_ID; else process.env.CODEX_SESSION_ID = savedEnv.session;
  fs.rmSync(lab, { recursive: true, force: true });
}
