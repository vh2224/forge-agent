'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const controller = require('./forge-unit-controller');
const state = require('./forge-state');
const lease = require('./forge-unit-lease');
const runs = require('./forge-runs');
const roots = require('./forge-code-roots');
const recovery = require('./forge-interrupted-sidecar-recovery');
const { protectedSnapshot } = require('./forge-task-execution');
const { laboratory, checkout } = require('./forge-code-roots.test');

const MILESTONE = 'M-20261207010000-custody-controller';
const SLICE = 'S01';
const UNIT = 'execute-task/T01';
const SESSION = 'interrupted-sidecar-controller';
const prefsReader = () => ({ ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } });

function fixture(callback) {
  const lab = laboratory('interrupted-sidecar-controller');
  const originalSession = process.env.CODEX_THREAD_ID;
  const temporaryEnvironment = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map(name => [name, process.env[name]]));
  const originalObserver = recovery.assertObservation;
  const originalReadPin = recovery.assertPublicationPin;
  const originalSeal = recovery.sealPublication;
  try {
    process.env.CODEX_THREAD_ID = SESSION;
    const artifactTemp = path.join(lab.dir, 'artifact-temp');
    fs.mkdirSync(artifactTemp);
    for (const name of Object.keys(temporaryEnvironment)) process.env[name] = artifactTemp;
    const cwd = path.join(lab.dir, 'owner');
    const code = checkout(path.join(lab.dir, 'code'));
    const milestoneDir = path.join(cwd, '.gsd', 'milestones', MILESTONE);
    const sliceDir = path.join(milestoneDir, 'slices', SLICE);
    fs.mkdirSync(sliceDir, { recursive: true });
    fs.writeFileSync(path.join(milestoneDir, `${MILESTONE}-ROADMAP.md`), '# Roadmap\n- [ ] **S01: Work** `depends:[]`\n');
    fs.writeFileSync(path.join(sliceDir, `${SLICE}-PLAN.md`), '# Slice\n- [ ] **T01: Interrupted**\n- [ ] **T02: Later**\n');
    state.write(cwd, { milestone: MILESTONE, phase: 'idle', active_slice: SLICE, active_task: '—' });
    runs.add(cwd, { id: MILESTONE, kind: 'milestone', session_id: SESSION, host_runtime: 'codex',
      owner_session_source: 'CODEX_THREAD_ID', pending_decisions: [] });
    const next = options => require('./forge-orchestrate').run('next', { cwd, milestone: MILESTONE, host_runtime: 'codex', ...options }, { prefsReader });
    const begun = next({ owner_token: 'old-coordinator-token' });
    assert.equal(begun.unit.key, UNIT);
    const begin = controller.lookupRecord(cwd, 'transaction', begun.details.transaction.idempotency_key);
    const claim = require('./forge-write-claim').recordClaim(cwd, MILESTONE, { schema_version: 2,
      execution_contract: roots.singleContract(cwd, code), source: 'plan-writes', unit: UNIT,
      paths: [{ root_id: 'primary', path: 'same.txt' }] });
    fs.writeFileSync(path.join(code, 'same.txt'), 'preserved local changes\n');
    const receiptPath = path.join(lab.dir, 'receipt.json');
    const reservationPath = path.join(lab.dir, 'reservation.json');
    fs.writeFileSync(receiptPath, '{"dispatch_id":"fixture-execution","phase":"started"}\n');
    fs.writeFileSync(reservationPath, '{"provider_called":"unknown"}\n');
    const options = { prefsReader, hostRuntime: 'codex', expectedSession: SESSION,
      expectedRecordSha256: roots.digest(fs.readFileSync(runs.runFile(cwd, MILESTONE))),
      lineage: { begin_key: begin.idempotency_key, begin_checksum: controller.recordChecksum(begin), successors: [] },
      startedSidecarObservation: Object.freeze({}),
    };
    const snapshots = () => [receiptPath, reservationPath, path.join(code, 'same.txt'), controller.transactionFile(cwd, begin.idempotency_key)]
      .map(file => fs.readFileSync(file));
    const preserved = snapshots();
    const observations = [];
    let pin, sealedLockEffects;
    recovery.assertPublicationPin = (handle, owner, readOptions) => {
      if (handle !== options.startedSidecarObservation || owner !== cwd || !pin && readOptions?.allowUnassigned !== true) {
        return originalReadPin(handle, owner);
      }
      return pin ? structuredClone(pin) : null;
    };
    recovery.sealPublication = (handle, plan, context) => {
      assert.equal(handle, options.startedSidecarObservation);
      assert.equal(pin, undefined, 'the publication slot is single-assignment');
      assert.equal(plan.owner, cwd);
      assert.deepEqual(Object.keys(context), ['lock_effects']);
      const roles = ['unit-controller-transactions', 'runs-ownership', lease.mutexName(UNIT)];
      const expected = roles.flatMap(role => {
        const relative = `.gsd/.locks/${role}/`, directory = path.join(cwd, relative);
        const bytes = fs.readFileSync(path.join(directory, 'metadata.json'));
        const metadata = JSON.parse(bytes);
        assert.equal(metadata.name, role);
        assert.equal(metadata.holder_pid, process.pid);
        const marker = 'owner-' + metadata.owner_token;
        assert.deepEqual(fs.readdirSync(directory).sort(), ['metadata.json', marker].sort());
        assert.deepEqual(fs.readdirSync(path.join(directory, marker)), []);
        return [
          { path: relative, sha256: 'directory', required: true },
          { path: relative + marker + '/', sha256: 'directory', required: true },
          { path: relative + 'metadata.json', sha256: roots.digest(bytes), required: true },
        ];
      });
      assert.deepEqual(context.lock_effects, expected);
      assert.deepEqual(observations.at(-1).effects.filter(row => row.path.startsWith('.gsd/.locks/')), expected);
      assert.equal(controller.pendingOwnerInterruptions(cwd).length, 0, 'lock evidence is sealed before the manifest');
      assert.equal(lease.observe(cwd, UNIT).lease.generation, begin.lease_generation);
      assert.deepEqual(snapshots(), preserved);
      sealedLockEffects = structuredClone(context.lock_effects);
      pin = structuredClone(plan);
    };
    const attest = (observe = (_challenge, proof) => proof) => {
      recovery.assertObservation = (handle, challenge) => {
        assert.equal(handle, options.startedSidecarObservation);
        assert.equal(challenge.cwd, cwd);
        assert.deepEqual(challenge.begin, begin);
        assert.deepEqual(challenge.run.write_claim, claim);
        assert.match(challenge.target.lease_sha256, /^[a-f0-9]{64}$/);
        assert.equal(challenge.target.generation, begin.lease_generation);
        assert.equal(new Set(challenge.effects.map(row => row.path)).size, challenge.effects.length);
        assert(challenge.effects.some(row => row.path === '.gsd/.locks/unit-controller-transactions/metadata.json' && row.required));
        assert(challenge.effects.some(row => row.path === '.gsd/.locks/runs-ownership/metadata.json' && row.required));
        assert.deepEqual(snapshots(), preserved);
        observations.push(challenge);
        return observe(challenge, { roots: [{ root_id: 'owner', path: cwd }, { root_id: 'primary', path: code }], pending_questions: [],
          observation_reference: 'isolated controller fixture', reentry_authorization_reference: 'isolated reentry fixture',
          started_sidecar_attempt: { dispatch_id: 'fixture-execution', receipt_sha256: roots.digest(preserved[0]),
            request_sha256: '1'.repeat(64), custody_sha256: '2'.repeat(64), reconciliation_sha256: '3'.repeat(64) } });
      };
    };
    callback({ cwd, claim, begin, options, next, attest, observations, loseLaboratoryPin: () => { pin = undefined; },
      getPin: () => structuredClone(pin), getSealedLockEffects: () => structuredClone(sealedLockEffects),
      assertPreserved: () => assert.deepEqual(snapshots(), preserved),
      settle: patch => runs.settleInterruptedOwner(cwd, MILESTONE, { ...options, ...patch }),
    });
  } finally {
    recovery.assertObservation = originalObserver;
    recovery.assertPublicationPin = originalReadPin;
    recovery.sealPublication = originalSeal;
    if (originalSession === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = originalSession;
    for (const [name, value] of Object.entries(temporaryEnvironment)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    lab.cleanup();
  }
}

function testTerminalAndReentry() {
  fixture(f => {
    let currentTime = Date.now();
    const now = () => { currentTime += 17; return currentTime; };
    const observedPhases = new Map();
    f.attest(({ terminal, effects }, proof) => {
      if (terminal) {
        assert.equal(terminal.started_sidecar_phase_clock, 'created-at-v1');
        assert.equal(terminal.updated_at, terminal.created_at);
        const file = controller.transactionFile(f.cwd, terminal.idempotency_key);
        const relative = path.relative(f.cwd, file).split(path.sep).join('/');
        const bytes = fs.readFileSync(file);
        assert.deepEqual(effects.find(row => row.path === relative), {
          path: relative, sha256: roots.digest(bytes), required: true,
        });
        if (observedPhases.has(terminal.phase)) assert.deepEqual(bytes, observedPhases.get(terminal.phase));
        else observedPhases.set(terminal.phase, bytes);
      }
      return proof;
    });
    assert.throws(() => f.settle({ now, failpoint: stage => stage === 'after-lease-release-pending' }), { code: 'CONTROLLER_FAILPOINT' });
    const pending = controller.pendingOwnerInterruptions(f.cwd);
    assert.equal(pending.length, 1);
    const terminalKey = pending[0].targets[0].terminal_key;
    const paused = controller.lookupRecord(f.cwd, 'transaction', terminalKey);
    assert.equal(paused.phase, 'lease-release-pending');
    const terminalFile = controller.transactionFile(f.cwd, terminalKey);
    const pausedBytes = fs.readFileSync(terminalFile);
    currentTime += 1500;
    controller.writeAtomic(terminalFile, { ...paused, updated_at: new Date(now()).toISOString() });
    assert.throws(() => f.settle({ now }), { code: 'record-conflict' });
    const attemptedDowngrade = { ...paused };
    delete attemptedDowngrade.started_sidecar_phase_clock;
    controller.writeAtomic(terminalFile, attemptedDowngrade);
    assert.throws(() => f.settle({ now }), { code: 'owner-interruption-publication-pin-mismatch' });
    assert.equal(lease.observe(f.cwd, UNIT).lease.generation, f.begin.lease_generation);
    fs.writeFileSync(terminalFile, pausedBytes);
    f.assertPreserved();

    const recovered = f.settle({ now });
    assert.equal(recovered.status, 'interrupted-and-transferred');
    assert.equal(recovered.interruption.mechanism, 'live-sidecar-custody-v1');
    assert.equal(recovered.interruption.os_process_death_proven, false);
    assert.deepEqual(recovered.record.write_claim, f.claim);
    const terminal = controller.lookupRecord(f.cwd, 'transaction', recovered.interruption.terminals[0].key);
    assert.equal(terminal.action, 'expired-safe');
    assert.equal(terminal.updated_at, paused.created_at);
    assert.equal(terminal.boundary.committed_at, paused.created_at);
    assert.deepEqual([...observedPhases.keys()], controller.PHASES);
    assert.deepEqual(observedPhases.get('lease-release-pending'), pausedBytes);
    assert.equal(terminal.result.output.provider_called, 'unknown');
    assert.equal(terminal.result.output.artifacts_accepted, false);
    assert.match(terminal.result.output.started_sidecar_attempt_sha256, /^[a-f0-9]{64}$/);
    assert.equal(lease.observe(f.cwd, UNIT).lease, null);
    assert.equal(controller.incompleteUnits(f.cwd, MILESTONE).length, 0);
    const events = controller.readEvents(controller.eventsFile(f.cwd, MILESTONE));
    assert.equal(events.filter(event => event.action === 'expired-safe').length, 1);
    const priorObservations = f.observations.length;
    assert(f.observations.some(challenge => challenge.terminal?.phase === 'committed'
      && challenge.effects.some(row => row.path.endsWith(`${MILESTONE}-events.jsonl`) && row.required && row.append_line.endsWith('\n'))
      && challenge.effects.some(row => row.path.includes('/leases/') && row.required && row.sha256 === null)));
    assert.equal(f.settle().status, 'already-settled');
    assert.equal(f.observations.length, priorObservations);
    assert.deepEqual(controller.readEvents(controller.eventsFile(f.cwd, MILESTONE)), events);
    f.assertPreserved();

    const next = f.next({ owner_token: 'normal-new-coordinator-token' });
    assert.equal(next.unit.key, UNIT);
    const begun = controller.lookupRecord(f.cwd, 'transaction', next.details.transaction.idempotency_key);
    assert.notEqual(begun.lease_generation, f.begin.lease_generation);
    assert.equal(begun.linked_entry, undefined);
    f.assertPreserved();
  });
}

function testOlderLaboratoryClock() {
  fixture(f => {
    let currentTime = Date.now();
    const now = () => { currentTime += 17; return currentTime; };
    f.attest();
    assert.throws(() => f.settle({ now, failpoint: stage => stage === 'owner-interruption-after-intent' }), { code: 'CONTROLLER_FAILPOINT' });
    const [manifest] = controller.pendingOwnerInterruptions(f.cwd);
    const key = manifest.targets[0].terminal_key;
    const legacy = controller.lookupRecord(f.cwd, 'transaction', key);
    delete manifest.safety[0].started_sidecar_phase_clock;
    controller.writeAtomic(path.join(f.cwd, '.gsd', 'forge', 'owner-interruptions', `${manifest.operation_id}.json`), manifest);
    delete legacy.started_sidecar_phase_clock;
    legacy.owner_interruption.manifest_sha256 = controller.recordChecksum(manifest);
    legacy.updated_at = new Date(now()).toISOString();
    controller.writeAtomic(controller.transactionFile(f.cwd, key), legacy);
    assert.throws(() => f.settle({ now }), { code: 'owner-interruption-publication-pin-mismatch' });
    f.loseLaboratoryPin(); // The previous laboratory format never had a durable pin.
    assert.equal(f.settle({ now }).status, 'interrupted-and-transferred');
    const settled = controller.lookupRecord(f.cwd, 'transaction', key);
    assert.equal(settled.phase, 'committed');
    assert.equal(settled.started_sidecar_phase_clock, undefined);
    assert.notEqual(settled.updated_at, settled.created_at);
    assert.equal(settled.boundary.committed_at, settled.created_at);
    f.assertPreserved();
  });
}

function testRefusals() {
  fixture(f => {
    const before = fs.readFileSync(controller.eventsFile(f.cwd, MILESTONE));
    assert.throws(() => f.settle(), { code: 'interrupted-sidecar-live-observation-required' });
    f.attest((_challenge, proof) => ({ ...proof, roots: proof.roots.slice(0, 1) }));
    assert.throws(() => f.settle(), { code: 'roots-unverified' });
    f.attest((_challenge, proof) => ({ ...proof, reentry_authorization_reference: '' }));
    assert.throws(() => f.settle(), { code: 'owner-interruption-reentry-authorization-required' });
    assert.equal(controller.pendingOwnerInterruptions(f.cwd).length, 0);
    assert.equal(lease.observe(f.cwd, UNIT).lease.generation, f.begin.lease_generation);
    assert(fs.readFileSync(controller.eventsFile(f.cwd, MILESTONE)).equals(before));
    f.assertPreserved();

    f.attest((challenge, proof) => challenge.pinned
      ? { ...proof, started_sidecar_attempt: { ...proof.started_sidecar_attempt, reconciliation_sha256: '4'.repeat(64) } }
      : proof);
    assert.throws(() => f.settle(), { code: 'owner-interruption-evidence-changed' });
    assert.equal(controller.incompleteUnits(f.cwd, MILESTONE).length, 1);
    assert.equal(lease.observe(f.cwd, UNIT).lease.generation, f.begin.lease_generation);
    assert(fs.readFileSync(controller.eventsFile(f.cwd, MILESTONE)).equals(before));
    f.assertPreserved();
  });
}

function testReadPinnedPublication() {
  fixture(f => {
    const readEffects = handle => controller.readStartedSidecarEffects(f.cwd, handle ?? f.options.startedSidecarObservation);
    const mismatch = { code: 'owner-interruption-publication-pin-mismatch' };
    const noPin = { code: 'interrupted-sidecar-pin-unproved' };
    let clock = Date.now();
    const now = () => { clock += 11; return clock; };
    const stopAt = stage => assert.throws(() => f.settle({ now, failpoint: current => current === stage }), { code: 'CONTROLLER_FAILPOINT' });
    const snapshot = () => protectedSnapshot(f.cwd);
    const withoutStateMutex = work => {
      const locks = require('./forge-lock');
      const acquire = locks.acquireSync;
      locks.acquireSync = (...args) => {
        assert.notEqual(args[1], 'state-' + MILESTONE, 'preparation and readback must never take the STATE mutex');
        return acquire(...args);
      };
      try { return work(); } finally { locks.acquireSync = acquire; }
    };
    f.attest();
    assert.throws(() => readEffects(), noPin);
    const before = snapshot();
    withoutStateMutex(() => stopAt('owner-interruption-after-publication-seal'));
    const pin = f.getPin(), at = pin.terminal_created_at;
    const sealed = f.getSealedLockEffects();
    assert.equal(sealed.length, 9);
    assert(sealed.every(row => !fs.existsSync(path.join(f.cwd, row.path))), 'ordinary unwinding leaves only the sealed evidence');
    assert.deepEqual(readEffects(), []);
    assert.deepEqual(snapshot(), before);
    assert.throws(() => readEffects({ ...f.options.startedSidecarObservation }), noPin);
    clock += 5000;

    const manifestFile = path.join(f.cwd, '.gsd', 'forge', 'owner-interruptions', pin.operation_id + '.json');
    const publicationControl = fs.realpathSync.native(require('./forge-owner-transport-window').controlRoot(f.cwd));
    const stagingDirectory = path.join(publicationControl, 'retained-controller-staging', pin.operation_id);
    const originalStageStat = fs.lstatSync;
    fs.lstatSync = (file, ...args) => {
      const stat = originalStageStat(file, ...args);
      if (typeof file === 'string' && roots.key(file) === roots.key(publicationControl)) stat.dev++;
      return stat;
    };
    try { assert.throws(() => f.settle({ now }), { code: 'owner-interruption-staging-volume-mismatch' }); }
    finally { fs.lstatSync = originalStageStat; }
    assert(!fs.existsSync(stagingDirectory));
    assert.deepEqual(snapshot(), before);
    const originalStageRename = fs.renameSync, originalStageUnlink = fs.unlinkSync;
    const interruptedStage = new Error('fixture stopped before the first directory publication');
    let abandonedManifest;
    fs.renameSync = (from, to) => {
      if (to !== path.dirname(manifestFile)) return originalStageRename(from, to);
      assert.equal(path.dirname(from), stagingDirectory);
      assert(!fs.existsSync(to), 'staging must not create the protected destination directory');
      abandonedManifest = path.join(from, path.basename(manifestFile));
      assert.equal(roots.digest(fs.readFileSync(abandonedManifest)), pin.manifest_raw_sha256);
      throw interruptedStage;
    };
    fs.unlinkSync = file => {
      if (file === abandonedManifest) throw Object.assign(new Error('fixture keeps the abandoned staged bytes'), { code: 'EACCES' });
      return originalStageUnlink(file);
    };
    try { assert.throws(() => f.settle({ now }), error => error === interruptedStage); }
    finally { fs.renameSync = originalStageRename; fs.unlinkSync = originalStageUnlink; }
    assert(abandonedManifest && fs.existsSync(abandonedManifest));
    assert.equal(roots.digest(fs.readFileSync(abandonedManifest)), pin.manifest_raw_sha256);
    assert(!fs.existsSync(path.dirname(manifestFile)));
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(readEffects(), []);

    withoutStateMutex(() => stopAt('owner-interruption-after-manifest'));
    const [basis] = controller.pendingOwnerInterruptions(f.cwd);
    const manifestBytes = fs.readFileSync(manifestFile);
    assert.deepEqual(fs.readFileSync(abandonedManifest), manifestBytes, 'retry must publish fresh staging and leave abandoned evidence intact');
    assert.equal(roots.digest(manifestBytes), pin.manifest_raw_sha256);
    assert.deepEqual(readEffects(), [{ path: path.relative(f.cwd, manifestFile).split(path.sep).join('/'),
      sha256: pin.manifest_raw_sha256, required: true }]);
    controller.writeAtomic(manifestFile, { ...basis, actor: { ...basis.actor, session_sha256: '1'.repeat(64) } });
    assert.throws(() => readEffects(), mismatch);
    fs.writeFileSync(manifestFile, manifestBytes);
    const terminalFile = controller.transactionFile(f.cwd, basis.targets[0].terminal_key);
    clock += 5000;
    withoutStateMutex(() => stopAt('owner-interruption-after-intent'));
    assert.equal(controller.lookupRecord(f.cwd, 'transaction', basis.targets[0].terminal_key).created_at, at);
    assert.equal(readEffects().length, 3); // Manifest, intent, and optional result.
    fs.unlinkSync(manifestFile);
    assert.throws(() => readEffects(), mismatch);
    fs.writeFileSync(manifestFile, manifestBytes);

    stopAt('after-boundary-pending');
    const beforeState = snapshot(), stateTarget = state.statePath(f.cwd, MILESTONE);
    const preparedState = controller.lookupRecord(f.cwd, 'transaction', basis.targets[0].terminal_key).after.prepared_state;
    let stagedState;
    const cutBeforeState = new Error('fixture stopped before publishing STATE');
    fs.renameSync = (from, to) => {
      if (to !== stateTarget) return originalStageRename(from, to);
      assert(roots.within(stagingDirectory, from));
      stagedState = from;
      throw cutBeforeState;
    };
    fs.unlinkSync = file => {
      if (file === stagedState) throw Object.assign(new Error('fixture keeps staged STATE'), { code: 'EACCES' });
      return originalStageUnlink(file);
    };
    try { assert.throws(() => f.settle({ now }), error => error === cutBeforeState); }
    finally { fs.renameSync = originalStageRename; fs.unlinkSync = originalStageUnlink; }
    assert.deepEqual(snapshot(), beforeState);
    assert(stagedState && roots.digest(fs.readFileSync(stagedState)) === preparedState.after_sha256);

    const activeLease = lease.leaseFile(f.cwd, UNIT);
    const originalLease = fs.readFileSync(activeLease);
    const control = fs.realpathSync.native(require('./forge-owner-transport-window').controlRoot(f.cwd));
    const stash = path.join(control, 'retained-unit-leases', pin.operation_id, path.basename(activeLease));
    stopAt('after-lease-release-pending');
    assert.deepEqual(fs.readFileSync(stagedState), fs.readFileSync(stateTarget));
    const statSync = fs.statSync;
    fs.statSync = (file, ...args) => {
      const stat = statSync(file, ...args);
      if (typeof file === 'string' && roots.key(file) === roots.key(control)) stat.dev++;
      return stat;
    };
    try { assert.throws(() => f.settle({ now }), { code: 'interrupted-sidecar-lease-stash-volume-mismatch' }); }
    finally { fs.statSync = statSync; }
    assert.deepEqual(fs.readFileSync(activeLease), originalLease);
    assert(!fs.existsSync(path.dirname(stash)), 'a foreign volume is refused before creating the stash');

    const renameSync = fs.renameSync, interruptedRename = new Error('fixture paused immediately after atomic stash rename');
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (from === activeLease && to === stash) throw interruptedRename;
    };
    try { assert.throws(() => f.settle({ now }), error => error === interruptedRename); }
    finally { fs.renameSync = renameSync; }
    assert.equal(controller.lookupRecord(f.cwd, 'transaction', basis.targets[0].terminal_key).phase, 'lease-release-pending');
    assert(!fs.existsSync(activeLease));
    assert.deepEqual(fs.readFileSync(stash), originalLease);
    assert.deepEqual(fs.readdirSync(path.dirname(stash)), [path.basename(stash)]);
    const stashedLease = fs.statSync(stash);
    const foreign = { code: 'interrupted-sidecar-lease-stash-unproved' };
    fs.appendFileSync(stash, ' ');
    assert.throws(() => readEffects(), foreign);
    assert.throws(() => f.settle({ now }), foreign);
    fs.writeFileSync(stash, originalLease);
    fs.writeFileSync(activeLease, originalLease);
    assert.throws(() => readEffects(), foreign);
    fs.unlinkSync(activeLease);
    stopAt('after-lease-released');
    assert.equal(fs.statSync(stash).ino, stashedLease.ino, 'replay reads back the same exact stash');
    const terminalBytes = fs.readFileSync(terminalFile), terminal = controller.lookupRecord(f.cwd, 'transaction', basis.targets[0].terminal_key);
    const paused = snapshot(), effects = withoutStateMutex(readEffects);
    assert.deepEqual(snapshot(), paused);
    const currentEffect = name => effects.find(row => row.path.endsWith(name));
    assert.equal(currentEffect(path.basename(terminalFile)).sha256, roots.digest(terminalBytes));
    assert.equal(currentEffect(MILESTONE + '-STATE.md').sha256, terminal.after.prepared_state.after_sha256);
    assert(effects.some(row => row.path.includes('/leases/') && row.sha256 === null && row.required));
    assert(effects.some(row => row.append_line?.includes(terminal.idempotency_key) && row.required));
    assert(effects.some(row => row.path.includes('/boundaries/') && row.previous_sha256));

    const forged = structuredClone(terminal);
    forged.after.prepared_state.content += '\n';
    forged.after.prepared_state.after_sha256 = roots.digest(forged.after.prepared_state.content);
    controller.writeAtomic(terminalFile, forged);
    assert.throws(() => readEffects(), mismatch);
    fs.writeFileSync(terminalFile, terminalBytes);
    const stateFile = state.statePath(f.cwd, MILESTONE), stateBytes = fs.readFileSync(stateFile);
    fs.appendFileSync(stateFile, '\n');
    assert.throws(() => readEffects(), { code: 'record-conflict' });
    fs.writeFileSync(stateFile, stateBytes);
    process.env.CODEX_THREAD_ID = SESSION + '-foreign';
    assert.throws(() => readEffects(), mismatch);
    process.env.CODEX_THREAD_ID = SESSION;
    assert.deepEqual(readEffects(), effects);
    assert.equal(f.settle({ now }).status, 'interrupted-and-transferred');
    assert.deepEqual(fs.readFileSync(stash), originalLease);
    assert.throws(() => readEffects(), mismatch); // The original run preimage ceased to be current.
    f.assertPreserved();
  });
}

testTerminalAndReentry();
testOlderLaboratoryClock();
testRefusals();
testReadPinnedPublication();
console.log('PASS #614 controller: read-only pinned recovery, deterministic phases, legacy replay, ordinary reentry and preservation');
