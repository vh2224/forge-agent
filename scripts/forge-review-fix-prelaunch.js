'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const roots = require('./forge-code-roots');
const vcs = require('./forge-vcs');
const ownerWindow = require('./forge-owner-transport-window');
const { readBoundedStableFile } = require('./forge-autonomy-sources');

const LIMIT = 8 * 1024 * 1024;
const CHANNEL_LIMIT = 4096;
const HEARTBEAT_LIMIT = 64 * 1024;
const proofs = new WeakMap();
const stoppedProofs = new WeakMap();
const LAUNCH_POSSIBLE = line({ phase: 'launch-possible' });

function fail(code) {
  throw Object.assign(new Error(code), { code, provider_called: 'unknown' });
}

function eligible(request, allowRecoverySuccessor = false) {
  const root = request?.execution_contract?.code_roots;
  return request?.unitType === 'review-fix' && (!request.scope || request.scope === 'milestone')
    && request.reviewFix?.boundary === 'slice' && request.route?.worker_mode === 'sidecar'
    && request.route?.host_runtime === 'codex' && request.route.resolved_worker_engine === 'claude'
    && request.runId === request.milestoneId && Boolean(request.milestoneId && request.sliceId)
    && request.claim?.schema_version === 2 && !request.writableRoots?.length
    && (request.reviewFixRecoveryOf === undefined || allowRecoverySuccessor)
    && request.ownerBroker === undefined && request.memberHandle === undefined && !request.batch_id && !request.linked_begin_key
    && root?.length === 1 && root[0].vcs === 'svn'
    && typeof request.cwd === 'string' && typeof request.contextRoot === 'string'
    && roots.key(request.cwd) !== roots.key(request.contextRoot);
}

function files(request) {
  const locations = require('./forge-unit-sidecar').artifactAttemptFiles(request);
  const base = locations.resultFile;
  const control = ownerWindow.controlRoot(locations.root);
  const channel = path.join(roots.realDirectory(path.dirname(control)), path.basename(control),
    'review-fix-launch-' + roots.digest(request.dispatchId) + '.jsonl');
  const reservationMarker = path.join(path.dirname(channel), 'review-fix-reservation-' + roots.digest(request.dispatchId) + '.json');
  const names = { reset: base + '.reset-state.json',
    disposition: base + '.review-fix-prelaunch-closed.json', returned: base + '.returned.json',
    stoppedDisposition: base + '.review-fix-interrupted-stopped.json',
    manifest: base + '.manifest.json', responseAnchor: base + '.receipt.json.response-anchor.json' };
  for (const target of Object.values(names)) {
    require('./forge-attempt-recovery').validateStateTarget(target, request, request.execution_contract);
  }
  return { ...locations, ...names, channel, reservationMarker, stateFile: base + '.recovery.json' };
}

function read(file, limit = LIMIT) {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry?.isFile() || entry.isSymbolicLink() || entry.nlink !== 1) fail('review-fix-recovery-original-proof-unavailable');
  const measured = readBoundedStableFile(file, limit);
  if (measured.error || measured.stat.nlink !== 1 || measured.stat.ino !== entry.ino || measured.stat.dev !== entry.dev) {
    fail('review-fix-recovery-original-proof-unavailable');
  }
  return { bytes: measured.buffer, identity: channelIdentity(measured.stat) };
}

function channelIdentity(stat) {
  return { inode: String(stat.ino), device: String(stat.dev), changed: stat.ctimeMs, born: stat.birthtimeMs };
}

function line(value) { return Buffer.from(JSON.stringify(value) + '\n'); }

function createChannel(file, bytes) {
  const handle = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(handle, bytes);
    fs.fsyncSync(handle);
  } finally { fs.closeSync(handle); }
}

function appendChannel(file, observed, bytes) {
  const handle = fs.openSync(file, 'r+');
  try {
    const stat = fs.fstatSync(handle);
    const current = Buffer.alloc(observed.bytes.length);
    if (stat.nlink !== 1 || stat.size !== current.length
        || roots.digest(channelIdentity(stat)) !== roots.digest(observed.identity)
        || fs.readSync(handle, current, 0, current.length, 0) !== current.length || !current.equals(observed.bytes)) {
      fail('review-fix-recovery-launch-possible');
    }
    if (fs.writeSync(handle, bytes, 0, bytes.length, current.length) !== bytes.length) fail('review-fix-recovery-launch-possible');
    fs.fsyncSync(handle);
  } finally { fs.closeSync(handle); }
  if (!read(file, CHANNEL_LIMIT).bytes.equals(Buffer.concat([observed.bytes, bytes]))) fail('review-fix-recovery-launch-possible');
}

function admissionHash(request, briefIdentity) {
  const policy = require('./forge-review-policy');
  const scope = require('./forge-review-fix').admissionScope(request, 'slice');
  const history = policy.readHistory(request.contextRoot, scope);
  const matching = history.admitted?.filter(row => row.dispatch_id === (request.reviewFixRecoveryOf ?? request.dispatchId));
  if (history.status !== 'valid' || matching?.length !== 1 || matching[0].brief_identity !== briefIdentity) {
    fail('review-fix-recovery-admission-unproved');
  }
  return roots.digest(matching[0]);
}

function prepare(request, briefIdentity, resetStateFile, resetState) {
  const target = files(request);
  if (target.reset !== resetStateFile) fail('review-fix-recovery-original-proof-unavailable');
  const reset = Buffer.from(JSON.stringify(resetState));
  if (reset.length > LIMIT) fail('review-fix-recovery-original-proof-unavailable');
  const admission = admissionHash(request, briefIdentity);
  const seed = line({ phase: 'pre-launch', dispatch_id: request.dispatchId,
    receipt_path_sha256: roots.digest(target.receiptFile), nonce: randomUUID() });
  const origin = { schema_version: 1, coordinator_pid: process.pid,
    request_sha256: require('./forge-attempt-recovery').callerRequestHash(request),
    claim_sha256: roots.digest(request.claim), admission_sha256: admission,
    reset_sha256: roots.digest(reset), channel_sha256: roots.digest(seed), channel_file: target.channel,
    channel_identity: null };
  return { origin, reset, seed };
}

function initialize(request, prepared) {
  const target = files(request);
  ownerWindow.withMutation(target.root, () => {
    const measured = read(target.receiptFile);
    const receipt = JSON.parse(measured.bytes);
    if (receipt.phase !== 'started' || roots.digest(receipt.review_fix_prelaunch ?? null) !== roots.digest(prepared.origin)
        || admissionHash(request, receipt.review_fix_identity) !== prepared.origin.admission_sha256) {
      fail('review-fix-recovery-original-proof-unavailable');
    }
    const parent = fs.lstatSync(path.dirname(target.channel));
    if (!parent.isDirectory() || parent.isSymbolicLink()) fail('review-fix-recovery-original-proof-unavailable');
    require('./forge-attempt-recovery').validateStateTarget(target.channel, request, request.execution_contract);
    try { createChannel(target.channel, prepared.seed); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      fail('review-fix-recovery-admission-already-bound');
    }
    createChannel(target.reset, prepared.reset);
    const channel = read(target.channel, CHANNEL_LIMIT);
    if (!channel.bytes.equals(prepared.seed) || !read(target.reset).bytes.equals(prepared.reset)) {
      fail('review-fix-recovery-original-proof-unavailable');
    }
    receipt.review_fix_prelaunch = { ...prepared.origin, channel_identity: channel.identity };
    require('./forge-surgical-reset').writeJsonAtomic(target.receiptFile, receipt);
  });
}

function start(request, prepared, writeReceipt) {
  const target = files(request);
  return ownerWindow.withMutation(target.root, () => {
    if (fs.lstatSync(target.channel, { throwIfNoEntry: false })) fail('review-fix-recovery-admission-already-bound');
    const receipt = writeReceipt();
    initialize(request, prepared);
    return receipt;
  });
}

function inspectOrigin(request, target, measured, receipt, origin, heartbeat) {
  const reset = read(target.reset);
  const sidecar = require('./forge-unit-sidecar');
  const attempts = require('./forge-attempt-recovery');
  if (origin?.schema_version !== 1 || receipt.phase !== 'started'
      || receipt.dispatch_id !== request.dispatchId || receipt.kind !== 'review-fix'
      || receipt.reset_state_file !== target.reset
      || receipt.fingerprint !== sidecar.artifactFingerprint(request)
      || receipt.recovery_identity_sha256 !== roots.digest(attempts.requestIdentity(attempts.canonicalRequest(request)))
      || roots.digest(receipt.route ?? null) !== roots.digest(request.route)
      || roots.digest(receipt.route_identity ?? null) !== roots.digest(sidecar.routeIdentity(request.route, request.unitType))
      || roots.digest(receipt.input_pending_questions ?? null) !== roots.digest(request.pending_questions || [])
      || origin.request_sha256 !== attempts.callerRequestHash(request)
      || origin.claim_sha256 !== roots.digest(request.claim)
      || origin.admission_sha256 !== admissionHash(request, receipt.review_fix_identity)
      || !Number.isSafeInteger(origin.coordinator_pid) || origin.coordinator_pid <= 0
      || origin.channel_file !== target.channel || !origin.channel_identity
      || roots.digest(reset.bytes) !== origin.reset_sha256) fail('review-fix-recovery-original-proof-unavailable');
  const channel = read(target.channel, CHANNEL_LIMIT);
  const newline = channel.bytes.indexOf(10);
  if (newline < 0 || roots.digest(channel.bytes.subarray(0, newline + 1)) !== origin.channel_sha256
      || channel.identity.inode !== origin.channel_identity?.inode || channel.identity.device !== origin.channel_identity?.device
      || channel.identity.born !== origin.channel_identity?.born) fail('review-fix-recovery-original-proof-unavailable');
  const extra = channel.bytes.subarray(newline + 1);
  if (extra.equals(LAUNCH_POSSIBLE)) {
    if (fs.lstatSync(target.disposition, { throwIfNoEntry: false })) fail('review-fix-recovery-launch-possible');
    return { channel, reset, launched: true };
  }
  if (extra.length || channel.identity.changed !== origin.channel_identity.changed
      || fs.lstatSync(target.stoppedDisposition, { throwIfNoEntry: false })) fail('review-fix-recovery-launch-possible');
  if (heartbeat && !heartbeat.beforeWorker) fail('review-fix-recovery-returned-response-unbound');
  const terminal = line({ phase: 'interrupted-before-launch', receipt_sha256: roots.digest(measured.bytes),
    original_channel_sha256: origin.channel_sha256,
    ...(heartbeat ? { heartbeat_sha256: roots.digest(heartbeat.bytes) } : {}) });
  const alreadyClosed = Boolean(fs.lstatSync(target.disposition, { throwIfNoEntry: false }));
  if (alreadyClosed && !read(target.disposition, CHANNEL_LIMIT).bytes.equals(terminal)) {
    fail('review-fix-recovery-original-proof-unavailable');
  }
  return { terminal, channel, reset, alreadyClosed };
}

function markLaunch(request, requireWholeWorkingCopy = false) {
  const target = files(request);
  ownerWindow.withMutation(target.root, () => {
    const measured = read(target.receiptFile);
    const receipt = JSON.parse(measured.bytes), origin = receipt.review_fix_prelaunch;
    const observed = inspectOrigin(request, target, measured, receipt, origin, readHeartbeat(target, receipt, origin));
    if (observed.launched || observed.alreadyClosed || origin.coordinator_pid !== process.pid) fail('review-fix-recovery-launch-possible');
    if (requireWholeWorkingCopy && originalBaseline(request, target, observed).coverage.scope !== 'all-local-descendants') {
      fail('review-fix-recovery-writable-coverage-incomplete');
    }
    appendChannel(target.channel, observed.channel, LAUNCH_POSSIBLE);
  });
}

function assertCoordinatorStopped(pid) {
  try { process.kill(pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return; }
  fail('review-fix-recovery-coordinator-unproved');
}

function assertNoRetainedOutput(target, receipt) {
  if (receipt.returned_response || receipt.saved_candidate || receipt.provisional_replay || receipt.provisional_terminal) {
    fail('review-fix-recovery-returned-response-requires-replay');
  }
  if (receipt.failure
      || [target.returned, target.manifest, target.responseAnchor].some(file => fs.lstatSync(file, { throwIfNoEntry: false }))) {
    fail('review-fix-recovery-returned-response-unbound');
  }
}

function readHeartbeat(target, receipt, origin) {
  if (!fs.lstatSync(target.resultFile, { throwIfNoEntry: false })) return null;
  const heartbeat = read(target.resultFile, HEARTBEAT_LIMIT);
  if (!Number.isSafeInteger(origin?.coordinator_pid)) fail('review-fix-recovery-original-proof-unavailable');
  try {
    require('./forge-interrupted-sidecar-recovery').runningHeartbeat(heartbeat.bytes, receipt.dispatch_id, origin.coordinator_pid);
  } catch {
    fail('review-fix-recovery-returned-response-unbound');
  }
  const row = JSON.parse(heartbeat.bytes);
  return { ...heartbeat, beforeWorker: row.pid === null && row.started_at === row.updated_at };
}

function assertNoOtherAttempt(request, target, receipt, reserved) {
  const prefix = path.basename(target.resultFile);
  const dir = fs.opendirSync(path.dirname(target.resultFile));
  try {
    let entry, count = 0;
    while ((entry = dir.readSync()) !== null) {
      if (++count > 4096 || entry.name.startsWith(prefix + '.recovery-')
          || entry.name.startsWith(prefix + '.provisional-')) fail('review-fix-recovery-competing-attempt');
    }
  } finally { dir.closeSync(); }
  const attempt = require('./forge-attempt-recovery');
  attempt.validateStateTarget(target.stateFile, request, request.execution_contract);
  if (!fs.lstatSync(target.stateFile, { throwIfNoEntry: false })) {
    if (reserved) fail('review-fix-recovery-competing-attempt');
    return;
  }
  const bytes = read(target.stateFile).bytes, state = attempt.validateState(JSON.parse(bytes));
  if (state.request_identity_sha256 !== receipt.recovery_identity_sha256
      || state.unit !== require('./forge-unit-sidecar').reviewFixUnitLabel(request)
      || state.roots_sha256 !== roots.digest(request.execution_contract)
      || (reserved ? state.reservations?.length !== 1 || roots.digest(bytes) !== reserved.stateSha256
        || roots.digest(state.reservations[0]) !== reserved.reservationSha256 : state.reservations?.length)
      || state.continuation || state.continuation_history?.length
      || state.attempts.some(row => row.receipt !== target.receiptFile)) fail('review-fix-recovery-competing-attempt');
}

function assertReservationMarker(target, reserved) {
  const exists = fs.lstatSync(target.reservationMarker, { throwIfNoEntry: false });
  if (!reserved) {
    if (exists) fail('review-fix-recovery-competing-attempt');
    return;
  }
  if (!exists || !fs.lstatSync(target.stateFile, { throwIfNoEntry: false })) fail('review-fix-recovery-competing-attempt');
  const current = read(target.reservationMarker, CHANNEL_LIMIT);
  if (!current.bytes.equals(reserved.marker.bytes) || roots.digest(current.identity) !== roots.digest(reserved.marker.identity)
      || roots.digest(read(target.stateFile).bytes) !== reserved.stateSha256) fail('review-fix-recovery-competing-attempt');
}

function assertUnchanged(target, { measured, observed }) {
  const pairs = [[read(target.receiptFile), measured], [read(target.reset), observed.reset],
    [read(target.channel, CHANNEL_LIMIT), observed.channel]];
  if (pairs.some(([current, previous]) => !current.bytes.equals(previous.bytes)
      || roots.digest(current.identity) !== roots.digest(previous.identity))) {
    fail('review-fix-recovery-original-proof-unavailable');
  }
}

function assertSameHeartbeat(current, previous) {
  if (Boolean(current) !== Boolean(previous) || current && (!current.bytes.equals(previous.bytes)
      || roots.digest(current.identity) !== roots.digest(previous.identity))) {
    fail('review-fix-recovery-original-proof-unavailable');
  }
}

function originalBaseline(request, target, observed) {
  const baseline = JSON.parse(observed.reset.bytes).svn_state;
  if (!vcs.validateSvnStrictSnapshot(baseline) || roots.key(baseline.coverage.code_dir) !== roots.key(target.cwd)
      || baseline.coverage.scope === vcs.SVN_REVIEW_PROFILE && roots.digest(baseline.coverage.observation)
        !== roots.digest(vcs.deriveSvnReviewObservation(request.reviewFix.claimPaths))) {
    fail('review-fix-recovery-original-proof-unavailable');
  }
  return baseline;
}

function assertIntactBaseline(request, target, { receipt, observed }) {
  const baseline = originalBaseline(request, target, observed);
  const drift = vcs.postChanges(target.cwd, baseline, { vcs: 'svn', strict: true });
  if (!drift.ok || drift.entries.length) fail('review-fix-recovery-baseline-changed');
  const locations = require('./forge-unit-sidecar').locations(request);
  for (const relative of locations.reviewFix.reviewFiles) {
    if (roots.digest(read(path.join(target.root, relative)).bytes) !== receipt.review_snapshot?.[relative]) {
      fail('review-fix-recovery-baseline-changed');
    }
  }
  return baseline.coverage.scope;
}

async function recover(request, recovery, validateAuthority) {
  if (!eligible(request, true)) return null;
  const target = files(request);
  if (!fs.lstatSync(target.receiptFile, { throwIfNoEntry: false })) return null;
  const prior = JSON.parse(read(target.receiptFile).bytes);
  // A canonical replay candidate, even if attached to a started receipt, is
  // owned by recoverAttempt. Pre-launch closure never classifies or republishes it.
  if (prior.phase !== 'started' || !prior.review_fix_prelaunch || prior.saved_candidate) return null;
  if (recovery.stateFile !== undefined && (typeof recovery.stateFile !== 'string'
      || roots.key(path.resolve(recovery.stateFile)) !== roots.key(target.stateFile))) fail('review-fix-recovery-state-target-invalid');
  if (recovery.transitions?.length || recovery.correction || recovery.abandonment
      || recovery.environmentalCorrection || recovery.resumeReservation) fail('review-fix-recovery-prelaunch-mode-unsupported');
  if (typeof recovery.receiptFile !== 'string' || path.resolve(recovery.receiptFile) !== target.receiptFile) {
    fail('review-fix-recovery-original-proof-unavailable');
  }
  const inspect = reserved => {
    validateAuthority();
    const measured = read(target.receiptFile);
    const receipt = JSON.parse(measured.bytes), origin = receipt.review_fix_prelaunch;
    assertNoRetainedOutput(target, receipt);
    const heartbeat = readHeartbeat(target, receipt, origin);
    const observed = inspectOrigin(request, target, measured, receipt, origin, heartbeat);
    assertReservationMarker(target, reserved);
    if (observed.launched) assertNoOtherAttempt(request, target, receipt, reserved);
    assertCoordinatorStopped(origin.coordinator_pid);
    return { measured, receipt, origin, observed, heartbeat };
  };
  const initial = ownerWindow.withMutation(target.root, () => inspect());
  if (initial.observed.launched) {
    const custody = require('./forge-review-fix-custody');
    const receiptSha = roots.digest(initial.measured.bytes);
    // The asynchronous keeper lookup does not hold the owner mutation fence.
    const proof = await custody.observe(request, initial.receipt, receiptSha);
    if (!proof) fail('review-fix-recovery-launch-possible');
    if (typeof proof.rootReleased !== 'boolean' || !/^[a-f0-9]{64}$/.test(proof.originSha256 || '')
        || !proof.rootReleased && initial.heartbeat && !initial.heartbeat.beforeWorker) {
      fail('review-fix-custody-stop-unproved');
    }
    const verify = (beforeWrite, reserved) => {
      const current = inspect(reserved);
      if (!current.observed.launched) fail('review-fix-recovery-launch-possible');
      assertUnchanged(target, initial);
      assertSameHeartbeat(current.heartbeat, initial.heartbeat);
      const baselineScope = beforeWrite ? assertIntactBaseline(request, target, current) : null;
      const stopped = custody.recheck(proof);
      if (stopped?.status !== 'stopped' || stopped.evidence?.root_released !== proof.rootReleased
          || stopped.evidence.active !== 0) fail('review-fix-custody-stop-unproved');
      validateAuthority();
      assertCoordinatorStopped(current.origin.coordinator_pid);
      assertUnchanged(target, current);
      assertNoRetainedOutput(target, current.receipt);
      assertSameHeartbeat(readHeartbeat(target, current.receipt, current.origin), current.heartbeat);
      assertNoOtherAttempt(request, target, current.receipt, reserved);
      assertReservationMarker(target, reserved);
      return { baselineScope, terminal: line({ phase: 'interrupted-stopped', receipt_sha256: receiptSha,
        launch_channel_sha256: roots.digest(current.observed.channel.bytes),
        heartbeat_sha256: current.heartbeat ? roots.digest(current.heartbeat.bytes) : null,
        custody_origin_sha256: proof.originSha256, root_released: proof.rootReleased }) };
    };
    const closed = ownerWindow.withMutation(target.root, () => {
      const { baselineScope, terminal } = verify(true);
      const alreadyClosed = Boolean(fs.lstatSync(target.stoppedDisposition, { throwIfNoEntry: false }));
      if (!alreadyClosed) createChannel(target.stoppedDisposition, terminal);
      const measured = read(target.stoppedDisposition, CHANNEL_LIMIT);
      if (!measured.bytes.equals(terminal)) fail('review-fix-recovery-original-proof-unavailable');
      const canRecover = !proof.rootReleased || baselineScope === 'all-local-descendants';
      return { identity: measured.identity, canRecover, value: Object.freeze({ action: 'review-fix-interrupted-stopped', original_phase: 'started',
        dispatch_id: request.dispatchId, receipt_sha256: receiptSha, provider_called: 'unknown', already_closed: alreadyClosed,
        ...(!canRecover ? { reason_code: 'review-fix-recovery-writable-coverage-incomplete' } : {}) }) };
    });
    if (!closed.canRecover || request.reviewFixRecoveryOf !== undefined) return { value: closed.value };
    const stoppedHandle = Object.freeze({});
    stoppedProofs.set(stoppedHandle, { ...closed, target,
      request: require('./forge-attempt-recovery').callerRequestHash(request), verify });
    return { value: closed.value, stoppedHandle };
  }
  const observe = (close, reserved) => ownerWindow.withMutation(target.root, () => {
    const current = inspect(reserved);
    const { measured, receipt, origin, observed } = current;
    if (observed.launched) fail('review-fix-recovery-launch-possible');
    const baselineScope = assertIntactBaseline(request, target, current);
    assertCoordinatorStopped(origin.coordinator_pid);
    assertUnchanged(target, current);
    assertNoRetainedOutput(target, receipt);
    assertSameHeartbeat(readHeartbeat(target, receipt, origin), current.heartbeat);
    assertReservationMarker(target, reserved);
    if (!observed.alreadyClosed) {
      if (!close) fail('review-fix-recovery-original-proof-unavailable');
      createChannel(target.disposition, observed.terminal);
      if (!read(target.disposition, CHANNEL_LIMIT).bytes.equals(observed.terminal)) fail('review-fix-recovery-original-proof-unavailable');
    }
    return { preserveCustody: baselineScope === 'all-local-descendants',
      value: Object.freeze({ action: 'review-fix-prelaunch-closed', original_phase: 'started', dispatch_id: request.dispatchId,
        receipt_sha256: roots.digest(measured.bytes), provider_called: false, already_closed: observed.alreadyClosed }) };
  });
  const { value, preserveCustody } = observe(true);
  if (request.reviewFixRecoveryOf !== undefined) return { value };
  const handle = Object.freeze({});
  proofs.set(handle, { observe, value, target, request: require('./forge-attempt-recovery').callerRequestHash(request) });
  return { value, handle, preserveCustody };
}

function withClosedProof(handle, request, receiptFile, action) {
  const proof = proofs.get(handle);
  if (!proof || typeof receiptFile !== 'string' || path.resolve(receiptFile) !== proof.target.receiptFile
      || require('./forge-attempt-recovery').callerRequestHash(request) !== proof.request) {
    fail('review-fix-recovery-original-proof-unavailable');
  }
  return ownerWindow.withMutation(proof.target.root, () => {
    const { value: current } = proof.observe(false, proof.reserved);
    if (current.receipt_sha256 !== proof.value.receipt_sha256) fail('review-fix-recovery-original-proof-unavailable');
    return action(proof, current);
  });
}

function assertClosed(handle, request, receiptFile) {
  return withClosedProof(handle, request, receiptFile, (_proof, current) => current);
}

function withStoppedProof(handle, request, receiptFile, beforeWrite, action) {
  const proof = stoppedProofs.get(handle);
  if (!proof || typeof receiptFile !== 'string' || path.resolve(receiptFile) !== proof.target.receiptFile
      || require('./forge-attempt-recovery').callerRequestHash(request) !== proof.request) {
    fail('review-fix-recovery-original-proof-unavailable');
  }
  return ownerWindow.withMutation(proof.target.root, () => {
    const { terminal } = proof.verify(beforeWrite, proof.reserved);
    const closed = read(proof.target.stoppedDisposition, CHANNEL_LIMIT);
    if (!closed.bytes.equals(terminal) || roots.digest(closed.identity) !== roots.digest(proof.identity)) {
      fail('review-fix-recovery-original-proof-unavailable');
    }
    return action(proof);
  });
}

function assertStopped(handle, request, receiptFile, beforeWrite = true) {
  return withStoppedProof(handle, request, receiptFile, beforeWrite, proof => proof.value);
}

function reserveOriginal(proof, request, stateFile, route, reserve) {
  const { target } = proof;
  if (proof.reserved || typeof stateFile !== 'string' || roots.key(path.resolve(stateFile)) !== roots.key(target.stateFile)) {
    fail('review-fix-recovery-competing-attempt');
  }
  const attempt = require('./forge-attempt-recovery'), routeKey = attempt.routeKey(route);
  const saved = reserve();
  const bytes = read(target.stateFile).bytes, state = attempt.validateState(JSON.parse(bytes));
  if (state.reservations?.length !== 1 || state.reservations[0].route_key !== routeKey
      || roots.digest(state) !== roots.digest(saved)) fail('review-fix-recovery-competing-attempt');
  const reservationSha256 = roots.digest(state.reservations[0]), stateSha256 = roots.digest(bytes);
  const terminal = line({ schema_version: 1, dispatch_id: request.dispatchId,
    receipt_sha256: proof.value.receipt_sha256, route_key: routeKey, reservation_sha256: reservationSha256, state_sha256: stateSha256 });
  createChannel(target.reservationMarker, terminal);
  const marker = read(target.reservationMarker, CHANNEL_LIMIT);
  if (!marker.bytes.equals(terminal)) fail('review-fix-recovery-competing-attempt');
  proof.reserved = { marker, stateSha256, reservationSha256 };
  return reservationSha256;
}

function reserveClosed(handle, request, receiptFile, stateFile, route, reserve) {
  return withClosedProof(handle, request, receiptFile, proof => {
    const attempt = require('./forge-attempt-recovery');
    if (attempt.routeKey(route) !== attempt.routeKey(request.route)) fail('review-fix-recovery-competing-attempt');
    return reserveOriginal(proof, request, stateFile, route, reserve);
  });
}

function reserveStopped(handle, request, receiptFile, stateFile, route, reserve) {
  return withStoppedProof(handle, request, receiptFile, true, proof => {
    if (route?.worker_mode !== 'native') fail('review-fix-recovery-successor-custody-required');
    const destinationKey = require('./forge-recovery-transition').destinationKey;
    if (destinationKey(route) === destinationKey(request.route)) fail('review-fix-recovery-competing-attempt');
    const dispatchId = require('./forge-recovery-dispatch-id').recoveryDispatchId(request.dispatchId, randomUUID());
    return { dispatch_id: dispatchId, reservation_sha256: reserveOriginal(proof, request, stateFile, route, reserve) };
  });
}

module.exports = { eligible, prepare, start, markLaunch, recover, assertClosed, assertStopped, reserveClosed, reserveStopped };
