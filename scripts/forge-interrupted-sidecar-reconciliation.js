'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const roots = require('./forge-code-roots');
const execution = require('./forge-task-execution');
const windows = require('./forge-owner-window-recovery');
const managed = require('./forge-managed-attribution');

const VERSION = 'interrupted-sidecar-reconciliation-v1';
const PIN_KIND = 'interrupted-sidecar-reconciliation-pin-v1';
const SHA = /^[a-f0-9]{64}$/;
const OUTPUT_LIMIT = 8 * 1024 * 1024;
const MAX_PROTECTED_ENTRIES = 32768;
const MAX_GIT_ENTRIES = 32768;
const MAX_GIT_BYTES = 2 * 1024 * 1024 * 1024;
const handles = new WeakMap();
const inGsd = relative => /^\.gsd(?:\/|$)/.test(roots.key(relative));
const protectedDigest = snapshot => roots.digest(Object.entries(snapshot).sort(([a], [b]) => a.localeCompare(b)));
const plain = value => !!value && Object.getPrototypeOf(value) === Object.prototype;

function fail(code, cause) {
  throw Object.assign(new Error(code, { cause }), { code });
}

const ref = value => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\r\n\0]/.test(value);
const bytesSha = bytes => roots.digest(bytes);
const checkStat = (a, b) => ['dev', 'ino', 'mode', 'size', 'birthtimeNs', 'ctimeNs', 'mtimeNs', 'nlink']
  .every(field => a[field] === b[field]);

function hashFile(file, budget) {
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) fail('interrupted-sidecar-root-unmeasured');
  if (stat.size > budget.remaining) fail('interrupted-sidecar-root-bound');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    if (!checkStat(stat, fs.fstatSync(fd, { bigint: true }))) fail('interrupted-sidecar-observation-changed');
    const hash = crypto.createHash('sha256'), buffer = budget.buffer;
    let remaining = stat.size;
    while (remaining > 0n) {
      const length = Math.min(Number(remaining), buffer.length), count = fs.readSync(fd, buffer, 0, length, null);
      if (!count) fail('interrupted-sidecar-observation-changed');
      hash.update(buffer.subarray(0, count));
      remaining -= BigInt(count);
    }
    if (!checkStat(stat, fs.fstatSync(fd, { bigint: true })) || !checkStat(stat, fs.lstatSync(file, { bigint: true }))) {
      fail('interrupted-sidecar-observation-changed');
    }
    budget.remaining -= stat.size;
    return { sha256: hash.digest('hex'), mode: Number(stat.mode & 0o777n) };
  } finally { fs.closeSync(fd); }
}

function gitWorktree(root) {
  const budget = { remaining: BigInt(MAX_GIT_BYTES), buffer: Buffer.allocUnsafe(64 * 1024) }, entries = [];
  function visit(directory, relative, depth) {
    if (depth > 80) fail('interrupted-sidecar-root-bound');
    const initial = fs.lstatSync(directory, { bigint: true });
    if (!initial.isDirectory() || initial.isSymbolicLink()) fail('interrupted-sidecar-root-unmeasured');
    const names = fs.readdirSync(directory).sort();
    for (const name of names) {
      const local = relative ? `${relative}/${name}` : name, key = roots.key(name);
      if (!relative && (key === '.git' || key === '.gsd')) continue;
      if (key === '.git' || key === '.svn') fail('interrupted-sidecar-root-unmeasured');
      if (entries.length >= MAX_GIT_ENTRIES) fail('interrupted-sidecar-root-bound');
      const absolute = path.join(directory, name), stat = fs.lstatSync(absolute, { bigint: true });
      if (stat.isDirectory()) {
        entries.push([local, { mode: Number(stat.mode & 0o777n) }]);
        visit(absolute, local, depth + 1);
      } else {
        const file = hashFile(absolute, budget);
        if (file === null) fail('interrupted-sidecar-observation-changed');
        entries.push([local, file]);
      }
    }
    if (!checkStat(initial, fs.lstatSync(directory, { bigint: true }))
        || roots.digest(names) !== roots.digest(fs.readdirSync(directory).sort())) fail('interrupted-sidecar-observation-changed');
  }
  visit(root, '', 0);
  return roots.digest(entries);
}

function gitSnapshot(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  env.GIT_OPTIONAL_LOCKS = '0';
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env, windowsHide: true, timeout: 15000, maxBuffer: OUTPUT_LIMIT });
  try {
    const head = git('rev-parse', '--verify', 'HEAD').toString('utf8').trim();
    const index = git('ls-files', '--stage', '-z');
    const worktree_sha256 = gitWorktree(root);
    if (head !== git('rev-parse', '--verify', 'HEAD').toString('utf8').trim()
        || !index.equals(git('ls-files', '--stage', '-z'))) {
      fail('interrupted-sidecar-observation-changed');
    }
    return { head, index_sha256: bytesSha(index), worktree_sha256 };
  } catch (error) {
    if (error.code?.startsWith?.('interrupted-sidecar-')) throw error;
    fail('interrupted-sidecar-root-unmeasured', error);
  }
}

function svnSnapshot(root, limits) {
  const { start_sha, svn_state } = require('./forge-surgical-reset').captureSvnCoordinationSnapshot(root, limits);
  // Owner metadata is observed separately with exact bytes. A versioned .gsd
  // also has SVN scheduling and property semantics and cannot be projected here.
  const baseline = svn_state.baseline;
  if ([...baseline.inventory, ...baseline.local_nodes].some(row => inGsd(row.path))) fail('interrupted-sidecar-root-unmeasured');
  return { start_sha, baseline, entries: svn_state.entries.filter(row => !inGsd(row.path)) };
}

function rootIdentity(owner) {
  const stat = fs.statSync(owner, { bigint: true });
  return roots.digest([roots.key(owner), String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

function stableBytes(file, limit, optional = false) {
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(limit)) fail('interrupted-sidecar-channel-unmeasured');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    if (!checkStat(stat, fs.fstatSync(fd, { bigint: true }))) fail('interrupted-sidecar-observation-changed');
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) fail('interrupted-sidecar-observation-changed');
      offset += count;
    }
    if (!checkStat(stat, fs.fstatSync(fd, { bigint: true })) || !checkStat(stat, fs.lstatSync(file, { bigint: true }))) {
      fail('interrupted-sidecar-observation-changed');
    }
    return bytes;
  } finally { fs.closeSync(fd); }
}

function measure(request, owner, svnSnapshotLimits) {
  const contract = roots.validateContract(request.execution_contract, { owner, revalidate: true });
  const runFile = require('./forge-runs').runFile(owner, request.runId);
  const runBytes = stableBytes(runFile, 65536), run = JSON.parse(runBytes);
  if (run.kind !== 'milestone' || !run.active || run.id !== request.runId || run.host_runtime !== request.route.host_runtime
      || typeof run.session_id !== 'string' || !run.session_id || run.batch_locator
      || roots.digest(run.write_claim) !== roots.digest(request.claim)) fail('interrupted-sidecar-claim-unproved');
  require('./forge-write-claim').validateHeldClaim(run.write_claim);
  const unit = `execute-task/${request.taskId}`;
  if (request.claim.schema_version !== 2 || request.claim.unit !== unit || !request.claim.generation
      || roots.digest(request.claim.execution_contract) !== roots.digest(contract)) fail('interrupted-sidecar-claim-unproved');
  const census = require('./forge-owner-recovery-roots').measure({ owner, contract, run });
  const ownerProtected = execution.protectedSnapshot(owner);
  const rootRows = census.roots.map(root => {
    const ownerCode = roots.key(root.path) === roots.key(owner);
    const protectedFiles = ownerCode ? ownerProtected : execution.protectedSnapshot(root.path);
    const code = root.vcs === 'svn' ? svnSnapshot(root.path, svnSnapshotLimits) : gitSnapshot(root.path);
    return { root_id: root.id, path: root.path, identity_sha256: root.identity_sha256,
      protectedFiles, code_sha256: roots.digest(code) };
  });
  if (!rootRows.some(row => roots.key(row.path) === roots.key(owner))) {
    rootRows.push({ root_id: 'owner', path: owner, identity_sha256: rootIdentity(owner), protectedFiles: ownerProtected, code_sha256: null });
  }
  if (new Set(rootRows.map(row => row.root_id)).size !== rootRows.length) fail('interrupted-sidecar-roots-unproved');
  rootRows.sort((a, b) => a.root_id.localeCompare(b.root_id));

  const receipt = {}, channelPins = {};
  const retained = ['.returned.json', '.manifest.json', '.receipt.json.response-anchor.json'];
  const channels = [['receipt', request.resultFile + '.receipt.json'], ['heartbeat', request.resultFile],
    ...retained.map(suffix => ['result', request.resultFile + suffix]),
    ['reset_state', request.resultFile + '.reset-state.json'], ['reservation', request.recoveryStateFile || request.resultFile + '.recovery.json']];
  for (const [name, absolute] of channels) {
    const file = path.resolve(absolute);
    for (const root of rootRows) require('./forge-xllm').validateResultFileTarget(file, root.path);
    const bytes = stableBytes(file, name === 'reset_state' ? require('./forge-attempt-recovery').RECOVERY_STATE_MAX_BYTES : OUTPUT_LIMIT, name !== 'receipt');
    if (name === 'receipt') { receipt.file = file; receipt.bytes = bytes; }
    else if (name === 'result') { if (bytes !== null) fail('interrupted-sidecar-retained-result'); }
    else if (name === 'heartbeat') {
      try { channelPins.heartbeat = require('./forge-interrupted-sidecar-recovery').runningHeartbeat(bytes, request.dispatchId)?.sha256 ?? null; }
      catch { fail('interrupted-sidecar-retained-result'); }
    }
    else channelPins[name] = bytes === null ? null : bytesSha(bytes);
  }
  return { run, run_sha256: bytesSha(runBytes), receipt, ownerProtected, rootRows, worktree_bindings: census.bindings,
    execution_contract_sha256: roots.digest(contract), channelPins };
}

function summarize(view, request, owner) {
  return { measurement_profile: VERSION, owner, dispatch_id: request.dispatchId,
    previous_host_session_sha256: roots.digest(view.run.session_id), run_sha256: view.run_sha256,
    receipt_sha256: bytesSha(view.receipt.bytes), claim_sha256: roots.digest(request.claim),
    execution_contract_sha256: view.execution_contract_sha256, retained_channels: view.channelPins, worktree_bindings: view.worktree_bindings,
    roots: view.rootRows.map(({ root_id, path, identity_sha256, protectedFiles, code_sha256 }) =>
      ({ root_id, path, identity_sha256, protected_sha256: protectedDigest(protectedFiles), code_sha256 })) };
}

function verifyDelta(view, request, owner, scope, readManagedCommitment) {
  const receipt = JSON.parse(view.receipt.bytes);
  const baseline = require('./forge-interrupted-sidecar-recovery').originalRecoveryBaseline(receipt, owner);
  const requireOriginalProducer = receipt.interrupted_sidecar_producer === true;
  const attempt = require('./forge-attempt-recovery'), sidecar = require('./forge-unit-sidecar');
  if (receipt.phase !== 'started' || receipt.dispatch_id !== request.dispatchId || receipt.fingerprint !== sidecar.artifactFingerprint(request)
      || receipt.recovery_identity_sha256 !== roots.digest(attempt.requestIdentity(request)) || !baseline?.protected_owner
      || !Array.isArray(baseline.protected_roots) || baseline.protected_roots.length !== request.execution_contract.code_roots.length) {
    fail('interrupted-sidecar-receipt-unproved');
  }
  if (receipt.retained_request) require('./forge-request-retention').assertForReceipt(request, receipt);
  for (const declared of request.execution_contract.code_roots) {
    const matches = baseline.protected_roots.filter(row => row.root_id === declared.id && roots.key(row.path) === roots.key(declared.path));
    const observed = view.rootRows.find(row => row.root_id === declared.id);
    if (matches.length !== 1 || !matches[0].snapshot || !observed) fail('interrupted-sidecar-receipt-unproved');
    const current = roots.key(observed.path) === roots.key(owner) ? baseline.protected_owner : observed.protectedFiles;
    if (protectedDigest(matches[0].snapshot) !== protectedDigest(current)) {
      fail('interrupted-sidecar-owner-delta-unproved');
    }
  }
  // The phase can leave partial code edits behind. Observing them authorizes
  // neither attribution to the worker nor cleanup. Keep the actual bytes.
  if (protectedDigest(baseline.protected_owner) === protectedDigest(view.ownerProtected)) return null;
  if (typeof readManagedCommitment !== 'function') fail('interrupted-sidecar-owner-delta-unproved');
  const commitment = readManagedCommitment(Object.freeze({ owner, dispatch_id: request.dispatchId, receipt_sha256: scope.receipt_sha256 }));
  if (!commitment || !SHA.test(commitment.attempt_sha256 || '') || !SHA.test(commitment.journal_sha256 || '')
      || !Number.isSafeInteger(commitment.rows) || commitment.rows < 1 || !ref(commitment.reference)) {
    fail('interrupted-sidecar-owner-delta-unproved');
  }
  const revalidation = managed.createAttributionRevalidationAdapter(challenge => (
    challenge.receipt_sha256 === scope.receipt_sha256 && challenge.attempt_sha256 === commitment.attempt_sha256
      && challenge.journal_sha256 === commitment.journal_sha256 && challenge.rows === commitment.rows
      ? { observed: true, ...commitment } : null));
  const verdict = managed.classifyOwnerDelta({ request, receiptFile: view.receipt.file, before: baseline.protected_owner,
    current: view.ownerProtected, revalidation, ...(requireOriginalProducer ? { requireOriginalProducer: true } : {}) });
  if (verdict.status !== 'attributed' || verdict.paths.some(row => row.status !== 'attributed')) fail('interrupted-sidecar-owner-delta-unproved');
  return roots.digest({ attempt_sha256: commitment.attempt_sha256, journal_sha256: commitment.journal_sha256, rows: commitment.rows,
    ...(requireOriginalProducer ? { anchor_sha256: commitment.anchor_sha256,
      result_file_sha256: commitment.result_file_sha256, row_sha256: commitment.row_sha256 } : {}) });
}

function pinBinding(pin) {
  return Object.freeze({ operation_id: pin.operation_id, owner: pin.scope.owner, dispatch_id: pin.scope.dispatch_id,
    receipt_sha256: pin.scope.receipt_sha256, scope_sha256: roots.digest(pin.scope), pin_sha256: roots.digest(pin) });
}

function validProtected(snapshot) {
  if (!plain(snapshot)) return false;
  const entries = Object.entries(snapshot);
  if (entries.length > MAX_PROTECTED_ENTRIES) return false;
  return entries.every(([relative, value]) => {
    if (!relative.startsWith('.gsd/') || /[\\:\r\n\0]/.test(relative)) return false;
    const directory = relative.endsWith('/'), parts = (directory ? relative.slice(0, -1) : relative).split('/');
    return parts.every(part => part && part !== '.' && part !== '..')
      && (directory ? value === 'directory' : typeof value === 'string' && SHA.test(value));
  });
}

function freezePin(pin, operationId, owner, dispatchId) {
  if (!plain(pin) || Object.keys(pin).sort().join(',') !== 'kind,managed_sha256,operation_id,owner_before,schema_version,scope'
      || pin.schema_version !== 1 || pin.kind !== PIN_KIND || typeof operationId !== 'string' || !SHA.test(operationId)
      || pin.operation_id !== operationId || !plain(pin.scope) || pin.scope.measurement_profile !== VERSION
      || pin.scope.owner !== owner || pin.scope.dispatch_id !== dispatchId || typeof pin.scope.receipt_sha256 !== 'string'
      || !SHA.test(pin.scope.receipt_sha256) || !Array.isArray(pin.scope.roots) || pin.scope.roots.length > 43
      || pin.managed_sha256 !== null && (typeof pin.managed_sha256 !== 'string' || !SHA.test(pin.managed_sha256))
      || !validProtected(pin.owner_before)) fail('interrupted-sidecar-pin-invalid');
  const serialized = JSON.stringify(pin);
  if (Buffer.byteLength(serialized) > OUTPUT_LIMIT) fail('interrupted-sidecar-pin-invalid');
  const ownerRow = pin.scope.roots.filter(row => plain(row) && row.path === owner);
  if (ownerRow.length !== 1 || ownerRow[0].protected_sha256 !== protectedDigest(pin.owner_before)) fail('interrupted-sidecar-pin-invalid');
  return windows.freezeChallenge(JSON.parse(serialized));
}

function compareEffect(owner, original, current, row) {
  const before = original[row.path] ?? null, after = current[row.path] ?? null;
  if (!row.required && before === after) return;
  if (!Object.hasOwn(row, 'append_line')) {
    if (after !== row.sha256 && (!Object.hasOwn(row, 'previous_sha256') || after !== row.previous_sha256)) fail('interrupted-sidecar-observation-changed');
    return;
  }
  const line = Buffer.from(row.append_line, 'utf8'), bytes = stableBytes(path.join(owner, ...row.path.split('/')), 64 * 1024 * 1024, true);
  if (!bytes || bytes.length < line.length) fail('interrupted-sidecar-observation-changed');
  const prefix = bytes.subarray(0, bytes.length - line.length);
  const matchesPrefix = before === null ? prefix.length === 0 : bytesSha(prefix) === before
    || (prefix.length > 1 && prefix.at(-1) === 10 && prefix.at(-2) !== 10 && bytesSha(prefix.subarray(0, -1)) === before);
  if (bytesSha(bytes) !== after || !bytes.subarray(prefix.length).equals(line) || !matchesPrefix) fail('interrupted-sidecar-observation-changed');
}

// These effects are the exact canonical controller postimages for its current
// transaction phase. Undeclared owner paths and all code states stay pinned.
function projectBeforeEffects(view, owner, original, effects) {
  if (!Array.isArray(effects) || effects.length > 64) fail('interrupted-sidecar-effect-invalid');
  const current = view.ownerProtected, projected = { ...current }, paths = new Set(), directories = new Set();
  for (const row of effects) {
    const relative = row?.path, directory = typeof relative === 'string' && relative.endsWith('/');
    const parts = typeof relative === 'string' ? (directory ? relative.slice(0, -1) : relative).split('/') : [];
    if (parts[0] !== '.gsd' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || /[\\:\r\n\0]/.test(part))
        || paths.has(relative) || typeof row.required !== 'boolean') fail('interrupted-sidecar-effect-invalid');
    const keys = Object.keys(row).sort().join(',');
    if (keys === 'append_line,path,required') {
      if (typeof row.append_line !== 'string' || Buffer.byteLength(row.append_line) > 65536 || !/^[^\r\n]+\n$/.test(row.append_line)) {
        fail('interrupted-sidecar-effect-invalid');
      }
    } else if (!['path,required,sha256', 'path,previous_sha256,required,sha256'].includes(keys)
        || (directory ? row.sha256 !== 'directory' : row.sha256 !== null && (typeof row.sha256 !== 'string' || !SHA.test(row.sha256)))
        || (Object.hasOwn(row, 'previous_sha256') && (directory || typeof row.previous_sha256 !== 'string' || !SHA.test(row.previous_sha256)))) {
      fail('interrupted-sidecar-effect-invalid');
    }
    if (!directory && (current[relative] === 'directory' || original[relative] === 'directory') || directory && Object.hasOwn(row, 'append_line')) {
      fail('interrupted-sidecar-effect-invalid');
    }
    paths.add(relative);
    compareEffect(owner, original, current, row);
    if (Object.hasOwn(original, relative)) projected[relative] = original[relative];
    else delete projected[relative];
    if (current[relative] !== undefined && original[relative] === undefined) {
      for (let end = 1; end < parts.length; end++) directories.add(parts.slice(0, end).join('/') + '/');
    }
  }
  for (const relative of directories) if (current[relative] === 'directory' && original[relative] === undefined) delete projected[relative];
  return { ...view, ownerProtected: projected,
    rootRows: view.rootRows.map(row => roots.key(row.path) === roots.key(owner) ? { ...row, protectedFiles: projected } : row) };
}

async function prepare({ request: raw, publicationGuard, assertFence, writerAdapter, readManagedCommitment,
  previousCoordinator, svnSnapshotLimits, resume } = {}) {
  const request = require('./forge-attempt-recovery').canonicalRequest(raw);
  if (request.scope !== 'milestone' || request.phase !== 'execute' || request.unitType !== 'execute-task'
      || request.route?.worker_mode !== 'sidecar' || request.runId !== request.milestoneId || request.ownerBroker
      || request.memberHandle !== undefined || request.batch_id !== undefined || !request.execution_contract) {
    fail('interrupted-sidecar-reconciliation-scope');
  }
  const owner = roots.realDirectory(request.contextRoot || request.cwd);
  const assertHeld = guard => {
    require('./forge-artifact-reconciliation').lock.assertHeld(owner, guard);
    windows.assertAdapter(writerAdapter);
    if (assertFence && assertFence() !== true) fail('interrupted-sidecar-writer-fence-required');
  };
  const read = (guard = publicationGuard) => { assertHeld(guard); const current = measure(request, owner, svnSnapshotLimits); assertHeld(guard); return current; };
  let pin, binding, readEffects, readTransfer, authenticate;
  if (resume !== undefined) {
    if (!plain(resume) || typeof resume.authenticatePin !== 'function' || typeof resume.readEffects !== 'function') {
      fail('interrupted-sidecar-pin-unproved');
    }
    pin = freezePin(resume.pin, resume.operationId, owner, request.dispatchId);
    binding = pinBinding(pin);
    readEffects = () => resume.readEffects(binding);
    if (resume.readTransfer !== undefined) {
      if (typeof resume.readTransfer !== 'function') fail('interrupted-sidecar-pin-unproved');
      readTransfer = resume.readTransfer;
    }
    authenticate = (guard = publicationGuard) => {
      assertHeld(guard);
      if (resume.authenticatePin(binding) !== true) fail('interrupted-sidecar-pin-unproved');
      assertHeld(guard);
    };
    authenticate();
  }
  const measured = read(), ownerBefore = pin?.owner_before ?? measured.ownerProtected;
  const scope = pin?.scope ?? summarize(measured, request, owner), scope_sha256 = roots.digest(scope);
  const readCurrent = (view, effects) => {
    const transfer = readTransfer?.();
    if (transfer && (view.run_sha256 !== transfer.afterSha || transfer.beforeSha !== scope.run_sha256)) {
      fail('interrupted-sidecar-observation-changed');
    }
    const restored = transfer ? { ...view, run: transfer.before, run_sha256: transfer.beforeSha } : view;
    const current = projectBeforeEffects(restored, owner, ownerBefore, effects);
    if (roots.digest(summarize(current, request, owner)) !== scope_sha256) fail('interrupted-sidecar-observation-changed');
    return current;
  };
  const firstEffects = readEffects ? readEffects() : [];
  const view = readCurrent(measured, firstEffects);
  const livePhaseSha = () => roots.digest([summarize(read(), request, owner), readEffects()]);
  const firstPhaseSha = pin ? roots.digest([summarize(measured, request, owner), firstEffects]) : null;
  const observedActor = windows.assertAdapter(writerAdapter).actor;
  if (observedActor.hostRuntime !== request.route.host_runtime) fail('interrupted-sidecar-reconciliation-scope');
  const sameSession = roots.digest(observedActor.sessionId) === scope.previous_host_session_sha256;
  if (sameSession && (!Number.isSafeInteger(previousCoordinator?.pid) || previousCoordinator.pid <= 0
      || previousCoordinator.pid === process.pid || !ref(previousCoordinator.lock_generation))) fail('interrupted-sidecar-writer-unproved');
  const challenge = { operation: VERSION, nonce: crypto.randomUUID(), actor: windows.actorWire(observedActor), scope, scope_sha256,
    ...(pin ? { resumed_operation_id: pin.operation_id, live_phase_sha256: firstPhaseSha, pin_sha256: binding.pin_sha256 } : {}),
    ...(sameSession ? { previous_coordinator: { pid: previousCoordinator.pid, lock_generation: previousCoordinator.lock_generation } } : {}) };
  const observations = await windows.observeStopped(writerAdapter, challenge, { requirePreviousOwnerStopped: !sameSession });
  if (pin) {
    authenticate();
    if (livePhaseSha() !== firstPhaseSha) fail('interrupted-sidecar-observation-changed');
  }
  let managed_sha256 = pin?.managed_sha256;
  const assertUnchanged = ({ publicationGuard: guard = publicationGuard, effects } = {}) => {
    authenticate?.(guard);
    const current = readCurrent(read(guard), effects === undefined ? readEffects ? readEffects() : [] : effects);
    if (managed_sha256 !== undefined && verifyDelta(current, request, owner, scope, readManagedCommitment) !== managed_sha256) {
      fail('interrupted-sidecar-observation-changed');
    }
  };
  assertUnchanged();
  if (!pin) {
    managed_sha256 = verifyDelta(view, request, owner, scope, readManagedCommitment);
    assertUnchanged();
  }
  const handle = Object.freeze({});
  const proof = windows.freezeChallenge({ ...scope, ...observations, scope_sha256, managed_sha256 });
  handles.set(handle, { proof, scope, ownerBefore, assertUnchanged, resumedPin: pin });
  return handle;
}

function entry(handle) {
  const value = handles.get(handle);
  if (!value) fail('interrupted-sidecar-reconciliation-required');
  return value;
}

function assertUnchanged(handle, options) { entry(handle).assertUnchanged(options); }
function evidence(handle) { return entry(handle).proof; }
function identity(handle) {
  const { scope_sha256, managed_sha256 } = evidence(handle);
  return roots.digest({ scope_sha256, managed_sha256 });
}

function exportPin(handle, operationId) {
  const value = entry(handle);
  value.assertUnchanged();
  if (value.resumedPin && value.resumedPin.operation_id !== operationId) fail('interrupted-sidecar-pin-invalid');
  return value.resumedPin ?? freezePin({ schema_version: 1, kind: PIN_KIND, operation_id: operationId,
    scope: value.scope, owner_before: value.ownerBefore, managed_sha256: value.proof.managed_sha256 }, operationId,
  value.scope.owner, value.scope.dispatch_id);
}

function proof(handle, rootPath) {
  const observed = evidence(handle), physical = roots.realDirectory(rootPath);
  const row = observed.roots.find(root => roots.key(root.path) === roots.key(physical));
  if (!row) fail('interrupted-sidecar-roots-unproved');
  return Object.freeze({ ...row, scope_sha256: observed.scope_sha256, process_stopped: true, reconciled: true });
}

module.exports = { prepare, assertUnchanged, evidence, proof, exportPin, identity };
