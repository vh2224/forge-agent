'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { digest } = require('./forge-code-roots');
const { ceilingFromRoute } = require('./forge-worker-timeout');
const { validateSessionRef, sessionDigest, removeSession } = require('./forge-claude-session');
// A preserved Claude session (S05) is resumed at most once per unit; these stops
// are terminal for the session, so recoverAttempt removes its artifacts.
const RESUME_RESERVATION = 'same-session-resume';
const unavailableNativePreparation = new WeakSet();
function activeOutputEvidence(code, evidence) {
  return code === 'claude-output-limit'
    && require('./forge-sidecar-liveness').classifyTermination({ cause: 'ceiling', state: evidence?.state })
      === 'budget-exceeded-while-active';
}
function sameSessionCut(attempt) {
  return attempt?.failure_class === 'active-budget'
    || attempt?.failure_class === 'active-output' && activeOutputEvidence(attempt.reason_code, attempt.observation?.liveness);
}
const RESUME_PRE_SPAWN_REFUSALS = Object.freeze(['claude-resume-account-mismatch', 'claude-resume-config-mismatch', 'claude-session-invalid',
  ...require('./forge-milestone-time-admission').TRANSPORT_REFUSAL_CODES]);
const SILENCE_CODES = Object.freeze(['claude-anomalous-silence', 'appserver-anomalous-silence']);
const SESSION_TERMINAL_STOPS = Object.freeze(['budget-exceeded-resume-exhausted', 'budget-exceeded-resume-refused']);
// S04/T02: the app-server asked for a human answer and the client stopped the turn.
// Local constants (recovery never loads the client); the suite binds both to
// APPSERVER_INPUT_CODES and to the `input` class of INBOUND_REQUEST_CLASSES.
const INPUT_REQUIRED_CODE = 'appserver-input-required';
const INBOUND_INPUT_METHODS = Object.freeze(['item/tool/requestUserInput', 'mcpServer/elicitation/request']);
const ANSWERED_CONTINUATION_STOP = 'answered-continuation-required';
const INBOUND_RECORD_KEYS = 'class,id,method,thread_id,turn_id';
// Only the closed record the client emits {id, method, class, thread_id, turn_id}:
// anything else is ignored, never turned into a question or kept in the attempt.
function closedInboundRecord(value) {
  const telemetry = require('./forge-attempt-telemetry');
  const closed = item => item === null || telemetry.code(item) === item;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== INBOUND_RECORD_KEYS
      || value.class !== 'input' || !INBOUND_INPUT_METHODS.includes(value.method)
      || !(value.id === null || Number.isSafeInteger(value.id) || telemetry.code(value.id) === value.id)
      || !closed(value.thread_id) || !closed(value.turn_id)) return null;
  return { id: value.id, method: value.method, class: value.class, thread_id: value.thread_id, turn_id: value.turn_id };
}
// Stable across re-captures and restarts: the same unit, dispatch, thread, turn and
// request always map to the same pending question; the text is fixed pt-BR and
// names only owner identities and closed fields, never provider text.
function inboundQuestion(unit, dispatchId, record) {
  const id = `inbound-${crypto.createHash('sha256').update(JSON.stringify([unit, dispatchId,
    record.thread_id, record.turn_id, record.id, record.method])).digest('hex').slice(0, 24)}`;
  return { id, question: `A unidade ${unit} recebeu do sidecar app-server o pedido de entrada humana ${record.method} `
    + `(request ${record.id === null ? 'sem id' : record.id}); o turno foi parado e a recusa aguarda decisão explícita do owner.` };
}
function validSessionRef(ref) { return !!ref && validateSessionRef(ref).ok === true; }
const exceptions = new WeakMap();
const candidateSets = new WeakMap();
const environmentalRepairs = new WeakSet();
const provedInterruptedReceipts = new WeakMap();
const provedReviewFixPrelaunch = new WeakSet();
const provedReviewFixStopped = new WeakSet();
const linkedEntries = new WeakMap();
const transitions = require('./forge-recovery-transition');
function fail(code) { throw Object.assign(new Error(code), { code }); }
function callerRequestHash(request) {
  return digest(require('./forge-request-fingerprint').callerRequestPreimage(request));
}
function safeDiagnostic(value) {
  return String(value || '').replace(/(?:bearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '[redacted]').slice(0, 4096);
}
function safeResetDiagnostic(value) {
  if (value?.schema_version !== 1 || value.kind !== 'svn-reconciliation-evidence-required') return null;
  const diagnostic = require('./forge-surgical-reset').svnReconciliationDiagnostic(value.root_id, value.reason_code);
  return diagnostic && diagnostic.required_evidence === value.required_evidence ? diagnostic : null;
}
function createAuthority(resolveLiveAnswer) {
  if (typeof resolveLiveAnswer !== 'function') fail('recovery-live-answer-resolver-required');
  return Object.freeze({ issue(reference, scope, clock = Date.now) {
    const answer = resolveLiveAnswer(reference);
    if (!answer || answer.reference !== reference || answer.status !== 'resolved' || answer.answer !== 'authorize'
        || !answer.resolved_at || !scope.unit || !scope.roots_sha256 || !Array.isArray(scope.routes) || !scope.routes.length
        || !scope.purpose || !Number.isFinite(scope.expires_at) || scope.expires_at <= clock()
        || scope.expires_at > clock() + 24 * 3600000 || scope.gates_preserved !== true) fail('recovery-exception-not-authorized');
    const handle = Object.freeze({ id: crypto.randomUUID() });
    exceptions.set(handle, Object.freeze({ reference, ...JSON.parse(JSON.stringify(scope)) })); return handle;
  } });
}
function exceptionFor(handle, identity, now) {
  const scope = exceptions.get(handle);
  if (!scope || scope.expires_at <= now || scope.unit !== identity.unit || scope.roots_sha256 !== identity.roots_sha256
      || scope.request_identity_sha256 && scope.request_identity_sha256 !== identity.request_identity_sha256
      || scope.purpose !== identity.purpose || scope.gates_preserved !== true) fail('recovery-exception-invalid');
  return scope;
}
function routeKey(route) { return digest({ host: route.host_runtime, worker: route.resolved_worker_engine,
  transport: route.worker_mode, model: route.model_resolved || route.model, effort: route.effort }); }
// Recovery readers of an attempt's S0 reset-state. The state is written without a cap
// and a large SVN working copy produces states well above 16 MB; the reader bound is
// a sanity limit, never a reason to reconstruct or skip the original baseline.
const RECOVERY_STATE_MAX_BYTES = 256 * 1024 * 1024;
function canonicalRequest(request) {
  const standaloneFix=request.unitType==='review-fix'&&request.reviewFix?.boundary==='task'&&request.taskId&&!request.milestoneId&&!request.sliceId;
  const phase = request.phase || (standaloneFix?'review-fix':null) || ({ 'execute-task': 'execute', 'plan-check': 'plan-check' }[request.unitType])
    || request.unitType?.split('-')[0];
  return { ...request, scope: request.scope || (standaloneFix?'standalone-task':request.milestoneId ? 'milestone' : undefined), phase,
    contextRoot: request.contextRoot || request.cwd };
}
// Only the embedding host can supply this object. JSON references are data;
// registration and revalidation require executable methods on a trusted adapter.
function bindRecoveryAuthorization(binding) {
  if (!binding) return null;
  if (typeof binding.adapter?.readStandingAuthorization !== 'function'
      || typeof binding.adapter?.issueRecoveryException !== 'function' || !binding.reference) fail('recovery-trusted-authority-required');
  if (binding.registration) binding.adapter.registerStandingAuthorization({ ...binding.registration, reference: binding.reference });
  binding.adapter.readStandingAuthorization(binding.reference);
  return binding.reference;
}
// Resolve in the caller. A JSON list, even one labelled approved, is not a
// live resolver observation and cannot authorize a destination.
function requestIdentity(request) {
  return projectRequestIdentity(request, () => linkedEntries.get(request.linkedEntryBinding));
}
function projectRequestIdentity(request, readEntry) {
  const path = require('path'), fs = require('fs');
  if (!request || !request.unitType || !['milestone', 'standalone-task'].includes(request.scope) || !request.phase
      || !request.route?.host_runtime || !request.cwd || !request.contextRoot
      || request.scope === 'standalone-task' && (!request.taskId || request.milestoneId || request.sliceId)
      || request.scope === 'milestone' && !request.milestoneId
      || request.unitType === 'execute-task' && (!request.taskId || request.scope === 'milestone' && !request.sliceId)
      || request.scope === 'milestone' && /-slice$/.test(request.unitType) && !request.sliceId) fail('recovery-request-identity-required');
  const canonical = file => {
    if (!path.isAbsolute(file)) fail('recovery-request-path-invalid');
    const resolved = fs.realpathSync(file);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const result = { unit_type: request.unitType, scope: request.scope, phase: request.phase,
    milestone_id: request.milestoneId || null, slice_id: request.sliceId || null, task_id: request.taskId || null,
    host: request.route.host_runtime, owner: canonical(request.contextRoot), cwd: canonical(request.cwd) };
  for (const [key, field] of [['plan', 'planFile'], ['roadmap', 'roadmapFile']]) result[key] = request[field] ? canonical(request[field]) : null;
  if (request.linked_begin_key) {
    const entry = readEntry();
    if (!entry || entry.begin_key !== request.linked_begin_key || entry.unit !== `${request.unitType}/${request.taskId || request.sliceId || request.milestoneId}`
      || entry.owner !== canonical(request.contextRoot) || entry.host_runtime !== request.route.host_runtime
      || entry.milestone !== request.milestoneId) fail('linked-entry-binding-required');
    result.linked_entry = { entry_id: entry.entry_id, entry_digest: entry.entry_digest, classification: 'new-unit' };
  }
  return result;
}
// Ephemeral inspection data only. It cannot enter linkedEntries or authorize a
// route, recovery or spawn. The live terminal guard and exact durable transaction
// are revalidated synchronously on each call; nothing is attached to the request.
function inspectTerminalRequest(request, context) {
  const cwd = request.contextRoot || request.cwd;
  const entry = require('./forge-unit-controller').validateTerminalLinkedEntry(cwd, request.linked_begin_key, context);
  const begin = require('./forge-unit-controller').lookupRecord(cwd, 'transaction', request.linked_begin_key);
  const canonical = file => { const real = fs.realpathSync.native(file); return process.platform === 'win32' ? real.toLowerCase() : real; };
  if (!entry.roots.some(root => canonical(root.path) === canonical(request.cwd))
    || request.execution_contract?.code_roots.some(root => !entry.roots.some(bound => bound.root_id === root.id
      && canonical(bound.path) === canonical(root.path)))) fail('linked-entry-roots-mismatch');
  const owner = fs.realpathSync(cwd);
  const identity = projectRequestIdentity(canonicalRequest(request), () => ({ ...entry, owner: process.platform === 'win32' ? owner.toLowerCase() : owner,
    host_runtime: begin.host_runtime, milestone: begin.milestone }));
  return { identity, fingerprint: require('./forge-request-fingerprint').projectFingerprint(request, identity.linked_entry) };
}
// #382 historical inspector. The embedding host supplies an EXECUTABLE observer
// that names the attempt it actually started for this begin (result path,
// unit/workflow/dispatch and roots). The archive then supplies the exact data.
// The returned proof is an opaque, process-local WeakMap key: it is not a
// linkedEntryBinding, broker, claim, route or recovery authorization, it is
// never serialized, and every consumer revalidates begin+receipt+archive again.
const archivedInspections = new WeakMap();
const physicalKey = file => { const real = fs.realpathSync.native(file); return process.platform === 'win32' ? real.toLowerCase() : real; };
function proveArchivedAttempt(cwd, begin, receiptPath, expected) {
  const controller = require('./forge-unit-controller'), retention = require('./forge-request-retention');
  const fingerprints = require('./forge-request-fingerprint');
  if (typeof receiptPath !== 'string' || !receiptPath) fail('archived-inspection-receipt-required');
  const loc = retention.locate(expected);
  if (retention.physicalSibling(receiptPath) !== retention.physicalSibling(loc.receipt)) fail('archived-inspection-receipt-mismatch');
  const receiptBytes = retention.readStable(loc.receipt);
  let receipt; try { receipt = JSON.parse(receiptBytes); } catch { fail('archived-inspection-receipt-invalid'); }
  const data = retention.read(receipt, expected, { receiptPath: loc.receipt });
  const request = data.restore();
  // Same owner canonicalization as projectRequestIdentity/bindLinkedRequest.
  const ownerReal = fs.realpathSync(cwd), canonicalOwner = process.platform === 'win32' ? ownerReal.toLowerCase() : ownerReal;
  let identity;
  if (request.linked_begin_key) {
    // Historical linked identity comes only from the actual committed begin and
    // its checksummed failure chain, never from linked_entry_identity in JSON.
    const entry = controller.inspectHistoricalLinkedEntry(cwd, request.linked_begin_key);
    if (entry.unit !== begin.unit.key || entry.milestone !== begin.milestone
        || !entry.roots.some(root => physicalKey(root.path) === physicalKey(request.cwd))
        || (request.execution_contract?.code_roots || []).some(root => !entry.roots.some(bound => bound.root_id === root.id
          && physicalKey(bound.path) === physicalKey(root.path)))) fail('linked-entry-roots-mismatch');
    identity = projectRequestIdentity(canonicalRequest(request), () => ({ ...entry, owner: canonicalOwner }));
  } else identity = projectRequestIdentity(canonicalRequest(request), () => null);
  if (`${identity.unit_type}/${identity.task_id || identity.slice_id || identity.milestone_id}` !== begin.unit.key
      || identity.milestone_id !== (begin.milestone ?? null) || identity.host !== begin.host_runtime || identity.owner !== canonicalOwner
      || identity.slice_id && begin.after?.state?.active_slice && identity.slice_id !== begin.after.state.active_slice) fail('archived-inspection-identity-mismatch');
  const projected = JSON.stringify(fingerprints.projectRequestData(request, identity.linked_entry));
  const fingerprint = fingerprints.projectFingerprint(request, identity.linked_entry);
  if (projected !== data.delivery_json || fingerprint !== data.delivery_fingerprint || fingerprint !== receipt.fingerprint
      || receipt.dispatch_id !== request.dispatchId
      || receipt.recovery_identity_sha256 && receipt.recovery_identity_sha256 !== digest(identity)) fail('archived-inspection-fingerprint-mismatch');
  const recomputedCaller = data.caller_preimage_json === null ? callerRequestHash(request) : digest(data.caller_preimage_json);
  return { request, identity, fingerprint, receipt_path: loc.receipt, receipt_sha256: digest(receiptBytes),
    archive_sha256: data.archive_sha256, linked: !!request.linked_begin_key,
    caller_request_sha256: data.caller_request_sha256 !== null && data.caller_request_sha256 === recomputedCaller ? recomputedCaller : null,
    runtime_requirements: { ...data.runtime_requirements }, preparation_input: data.preparation_input };
}
function createArchivedRequestInspector(adapter) {
  if (!adapter || typeof adapter.observeOriginalAttempt !== 'function') fail('archived-inspection-host-required');
  return Object.freeze({ inspect(query) {
    const controller = require('./forge-unit-controller');
    const cwd = query?.cwd, key = query?.begin?.idempotency_key;
    const begin = typeof key === 'string' ? controller.lookupRecord(cwd, 'transaction', key) : null;
    if (!begin || controller.recordChecksum(begin) !== controller.recordChecksum(query.begin)) fail('archived-inspection-begin-changed');
    const observed = adapter.observeOriginalAttempt({ cwd, begin: JSON.parse(JSON.stringify(begin)), receiptPath: query.receiptPath });
    if (!observed || typeof observed !== 'object' || Array.isArray(observed)
        || ['archived_inspection', 'linkedEntryBinding', 'ownerBroker', 'approved', 'attested'].some(field => Object.hasOwn(observed, field))) fail('archived-inspection-expected-invalid');
    const expected = JSON.parse(JSON.stringify(observed));
    const proof = proveArchivedAttempt(cwd, begin, query.receiptPath ?? `${path.resolve(expected.resultFile)}.receipt.json`, expected);
    const handle = Object.freeze(Object.create(null));
    archivedInspections.set(handle, Object.freeze({ purpose: 'historical-inspection', cwd: physicalKey(cwd), begin_key: key,
      begin_checksum: controller.recordChecksum(begin), expected, request_json: JSON.stringify(proof.request),
      receipt_path: proof.receipt_path, receipt_sha256: proof.receipt_sha256, archive_sha256: proof.archive_sha256,
      identity_sha256: digest(proof.identity), fingerprint: proof.fingerprint }));
    return { request: proof.request, receipt_path: proof.receipt_path, begin_key: key, begin_checksum: controller.recordChecksum(begin),
      runtime_requirements: proof.runtime_requirements, preparation_input: proof.preparation_input, archived_inspection: handle };
  } });
}
// Synchronous consumer-side revalidation inside the same controller boundary.
function revalidateArchivedInspection(handle, query) {
  const proof = handle && typeof handle === 'object' ? archivedInspections.get(handle) : undefined;
  if (!proof) fail('archived-inspection-invalid');
  const controller = require('./forge-unit-controller');
  if (physicalKey(query.cwd) !== proof.cwd || query.begin?.idempotency_key !== proof.begin_key
      || controller.recordChecksum(query.begin) !== proof.begin_checksum
      || typeof query.receiptPath !== 'string'
      || require('./forge-request-retention').physicalSibling(query.receiptPath) !== require('./forge-request-retention').physicalSibling(proof.receipt_path)
      || JSON.stringify(query.request) !== proof.request_json) fail('archived-inspection-scope-mismatch');
  const begin = controller.lookupRecord(query.cwd, 'transaction', proof.begin_key);
  if (!begin || controller.recordChecksum(begin) !== proof.begin_checksum) fail('archived-inspection-stale');
  const fresh = proveArchivedAttempt(query.cwd, begin, proof.receipt_path, proof.expected);
  if (fresh.receipt_sha256 !== proof.receipt_sha256 || fresh.archive_sha256 !== proof.archive_sha256
      || fresh.fingerprint !== proof.fingerprint || digest(fresh.identity) !== proof.identity_sha256) fail('archived-inspection-stale');
  return Object.freeze({ identity: fresh.identity, fingerprint: fresh.fingerprint, linked: fresh.linked,
    caller_request_sha256: fresh.caller_request_sha256, runtime_requirements: Object.freeze(fresh.runtime_requirements),
    receipt_sha256: fresh.receipt_sha256, archive_sha256: fresh.archive_sha256 });
}
function bindLinkedRequest(request, options) {
  if (!request.linked_begin_key) return request;
  const entry = require('./forge-unit-controller').validateLinkedEntry(request.contextRoot || request.cwd, request.linked_begin_key, options);
  const begin = require('./forge-unit-controller').lookupRecord(request.contextRoot || request.cwd, 'transaction', request.linked_begin_key);
  const canonical = file => { const real = fs.realpathSync.native(file); return process.platform === 'win32' ? real.toLowerCase() : real; };
  if (!entry.roots.some(root => canonical(root.path) === canonical(request.cwd))) fail('linked-entry-roots-mismatch');
  if (request.execution_contract && request.execution_contract.code_roots.some(root => !entry.roots.some(bound => bound.root_id === root.id
    && canonical(bound.path) === canonical(root.path)))) fail('linked-entry-roots-mismatch');
  const owner = fs.realpathSync(request.contextRoot || request.cwd);
  const current = { ...entry, owner: process.platform === 'win32' ? owner.toLowerCase() : owner,
    host_runtime: begin.host_runtime, milestone: begin.milestone };
  if (request.linkedEntryBinding !== undefined) {
    const held = linkedEntries.get(request.linkedEntryBinding);
    if (!held) fail('linked-entry-binding-required');
    // A host-issued handle for an earlier linked begin is superseded by a fresh bind of the new begin;
    // the same begin must still match exactly (copied or forged handles are never in the WeakMap).
    if (held.begin_key === current.begin_key) {
      if (digest(held) !== digest(current)) fail('linked-entry-binding-required');
      requestIdentity(canonicalRequest(request));
      return request;
    }
  }
  const handle = Object.freeze({});
  linkedEntries.set(handle, current);
  const bound = { ...request, linkedEntryBinding: handle };
  requestIdentity(canonicalRequest(bound));
  return bound;
}
function resolveCandidates(options, resolve = require('./forge-dispatch-resolve').resolveDispatch, request) {
  const identity = requestIdentity(request);
  if (!options || options.unitType !== identity.unit_type || options.scope !== identity.scope || options.phase !== identity.phase
      || options.hostRuntime !== identity.host || (options.milestoneId || null) !== identity.milestone_id
      || options.unitId !== (identity.task_id || identity.slice_id || identity.milestone_id)
      || (options.planPath || null) !== (request.planFile || null)
      || (options.roadmapPath || null) !== (request.roadmapFile || null) && !(identity.scope === 'milestone'
        && options.roadmapPath === require('path').join(request.contextRoot, '.gsd', 'milestones', request.milestoneId, `${request.milestoneId}-ROADMAP.md`))
      // Preferences and preparation belong to the owner; execution belongs
      // to request.cwd, which can be a distinct isolated worktree.
      || require('path').resolve(options.cwd || '') !== require('path').resolve(request.contextRoot)) fail('recovery-resolver-identity-mismatch');
  const resolved = resolve(options);
  if (!resolved || !Array.isArray(resolved.chain) || !resolved.chain.length || resolved.prefs_ok === false) fail('recovery-resolved-list-required');
  // The current resolver does not echo unit_type. Its explicit validated input
  // supplies that identity; missing inputs never compare equal to undefined.
  if (resolved.unit_type && resolved.unit_type !== identity.unit_type || resolved.host_runtime !== identity.host) fail('recovery-resolver-identity-mismatch');
  const resolver = require('./forge-dispatch-resolve');
  const routes = resolved.chain.map(member => {
    const engine = resolver.dispatchEngineFor(member.engine);
    // The transport guard represents milestone units by unitType (legacy wire
    // shape); retain scope in provenance, while adapting only its guard input.
    const posture = identity.scope === 'milestone' ? { ...options, scope: undefined, phase: undefined } : options;
    const runtime = resolver.composeRuntimePosture(resolver.runtimeFields({ hostRuntime: resolved.host_runtime }, engine), identity.unit_type, posture);
    return { ...resolved, ...runtime, unit_type: identity.unit_type, model: member.id, model_requested: member.id, model_resolved: member.id,
      sidecar_model: member.id, engine: member.engine, dispatch_engine: engine };
  });
  const provenance = { unit_type: identity.unit_type, host: resolved.host_runtime, tier: resolved.tier,
    request_identity: identity, request_identity_sha256: digest(identity), chain_sha256: digest(resolved.chain),
    chain: resolved.chain, source: resolved.source || resolved.reason, sha256: digest({ options, chain: resolved.chain }) };
  const handle = Object.freeze({ id: crypto.randomUUID() });
  candidateSets.set(handle, JSON.parse(JSON.stringify({ routes, provenance }))); return handle;
}
// Schema v2 has no cumulative recovery clock. Termination is bounded by the
// finite candidate list, excluded destinations, one corrected retry per
// destination, one silence retry and the canonical exception expiry.
const RECOVERY_BUDGET = 'tier-ceiling';
const MIGRATION_REASON = 'recovery-budget-tier-ceiling';
const LEGACY_V1_WINDOW_MS = 60000;
function legacyWindowIntact(state) {
  // Integrity rule of the frozen v1 format only; never consulted for decisions.
  return Number.isFinite(state.deadline_at) && state.deadline_at - state.started_at === LEGACY_V1_WINDOW_MS;
}
function validateState(state) {
  if (!state || !state.unit || !Number.isFinite(state.started_at)
      || !Array.isArray(state.attempts) || !Array.isArray(state.pending_questions)) fail('recovery-state-invalid');
  // Issue 440 (S02/T06): additive append-only histories; absent in every legacy state.
  if (['replay_refusals', 'abandonments'].some(key => Object.hasOwn(state, key) && !Array.isArray(state[key]))) fail('recovery-state-invalid');
  if (state.schema_version === 1) {
    if (!legacyWindowIntact(state)) fail('recovery-state-invalid');
    return state;
  }
  if (state.schema_version !== 2 || state.budget !== RECOVERY_BUDGET
      || Object.hasOwn(state, 'budget_remaining_ms') || Object.hasOwn(state, 'clock_high_water')) fail('recovery-state-invalid');
  if (!Object.hasOwn(state, 'migrated_from')) {
    // A fresh v2 must never carry the clock back in.
    if (Object.hasOwn(state, 'deadline_at')) fail('recovery-state-invalid');
    return state;
  }
  const origin = state.migrated_from;
  if (!origin || typeof origin !== 'object' || origin.schema_version !== 1 || origin.reason !== MIGRATION_REASON
      || !Number.isFinite(origin.migrated_at) || !legacyWindowIntact(state)) fail('recovery-state-invalid');
  return state;
}
// Pure: v1 -> new v2 object (deadline_at kept as inert history, clock snapshot
// moved to migrated_from); v2 -> a clone of itself. The input is never mutated.
function migrateState(state, migratedAt = Date.now()) {
  const copy = JSON.parse(JSON.stringify(validateState(state)));
  if (copy.schema_version === 2) return copy;
  if (!Number.isFinite(migratedAt)) fail('recovery-state-invalid');
  const { budget_remaining_ms: remainingMs, clock_high_water: highWater, ...rest } = copy;
  return validateState({ ...rest, schema_version: 2, budget: RECOVERY_BUDGET,
    migrated_from: { schema_version: 1, migrated_at: migratedAt, reason: MIGRATION_REASON,
      budget_remaining_ms: remainingMs ?? null, clock_high_water: highWater ?? null } });
}
function createRecovery(options) {
  const clock = options.clock || Date.now;
  const started = clock();
  const migration = options.state && validateState(options.state).schema_version === 1 ? Object.freeze({ from: 1, to: 2 }) : null;
  // Migration happens only here; it is persisted by the next save(), never by readers.
  const state = options.state ? migrateState(options.state, started) : {
    schema_version: 2, budget: RECOVERY_BUDGET, unit: options.unit, roots_sha256: options.roots_sha256,
    purpose: options.purpose || 'sidecar-recovery', started_at: started, attempts: [], pending_questions: [], phase: 'inspection' };
  if (options.authorizationReference) state.authorization_reference = options.authorizationReference;
  if (state.unit !== options.unit || state.roots_sha256 !== options.roots_sha256) fail('recovery-identity-mismatch');
  if (options.request) {
    const identity = requestIdentity(options.request), hash = digest(identity);
    if (state.unit !== `${identity.unit_type}/${identity.task_id || identity.slice_id || identity.milestone_id}`) fail('recovery-identity-mismatch');
    if (state.request_identity_sha256 && state.request_identity_sha256 !== hash) fail('recovery-identity-mismatch');
    state.request_identity = identity; state.request_identity_sha256 = hash;
  }
  const save = () => {
    options.persist?.(JSON.parse(JSON.stringify(state)));
    return JSON.parse(JSON.stringify(state));
  };
  const sidecarCeiling = route => route.worker_mode === 'sidecar' ? ceilingFromRoute(route) : null;
  const preflights = new WeakMap(), preflightDecisions = new WeakMap();
  const historyHash = () => digest({ attempts: state.attempts, reservations: state.reservations || [] });
  function assertPreflight(handle) {
    const row = preflights.get(handle);
    if (!row || row.history !== historyHash() || !['inspection', 'ready'].includes(state.phase)) fail('recovery-preflight-stale');
    const proof = require('./forge-claude-permissions').assertUnsupportedPreflight(row.capability, row.request);
    const observed = row.observe();
    if (!observed || observed.request_sha256 !== proof.request_sha256 || observed.roots_sha256 !== proof.roots_sha256
        || observed.route_key !== proof.route_key || observed.process_stopped !== true || observed.receipt_checked !== true
        || observed.writer_possible !== false || observed.valid_saved_response !== false) fail('recovery-preflight-inspection-required');
    return row;
  }
  const recovery = Object.freeze({
    snapshot: save, state_migration: migration,
    inspect: () => JSON.parse(JSON.stringify(state)),
    observeAdapterPreflight({ request, capability, observe, rebuild = false }) {
      if (typeof observe !== 'function') fail('recovery-preflight-observer-required');
      const proof = require('./forge-claude-permissions').assertUnsupportedPreflight(capability, request);
      if (proof.roots_sha256 !== state.roots_sha256 || digest(requestIdentity(request)) !== state.request_identity_sha256) fail('recovery-identity-mismatch');
      const observed = observe();
      if (!observed || observed.request_sha256 !== proof.request_sha256 || observed.roots_sha256 !== proof.roots_sha256
          || observed.route_key !== proof.route_key || observed.process_stopped !== true || observed.receipt_checked !== true
          || observed.writer_possible !== false || observed.valid_saved_response !== false) fail('recovery-preflight-inspection-required');
      if (rebuild) {
        const last = state.attempts.at(-1);
        if (!last || last.failure_class !== 'caller' || last.provider_called !== false || last.layer !== 'adapter-preflight'
            || digest(last.adapter_preflight) !== digest(proof) || last.request_sha256 !== proof.request_sha256
            || routeKey(last.route) !== proof.route_key || !['inspection', 'ready'].includes(state.phase)) fail('recovery-preflight-record-mismatch');
      } else {
        if (state.attempts.length || state.reservations?.length) fail('recovery-preflight-record-exists');
        recovery.record({ reason_code: proof.reason_code, layer: 'adapter-preflight', failure_class: 'caller', provider_called: false,
          request_sha256: proof.request_sha256, request_bytes: Buffer.byteLength(JSON.stringify(request)),
          context_sha256: null, context_bytes: null, duration_ms: null, budgets: {}, route: request.route, adapter_preflight: proof });
      }
      const handle = Object.freeze({});
      preflights.set(handle, { request, capability, observe, history: historyHash() });
      assertPreflight(handle);
      return handle;
    },
    transition(handle) {
      const row = transitions.assertLive(handle).reference;
      if (!(state.transitions || []).some(previous => digest(previous) === digest(row))) state.transitions = [...(state.transitions || []), row];
      return save();
    },
    authorization(reference) { state.authorization_reference = reference; return save(); },
    questions(questions) {
      state.pending_questions = require('./forge-interaction').mergePendingQuestions(state.pending_questions, questions); save();
    },
    answer(answers) {
      state.pending_questions = require('./forge-interaction').resolvePendingQuestions(state.pending_questions, answers); save();
    },
    record(attempt) {
      if (!['caller', 'service', 'timeout', 'silence', 'active-budget', 'active-output', 'interrupted', 'unknown'].includes(attempt.failure_class)) fail('recovery-failure-class-invalid');
      const measurementValid = (hash, bytes) => hash === null && bytes === null
        || typeof hash === 'string' && hash.length > 0 && Number.isFinite(bytes) && bytes >= 0;
      if (!attempt.reason_code || !attempt.layer || !measurementValid(attempt.request_sha256, attempt.request_bytes)
          || !measurementValid(attempt.context_sha256, attempt.context_bytes)
          || !(attempt.duration_ms === null || Number.isFinite(attempt.duration_ms)) || !attempt.budgets || !attempt.route) fail('recovery-telemetry-required');
      if (attempt.failure_class === 'active-output' && !activeOutputEvidence(attempt.reason_code, attempt.observation?.liveness)) fail('recovery-active-output-evidence-required');
      // The raw ref remains private to recovery state for confirmed active cuts.
      if (attempt.session !== undefined && !sameSessionCut(attempt) && attempt.session_cleanup_pending !== true) fail('recovery-session-class-invalid');
      if (attempt.session !== undefined && attempt.session !== null && !validSessionRef(attempt.session)) fail('recovery-session-invalid');
      const previous = state.attempts.at(-1);
      const entry = { ...attempt, diagnostic: safeDiagnostic(attempt.diagnostic), stderr: safeDiagnostic(attempt.stderr),
        provider_called: [true, false].includes(attempt.provider_called) ? attempt.provider_called : 'unknown',
        model_observed: attempt.model_observed || 'unknown', recorded_at: clock(), route_key: routeKey(attempt.route),
        timeout_cause: ['timeout', 'silence'].includes(attempt.failure_class) ? 'indeterminate' : null };
      if (attempt.session !== undefined) entry.session = attempt.session ? JSON.parse(JSON.stringify(attempt.session)) : null;
      entry.previous_attempt = previous ? { route_key: previous.route_key, recorded_at: previous.recorded_at,
        request_sha256: previous.request_sha256, context_sha256: previous.context_sha256,
        budgets: previous.budgets, context_measurement: previous.context_measurement || null } : null;
      entry.observation = attempt.observation ? require('./forge-sidecar-diagnostic').observation(attempt.observation) : null;
      entry.reservation = state.reservations?.at(-1) || null;
      state.attempts.push(entry); state.phase = 'inspection'; return save();
    },
    // Issue 440 (S02/T06): the validated replay-refusal-v1 classification is data,
    // never authority. Append-only: the existing prefix is kept and an identical
    // classification is never appended twice (restart-safe). Returns whether it was new.
    recordReplayRefusal(classification) {
      require('./forge-replay-refusal').validateClassification(classification);
      const rows = state.replay_refusals || [], hash = digest(classification);
      if (rows.some(row => row.classification_sha256 === hash)) return false;
      state.replay_refusals = [...rows, { classification_sha256: hash, ...JSON.parse(JSON.stringify(classification)), recorded_at: clock() }];
      save(); return true;
    },
    // Reference to the T04 append-only abandonment record (history, not authority).
    recordAbandonment(outcome) {
      if (!outcome || outcome.ok !== true || outcome.status !== 'abandoned' || !/^[a-f0-9]{64}$/.test(outcome.record_sha256 || '')) fail('recovery-state-invalid');
      const rows = state.abandonments || [];
      if (rows.some(row => row.record_sha256 === outcome.record_sha256)) return false;
      state.abandonments = [...rows, { record_sha256: outcome.record_sha256, receipt_sha256: outcome.receipt_sha256 ?? null,
        request_identity_sha256: outcome.request_identity_sha256 ?? null, classification_code: outcome.classification_code ?? null,
        manifest_sha256: outcome.manifest_sha256 ?? null, roots_reset: Array.isArray(outcome.roots_reset) ? [...outcome.roots_reset] : [],
        original_provider_called: [true, false].includes(outcome.original_provider_called) ? outcome.original_provider_called : 'unknown',
        recorded_at: clock() }];
      save(); return true;
    },
    async next(input) {
      if (state.pending_questions.some(q => q.status === 'pending')) return { action: 'pending-questions', questions: state.pending_questions };
      if (!input.inspection || input.inspection.process_stopped !== true || input.inspection.receipt_checked !== true) fail('recovery-process-receipt-inspection-required');
      if (input.inspection.incomplete_execution === true) return { action: 'partial-continuation-required', reason_code: 'execution-partial-continuation-required', provider_called: false };
      if (input.inspection.valid_saved_response === true) return { action: 'replay', provider_called: false };
      if (input.inspection.writer_possible !== false && input.inspection.roots_reconciled !== true) fail('recovery-writer-reconciliation-required');
      if (require('./forge-milestone-time-admission').TRANSPORT_REFUSAL_CODES.includes(state.attempts.at(-1)?.reason_code)) {
        return { action: 'stop', reason_code: state.attempts.at(-1).reason_code, provider_called: false };
      }
      // S04/T02: the turn stopped on a request for human input. Explicit answers
      // close the questions, but neither they nor a standing exception, a candidate
      // set or a correction re-enter the provider here: the answered continuation
      // belongs to the owner. No invoke, silence retry, corrected retry, resume or
      // candidate walk, and no other model.
      if (state.attempts.at(-1)?.reason_code === INPUT_REQUIRED_CODE) return { action: 'stop', reason_code: ANSWERED_CONTINUATION_STOP };
      const pendingReservation = state.reservations?.at(-1);
      const provedPrelaunch = provedReviewFixPrelaunch.has(input);
      const provedStopped = provedReviewFixStopped.has(input);
      if ((provedPrelaunch || provedStopped) && pendingReservation) return { action: 'stop', reason_code: 'recovery-reservation-pending' };
      // An unmatched reservation has no recorded outcome: its invocation may still
      // be running, so neither exhaustion nor session cleanup can be concluded.
      if ((pendingReservation?.reason === 'anomalous-silence-same-target' || pendingReservation?.reason === RESUME_RESERVATION)
        && !state.attempts.some(a => a.reservation && digest(a.reservation) === digest(pendingReservation))) {
        return { action: 'stop', reason_code: 'recovery-reservation-pending' };
      }
      // Single same-session resume (S05). Budget exhaustion with a live stream is
      // not a destination failure: no standing exception is consumed and no other
      // candidate is selected; the previous route (tier/effort/model) is reused.
      // Active output/ceiling cuts share this one-use path; dead cuts never resume.
      const last = state.attempts.at(-1);
      // A resume refused before spawn (account/config/session mismatch) is a
      // terminal session outcome, not a caller defect to correct and retry.
      if (last?.failure_class === 'caller' && last.reservation?.reason === RESUME_RESERVATION
        && RESUME_PRE_SPAWN_REFUSALS.includes(last.reason_code)) return { action: 'stop', reason_code: 'budget-exceeded-resume-refused', refusal: last.reason_code };
      if (sameSessionCut(last)) {
        if ((state.reservations || []).some(r => r.reason === RESUME_RESERVATION)) return { action: 'stop', reason_code: 'budget-exceeded-resume-exhausted' };
        if (!validSessionRef(last.session)) return { action: 'stop', reason_code: 'budget-exceeded-resume-unavailable' };
        const resumeRoute = last.route;
        if (!resumeRoute?.effort || !(resumeRoute.model_resolved || resumeRoute.model)) fail('recovery-explicit-route-required');
        if (typeof input.validateInvocation !== 'function') fail('recovery-adapter-required');
        let verdict;
        try { verdict = await input.validateInvocation(resumeRoute); }
        catch (error) { verdict = { ok: false, reason_code: error.code || 'recovery-adapter-refused' }; }
        if (verdict?.ok !== true || resumeRoute.dispatch_allowed === false) return { action: 'stop', reason_code: 'budget-exceeded-resume-refused',
          refusal: verdict?.ok === true ? resumeRoute.dispatch_reason_code || 'recovery-dispatch-not-allowed' : verdict?.reason_code || 'recovery-adapter-refused' };
        state.selection = { provenance: null, rejected: [], selected: routeKey(resumeRoute) }; state.phase = 'ready'; save();
        return { action: 'invoke', route: resumeRoute, invocation: verdict, provenance: null, rejected: [],
          resume: { session: JSON.parse(JSON.stringify(last.session)), session_sha256: sessionDigest(last.session.id),
            resumed_from: { receipt_sha256: input.inspection.receipt_sha256 ?? null, dispatch_id: input.inspection.receipt?.dispatch_id ?? null } },
          sidecar_ceiling: sidecarCeiling(resumeRoute), silence_retry: false, corrected: false, correction: null, provider_called: false };
      }
      let scope;
      if (input.exception) scope = exceptionFor(input.exception, state, clock());
      if (provedStopped && (!scope || scope.request_identity_sha256 !== state.request_identity_sha256
          || !/^[a-f0-9]{64}$/.test(scope.chain_sha256 || ''))) fail('review-fix-recovery-live-authority-required');
      const previous = state.attempts.at(-1);
      if (!previous) fail('recovery-previous-attempt-required');
      const preflight = input.adapterPreflight ? assertPreflight(input.adapterPreflight) : null;
      const livePreflightScope = () => {
        assertPreflight(input.adapterPreflight);
        if (typeof input.readException !== 'function') fail('recovery-preflight-live-authority-required');
        return exceptionFor(input.readException(), state, clock());
      };
      if (preflight) scope = livePreflightScope();
      let routes, provenance;
      // A registered standing grant binds the personal source through the opaque
      // exception. It authorizes advancing the original list, not an unchanged
      // retry; ordinary one-time grants retain their historical retry policy.
      const standingNextCandidate = typeof scope?.authorization_profile === 'string' && scope.authorization_profile.length > 0
        && /^[a-f0-9]{64}$/.test(scope.authorization_source_sha256 || '');
      const silenceRetry = !provedStopped && !standingNextCandidate && previous.failure_class === 'silence'
        && previous.observation?.silence?.cause === 'indeterminate' && scope
        && !(state.reservations || []).some(r => r.reason === 'anomalous-silence-same-target');
      const transition = input.transition ? transitions.assertLive(input.transition) : null;
      const environmentRepair = environmentalRepairs.has(input.correction);
      if (environmentRepair && (state.reservations || []).some(a => a.correction?.kind === 'environment'
          && a.correction.failure_id === input.correction.failure_id)) fail('recovery-corrected-retry-exhausted');
      if (silenceRetry) routes = [previous.route];
      else if (!preflight && !environmentRepair && !transition && !unavailableNativePreparation.has(input)
          && (previous.failure_class === 'caller' || previous.failure_class === 'timeout' && input.correction)) {
        const correction = input.correction;
        if (!correction || correction.offline_validated !== true || !correction.evidence_reference
            || correction.request_sha256 === previous.request_sha256 || !correction.request_sha256) fail('recovery-correction-required');
        if ([...state.attempts, ...(state.reservations || [])].some(a => a.route_key === previous.route_key && a.corrected === true)) fail('recovery-corrected-retry-exhausted');
        routes = [previous.route];
      } else if (previous.failure_class === 'service' && previous.service_failure_proven === true || scope) {
        const observed = candidateSets.get(input.candidateSet);
        if (!observed || !state.request_identity_sha256 || observed.provenance.request_identity_sha256 !== state.request_identity_sha256
            || previous.route.unit_type && observed.provenance.unit_type !== previous.route.unit_type
            || observed.provenance.host !== previous.route.host_runtime) fail('recovery-candidate-provenance-required');
        provenance = observed.provenance;
        const original = state.attempts[0].route.chain;
        if (!Array.isArray(original) || !original.length) fail('recovery-original-list-required');
        const effective = transition?.resolution?.effective;
        if ((effective ? digest(effective.chain) : digest(original)) !== provenance.chain_sha256
            || scope?.chain_sha256 && scope.chain_sha256 !== provenance.chain_sha256) fail('recovery-candidate-list-changed');
        // Keep candidate order, including a recorded admission without a reservation, in multi-member chains.
        const interruptedReceipt = original.length === 1 ? provedInterruptedReceipts.get(input) : undefined;
        const attempted = state.attempts.filter(attempt => !hostInterruptedAttempt(attempt, interruptedReceipt));
        routes = observed.routes.filter(candidate => (effective?.chain || original).some(member => member.id === (candidate.model_resolved || candidate.model)
          && member.engine === candidate.engine)
          && ![...attempted, ...(state.reservations || [])].some(a => a.route_key === routeKey(candidate)
            || (transition || provedStopped) && (a.destination_key || a.route && transitions.destinationKey(a.route)) === transitions.destinationKey(candidate)));
        if (provedPrelaunch) routes = observed.routes.filter(candidate => routeKey(candidate) === previous.route_key);
        // Stable partition: the first compatible native candidate wins; adapter
        // refusal falls through to the next candidate without provider contact.
        routes.sort((a, b) => Number(b.worker_mode === 'native') - Number(a.worker_mode === 'native'));
      } else return { action: 'stop', reason_code: previous.failure_class === 'timeout' ? 'timeout-cause-indeterminate' : 'recovery-cause-unproved' };
      if (typeof input.validateInvocation !== 'function') fail('recovery-adapter-required');
      const rejected = [];
      let route, invocation;
      for (const candidate of routes) {
        if (!candidate.effort || !(candidate.model_resolved || candidate.model)) fail('recovery-explicit-route-required');
        if (scope && !scope.routes.includes(routeKey(candidate))) continue;
        if (unavailableNativePreparation.has(input) && candidate.worker_mode === 'native') {
          rejected.push({ route_key: routeKey(candidate), reason_code: 'native-readonly-guard-unavailable' });
          continue;
        }
        if (provedStopped && candidate.worker_mode !== 'native') {
          rejected.push({ route_key: routeKey(candidate), reason_code: 'review-fix-recovery-successor-custody-required' }); continue;
        }
        const policy = transition?.resolution?.effective || previous.route;
        if (candidate.effort !== policy.effort || candidate.tier !== policy.tier) {
          rejected.push({ route_key: routeKey(candidate), reason_code: 'recovery-tier-effort-changed' }); continue;
        }
        let verdict;
        try { verdict = await input.validateInvocation(candidate); }
        catch (error) { verdict = { ok: false, reason_code: error.code || 'recovery-adapter-refused' }; }
        if (preflight && verdict?.ok === true && (!verdict.request
            || digest(requestIdentity(verdict.request)) !== state.request_identity_sha256
            || digest(require('./forge-code-roots').validateContract(verdict.request.execution_contract, { revalidate: true })) !== state.roots_sha256
            || routeKey(verdict.request.route) !== routeKey(candidate))) fail('recovery-preflight-successor-mismatch');
        if (verdict?.ok === true && candidate.dispatch_allowed === true) { route = candidate; invocation = verdict; break; }
        rejected.push({ route_key: routeKey(candidate), reason_code: verdict?.reason_code || candidate.dispatch_reason_code || 'recovery-adapter-refused' });
      }
      state.selection = { provenance: provenance || null, rejected, selected: route ? routeKey(route) : null }; save();
      if (!route) return { action: 'stop', reason_code: 'recovery-candidates-exhausted', rejected };
      if (preflight) {
        scope = livePreflightScope();
        if (!scope.routes.includes(routeKey(route))) fail('recovery-exception-invalid');
      } else if (scope) exceptionFor(input.exception, state, clock());
      state.phase = 'ready'; save();
      const decision = { action: 'invoke', route, invocation, provenance, rejected, corrected: !!input.correction,
        ...(preflight ? { adapter_preflight: previous.adapter_preflight } : {}),
        ...(unavailableNativePreparation.has(input) ? { native_preparation_guard: 'native-readonly-guard-unavailable' } : {}),
        ...(transition ? { transition_reference: transition.reference } : {}),
        correction: input.correction ? { offline_validated: true, request_sha256: input.correction.request_sha256,
          ...(environmentRepair ? { kind: 'environment', failure_id: input.correction.failure_id } : {}),
          evidence_reference: require('./forge-attempt-telemetry').code(input.correction.evidence_reference) } : null,
        // The silence retry receives the same tier ceiling as any other attempt.
        sidecar_ceiling: sidecarCeiling(route), silence_retry: !!silenceRetry,
        ...(scope ? { authorization_reference: scope.reference, authorization_expires_at: scope.expires_at,
          native_authorization_remaining_ms: Math.max(0, scope.expires_at - clock()) } : {}), provider_called: false };
      if (preflight) {
        const hash = digest(decision);
        const requestHash = callerRequestHash(invocation.request);
        preflightDecisions.set(decision, suppliedHash => {
          if (digest(decision) !== hash || state.pending_questions.some(q => q.status === 'pending')
              || suppliedHash !== requestHash
              || !livePreflightScope().routes.includes(routeKey(decision.route))) fail('recovery-preflight-decision-changed');
        });
      }
      return decision;
    },
    async resumeReservation(input) {
      if (state.pending_questions.some(q => q.status === 'pending')) return { action: 'pending-questions', questions: state.pending_questions };
      if (input.inspection?.incomplete_execution === true) {
        if (input.inspection.process_stopped !== true || input.inspection.receipt_checked !== true) fail('recovery-process-receipt-inspection-required');
        return { action: 'partial-continuation-required', reason_code: 'execution-partial-continuation-required', provider_called: false };
      }
      if (input.inspection?.valid_saved_response === true) return { action: 'replay', provider_called: false };
      if (input.inspection?.process_stopped !== true || input.inspection.receipt_checked !== true
          || input.inspection.valid_saved_response || input.inspection.roots_reconciled !== true) fail('recovery-writer-reconciliation-required');
      // Same gate as next(): a stored reservation never continues an input stop.
      if (state.attempts.at(-1)?.reason_code === INPUT_REQUIRED_CODE) return { action: 'stop', reason_code: ANSWERED_CONTINUATION_STOP };
      const saved = state.reservations?.at(-1), previous = state.attempts.at(-1);
      const transition = input.transition ? transitions.assertLive(input.transition) : null;
      const ordinary = transition?.uninvoked?.reservation_sha256 === input.reservation_sha256;
      const repackage = transition?.repackage;
      if (!saved || digest(saved) !== input.reservation_sha256 || (!ordinary && (saved.handoff_pending !== true || saved.handed_off_at
          || (transition ? digest(saved.transition_reference) !== digest(transition.reference)
            : !environmentalRepairs.has(input.correction) || saved.correction?.kind !== 'environment'
              || saved.correction.failure_id !== input.correction.failure_id)))) fail('recovery-handoff-reservation-invalid');
      if (ordinary && (state.phase !== 'reserved' || state.attempts.some(row => row.reservation && digest(row.reservation) === digest(saved))
          || !repackage && state.continuation && state.continuation.status !== 'prepared')) fail('recovery-reservation-consumed');
      const scope = exceptionFor(input.exception, state, clock()), observed = candidateSets.get(input.candidateSet);
      // Offline caller corrections retain null provenance. Resume only through
      // their exact authenticated native predecessor, without rewriting history.
      const expectedProvenance = ordinary && saved.provenance === null
        ? require('./forge-recovery-reservation-lineage').inheritedProvenance(state,
          { ordinary, routeKey, destinationKey: transitions.destinationKey }) : saved.provenance;
      if (!observed || observed.provenance.request_identity_sha256 !== state.request_identity_sha256
          || digest(observed.provenance) !== digest(expectedProvenance)
          || digest(transition?.resolution?.effective.chain || previous.route.chain) !== observed.provenance.chain_sha256) fail('recovery-candidate-provenance-required');
      const route = observed.routes.find(row => routeKey(row) === saved.route_key);
      const policy = transition?.resolution?.effective || previous.route;
      if (!route || route.worker_mode !== 'native' || route.dispatch_allowed !== true || route.tier !== policy.tier
          || route.effort !== policy.effort || !scope.routes.includes(saved.route_key)) fail('recovery-handoff-route-invalid');
      const invocation = transition?.planPrompt === undefined
        ? await input.validateInvocation(route) : await input.validateInvocation(route, transition.planPrompt);
      if (invocation?.ok !== true) fail(invocation?.reason_code || 'recovery-adapter-refused');
      exceptionFor(input.exception, state, clock());
      if (ordinary) {
        const args = invocation.args, prompt = args?.message || args?.prompt;
        if (!args || typeof prompt !== 'string' || !prompt.trim()) fail('recovery-final-packaging-required');
        const continuation = { schema_version: 1, status: 'prepared', reservation_sha256: input.reservation_sha256,
          transition_reference: transition.reference, original_request_sha256: saved.request_sha256,
          final_request_sha256: digest(args), prompt_sha256: digest(prompt), invocation_sha256: digest(invocation),
          packaging_reason: 'ordinary-native-reservation-restart', offline_validation: 'native-adapter:final-arguments',
          evidence_reference: transition.uninvoked.evidence_reference };
        if (repackage) {
          if (digest(state.continuation) !== digest(repackage.old)
              || state.continuation_history?.some(row => row.reservation_sha256 === input.reservation_sha256)) fail('recovery-continuation-changed');
          repackage.validateInvocation(invocation);
          state.continuation_history = [...(state.continuation_history || []), structuredClone(state.continuation)];
          continuation.packaging_reason = 'uninvoked-native-file-repackage';
          continuation.full_prompt_sha256 = repackage.old.prompt_sha256;
          continuation.repackage_evidence = structuredClone(repackage.evidence);
        } else if (state.continuation?.packaging_reason === 'uninvoked-native-file-repackage') {
          // A crash before consumption retains the exact prepared binding. A
          // fresh live uninvoked attestation resumes it, never repackages twice.
          const retained = state.continuation;
          if (!transition.preparedRepackage) fail('recovery-continuation-changed');
          transition.preparedRepackage.validateInvocation(invocation);
          if (retained.status !== 'prepared' || retained.reservation_sha256 !== input.reservation_sha256
              || retained.original_request_sha256 !== saved.request_sha256
              || retained.invocation_sha256 !== digest(invocation) || retained.final_request_sha256 !== digest(args)
              || retained.prompt_sha256 !== digest(prompt)
              || state.continuation_history?.filter(row => row.reservation_sha256 === input.reservation_sha256
                && row.prompt_sha256 === retained.full_prompt_sha256).length !== 1) fail('recovery-continuation-changed');
          Object.assign(continuation, structuredClone(retained));
        } else if (state.continuation && digest(state.continuation) !== digest(continuation)) fail('recovery-continuation-changed');
        state.continuation = continuation; save();
      } else {
        saved.handoff_pending = false; saved.handed_off_at = clock(); state.phase = 'external-handoff'; save();
      }
      return { action: 'invoke', route, invocation, corrected: true, correction: saved.correction,
        provenance: saved.provenance, sidecar_ceiling: sidecarCeiling(route),
        authorization_reference: scope.reference, authorization_expires_at: scope.expires_at,
        provider_called: false, reservation_sha256: input.reservation_sha256, ...(ordinary ? { continuation: true } : {}) };
    },
    consumeContinuation(invocation, reservationHash, delivery) {
      const row = state.continuation;
      if (!row || row.status !== 'prepared' || row.reservation_sha256 !== reservationHash
          || digest(state.reservations.at(-1)) !== reservationHash || row.invocation_sha256 !== digest(invocation)
          || state.pending_questions.some(q => q.status === 'pending')) fail('recovery-continuation-not-prepared');
      if (delivery) row.delivery = JSON.parse(JSON.stringify(delivery));
      row.status = 'dispatch-possible'; save();
    },
    returnContinuation() {
      if (state.continuation?.status !== 'dispatch-possible') fail('recovery-continuation-not-dispatched');
      state.continuation.status = 'returned'; save();
    },
    saveDeliveryReceipt(receipt) {
      const row = state.continuation;
      if (!row?.delivery || !['dispatch-possible', 'returned'].includes(row.status)
          || !/^[a-f0-9]{64}$/.test(receipt?.sha256 || '')
          || receipt.file !== row.delivery.receipt_file + '.' + receipt.sha256 + '.json') fail('recovery-delivery-receipt-invalid');
      row.delivery.receipt = JSON.parse(JSON.stringify(receipt)); save();
    },
    reserve(decision, requestHash, handoffPending = false) {
      if (decision.action !== 'invoke' || state.phase !== 'ready' || state.selection?.selected !== routeKey(decision.route)) fail('recovery-reservation-invalid');
      if (state.attempts.at(-1)?.adapter_preflight) {
        const check = preflightDecisions.get(decision);
        if (!check) fail('recovery-preflight-decision-required');
        check(requestHash);
      }
      const entry = { route_key: routeKey(decision.route), corrected: decision.corrected, request_sha256: requestHash,
        destination_key: transitions.destinationKey(decision.route),
        ...(decision.transition_reference ? { transition_reference: decision.transition_reference } : {}),
        correction: decision.correction || null,
        ...(handoffPending ? { handoff_pending: true } : {}),
        ...(decision.resume ? { session_sha256: decision.resume.session_sha256 } : {}),
        ...(decision.adapter_preflight ? { adapter_preflight: decision.adapter_preflight } : {}),
        ...(decision.native_preparation_guard ? { native_preparation_guard: decision.native_preparation_guard } : {}),
        // Issue 440 (S02/T06): only the opt-in abandonment branch sets this binding.
        ...(decision.abandonment ? { abandonment: { record_sha256: decision.abandonment.record_sha256,
          successor_record_sha256: decision.abandonment.successor_admission?.record_sha256 ?? null,
          successor_dispatch_id: decision.abandonment.successor_admission?.dispatch_id ?? null } } : {}),
        reserved_at: clock(), reason: decision.adapter_preflight ? 'adapter-preflight-incompatible' : decision.resume ? RESUME_RESERVATION : decision.silence_retry ? 'anomalous-silence-same-target'
          : decision.corrected ? 'offline-correction' : 'resolved-next-destination',
        provenance: decision.provenance || null, provider_called: 'unknown' };
      state.reservations = [...(state.reservations || []), entry]; state.phase = 'reserved'; return save();
    },
  });
  return recovery;
}
function inspectReceipt(file, options = {}) {
  const fs = require('fs');
  const bytes = fs.readFileSync(file), receipt = JSON.parse(bytes);
  const pid = receipt.process_pid || receipt.pid;
  let stopped = receipt.failure?.provider_called === false || receipt.provider_called === false && !receipt.failure;
  if (Number.isInteger(pid) && pid > 0) {
    try { process.kill(pid, 0); stopped = false; }
    catch (error) { stopped = error.code === 'ESRCH'; }
  }
  // A live adapter may attest that its awaited child exited. Imported JSON is
  // never an attestation. A caller must supply the inspection implementation.
  if (typeof options.processProbe === 'function') {
    const observed = options.processProbe(receipt) === 'stopped';
    stopped = Number.isInteger(pid) && pid > 0 && !stopped ? false : observed;
  }
  let writer = 'unknown';
  if (options.request) {
    const request = canonicalRequest(options.request);
    try {
      const identity = digest(requestIdentity(request));
      const bound = receipt.recovery_identity_sha256 === identity
        || receipt.fingerprint === require('./forge-unit-sidecar').artifactFingerprint(options.request);
      const cap = require('./forge-transport-capabilities').capability(request.route.resolved_worker_engine,
        request.unitType, request.scope === 'milestone' ? {} : request);
      require('./forge-unit-sidecar').locations(request);
      if (bound && cap.supported) writer = cap.mode === 'execute' || request.unitType === 'review-fix';
      // A missing/stripped legacy execution field never makes an executor read-only.
      if (request.unitType === 'execute-task' || receipt.execution || receipt.reset_state_file) writer = true;
    } catch { writer = 'unknown'; }
  }
  const incomplete = require('./forge-execution-continuation').incomplete(receipt);
  return { receipt_checked: true, process_stopped: stopped, receipt_sha256: digest(bytes),
    phase: receipt.phase, incomplete_execution: incomplete,
    valid_saved_response: !incomplete && (['ready', 'executed'].includes(receipt.phase) || !!receipt.saved_candidate),
    writer_possible: writer,
    roots_reconciled: false, retained_output: retainedOutput(receipt), receipt };
}
// Issue 440 (S02/T06), additive: which retained output the receipt names. `none`
// is null (falsy) because the replay-refusal-v1 classifier treats any truthy
// retained_output as retained output; a 'none' string would block every refusal.
function retainedOutput(receipt) {
  if (receipt.phase === 'ready') return 'ready';
  if (receipt.phase === 'executed') return 'executed';
  if (receipt.saved_candidate) return 'saved-candidate';
  if (receipt.returned_response || receipt.failure?.returned_response) return 'returned-custody';
  return null;
}
function captureFailure(options) {
  const fs = require('fs'), stateApi = require('./forge-xllm-state');
  validateStateTarget(options.stateFile, options.request, options.contract);
  const telemetry = require('./forge-attempt-telemetry');
  const observed = telemetry.sanitizeFinal(options.finalEvidence || options.packagedContext?.final_evidence) || telemetry.captureFinal({
    identity: options.request, route: options.route, budgets: options.budgets });
  // Legacy packaged measurements remain readable, but an absent callback is not
  // evidence that a caller's intermediate prompt reached the adapter unchanged.
  const context = options.packagedContext && !options.packagedContext.final_evidence
    ? { sha256: options.packagedContext.sha256 ?? null, bytes: options.packagedContext.bytes ?? null,
      method: 'legacy-packaged', diagnostic: null } : observed.context;
  const error = options.error || {}, code = error.code || error.reason_code || 'attempt-failed';
  // Never throws: an invalid ref is discarded, so the resume is refused as unavailable.
  const activeOutput = activeOutputEvidence(code, error.liveness)
    && activeOutputEvidence(code, error.diagnostic?.observation?.liveness);
  let sessionRef = null;
  const cleanupPending = error.session_cleanup?.pending === true;
  if ((code === 'budget-exceeded-while-active' || activeOutput || cleanupPending) && error.session) {
    try { sessionRef = validSessionRef(error.session) ? error.session : null; } catch { sessionRef = null; }
  }
  const state = fs.existsSync(options.stateFile) ? stateApi.loadRecovery(options.stateFile) : undefined;
  const session = createRecovery({ unit: options.unit, roots_sha256: digest(options.contract || { cwd: options.request.cwd }),
    authorizationReference: options.receiptFile && fs.existsSync(options.receiptFile)
      ? JSON.parse(fs.readFileSync(options.receiptFile, 'utf8')).authorization_reference : undefined,
    ...(options.request.route ? { request: canonicalRequest(options.request) } : {}),
    state, persist: value => stateApi.saveRecovery(options.stateFile, value) });
  const timeRefusal = require('./forge-milestone-time-admission').TRANSPORT_REFUSAL_CODES.includes(code);
  const provider = [true, false].includes(error.provider_called) ? error.provider_called : 'unknown';
  // Evaluated first: a live stream at the safety ceiling is neither a timeout
  // nor a destination failure.
  const activeBudget = code === 'budget-exceeded-while-active';
  // The codex app-server liveness kill (S07) carries the same indeterminate
  // silence block as the Claude adapter: same class, same single same-target retry.
  const silence = SILENCE_CODES.includes(code)
    && require('./forge-sidecar-diagnostic').observation(error.diagnostic?.observation).silence?.cause === 'indeterminate';
  const timeout = /timeout|timed-out/.test(code);
  const service = !activeBudget && !activeOutput && provider === true && /quota|rate-limit|model-unavailable|service-unavailable/.test(code);
  // A refused inbound input request (S04/T02) proves no outage, no timeout and no
  // caller defect: it stays unknown, and each closed input record becomes a stable
  // pending question for the owner. Malformed records are ignored.
  const inputRequired = code === INPUT_REQUIRED_CODE;
  const inbound = inputRequired && Array.isArray(error.inboundRequests)
    ? error.inboundRequests.map(closedInboundRecord).filter(Boolean) : [];
  session.record({ failure_class: inputRequired ? 'unknown' : activeBudget ? 'active-budget' : activeOutput ? 'active-output' : silence ? 'silence' : timeout ? 'timeout' : service ? 'service' : provider === false ? 'caller' : 'unknown',
    ...(inputRequired ? { inbound_requests: inbound } : {}),
    observation: error.diagnostic?.observation, service_failure_proven: service, ...(activeBudget || activeOutput || cleanupPending && sessionRef ? { session: sessionRef } : {}),
    ...(cleanupPending && sessionRef ? { session_cleanup_pending: true } : {}), reason_code: code,
    layer: timeRefusal ? 'milestone-time-admission' : options.layer || error.stage || 'unknown', route: options.route,
    request_sha256: observed.request.sha256, caller_request_sha256: callerRequestHash(options.request), context_sha256: context.sha256,
    request_bytes: observed.request.bytes, context_bytes: context.bytes,
    context_measurement: context.method, measurement_diagnostic: context.diagnostic,
    final_evidence: observed, budgets: telemetry.numericBudgets(options.budgets || observed.budgets),
    duration_ms: options.durationMs ?? observed.duration_ms ?? null, provider_called: provider,
    model_requested: observed.model_requested, model_observed: options.modelObserved || observed.model_observed || 'unknown',
    model_sent: observed.model_sent || 'unknown',
    receipt: options.receiptFile, result: options.request.resultFile,
    diagnostic: telemetry.code(error.diagnostic?.reason, telemetry.code(code, 'attempt-failed')),
    stderr: error.stderr ? '[omitted-provider-output]' : '', next_action: 'inspect-process-receipt-roots' });
  const questions = options.questions || (options.receiptFile && fs.existsSync(options.receiptFile)
    ? JSON.parse(fs.readFileSync(options.receiptFile, 'utf8')).pending_questions : null) || options.request.pending_questions;
  if (questions?.length) session.questions(questions);
  if (inbound.length) {
    const dispatchId = telemetry.dispatchCode(options.request.dispatchId, null);
    session.questions(inbound.map(record => inboundQuestion(options.unit, dispatchId, record)));
  }
  const snapshot = session.snapshot();
  // Returned copy only; the persisted state never carries this marker.
  return session.state_migration ? { ...snapshot, state_migration: session.state_migration } : snapshot;
}
// This path is intentionally unavailable through JSON/CLI. The embedding host
// must independently observe the awaited adapter process and its staging, not
// infer either fact from provider_called:false or a missing execution field.
async function inspectPreSpawn(options, state, inspection) {
  const fs = require('fs'), path = require('path'), roots = require('./forge-code-roots');
  const execution = require('./forge-task-execution'), reset = require('./forge-surgical-reset');
  const request = options.request, receipt = inspection.receipt, previous = state.attempts.at(-1);
  const contract = roots.validateContract(options.executionContract, { owner: request.contextRoot || request.cwd, revalidate: true });
  const claim = options.executionAuthority?.claim || request.claim;
  if (typeof options.inspectPreSpawn !== 'function' || typeof options.processProbe !== 'function') fail('recovery-pre-spawn-inspector-required');
  if (inspection.valid_saved_response || receipt.phase !== 'failed'
      || receipt.failure?.reason_code !== 'execution-protected-snapshot-unstable'
      || previous?.reason_code !== receipt.failure.reason_code || previous.failure_class !== 'caller'
      || receipt.execution || receipt.recovery_baseline || receipt.reset_state_file || receipt.final_evidence
      || receipt.failure.final_evidence || receipt.saved_candidate || receipt.provider_called === true
      || receipt.failure.provider_called !== false || receipt.dispatch_id !== request.dispatchId
      || receipt.recovery_identity_sha256 !== digest(requestIdentity(canonicalRequest(request)))
      || receipt.fingerprint !== require('./forge-unit-sidecar').artifactFingerprint(request)
      || previous.caller_request_sha256 !== callerRequestHash(request)
      || !claim?.generation || claim.released) fail('recovery-pre-spawn-binding');
  let stateHash = digest(fs.readFileSync(options.stateFile));
  const challenge = { receipt_sha256: inspection.receipt_sha256, state_sha256: stateHash,
    request_sha256: callerRequestHash(request), request_identity_sha256: receipt.recovery_identity_sha256,
    dispatch_id: request.dispatchId, result_file: path.resolve(request.resultFile),
    contract_sha256: digest(contract), claim_sha256: digest(claim), claim_generation: claim.generation,
    failure_reason: previous.reason_code, roots: contract.code_roots.map(root => ({ ...root })) };
  const challengeHash = digest(challenge);
  const assertIdentity = () => {
    if (digest(fs.readFileSync(options.receiptFile)) !== challenge.receipt_sha256
        || digest(fs.readFileSync(options.stateFile)) !== stateHash
        || callerRequestHash(request) !== challenge.request_sha256
        || digest(options.executionAuthority?.claim || request.claim) !== challenge.claim_sha256
        || digest(roots.validateContract(options.executionContract, { revalidate: true })) !== challenge.contract_sha256
        || options.processProbe(receipt) !== 'stopped') fail('recovery-pre-spawn-inspection-changed');
    options.validateExecutionAuthority?.();
  };
  const attest = JSON.parse(JSON.stringify(await options.inspectPreSpawn(JSON.parse(JSON.stringify(challenge))) || null));
  assertIdentity();
  if (attest?.binding_sha256 !== challengeHash || attest.stage !== 'before-provider-spawn'
      || attest.process !== 'stopped' || !attest.process_reference || !attest.stage_reference
      || !attest.baseline?.path || !attest.baseline.sha256 || !attest.baseline.provenance_reference) fail('recovery-pre-spawn-unproved');
  const baselineBytes = fs.readFileSync(attest.baseline.path);
  if (digest(baselineBytes) !== attest.baseline.sha256) fail('recovery-pre-spawn-baseline-binding');
  const historical = JSON.parse(baselineBytes);
  const rows = historical.schema_version === 2 ? historical.repos : [historical];
  if (!Array.isArray(rows) || rows.length !== contract.code_roots.length) fail('recovery-pre-spawn-baseline-roots');
  const current = () => contract.code_roots.map(root => {
    const before = rows.find(row => row.code_dir && roots.key(fs.realpathSync.native(row.code_dir)) === roots.key(root.path)
      && (contract.code_roots.length === 1 || row.root_id === root.id));
    if (!before?.start_sha || !Array.isArray(before.pre_dirty) || before.vcs !== root.vcs) fail('recovery-pre-spawn-baseline-roots');
    const claimed = claim.paths.filter(row => row.root_id === root.id).map(row => {
      if (/[*?]/.test(row.path)) fail('recovery-pre-spawn-concrete-claims-required');
      const file = roots.resolvePath(contract, row);
      let stat; try { stat = fs.lstatSync(file.absolute); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (stat && (!stat.isFile() || stat.size > 16 * 1024 * 1024)) fail('recovery-pre-spawn-concrete-claims-required');
      return { path: row.path, sha256: stat ? digest(fs.readFileSync(file.absolute)) : null };
    });
    return { root_id: root.id, before, current: reset.captureAttemptSnapshot(root.path), claimed };
  });
  const observations = current();
  for (const row of observations) {
    const drift = row.before.start_sha !== row.current.start_sha || digest(row.before.pre_dirty) !== digest(row.current.pre_dirty)
      || row.current.svn_state && digest(row.before.svn_state) !== digest(row.current.svn_state);
    // Ignored declared files have no historical VCS census. Even an otherwise
    // clean root needs independent attribution, not an inferred unchanged bit.
    if (typeof options.inspectPreSpawnDelta !== 'function') fail('recovery-pre-spawn-drift-unproved');
    const delta = { ...challenge, baseline_sha256: attest.baseline.sha256, vcs_drift: !!drift, ...row };
    const observed = await options.inspectPreSpawnDelta(JSON.parse(JSON.stringify(delta)));
    assertIdentity();
    if (observed?.binding_sha256 !== digest(delta) || observed.classification !== 'no-failed-worker-writes'
        || !observed.evidence_reference) fail('recovery-pre-spawn-drift-unproved');
  }
  // These are contemporary guards, explicitly not missing historical snapshots.
  const protectedRoots = [...new Set([contract.owner, ...contract.code_roots.map(root => root.path)])]
    .map(root => ({ root, snapshot: execution.protectedSnapshot(root) }));
  let window;
  const assertUnchanged = () => {
    assertIdentity();
    if (digest(fs.readFileSync(attest.baseline.path)) !== attest.baseline.sha256
        || digest(current()) !== digest(observations)) fail('recovery-pre-spawn-inspection-changed');
    for (const row of protectedRoots) execution.assertProtected(row.root, row.snapshot);
    if (window) require('./forge-unit-lease').assertProtectedWindow(window, contract.owner, state.unit);
  };
  assertUnchanged();
  return { assertUnchanged, bindWindow(handle) {
    require('./forge-unit-lease').assertProtectedWindow(handle, contract.owner, state.unit);
    window = handle;
    // Exercise the actual read-only heartbeat against the guarded snapshots.
    if (!window.heartbeat().ok) fail('recovery-environment-repair-unproved');
    assertUnchanged();
  }, acceptPersist(value) {
    if (digest(JSON.parse(fs.readFileSync(options.stateFile))) !== digest(value)) fail('recovery-pre-spawn-inspection-changed');
    stateHash = digest(fs.readFileSync(options.stateFile));
  }, challenge: Object.freeze(challenge), failure_id: digest({ receipt: challenge.receipt_sha256,
    request: challenge.request_sha256, reason: challenge.failure_reason }), contract };
}
// ── Issue 440 (S02/T06): opt-in replay → refusal → abandonment → successor ──
// Only recovery.abandonment (the opaque T04 adapter handle; a JSON copy or a
// look-alike is refused) enables this branch. Without it every decision, state
// byte and reconcile call of recoverAttempt is the legacy one. The replay-refusal-v1
// classification is data: abandonAttempt reclassifies and reproves everything
// live, recordSuccessorAdmission reproves it again (a historical abandoned record
// never authorizes a new begin), and the controller admission is read-only.
const ABANDONMENT_EXCLUSIVE = Object.freeze(['transitions', 'environmentalCorrection', 'correction', 'resumeReservation', 'nativeRepackage']);
const SUCCESSOR_STOPS = () => [...require('./forge-unit-controller').ATTEMPT_SUCCESSOR_CODES, 'transaction-pending',
  ...require('./forge-milestone-time-admission').TRANSPORT_REFUSAL_CODES];
function closedCode(value) { return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value) ? value : null; }
function triState(value) { return value === true || value === false ? value : 'unknown'; }
// Only the current receipt proved by the abandonment flow can reopen a destination.
// A persisted row is evidence of the interruption but confers no authority to retry.
function hostInterruptedAttempt(attempt, provedReceipt) {
  return !!provedReceipt && attempt.failure_class === 'interrupted' && attempt.reason_code === 'sidecar-attempt-interrupted'
    && attempt.layer === 'attempt-receipt' && !attempt.reservation
    && typeof attempt.receipt === 'string' && path.resolve(attempt.receipt) === provedReceipt;
}
// DS6/G2: other units, routes, legacy receipts and the other recovery modes are refused by name.
function abandonmentScope(options, request, receipt) {
  if (ABANDONMENT_EXCLUSIVE.some(key => options[key])) return 'abandon-unit-unsupported';
  if (request.scope !== 'milestone' || request.unitType !== 'execute-task' || request.phase !== 'execute' || request.reviewFix
      || request.ownerBroker || request.linked_begin_key || request.route?.worker_mode !== 'sidecar'
      || request.execution_contract?.schema_version !== 2) return 'abandon-unit-unsupported';
  if (receipt?.recovery_baseline?.schema_version !== 1) return 'abandon-baseline-missing';
  return null;
}
function createAbandonmentFlow({ options, request, inspection, session, clock }) {
  const abandon = require('./forge-attempt-abandon'), refusalSet = require('./forge-replay-refusal');
  const raw = options.request, receipt = inspection.receipt, unit = `execute-task/${request.taskId}`, owner = request.contextRoot;
  const live = { request: raw, adapter: options.abandonment, processProbe: options.processProbe, recoveryAuthorization: options.recoveryAuthorization };
  let abandoned = null, held = null;
  const summary = () => abandoned && { status: 'abandoned', record_sha256: abandoned.record_sha256,
    classification_code: abandoned.classification_code, manifest_sha256: abandoned.manifest_sha256, roots_reset: abandoned.roots_reset };
  // Guarded owner append of T04 (window fence + owner lock); a busy fence is pending-window.
  const event = (name, code) => {
    const value = abandon.appendRecoveryEvent({ request: raw, event: name, reason_code: code });
    return value.ok ? { event: name, owner_event: value.owner_event, record_sha256: value.record_sha256 }
      : { event: name, owner_event: 'unavailable', reason_code: value.reason_code };
  };
  const refusalSummary = value => ({ code: value.code, eligible: value.eligible, class: value.class,
    source_reason_code: value.source_reason_code, receipt_sha256: value.receipt_sha256, provider_called: value.provider_called,
    ...(value.timeout_cause ? { timeout_cause: value.timeout_cause } : {}), classification_sha256: digest(value) });
  // Live observations of this call (the same sources abandonAttempt reads again).
  function facts() {
    const current = session.inspect();
    let identity = false;
    try {
      identity = receipt.dispatch_id === raw.dispatchId && receipt.recovery_identity_sha256 === digest(requestIdentity(request))
        && receipt.fingerprint === require('./forge-unit-sidecar').artifactFingerprint(raw);
    } catch { identity = false; }
    const claim = raw.claim, run = require('./forge-runs').get(owner, raw.runId || raw.milestoneId);
    let pending;
    try {
      pending = require('./forge-interaction').mergePendingQuestions(current.pending_questions,
        [...(receipt.pending_questions || []), ...(receipt.input_pending_questions || [])]).filter(row => row.status !== 'resolved').map(row => row.id);
    } catch { pending = ['questions-unreadable']; }
    const binding = options.recoveryAuthorization, last = current.attempts.at(-1)?.failure_class;
    return { identity_matches: identity, pending_questions: pending,
      claim_matches: !!claim && !claim.released && claim.generation !== undefined && !!run?.active && !run.write_claim?.released
        && digest(run.write_claim) === digest(claim),
      authority_present: !!binding && typeof binding.adapter?.readStandingAuthorization === 'function'
        && typeof binding.adapter?.issueRecoveryException === 'function' && typeof binding.reference === 'string' && !!binding.reference,
      failure_class: last === 'interrupted' ? 'unknown' : last || 'unknown' };
  }
  function classify(replay) {
    const value = refusalSet.classifyReplayRefusal({ version: refusalSet.REFUSAL_SET_VERSION, inspection, receipt, replay, facts: facts() });
    refusalSet.validateClassification(value);
    return value;
  }
  const observedReplay = error => ({ attempted: true, refused: true, reason_code: closedCode(error?.code),
    provider_called: error?.provider_called === undefined ? false : triState(error.provider_called) });
  // A blocking refusal stops with its own code: no abandonment, reset or begin.
  // The T04 refusal-only seam anchors the record and appends the guarded event; it
  // never proves a writer, backs up, resets or admits anything.
  // A refused retained-output replay is not persisted here: the current publisher
  // may itself have recorded its failure in the state during that replay.
  async function refused(value, { persist = true } = {}) {
    let emitted = null;
    // The session list only de-duplicates its own history. The external refusal seam is
    // idempotent by itself, so a failed earlier recording stays repairable on retry.
    if (persist) session.recordReplayRefusal(value);
    if (persist || abandon.readAbandonment({ request: raw }).status === 'none') {
      const recorded = await abandon.recordRefusal({ request: raw, adapter: options.abandonment, classification: value, emitEvents: true });
      emitted = recorded.ok === true ? { event: 'attempt-replay-refused', owner_event: recorded.owner_event, record_sha256: recorded.record_sha256 }
        : { event: 'attempt-replay-refused', owner_event: 'unavailable', reason_code: recorded.reason_code };
    }
    const questions = value.code === 'replay-refusal-question-pending';
    return { action: questions ? 'pending-questions' : 'stop', reason_code: value.code,
      ...(questions ? { questions: session.inspect().pending_questions } : {}), classification: refusalSummary(value),
      ...(emitted ? { owner_event: emitted } : {}), provider_called: false };
  }
  // The attempt a host crash left only as a started receipt is recorded from the
  // receipt: its route and provider_called (or unknown); no model or success.
  function recordReceiptAttempt() {
    if (session.inspect().attempts.some(row => typeof row.receipt === 'string' && path.resolve(row.receipt) === path.resolve(options.receiptFile))) return;
    const started = receipt.phase === 'started';
    session.record({ failure_class: started ? 'interrupted' : 'unknown',
      reason_code: started ? 'sidecar-attempt-interrupted' : closedCode(receipt.failure?.reason_code) || 'attempt-failed',
      layer: 'attempt-receipt', route: receipt.route, request_sha256: null, request_bytes: null, context_sha256: null, context_bytes: null,
      duration_ms: null, budgets: {}, caller_request_sha256: callerRequestHash(raw),
      provider_called: triState(receipt.failure && Object.hasOwn(receipt.failure, 'provider_called') ? receipt.failure.provider_called : receipt.provider_called),
      receipt: options.receiptFile, result: raw.resultFile, diagnostic: started ? 'sidecar-attempt-interrupted' : 'attempt-failed',
      stderr: '', next_action: 'inspect-process-receipt-roots' });
  }
  return Object.freeze({
    abandoned: () => !!abandoned,
    summary,
    // Inspection → replay of retained output (current path) → classification → abandonment.
    async prepare() {
      const probe = await abandon.abandonAttempt({ adapter: options.abandonment });
      if (probe.reason_code === 'abandon-adapter-required') return { action: 'stop', reason_code: probe.reason_code, provider_called: false };
      if (options.answers?.length) session.answer(options.answers);
      // Restart after the successor admission: one successor per abandonment.
      const status = abandon.readAbandonment({ request: raw });
      if (status.ok && status.status === 'successor-admitted') {
        const current = session.inspect();
        const reservation = (current.reservations || []).find(row => row.abandonment?.record_sha256 === status.abandoned?.record_sha256);
        const summarized = { status: 'successor-admitted', record_sha256: status.abandoned?.record_sha256 ?? null, successor_admitted: true };
        if (reservation) {
          // A real reservation exists: never a second one. It must carry the admitted identity.
          if (reservation.abandonment?.successor_dispatch_id !== status.successor?.dispatch_id) {
            return { action: 'stop', reason_code: 'abandon-record-conflict', abandonment: summarized, provider_called: false };
          }
          const consumed = current.attempts.some(row => row.reservation && digest(row.reservation) === digest(reservation));
          return { action: 'stop', reason_code: consumed ? 'recovery-reservation-consumed' : 'recovery-reservation-pending',
            abandonment: summarized, reservation_sha256: digest(reservation), provider_called: false };
        }
        // Admission without a reservation (a cut between them): nothing is reserved or invoked yet.
        // Continue with the same deterministic identity; the admission, controller, time, authority and
        // live custody origin are all proved again before the one reservation.
        if (!status.abandoned) return { action: 'stop', reason_code: 'abandon-record-conflict', abandonment: summarized, provider_called: false };
        const leases = require('./forge-unit-lease');
        held = leases.readLease(leases.leaseFile(owner, unit)).record || null;
        abandoned = status.abandoned;
        inspection.roots_reconciled = true;
        return null;
      }
      if (inspection.valid_saved_response) return null; // next() replays the retained output first
      let replay;
      try {
        // Returned custody goes through the current publisher (#439 successor when the
        // live repair capability exists); a failed/started receipt is only read.
        const replayed = inspection.retained_output ? await options.replay(receipt)
          : await require('./forge-unit-sidecar').replayArtifactAttempt(raw);
        if (inspection.retained_output || replayed?.replayed === true) {
          return { action: 'replay', provider_called: false, result: replayed, inspection: { ...inspection, receipt: undefined } };
        }
        replay = { attempted: true, refused: true, reason_code: null, provider_called: false };
      } catch (error) { replay = observedReplay(error); }
      const value = classify(replay);
      if (!refusalSet.isEligible(value)) return refused(value, { persist: !inspection.retained_output });
      session.recordReplayRefusal(value);
      const leases = require('./forge-unit-lease');
      held = leases.readLease(leases.leaseFile(owner, unit)).record || null;
      const result = await abandon.abandonAttempt({ ...live, emitEvents: true });
      if (result.ok !== true) {
        return { action: 'stop', reason_code: result.reason_code, classification: refusalSummary(value), provider_called: false,
          abandonment: { status: result.status, record_sha256: result.record_sha256 ?? null,
            ...(result.effects ? { effects: result.effects, successor: false } : {}) } };
      }
      abandoned = result;
      session.recordAbandonment(result);
      recordReceiptAttempt();
      inspection.roots_reconciled = true;
      return null;
    },
    // A retained output the current publisher refused stops as retained output.
    async replayRefused(error) { return refused(classify(observedReplay(error)), { persist: false }); },
    // Read-only controller admission under the same begin, generation and claim.
    admit() {
      const controller = require('./forge-unit-controller');
      const stop = code => ({ action: 'stop', reason_code: code, abandonment: summary(),
        owner_event: event('attempt-successor-refused', code), provider_called: false });
      if (!held) return { stop: stop('attempt-successor-generation-changed') };
      try {
        return { admitted: controller.admitAttemptSuccessor(owner, { milestone: raw.milestoneId, unit, begin_key: held.request_id,
          lease_generation: held.generation, owner_token: held.owner_token, host_runtime: raw.route?.host_runtime,
          run_id: raw.runId || raw.milestoneId, claim: raw.claim }, { now: clock }) };
      } catch (error) {
        if (!SUCCESSOR_STOPS().includes(error?.code)) throw error;
        return { stop: stop(error.code) };
      }
    },
    // Live T04 admission record right before the reservation. The successor dispatch is
    // derived once from the parent and this abandonment (one successor per abandonment):
    // the same id is admitted, reserved and then used verbatim by the unit invoke.
    async admitSuccessor(decision) {
      const dispatch = require('./forge-recovery-dispatch-id').recoveryDispatchId(raw.dispatchId, 'successor-' + abandoned.record_sha256.slice(0, 40));
      const admitted = await abandon.recordSuccessorAdmission({ ...live, successor: { dispatch_id: dispatch, kind: 'successor-dispatch',
        route_key: routeKey(decision.route), abandonment_record_sha256: abandoned.record_sha256 } });
      if (admitted.ok !== true) return { stop: { action: 'stop', reason_code: admitted.reason_code, abandonment: summary(),
        owner_event: event('attempt-successor-refused', admitted.reason_code), provider_called: false } };
      return { abandonment: { ...summary(), successor_admission: { dispatch_id: dispatch, record_sha256: admitted.record_sha256 },
        owner_event: event('attempt-successor-admitted', null) } };
    },
    // The admitted identity read back from the record right before the invocation.
    assertSuccessor(dispatch) {
      const status = abandon.readAbandonment({ request: raw });
      if (status.status !== 'successor-admitted' || status.successor?.dispatch_id !== dispatch) fail('abandon-record-conflict');
    },
  });
}
async function recoverAttempt(options) {
  const stateApi = require('./forge-xllm-state');
  validateStateTarget(options.stateFile, options.request, options.executionContract);
  const originalAuthority = { ...options.request, ...options.executionAuthority };
  const prelaunchApi = options.reviewFixPrelaunch === undefined ? null : require('./forge-review-fix-prelaunch');
  const verifyPrelaunch = prelaunchApi && (() =>
    prelaunchApi.assertClosed(options.reviewFixPrelaunch, originalAuthority, options.receiptFile));
  const closed = verifyPrelaunch?.();
  const stoppedApi = options.reviewFixStopped === undefined ? null : require('./forge-review-fix-prelaunch');
  const verifyStopped = stoppedApi && (beforeWrite =>
    stoppedApi.assertStopped(options.reviewFixStopped, originalAuthority, options.receiptFile, beforeWrite));
  const stopped = verifyStopped?.(true);
  if (stopped && (closed || options.abandonment !== undefined || options.transitions?.length || options.environmentalCorrection
      || options.correction || options.resumeReservation || !options.recoveryAuthorization && !options.exception)) {
    fail('review-fix-recovery-live-authority-required');
  }
  const provedOriginal = closed || stopped;
  const processProbe = provedOriginal ? () => 'stopped' : options.processProbe;
  // Issue 440 (S02/T06): only the opt-in branch tolerates a state a host crash
  // never wrote (a started receipt); it is created by the first guarded save.
  const optIn = options.abandonment !== undefined;
  const deferredState = (optIn || provedOriginal) && !fs.existsSync(options.stateFile);
  let stateBytes = null;
  if (!deferredState) {
    try { stateBytes = fs.readFileSync(options.stateFile); }
    catch (error) {
      const request = options.request;
      if (error.code === 'ENOENT' && !optIn && request.unitType === 'review-fix' && request.milestoneId && request.sliceId
          && request.reviewFix?.boundary === 'slice' && canonicalRequest(request).scope === 'milestone') fail('review-fix-recovery-state-missing');
      throw error;
    }
  }
  let state = stateBytes ? validateState(JSON.parse(stateBytes.toString('utf8'))) : undefined;
  let expectedStateHash = stateBytes ? digest(stateBytes) : null;
  let expectedRoots = digest(options.executionContract || { cwd: options.request.cwd });
  const inspection = inspectReceipt(options.receiptFile, { processProbe, request: options.request });
  if (provedOriginal) {
    if (inspection.receipt_sha256 !== provedOriginal.receipt_sha256 || inspection.valid_saved_response) fail('review-fix-recovery-original-proof-unavailable');
    if (closed) inspection.writer_possible = false;
    inspection.roots_reconciled = true;
  }
  const savedWriter = typeof options.inspectSavedResult === 'function' ? await options.inspectSavedResult() : null;
  if (savedWriter) {
    transitions.assertWriterObservation(savedWriter);
    inspection.valid_saved_response = inspection.incomplete_execution !== true;
  }
  if (inspection.process_stopped !== true) fail('recovery-process-receipt-inspection-required');
  const unsupportedAbandonment = optIn ? abandonmentScope(options, canonicalRequest(options.request), inspection.receipt) : null;
  if (deferredState && unsupportedAbandonment) fs.readFileSync(options.stateFile); // the legacy missing-state failure
  // The old review-fix producer recorded only {cwd}, even though recovery now
  // requires a held root contract. Preserve that historical identity only after
  // the actual unit adapter proves its already-completed reset, read-only.
  let assertLegacyReviewFix;
  if (!provedOriginal && options.request.unitType === 'review-fix'
      && options.executionContract && !inspection.receipt.recovery_baseline
      && [digest({ cwd: options.request.cwd }),digest(options.executionContract)].includes(state.roots_sha256)
      && !inspection.valid_saved_response) {
    const inspectLegacy = () => require('./forge-unit-sidecar').reconcileLegacyReviewFix(options.request, inspection.receipt, options.executionContract);
    inspectLegacy();
    const resetHash = digest(fs.readFileSync(inspection.receipt.reset_state_file));
    assertLegacyReviewFix = () => {
      if (digest(fs.readFileSync(inspection.receipt.reset_state_file)) !== resetHash) fail('review-fix-recovery-snapshot-changed');
      inspectLegacy();
      options.validateExecutionAuthority?.();
    };
    assertLegacyReviewFix();
    expectedRoots = state.roots_sha256;
  }
  if (options.transitions && state.pending_questions.some(row => row.status === 'pending') && !options.answers?.length)
    return { action: 'pending-questions', questions: state.pending_questions };
  if (inspection.incomplete_execution === true) {
    if (state && state.pending_questions.some(row => row.status === 'pending')) return { action: 'pending-questions', questions: state.pending_questions };
    // Do not enter artifact disposition, environmental correction or surgical
    // reset. The owner can create a fresh bounded same-task continuation.
    return { action: 'partial-continuation-required', reason_code: 'execution-partial-continuation-required', provider_called: false };
  }
  const transition = options.transitions ? await transitions.prepare(options, state, inspection) : null;
  const transitionGuard = transition?.handle ? transitions.assertLive(transition.handle) : null;
  if (transition?.disposed) { inspection.valid_saved_response = false; inspection.roots_reconciled = true; }
  const preSpawn = options.environmentalCorrection && !inspection.valid_saved_response
    ? await inspectPreSpawn(options, state, inspection) : null;
  // Preserve the historical single-cwd identity; adding current held authority
  // does not rewrite the original record into a fabricated multi-root attempt.
  if (preSpawn && state.roots_sha256 === digest({ cwd: options.request.cwd })
      && preSpawn.contract.code_roots.length === 1
      && require('./forge-code-roots').key(preSpawn.contract.code_roots[0].path)
        === require('./forge-code-roots').key(require('fs').realpathSync.native(options.request.cwd))) expectedRoots = state.roots_sha256;
  const request = canonicalRequest(options.request);
  const session = createRecovery({ unit: options.unit || `${request.unitType}/${request.taskId || request.sliceId || request.milestoneId}`,
    roots_sha256: expectedRoots, state,
    ...(request.route ? { request } : {}),
    clock: options.clock, persist: value => {
      preSpawn?.assertUnchanged();
      if (value.continuation?.status === 'returned' || value.continuation?.delivery?.receipt) transitionGuard?.assertAuthority();
      else transitionGuard?.assertUnchanged();
      const lockApi = require('./forge-lock');
      // A private transport mutex must not change guarded owner/code metadata.
      const lockRoot = path.join(require('os').tmpdir(), 'forge-recovery-' + digest(path.resolve(options.stateFile)));
      fs.mkdirSync(path.join(lockRoot, '.gsd'), { recursive: true });
      let guard = lockApi.tryAcquireSync(lockRoot, 'state', { allowStaleRecovery: false });
      if (!guard) {
        const observed = lockApi.status(lockRoot, 'state').metadata;
        // TTL alone never proves a paused writer dead. Revalidate the exact
        // owner/generation and OS process before canonical stale-marker recovery.
        // Unknown/missing metadata or process access errors remain busy.
        if (!observed?.owner_token || !observed.generation
            || !Number.isSafeInteger(observed.holder_pid) || observed.holder_pid <= 0) fail('recovery-state-busy');
        let stoppedOwner = false;
        guard = lockApi.tryAcquireSync(lockRoot, 'state', { now: () => {
          const status = lockApi.status(lockRoot, 'state');
          // The canonical acquisition calls the clock again to create the
          // successor after successfully claiming/removing the stale marker.
          if (!status.held && stoppedOwner) return Date.now();
          const current = status.metadata;
          if (current?.owner_token !== observed.owner_token || current?.generation !== observed.generation
              || current?.holder_pid !== observed.holder_pid) fail('recovery-state-busy');
          try { process.kill(observed.holder_pid, 0); }
          catch (error) { if (error.code === 'ESRCH') { stoppedOwner = true; return Date.now(); } }
          fail('recovery-state-busy');
        } });
      }
      if (!guard) fail('recovery-state-busy');
      try {
        const observedState = expectedStateHash === null && !fs.existsSync(options.stateFile) ? null : digest(fs.readFileSync(options.stateFile));
        if (observedState !== expectedStateHash) fail('recovery-state-raced');
        if (!lockApi.assertOwned(guard)) fail('recovery-state-lock-lost');
        stateApi.saveRecovery(options.stateFile, value);
        expectedStateHash = digest(fs.readFileSync(options.stateFile));
      } finally { guard.release(); }
      preSpawn?.acceptPersist(value); transitionGuard?.acceptPersist(value);
    } });
  if (provedOriginal) {
    const recorded = session.inspect().attempts;
    const original = inspection.receipt;
    const reason = stopped ? 'review-fix-interrupted-stopped' : 'review-fix-interrupted-before-launch';
    if (!recorded.length) {
      if (session.inspect().reservations?.length) fail('review-fix-recovery-original-proof-unavailable');
      session.record({ failure_class: 'interrupted', reason_code: reason,
        layer: 'attempt-receipt', route: original.route, provider_called: provedOriginal.provider_called,
        caller_request_sha256: callerRequestHash(options.request), receipt: options.receiptFile,
        receipt_sha256: provedOriginal.receipt_sha256, result: options.request.resultFile, request_sha256: null, request_bytes: null,
        context_sha256: null, context_bytes: null, budgets: {}, duration_ms: null });
    } else if (recorded.length !== 1 || recorded[0].reason_code !== reason
        || recorded[0].receipt_sha256 !== provedOriginal.receipt_sha256 || recorded[0].receipt !== options.receiptFile
        || recorded[0].provider_called !== provedOriginal.provider_called || recorded[0].failure_class !== 'interrupted'
        || recorded[0].route_key !== routeKey(original.route) || digest(recorded[0].route) !== digest(original.route)) {
      fail('review-fix-recovery-original-proof-unavailable');
    }
    const previousQuestions = session.inspect().pending_questions;
    const originalQuestions = original.input_pending_questions || [];
    const questions = require('./forge-interaction').mergePendingQuestions(previousQuestions, originalQuestions);
    if (digest(questions) !== digest(previousQuestions)) session.questions(originalQuestions);
    state = session.inspect();
  }
  // Persist a v1 -> v2 migration now, under the same guarded persist, so the
  // reservation hash read later (reservedStateHash) is always post-migration.
  if (session.state_migration) session.snapshot();
  // A failed attempt whose owned process was not observed stopped deferred its
  // session removal here; the receipt/process inspection above now confirms it.
  const deferred = (state ? state.attempts : []).filter(row => row.session_cleanup_pending === true);
  const deferredCleanup = deferred.length ? cleanupSessions(deferred, options.sessionRemover || removeSession) : null;
  const tagMigration = value => session.state_migration ? { ...value, state_migration: session.state_migration } : value;
  // A handle on an unsupported unit/receipt is refused by name; the current path continues.
  const tagAbandonment = value => unsupportedAbandonment
    ? { ...value, abandonment: { status: 'not-applicable', reason_code: unsupportedAbandonment, provider_called: false } } : value;
  const tag = value => tagAbandonment(tagMigration({ ...value,
    ...(deferredCleanup ? { deferred_session_cleanup: deferredCleanup } : {}),
    ...(stopped ? { original_provider_called: 'unknown' } : {}) }));
  if (transitionGuard) { session.transition(transition.handle); inspection.roots_reconciled = true; }
  if (preSpawn) inspection.roots_reconciled = true;
  const abandonmentFlow = optIn && !unsupportedAbandonment
    ? createAbandonmentFlow({ options, request, inspection, session, clock: options.clock || Date.now }) : null;
  if (abandonmentFlow) {
    // Replaces the legacy reconcile: the abandonment's proved claimed reset reconciles the roots.
    const stop = await abandonmentFlow.prepare();
    if (stop) return tag(stop);
  }
  let resetDiagnostic = null;
  if (!stopped && !abandonmentFlow && !preSpawn && !transitionGuard && inspection.writer_possible !== false && !inspection.valid_saved_response && options.reconcile) {
    const reset = await options.reconcile(inspection.receipt);
    const contract = options.executionContract || inspection.receipt.execution?.execution_contract || inspection.receipt.recovery_baseline?.execution_contract;
    const declared = contract && require('./forge-code-roots').validateContract(contract, { revalidate: true }).code_roots;
    inspection.roots_reconciled = reset?.ok === true && !reset.pending_roots?.length && Array.isArray(declared)
      && declared.every(root => reset.roots?.some(row => row.root_id === root.id && row.reconciled === true));
    if (reset?.ok === false) {
      const diagnostic = safeResetDiagnostic(reset.reset_diagnostic);
      if (diagnostic && diagnostic.reason_code === reset.reason_code
          && declared?.some(root => root.id === diagnostic.root_id && root.vcs === 'svn')) resetDiagnostic = diagnostic;
    }
  }
  if (!abandonmentFlow && options.answers?.length) session.answer(options.answers);
  let correction;
  if (preSpawn) {
    if (options.correction || typeof options.validateEnvironmentalCorrection !== 'function') fail('recovery-environment-validator-required');
    const observed = await options.validateEnvironmentalCorrection(JSON.parse(JSON.stringify(preSpawn.challenge)));
    if (observed?.binding_sha256 !== digest(preSpawn.challenge) || observed.ok !== true
        || observed.repair !== 'bounded-held-lease-window' || !observed.evidence_reference
        || observed.offline_check?.passed !== true || !observed.offline_check.command
        || observed.offline_check.exit_code !== 0) fail('recovery-environment-repair-unproved');
    preSpawn.assertUnchanged();
    preSpawn.bindWindow(observed.lease_window);
    correction = Object.freeze({ kind: 'environment', failure_id: preSpawn.failure_id,
      request_sha256: state.attempts.at(-1).request_sha256, offline_validated: true, evidence_reference: observed.evidence_reference });
    environmentalRepairs.add(correction);
  }
  if (options.correction) {
    if (typeof options.validateCorrection !== 'function' || !options.request) fail('recovery-offline-validator-required');
    const previous = state.attempts.at(-1);
    // Final adapter arguments and caller inputs are different representations.
    // Compare inputs only with inputs; random thread ids/temp paths cannot
    // turn an unchanged caller request into an offline repair.
    if (!previous?.caller_request_sha256 || previous.caller_request_sha256 === callerRequestHash(options.request)) fail('recovery-correction-required');
    const observed = await options.validateCorrection(options.request);
    if (observed?.ok !== true) fail(observed?.reason_code || 'recovery-offline-validation-failed');
    const finalEvidence = require('./forge-attempt-telemetry').sanitizeFinal(observed.final_evidence);
    if (!finalEvidence || finalEvidence.request.status !== 'observed' || finalEvidence.context.status !== 'observed') fail('recovery-final-packaging-required');
    if (finalEvidence.request.sha256 === previous.request_sha256) fail('recovery-correction-required');
    correction = { request_sha256: finalEvidence.request.sha256,
      offline_validated: true, evidence_reference: observed.evidence_reference };
  }
  const reference = inspection.receipt.authorization_reference || state?.authorization_reference;
  let exception = options.exception;
  const binding = options.recoveryAuthorization;
  if (binding && reference && binding.reference !== reference) fail('recovery-authorization-reference-mismatch');
  const authorizedReference = binding ? bindRecoveryAuthorization(binding) : reference;
  const candidateSet = !inspection.valid_saved_response && (!correction || preSpawn)
    && !session.snapshot().pending_questions.some(q => q.status === 'pending')
    // Active cuts resume the same route: no candidate list or exception issued.
    && !sameSessionCut(state?.attempts.at(-1))
    // An input stop (S04/T02) never walks candidates: no list, no exception issued.
    && state?.attempts.at(-1)?.reason_code !== INPUT_REQUIRED_CODE
    && (state?.attempts.at(-1)?.service_failure_proven === true || exception || binding)
    ? resolveCandidates(transition?.resolution ? { ...transition.resolution.options, scope: request.scope, phase: request.phase }
      : options.resolverOptions, transitionGuard ? undefined : options.resolveDispatch, request) : undefined;
  if (binding && candidateSet) {
    const observed = candidateSets.get(candidateSet), saved = session.snapshot();
    const authority = binding.adapter.readStandingAuthorization(authorizedReference);
    const now = (options.clock || Date.now)();
    exception = binding.adapter.issueRecoveryException(authorizedReference, { unit: saved.unit, roots_sha256: saved.roots_sha256,
      purpose: saved.purpose, owner: request.contextRoot,
      roots: options.executionContract?.code_roots.map(root => root.path) || [request.cwd],
      request_identity_sha256: saved.request_identity_sha256, chain_sha256: observed.provenance.chain_sha256,
      expires_at: Math.min(now + 3600000, authority.expires_at ?? Infinity),
      routes: observed.routes.map(routeKey), gates_preserved: true });
    session.authorization(authorizedReference);
  }
  preSpawn?.assertUnchanged();
  const nextInput = { inspection, candidateSet, correction, exception, transition: transition?.handle,
    validateInvocation: options.validateInvocation };
  // A stopped native preparation may be impossible in this checkout even with
  // a valid caller payload. Prove the current gate refusal directly before
  // walking the original list under its live exception. This does not relabel
  // the original failure or grant permission to invoke a writer.
  if (options.checkNativePreparationGuard && exception && candidateSet && !correction
      && request.scope === 'standalone-task' && inspection.phase === 'failed' && !inspection.valid_saved_response
      && inspection.writer_possible === false && inspection.receipt.route?.worker_mode === 'native'
      && inspection.receipt.failure?.reason_code === 'native-readonly-guard-unavailable'
      && inspection.receipt.failure.provider_called === false
      && session.snapshot().attempts.at(-1)?.receipt
      && require('./forge-code-roots').key(fs.realpathSync.native(session.snapshot().attempts.at(-1).receipt))
        === require('./forge-code-roots').key(fs.realpathSync.native(options.receiptFile))) {
    const codeRoots = options.executionContract?.code_roots || [{ id: 'primary', path: request.cwd }];
    const guard = require('./forge-native-readonly-guard').captureBaseline({
      mode: 'code-only', owner: request.contextRoot, codeRoots,
    });
    if (!guard.ok && guard.reason === 'native-readonly-guard-unavailable') unavailableNativePreparation.add(nextInput);
  }
  if (closed) provedReviewFixPrelaunch.add(nextInput);
  if (stopped) provedReviewFixStopped.add(nextInput);
  // Abandonment → read-only controller admission of a successor in the same begin.
  if (abandonmentFlow?.abandoned()) {
    const admission = abandonmentFlow.admit();
    if (admission.stop) return tag(admission.stop);
    if (inspection.receipt?.phase === 'started') provedInterruptedReceipts.set(nextInput, path.resolve(options.receiptFile));
  }
  let internalDecision;
  try {
    internalDecision = options.resumeReservation
      ? await session.resumeReservation({ ...nextInput, reservation_sha256: options.resumeReservation.sha256 })
      : await session.next(nextInput);
  } catch (error) {
    if (resetDiagnostic && error.code === 'recovery-writer-reconciliation-required') error.reset_diagnostic = resetDiagnostic;
    throw error;
  }
  // The raw session ref stays inside this function and the invoke callback; the
  // returned decision (and the CLI output) carries only its digest and metadata.
  const resumeSession = internalDecision.resume?.session;
  const decision = internalDecision.resume
    ? { ...internalDecision, resume: { session_sha256: internalDecision.resume.session_sha256,
      resumed_from: internalDecision.resume.resumed_from } }
    : internalDecision;
  if (decision.action === 'replay' && savedWriter) await transitions.assertWriterObservation(savedWriter).refresh();
  if (decision.action === 'replay') {
    if (typeof options.replay !== 'function') fail('recovery-replay-required');
    if (abandonmentFlow) {
      // Replay first; a retained output the current publisher refuses is never abandoned.
      let replayed;
      try { replayed = await options.replay(inspection.receipt); }
      catch (error) { return tag(await abandonmentFlow.replayRefused(error)); }
      return tag({ ...decision, result: replayed, inspection: { ...inspection, receipt: undefined } });
    }
    return tag({ ...decision, result: await options.replay(inspection.receipt), inspection: { ...inspection, receipt: undefined } });
  }
  if (decision.action === 'stop' && SESSION_TERMINAL_STOPS.includes(decision.reason_code)) {
    return tag({ ...decision, session_cleanup: cleanupSessions(session.inspect().attempts, options.sessionRemover || removeSession) });
  }
  // DS5: e.g. a single-candidate chain whose destination already failed stops at
  // recovery-candidates-exhausted; the abandonment stays recorded. A proved
  // host interruption can retry the only destination once.
  if (decision.action !== 'invoke') return tag(abandonmentFlow?.abandoned() ? { ...decision, abandonment: abandonmentFlow.summary() } : decision);
  // session persistence changes the recovery file itself; validate the original
  // bytes immediately before reservation, then bind the newly saved state too.
  preSpawn?.assertUnchanged();
  if (abandonmentFlow?.abandoned()) {
    // Live T04 admission (custody origin, writer, roots, authority, baseline) right before the reservation.
    const admitted = await abandonmentFlow.admitSuccessor(decision);
    if (admitted.stop) return tag(admitted.stop);
    decision.abandonment = admitted.abandonment;
  }
  const successorDispatch = decision.abandonment?.successor_admission?.dispatch_id;
  // The real Sidecar adapter owns an admission gate before it can write a
  // started receipt. Reserve inside that gate so a refused window leaves the
  // same admitted successor available with no new reservation to reconcile.
  const deferReservation = !!successorDispatch && decision.route.worker_mode === 'sidecar'
    && options.deferSidecarSuccessorReservation === true && typeof options.invoke === 'function';
  const reserve = (requestHash = correction?.request_sha256 || (abandonmentFlow
    ? session.inspect().attempts.at(-1)?.request_sha256 ?? null : state.attempts.at(-1).request_sha256)) =>
    session.reserve(decision, requestHash,
      !!(preSpawn || transitionGuard) && options.externalNativeHandoff === true && decision.route.worker_mode === 'native');
  let stoppedSuccessor;
  if (stopped && typeof options.invoke !== 'function') fail('review-fix-recovery-adapter-required');
  if (!options.resumeReservation && !deferReservation) {
    assertLegacyReviewFix?.();
    verifyPrelaunch?.();
    if (provedOriginal) {
      const reserveWithAuthority = () => {
        if (binding) binding.adapter.readStandingAuthorization(authorizedReference);
        if (!exceptionFor(exception, session.inspect(), (options.clock || Date.now)()).routes.includes(routeKey(decision.route))) {
          fail('recovery-exception-invalid');
        }
        return reserve();
      };
      if (stopped) {
        stoppedSuccessor = stoppedApi.reserveStopped(options.reviewFixStopped, originalAuthority,
          options.receiptFile, options.stateFile, decision.route, reserveWithAuthority);
        decision.reservation_sha256 = stoppedSuccessor.reservation_sha256;
      } else {
        decision.reservation_sha256 = prelaunchApi.reserveClosed(options.reviewFixPrelaunch, originalAuthority,
          options.receiptFile, options.stateFile, decision.route, reserveWithAuthority);
      }
    } else {
      const saved = transitionGuard ? transitionGuard.withLock(reserve) : reserve();
      decision.reservation_sha256 = digest(saved.reservations.at(-1));
    }
  }
  if (typeof options.invoke !== 'function' && (preSpawn || transitionGuard) && options.externalNativeHandoff === true
      && !options.resumeReservation && decision.route.worker_mode === 'native') return tag({
    action: 'reattest-native-handoff', reservation_sha256: decision.reservation_sha256, provider_called: false });
  if (typeof options.invoke !== 'function') return tag({ ...decision, action: 'invoke-native',
    ...((preSpawn || transitionGuard) ? { assertReady: transitionGuard ? () => transitionGuard.withLock(() => {}) : preSpawn.assertUnchanged } : {}), inspection: { ...inspection, receipt: undefined } });
  // The invocation budget is the tier safety ceiling (ceilingFromRoute) for a
  // sidecar route, never a remainder of a cumulative clock. Native authorization
  // validity is returned separately, never as a sidecar wait.
  preSpawn?.assertUnchanged();
  let reservedStateHash = deferReservation ? expectedStateHash : digest(fs.readFileSync(options.stateFile));
  const reservedRequestHash = callerRequestHash(options.request);
  const reservedRouteHash = provedOriginal ? digest(decision.route) : null;
  const checkAuthority = beforeWrite => {
    if (reservedRouteHash && digest(decision.route) !== reservedRouteHash) fail('review-fix-recovery-competing-attempt');
    verifyPrelaunch?.();
    verifyStopped?.(beforeWrite);
    const live = inspectReceipt(options.receiptFile, { processProbe, request: options.request });
    if (callerRequestHash(options.request) !== reservedRequestHash
        || live.process_stopped !== true || live.receipt_sha256 !== inspection.receipt_sha256
        || digest(require('fs').readFileSync(options.stateFile)) !== reservedStateHash) fail('recovery-process-receipt-inspection-changed');
    if (binding) binding.adapter.readStandingAuthorization(authorizedReference);
    if (exception) exceptionFor(exception, session.inspect(), (options.clock || Date.now)());
    transitionGuard?.assertAuthority();
  };
  const assertAuthority = () => checkAuthority(false);
  const assertReady = Object.assign(() => {
    checkAuthority(true);
    assertLegacyReviewFix?.();
    if (transitionGuard) transitionGuard.withLock(() => {});
    else preSpawn?.assertUnchanged();
  }, { assertAuthority,
    ...(decision.continuation && session.inspect().continuation?.packaging_reason === 'uninvoked-native-file-repackage' ? { repackageManifest(journalFile) {
      assertReady();
      const fs = require('fs');
      if (!journalFile || fs.existsSync(journalFile)) fail('native-repackage-fresh-journal-required');
      validateStateTarget(journalFile, options.request, options.executionContract);
      const evidence = transitionGuard?.repackage || transitionGuard?.preparedRepackage;
      if (!evidence) fail('recovery-continuation-changed');
      return structuredClone(evidence.manifest);
    } } : {}),
    ...(decision.continuation ? { consumeInvocation(invocation, delivery) {
      assertReady();
      transitionGuard.withLock(() => session.consumeContinuation(invocation, decision.reservation_sha256, delivery));
      (transitionGuard.repackage || transitionGuard.preparedRepackage)?.consumed();
      reservedStateHash = expectedStateHash;
    }, invocationReturned() {
      assertAuthority(); session.returnContinuation(); reservedStateHash = expectedStateHash;
    }, persistDeliveryReceipt(receipt) {
      assertAuthority(); session.saveDeliveryReceipt(receipt); reservedStateHash = expectedStateHash;
    } } : {}),
    ...(transitionGuard ? { appendOwnerEvent: line => transitionGuard.appendOwnerEvent(line) } : {}) });
  if (stopped) {
    let entered = false;
    assertReady.enter = () => {
      try {
        if (entered) fail('review-fix-recovery-already-entered');
        assertReady();
        entered = true;
      } catch (error) {
        error.provider_called = false;
        throw error;
      }
    };
  }
  const successorRouteHash = deferReservation ? digest(decision.route) : null;
  let successorRequestHash;
  const startSuccessor = !deferReservation ? undefined : (successor, writeStarted) => {
    const activity = require('./forge-protected-owner-activity');
    activity.assertPreflightAdmission();
    const owner = activity.currentScope();
    if (!owner?.withSuccessorStart) fail('recovery-successor-owner-window-required');
    return owner.withSuccessorStart(successor, () => {
      if (decision.reservation_sha256) fail('recovery-reservation-consumed');
      if (successor.dispatchId !== successorDispatch || digest(decision.route) !== successorRouteHash
          || routeKey(successor.route) !== routeKey(decision.route)
          || path.resolve(successor.recoveryStateFile) !== path.resolve(options.stateFile)
          || digest(successor.execution_contract) !== digest(options.executionContract)
          || digest(successor.claim) !== digest(originalAuthority.claim)) fail('recovery-successor-dispatch-invalid');
      assertReady();
      if (!exceptionFor(exception, session.inspect(), (options.clock || Date.now)()).routes.includes(routeKey(decision.route))) {
        fail('recovery-exception-invalid');
      }
      abandonmentFlow.assertSuccessor(successorDispatch);
      const admission = abandonmentFlow.admit();
      if (admission.stop) fail(admission.stop.reason_code);
      const files = require('./forge-unit-sidecar').artifactAttemptFiles(successor);
      for (const file of [files.resultFile, files.receiptFile, `${files.resultFile}.returned.json`]) {
        try { fs.lstatSync(file); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        fail('recovery-successor-receipt-present');
      }
      successorRequestHash = callerRequestHash(successor);
      const saved = reserve(successorRequestHash);
      decision.reservation_sha256 = digest(saved.reservations.at(-1));
      reservedStateHash = expectedStateHash;
      return writeStarted();
    });
  };
  const assertSuccessorReserved = !deferReservation ? undefined : successor => {
    const owner = require('./forge-protected-owner-activity').currentScope();
    if (!owner?.assertSuccessorWindow) fail('recovery-successor-owner-window-required');
    owner.assertSuccessorWindow(successor);
    if (!decision.reservation_sha256 || !successorRequestHash) fail('recovery-reservation-required');
    if (callerRequestHash(successor) !== successorRequestHash) fail('recovery-successor-dispatch-invalid');
    assertReady();
  };
  const invoke = () => {
    if (successorDispatch) abandonmentFlow.assertSuccessor(successorDispatch);
    return options.invoke(decision.route, decision.invocation, decision.sidecar_ceiling,
      assertReady, decision.reservation_sha256,
      decision.resume ? { ...decision.resume, session: resumeSession } : undefined,
      ...(successorDispatch ? [{ dispatch_id: successorDispatch,
        ...(startSuccessor ? { start: startSuccessor, assertReserved: assertSuccessorReserved } : {}) }]
        : stoppedSuccessor ? [{ dispatch_id: stoppedSuccessor.dispatch_id }] : []));
  };
  // The adapter repeats assertReady at the actual native callback. Do not hold
  // the publication mutex while awaiting a provider or its publication.
  transitionGuard?.withLock(() => {});
  let result;
  try { result = await invoke(); }
  catch (error) {
    // The previous process is confirmed stopped and a resume refused before spawn
    // started nothing: the preserved session is orphaned, so remove it canonically.
    if (decision.resume && error?.provider_called === false && RESUME_PRE_SPAWN_REFUSALS.includes(error.code)) {
      return tag({ action: 'stop', reason_code: 'budget-exceeded-resume-refused', refusal: error.code, provider_called: false,
        session_cleanup: cleanupSessions(session.inspect().attempts, options.sessionRemover || removeSession) });
    }
    throw error;
  }
  if (deferReservation && !decision.reservation_sha256) fail('recovery-reservation-required');
  // Phase one exposes only a durable reservation, never executable arguments.
  // The next phase must rebuild and validate them under fresh live authority.
  if ((preSpawn || transitionGuard) && options.externalNativeHandoff === true && !options.resumeReservation
      && decision.route.worker_mode === 'native') return tag({
    action: 'reattest-native-handoff', reservation_sha256: decision.reservation_sha256,
    provider_called: false, result,
  });
  return tag({ ...decision, result });
}
// Removes every distinct session recorded in the attempts. Idempotent (absent
// targets are ok); reports counts only, never the raw session id.
function cleanupSessions(attempts, remover) {
  const refs = new Map();
  for (const row of attempts) if (validSessionRef(row.session)) refs.set(digest(row.session), row.session);
  let removed = 0, refused = 0;
  for (const ref of refs.values()) {
    let report;
    try { report = remover(JSON.parse(JSON.stringify(ref))); } catch { report = null; }
    if (report?.ok === true) removed++; else refused++;
  }
  return { ok: refused === 0, removed_count: removed, refused_count: refused };
}
function validateStateTarget(file, request, contract) {
  const validate = require('./forge-xllm').validateResultFileTarget;
  const roots = contract ? require('./forge-code-roots').validateContract(contract, { revalidate: true }) : null;
  const boundaries = roots ? [roots.owner, ...roots.code_roots.map(root => root.path)]
    : [request?.contextRoot, request?.cwd].filter(Boolean);
  if (!boundaries.length) fail('recovery-workspace-required');
  for (const root of boundaries) validate(file, root);
}
async function cli(argv) {
  const fs = require('fs');
  if (argv[0] === '--inspect' && argv[1] && argv[2]) {
    const state = require('./forge-xllm-state').loadRecovery(argv[1]);
    const inspected = inspectReceipt(argv[2]);
    // Read-only: a v1 file is reported as-is, never migrated here.
    return { state, schema_version: state.schema_version, budget: RECOVERY_BUDGET, inspection: { ...inspected, receipt: undefined } };
  }
  if (['--preparation', '--unit'].includes(argv[0]) && argv[1]) {
    const input = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
    const recovery = { stateFile: input.state_file, receiptFile: input.receipt_file, answers: input.answers, correction: input.correction };
    return argv[0] === '--preparation' ? require('./forge-task-preparation').recoverStandaloneTask(input.request, recovery)
      : require('./forge-unit-sidecar').recoverUnitSidecar(input.request, recovery);
  }
  fail('usage: forge-attempt-recovery.js --inspect <state.json> <receipt.json> | --preparation <request.json>');
}
module.exports = { RECOVERY_STATE_MAX_BYTES, canonicalRequest, callerRequestHash, bindRecoveryAuthorization, bindLinkedRequest, inspectTerminalRequest,
  createArchivedRequestInspector, revalidateArchivedInspection, createRecovery, migrateState, resolveCandidates, createAuthority, exceptionFor, requestIdentity, validateState, validateStateTarget, routeKey, safeDiagnostic, inspectReceipt, captureFailure, recoverAttempt, cli,
  INPUT_REQUIRED_CODE, INBOUND_INPUT_METHODS, ANSWERED_CONTINUATION_STOP };
if (require.main === module) cli(process.argv.slice(2)).then(value => process.stdout.write(JSON.stringify(value) + '\n')).catch(error => {
  const diagnostic = error.code === 'recovery-writer-reconciliation-required' ? safeResetDiagnostic(error.reset_diagnostic) : null;
  process.stderr.write(JSON.stringify({ reason_code: error.code || 'recovery-command-failed',
    ...(diagnostic ? { reset_diagnostic: diagnostic } : {}) }) + '\n'); process.exitCode = 2;
});
