'use strict';

// Original attempt evidence stays read-only. The controller owns the separate
// terminal, and a started receipt never becomes a failed or delivered receipt.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const roots = require('./forge-code-roots');
const { readBoundedStableFile } = require('./forge-autonomy-sources');
const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;
const MAX_RECONCILIATION_BYTES = 16 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const OWNER_EVENTS = '.gsd/forge/events.jsonl';
const observations = new WeakMap();
const publicationPins = new WeakMap();
const adapters = new WeakMap();
const HEARTBEAT_FIELDS = new Set(['status', 'protocol_version', 'pid', 'adapter_pid', 'heartbeat_interval_ms',
  'dispatch_id', 'input_tokens', 'token_method', 'start_sha', 'started_at', 'updated_at']);

function refuse(code) {
  throw Object.assign(new Error(code), { code, provider_called: false });
}

function readReceipt(file) {
  let entry;
  try { entry = fs.lstatSync(file); }
  catch { refuse('interrupted-sidecar-receipt-unproved'); }
  const value = readBoundedStableFile(file, MAX_RECEIPT_BYTES);
  if (!entry.isFile() || entry.isSymbolicLink() || value.error || value.stat.nlink !== 1
      || value.stat.dev !== entry.dev || value.stat.ino !== entry.ino) {
    refuse('interrupted-sidecar-receipt-unproved');
  }
  let receipt;
  try { receipt = JSON.parse(value.buffer); }
  catch { refuse('interrupted-sidecar-receipt-unproved'); }
  return { receipt, sha256: roots.digest(value.buffer) };
}

function existsEntry(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function assertAbsent(file) {
  if (existsEntry(file)) refuse('saved-response-replay-required');
}

function runningHeartbeat(bytes, dispatchId, coordinatorPid) {
  if (bytes == null) return null;
  let row;
  try { row = JSON.parse(bytes); } catch { refuse('saved-response-replay-required'); }
  const pid = value => Number.isSafeInteger(value) && value > 0;
  if (!row || row.status !== 'running' || row.dispatch_id !== dispatchId
      || Object.keys(row).some(key => !HEARTBEAT_FIELDS.has(key))
      || row.pid !== null && !pid(row.pid) || !pid(row.adapter_pid)
      || coordinatorPid !== undefined && row.adapter_pid !== coordinatorPid
      || !Number.isSafeInteger(row.heartbeat_interval_ms) || row.heartbeat_interval_ms <= 0
      || row.protocol_version !== undefined && row.protocol_version !== 2
      || row.input_tokens !== undefined && (!Number.isSafeInteger(row.input_tokens) || row.input_tokens < 0)
      || row.token_method !== undefined && row.token_method !== 'heuristic-chars-4'
      || row.start_sha !== undefined && (typeof row.start_sha !== 'string' || row.start_sha.length > 128)
      || ![row.started_at, row.updated_at].every(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))) {
    refuse('saved-response-replay-required');
  }
  return { sha256: roots.digest(bytes), adapter_pid: row.adapter_pid };
}

function originalRecoveryBaseline(receipt, owner) {
  const baseline = receipt.recovery_baseline;
  if (!Object.hasOwn(receipt, 'interrupted_sidecar_events_origin')) return baseline;
  const origin = receipt.interrupted_sidecar_events_origin;
  if (!origin || typeof origin.owner !== 'string' || !path.isAbsolute(origin.owner)
    || owner !== undefined && roots.key(origin.owner) !== roots.key(owner)
    || origin.sha256 !== null && !SHA256.test(origin.sha256 || '')
    || !baseline?.protected_owner || !Array.isArray(baseline.protected_roots)) {
    refuse('interrupted-sidecar-receipt-unproved');
  }
  function restore(snapshot) {
    const restored = { ...snapshot };
    if (origin.sha256 === null) delete restored[OWNER_EVENTS];
    else restored[OWNER_EVENTS] = origin.sha256;
    return restored;
  }
  return { ...baseline, protected_owner: restore(baseline.protected_owner),
    protected_roots: baseline.protected_roots.map(row => roots.key(row.path) === roots.key(origin.owner)
      ? { ...row, snapshot: restore(row.snapshot) } : row) };
}

function receiptOriginSha(receipt) {
  // These three fields are transport diagnostics updated on the started receipt
  // after spawn. Exact current bytes are independently pinned during recovery.
  const { telemetry, final_evidence, ...immutable } = receipt;
  if (immutable.execution) {
    const { packaged_context, ...execution } = immutable.execution;
    immutable.execution = execution;
  }
  if (immutable.interrupted_sidecar_events_origin !== undefined) {
    immutable.recovery_baseline = originalRecoveryBaseline(immutable);
    return require('./forge-unit-controller').recordChecksum(immutable);
  }
  return roots.digest(immutable);
}

function reservationOf(request, files, identity, unit) {
  const attempt = require('./forge-attempt-recovery');
  const file = path.resolve(request.recoveryStateFile || files.resultFile + '.recovery.json');
  attempt.validateStateTarget(file, request, request.execution_contract);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const value = readBoundedStableFile(file, MAX_RECEIPT_BYTES);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || value.error
      || value.stat.dev !== stat.dev || value.stat.ino !== stat.ino) refuse('interrupted-sidecar-reservation-mismatch');
  let state;
  try { state = attempt.validateState(JSON.parse(value.buffer)); }
  catch { refuse('interrupted-sidecar-reservation-mismatch'); }
  const reservations = state.reservations ?? [];
  if (state.request_identity_sha256 !== identity || state.unit !== unit || !Array.isArray(reservations)
      || state.continuation || state.continuation_history?.length || state.abandonments?.length
      || state.attempts.some(row => row?.dispatch_id !== request.dispatchId)
      || reservations.some(row => !row || row.handoff_pending || row.adapter_preflight || row.abandonment)) {
    refuse('interrupted-sidecar-reservation-mismatch');
  }
  return { sha256: roots.digest(value.buffer), questions: state.pending_questions };
}

function assertNoOutput(files, receipt, dispatchId) {
  if (receipt?.phase !== 'started' || receipt.result != null || receipt.artifacts != null
      || receipt.saved_candidate != null || receipt.returned_response != null
      || receipt.failure != null || receipt.manifest_sha256 != null
      || receipt.milestone_delivery != null || receipt.provisional_replay != null) {
    refuse('saved-response-replay-required');
  }
  for (const suffix of ['.returned.json', '.manifest.json', '.receipt.json.response-anchor.json']) {
    assertAbsent(files.resultFile + suffix);
  }
  // A recovery-state record can hold consumed or reserved continuation identity.
  // Preserve it, and refuse a genuinely separate attempt for this disposition.
  const prefix = path.basename(files.resultFile);
  const directory = fs.opendirSync(path.dirname(files.resultFile));
  try {
    let entry, count = 0;
    while ((entry = directory.readSync()) !== null) {
      if (++count > 4096 || entry.name.startsWith(prefix + '.recovery-')
          || entry.name.startsWith(prefix + '.provisional-')) refuse('interrupted-sidecar-lineage-changed');
    }
  } finally { directory.closeSync(); }
  let heartbeat = null;
  try {
    const stat = fs.lstatSync(files.resultFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) refuse('saved-response-replay-required');
    const bytes = readBoundedStableFile(files.resultFile, 64 * 1024);
    if (bytes.error || bytes.stat.dev !== stat.dev || bytes.stat.ino !== stat.ino) refuse('saved-response-replay-required');
    heartbeat = runningHeartbeat(bytes.buffer, dispatchId);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return heartbeat;
}

function inspectOriginal(request, begin, run) {
  const sidecar = require('./forge-unit-sidecar');
  const attempt = require('./forge-attempt-recovery');
  const controller = require('./forge-unit-controller');
  const q = attempt.canonicalRequest(request);
  if (q.scope !== 'milestone' || q.unitType !== 'execute-task' || q.phase !== 'execute'
      || q.route?.worker_mode !== 'sidecar' || q.route.resolved_worker_engine !== 'codex'
      || q.linked_begin_key || q.ownerBroker || q.memberHandle
      || !q.execution_contract || !q.claim || !q.workflowId || !q.dispatchId || typeof q.runId !== 'string'
      || q.runId !== q.milestoneId) refuse('interrupted-sidecar-profile-unsupported');
  const files = sidecar.artifactAttemptFiles(q);
  if (roots.key(q.execution_contract.owner) !== roots.key(files.root)) refuse('interrupted-sidecar-root-mismatch');
  const unit = 'execute-task/' + q.taskId;
  const generation = begin?.lease_generation;
  if (begin?.unit?.key !== unit || begin?.action !== 'begin' || begin?.phase !== 'committed'
      || begin.milestone !== q.milestoneId || begin.host_runtime !== q.route.host_runtime
      || begin.workflow_binding?.workflow_id !== q.workflowId || typeof generation !== 'string' || !generation) {
    refuse('interrupted-sidecar-begin-mismatch');
  }
  if (run?.id !== q.runId || run?.kind !== 'milestone' || run?.host_runtime !== q.route.host_runtime
      || !run.write_claim || roots.digest(run.write_claim) !== roots.digest(q.claim)) {
    refuse('interrupted-sidecar-claim-mismatch');
  }
  const { receipt, sha256 } = readReceipt(files.receiptFile);
  const heartbeat = assertNoOutput(files, receipt, q.dispatchId);
  const fingerprint = sidecar.artifactFingerprint(q), identity = roots.digest(attempt.requestIdentity(q));
  if (receipt.dispatch_id !== q.dispatchId || receipt.fingerprint !== fingerprint
      || receipt.recovery_identity_sha256 !== identity || !receipt.retained_request) {
    refuse('interrupted-sidecar-receipt-unproved');
  }
  const archive = require('./forge-request-retention').assertForReceipt(q, receipt);
  if (archive.runtime_requirements.linked_entry || archive.runtime_requirements.owner_broker) {
    refuse('interrupted-sidecar-profile-unsupported');
  }
  const planHash = receipt.recovery_baseline?.input?.sha256;
  if (!SHA256.test(planHash || '')) refuse('interrupted-sidecar-baseline-unproved');
  const claimHash = roots.digest(run.write_claim);
  const requestHash = roots.digest({ owner: files.root, run: q.runId, unit, generation, dispatch: q.dispatchId,
    workflow: q.workflowId, contract: q.execution_contract, plan: planHash, claim: claimHash });
  return {
    request: q, files, receipt, receipt_sha256: sha256, heartbeat,
    reservation: reservationOf(q, files, identity, unit),
    rootPaths: [files.root, ...q.execution_contract.code_roots.map(root => root.path)],
    treeBinding: { dispatch_id: q.dispatchId, fingerprint, recovery_identity_sha256: identity,
      unit, claim_generation: run.write_claim.generation ?? null, lease_generation: generation },
    retainedOrigin: { owner: files.root, request_sha256: requestHash, begin_key: begin.idempotency_key,
      begin_sha256: controller.recordChecksum(begin), receipt_sha256: receiptOriginSha(receipt), claim_sha256: claimHash },
    archive_sha256: archive.archive_sha256
  };
}

function assertObservation(handle, challenge) {
  const entry = observations.get(handle);
  if (!entry) refuse('interrupted-sidecar-live-observation-required');
  return entry.assert(challenge);
}

function assertPublicationPin(handle, cwd, { allowUnassigned = false } = {}) {
  const entry = publicationPins.get(handle);
  if (!entry || roots.key(cwd) !== roots.key(entry.owner)) refuse('interrupted-sidecar-pin-unproved');
  return entry.read(allowUnassigned === true);
}

function sealPublication(handle, challenge, witness) {
  const entry = publicationPins.get(handle);
  if (!entry) refuse('interrupted-sidecar-pin-unproved');
  return entry.seal(challenge, witness);
}

function readPinnedRecord(file, expectedSha) {
  let visible;
  try { visible = fs.lstatSync(file); }
  catch { refuse('interrupted-sidecar-pin-unproved'); }
  const read = readBoundedStableFile(file, MAX_RECONCILIATION_BYTES);
  if (read.error || !visible.isFile() || visible.isSymbolicLink() || read.stat.nlink !== 1
      || read.stat.dev !== visible.dev || read.stat.ino !== visible.ino) refuse('interrupted-sidecar-pin-unproved');
  let record;
  try { record = JSON.parse(read.buffer); }
  catch { refuse('interrupted-sidecar-pin-unproved'); }
  if (roots.digest(record) !== expectedSha || !read.buffer.equals(Buffer.from(JSON.stringify(record) + '\n'))) {
    refuse('interrupted-sidecar-pin-unproved');
  }
  return record;
}

function persistPinnedRecord(file, record, expectedSha, assertFence) {
  const bytes = Buffer.from(JSON.stringify(record) + '\n');
  if (bytes.length > MAX_RECONCILIATION_BYTES) refuse('interrupted-sidecar-pin-invalid');
  if (existsEntry(file)) return readPinnedRecord(file, expectedSha);
  // Prepare the complete bytes outside the canonical filename. A stopped
  // publisher can leave staging data without reserving the native hash slot.
  const temporary = path.join(path.dirname(file), `.forge-interruption-${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, 'wx', 0o600);
  let staged = true;
  try {
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    assertFence();
    if (!existsEntry(file)) {
      fs.renameSync(temporary, file);
      staged = false;
    }
    return readPinnedRecord(file, expectedSha);
  } finally {
    if (staged) fs.unlinkSync(temporary);
  }
}

function publicationLockNames(owner, unit) {
  const lease = require('./forge-unit-lease');
  const key = path.basename(lease.leaseFile(owner, unit), '.json');
  return ['unit-controller-transactions', 'runs-ownership', `unit-lease-${key.slice(0, 48)}`];
}

function assertPublicationLocksReleased(owner, unit) {
  const locks = require('./forge-lock');
  if (publicationLockNames(owner, unit).some(name => existsEntry(locks.lockPath(owner, name)))) {
    refuse('interrupted-sidecar-publication-lock-unproved');
  }
}

function publicationMutexAuthority(handle, owner) {
  const observation = observations.get(handle);
  if (!observation?.publicationMutex) return undefined;
  if (roots.key(owner) !== roots.key(observation.owner)) refuse('interrupted-sidecar-publication-lock-unproved');
  observation.assertMutexFence();
  return observation.publicationMutex;
}

function stashPublicationLease(handle, owner, source, destination, checksum) {
  const observation = observations.get(handle);
  if (!observation?.publisher) return false;
  if (roots.key(owner) !== roots.key(observation.owner)) refuse('interrupted-sidecar-publication-lock-unproved');
  observation.assertMutexFence();
  return require('./forge-process-tree').stashRetainedPublicationLease(observation.publisher, { source, destination, checksum });
}

function custodyMutexRole(role, slot) {
  return role === 'lease' ? (slot === 1 ? 'lease-preflight' : 'lease-terminal') : role;
}

function publicationMutexEscrow(owner, operationId, epoch) {
  const control = roots.realDirectory(require('./forge-owner-transport-window').controlRoot(owner));
  return path.join(control, 'retained-publication-mutexes', operationId, String(epoch));
}

function createPublicationMutexEscrow(owner, operationId, epoch, protectedRoots, assertFence) {
  const control = roots.realDirectory(require('./forge-owner-transport-window').controlRoot(owner));
  const target = publicationMutexEscrow(owner, operationId, epoch);
  if (protectedRoots.some(directory => roots.within(directory, target) || roots.within(target, directory))) {
    refuse('interrupted-sidecar-publication-lock-unproved');
  }
  let directory = control;
  for (const part of path.relative(control, target).split(path.sep)) {
    assertFence();
    directory = path.join(directory, part);
    if (!existsEntry(directory)) fs.mkdirSync(directory, { mode: 0o700 });
    if (roots.key(roots.realDirectory(directory)) !== roots.key(directory)) refuse('interrupted-sidecar-publication-lock-unproved');
  }
  return target;
}

function enrolledPublicationResidues(owner, unit, operationId, publisher) {
  if (!publisher) return [];
  const tree = require('./forge-process-tree'), locks = require('./forge-lock');
  const roles = ['controller', 'registry', 'lease'];
  return publicationLockNames(owner, unit).flatMap((name, index) => {
    const directory = locks.lockPath(owner, name);
    if (!existsEntry(directory)) return [];
    const role = roles[index], matches = [];
    for (const slot of role === 'lease' ? [1, 2] : [1]) {
      const witness = locks.readPublicationMutexWitness(owner, name, slot);
      if (!witness) refuse('interrupted-sidecar-publication-lock-unproved');
      const pins = tree.readRetainedPublicationMutexes(publisher.handle, custodyMutexRole(role, slot));
      for (const pin of pins) if (pin.sha256 === witness.sha256 && pin.status === 'stopped' && pin.epoch < publisher.current.epoch) {
        matches.push({ witness, pin });
      }
    }
    if (matches.length !== 1) refuse('interrupted-sidecar-publication-lock-unproved');
    const { witness, pin: previous } = matches[0];
    const { marker, pin } = checkedPublicationMutex(directory, name, previous);
    if (pin.metadata_sha256 !== witness.metadata_sha256 || pin.marker_sha256 !== witness.marker_sha256) {
      refuse('interrupted-sidecar-publication-lock-unproved');
    }
    const relative = path.relative(owner, directory).split(path.sep).join('/');
    const archiveRoot = publicationMutexEscrow(owner, operationId, previous.epoch);
    return [{ directory, archive: path.join(archiveRoot, `${role}-${witness.slot}.retired`), archiveRoot,
      publisher: previous, pin, witness,
      effects: [{ path: relative + '/', sha256: 'directory', required: true },
        { path: `${relative}/${marker}/`, sha256: 'directory', required: true },
        { path: `${relative}/metadata.json`, sha256: pin.metadata_sha256, required: true }] }];
  });
}

function checkedPublicationMutex(directory, name, publisher, expected) {
  const locks = require('./forge-lock');
  const metadataFile = locks.metaPath(directory);
  let visible;
  try {
    const root = fs.lstatSync(directory);
    if (!root.isDirectory() || root.isSymbolicLink()) refuse('interrupted-sidecar-publication-lock-unproved');
    visible = fs.lstatSync(metadataFile);
  } catch { refuse('interrupted-sidecar-publication-lock-unproved'); }
  if (!visible.isFile() || visible.isSymbolicLink() || visible.nlink !== 1) {
    refuse('interrupted-sidecar-publication-lock-unproved');
  }
  const read = readBoundedStableFile(metadataFile, 16 * 1024);
  if (read.error || read.stat.nlink !== 1 || read.stat.dev !== visible.dev || read.stat.ino !== visible.ino) {
    refuse('interrupted-sidecar-publication-lock-unproved');
  }
  let metadata;
  try { metadata = JSON.parse(read.buffer); }
  catch { refuse('interrupted-sidecar-publication-lock-unproved'); }
  if (metadata?.name !== name || metadata.holder_pid !== publisher.pid || !metadata.generation
    || !/^[A-Za-z0-9._-]{1,160}$/.test(metadata.owner_token || '')
    || !locks.matchesDirectoryLayout(directory, metadata.owner_token, ['metadata.json'])) {
    refuse('interrupted-sidecar-publication-lock-unproved');
  }
  const marker = `owner-${metadata.owner_token}`;
  const pin = { name, metadata_sha256: roots.digest(read.buffer), marker_sha256: roots.digest(marker) };
  if (expected && roots.digest(pin) !== roots.digest(expected)) refuse('interrupted-sidecar-publication-lock-unproved');
  return { marker, pin };
}

function capturePublicationLocks(owner, unit, publisher, witness) {
  const locks = require('./forge-lock'), rows = witness?.lock_effects;
  const names = publicationLockNames(owner, unit);
  if (!Array.isArray(rows) || rows.length !== names.length * 3 || rows.some(row => typeof row?.path !== 'string')) {
    refuse('interrupted-sidecar-publication-lock-unproved');
  }
  const exact = new Map(rows.map(row => [row.path, row]));
  if (exact.size !== rows.length) refuse('interrupted-sidecar-publication-lock-unproved');
  return names.map(name => {
    const directory = locks.lockPath(owner, name);
    const { marker, pin } = checkedPublicationMutex(directory, name, publisher);
    const relative = path.relative(owner, directory).split(path.sep).join('/');
    for (const [file, sha256] of [[relative + '/', 'directory'], [`${relative}/${marker}/`, 'directory'],
      [`${relative}/metadata.json`, pin.metadata_sha256]]) {
      const row = exact.get(file);
      if (!row?.required || row.sha256 !== sha256) refuse('interrupted-sidecar-publication-lock-unproved');
    }
    return pin;
  });
}

function archivePublicationResidues(owner, rows, assertFence, publisher) {
  if (!rows.length) return;
  const windows = require('./forge-owner-transport-window');
  const control = roots.realDirectory(windows.controlRoot(owner));
  for (const row of rows) {
    assertFence();
    const relative = path.relative(control, row.archiveRoot);
    if (path.isAbsolute(relative) || relative.startsWith('..') || !relative) refuse('interrupted-sidecar-publication-lock-unproved');
    let physical = control;
    for (const part of relative.split(path.sep)) {
      physical = path.join(physical, part);
      if (!existsEntry(physical)) fs.mkdirSync(physical, { mode: 0o700 });
      if (roots.key(roots.realDirectory(physical)) !== roots.key(physical)) refuse('interrupted-sidecar-publication-lock-unproved');
    }
    if (fs.statSync(row.directory).dev !== fs.statSync(physical).dev || existsEntry(row.archive)) {
      refuse('interrupted-sidecar-publication-lock-unproved');
    }
    checkedPublicationMutex(row.directory, row.pin.name, row.publisher, row.pin);
    const current = require('./forge-lock').readPublicationMutexWitness(owner, row.pin.name, row.witness.slot);
    if (current?.sha256 !== row.witness.sha256) refuse('interrupted-sidecar-publication-lock-unproved');
    require('./forge-process-tree').renameRetainedPublicationMutex(publisher.handle, {
      source: row.directory, destination: row.archive, phase: 'archive', witness: row.witness,
    });
    if (existsEntry(row.directory)) refuse('interrupted-sidecar-publication-lock-unproved');
    checkedPublicationMutex(row.archive, row.pin.name, row.publisher, row.pin);
    const moved = fs.lstatSync(row.archive, { bigint: true }), { device, file, birth } = row.witness.directory;
    if (String(moved.dev) !== device || String(moved.ino) !== file || String(moved.birthtimeNs) !== birth) {
      refuse('interrupted-sidecar-publication-lock-unproved');
    }
  }
}

function createHostAdapter({ coordination, authorizeReentry, readPendingQuestions, readManagedCommitment, processTreePreparation } = {}) {
  require('./forge-owner-window-recovery').assertAdapter(coordination);
  if (!require('./forge-process-tree').supportsRetainedCustody(processTreePreparation)) {
    refuse('interrupted-sidecar-custody-unproved');
  }
  if (typeof authorizeReentry !== 'function' || typeof readPendingQuestions !== 'function'
      || (readManagedCommitment !== undefined && typeof readManagedCommitment !== 'function')) {
    refuse('interrupted-sidecar-live-authority-required');
  }
  const adapter = Object.freeze({});
  adapters.set(adapter, { coordination, authorizeReentry, readPendingQuestions, readManagedCommitment, processTreePreparation });
  return adapter;
}

function assertLiveAdapter(adapter, request) {
  const live = adapters.get(adapter);
  if (!live) refuse('interrupted-sidecar-live-authority-required');
  const { actor } = require('./forge-owner-window-recovery').assertAdapter(live.coordination);
  if (actor.hostRuntime !== request.route?.host_runtime) refuse('interrupted-sidecar-host-changed');
  return { live, actor };
}

function pendingQuestions(live, source, run) {
  const current = live.readPendingQuestions(Object.freeze({
    owner: source.files.root, unit: source.treeBinding.unit, dispatch_id: source.treeBinding.dispatch_id,
    begin_key: source.retainedOrigin.begin_key
  }));
  if (!Array.isArray(current)) refuse('interrupted-sidecar-questions-unproved');
  const { mergePendingQuestions, resolvePendingQuestions } = require('./forge-interaction');
  const lists = [run.pending_questions, source.receipt.input_pending_questions, source.receipt.pending_questions,
    source.reservation?.questions];
  let questions;
  try {
    const answers = current.filter(row => row?.status === 'resolved');
    if (mergePendingQuestions([], current).length !== current.length) refuse('interrupted-sidecar-questions-unproved');
    questions = [...lists, current].reduce((total, list) => mergePendingQuestions(total, list || []), []);
    if (answers.length) questions = resolvePendingQuestions(questions, answers);
    const confirmed = new Map(answers.map(row => [row.id, row.answer]));
    if (lists.some(list => list?.some(row => row?.status === 'resolved'
        && (!confirmed.has(row.id) || confirmed.get(row.id) !== row.answer)))) refuse('interrupted-sidecar-questions-unproved');
  } catch { refuse('interrupted-sidecar-questions-unproved'); }
  if (questions.some(row => row.status !== 'resolved')) refuse('interrupted-sidecar-questions-pending');
  return questions;
}

function custodyIdentity(proof) {
  const { record_sha256, journal_sha256, binding_sha256, retained_origin_sha256 } = proof.evidence || {};
  if (proof.status !== 'stopped' || !proof.handle
      || ![record_sha256, journal_sha256, binding_sha256, retained_origin_sha256].every(value => SHA256.test(value || ''))) {
    refuse(proof.status === 'alive' ? 'interrupted-sidecar-descendants-alive' : 'interrupted-sidecar-custody-unproved');
  }
  return roots.digest({ method: proof.method, record_sha256, journal_sha256, binding_sha256, retained_origin_sha256 });
}

function authorizeReentry(live, challenge) {
  const decision = live.authorizeReentry(challenge);
  if (decision?.authorized !== true || decision.challenge_sha256 !== roots.digest(challenge)
      || typeof decision.reference !== 'string' || !decision.reference.trim() || decision.reference.length > 512) {
    refuse('owner-interruption-reentry-authorization-required');
  }
  return decision.reference;
}

async function recover(request, options, stateFile) {
  const { beginKey, expectedRecordSha256, adapter, svnSnapshotLimits } = options || {};
  if (process.platform !== 'win32') refuse('interrupted-sidecar-profile-unsupported');
  if (typeof beginKey !== 'string' || !beginKey || !SHA256.test(expectedRecordSha256 || '')) {
    refuse('interrupted-sidecar-lineage-required');
  }
  const { live, actor } = assertLiveAdapter(adapter, request);
  const owner = roots.realDirectory(request.contextRoot || request.cwd);
  const controller = require('./forge-unit-controller'), runs = require('./forge-runs');
  const begin = controller.lookupRecord(owner, 'transaction', beginKey);
  if (!begin) refuse('interrupted-sidecar-begin-mismatch');
  const controllerOptions = { expectedRecordSha256, hostRuntime: actor.hostRuntime, expectedSession: actor.sessionId,
    lineage: { begin_key: beginKey, begin_checksum: controller.recordChecksum(begin), successors: [] } };
  const run = runs.get(owner, request.runId);
  const source = inspectOriginal(request, begin, run);
  const windows = require('./forge-owner-transport-window');
  const expectsProducer = source.receipt.interrupted_sidecar_producer === true;
  const prior = run?.owner_resume_history?.find(row => row.kind === 'interrupted-owner-transfer'
    && row.previous_record_sha256 === expectedRecordSha256);
  let priorBasis;
  if (prior) {
    // The controller independently verifies the manifest, terminal and exact actor.
    priorBasis = controller.verifyOwnerInterruption(owner, prior);
    const previous = priorBasis.safety?.[0]?.started_sidecar_attempt;
    if (!previous || previous.dispatch_id !== source.treeBinding.dispatch_id
        || previous.request_sha256 !== source.retainedOrigin.request_sha256
        || previous.receipt_sha256 !== source.receipt_sha256) refuse('interrupted-sidecar-lineage-changed');
    if (!expectsProducer) return runs.settleInterruptedOwner(owner, request.runId, { ...controllerOptions,
      startedSidecarObservation: Object.freeze({}) });
    const guard = require('./forge-artifact-reconciliation').lock({ owner });
    try {
      if (!windows.readRetainedSidecarRecovery(owner, guard)) {
        assertPublicationLocksReleased(owner, source.treeBinding.unit);
        return runs.readSettledSidecarTransfer(owner, request.runId, controllerOptions, guard);
      }
    } finally { guard.release(); }
  }
  if (stateFile !== undefined && roots.key(path.resolve(stateFile)) !== roots.key(path.resolve(source.request.recoveryStateFile
    || source.files.resultFile + '.recovery.json'))) refuse('interrupted-sidecar-reservation-mismatch');
  const questionsSha = roots.digest(pendingQuestions(live, source, run));
  const coordination = require('./forge-owner-window-recovery');
  const lockGeneration = source.receipt.interrupted_sidecar_generation;
  if (typeof lockGeneration !== 'string' || !lockGeneration || lockGeneration.length > 256) {
    refuse('interrupted-sidecar-window-mismatch');
  }
  const tree = require('./forge-process-tree'), preparation = live.processTreePreparation;
  const custody = tree.proveRetainedDescendantsStopped({ recordFile: source.files.resultFile + '.process-tree.jsonl',
    binding: source.treeBinding, roots: source.rootPaths,
    retainedOrigin: { ...source.retainedOrigin, coordination_generation: lockGeneration }, preparation });
  const custodySha = custodyIdentity(custody);
  if (expectsProducer && custody.evidence.root_released !== true) {
    refuse('interrupted-sidecar-worker-release-unproved');
  }
  const producerHead = expectsProducer ? tree.readRetainedProducerHead(custody.handle) : null;
  if (expectsProducer && !producerHead) refuse('interrupted-sidecar-owner-delta-unproved');
  const readManagedCommitment = expectsProducer ? challenge => {
    if (roots.key(challenge.owner) !== roots.key(owner) || challenge.dispatch_id !== source.treeBinding.dispatch_id
      || challenge.receipt_sha256 !== source.receipt_sha256) return null;
    return producerHead;
  } : live.readManagedCommitment;
  const previousCoordinator = { pid: custody.evidence.coordinator_pid, lock_generation: lockGeneration };
  if (!Number.isSafeInteger(previousCoordinator.pid) || previousCoordinator.pid <= 0 || previousCoordinator.pid === process.pid) {
    refuse('interrupted-sidecar-window-mismatch');
  }
  if (source.heartbeat && source.heartbeat.adapter_pid !== previousCoordinator.pid) refuse('saved-response-replay-required');
  const reentryChallenge = Object.freeze({ kind: 'interrupted-sidecar-reentry-v1', owner, milestone: source.request.milestoneId,
    unit: source.treeBinding.unit, begin_key: beginKey, begin_checksum: source.retainedOrigin.begin_sha256,
    dispatch_id: source.treeBinding.dispatch_id, receipt_sha256: source.receipt_sha256,
    reservation_sha256: source.reservation?.sha256 ?? null });
  const reentryReference = authorizeReentry(live, reentryChallenge);
  if (priorBasis && priorBasis.safety[0].reentry_authorization_reference !== reentryReference) {
    refuse('interrupted-sidecar-authority-changed');
  }
  function assertOriginUnchanged() {
    assertLiveAdapter(adapter, source.request);
    tree.assertDescendants(custody.handle);
    const current = inspectOriginal(source.request, begin, run);
    if (roots.digest(current.retainedOrigin) !== roots.digest(source.retainedOrigin)
        || current.archive_sha256 !== source.archive_sha256 || current.receipt_sha256 !== source.receipt_sha256
        || current.heartbeat?.sha256 !== source.heartbeat?.sha256
        || current.reservation?.sha256 !== source.reservation?.sha256) refuse('interrupted-sidecar-attempt-changed');
  }
  const reconciliation = require('./forge-interrupted-sidecar-reconciliation');
  const publicationLock = require('./forge-artifact-reconciliation').lock;
  const guard = publicationLock({ owner });
  const handle = Object.freeze({});
  const operationId = controller.ownerInterruptionIdentity(run.id, expectedRecordSha256, controllerOptions.lineage);
  const filePrefix = `${source.files.resultFile}.interruption-${operationId}`;
  const reconciliationFile = checksum => `${filePrefix}.${checksum}.reconciliation.json`;
  const publicationFile = checksum => `${filePrefix}.${checksum}.publication.json`;
  try {
    const publisher = expectsProducer ? tree.claimRetainedPublicationWriter(custody.handle, {
      operation_sha256: operationId, actor_sha256: controller.recordChecksum({ host_runtime: actor.hostRuntime,
        session_sha256: controller.recordChecksum(actor.sessionId) }),
    }) : null;
    function assertFence() {
      publicationLock.assertGuard(owner, guard);
      assertOriginUnchanged();
      return true;
    }
    const assertMutexFence = () => {
      publicationLock.assertGuard(owner, guard);
      assertLiveAdapter(adapter, source.request);
      return true;
    };
    let deferral = expectsProducer ? windows.readRetainedSidecarRecovery(owner, guard) : null;
    if ((deferral && deferral.operation_id !== operationId) || (prior && !deferral)) refuse('interrupted-sidecar-window-mismatch');
    const window = coordination.capture({ owner, request: source.request, svnSnapshotLimits });
    if (window.seen) {
      if (prior) refuse('interrupted-sidecar-window-mismatch');
      const scope = window.scope;
      if (scope?.begin_key !== beginKey || scope.begin_sha256 !== source.retainedOrigin.begin_sha256
          || scope.request_sha256 !== source.retainedOrigin.request_sha256
          || scope.receipt?.sha256 !== source.receipt_sha256
          || scope.custody?.holder_pid !== previousCoordinator.pid
          || scope.custody.generation !== lockGeneration) refuse('interrupted-sidecar-window-mismatch');
      publicationLock.assertHeld(owner, guard);
      assertOriginUnchanged();
      if (expectsProducer) {
        deferral = { operation_id: operationId, binding_sha256: scope.binding_sha256 };
        windows.markRetainedSidecarRecovery(owner, deferral, guard);
      }
      await windows.withPublicationContext(owner, guard, () => coordination.recover({ owner, request: source.request,
        expected: window.observation_sha256, adapter: live.coordination, svnSnapshotLimits }));
      assertFence();
    }
    const reconciledSlot = tree.readRetainedReconciliation(custody.handle);
    let reconciliationSha = reconciledSlot.sha256;
    let sealedPublicationSha;
    function checkPlan(plan) {
      if (!plan || typeof plan.owner !== 'string' || roots.key(plan.owner) !== roots.key(owner) || plan.milestone !== run.id
        || plan.run_before_sha256 !== expectedRecordSha256 || plan.begin_key !== beginKey
        || plan.begin_checksum !== source.retainedOrigin.begin_sha256 || plan.operation_id !== operationId
        || plan.actor?.host_runtime !== actor.hostRuntime || plan.actor.session_sha256 !== controller.recordChecksum(actor.sessionId)
        || plan.claim_sha256 !== controller.recordChecksum(run.write_claim)
        || plan.started_sidecar_attempt?.receipt_sha256 !== source.receipt_sha256
        || plan.started_sidecar_attempt?.custody_sha256 !== custodySha
        || plan.started_sidecar_attempt?.request_sha256 !== source.retainedOrigin.request_sha256
        || plan.started_sidecar_attempt?.dispatch_id !== source.treeBinding.dispatch_id) {
        refuse('interrupted-sidecar-publication-pin-invalid');
      }
      return plan;
    }
    function publishedPlan() {
      publicationLock.assertGuard(owner, guard);
      // This native slot is write-once. Every controller write still checks
      // the exact living keeper through assertFence before publication.
      if (!sealedPublicationSha) {
        const slot = tree.readRetainedReconciliation(custody.handle, 'publication');
        if (slot.status === 'unassigned') return null;
        sealedPublicationSha = slot.sha256;
      }
      const seal = readPinnedRecord(publicationFile(sealedPublicationSha), sealedPublicationSha);
      if (seal.reconciliation_sha256 !== reconciliationSha || !seal.plan) refuse('interrupted-sidecar-publication-pin-invalid');
      return { sha256: sealedPublicationSha, plan: checkPlan(seal.plan), seal };
    }
    publicationPins.set(handle, {
      owner,
      read(allowUnassigned) {
        const current = publishedPlan();
        if (!current && allowUnassigned) return null;
        if (!current) refuse('interrupted-sidecar-pin-unproved');
        return coordination.freezeChallenge(current.plan);
      },
      seal(plan, witness) {
        publicationLock.assertGuard(owner, guard);
        if (publisher) tree.assertRetainedPublicationWriter(publisher.handle);
        const record = { reconciliation_sha256: reconciliationSha, plan: checkPlan(plan) };
        if (publisher) {
          const before = readBoundedStableFile(runs.runFile(owner, run.id), 65536);
          if (before.error || before.stat.nlink !== 1 || roots.digest(before.buffer) !== expectedRecordSha256) {
            refuse('interrupted-sidecar-publication-pin-invalid');
          }
          Object.assign(record, { writer: publisher.current, run_before: before.buffer.toString('base64'),
            locks: capturePublicationLocks(owner, source.treeBinding.unit, publisher.current, witness) });
        }
        const expectedSha = roots.digest(record);
        persistPinnedRecord(publicationFile(expectedSha), record, expectedSha, assertFence);
        tree.pinRetainedReconciliation(custody.handle, expectedSha, 'publication');
        sealedPublicationSha = expectedSha;
        return expectedSha;
      },
    });
    let requireCommittedAlias = false;
    function committedTransfer(publication) {
      if (!publication || !prior || typeof publication.seal.run_before !== 'string') {
        refuse('interrupted-sidecar-publication-pin-invalid');
      }
      const originalBytes = Buffer.from(publication.seal.run_before, 'base64');
      const transfer = runs.inspectCommittedSidecarTransfer(owner, run.id,
        { prior, originalBytes, plan: publication.plan, actor });
      if (requireCommittedAlias) transfer.effects[1].required = true;
      return { ...transfer, originalBytes };
    }
    if (prior && reconciledSlot.status !== 'pinned') refuse('interrupted-sidecar-publication-pin-invalid');
    const resume = reconciledSlot.status === 'pinned' ? {
      pin: readPinnedRecord(reconciliationFile(reconciliationSha), reconciliationSha), operationId,
      authenticatePin(binding) {
        return binding.pin_sha256 === reconciliationSha
          && tree.readRetainedReconciliation(custody.handle).sha256 === reconciliationSha;
      },
      readEffects() {
        const publication = publishedPlan();
        const staged = enrolledPublicationResidues(owner, source.treeBinding.unit, operationId, publisher);
        const transfer = prior ? committedTransfer(publication) : null;
        const terminal = publication ? controller.readStartedSidecarEffects(owner, handle, transfer?.originalBytes) : [];
        return terminal.concat(staged.flatMap(row => row.effects), transfer?.effects ?? []);
      },
      ...(prior ? { readTransfer: () => committedTransfer(publishedPlan()) } : {}),
    } : undefined;
    const reconciled = await reconciliation.prepare({ request: source.request, writerAdapter: live.coordination,
      publicationGuard: guard, assertFence, readManagedCommitment, svnSnapshotLimits, previousCoordinator, resume });
    if (!resume) {
      const pin = reconciliation.exportPin(reconciled, operationId);
      reconciliationSha = roots.digest(pin);
      persistPinnedRecord(reconciliationFile(reconciliationSha), pin, reconciliationSha, assertFence);
      tree.pinRetainedReconciliation(custody.handle, reconciliationSha);
    }
    if (resume && publisher) {
      const residues = enrolledPublicationResidues(owner, source.treeBinding.unit, operationId, publisher);
      if (residues.length) {
        reconciliation.assertUnchanged(reconciled, { publicationGuard: guard });
        archivePublicationResidues(owner, residues, assertFence, publisher);
        reconciliation.assertUnchanged(reconciled, { publicationGuard: guard });
      }
    }
    if (prior) {
      const terminal = publishedPlan(), transfer = committedTransfer(terminal);
      const check = () => {
        assertFence();
        const committed = committedTransfer(publishedPlan());
        if (committed.afterSha !== transfer.afterSha || committed.aliasBytes !== transfer.aliasBytes) {
          refuse('interrupted-sidecar-publication-pin-invalid');
        }
      };
      reconciliation.assertUnchanged(reconciled, { publicationGuard: guard });
      windows.withPublicationContext(owner, guard, () => windows.withMutation(owner, () =>
        controller.writeStartedSidecarRegistry(owner, handle, transfer.aliasFile, transfer.aliasBytes, check)));
      requireCommittedAlias = true;
      reconciliation.assertUnchanged(reconciled, { publicationGuard: guard });
      assertPublicationLocksReleased(owner, source.treeBinding.unit);
      windows.clearRetainedSidecarRecovery(owner, deferral, guard);
      tree.acknowledgeRetainedReconciliation(custody.handle, terminal.sha256);
      return { status: 'already-settled', record: runs.get(owner, run.id), interruption: prior };
    }
    const publicationMutex = publisher && require('./forge-lock').createPublicationMutexAuthority({
      owner, escrowDirectory: createPublicationMutexEscrow(owner, operationId, publisher.current.epoch, source.rootPaths, assertMutexFence),
      unitLeaseName: publicationLockNames(owner, source.treeBinding.unit)[2], assertCurrent: assertMutexFence,
      pin: witness => tree.pinRetainedPublicationMutex(publisher.handle, custodyMutexRole(witness.role, witness.slot), witness.sha256, witness.directory),
      renameNoReplace: change => {
        try { return tree.renameRetainedPublicationMutex(publisher.handle, change); }
        catch (error) {
          if ([80, 183].includes(error.nativeError)) throw Object.assign(error, { code: 'EEXIST' });
          throw error;
        }
      },
    });
    observations.set(handle, { owner, publicationMutex, publisher: publisher?.handle, assertMutexFence, assert(challenge) {
      if (windows.currentPublicationGuard(owner, true) !== guard
          || roots.key(challenge.cwd) !== roots.key(owner) || challenge.begin.idempotency_key !== beginKey
          || controller.recordChecksum(challenge.begin) !== source.retainedOrigin.begin_sha256
          || roots.digest(challenge.run.write_claim) !== source.retainedOrigin.claim_sha256) {
        refuse('interrupted-sidecar-lineage-changed');
      }
      assertFence();
      const questions = pendingQuestions(live, source, challenge.run);
      if (roots.digest(questions) !== questionsSha) refuse('interrupted-sidecar-questions-unproved');
      if (authorizeReentry(live, reentryChallenge) !== reentryReference) refuse('interrupted-sidecar-authority-changed');
      reconciliation.assertUnchanged(reconciled, { publicationGuard: guard, effects: challenge.effects });
      const proof = reconciliation.evidence(reconciled);
      return { roots: proof.roots, pending_questions: questions,
        observation_reference: 'retained-sidecar-custody:' + custodySha,
        reentry_authorization_reference: reentryReference,
        started_sidecar_attempt: { dispatch_id: source.treeBinding.dispatch_id, receipt_sha256: source.receipt_sha256,
          request_sha256: source.retainedOrigin.request_sha256, custody_sha256: custodySha,
          reconciliation_sha256: reconciliation.identity(reconciled) } };
    } });
    const result = windows.withPublicationContext(owner, guard, () =>
      runs.settleInterruptedOwner(owner, request.runId, { ...controllerOptions, startedSidecarObservation: handle }));
    const terminal = publishedPlan();
    if (terminal && result.status === 'interrupted-and-transferred') {
      controller.verifyOwnerInterruption(owner, result.interruption);
      if (publisher) assertPublicationLocksReleased(owner, source.treeBinding.unit);
      if (deferral) windows.clearRetainedSidecarRecovery(owner, deferral, guard);
      tree.acknowledgeRetainedReconciliation(custody.handle, terminal.sha256);
    }
    return result;
  } finally {
    observations.delete(handle);
    publicationPins.delete(handle);
    guard.release();
  }
}

module.exports = { assertObservation, assertPublicationPin, sealPublication, publicationMutexAuthority, stashPublicationLease, createHostAdapter, recover,
  readReceipt, inspectOriginal, originalRecoveryBaseline, receiptOriginSha, runningHeartbeat };
