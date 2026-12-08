'use strict';

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const roots = require('./forge-code-roots');
const runs = require('./forge-runs');
const controller = require('./forge-unit-controller');
const lease = require('./forge-unit-lease');
const sidecar = require('./forge-unit-sidecar');
const api = require('./forge-interrupted-sidecar-recovery');

const BEGIN_KEY = 'fixture-begin';
const WORKFLOW = { workflow_id: 'fixture-activity', mode: 'step' };

async function coordinator(requestFile, ready, temp, producerMode) {
  const request = JSON.parse(fs.readFileSync(requestFile));
  const activity = require('./forge-protected-owner-activity');
  const tree = require('./forge-process-tree');
  require('./forge-xllm').runExecute = async config => {
    const at = new Date().toISOString();
    fs.writeFileSync(config.resultFile, JSON.stringify({ status: 'running', protocol_version: 2,
      pid: null, adapter_pid: process.pid, heartbeat_interval_ms: 15000, dispatch_id: config.dispatchId,
      input_tokens: 1, token_method: 'heuristic-chars-4', start_sha: 'fixture', started_at: at, updated_at: at }));
    config.onBeforeSpawn?.();
    const args = ['-e', 'const fs=require("node:fs");fs.writeFileSync("same.txt","partial\\n");fs.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000);', ready];
    const options = { cwd: request.cwd, stdio: 'ignore', windowsHide: true, env: {} };
    const plan = tree.internals.planCustody(process.execPath, args, options);
    assert.equal(plan.supported, true, 'recovery fixture admission: ' + plan.reason);
    const worker = activity.currentScope().spawn(process.execPath, args, options);
    // The real core observer rewrites the raw started receipt. Native
    // enrollment pins the immutable receipt fields, and recovery pins its last bytes.
    config.onProgress({ pid: worker.pid });
    fs.writeFileSync(ready + '.reported', String(process.pid));
    return new Promise((_resolve, reject) => worker.once('error', reject));
  };
  const processTreePreparation = await tree.prepareCustody({ temp });
  const holder = setInterval(() => {}, 1000);
  try { await sidecar.runUnitSidecar(request, { processTreePreparation, retainedInterruptedProducer: producerMode === 'producer' }); }
  finally { clearInterval(holder); }
}

async function waitFor(check, label) {
  const end = Date.now() + 45_000;
  while (Date.now() < end) {
    const result = check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('SKIP: real Windows retained-job recovery requires Windows');
    return;
  }
  // Exercise the producer-backed recovery path by default. The older
  // laboratory-only profile cannot enrol a long-running publisher.
  const producerMode = !process.argv.includes('--legacy-custody');
  const fixture = require('./forge-code-roots.test').fixture(process.argv.includes('--svn') ? 'svn' : 'git');
  const env = { ...process.env };
  let child, coordinatorJoin, closed = false, verified = false;
  try {
    const home = path.join(fixture.dir, 'home');
    const local = path.join(home, 'AppData', 'Local');
    const temp = path.join(fixture.dir, 'temp');
    fs.mkdirSync(local, { recursive: true });
    fs.mkdirSync(temp);
    Object.assign(process.env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: local,
      TMP: temp, TEMP: temp, FORGE_HOME: path.resolve(__dirname, '..') });
    const milestoneDir = path.join(fixture.owner, '.gsd', 'milestones', 'M001');
    fs.mkdirSync(milestoneDir, { recursive: true });
    fs.writeFileSync(path.join(milestoneDir, 'M001-ROADMAP.md'), '# Roadmap\n- [ ] **S01: Work** `depends:[]`\n');
    const begin = controller.begin;
    let request;
    try {
      controller.begin = (cwd, args, options) => controller.beginSerial(cwd, args, { ...options, workflow: WORKFLOW });
      request = require('./forge-issues-429-432.test').activityRequest(fixture, 'claude');
    } finally { controller.begin = begin; }
    const prefsFile = path.join(fixture.owner, '.gsd', 'forge-prefs.jsonc');
    const prefs = JSON.parse(fs.readFileSync(prefsFile));
    prefs.workflow = { skip_discuss: true, skip_research: true };
    fs.writeFileSync(prefsFile, JSON.stringify(prefs));
    request.roadmapFile = path.join(milestoneDir, 'M001-ROADMAP.md');
    const resolver = require('./forge-dispatch-resolve');
    request.route = resolver.resolveDispatch({ cwd: fixture.owner, unitType: 'execute-task',
      milestoneId: request.milestoneId, unitId: request.taskId, planPath: request.planFile,
      roadmapPath: request.roadmapFile, hostRuntime: 'claude' });
    assert.equal(request.route.dispatch_allowed, true, request.route.reason_code);
    resolver.assertMilestoneContext(request);
    const requestFile = path.join(fixture.dir, 'request.json');
    const ready = path.join(fixture.dir, 'writer-ready');
    const recoveryFile = request.resultFile + '.recovery.json';
    const originalLocal = path.join(request.cwd, 'local-notes.txt');
    fs.writeFileSync(originalLocal, 'local edits before initial dispatch\n');
    const attempt = require('./forge-attempt-recovery');
    const pending = { id: 'fixture-pending', question: 'Preserve the fixture changes?', status: 'pending' };
    const resolved = { ...pending, status: 'resolved', answer: 'Preserve the exact changes.' };
    let liveQuestions = [resolved];
    require('./forge-xllm-state').saveRecovery(recoveryFile, {
      schema_version: 2, budget: 'tier-ceiling', started_at: Date.now(), unit: 'execute-task/T01',
      attempts: [], pending_questions: [pending], request_identity_sha256: roots.digest(attempt.requestIdentity(request)),
      reservations: [{ route_key: 'fixture-original-reservation' }]
    });
    fs.writeFileSync(requestFile, JSON.stringify(request));
    const runFile = runs.runFile(fixture.owner, 'M001');
    const expectedRecordSha256 = roots.digest(fs.readFileSync(runFile));
    child = cp.spawn(process.execPath, [__filename, '--coordinator', requestFile, ready, temp, ...(producerMode ? ['producer'] : [])],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env } });
    let report = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', value => { report += value; });
    coordinatorJoin = new Promise(resolve => child.once('close', code => { closed = true; resolve(code); }));
    await waitFor(() => {
      if (closed) throw new Error('Coordinator exited before worker started (' + child.exitCode + '): ' + report);
      return fs.existsSync(ready) && fs.existsSync(ready + '.reported');
    }, 'contained active worker');

    const receiptFile = request.resultFile + '.receipt.json';
    const started = fs.readFileSync(receiptFile);
    const reserved = fs.readFileSync(recoveryFile);
    assert.equal(JSON.parse(started).phase, 'started');
    if (producerMode) {
      const saved = JSON.parse(started);
      assert.equal(saved.interrupted_sidecar_producer, true);
      assert.notEqual(saved.recovery_baseline.protected_owner['.gsd/forge/events.jsonl'], saved.interrupted_sidecar_events_origin.sha256);
    }
    const birth = child.pid;
    let authorize = true;
    const windows = require('./forge-owner-transport-window');
    const deferral = path.join(windows.controlRoot(fixture.owner), 'retained-sidecar-recovery.json');
    let deferralObserved = false;
    const coordination = require('./forge-owner-window-recovery').createObservedHostAdapter({
      hostRuntime: 'claude',
      observeWriters(challenge) {
        if (producerMode && challenge.operation === 'interrupted-sidecar-reconciliation-v1') {
          assert(fs.existsSync(deferral), 'hooks remain deferred after original window retirement');
          deferralObserved = true;
        }
        return { coverage_complete: true, previous_session_sha256: challenge.scope.previous_host_session_sha256,
          previous_owner_stopped: closed, joined: closed, possible_writers: closed ? 0 : 1,
          writers: closed ? [{ state: 'joined', reference: 'original isolated coordinator handle closed' }] : [],
          reference: 'observed lifecycle of isolated fixture processes',
          ...(challenge.previous_coordinator ? { previous_coordinator: {
            pid: birth, lock_generation: challenge.previous_coordinator.lock_generation,
            state: closed ? 'joined' : 'active', reference: 'the original test child exited'
          } } : {}) };
      },
      reconcile: () => ({ reconciled: true, reference: 'fixture roots independently measured and revalidated' })
    });
    const tree = require('./forge-process-tree'), preparation = await tree.prepareCustody({ temp });
    const adapter = api.createHostAdapter({ coordination, processTreePreparation: preparation, readPendingQuestions: () => liveQuestions,
      authorizeReentry: challenge => ({ authorized: authorize,
        challenge_sha256: roots.digest(challenge), reference: 'operator approved isolated synthetic exercise' }) });
    const recover = () => require('./forge-doctor').recoverInterruptedSidecar({
      request, adapter, beginKey: BEGIN_KEY, expectedRecordSha256,
    });
    const leaseFile = lease.leaseFile(fixture.owner, 'execute-task/T01');
    const before = fs.readFileSync(leaseFile);
    await assert.rejects(recover(), error => error.code === 'interrupted-sidecar-descendants-alive');
    assert.deepEqual(fs.readFileSync(leaseFile), before);
    assert(child.kill(), 'abrupt original coordinator termination');
    await coordinatorJoin;
    const stoppedReceipt = fs.readFileSync(receiptFile);
    assert.equal(api.receiptOriginSha(JSON.parse(stoppedReceipt)), api.receiptOriginSha(JSON.parse(started)));
    const returned = request.resultFile + '.returned.json';
    fs.writeFileSync(returned, 'candidate pending validation');
    await assert.rejects(recover(), { code: 'saved-response-replay-required' });
    fs.unlinkSync(returned);
    assert.deepEqual(fs.readFileSync(leaseFile), before);
    const source = api.inspectOriginal(request, controller.lookupRecord(fixture.owner, 'transaction', BEGIN_KEY),
      runs.get(fixture.owner, 'M001'));
    const window = require('./forge-owner-window-recovery').capture({ owner: fixture.owner, request });
    let lastObservation;
    try {
      await waitFor(() => {
        lastObservation = tree.proveRetainedDescendantsStopped({ recordFile: request.resultFile + '.process-tree.jsonl',
          retainedOrigin: { ...source.retainedOrigin, coordination_generation: window.scope.custody.generation },
          binding: source.treeBinding, roots: source.rootPaths, preparation });
        return lastObservation.status === 'stopped';
      }, 'retained supervisor verification after coordinator close');
    } catch (error) {
      throw new Error(error.message + ' (' + lastObservation?.reason_code + ')');
    }
    liveQuestions = [];
    await assert.rejects(recover(), { code: 'interrupted-sidecar-questions-pending' });
    liveQuestions = [resolved, { ...resolved, answer: 'Discard the changes.' }];
    await assert.rejects(recover(), { code: 'interrupted-sidecar-questions-unproved' });
    liveQuestions = [resolved];
    authorize = false;
    await assert.rejects(recover(), { code: 'owner-interruption-reentry-authorization-required' });
    assert.deepEqual(fs.readFileSync(leaseFile), before);
    authorize = true;
    console.log('PASS recovery refusal checks; verifying the controller terminal');

    if (producerMode && process.argv.includes('--pin-staging-cut')) {
      const nativeRename = fs.renameSync;
      let staged, canonical;
      fs.renameSync = (from, to) => {
        if (!to.endsWith('.reconciliation.json')) return nativeRename(from, to);
        staged = from;
        canonical = to;
        assert(fs.statSync(staged).isFile());
        assert(!fs.existsSync(canonical));
        throw Object.assign(new Error('fixture interrupted private pin publication'), { code: 'FIXTURE_PIN_STAGING_CUT' });
      };
      try { await assert.rejects(recover(), { code: 'FIXTURE_PIN_STAGING_CUT' }); }
      finally { fs.renameSync = nativeRename; }
      assert(staged && canonical && !fs.existsSync(staged) && !fs.existsSync(canonical));
      assert.deepEqual(fs.readFileSync(receiptFile), stoppedReceipt);
      assert.deepEqual(fs.readFileSync(recoveryFile), reserved);
      assert.deepEqual(fs.readFileSync(leaseFile), before);
    }
    const result = await recover();
    assert.equal(result.status, 'interrupted-and-transferred');
    assert.equal(result.interruption.terminals.length, 1);
    const terminal = controller.lookupRecord(fixture.owner, 'transaction', result.interruption.terminals[0].key);
    assert.equal(terminal.action, 'expired-safe');
    assert.equal(terminal.phase, 'committed');
    assert.equal(terminal.result.output.provider_called, 'unknown');
    assert.equal(terminal.result.output.artifacts_accepted, false);
    const second = await recover();
    assert.equal(second.status, 'already-settled');
    assert.deepEqual(second.interruption, result.interruption);
    assert.deepEqual(fs.readFileSync(receiptFile), stoppedReceipt);
    assert.deepEqual(fs.readFileSync(recoveryFile), reserved);
    if (producerMode) {
      assert.equal(deferralObserved, true);
      assert(!fs.existsSync(deferral), 'deferral clears only after the canonical controller witness');
      const vault = tree.retainedCustodyVault(preparation);
      try {
        await waitFor(() => !fs.readdirSync(vault).some(name => name.endsWith('.dpapi')),
          'fixture custodian releasing its enrollment after terminal acknowledgement');
      } catch (error) {
        const diagnostics = path.join(path.dirname(vault), 'custody-fixture-diagnostic.jsonl');
        if (fs.existsSync(diagnostics)) console.error(fs.readFileSync(diagnostics, 'utf8').slice(-8192));
        throw error;
      }
    }
    assert.equal(fs.readFileSync(path.join(request.cwd, 'same.txt'), 'utf8'), 'partial\n');
    assert.equal(fs.readFileSync(originalLocal, 'utf8'), 'local edits before initial dispatch\n');
    verified = true;
    console.log('PASS Windows fresh-process Sidecar recovery, preserved receipt, reservation and local edits');
  } finally {
    if (child && !closed) child.kill();
    if (coordinatorJoin) await coordinatorJoin;
    process.env = env;
    if (verified) fixture.cleanup();
    else console.error('Recovery fixture preserved after verification failure:', path.basename(fixture.dir));
  }
}

const action = process.argv[2] === '--coordinator' ? coordinator(...process.argv.slice(3)) : main();
action.catch(error => { console.error(error); process.exitCode = 1; });
