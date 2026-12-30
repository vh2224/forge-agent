#!/usr/bin/env node
'use strict';

/*
 * forge-unit-controller
 * ---------------------
 * Provider-neutral workflow coordinator for Forge units.  Provider adapters
 * may call this module, but no provider command, home, credential store, or
 * conversational context participates in a workflow decision.
 *
 * Durability model:
 *   intent -> result -> event -> pending boundary -> STATE -> release lease
 *          -> ready boundary -> commit
 *
 * Each publication is a complete temp+rename replacement.  The transaction
 * record advances only after a publication is durable.  Repeating any phase
 * is safe because every artifact is keyed by the same idempotency key.  A
 * crash can therefore leave an older transaction phase than the artifact it
 * describes; resume replays that phase and observes the identical artifact.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const forgeLock = require('./forge-lock.js');
const forgeState = require('./forge-state.js');
const forgeRuns = require('./forge-runs.js'); // Canonical run registry is intentionally re-exported as a dependency.
const forgePrefs = require('./forge-prefs.js');
const forgeRuntime = require('./forge-runtime.js');
const forgeIds = require('./forge-ids.js');
const forgeLease = require('./forge-unit-lease.js');
const forgeStatus = require('./forge-status.js');
// Inert import: the selection module loads only core modules until it is called.
const timeSelection = require('./forge-milestone-time-selection.js');

const PROTOCOL_VERSION = '1.0.0';
const BOUNDARY_KINDS = Object.freeze(['completed', 'paused', 'failed-persisted', 'expired-safe']);
const ACTIONS = Object.freeze(['begin', 'running', 'persist-result', 'complete', 'pause', 'fail', 'expired-safe']);
const PHASES = Object.freeze([
  'intent', 'result-published', 'event-published', 'boundary-pending',
  'state-published', 'lease-release-pending', 'lease-released', 'boundary-ready', 'committed',
]);
// Admission refusals of enrolled milestones (S02): a unit outside the selection
// state, the scoped task DAG of a milestone with an active contract, and an active
// contract whose required slice review gate is disabled.
const TIME_ADMISSION_CODES = Object.freeze(['time-unit-not-admitted', 'time-task-dependency-pending',
  'time-task-dependency-unknown', 'time-task-dependency-cycle', 'time-task-identity-ambiguous', 'time-roadmap-selection-missing',
  'time-review-disabled-incompatible', 'time-review-mode-unknown']);
const REASON_CODES = Object.freeze([
  'selected', 'no-next-unit', 'prefs-invalid', 'transaction-pending', 'owner-resume-file-lock-cleanup-required',
  'lease-required', 'lease-owner-mismatch', 'transition-committed',
  'already-committed', 'handoff-ready', 'boundary-missing', 'unit-incomplete', 'decomposition-verification-required',
  'boundary-not-transferable', 'lease-active', 'invalid-request',
  ...require('./forge-milestone-time-admission').TIME_REASON_CODES,
  ...timeSelection.TIME_OPTION_REASON_CODES, ...timeSelection.TIME_OPTION_RESUME_CODES, ...TIME_ADMISSION_CODES,
]);
const ROADMAP_TIME_BLOCKS = Object.freeze({ nonconformant: 'time-roadmap-nonconformant',
  'allocation-pending': 'time-allocation-pending', 'scope-unallocated': 'time-scope-unallocated' });
const TASK_DAG_BLOCKS = Object.freeze({ unknown: 'time-task-dependency-unknown', cycle: 'time-task-dependency-cycle',
  ambiguous: 'time-task-identity-ambiguous', unallocated: 'time-scope-unallocated' });

function own(value, key) { return Object.prototype.hasOwnProperty.call(value || {}, key); }
function nowOf(options) { return options && typeof options.now === 'function' ? options.now() : Date.now(); }
function iso(value) { return new Date(value).toISOString(); }
function sha(value) {
  const input = typeof value === 'string' ? value : stableStringify(value);
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}
function encode(value) {
  return Buffer.from(String(value), 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const key of Object.keys(value).sort()) output[key] = stable(value[key]);
  return output;
}
function stableStringify(value) { return JSON.stringify(stable(value)); }
function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }

class ControllerError extends Error {
  constructor(code, message, details) {
    super(`forge-unit-controller (${code}): ${message}`);
    this.name = 'ControllerError';
    this.code = code;
    if (details) this.details = details;
  }
}

function opaque(value, label, required) {
  if ((value === undefined || value === null || value === '') && !required) return null;
  if (typeof value !== 'string' || value.trim() === '' || value.length > 2048 || value.includes('\u0000')) {
    throw new ControllerError('invalid-request', `${label} inválido`);
  }
  return value.normalize('NFC').trim();
}
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ControllerError('invalid-request', `${label} deve ser objeto`);
  }
  return value;
}
function assertAction(value) {
  const action = opaque(value, 'action', true);
  if (!ACTIONS.includes(action)) throw new ControllerError('invalid-request', `action desconhecida: ${action}`);
  return action;
}
function assertJsonSafe(value, label, seen) {
  const visited = seen || new Set();
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw new ControllerError('invalid-request', `${label} não é JSON seguro`);
  }
  if (!value || typeof value !== 'object') return;
  if (visited.has(value)) throw new ControllerError('invalid-request', `${label} contém ciclo`);
  visited.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (/owner_token|credential|password|access_token|refresh_token|conversation|transcript/i.test(key)) {
      throw new ControllerError('invalid-request', `${label} contém campo proibido: ${key}`);
    }
    assertJsonSafe(child, `${label}.${key}`, visited);
  }
  visited.delete(value);
}
function fail(options, name) {
  if (options && typeof options.failpoint === 'function' && options.failpoint(name)) {
    const error = new Error(`forge-unit-controller: failpoint ${name}`);
    error.code = 'CONTROLLER_FAILPOINT';
    throw error;
  }
}

function rootDir(cwd) { return path.join(cwd, '.gsd', 'forge'); }
function transactionDir(cwd) { return path.join(rootDir(cwd), 'transactions'); }
function resultDir(cwd) { return path.join(rootDir(cwd), 'results'); }
function boundaryDir(cwd) { return path.join(rootDir(cwd), 'boundaries'); }
function eventsFile(cwd, milestone) {
  return milestone
    ? path.join(cwd, '.gsd', 'milestones', milestone, `${milestone}-events.jsonl`)
    : path.join(rootDir(cwd), 'events.jsonl');
}
function transactionFile(cwd, key) { return preferredRecordFile(cwd, 'transaction', key); }
function resultFile(cwd, key) { return preferredRecordFile(cwd, 'result', key); }
function boundaryFile(cwd, unit) { return preferredRecordFile(cwd, 'boundary', forgeLease.normalizeUnitKey(unit)); }

function recordPaths(cwd, kind, key) {
  const dir = kind === 'transaction' ? transactionDir(cwd) : kind === 'result' ? resultDir(cwd) : boundaryDir(cwd);
  const file = path.join(dir, `${kind}-v1-${sha(key)}.json`);
  const legacy = `${encode(key)}.json`;
  return [file, ...(legacy.length <= 255 ? [path.join(path.dirname(file), legacy)] : [])];
}
// The same candidate list used by lookupRecord, saveRecord and readJson.
function recordCandidatePaths(cwd, kind, key) {
  if (!['transaction', 'result'].includes(kind) || typeof cwd !== 'string' || !cwd.trim()
      || typeof key !== 'string' || !key.trim()) throw new ControllerError('invalid-request', 'candidatos exigem diretório, chave e tipo transaction/result válidos');
  return Object.freeze([...recordPaths(cwd, kind, key)]);
}
function preferredRecordFile(cwd, kind, key) {
  const paths = recordPaths(cwd, kind, key);
  // Path selection must not read publications: diagnostic callers may locate
  // a path before deciding whether that publication is in their scope.
  return paths.find(file => fs.existsSync(file)) || paths[0];
}
// Optional original workflow identity. Only beginSerial consumes the loop's
// in-process option; remaining_steps is a changing budget, never identity.
function workflowProjection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype
      || Reflect.ownKeys(value).some(key => typeof key !== 'string'
        || !['mode', 'workflow_id', 'remaining_steps', 'step_count', 'max_steps'].includes(key))
      || Object.values(Object.getOwnPropertyDescriptors(value)).some(d => !own(d, 'value'))
      || !['auto', 'task', 'step'].includes(value.mode)
      || typeof value.workflow_id !== 'string' || !value.workflow_id.trim() || value.workflow_id.includes('\u0000')
      || ['remaining_steps', 'step_count', 'max_steps'].some(key => own(value, key)
        && (!Number.isSafeInteger(value[key]) || value[key] < 0))) {
    throw new ControllerError('invalid-request', 'invalid original workflow context');
  }
  return { workflow_id: value.workflow_id, mode: value.mode };
}
function workflowBinding(transaction, workflow) {
  return { schema_version: 1, ...workflow, begin_key: transaction.idempotency_key,
    unit_key: transaction.unit.key, milestone: transaction.milestone,
    slice: transaction.after.state.active_slice && transaction.after.state.active_slice !== '\u2014'
      ? transaction.after.state.active_slice : null, host_runtime: transaction.host_runtime,
    owner_digest: transaction.owner_digest, lease_generation: transaction.lease_generation };
}
function assertWorkflowBinding(transaction) {
  const present = own(transaction, 'workflow_binding');
  const eventPresent = own(transaction.event, 'workflow_binding_sha256');
  if (!present && !eventPresent) return; // immutable legacy record, not bridge authority
  const binding = transaction.workflow_binding;
  let projected;
  try { projected = workflowProjection(binding && { mode: binding.mode, workflow_id: binding.workflow_id }); } catch {}
  if (!present || !eventPresent || transaction.action !== 'begin' || !projected
      || !binding || typeof binding !== 'object' || Array.isArray(binding)
      || Object.getPrototypeOf(binding) !== Object.prototype
      || stableStringify(Object.keys(binding).sort()) !== stableStringify(Object.keys(workflowBinding(transaction, projected)).sort())
      || stableStringify(binding) !== stableStringify(workflowBinding(transaction, projected))
      || transaction.event.workflow_binding_sha256 !== sha(binding)) {
    throw new ControllerError('record-conflict', 'original workflow binding diverges from begin/event');
  }
}

function validateRecord(record, kind, key, options) {
  const identity = kind === 'boundary' ? record.unit : record.idempotency_key;
  if (identity !== key) throw new ControllerError('record-conflict', `identidade divergente em ${kind}`);
  if (kind === 'transaction' && !(options && options.identityOnly)) {
    let unitKey;
    try { unitKey = forgeLease.normalizeUnitKey(record.unit); } catch { /* reported as record-conflict below */ }
    if (!unitKey || record.unit.key !== unitKey ||
        !record.before || !record.after || sha(record.before.state) !== record.before.state_checksum ||
        sha(record.after.state) !== record.after.state_checksum ||
        !record.event || record.event.idempotency_key !== key || record.event.unit !== record.unit.key ||
        record.event.milestone !== record.milestone ||
        (record.result && (record.result.idempotency_key !== key || record.result.unit !== record.unit.key || record.result.milestone !== record.milestone)) ||
        (record.boundary && (sha(record.result) !== record.boundary.result_checksum || sha(record.event) !== record.boundary.event_checksum))) {
      throw new ControllerError('record-conflict', 'checksum/identidade da transação inválido');
    }
    assertWorkflowBinding(record);
    if (own(record, 'interruption_reentry') || own(record.event, 'interruption_reentry_sha256')) {
      const pin = record.interruption_reentry;
      if (record.action !== 'begin' || record.unit.type !== 'execute-task' || !/^[a-f0-9]{64}$/.test(pin?.terminal_sha256 || '')
          || pin.actor?.host_runtime !== record.host_runtime || !/^[a-f0-9]{64}$/.test(pin.actor.session_sha256 || '')
          || record.event.interruption_reentry_sha256 !== interruptionReentryChecksum(pin, record)) {
        throw new ControllerError('record-conflict', 'interruption reentry marker differs from begin/event');
      }
    }
    // Issue 343 U0d: a stored plan_generation enrollment belongs to exactly the plan-slice
    // begin that carries it; its digest is recomposed from its own fields. The completion
    // evidence lives inside result, so the result checksum above already covers it.
    if (own(record, 'plan_generation') && (record.action !== 'begin' || record.unit.type !== 'plan-slice'
        || !planValidation().planGenerationIntegrity(record.plan_generation, { begin_key: key, lease_generation: record.lease_generation,
          owner_digest: record.owner_digest, milestone: record.milestone, slice: record.unit.id }))) {
      throw new ControllerError('record-conflict', 'enrollment plan_generation diverge da transação');
    }
    // Issue 343 U1: a stored batch binding belongs to exactly the execute-task member begin of
    // its manifest; the begin key is derived from that binding (forge-execution-batch).
    if (own(record, 'batch') && (record.action !== 'begin' || !executionBatch().validBinding(record.batch, key, record.unit))) {
      throw new ControllerError('record-conflict', 'vínculo de batch diverge da transação');
    }
  }
  return record;
}
function lookupRecord(cwd, kind, key, options) {
  let found = null;
  const paths = recordPaths(cwd, kind, key);
  let legacyAnchor = null;
  for (const file of paths) {
    const record = readRecordJson(file);
    if (!record) continue;
    validateRecord(record, kind, key, options);
    if (found && stableStringify(found) !== stableStringify(record)) {
      if (!legacyAnchor || legacyAnchor !== sha(record)) throw new ControllerError('record-conflict', `registros novo/legado divergem em ${kind}`);
    } else if (!found) found = record;
    if (file === paths[0]) legacyAnchor = JSON.parse(fs.readFileSync(file, 'utf8')).storage_legacy_checksum || null;
  }
  return found;
}
function saveRecord(cwd, kind, key, record, options) {
  lookupRecord(cwd, kind, key); // refuse collisions before replacing any record
  const paths = recordPaths(cwd, kind, key);
  const existing = paths.filter(file => fs.existsSync(file));
  // With two accepted copies publish only the modern one atomically. Bind the
  // untouched legacy bytes so interruption never creates ambiguous authority,
  // while unrelated legacy changes still fail closed on the next read.
  if (existing.length === 2) {
    writeAtomic(paths[0], record, false, { ...options, legacyRecordChecksum: sha(readRecordJson(paths[1])) });
  } else writeAtomic(existing[0] || paths[0], record, false, options);
}
function discoverRecords(cwd, kind) {
  const dir = kind === 'transaction' ? transactionDir(cwd) : resultDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const records = new Map();
  for (const name of fs.readdirSync(dir).filter(item => item.endsWith('.json')).sort()) {
    const record = readRecordJson(path.join(dir, name));
    if (!record || typeof record.idempotency_key !== 'string' ||
        !recordPaths(cwd, kind, record.idempotency_key).includes(path.join(dir, name))) throw new ControllerError('record-conflict', `endereço/identidade inválido: ${name}`);
    records.set(record.idempotency_key, lookupRecord(cwd, kind, record.idempotency_key));
  }
  return [...records.values()];
}

// Exercise the actual filesystem, rather than assuming MAX_PATH applies to all
// Windows runtimes. Probes are exclusive, empty and removed before acquisition.
function preflightPaths(cwd, key, unit, milestone) {
  const leaseFile = forgeLease.leaseFile(cwd, unit);
  const lockDir = path.join(cwd, '.gsd', '.locks');
  // Probe an equally deep private directory, never a reserved mutex name.
  const mutexProbeDir = path.join(lockDir, `.probe-${crypto.randomUUID()}${'x'.repeat(16)}`);
  const files = [transactionFile(cwd, key), resultFile(cwd, key), boundaryFile(cwd, unit),
    leaseFile, path.join(path.dirname(leaseFile), `.${path.basename(leaseFile)}.${process.pid}.${crypto.randomUUID()}.tmp`),
    eventsFile(cwd, milestone), path.join(mutexProbeDir, `metadata.json.${process.pid}.${crypto.randomUUID()}.tmp`)];
  for (const file of files) {
    if (path.resolve(file).split(/[\\/]/).some(component => (process.platform === 'win32' ? component.length : Buffer.byteLength(component)) > 255)) {
      throw new ControllerError('path-component-limit', 'componente do caminho excede o limite suportado');
    }
    const probe = path.join(path.dirname(file), `.probe-${crypto.randomUUID()}${'x'.repeat(Math.max(0, path.basename(file).length - 43))}`);
    let created = false; let directoryCreated = false; let failure;
    try {
      if (path.dirname(file) === mutexProbeDir) {
        fs.mkdirSync(lockDir, { recursive: true });
        fs.mkdirSync(mutexProbeDir); directoryCreated = true;
      } else fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(probe, '', { flag: 'wx' });
      created = true;
    } catch (error) {
      failure = new ControllerError(error.code === 'ENAMETOOLONG' || error.code === 'ENOENT' ? 'path-total-unsupported' : 'path-capability-unknown',
        'viabilidade do caminho não estabelecida antes da lease', { cause: error.code, path: file });
      throw failure;
    } finally {
      try {
        if (created) fs.unlinkSync(probe);
        if (directoryCreated) fs.rmdirSync(mutexProbeDir);
      } catch (error) {
        const diagnostic = { code: error.code, path: probe };
        if (failure) failure.cleanup = diagnostic;
        else throw new ControllerError('temporary-cleanup-failed', 'cleanup do probe próprio falhou', diagnostic);
      }
    }
  }
}

const STARTED_SIDECAR_STAGING = Symbol('started-sidecar-publication-staging');
function stagedControllerDirectory(directory, optional = false) {
  let stat;
  try { stat = fs.lstatSync(directory); }
  catch (cause) { if (optional && cause.code === 'ENOENT') return null; throw cause; }
  const roots = require('./forge-code-roots');
  if (!stat.isDirectory() || stat.isSymbolicLink() || roots.key(fs.realpathSync.native(directory)) !== roots.key(directory)) {
    throw new ControllerError('owner-interruption-staging-path-invalid', 'publication requires a physical directory');
  }
  return stat;
}
function stagedControllerTarget(owner, file) {
  const relative = path.relative(owner, file), parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts[0] !== '.gsd' || parts.length < 3 || parts.includes('..')) {
    throw new ControllerError('owner-interruption-staging-path-invalid', 'publication target is outside the owner');
  }
  // The known controller targets can lack their immediate directory. All
  // higher directories already belong to this live owner and milestone.
  let parent = owner, stat = stagedControllerDirectory(parent);
  for (const part of parts.slice(0, -2)) {
    parent = path.join(parent, part);
    stat = stagedControllerDirectory(parent);
  }
  parent = path.dirname(file);
  const present = stagedControllerDirectory(parent, true);
  if (present) stat = present;
  let existing;
  if (present) {
    try { existing = fs.lstatSync(file); }
    catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
    if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) {
      throw new ControllerError('owner-interruption-staging-path-invalid', 'publication target is not a regular file');
    }
  }
  return { dev: stat.dev, parentPresent: Boolean(present), destination: present ? file : parent,
    identity: sha([stat.dev, stat.ino, existing
      ? [existing.dev, existing.ino, existing.size, existing.mtimeMs, existing.ctimeMs] : null]) };
}
function prepareControllerStaging(staging, file) {
  staging.assertAuthority();
  if (!staging.targets.has(file)) throw new ControllerError('owner-interruption-staging-path-invalid', 'unknown publication target');
  const target = stagedControllerTarget(staging.owner, file);
  const volumeMismatch = () => new ControllerError('owner-interruption-staging-volume-mismatch', 'publication staging and target require the same volume');
  if (stagedControllerDirectory(staging.control).dev !== target.dev) throw volumeMismatch();
  let directory = staging.control;
  for (const name of ['retained-controller-staging', staging.operation]) {
    directory = path.join(directory, name);
    if (!stagedControllerDirectory(directory, true)) fs.mkdirSync(directory, { mode: 0o700 });
    if (stagedControllerDirectory(directory).dev !== target.dev) throw volumeMismatch();
  }
  const name = `.atomic-${crypto.randomUUID()}`;
  const container = target.parentPresent ? null : path.join(directory, name + '.dir');
  if (container) fs.mkdirSync(container, { mode: 0o700 });
  const temporary = container ? path.join(container, path.basename(file)) : path.join(directory, name + '.tmp');
  return {
    temporary, container, source: container || temporary, destination: target.destination,
    assertReady(content) {
      staging.assertAuthority();
      const current = stagedControllerTarget(staging.owner, file);
      if (current.destination !== target.destination || current.identity !== target.identity) {
        throw new ControllerError('owner-interruption-staging-path-invalid', 'publication target changed during staging');
      }
      const staged = readStartedSidecarStagingFile(temporary, content);
      if (staged.dev !== current.dev) throw volumeMismatch();
      if (container) {
        stagedControllerDirectory(container);
        const files = fs.readdirSync(container);
        if (files.length !== 1 || files[0] !== path.basename(file)) {
          throw new ControllerError('owner-interruption-staging-path-invalid', 'publication staging has unexpected files');
        }
      }
    },
  };
}
function readStartedSidecarStagingFile(file, content) {
  const visible = fs.lstatSync(file);
  if (!visible.isFile() || visible.isSymbolicLink() || visible.nlink !== 1) {
    throw new ControllerError('owner-interruption-staging-path-invalid', 'publication staging is not a regular file');
  }
  const bytes = Buffer.from(content);
  const read = require('./forge-autonomy-sources').readBoundedStableFile(file, bytes.length);
  if (read.error || read.stat.nlink !== 1 || read.stat.dev !== visible.dev || read.stat.ino !== visible.ino
      || !read.buffer.equals(bytes)) {
    throw new ControllerError('owner-interruption-staging-path-invalid', 'publication staging bytes changed');
  }
  return read.stat;
}
function writeAtomic(file, value, raw, options, requireNew = false) {
  const staging = options?.[STARTED_SIDECAR_STAGING];
  if (!staging) fs.mkdirSync(path.dirname(file), { recursive: true });
  const stored = { ...value, ...(options?.legacyRecordChecksum ? { storage_legacy_checksum: options.legacyRecordChecksum } : {}) };
  const content = raw ? String(value) : `${JSON.stringify({ ...stored, storage_checksum: sha(stored) }, null, 2)}\n`;
  const prepared = staging ? prepareControllerStaging(staging, file) : null;
  const temporary = prepared?.temporary || path.join(path.dirname(file), `.atomic-${crypto.randomUUID()}.tmp`);
  let created = false, published = false; let failure;
  try {
    fail(options, 'before-write');
    const descriptor = fs.openSync(temporary, 'wx', requireNew ? 0o600 : 0o666); created = true;
    try {
      fs.writeFileSync(descriptor, content, 'utf8');
      if (staging || requireNew) fs.fsyncSync(descriptor);
    } finally { fs.closeSync(descriptor); }
    fail(options, 'after-write-before-rename');
    prepared?.assertReady(content);
    if (requireNew && fs.lstatSync(file, { throwIfNoEntry: false })) {
      throw new ControllerError('record-conflict', 'legacy recovery record already exists');
    }
    fs.renameSync(prepared?.source || temporary, prepared?.destination || file); created = false; published = true;
    fail(options, 'after-rename');
  } catch (error) { failure = error; throw error; }
  finally {
    if (created) {
      try { fs.unlinkSync(temporary); }
      catch (error) {
        const diagnostic = { code: error.code, path: temporary };
        if (failure) failure.cleanup = diagnostic;
        else throw new ControllerError('temporary-cleanup-failed', 'cleanup do temporário próprio falhou', diagnostic);
      }
    }
    if (prepared?.container && !published) {
      try { fs.rmdirSync(prepared.container); }
      catch (error) {
        if (error.code !== 'ENOENT' && !failure) {
          throw new ControllerError('temporary-cleanup-failed', 'cannot remove private publication staging directory', { code: error.code });
        }
      }
    }
  }
}
function readJson(file) {
  const record = readRecordJson(file);
  if (!record) return null;
  const dir = path.dirname(path.resolve(file));
  const kind = { transactions: 'transaction', results: 'result', boundaries: 'boundary' }[path.basename(dir)];
  if (kind && path.basename(path.dirname(dir)) === 'forge' && path.basename(path.dirname(path.dirname(dir))) === '.gsd') {
    const cwd = path.resolve(dir, '../../..');
    const key = kind === 'boundary' ? record.unit : record.idempotency_key;
    if (typeof key !== 'string' || !recordPaths(cwd, kind, key).includes(path.resolve(file))) {
      throw new ControllerError('record-conflict', 'endereço/identidade do registro inválido');
    }
    // Observers can inspect incomplete records, but never divergent copies.
    return lookupRecord(cwd, kind, key, { identityOnly: true });
  }
  return record;
}
function readRecordJson(file) {
  if (!fs.existsSync(file)) return null;
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('registro deve ser objeto');
    if (own(record, 'storage_checksum')) {
      const checksum = record.storage_checksum; delete record.storage_checksum;
      if (checksum !== sha(record)) throw new ControllerError('record-conflict', `checksum divergente: ${file}`);
    }
    delete record.storage_legacy_checksum;
    return record;
  }
  catch (error) {
    if (error instanceof ControllerError) throw error;
    throw new ControllerError('invalid-request', `registro JSON inválido: ${file}`, { cause: error.message });
  }
}
const ownerActivityLocks = new Map();
function withMutex(cwd, name, fn, publicationMutex) {
  // One existing acquisition budget covers fence first, then controller mutex.
  // 80 attempts and 79*300ms is the previous controller's backoff upper bound.
  const budget = { remaining_attempts: 80, deadline_ms: Date.now() + 79 * 300 };
  return require('./forge-owner-transport-window').withMutation(cwd,
    (_guard, sharedBudget) => withMutexInsideOwnerWindow(cwd, name, fn, sharedBudget, publicationMutex), budget);
}
function withMutexInsideOwnerWindow(cwd, name, fn, acquisitionBudget, publicationMutex) {
  const handle = publicationMutex ? forgeLock.acquirePublicationMutexSync(cwd, name, publicationMutex, { ttlMs: 10_000 })
    : forgeLock.acquireProcessSync(cwd, name, { retries: 80, ttlMs: 10_000, ...(acquisitionBudget ? { acquisitionBudget } : {}) });
  const ownerBoundary = name === 'unit-controller-transactions', key = path.resolve(cwd);
  if (ownerBoundary) ownerActivityLocks.set(key, handle);
  try { return fn(handle); }
  finally { if (ownerBoundary) ownerActivityLocks.delete(key); handle.release(); }
}

function noOwnerLeases(cwd, repairScope) {
    const directory = path.join(cwd, '.gsd', 'forge', 'leases'); let handle;
    try {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      handle = fs.opendirSync(directory);
      let entry, seen = false;
      while ((entry = handle.readSync()) !== null) {
        if (seen || !repairScope?.repair_generation || !entry.isFile()
            || entry.name !== path.basename(forgeLease.leaseFile(cwd, repairScope.unit))) return false;
        if(fs.lstatSync(path.join(directory,entry.name)).nlink!==1)return false;
        const read = forgeLease.readLease(path.join(directory,entry.name));
        const begin = lookupRecord(cwd,'transaction',repairScope.begin_key);
        if (read.corrupt || !forgeLease.validRecord(read.record,repairScope.unit) || !begin || begin.phase !== 'committed'
            || begin.action !== 'begin' || begin.unit?.key !== repairScope.unit || begin.milestone !== repairScope.milestone
            || read.record.generation !== repairScope.repair_generation || begin.lease_generation !== read.record.generation
            || ownerDigest(read.record.owner_token) !== repairScope.repair_owner_digest || begin.owner_digest !== repairScope.repair_owner_digest
            || read.record.host_runtime !== repairScope.host_runtime || begin.host_runtime !== repairScope.host_runtime) return false;
        seen = true;
      }
      return true;
    } catch (error) { return error.code === 'ENOENT' && !handle; }
    finally { if (handle) handle.closeSync(); }
}

// The owner resume caller shares the controller's real publication fence and
// exact fail-closed lease census. No raw mutex capability escapes this seam.
function withOwnerBoundary(cwd, callback, options) {
  resolvePrefs(cwd, options);
  if (typeof callback !== 'function') throw new ControllerError('invalid-request', 'owner boundary callback required');
  const typed = options?.startedSidecarObservation && require('./forge-interrupted-sidecar-recovery')
    .publicationMutexAuthority(options.startedSidecarObservation, cwd);
  return withMutex(cwd, 'unit-controller-transactions', () => callback({ noLeases: scope => noOwnerLeases(cwd,scope) }), typed);
}

function recordOwnerBoundaryActivity(cwd, runId, hostRuntime) {
  // The calling controller holds the real transaction mutex. Canonical new
  // begins cannot race this census, and registry writers share their own fence.
  const held = ownerActivityLocks.get(path.resolve(cwd));
  if (!held || !forgeLock.assertOwned(held) || hostRuntime !== 'codex') return false;
  const observed = forgeRuns.observeHostSession(hostRuntime);
  if (!observed) return false;
  const noLeases = () => noOwnerLeases(cwd);
  // Any lease/debris/unknown state suppresses activity recording; age never
  // authorizes a write. In particular, no native protected window is changed.
  if (!noLeases()) return false;
  return forgeRuns.withRegistryFence(cwd, guard => {
    if (!noLeases()) return false;
    const selected = forgeRuns.resolveBySessionOwner(cwd, observed);
    if (!selected || selected.id !== runId) return false;
    return forgeRuns.bumpOwnedHeartbeat(cwd, runId, observed, undefined, guard).updated;
  });
}

function resolvePrefs(cwd, options) {
  const resolver = options && typeof options.prefsReader === 'function' ? options.prefsReader : forgePrefs.readPrefs;
  const resolved = resolver(cwd);
  if (!resolved || resolved.ok !== true) {
    const errors = resolved && Array.isArray(resolved.errors) ? resolved.errors : [];
    throw new ControllerError('prefs-invalid', 'preferências inválidas; nenhuma mutação foi iniciada', { errors });
  }
  return resolved;
}
function getPath(value, parts) {
  let current = value;
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !own(current, part)) return undefined;
    current = current[part];
  }
  return current;
}
function preferenceBoolean(prefs, candidates, fallback) {
  for (const candidate of candidates) {
    const value = getPath(prefs, candidate.split('.'));
    if (typeof value === 'boolean') return value;
  }
  return fallback;
}

// Selection is pure once the state and artifact inventory are supplied.  The
// ordered cases mirror the documented lifecycle, while roadmap/task parsing is
// delegated to forge-status instead of copied into this controller.
function selectNextUnit(input) {
  const data = object(input, 'selection input');
  const current = data.state || null;
  const inventory = data.inventory || {};
  const prefs = data.prefs || {};
  if (!current || !current.milestone) return { ok: false, reason: 'no-next-unit', done: true };
  const milestone = current.milestone;
  const targetSlice = data.target_slice;
  if (targetSlice !== undefined && (typeof targetSlice !== 'string' || !/^S\d+$/.test(targetSlice))) {
    return { ok: false, reason: 'target-slice-invalid', done: false, milestone };
  }
  // time_options exists only for an enrolled/selected milestone (S02). Without it
  // every branch below is the unchanged legacy order.
  const timeOptions = own(inventory, 'time_options') ? inventory.time_options : null;
  const timeBlock = reason => ({ ok: false, reason, done: false, milestone, time_options: timeOptions });
  // Enrollment refuses an existing ROADMAP, so one without an attested choice was written afterwards: never legacy.
  if (timeOptions?.status === 'roadmap-preexisting') return timeBlock('time-roadmap-selection-missing');
  if (!inventory.roadmap_exists) {
    if (timeOptions?.status === 'estimate-required') {
      return selected('estimate-milestone', milestone, milestone, current, null, { key_suffix: timeOptions.key_suffix });
    }
    if (timeOptions?.status === 'options-invalid') return timeBlock('time-options-invalid');
    if (timeOptions && timeOptions.status !== 'decided') return timeBlock('time-option-pending');
    return selected('plan-milestone', milestone, milestone, current);
  }
  if (timeOptions?.status === 'options-invalid') return timeBlock('time-options-invalid');
  if (timeOptions && ROADMAP_TIME_BLOCKS[timeOptions.roadmap?.status]) return timeBlock(ROADMAP_TIME_BLOCKS[timeOptions.roadmap.status]);
  const skipDiscuss = preferenceBoolean(prefs, ['skip_discuss', 'workflow.skip_discuss', 'planning.skip_discuss', 'skip.discuss'], false);
  const skipResearch = preferenceBoolean(prefs, ['skip_research', 'workflow.skip_research', 'planning.skip_research', 'skip.research'], false);
  const skipSliceResearch = preferenceBoolean(prefs, ['skip_slice_research', 'workflow.skip_research', 'planning.skip_research', 'skip.research'], false);
  if (!inventory.context_exists && !skipDiscuss) return selected('discuss-milestone', milestone, milestone, current);
  if (!inventory.research_exists && !skipResearch) return selected('research-milestone', milestone, milestone, current);
  const slices = Array.isArray(inventory.slices) ? inventory.slices : [];
  const activeSlice = inventory.active_slice || current.active_slice;
  // A scoped selection limits candidates without changing any completion or
  // dependency facts. Each candidate follows the normal selection and begin.
  const pending = slices.filter(item => !item.checked && (targetSlice === undefined || item.id === targetSlice));
  const ordered = [...pending.filter(item => item.id === activeSlice), ...pending.filter(item => item.id !== activeSlice)];
  const blocked = [];
  for (const slice of ordered) {
    const reasons = [];
    if (inventory.dependency_validation === true) {
      if (slice.dependency_status !== 'valid') reasons.push(`dependencies-${slice.dependency_status || 'missing'}`, ...(slice.dependency_errors || []));
      for (const id of slice.dependencies || []) if (!slices.find(other => other.id === id && other.checked)) reasons.push(`dependency-pending:${id}`);
    }
    if ((inventory.deferred_slices || []).includes(slice.id)) reasons.push('failure-deferred');
    if (reasons.length) { blocked.push({ slice: slice.id, reasons }); continue; }
    if (!slice.research_exists && !skipSliceResearch) return selected('research-slice', slice.id, milestone, current, slice.id);
    if (!slice.plan_exists) return selected('plan-slice', slice.id, milestone, current, slice.id);
    const tasks = admissibleTasks(slice, inventory);
    if (tasks.status === 'decomposition') return { ok: false, reason: 'decomposition-verification-required', done: false, milestone,
      slice: slice.id, decomposition: { parent_tasks: tasks.parents, required: 'all-child-completions-and-original-parent-contract-verification' } };
    if (tasks.status === 'blocked') {
      return { ...timeBlock(TASK_DAG_BLOCKS[tasks.dag.status] || 'time-task-dependency-unknown'), slice: slice.id, task_dag: tasks.dag };
    }
    if (tasks.ready.length) {
      const task = tasks.ready[0], verification = task.decomposition_verification;
      return selected('execute-task', task.id, milestone, current, slice.id, verification
        ? { decomposition_verification: verification, key_suffix: 'decompose-verify-' + (verification.correction_sha256 ?? verification.admission_sha256) } : undefined);
    }
    if (tasks.status === 'dag' && tasks.pending.length) return { ...timeBlock('time-task-dependency-pending'), slice: slice.id, task_dag: tasks.dag };
    if (!slice.summary_exists) return selected('complete-slice', slice.id, milestone, current, slice.id);
  }
  if (targetSlice !== undefined && !blocked.length) {
    return { ok: false, reason: 'target-slice-unavailable', done: false, milestone };
  }
  if (pending.length) return { ok: false, reason: 'units-blocked', done: false, milestone, blocked };
  if (!inventory.milestone_complete) return selected('complete-milestone', milestone, milestone, current);
  return { ok: false, reason: 'no-next-unit', done: true, milestone };
}
// The admissible pending tasks of one slice, in canonical S-plan order: selectNextUnit picks
// the first, the batch decision (issue 343 U1) enumerates the rest through this same function.
// Opt-in milestone with an active contract: the scoped task DAG, not the checklist order,
// decides which unchecked task is admissible; otherwise every unchecked task keeps its order.
function admissibleTasks(slice, inventory) {
  const pending = (slice.tasks || []).filter(item => !item.checked && item.decomposed !== true);
  const containers = (slice.tasks || []).filter(item => item.decomposed === true && item.decomposition_verified !== true), eligible = pending.filter(item => !item.decomposition_blocked);
  const verification = containers.find(item => item.decomposition_verification);
  if (verification) return { status: 'checklist', pending, ready: [verification], dag: null };
  // A container is never a completed task. Children can run; independent work
  // can continue; dependent work and slice close require real aggregate proof.
  if (containers.length && !eligible.length) return { status: 'decomposition', pending, ready: [], dag: null, parents: containers.map(item => item.id) };
  if (inventory.task_dag !== true) return { status: 'checklist', pending, ready: eligible, dag: null };
  const dag = slice.task_dag || { status: 'unknown', reasons: ['task-dag-missing'], tasks: [] };
  if (pending.length && dag.status !== 'valid') return { status: 'blocked', pending, ready: [], dag };
  const proven = new Set(dag.tasks.filter(item => item.completion === 'proven').map(item => item.id));
  const ready = eligible.filter(item => {
    const row = dag.tasks.find(candidate => candidate.id === item.id);
    return (row?.depends || []).every(id => proven.has(id)) && (row?.barrier || []).length === 0;
  });
  return { status: 'dag', pending, ready, dag };
}
function selected(type, id, milestone, state, slice, extra) {
  const unit = forgeRuntime.normalizeUnit({ type, id, state: 'queued' });
  return {
    ok: true,
    reason: 'selected',
    milestone,
    slice: slice || null,
    unit: { type: unit.type, id: unit.id, key: forgeLease.normalizeUnitKey(unit) },
    state_checksum: sha(logicalState(state)),
    ...(extra || {}),
  };
}

function firstExisting(dir, predicate) {
  if (!fs.existsSync(dir)) return null;
  return fs.readdirSync(dir).sort().find(predicate) || null;
}
function discoverInventory(cwd, milestone, current, options) {
  const milestoneDir = path.join(cwd, '.gsd', 'milestones', milestone);
  const roadmapName = firstExisting(milestoneDir, name => name.endsWith('-ROADMAP.md'));
  const roadmapFile = roadmapName ? path.join(milestoneDir, roadmapName) : null;
  const roadmap = roadmapFile ? forgeStatus.parseRoadmap(fs.readFileSync(roadmapFile, 'utf8')) : { slices: [] };
  const slices = roadmap.slices.map(entry => {
    const dir = path.join(milestoneDir, 'slices', entry.id);
    const plan = path.join(dir, `${entry.id}-PLAN.md`);
    const research = path.join(dir, `${entry.id}-RESEARCH.md`);
    const summary = path.join(dir, `${entry.id}-SUMMARY.md`);
    return {
      ...entry,
      plan_exists: fs.existsSync(plan),
      research_exists: fs.existsSync(research),
      summary_exists: fs.existsSync(summary),
      tasks: fs.existsSync(plan) ? (() => {
        let records;
        const decompositions = require('./forge-plan-validation').admittedDecompositions(cwd, { milestone, slice: entry.id }, {
          legacyCorrectionPlanMatches: (mutation, planSha) => legacyCorrectionPlanMatches(
            cwd, mutation, planSha, records ??= discoverRecords(cwd, 'transaction')),
        });
        if (decompositions.length) records ??= discoverRecords(cwd, 'transaction');
        const states = new Map(decompositions.map(mutation => [mutation.parent_task_id, decompositionProgress(cwd, mutation, records)]));
        const parents = new Set(states.keys());
        return forgeStatus.parsePlanTasks(fs.readFileSync(plan, 'utf8')).map(task => {
          if (parents.has(task.id)) {
            const progress = states.get(task.id);
            return { ...task, decomposed: true, decomposition_verified: progress.verified,
              ...(progress.verification ? { decomposition_verification: progress.verification } : {}) };
          }
          if (!parents.size) return task;
          const read = readTaskPlan(cwd, milestone, entry.id, task.id), declared = read.status === 'valid' && dependsOf(read.frontmatter);
          return declared?.depends.some(id => parents.has(id) && !states.get(id).verified) ? { ...task, decomposition_blocked: true } : task;
        });
      })() : [],
    };
  });
  const roadmapComplete = slices.length > 0 && slices.every(item => item.checked);
  // M###-SUMMARY.md is cumulative (each complete-slice appends to it), so it
  // proves nothing about the milestone close. Proof is the controller's own
  // committed complete-milestone transition, the ledger fragment written by
  // complete-milestone, or a global LEDGER.md heading (`## <id>` or the
  // pre-fragment `## <id> — <title>` form). The ledger write is non-critical
  // in the completer, so the transition keeps a failed write from re-selecting
  // complete-milestone forever.
  const ledgerFragment = path.join(cwd, '.gsd', 'ledger', `${milestone}.md`);
  const ledgerGlobal = path.join(cwd, '.gsd', 'LEDGER.md');
  const ledgerHeading = new RegExp(`^## ${milestone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s+—.*)?\\s*$`, 'm');
  const closeUnit = `complete-milestone/${milestone}`;
  const closeCommitted = () => {
    const file = eventsFile(cwd, milestone);
    if (!fs.existsSync(file)) return false;
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).some(line => {
      if (!line.includes(closeUnit)) return false;
      try {
        const event = JSON.parse(line);
        return event.event === 'unit-transition' && event.action === 'complete'
          && event.unit === closeUnit && event.outcome === 'succeeded';
      } catch { return false; }
    });
  };
  const milestoneClosed = fs.existsSync(ledgerFragment)
    || (fs.existsSync(ledgerGlobal) && ledgerHeading.test(fs.readFileSync(ledgerGlobal, 'utf8')))
    || closeCommitted();
  const inventory = {
    roadmap_exists: !!roadmapFile,
    context_exists: !!firstExisting(milestoneDir, name => name.endsWith('-CONTEXT.md')),
    research_exists: !!firstExisting(milestoneDir, name => name.endsWith('-RESEARCH.md')),
    active_slice: current.active_slice && current.active_slice !== '—' ? current.active_slice : null,
    slices,
    dependency_validation: true,
    milestone_complete: roadmapComplete && milestoneClosed,
  };
  // Without enrollment or selection readSelectionState is null and the inventory
  // keeps exactly its legacy keys.
  const timeOptions = readTimeOptions(cwd, milestone, options);
  if (timeOptions !== null) {
    inventory.time_options = timeOptions;
    if (taskDagApplies(timeOptions)) {
      inventory.task_dag = true;
      const records = discoverRecords(cwd, 'transaction');
      for (const slice of slices) if (slice.plan_exists) slice.task_dag = taskDag(cwd, milestone, slice.id, slice.tasks, records, nowOf(options));
    }
  }
  return inventory;
}

// --- S02: owner selection state and the scoped task DAG -------------------------
// The real owner state is read here and in the mutating guard; caller JSON,
// an injected inventory or a loop snapshot never supplies it.
function readTimeOptions(cwd, milestone, options) {
  const code = options && options.timeOptionsCode;
  return timeSelection.readSelectionState(cwd, milestone, code ? { code } : {});
}
function taskDagApplies(state) { return state?.status === 'decided' && !!state.contract; }
function assertCompletableSlice(cwd, milestone, unit, completedAt, resumedPublication, options) {
  if (unit.type !== 'complete-slice' || (!resumedPublication && !taskDagApplies(readTimeOptions(cwd, milestone, options)))) return;
  const proof = require('./forge-milestone-time-clock').readSliceDeliveryForCompletion({
    cwd, milestone, slice: unit.id, completedAt, legacyOnly: !resumedPublication,
  });
  if (proof.status === 'proven' || (!resumedPublication && proof.status === 'not-applicable')) return;
  const code = resumedPublication ? 'execution-resume-delivery-required' : 'execution-delivery-required';
  throw new ControllerError(code, 'canonical slice delivery is unproven', {
    delivery: { status: 'unproven', reason: proof.reason || 'slice-delivery-unproven' },
  });
}
function taskPlanFile(cwd, milestone, slice, task) {
  return path.join(cwd, '.gsd', 'milestones', milestone, 'slices', slice, 'tasks', task, `${task}-PLAN.md`);
}
// A predecessor is complete only with the controller's own committed completion
// of that exact milestone/slice/task scope plus a verified historical delivery.
// A checked box or a SUMMARY file alone proves nothing.
function scopedCompletion(cwd, milestone, slice, task, records) {
  const unitKey = `execute-task/${task}`;
  let events = null, completedAt = null;
  // Unreadable or divergent records never prove a predecessor (fail closed).
  try {
    return records.some(record => isCompletion(record) && deliveryProven(cwd, milestone, slice, task, completedAt));
  } catch { return false; }
  // The completion is bound to its begin by durable lineage (milestone, unit, owner
  // digest, host and lease generation), never by the caller's key spelling.
  function sameLineage(left, right) {
    return left.milestone === milestone && right.milestone === milestone && left.unit?.key === unitKey && right.unit?.key === unitKey
      && typeof left.owner_digest === 'string' && left.owner_digest === right.owner_digest
      && left.host_runtime === right.host_runtime && typeof left.lease_generation === 'string' && left.lease_generation === right.lease_generation;
  }
  // The published event without its stream sequence must be exactly the committed transaction's event.
  function published(transaction) {
    const event = events.find(item => item.idempotency_key === transaction.idempotency_key);
    if (!event || !Number.isSafeInteger(event.sequence) || event.sequence < 1) return null;
    const content = { ...event }; delete content.sequence;
    return sha(content) === sha(transaction.event) ? event : null;
  }
  function isCompletion(tx) {
    if (tx.action !== 'complete' || tx.phase !== 'committed' || tx.milestone !== milestone || tx.unit?.key !== unitKey
      || tx.result?.status !== 'succeeded' || tx.boundary?.kind !== 'completed' || tx.boundary.handoff_ready !== true
      || typeof tx.idempotency_key !== 'string') return false;
    // Foreign, absent or ambiguous lineage never proves anything.
    const begins = records.filter(item => item.action === 'begin' && item.phase === 'committed' && sameLineage(item, tx)
      && item.after?.state?.active_slice === slice);
    const completions = records.filter(item => item.action === 'complete' && item.phase === 'committed' && item.result?.status === 'succeeded' && sameLineage(item, tx));
    if (begins.length !== 1 || completions.length !== 1) return false;
    events = events || readEvents(eventsFile(cwd, milestone));
    // Both ends symmetrically: the begin and the completion events are the committed ones, in order.
    const event = published(tx), beginEvent = published(begins[0]);
    if (!event || !beginEvent || !(beginEvent.sequence < event.sequence)) return false;
    if (beginEvent.event !== 'unit-began' || beginEvent.action !== 'begin' || event.outcome !== 'succeeded') return false;
    completedAt = event.ts;
    return true;
  }
}
// Historical proof through the clock's canonical capture validator: the input, the exact plan,
// the captured envelopes and their recorded workspace/roots, bounded by the committed completion.
// Today's source is never rerun or compared, so a completed task stays proven across later changes.
function deliveryProven(cwd, milestone, slice, task, completedAt) {
  try {
    return require('./forge-milestone-time-clock').readHistoricalTaskDelivery({ cwd, milestone, slice, task, completedAt }).status === 'proven';
  } catch { return false; }
}
// One bounded stable TaskPlan body per task. Every component from the physical owner .gsd down to
// the plan must be a real directory/file (no symlink or junction), so a foreign linked plan never
// supplies dependencies or bindings. The expected real path is rebuilt from the owner, never taken
// from the file's own resolution. The read itself is the shared owner collector's single-plan read
// (forge-plan-validation readOwnerTaskPlan, issue 343 U0d): the same walk, bound and fatal UTF-8
// decode the plan admission uses, with this guard's status/reason vocabulary unchanged.
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/, LOCAL_TASK_ID = /^T\d+(?:\.\d+)?$/;
function readTaskPlan(cwd, milestone, slice, task) {
  if (typeof task !== 'string' || !LOCAL_TASK_ID.test(task) || ![milestone, slice].every(item => typeof item === 'string' && SAFE_SEGMENT.test(item))) return { status: 'invalid', reason: 'path-invalid' };
  const read = planValidation().readOwnerTaskPlan(cwd, { milestone, slice, task });
  if (read.status !== 'ok') return read;
  // The collector keeps a leading BOM in the text; this guard's frontmatter never began with one.
  const text = read.content.replace(/^﻿/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return { status: 'valid', frontmatter: match ? match[1].replace(/\r\n/g, '\n') : null };
}
// The complete present `depends` declaration is read by the one structural decoder
// (forge-must-haves decodeDeclarationList, issue 343 U0a) through this guard's own fixed
// temporal projection (U0a-r1), never an option: a missing declaration and a YAML-null value
// (`depends:` followed by no list) are a root; whole-line and quote-aware inline comments are
// transparent, so every declared dependency is kept; a leading or interior blank gap, a scalar,
// multiline scalar, broken/mixed/unindented block, stray indented continuation, empty item,
// non-string item or repeated key is malformed (null).
function dependsOf(frontmatter) {
  const decoded = require('./forge-must-haves').decodeDeclarationList(frontmatter, 'depends');
  if (decoded.status === 'absent' || decoded.status === 'empty') return { depends: [] };
  if (decoded.status !== 'valid' || decoded.diagnostics.length || decoded.items.some(item => typeof item !== 'string')) return null;
  return { depends: [...decoded.items] };
}
// Dependencies come from the real task plans of one slice; IDs are scoped to
// that milestone/slice, so the same task ID elsewhere never satisfies them.
function taskDag(cwd, milestone, slice, tasks, records, now) {
  const ids = (tasks || []).map(item => item.id);
  if (new Set(ids).size !== ids.length) return { status: 'ambiguous', reasons: ['task-id-duplicate'], tasks: [] };
  const rows = [], plans = new Map();
  for (const id of ids) {
    const plan = readTaskPlan(cwd, milestone, slice, id);
    if (plan.status === 'invalid') return { status: 'unknown', reasons: [`task-plan-${plan.reason}:${id}`], tasks: [] };
    if (plan.status !== 'valid' || plan.frontmatter === null) return { status: 'unknown', reasons: [`task-plan-missing:${id}`], tasks: [] };
    plans.set(id, plan);
    const declared = dependsOf(plan.frontmatter);
    if (!declared) return { status: 'unknown', reasons: [`dependency-malformed:${id}`], tasks: [] };
    const depends = [...new Set(declared.depends)];
    const unknown = depends.find(dependency => !ids.includes(dependency));
    if (unknown) return { status: 'unknown', reasons: [`dependency-unknown:${id}:${unknown}`], tasks: [] };
    rows.push({ id, depends });
  }
  const visiting = new Set(), done = new Set();
  const cyclic = id => {
    if (done.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    const found = rows.find(row => row.id === id).depends.some(cyclic);
    visiting.delete(id); done.add(id);
    return found;
  };
  const cycle = rows.find(row => cyclic(row.id));
  if (cycle) return { status: 'cycle', reasons: [`dependency-cycle:${cycle.id}`], tasks: [] };
  const bound = bindTasks(cwd, milestone, slice, rows, records, now, plans);
  if (bound.status !== 'valid') return { status: bound.status, reasons: bound.reasons, tasks: [] };
  return { status: 'valid', reasons: [], tasks: rows.map(row => ({ ...row, barrier: bound.barrier,
    completion: scopedCompletion(cwd, milestone, slice, row.id, records) ? 'proven' : 'unproven' })) };
}
// --- Task-to-selected-node binding (opt-in contract milestones only) --------------
// Each owner-published TaskPlan of a planned slice declares three root scalars naming the
// exact selected options digest, position and ONE currently allocated node or authorized
// refinement part. The allocation, selected edges and slice DAG are re-read from the owner
// through selection.taskBindingContext; local `depends` keeps its local TaskID meaning.
const BINDING_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/, BINDING_HASH = /^[a-f0-9]{64}$/;
function taskBindingOf(plan) {
  try {
    if (plan.status === 'invalid') return { status: 'invalid', reason: plan.reason === 'link' ? 'binding-link' : `binding-plan-${plan.reason}` };
    if (plan.status !== 'valid') return { status: 'invalid', reason: 'binding-unreadable' };
    if (plan.frontmatter === null) return { status: 'absent', reason: 'binding-missing' };
    const lines = plan.frontmatter.split(/\r?\n/), values = {};
    let present = 0;
    for (const [key, pattern] of [['time_options_sha256', BINDING_HASH], ['time_position_id', BINDING_ID], ['time_node', BINDING_ID]]) {
      const declared = lines.filter(line => line.startsWith(key) && /^[ \t]*:/.test(line.slice(key.length)));
      if (!declared.length) continue;
      present++;
      const raw = declared[0].slice(declared[0].indexOf(':') + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      if (declared.length > 1 || !pattern.test(raw)) return { status: 'invalid', reason: `binding-malformed:${key}` };
      values[key] = raw;
    }
    if (!present) return { status: 'absent', reason: 'binding-missing' };
    if (present !== 3) return { status: 'invalid', reason: 'binding-incomplete' };
    return { status: 'valid', options_sha256: values.time_options_sha256, position_id: values.time_position_id, node: values.time_node };
  } catch { return { status: 'invalid', reason: 'binding-unreadable' }; }
}
function bindTasks(cwd, milestone, slice, rows, records, now, plans) {
  const context = timeSelection.taskBindingContext(cwd, milestone, { sliceId: slice });
  if (context.status === 'absent') return { status: 'valid', barrier: [] };
  if (context.status !== 'ready') return { status: 'unknown', reasons: [`binding-context-${context.status}:${context.reason}`] };
  const unallocated = reason => ({ status: 'unallocated', reasons: [reason] });
  const unknown = reason => ({ status: 'unknown', reasons: [reason] });
  const matches = read => read.status === 'valid' && read.options_sha256 === context.options_sha256 && read.position_id === context.position_id;
  const own = new Set(context.allocated.map(item => item.id)), nodeOf = new Map();
  for (const row of rows) {
    const read = taskBindingOf(plans.get(row.id));
    if (read.status !== 'valid') return unallocated(`${read.reason}:${row.id}`);
    if (!matches(read)) return unallocated(`binding-foreign:${row.id}`);
    if (!own.has(read.node)) return unallocated(`binding-node-unallocated:${row.id}:${read.node}`);
    nodeOf.set(row.id, read.node);
  }
  const covered = new Set(nodeOf.values()), uncovered = [...own].sort().find(id => !covered.has(id));
  if (uncovered) return unallocated(`allocation-uncovered:${uncovered}`);
  const dependsOf = new Map(rows.map(row => [row.id, row.depends]));
  const reaches = (from, to, seen = new Set()) => dependsOf.get(from).some(next => next === to || (!seen.has(next) && seen.add(next) && reaches(next, to, seen)));
  const tasksOf = id => rows.filter(row => nodeOf.get(row.id) === id).map(row => row.id);
  const cross = [];
  for (const edge of context.edges) for (const from of edge.dependent.filter(item => item.slice === slice)) for (const to of edge.prerequisite) {
    if (to.slice === null) continue; // lifecycle rows (preparation/integration/review) keep their owner gates
    if (to.slice !== slice) {
      if (!context.prerequisite_slices.includes(to.slice)) return unknown(`edge-slice-unreachable:${edge.from}>${edge.to}:${to.slice}`);
      cross.push({ edge, to });
      continue;
    }
    for (const dependent of tasksOf(from.id)) for (const prerequisite of tasksOf(to.id)) {
      if (!reaches(dependent, prerequisite)) return unknown(`edge-unrealized:${edge.from}>${edge.to}:${dependent}:${prerequisite}`);
    }
  }
  // Barriers: every task of the validated prerequisite slice closure needs scoped completion plus
  // historical delivery and the slice its own canonical closure; unrelated future slices are never blocked.
  const milestoneDir = path.join(cwd, '.gsd', 'milestones', milestone);
  const barrier = [];
  for (const prerequisite of context.prerequisite_slices) {
    const dir = path.join(milestoneDir, 'slices', prerequisite), plan = path.join(dir, `${prerequisite}-PLAN.md`);
    const tasks = fs.existsSync(plan) ? forgeStatus.parsePlanTasks(fs.readFileSync(plan, 'utf8')) : [];
    if (!tasks.length) { barrier.push({ slice: prerequisite, task: null, reason: 'slice-unplanned' }); continue; }
    if (new Set(tasks.map(item => item.id)).size !== tasks.length) return unknown(`task-id-duplicate:${prerequisite}`);
    const closure = sliceClosure(cwd, milestone, prerequisite, now);
    if (closure) barrier.push({ slice: prerequisite, task: null, reason: closure.reason, proof: closure.proof });
    for (const task of tasks) if (!scopedCompletion(cwd, milestone, prerequisite, task.id, records)) barrier.push({ slice: prerequisite, task: task.id, reason: 'task-unproven' });
    for (const { edge, to } of cross.filter(item => item.to.slice === prerequisite)) {
      const realized = tasks.some(task => { const read = taskBindingOf(readTaskPlan(cwd, milestone, prerequisite, task.id)); return matches(read) && read.node === to.id; });
      if (!realized) return unknown(`edge-prerequisite-unrealized:${edge.from}>${edge.to}:${prerequisite}:${to.id}`);
    }
  }
  return { status: 'valid', barrier };
}
// A prerequisite slice is closed only by its canonical committed complete-slice record set
// (transaction, result, boundary and event) plus its verified historical SliceDELIVERY rebuilt
// from the input, the exact slice plan, the expected-child inventory and the captured envelopes
// (forge-milestone-time-clock.readHistoricalDeliveries), and by the review gate's own record
// bound into that fingerprinted delivery. A checkbox, a SUMMARY or task proofs alone never close it.
// Returns null when closed, else the typed barrier reason.
function sliceClosure(cwd, milestone, slice, now) {
  const incomplete = proof => ({ reason: 'slice-incomplete', proof });
  const base = `.gsd/milestones/${milestone}/slices/${slice}`;
  let read;
  try { read = require('./forge-milestone-time-clock').readHistoricalDeliveries({ cwd, milestone, slices: [slice], now }); }
  catch { return incomplete('slice-closure-unreadable'); }
  if (read.status !== 'observed') return incomplete(read.reason || 'slice-closure-unknown');
  const proven = read.proven.find(row => row.slice === slice);
  if (!proven) return incomplete(read.unproven.find(row => row.slice === slice)?.reason || 'delivery-completion-missing');
  // Read the projection the proof just rebuilt; it must name this slice's own plan.
  let stored;
  try {
    const file = path.join(cwd, ...proven.reference.split('/'));
    if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > require('./forge-delivery').MAX_FILE_BYTES) return incomplete('slice-delivery-unreadable');
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return incomplete('slice-delivery-unreadable'); }
  if (stored?.delivery_fingerprint !== proven.fingerprint) return incomplete('slice-delivery-unstable');
  if (String(stored.plan?.reference || '').replace(/\\/g, '/') !== `${base}/${slice}-PLAN.md`) return incomplete('slice-delivery-plan-foreign');
  // Review: the gate runs before complete-slice and records <S>-REVIEW.md; the completer binds it
  // as the review fact of the delivery input, so the fingerprinted history names the record.
  const unreviewed = proof => ({ reason: 'slice-unreviewed', proof });
  const fact = (stored.facts || []).find(item => item?.name === 'review');
  const reference = typeof fact?.reference === 'string' ? fact.reference.trim().replace(/\\/g, '/') : '';
  if (!fact || fact.status === 'não informado/pendente' || !reference) return unreviewed('slice-review-fact-missing');
  if (![`${slice}-REVIEW.md`, `./${slice}-REVIEW.md`, `${base}/${slice}-REVIEW.md`].includes(reference)) return unreviewed('slice-review-fact-foreign');
  try {
    const file = path.join(cwd, ...`${base}/${slice}-REVIEW.md`.split('/'));
    for (let cursor = file; path.resolve(cursor) !== path.resolve(cwd) && cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
      if (fs.lstatSync(cursor).isSymbolicLink()) return unreviewed('slice-review-link');
    }
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > 1024 * 1024) return unreviewed('slice-review-invalid');
  } catch { return unreviewed('slice-review-missing'); }
  return null;
}
// The shared begin/reenter guard: called under the controller mutex after a
// committed begin was replayed and beside budget admission, before any lease
// or transaction. Budget refusals keep their priority (checked first).
function assertTimeOptionAdmission(cwd, milestone, unit, key, slice, options, linked = {}) {
  const state = readTimeOptions(cwd, milestone, options);
  if (state === null) return null;
  const refuse = (code, extra) => {
    throw new ControllerError(code, 'entrada recusada pela seleção de prazo da milestone', { time_options: clone(state), ...(extra || {}) });
  };
  if (state.status === 'options-invalid') refuse('time-options-invalid');
  if (state.status === 'roadmap-preexisting') refuse('time-roadmap-selection-missing');
  if (state.status === 'estimate-required') {
    let expected = null;
    try { expected = timeSelection.estimateBeginKey(milestone, state.key_suffix); } catch { refuse('time-options-invalid'); }
    // Only the estimate of the current owner basis; a reentry continues that same begin.
    if (unit.type === 'estimate-milestone' && unit.id === milestone && (key === expected || linked.beginKey === expected)) return { status: state.status };
    refuse('time-option-pending');
  }
  if (state.status !== 'decided') refuse('time-option-pending');
  // An active contract needs the slice review gate for every new admission; a review mode
  // disabled after activation is named here instead of becoming a latent cross-slice block.
  if (state.contract) {
    const review = timeSelection.contractCompatibility(cwd, milestone, { prefsReader: options && options.prefsReader });
    if (review.status !== 'compatible') refuse(review.status === 'incompatible' ? 'time-review-disabled-incompatible' : 'time-review-mode-unknown', { review });
  }
  if (unit.type === 'estimate-milestone') refuse('time-unit-not-admitted');
  const milestoneDir = path.join(cwd, '.gsd', 'milestones', milestone);
  if (!firstExisting(milestoneDir, name => name.endsWith('-ROADMAP.md'))) {
    if (unit.type === 'plan-milestone' && unit.id === milestone) return { status: state.status };
    refuse('time-unit-not-admitted');
  }
  if (ROADMAP_TIME_BLOCKS[state.roadmap?.status]) refuse(ROADMAP_TIME_BLOCKS[state.roadmap.status]);
  if (taskDagApplies(state) && unit.type === 'execute-task') {
    if (!slice) refuse('time-task-identity-ambiguous', { task_dag: { slice: null, task: unit.id } });
    const plan = path.join(milestoneDir, 'slices', slice, `${slice}-PLAN.md`);
    const tasks = fs.existsSync(plan) ? forgeStatus.parsePlanTasks(fs.readFileSync(plan, 'utf8')) : [];
    const dag = taskDag(cwd, milestone, slice, tasks, discoverRecords(cwd, 'transaction'), nowOf(options));
    if (dag.status !== 'valid') refuse(TASK_DAG_BLOCKS[dag.status] || 'time-task-dependency-unknown', { task_dag: { slice, task: unit.id, ...dag } });
    const row = dag.tasks.find(item => item.id === unit.id);
    if (!row) refuse('time-task-dependency-unknown', { task_dag: { slice, task: unit.id, status: 'unknown', reasons: ['task-not-planned'] } });
    const pending = row.depends.filter(id => dag.tasks.find(item => item.id === id)?.completion !== 'proven');
    const barrier = row.barrier || [];
    if (pending.length || barrier.length) refuse('time-task-dependency-pending', { task_dag: { slice, task: unit.id, status: 'valid', pending, ...(barrier.length ? { barrier } : {}) } });
  }
  return { status: state.status };
}
const REENTRY_INSPECTION = Symbol('reentry-inspection');
function select(cwd, request, options) {
  const input = object(request, 'request');
  const prefsResult = resolvePrefs(cwd, options);
  const milestone = opaque(input.milestone, 'milestone', true);
  // forge-ids owns ID classification.  Unknown future IDs remain readable, so
  // classification is audit data rather than a migration/rejection trigger.
  const id_kind = forgeIds.entityKind(milestone) || 'milestone';
  const current = forgeState.read(cwd, milestone);
  if (!current) throw new ControllerError('invalid-request', `STATE ausente para ${milestone}`);
  const interrupted = pendingInvokedReentry(cwd, milestone, options?.[REENTRY_INSPECTION]);
  let inventory = !interrupted && options && typeof options.inventoryReader === 'function'
    ? options.inventoryReader(cwd, milestone, current) : discoverInventory(cwd, milestone, current, options);
  inventory=require('./forge-completion-delivery-recovery').projectVerifiedRepairs(cwd,milestone,inventory,options?.deliveryRepairActor);
  inventory.deferred_slices = failureProjection(cwd, milestone).filter(item => !item.entry).map(item => item.slice).filter(Boolean);
  const selection = selectNextUnit({ state: current, inventory, prefs: prefsResult.prefs, target_slice: input.target_slice });
  if (interrupted) {
    try {
      assertInvokedReentryQuestions(cwd, milestone, forgeRuns.get(cwd, milestone));
      assertInvokedReentrySelection(selection, interrupted);
    } catch (error) {
      if (!['owner-interruption-reentry-selection-mismatch', 'pending-questions'].includes(error.code)) throw error;
      return { ok: false, reason: error.code, done: false, milestone, id_kind };
    }
  }
  // Issue 343 U1: an opted-in caller (orchestrate next in auto mode) also receives the same
  // enumeration the execute-task was picked from; nothing here selects, admits or begins more.
  const cohort = !interrupted && input.cohort === true && selection.ok && !selection.decomposition_verification && selection.unit.type === 'execute-task'
    ? cohortOf(cwd, milestone, inventory, selection.slice, options) : null;
  return { ...selection, id_kind, ...(cohort ? { cohort } : {}),
    ...(inventory.delivery_repair_diagnostics?.length ? { delivery_repair_diagnostics: inventory.delivery_repair_diagnostics } : {}) };
}
// The pending tasks of the selected slice (canonical S-plan order), the admissible ones and
// the tasks whose scoped committed completion plus historical delivery prove them; a
// checkbox or a SUMMARY never proves a dependency. Read-only.
function cohortOf(cwd, milestone, inventory, sliceId, options) {
  const slice = (inventory.slices || []).find(item => item.id === sliceId);
  if (!slice) return { slice: sliceId, status: 'unknown', pending: [], admissible: [], proven: [] };
  const tasks = admissibleTasks(slice, inventory);
  let dag = tasks.dag;
  if (!dag) {
    try { dag = taskDag(cwd, milestone, sliceId, slice.tasks, discoverRecords(cwd, 'transaction'), nowOf(options)); }
    catch { dag = { status: 'unknown', reasons: ['task-dag-unreadable'], tasks: [] }; }
  }
  return { slice: sliceId, status: dag.status, pending: tasks.pending.map(item => item.id), admissible: tasks.ready.map(item => item.id),
    proven: (dag.tasks || []).filter(row => row.completion === 'proven').map(row => row.id) };
}

function logicalState(value) {
  if (!value) return null;
  const ignored = new Set(['file', '_raw', '_frontmatter', 'last_updated', 'owner', 'host_runtime', 'worker_engine', 'session', 'heartbeat', 'expires_at']);
  const output = {};
  for (const [key, item] of Object.entries(value)) if (!ignored.has(key)) output[key] = item;
  return stable(output);
}
function ownerDigest(ownerToken) { return `sha256:${sha(ownerToken)}`; }
function unitFromRequest(input) {
  if (input.unit && typeof input.unit === 'object') {
    const normalized = forgeRuntime.normalizeUnit({ ...input.unit, state: input.unit.state || 'queued' });
    return { type: normalized.type, id: normalized.id, key: forgeLease.normalizeUnitKey(normalized) };
  }
  const key = forgeLease.normalizeUnitKey(opaque(input.unit, 'unit', true));
  const separator = key.indexOf('/');
  return { type: separator < 0 ? key : key.slice(0, separator), id: separator < 0 ? '' : key.slice(separator + 1), key };
}
function transactionKey(input, action, unit) {
  const explicit = input.idempotency_key === undefined ? input.idempotencyKey : input.idempotency_key;
  return opaque(explicit, 'idempotency_key', false) || sha(`${action}\u0000${unit.key}\u0000${input.milestone || ''}\u0000${input.request_id || ''}`);
}
// A committed begin is still open until its own generation has a committed
// terminal transaction. ROADMAP/STATE, TTL and another unit's terminal do not
// close it. A partial pause stays resumable until a canonically linked begin.
function incompleteUnits(cwd, milestone) {
  return incompleteUnitsFromRecords(cwd, milestone, discoverRecords(cwd, 'transaction'));
}
function incompleteUnitsFromRecords(cwd, milestone, transactionRecords) {
  const records = transactionRecords.filter(row => row.milestone === milestone);
  const closed = begin => records.some(row => row.phase === 'committed' && row.boundary?.handoff_ready === true
    && ['complete', 'pause', 'fail', 'expired-safe'].includes(row.action) && row.unit.key === begin.unit.key
    && row.lease_generation === begin.lease_generation && row.owner_digest === begin.owner_digest
    && (!row.owner_interruption || witnessedOwnerInterruption(cwd, row)));
  return records.filter(row => row.phase === 'committed' && (row.action === 'begin' && !closed(row)
    || row.action === 'pause' && row.result?.output?.partial_attempt
      && !records.some(next => next.action === 'begin' && next.resumed_pause?.key === row.idempotency_key
        && next.resumed_pause.checksum === sha(row))
    || row.action === 'pause' && row.result?.output?.decomposition_attempt
      && !records.some(next => next.action === 'begin' && next.phase === 'committed'
        && next.decomposition_entry?.pause_key === row.idempotency_key && validDecompositionEntry(cwd, next))
    || row.action === 'fail' && row.owner_interruption?.role === 'original' && witnessedOwnerInterruption(cwd, row)
      && !records.some(next => next.action === 'begin' && next.phase === 'committed'
        && next.linked_entry?.failure_key === row.idempotency_key && next.linked_entry.failure_checksum === sha(row))));
}
function partialQuestions(cwd, paused, options) {
  const original = paused.result.output.partial_attempt.pending_questions;
  const interaction = require('./forge-interaction');
  if (!original.some(row => row.status === 'pending')) return clone(original);
  if (typeof options?.questionStateAdapter !== 'function') throw new ControllerError('pending-questions', 'partial pause retains unanswered decisions');
  const observed = options.questionStateAdapter({ cwd, previous: { questions: clone(original) }, boundary: clone(paused.boundary) });
  const questions = interaction.resolvePendingQuestions(interaction.mergePendingQuestions(original, observed?.questions || []), observed?.answers || []);
  if (questions.some(row => row.status === 'pending')) throw new ControllerError('pending-questions', 'partial pause retains unanswered decisions');
  return questions;
}
function dispatchPauseKey(begin) {
  return 'forge-orchestrate-pause:' + sha({ milestone: begin.milestone, unit: begin.unit.key,
    begin_key: begin.idempotency_key, generation: begin.lease_generation });
}
function resumedBeginKey(pauseKey) { return 'forge-orchestrate-resume-execution:' + pauseKey; }

// Resolve the exact committed begin and its published event before assigning
// pause intent. The pause key alone grants no authority.
function readPauseOrigin(cwd, key, knownBeginKey) {
  const paused = lookupRecord(cwd, 'transaction', key);
  if (paused?.action !== 'pause' || paused.phase !== 'committed' || !paused.boundary?.handoff_ready
      || paused.result?.status !== 'cancelled' || paused.result.output?.decomposition_attempt) return null;
  const partial = paused.result.output?.partial_attempt;
  const question = !partial && key.endsWith(':needs-input');
  const beginKey = knownBeginKey ?? partial?.begin_key ?? (question ? key.slice(0, -':needs-input'.length) : null);
  const candidates = beginKey ? [lookupRecord(cwd, 'transaction', beginKey)] : discoverRecords(cwd, 'transaction');
  const begins = candidates.filter(begin => begin?.action === 'begin' && begin.phase === 'committed' && !begin.batch
    && begin.milestone === paused.milestone && begin.unit.key === paused.unit.key && begin.host_runtime === paused.host_runtime
    && begin.owner_digest === paused.owner_digest && begin.lease_generation === paused.lease_generation
    && begin.after.state.active_slice === paused.after.state.active_slice
    && (partial ? partial.begin_key === begin.idempotency_key && partial.begin_checksum === sha(begin)
      : key === (question ? begin.idempotency_key + ':needs-input' : dispatchPauseKey(begin))));
  if (begins.length !== 1 || sha(lookupRecord(cwd, 'result', key)) !== paused.boundary.result_checksum) return null;
  const [begin] = begins;
  const events = readEvents(eventsFile(cwd, paused.milestone));
  const indexOf = record => {
    const matching = events.filter(event => event.idempotency_key === record.idempotency_key);
    if (matching.length !== 1) return -1;
    const [{ sequence, ...event }] = matching;
    return sha(event) === sha(record.event) && Number.isSafeInteger(sequence) ? sequence : -1;
  };
  const before = indexOf(begin);
  if (before < 1 || indexOf(paused) <= before) return null;
  const executionOnly = ['execute-task', 'complete-slice', 'complete-milestone', 'estimate-milestone'];
  return { begin, paused, kind: partial ? 'partial' : question && !executionOnly.includes(begin.unit.type) ? 'question' : 'dispatch' };
}

function resumedPauseOrigin(cwd, begin) {
  const link = begin.resumed_pause;
  if (!link || begin.idempotency_key !== resumedBeginKey(link.key)) return null;
  const origin = readPauseOrigin(cwd, link.key, link.begin_key);
  if (!origin || origin.kind === 'question' || sha(origin.paused) !== link.checksum
      || origin.begin.unit.key !== begin.unit.key || origin.begin.milestone !== begin.milestone
      || origin.begin.after.state.active_slice !== begin.after.state.active_slice
      || origin.begin.lease_generation === begin.lease_generation
      || link.begin_checksum && sha(origin.begin) !== link.begin_checksum) return null;
  return origin;
}

function originalEstimateKey(cwd, begin) {
  const seen = new Set();
  while (begin?.resumed_pause || begin?.linked_entry) {
    if (seen.has(begin.idempotency_key)) return null;
    seen.add(begin.idempotency_key);
    if (begin.linked_entry) {
      const linked = inspectHistoricalLinkedEntry(cwd, begin.idempotency_key);
      begin = verifiedFailure(cwd, lookupRecord(cwd, 'transaction', linked.failure_key))?.begin;
    } else {
      begin = resumedPauseOrigin(cwd, begin)?.begin;
    }
  }
  return begin?.idempotency_key;
}

// Ordinary re-dispatch uses the existing native/sidecar owner publication, which
// the CLI can observe without imported process claims or an arbitrary file path.
function observeResumedPublication(cwd, milestone, unit, slice) {
  const sidecar = require('./forge-unit-sidecar');
  const owner = physicalOwner(cwd);
  const locations = sidecar.locations({ scope: 'milestone', unitType: unit.type, milestoneId: milestone,
    contextRoot: owner, ...(/slice|plan-check/.test(unit.type) ? { sliceId: slice } : {}) });
  const observed = locations.required.map(reference => {
    const file = sidecar.target(owner, reference);
    let fileStat;
    try { fileStat = fs.lstatSync(file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { path: reference, sha256: null, content: null };
    }
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.nlink !== 1) missingResumedPublication();
    const limit = locations.rules[reference]?.kind === 'delivery' ? require('./forge-delivery').MAX_FILE_BYTES : sidecar.MAX_ARTIFACT_BYTES;
    const read = require('./forge-autonomy-sources').readBoundedStableFile(file, limit);
    if (read.error || read.stat.nlink !== 1 || ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => read.stat[key] !== fileStat[key])) {
      missingResumedPublication();
    }
    const content = read.buffer.toString('utf8');
    if (!Buffer.from(content, 'utf8').equals(read.buffer)) throw new ControllerError('execution-resume-delivery-required', 'owner publication source is not UTF-8');
    return { path: reference, sha256: crypto.createHash('sha256').update(read.buffer).digest('hex'), content };
  });
  return { sidecar, locations, observed };
}

function missingResumedPublication() {
  throw new ControllerError('execution-resume-delivery-required', 'fresh begin-bound owner publication required');
}
function publisherTempIdentity() {
  const temp = fs.realpathSync.native(require('os').tmpdir());
  return sha(require('./forge-code-roots').key(temp));
}
function assertPublisherTempCustody(begin) {
  const expected = begin.resumed_pause?.publisher_temp_sha256;
  if (expected !== undefined && expected !== publisherTempIdentity()) {
    throw new ControllerError('execution-resume-publisher-custody-changed', 'use the temporary root of the resumed BEGIN');
  }
}
function requireBoundPublisherTemp(begin) {
  // An archived BEGIN can still verify existing publisher evidence. With no
  // recorded TEMP identity it cannot establish fresh custody after upgrade.
  if (begin.resumed_pause.publisher_temp_sha256 === undefined) {
    throw new ControllerError('execution-resume-publisher-custody-unbound', 'reconcile the old BEGIN before opening fresh publisher custody');
  }
}
function publisherRecordFile(cwd, begin, kind = 'published') {
  assertPublisherTempCustody(begin);
  const root = require('./forge-owner-transport-window').controlRoot(cwd);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) missingResumedPublication();
  return path.join(fs.realpathSync.native(root), `resumed-publication-${sha(begin.idempotency_key)}-${kind}.json`);
}
function readPublisherRecord(file, maxBytes = 256 * 1024) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (cause) { if (cause.code === 'ENOENT') return null; throw cause; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) missingResumedPublication();
  const source = require('./forge-autonomy-sources').readBoundedStableFile(file, maxBytes);
  if (source.error || source.stat.nlink !== 1) missingResumedPublication();
  let value;
  try { value = JSON.parse(source.buffer); } catch { missingResumedPublication(); }
  const { storage_checksum, ...record } = value || {};
  if (storage_checksum !== sha(record)) missingResumedPublication();
  return record;
}
function publisherBinding(cwd, begin, dispatchId, source, fingerprint) {
  return { owner: physicalOwner(cwd), milestone: begin.milestone, unit: begin.unit.key,
    slice: begin.after.state.active_slice, host_runtime: begin.host_runtime, workflow_id: begin.workflow_binding?.workflow_id ?? null,
    begin_key: begin.idempotency_key, begin_checksum: sha(begin), lease_generation: begin.lease_generation,
    owner_digest: begin.owner_digest, dispatch_id: dispatchId, source, fingerprint };
}
function activePublicationBegin(cwd, unit) {
  const lease = forgeLease.readLease(forgeLease.leaseFile(cwd, unit)).record;
  if (!lease?.request_id?.startsWith('forge-orchestrate-resume-execution:')) return null;
  const begin = lookupRecord(cwd, 'transaction', lease.request_id);
  return begin?.resumed_pause?.publication_required ? { begin, lease } : null;
}
function withActiveResumedPublisher(cwd, input, operation) {
  const unit = unitFromRequest({ unit: input.unit });
  const active = activePublicationBegin(cwd, unit.key);
  if (input.selected_begin === undefined && !active) return null;
  if (active) assertPublisherTempCustody(active.begin);
  return require('./forge-owner-transport-window').withMutation(cwd, () => {
    const current = activePublicationBegin(cwd, unit.key);
    if (!current) missingResumedPublication();
    const { begin, lease } = current;
    const selected = { idempotency_key: begin.idempotency_key, begin_checksum: sha(begin), generation: begin.lease_generation };
    if (begin.action !== 'begin' || begin.phase !== 'committed' || begin.unit.key !== unit.key || begin.milestone !== input.milestone
        || Object.keys(input.selected_begin ?? {}).length !== 3 || sha(input.selected_begin) !== sha(selected)
        || begin.host_runtime !== input.host_runtime || begin.lease_generation !== lease.generation
        || (input.slice != null && begin.after.state.active_slice !== input.slice)
        || (begin.workflow_binding && input.workflow_id !== begin.workflow_binding.workflow_id)
        || ownerDigest(lease.owner_token) !== begin.owner_digest || forgeLease.observe(cwd, unit.key).reason !== 'lease-active'
        || !['artifact-receipt', 'supervised-native'].includes(input.source) || !input.dispatch_id
        || !/^[a-f0-9]{64}$/.test(input.fingerprint)) missingResumedPublication();
    return operation(begin, publisherBinding(cwd, begin, input.dispatch_id, input.source, input.fingerprint));
  });
}
function validateResumedPublisher(cwd, input) {
  return withActiveResumedPublisher(cwd, input, (begin, binding) => {
    const started = readPublisherRecord(publisherRecordFile(cwd, begin, 'started'));
    if (!started) requireBoundPublisherTemp(begin);
    if (started && sha(started.binding) !== sha(binding)) missingResumedPublication();
    return binding;
  });
}
function registerResumedPublisher(cwd, input, receipt) {
  return withActiveResumedPublisher(cwd, input, (begin, binding) => {
    requireBoundPublisherTemp(begin);
    const file = publisherRecordFile(cwd, begin, 'started');
    const published = publisherRecordFile(cwd, begin);
    if (readPublisherRecord(file) || readPublisherRecord(published)) missingResumedPublication();
    if (receipt && input.source !== 'artifact-receipt') missingResumedPublication();
    const before = input.source === 'supervised-native'
      ? observeResumedPublication(cwd, begin.milestone, begin.unit, begin.after.state.active_slice)
        .observed.map(({ path, sha256 }) => ({ path, sha256 })) : null;
    const started = { binding, before };
    writeAtomic(file, started, false);
    if (receipt) {
      const created = fs.lstatSync(file);
      try { receipt.write(binding); }
      catch (error) {
        // Provider entry follows a successful started receipt. Retract only this
        // registration while the owner fence still covers both observations.
        let absent = false;
        try { fs.lstatSync(receipt.file); } catch (cause) { absent = cause.code === 'ENOENT'; }
        if (absent) {
          try {
            const current = fs.lstatSync(file);
            if (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => created[key] === current[key])
                && sha(readPublisherRecord(file)) === sha(started) && !readPublisherRecord(published)) fs.unlinkSync(file);
          } catch { /* Keep uncertain evidence and the original write error. */ }
        }
        throw error;
      }
    }
    return binding;
  });
}
function readResumedPublisher(cwd, input) {
  return withActiveResumedPublisher(cwd, input, (_begin, binding) => {
    assertResumedPublisher(cwd, binding);
    return binding;
  });
}
function inspectResumedPublisher(cwd, binding, requireActiveLease = true) {
  const begin = lookupRecord(cwd, 'transaction', binding?.begin_key);
  if (!begin?.resumed_pause?.publication_required || begin.action !== 'begin' || begin.phase !== 'committed'
      || sha(binding) !== sha(publisherBinding(cwd, begin, binding.dispatch_id, binding.source, binding.fingerprint))) missingResumedPublication();
  const lease = forgeLease.readLease(forgeLease.leaseFile(cwd, begin.unit.key)).record;
  if (!lease || lease.request_id !== begin.idempotency_key || lease.generation !== begin.lease_generation
      || ownerDigest(lease.owner_token) !== begin.owner_digest
      || requireActiveLease && forgeLease.observe(cwd, begin.unit.key).reason !== 'lease-active') missingResumedPublication();
  const start = readPublisherRecord(publisherRecordFile(cwd, begin, 'started'));
  const done = readPublisherRecord(publisherRecordFile(cwd, begin));
  if (!start || sha(start.binding) !== sha(binding) || done && sha(done.binding) !== sha(binding)) missingResumedPublication();
  return { begin, start, done };
}
function assertResumedPublisher(cwd, binding) {
  return inspectResumedPublisher(cwd, binding);
}
const MAX_RESUMED_PLAN_RETURN_BYTES = 16 * 1024 * 1024;
function retainResumedNativePlanReturn(cwd, binding, returned, authority) {
  require('./forge-unit-sidecar').consumeResumedNativePlanRetention(authority, cwd, binding, returned);
  return require('./forge-owner-transport-window').withMutation(cwd, () => {
    const { begin, done } = inspectResumedPublisher(cwd, binding, false);
    if (done || begin.unit.type !== 'plan-slice' || binding.source !== 'artifact-receipt'
        || !/^[a-f0-9]{64}$/.test(returned?.receipt_sha256) || !/^[a-f0-9]{64}$/.test(returned?.result_sha256)
        || sha(returned.result) !== returned.result_sha256) missingResumedPublication();
    const file = publisherRecordFile(cwd, begin, 'native-plan-return');
    const saved = readPublisherRecord(file, MAX_RESUMED_PLAN_RETURN_BYTES);
    const record = { binding, returned };
    if (saved && sha(saved) !== sha(record)) missingResumedPublication();
    if (!saved) {
      const bytes = Buffer.byteLength(JSON.stringify({ ...record, storage_checksum: sha(record) }, null, 2)) + 1;
      if (bytes > MAX_RESUMED_PLAN_RETURN_BYTES) throw new ControllerError('plan-native-return-too-large');
      writeAtomic(file, record, false, undefined, true);
    }
    return returned;
  });
}
function readResumedNativePlanReturn(cwd, binding, startedReceiptSha256) {
  const { begin } = assertResumedPublisher(cwd, binding);
  if (begin.unit.type !== 'plan-slice' || binding.source !== 'artifact-receipt') missingResumedPublication();
  const saved = readPublisherRecord(publisherRecordFile(cwd, begin, 'native-plan-return'), MAX_RESUMED_PLAN_RETURN_BYTES);
  if (!saved) return null;
  const returned = saved.returned;
  if (sha(saved.binding) !== sha(binding) || !/^[a-f0-9]{64}$/.test(returned?.receipt_sha256)
      || startedReceiptSha256 !== undefined && returned.receipt_sha256 !== startedReceiptSha256
      || sha(returned.result) !== returned.result_sha256) missingResumedPublication();
  return saved.returned;
}
function readResumedArtifactHashes(cwd, begin) {
  const { sidecar, locations, observed } = observeResumedPublication(cwd, begin.milestone, begin.unit, begin.after.state.active_slice);
  const shape = { status: 'done', summary: 'Owner publication', questions: [], artifacts: observed.map(({path, content}) => ({path, content})) };
  if (!sidecar.validateArtifacts(shape, locations.allowed, locations.required, Infinity, locations.rules)) missingResumedPublication();
  return { locations, artifacts: observed.map(({ path, sha256 }) => ({ path, sha256 })) };
}
function sealResumedPublisher(cwd, binding, terminalChecksum, authoredArtifacts) {
  return require('./forge-owner-transport-window').withMutation(cwd, () => {
    const { begin, start, done } = assertResumedPublisher(cwd, binding);
    const { locations, artifacts } = readResumedArtifactHashes(cwd, begin);
    if (!/^[a-f0-9]{64}$/.test(terminalChecksum)) missingResumedPublication();
    if (binding.source === 'artifact-receipt') {
      if (!Array.isArray(authoredArtifacts) || artifacts.some(row => {
        const authored = authoredArtifacts.find(item => item.path === row.path);
        return !authored || sha(authored.content) !== row.sha256;
      })) missingResumedPublication();
    } else if (!Array.isArray(start.before) || !artifacts.some(row => {
      const before = start.before.find(item => item.path === row.path);
      return before && before.sha256 !== row.sha256 && (!locations.delivery || row.path === locations.delivery.output);
    })) missingResumedPublication();
    const proof = { binding, terminal_sha256: terminalChecksum, artifacts };
    if (done && sha(done) !== sha(proof)) missingResumedPublication();
    if (!done) writeAtomic(publisherRecordFile(cwd, begin), proof, false);
  });
}
function proveResumedPublication(cwd, begin) {
  const origin = resumedPauseOrigin(cwd, begin);
  if (origin?.kind !== 'dispatch' || origin.begin.resumed_pause && !origin.begin.resumed_pause.publication_required) missingResumedPublication();
  const proof = readPublisherRecord(publisherRecordFile(cwd, begin));
  if (!proof?.binding || sha(proof.binding) !== sha(publisherBinding(cwd, begin, proof.binding.dispatch_id,
    proof.binding.source, proof.binding.fingerprint)) || !/^[a-f0-9]{64}$/.test(proof.terminal_sha256)) missingResumedPublication();
  const start = readPublisherRecord(publisherRecordFile(cwd, begin, 'started'));
  const { artifacts } = readResumedArtifactHashes(cwd, begin);
  if (!start || sha(start.binding) !== sha(proof.binding) || sha(artifacts) !== sha(proof.artifacts)) missingResumedPublication();
  return { begin_key: begin.idempotency_key, begin_checksum: sha(begin), dispatch_id: proof.binding.dispatch_id,
    witness_sha256: sha(proof), artifacts };
}

function resumedPause(cwd, input, unit, options) {
  if (input.resume_from === undefined) return null;
  const origin = readPauseOrigin(cwd, input.resume_from), paused = origin?.paused;
  if (!origin || origin.kind === 'question' || paused.unit.key !== unit.key || paused.milestone !== input.milestone
    || input.idempotency_key !== resumedBeginKey(paused.idempotency_key)
    || sha(lookupRecord(cwd, 'boundary', unit.key)) !== sha(paused.boundary)
    || input.slice && input.slice !== origin.begin.after.state.active_slice) throw new ControllerError('unit-identity-mismatch', 'resume requires the exact durable paused unit');
  if (origin.kind === 'partial') {
    const live = inspectSettledAttempt(cwd, origin.begin, options, ['partial', 'blocked'], { replaySource: false, allowNativePartial: true });
    if (!live || sha(live) !== sha(paused.result.output.partial_attempt)) throw new ControllerError('attempt-evidence-changed', 'paused attempt changed before resume');
  }
  const observesPublication = origin.kind === 'dispatch' && unit.type !== 'execute-task'
    && (!origin.begin.resumed_pause || origin.begin.resumed_pause.publication_required);
  return { key: paused.idempotency_key, checksum: sha(paused),
    begin_key: origin.begin.idempotency_key, begin_checksum: sha(origin.begin),
    ...(observesPublication ? { publication_required: true, publisher_temp_sha256: publisherTempIdentity() } : {}),
    pending_questions: origin.kind === 'partial' ? partialQuestions(cwd, paused, options) : [] };
}
function validatePausedEntry(cwd, begin, options) {
  const paused = resumedPauseOrigin(cwd, begin)?.paused;
  if (!paused) throw new ControllerError('attempt-evidence-changed', 'paused entry changed');
  const questions = paused.result?.output?.partial_attempt ? partialQuestions(cwd, paused, options) : [];
  if (sha(questions) !== sha(begin.resumed_pause.pending_questions)) throw new ControllerError('pending-questions', 'actual answers changed');
  return questions;
}
// One private, synchronous census per ordinary pending validation. No retained view.
function validatePendingExecutionState(cwd, milestone, beginKey, beginChecksum, unitKey, hostRuntime, ownerToken) {
  if (arguments.length !== 7) throw new ControllerError('invalid-request', 'pending validation identity required');
  for (const [label, value] of Object.entries({ cwd, milestone, beginKey, beginChecksum, unitKey, hostRuntime, ownerToken })) opaque(value, label, true);
  if (!/^[a-f0-9]{64}$/.test(beginChecksum)) throw new ControllerError('invalid-request', 'pending validation checksum required');
  const begun = lookupRecord(cwd, 'transaction', beginKey);
  if (!begun || begun.action !== 'begin' || begun.phase !== 'committed' || sha(begun) !== beginChecksum
    || begun.idempotency_key !== beginKey || begun.unit?.key !== unitKey || begun.milestone !== milestone
    || begun.host_runtime !== hostRuntime || begun.owner_digest !== ownerDigest(ownerToken.normalize('NFC').trim())) return { ok: false, reason: 'unit-identity-mismatch' };
  const records = discoverRecords(cwd, 'transaction');
  if (records.some(record => record.phase !== 'committed')) return { ok: false, reason: 'transaction-pending' };
  const other = incompleteUnitsFromRecords(cwd, milestone, records).filter(row => row.idempotency_key !== beginKey
    && row.idempotency_key !== begun.resumed_pause?.key);
  if (other.length) return { ok: false, reason: 'unit-incomplete', incomplete_units: other.map(row => ({
    idempotency_key: row.idempotency_key, unit: row.unit, begin_checksum: sha(row), generation: row.lease_generation,
    milestone: row.milestone, host_runtime: row.host_runtime, owner_digest: row.owner_digest })) };
  const held = forgeLease.readLease(forgeLease.leaseFile(cwd, unitKey));
  if (!forgeLease.validRecord(held.record, unitKey) || held.record.owner_token !== ownerToken
    || held.record.generation !== begun.lease_generation) return { ok: false, reason: 'lease-owner-mismatch' };
  // Preserve failure verification AFTER the fresh lease refusal, never eagerly.
  if (failureProjectionFromRecords(cwd, milestone, records).some(item => item.begin.idempotency_key === beginKey)) return { ok: false, reason: 'failure-deferred' };
  return { ok: true };
}

// Issue 550: a loop decision whose begin was closed by a WITNESSED administrative interruption
// as expired-safe (the dispatch never started) is stale. This only recognizes that exact closure;
// it grants no lease, owner or delivery.
function administrativelyReleasedBegin(cwd, beginKey, beginChecksum) {
  const begin = lookupRecord(cwd, 'transaction', beginKey);
  if (!begin || begin.action !== 'begin' || begin.phase !== 'committed' || beginChecksum !== undefined && sha(begin) !== beginChecksum) return false;
  return discoverRecords(cwd, 'transaction').some(row => row.phase === 'committed' && row.action === 'expired-safe'
    && row.owner_interruption?.target_begin === beginKey && row.owner_interruption.role === 'original'
    && row.unit.key === begin.unit.key && row.milestone === begin.milestone && row.lease_generation === begin.lease_generation
    && row.owner_digest === begin.owner_digest && row.boundary?.handoff_ready === true && witnessedOwnerInterruption(cwd, row));
}
function pendingTransactions(cwd) {
  return discoverRecords(cwd, 'transaction').filter(record => record.phase !== 'committed');
}
function assertLease(cwd, unit, ownerToken, generation) {
  const token = opaque(ownerToken, 'owner_token', true);
  const gen = opaque(generation, 'generation', true);
  const read = forgeLease.readLease(forgeLease.leaseFile(cwd, unit));
  if (!read.record) throw new ControllerError('lease-required', `lease ausente para ${unit}`);
  if (!forgeLease.validRecord(read.record, forgeLease.normalizeUnitKey(unit)) ||
      read.record.owner_token !== token || read.record.generation !== gen) {
    throw new ControllerError('lease-owner-mismatch', `lease não pertence ao token/generation informado`);
  }
  return read.record;
}

// ── Issue 343 U0d: strict new-plan generation at the native controller ──────────
// A NEW plan-slice begin is enrolled (plan_generation, bound to that begin by
// validateRecord); a NEW successful completion of an enrolled lineage admits the owner's
// current S-plan/T-plans strictly before any intent and carries plan_validation inside
// its normalized result, under result_checksum; an uncommitted intent publishes only the
// evidence it was admitted with; every new execute-task begin rechecks its slice's
// enrolled generation read-only. Committed history replays first and is never
// revalidated, backfilled or rewritten. None of this reads plan_gate.interactive,
// ask_in_auto, a plan-checker verdict or an approval marker.
// Lazy: forge-plan-validation reaches this controller lazily too, inside its read-only
// checks, so neither module loads the other at require time.
function planValidation() { return require('./forge-plan-validation.js'); }
// Issue 343 U1: batch member bindings and manifests; that module loads no Forge module at
// require time, so this lazy seam adds no cycle.
function executionBatch() { return require('./forge-execution-batch.js'); }
function planFail(code, detail) { throw Object.assign(new Error(`${code}: ${detail}`), { code, detail }); }
// A named refusal of the gate: the plan code itself, plus a closed diagnostic (stage,
// code, bounded detail, task, cause). Controller errors (record-conflict, lease) pass through.
function planRefusal(error, stage) {
  if (error instanceof ControllerError) return error;
  if (!error || typeof error.code !== 'string' || !/^plan-/.test(error.code)) return error;
  const detail = typeof error.detail === 'string' ? error.detail.slice(0, 500) : null;
  return new ControllerError(error.code, `geração do plano recusada (${stage})${detail ? `: ${detail}` : ''}`, { plan_generation: {
    stage, code: error.code, detail, task_id: typeof error.task_id === 'string' ? error.task_id : null,
    cause_code: typeof error.cause_code === 'string' ? error.cause_code : null } });
}
function physicalOwner(cwd) {
  try { return fs.realpathSync.native(cwd); }
  catch (error) { return planFail('plan-source-owner-unreadable', `owner físico ilegível (${error.code || 'error'})`); }
}
// The canonical predecessor begin of a continuation: the one committed begin of the same
// unit, milestone and lease generation as the transaction that ended its lineage. An
// unknown predecessor keeps the obligation (fail closed).
function predecessorEnrolled(cwd, milestone, unit, ended) {
  if (!ended || ended.unit?.key !== unit.key || ended.milestone !== milestone) return true;
  const begins = discoverRecords(cwd, 'transaction').filter(item => item.action === 'begin' && item.phase === 'committed'
    && item.unit.key === unit.key && item.milestone === milestone && item.lease_generation === ended.lease_generation);
  return begins.length !== 1 || own(begins[0], 'plan_generation');
}
// Whether a NEW plan-slice begin is enrolled: a fresh begin is; a continuation of the unit's
// current paused lineage inherits its predecessor's classification, so an enrolled lineage
// never loses its obligation and a genuine pre-requirement lineage stays unclassified.
function planBeginEnrolled(cwd, milestone, unit) {
  if (unit.type !== 'plan-slice') return false;
  const boundary = lookupRecord(cwd, 'boundary', unit.key);
  if (!boundary || boundary.kind !== 'paused' || boundary.milestone !== milestone) return true;
  return predecessorEnrolled(cwd, milestone, unit, lookupRecord(cwd, 'transaction', boundary.idempotency_key));
}
function planGenerationOf(cwd, milestone, unit, key, generation, ownerToken) {
  try {
    return planValidation().buildPlanGeneration({ owner: physicalOwner(cwd), milestone, slice: unit.id, begin_key: key,
      lease_generation: generation, owner_digest: ownerDigest(ownerToken) });
  } catch (error) { throw planRefusal(error, 'plan-slice-begin'); }
}
// The begin of one lineage: the single begin of the same unit, milestone and lease generation.
function lineageBegin(cwd, milestone, unit, generation, stage) {
  const begins = discoverRecords(cwd, 'transaction').filter(item => item.action === 'begin' && item.unit.key === unit.key
    && item.milestone === milestone && item.lease_generation === generation);
  if (begins.length > 1) throw planRefusal({ code: 'plan-generation-ambiguous', detail: `${unit.key} has ${begins.length} begins of one lease generation` }, stage);
  return begins[0] || null;
}
// A NEW successful completion of an enrolled plan-slice lineage: the enrollment of the real
// begin of this lease, its owner and host, then the strict admission of the owner's current
// plan bytes. A refusal happens before makeTransaction, so no intent, event, STATE or lease
// release exists and the lease stays held for a corrected plan. null: a genuine
// pre-requirement lineage (its begin carries no enrollment), completed as before.
function admitPlanCompletion(cwd, milestone, unit, generation, ownerToken, hostRuntime, options) {
  const stage = 'plan-slice-completion';
  const begin = lineageBegin(cwd, milestone, unit, generation, stage);
  if (!begin || !own(begin, 'plan_generation')) return null;
  try {
    const pv = planValidation();
    if (begin.phase !== 'committed') planFail('plan-generation-pending', `the enrolled ${unit.key} begin is not committed`);
    if (begin.owner_digest !== ownerDigest(ownerToken) || begin.host_runtime !== hostRuntime) {
      planFail('plan-generation-lineage-mismatch', `the completion is not the owner and host of the enrolled ${unit.key} begin`);
    }
    const owner = physicalOwner(cwd);
    const enrolled = pv.verifyPlanGeneration(begin.plan_generation, { begin_key: begin.idempotency_key, lease_generation: begin.lease_generation,
      owner_digest: begin.owner_digest, milestone, slice: unit.id });
    if (enrolled.owner !== require('./forge-code-roots').key(owner)) planFail('plan-generation-owner-mismatch', 'the enrollment belongs to another owner');
    const admission = pv.validateNewSlicePlan(pv.collectOwnerSlicePlan(cwd, { milestone, slice: unit.id }), { owner, milestone, slice: unit.id });
    return pv.buildPlanValidation(enrolled, admission, { validatedAt: iso(nowOf(options)) });
  } catch (error) { throw planRefusal(error, stage); }
}
// An uncommitted plan-slice intent publishes only the evidence it was admitted with: a
// successful completion of an enrolled lineage carries its nested plan_validation bound to
// that begin's enrollment; an unenrolled lineage carries none; a top-level alias never counts.
function assertPlanIntent(cwd, transaction) {
  if (transaction.unit?.type !== 'plan-slice') return;
  const stage = 'transaction-recovery';
  if (own(transaction, 'plan_validation')) throw planRefusal({ code: 'plan-generation-evidence-invalid', detail: 'a top-level plan_validation alias is never evidence' }, stage);
  if (transaction.action !== 'complete' || transaction.result?.status !== 'succeeded') return;
  const begin = lineageBegin(cwd, transaction.milestone, transaction.unit, transaction.lease_generation, stage);
  const carried = own(transaction.result, 'plan_validation');
  if (!begin || !own(begin, 'plan_generation')) {
    if (carried) throw planRefusal({ code: 'plan-generation-evidence-invalid', detail: 'plan_validation without an enrolled begin' }, stage);
    return;
  }
  if (!carried) throw planRefusal({ code: 'plan-generation-evidence-missing', detail: 'the enrolled completion intent carries no plan_validation' }, stage);
  try { planValidation().verifyPlanValidation(transaction.result.plan_validation, begin.plan_generation); }
  catch (error) { throw planRefusal(error, stage); }
}
// Every new execute-task begin (first entry and linked reentry): the slice's enrolled
// generation is current, read-only, through the classification shared with the sidecar.
// A milestone ID outside the enrollment grammar can carry no enrollment (buildPlanGeneration
// refuses it); an unknown or unsafe slice passes only while no slice of the milestone is enrolled.
function assertExecuteGeneration(cwd, milestone, slice) {
  const pv = planValidation();
  if (!pv.isScopeSegment(milestone)) return null;
  const known = pv.isScopeSegment(slice) ? slice : null;
  try { return pv.assertSliceGeneration(cwd, { owner: physicalOwner(cwd), milestone, slice: known }); }
  catch (error) { throw planRefusal(error, 'execute-begin'); }
}

// The status normalizedResult will record for a complete request (same checks, same order).
function completionSucceeds(input) {
  const source = input.result || {};
  assertJsonSafe(source, 'result');
  return forgeRuntime.normalizeResult({ ...source, status: source.status || 'succeeded' }).status === 'succeeded';
}
function normalizedResult(input, action, unit, key, milestone, now) {
  if (action === 'begin' || action === 'running') return null;
  const source = input.result || {};
  assertJsonSafe(source, 'result');
  const defaults = action === 'complete' ? 'succeeded' : action === 'pause' ? 'cancelled' : action === 'persist-result' ? 'succeeded' : 'failed';
  const normalized = forgeRuntime.normalizeResult({ ...source, status: source.status || defaults });
  const summary = opaque(input.summary === undefined ? source.summary : input.summary, 'summary', false) || '';
  return {
    protocol_version: PROTOCOL_VERSION,
    idempotency_key: key,
    unit: unit.key,
    milestone,
    status: normalized.status,
    reason_code: normalized.reason_code || action,
    summary,
    output: normalized.output,
    committed_at: iso(now),
  };
}
function boundaryKind(action) {
  if (action === 'complete') return 'completed';
  if (action === 'pause') return 'paused';
  if (action === 'fail') return 'failed-persisted';
  if (action === 'expired-safe') return 'expired-safe';
  return null;
}
function defaultStatePatch(action, unit, hostRuntime, ownerToken, now) {
  const patch = {
    phase: action === 'fail' ? 'blocked' : unit.type,
    active_task: unit.type === 'execute-task' ? unit.id : '—',
    host_runtime: hostRuntime,
    owner: ownerDigest(ownerToken),
    heartbeat: iso(now),
  };
  if (action === 'pause') patch.auto_mode = 'off';
  if (action === 'complete' || action === 'expired-safe') patch.owner = null;
  return patch;
}
function makeTransaction(cwd, input, action, unit, key, ownerToken, generation, hostRuntime, now, extra) {
  const milestone = opaque(input.milestone, 'milestone', true);
  const before = extra?.stateBytes === undefined ? forgeState.read(cwd, milestone)
    : forgeState.readFromBytes(cwd, milestone, extra.stateBytes);
  if (!before) throw new ControllerError('invalid-request', `STATE ausente para ${milestone}`);
  const suppliedPatch = input.state_patch || input.statePatch || {};
  assertJsonSafe(suppliedPatch, 'state_patch');
  const patch = { ...defaultStatePatch(action, unit, hostRuntime, ownerToken, now), ...suppliedPatch };
  // Authorization material is never a STATE/status field.
  delete patch.owner_token;
  const after = { ...before, ...patch };
  const result = normalizedResult(input, action, unit, key, milestone, now);
  // Issue 343 U0d: owner-built plan evidence joins the normalized result (never caller input)
  // before the event and boundary checksums are composed, so result_checksum covers it.
  if (result && extra && extra.planValidation) result.plan_validation = clone(extra.planValidation);
  if (result && extra?.resumedPublication) result.resumed_publication = extra.resumedPublication;
  const kind = boundaryKind(action);
  const event = {
    protocol_version: PROTOCOL_VERSION,
    idempotency_key: key,
    ts: iso(now),
    event: action === 'begin' ? 'unit-began' : action === 'persist-result' ? 'result-persisted' : 'unit-transition',
    action,
    unit: unit.key,
    milestone,
    host_runtime: hostRuntime,
    outcome: result ? result.status : 'running',
    reason_code: result ? result.reason_code : action,
  };
  const boundary = kind ? {
    protocol_version: PROTOCOL_VERSION,
    idempotency_key: key,
    unit: unit.key,
    milestone,
    kind,
    outcome: result.status,
    reason_code: result.reason_code,
    result_ref: path.relative(cwd, resultFile(cwd, key)).split(path.sep).join('/'),
    result_checksum: sha(result),
    event_checksum: sha(event),
    state_checksum: sha(logicalState(after)),
    previous_host_runtime: hostRuntime,
    handoff_ready: false,
    committed_at: null,
  } : null;
  return {
    protocol_version: PROTOCOL_VERSION,
    idempotency_key: key,
    action,
    unit,
    milestone,
    host_runtime: hostRuntime,
    owner_digest: ownerDigest(ownerToken),
    lease_generation: generation,
    phase: 'intent',
    created_at: iso(now),
    updated_at: iso(now),
    before: { state_checksum: sha(logicalState(before)), state: logicalState(before) },
    after: { state_checksum: sha(logicalState(after)), state: logicalState(after), state_patch: patch },
    result,
    event,
    boundary,
  };
}

function saveTransaction(cwd, transaction, now, options) {
  transaction.updated_at = iso(now);
  saveRecord(cwd, 'transaction', transaction.idempotency_key, transaction, options);
}
function setPhase(cwd, transaction, phase, options) {
  transaction.phase = phase;
  saveTransaction(cwd, transaction, nowOf(options), options);
  fail(options, `after-${phase}`);
}
function publishResult(cwd, record, options) {
  if (!record) return;
  withMutex(cwd, `unit-controller-result-${sha(record.idempotency_key).slice(0, 32)}`, () => {
    const existing = lookupRecord(cwd, 'result', record.idempotency_key);
    if (existing && stableStringify(existing) !== stableStringify(record)) {
      throw new ControllerError('invalid-request', 'idempotency_key já aponta para resultado diferente');
    }
    if (!existing) saveRecord(cwd, 'result', record.idempotency_key, record, options);
  });
}
function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  return parseEvents(file, fs.readFileSync(file, 'utf8'));
}
function parseEvents(file, text) {
  if (!text.trim()) return [];
  return text.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); }
    catch { throw new ControllerError('invalid-request', `evento inválido em ${file}:${index + 1}`); }
  });
}
function publishEvent(cwd, milestone, event, options) {
  const file = eventsFile(cwd, milestone);
  withMutex(cwd, `unit-controller-events-${sha(file).slice(0, 32)}`, () => {
    const events = readEvents(file);
    const existing = events.find(item => item.idempotency_key === event.idempotency_key);
    if (existing) {
      const withoutSequence = { ...existing }; delete withoutSequence.sequence;
      if (stableStringify(withoutSequence) !== stableStringify(event)) {
        throw new ControllerError('invalid-request', 'idempotency_key já aponta para evento diferente');
      }
      return;
    }
    const record = { ...event, sequence: events.length + 1 };
    // Preserve historical UTF-8 line bytes (CRLF and formatting included).
    // Re-serializing old records invalidates pinned route evidence mid-settle.
    const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const content = previous + (previous && !previous.endsWith('\n') ? '\n' : '') + JSON.stringify(record) + '\n';
    writeAtomic(file, content, true, options);
  });
}
function publishBoundary(cwd, boundary, options) {
  if (!boundary) return;
  withMutex(cwd, `unit-controller-boundary-${sha(boundary.unit).slice(0, 32)}`, () => {
    const current = lookupRecord(cwd, 'boundary', boundary.unit);
    if (current && current.idempotency_key !== boundary.idempotency_key && current.handoff_ready !== true) {
      throw new ControllerError('transaction-pending', `boundary anterior ainda não está pronta para ${boundary.unit}`);
    }
    saveRecord(cwd, 'boundary', boundary.unit, boundary, options);
  });
}
function publishState(cwd, transaction, options) {
  const current = forgeState.read(cwd, transaction.milestone);
  if (!current) throw new ControllerError('invalid-request', `STATE ausente para ${transaction.milestone}`);
  // Reapply only the owned patch.  This makes recovery preserve unrelated
  // fields written after intent while retaining the recorded logical target.
  if (transaction.after.prepared_state) {
    const stage = options?.[STARTED_SIDECAR_STAGING]
      ? (file, content) => writeAtomic(file, content, true, options) : undefined;
    forgeState.commitPreparedUpdate(cwd, transaction.milestone, transaction.after.state_patch,
      transaction.after.prepared_state, { at: transaction.created_at }, stage);
  } else forgeState.updateFields(cwd, transaction.milestone, transaction.after.state_patch);
}

function runTransaction(cwd, transaction, ownerToken, generation, options, session) {
  const phases = new Set(PHASES);
  if (!phases.has(transaction.phase)) throw new ControllerError('invalid-request', `fase de transação desconhecida: ${transaction.phase}`);
  if (transaction.phase === 'committed') return { ok: true, reason: 'already-committed', transaction: publicTransaction(transaction, cwd) };
  if (transaction.action === 'begin') {
    const target = pendingInvokedReentry(cwd, transaction.milestone);
    if (target || transaction.interruption_reentry) {
      if (!target || transaction.event.interruption_reentry_sha256 !== interruptionReentryChecksum(target, transaction)) {
        throw new ControllerError('owner-interruption-witness-invalid', 'the incomplete BEGIN lacks its exact reentry witness');
      }
      const actor = observeInvokedReentryActor(cwd, transaction.milestone, target, transaction.host_runtime, session);
      const held = assertLease(cwd, transaction.unit.key, ownerToken, generation);
      if (held.session !== actor.sessionId || held.host_runtime !== actor.hostRuntime) {
        throw new ControllerError('owner-interruption-actor-mismatch', 'reentry lease belongs to another observed actor');
      }
      assertInvokedReentrySelection(select(cwd, { milestone: transaction.milestone }, options), target);
    }
  }
  const publication = transaction.result?.resumed_publication;
  if (publication) {
    const begin = lookupRecord(cwd, 'transaction', publication.begin_key);
    if (!begin?.resumed_pause?.publication_required || begin.phase !== 'committed' || begin.action !== 'begin'
        || begin.unit.key !== transaction.unit.key || begin.milestone !== transaction.milestone
        || begin.host_runtime !== transaction.host_runtime || begin.owner_digest !== transaction.owner_digest
        || begin.lease_generation !== transaction.lease_generation
        || sha(proveResumedPublication(cwd, begin)) !== sha(publication)) {
      throw new ControllerError('execution-resume-delivery-required', 'owner publication changed after completion intent');
    }
  }
  if (publication && transaction.action === 'complete' && transaction.result?.status === 'succeeded') {
    assertCompletableSlice(cwd, transaction.milestone, transaction.unit, transaction.created_at, publication, options);
  }
  // Issue 343 U0d: an uncommitted plan-slice intent (new or recovered by resume) proves its
  // saved evidence before anything is published or republished; committed history above never is.
  assertPlanIntent(cwd, transaction);
  // Every phase that can still publish result/event/boundary/STATE is guarded
  // by the exact lease generation.  A recovered or missing lease must never
  // be treated as implicit authorization to finish an old transaction.
  const leaseRequiredPhases = new Set(['intent', 'result-published', 'event-published', 'boundary-pending', 'state-published']);
  if (leaseRequiredPhases.has(transaction.phase)) {
    assertLease(cwd, transaction.unit.key, ownerToken, generation);
  }
  if (transaction.phase === 'intent') {
    publishResult(cwd, transaction.result);
    setPhase(cwd, transaction, 'result-published', options);
  }
  if (transaction.phase === 'result-published') {
    publishEvent(cwd, transaction.milestone, transaction.event);
    setPhase(cwd, transaction, 'event-published', options);
  }
  if (transaction.phase === 'event-published') {
    publishBoundary(cwd, transaction.boundary);
    setPhase(cwd, transaction, 'boundary-pending', options);
  }
  if (transaction.phase === 'boundary-pending') {
    publishState(cwd, transaction);
    setPhase(cwd, transaction, 'state-published', options);
  }
  if (transaction.phase === 'state-published') {
    if (transaction.boundary) {
      // Record the release intent before touching the lease.  If the process
      // dies after the owner-scoped release but before the next transaction
      // checkpoint, recovery can safely observe the durable marker and finish
      // the boundary without guessing whether a lease was already removed.
      setPhase(cwd, transaction, 'lease-release-pending', options);
    } else {
      setPhase(cwd, transaction, 'lease-released', options);
    }
  }
  if (transaction.phase === 'lease-release-pending') {
    const observed = forgeLease.observe(cwd, transaction.unit.key, options || {});
    if (observed.lease) {
      assertLease(cwd, transaction.unit.key, ownerToken, generation);
      const released = forgeLease.release(cwd, transaction.unit.key, ownerToken, generation);
      if (!released.ok) throw new ControllerError('lease-owner-mismatch', `release negado: ${released.reason}`);
    }
    setPhase(cwd, transaction, 'lease-released', options);
  }
  if (transaction.phase === 'lease-released') {
    if (transaction.boundary) {
      transaction.boundary.handoff_ready = true;
      transaction.boundary.committed_at = iso(nowOf(options));
      publishBoundary(cwd, transaction.boundary);
    }
    setPhase(cwd, transaction, 'boundary-ready', options);
  }
  if (transaction.phase === 'boundary-ready') setPhase(cwd, transaction, 'committed', options);
  // Issue 343 U5: a batch member's terminal is one typed owner operation with exact effects; the
  // cohort coordinator's activity is not an owner-activity measurement of this transaction.
  if (transaction.action === 'complete' && !(options && options.batchTerminal === true)) {
    try { recordOwnerBoundaryActivity(cwd, transaction.milestone, transaction.host_runtime); } catch { /* unknown owner activity never becomes workflow authority */ }
  }
  return { ok: true, reason: 'transition-committed', transaction: publicTransaction(transaction, cwd) };
}
function publicTransaction(transaction, cwd) {
  return {
    protocol_version: transaction.protocol_version,
    idempotency_key: transaction.idempotency_key,
    action: transaction.action,
    unit: transaction.unit.key,
    milestone: transaction.milestone,
    host_runtime: transaction.host_runtime,
    phase: transaction.phase,
    result_ref: transaction.result ? path.basename(resultFile(cwd, transaction.idempotency_key)) : null,
    boundary: transaction.boundary ? clone(transaction.boundary) : null,
  };
}

function begin(cwd, request, options) {
  resolvePrefs(cwd, options); // reject preferences before even creating a mutex
  if (request && typeof request === 'object' && !Array.isArray(request) && own(request, 'members')) {
    return withMutex(cwd, 'unit-controller-transactions', () => beginMembersInside(cwd, request, options));
  }
  return withMutex(cwd, 'unit-controller-transactions', () => beginInside(cwd, request, options));
}
// Serial workflow entry only. Independent/batched low-level begin remains
// available; no request/options flag can disable this named boundary.
const SERIAL_BEGIN_CONTEXT = Symbol('serial-begin-context');
function beginSerial(cwd, request, options) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => beginInside(cwd, request, options, { serialBoundary: SERIAL_BEGIN_CONTEXT }));
}
function decideTimeAdmission(cwd, options) {
  return require('./forge-milestone-time-admission').decideAdmission(cwd, options);
}
// Issue 343 U1: the member begins of one published batch manifest (forge-execution-batch),
// in manifest order, under the ONE transaction mutex hold of begin() and without reentrance.
// Each member is the ordinary beginInside — its own time admission, gates, explicit slice,
// owner, runtime, idempotency key and lease generation — plus the member binding recorded on
// its begin. A refused member is reported, never retried; when the first member is refused
// no later member begins. A failpoint or an uncoded error propagates unchanged.
function beginMembersInside(cwd, request, options) {
  const input = object(request, 'request'), batchApi = executionBatch();
  if (!Array.isArray(input.members) || !input.members.length || input.members.length > batchApi.MAX_MEMBERS) {
    throw new ControllerError('invalid-request', 'members do batch inválidos');
  }
  // Provenance before any lease: every member is exactly a member of its published manifest
  // (same digest, key, unit, milestone, slice, host and owner); a JSON binding alone is nothing.
  const manifests = new Map();
  const manifestOf = batchId => {
    if (!manifests.has(batchId)) {
      let manifest = null;
      try { manifest = batchApi.readManifest(cwd, batchId); } catch { manifest = null; }
      manifests.set(batchId, manifest);
    }
    return manifests.get(batchId);
  };
  const members = input.members.map(entry => {
    const member = object(entry, 'member');
    const key = opaque(member.idempotency_key, 'idempotency_key', true), unit = unitFromRequest(member);
    if (!batchApi.validBinding(member.batch, key, unit)) throw new ControllerError('invalid-request', 'vínculo do membro do batch inválido');
    const manifest = manifestOf(member.batch.batch_id), listed = manifest && manifest.members[member.batch.member_index];
    const token = opaque(member.owner_token === undefined ? member.ownerToken : member.owner_token, 'owner_token', true);
    if (!listed || manifest.manifest_sha256 !== member.batch.manifest_sha256 || listed.begin_key !== key || listed.unit !== unit.key
        || manifest.milestone !== member.milestone || manifest.slice !== member.slice || manifest.owner_digest !== ownerDigest(token)
        || manifest.host_runtime !== forgeRuntime.normalizeHostRuntime(member.host_runtime === undefined ? member.hostRuntime : member.host_runtime)) {
      throw new ControllerError('record-conflict', 'membro fora do manifesto de batch publicado');
    }
    return { member, key };
  });
  // Batch workflow admission composes the serial lineage guard with the canonical
  // full manifest. A caller may request its ordered subset after real placement refusals;
  // omitted/foreign/unknown incomplete begins are never exempted by JSON membership.
  const manifest = manifests.size === 1 ? [...manifests.values()][0] : null;
  if (!manifest || members.some(({ member }, index) => index > 0 && member.batch.member_index <= members[index - 1].member.batch.member_index)) {
    throw new ControllerError('record-conflict', 'batch requests must be an ordered subset of one canonical manifest');
  }
  const requested = new Map(members.map(({ member, key }) => [key, member]));
  const incomplete = incompleteUnits(cwd, manifest.milestone).filter(row => {
    const member = requested.get(row.idempotency_key), listed = member && manifest.members[member.batch.member_index];
    const foreign = !listed || row.action !== 'begin' || row.unit.key !== listed.unit || row.milestone !== manifest.milestone
      || row.host_runtime !== manifest.host_runtime || row.owner_digest !== manifest.owner_digest
      || !executionBatch().validBinding(row.batch, row.idempotency_key, row.unit)
      || stableStringify(row.batch) !== stableStringify(executionBatch().memberBinding(manifest, listed));
    if (foreign) return true;
    // A committed begin is not completion, and its historical no-op replay does
    // not assert a live lease. Validate every exempt sibling BEFORE any new begin.
    // lookupRecord revalidates canonical storage checksums; use the recorded
    // generation and the same ownership-only lease primitive as canonical replay.
    // An expired but identically owned lease remains valid here; never infer death.
    const current = lookupRecord(cwd, 'transaction', row.idempotency_key);
    if (!current || sha(current) !== sha(row)) throw new ControllerError('record-conflict', 'batch begin changed during lineage admission');
    if (member.generation !== undefined && member.generation !== row.lease_generation) {
      throw new ControllerError('lease-owner-mismatch', 'batch replay generation differs from its begin');
    }
    assertLease(cwd, row.unit.key, member.owner_token === undefined ? member.ownerToken : member.owner_token, row.lease_generation);
    return false;
  });
  if (incomplete.length) {
    if (incomplete.some(row => members.some(({ member }) => row.unit.key === unitFromRequest(member).key)
      && forgeLease.observe(cwd, row.unit.key, options || {}).reason === 'lease-active')) {
      throw new ControllerError('lease-active', 'selected batch unit already has an active foreign lease');
    }
    throw new ControllerError('unit-incomplete', 'settle or resume the existing unit before batch advance', {
      units: incomplete.map(row => ({ idempotency_key: row.idempotency_key, unit: row.unit, begin_checksum: sha(row),
        generation: row.lease_generation, milestone: row.milestone, host_runtime: row.host_runtime, owner_digest: row.owner_digest })) });
  }
  const outcomes = [];
  for (const [index, { member, key }] of members.entries()) {
    try {
      outcomes.push({ ok: true, idempotency_key: key, result: beginInside(cwd, member, options, { batch: member.batch }) });
    } catch (error) {
      if (!error || typeof error.code !== 'string' || error.code === 'CONTROLLER_FAILPOINT') throw error;
      outcomes.push({ ok: false, idempotency_key: key, error });
      if (index === 0) break;
    }
  }
  return { ok: outcomes[0].ok === true, reason: 'batch-members', members: outcomes };
}
function beginInside(cwd, request, options, extra = {}) {
  const ownerWindow = require('./forge-owner-transport-window');
  if (ownerWindow.readRetainedSidecarRecovery(cwd, ownerWindow.currentPublicationGuard(cwd, true))) {
    throw new ControllerError('owner-interruption-pending', 'retained sidecar publication is pending');
  }
  const serialBoundary = extra.serialBoundary === SERIAL_BEGIN_CONTEXT;
  const input = object(request, 'request');
  if (own(input, 'workflow_binding')) throw new ControllerError('invalid-request', 'workflow binding is emitted by canonical serial entry');
  const originalWorkflow = serialBoundary && options && own(options, 'workflow')
    ? workflowProjection(options.workflow) : null;
  const selection = input.unit ? { ok: true, milestone: input.milestone, unit: unitFromRequest(input), slice: input.slice || null }
    : select(cwd, input, options);
  if (!selection.ok) return selection;
  const unit = selection.unit;
  const ownerToken = opaque(input.owner_token === undefined ? input.ownerToken : input.owner_token, 'owner_token', true);
  const hostRuntime = forgeRuntime.normalizeHostRuntime(input.host_runtime === undefined ? input.hostRuntime : input.host_runtime);
  const key = transactionKey(input, 'begin', unit);
  const existing = lookupRecord(cwd, 'transaction', key);
  if (!existing && forgeRuns.get(cwd, input.milestone)?.owner_resume_history?.at(-1)?.file_lock_cleanup) {
    throw new ControllerError('owner-resume-file-lock-cleanup-required', 'finish the stopped-owner transfer before starting a unit');
  }
  if (input.question_resume_from !== undefined) {
    const origin = serialBoundary && readPauseOrigin(cwd, input.question_resume_from);
    if (origin?.kind !== 'question' || origin.paused.milestone !== input.milestone || origin.paused.unit.key !== unit.key
        || key !== 'forge-orchestrate-resume:' + origin.paused.idempotency_key
        || sha(lookupRecord(cwd, 'boundary', unit.key)) !== sha(origin.paused.boundary)) {
      throw new ControllerError('unit-identity-mismatch', 'resume requires the exact durable question');
    }
  }
  const suppliedPatch = input.state_patch || input.statePatch || {};
  const hasPatchedSlice = own(suppliedPatch, 'active_slice');
  if (unit.type === 'execute-task' && hasPatchedSlice
    && (typeof suppliedPatch.active_slice !== 'string' || !suppliedPatch.active_slice.trim() || suppliedPatch.active_slice === '—')) {
    throw new ControllerError('unit-identity-mismatch', 'slice da task ausente no patch');
  }
  const declaredSlice = input.slice || (hasPatchedSlice ? suppliedPatch.active_slice : null);
  const effectiveSlice = existing ? existing.after.state.active_slice : hasPatchedSlice ? suppliedPatch.active_slice
    : forgeState.read(cwd, input.milestone)?.active_slice;
  if (existing && (existing.unit.key !== unit.key || existing.milestone !== input.milestone || existing.action !== 'begin'
    || declaredSlice && declaredSlice !== existing.after.state.active_slice)) {
    throw new ControllerError('record-conflict', 'idempotency_key pertence a outra operação');
  }
  // Issue 343 U1: a batch member begin replays only under its own manifest member binding, and
  // no other begin request (single path, CLI or JSON) adopts or strips that binding.
  const boundBatch = extra && extra.batch ? extra.batch : null;
  if (existing && (own(existing, 'batch') || boundBatch)
      && stableStringify(own(existing, 'batch') ? existing.batch : null) !== stableStringify(boundBatch)) {
    throw new ControllerError('record-conflict', 'begin pertence a outro membro de batch');
  }
  if (input.slice && input.slice !== effectiveSlice
    || input.slice && suppliedPatch.active_slice && input.slice !== suppliedPatch.active_slice) {
    throw new ControllerError('unit-identity-mismatch', 'slice declarada diverge do estado da unidade');
  }
  if (!existing) executionBatch().assertPostUnitBoundary(cwd);
  const availabilitySlice = unit.type === 'execute-task' ? (effectiveSlice === '—' ? null : effectiveSlice) : input.slice;
  assertUnitAvailable(cwd, input.milestone, unit, availabilitySlice, options);
  let serialResumed = null, decomposed = null, parentVerification = null;
  const resumeVerification = serialBoundary && input.resume_from ? legacyResumeVerification(cwd, input.resume_from, unit) : undefined;
  const suppliedVerification = input.decomposition_verification_from;
  if (resumeVerification && suppliedVerification !== undefined
      && sha(suppliedVerification) !== sha(resumeVerification.original)
      && sha(suppliedVerification) !== sha(resumeVerification.current)) {
    throw new ControllerError('record-conflict', 'legacy resume verification differs from the paused recovery');
  }
  const requestedVerification = resumeVerification?.current ?? suppliedVerification;
  if (requestedVerification === undefined && unit.type === 'execute-task' && availabilitySlice
      && requiresLegacyParentVerification(cwd, input.milestone, availabilitySlice, unit.id)) {
    throw new ControllerError('decomposition-verification-required', 'legacy parent requires its verification binding');
  }
  if (existing?.decomposition_verification && requestedVerification === undefined) throw new ControllerError('record-conflict', 'parent verification binding cannot be stripped');
  if (requestedVerification !== undefined) {
    if (!serialBoundary) throw new ControllerError('unit-identity-mismatch', 'parent verification uses canonical serial entry');
    parentVerification = decompositionVerification(cwd, { ...input, slice: availabilitySlice,
      decomposition_verification_from: requestedVerification }, unit, ownerToken, hostRuntime);
    if (existing && sha(existing.decomposition_verification) !== sha(parentVerification)) throw new ControllerError('record-conflict', 'parent verification changed');
  }
  if (existing?.decomposition_entry && input.decomposition_from === undefined) throw new ControllerError('record-conflict', 'the decompose continuation binding cannot be stripped');
  if (input.decomposition_from !== undefined) {
    if (!serialBoundary) throw new ControllerError('unit-identity-mismatch', 'decompose requires canonical serial entry');
    decomposed = decompositionEntry(cwd, { ...input, slice: availabilitySlice }, unit, ownerToken, hostRuntime, options);
    if (existing && sha(existing.decomposition_entry) !== sha(decomposed)) throw new ControllerError('record-conflict', 'decompose entry changed');
  }
  if (serialBoundary) {
    if (existing?.resumed_pause) { validatePausedEntry(cwd, existing, options); serialResumed = existing.resumed_pause; }
    else serialResumed = resumedPause(cwd, input, unit, options);
    const incomplete = incompleteUnits(cwd, input.milestone).filter(row => row.idempotency_key !== key
      && row.idempotency_key !== serialResumed?.key && row.idempotency_key !== decomposed?.pause_key);
    if (incomplete.length) {
      // Preserve the real unit lease refusal when another owner contests that
      // same unit. A different unfinished unit still blocks historical S02 replay.
      if (incomplete.some(row => row.unit.key === unit.key) && forgeLease.observe(cwd, unit.key, options || {}).reason === 'lease-active') {
        throw new ControllerError('lease-active', 'selected unit already has an active lease');
      }
      throw new ControllerError('unit-incomplete', 'settle or resume the existing unit before serial advance', {
        existing_begin: existing ? { idempotency_key: key, phase: existing.phase, begin_checksum: sha(existing),
          generation: existing.lease_generation, owner_digest: existing.owner_digest, host_runtime: existing.host_runtime,
          milestone: existing.milestone, unit: existing.unit.key } : null,
        units: incomplete.map(row => ({ idempotency_key: row.idempotency_key, unit: row.unit, action: row.action,
          begin_checksum: sha(row), generation: row.lease_generation, milestone: row.milestone, host_runtime: row.host_runtime, owner_digest: row.owner_digest })) });
    }
    fail(options, 'serial-lineage-checked');
  }
  if (existing && own(existing, 'workflow_binding') && originalWorkflow
      && stableStringify(originalWorkflow) !== stableStringify(workflowProjection({
        mode: existing.workflow_binding.mode, workflow_id: existing.workflow_binding.workflow_id }))) {
    throw new ControllerError('record-conflict', 'original workflow cannot be rebound');
  }
  // A legacy BEGIN is never retrofitted when replayed by a newer loop.
  if (existing) return runTransaction(cwd, existing, ownerToken,
    input.generation || (serialBoundary || boundBatch ? existing.lease_generation : undefined), options, input.session);
  const interrupted = pendingInvokedReentry(cwd, input.milestone);
  let reentrySession;
  if (interrupted) {
    const run = forgeRuns.get(cwd, input.milestone);
    assertInvokedReentryQuestions(cwd, input.milestone, run);
    assertInvokedReentrySelection(select(cwd, { milestone: input.milestone }, options), interrupted);
    assertInvokedReentrySelection({ ok: !boundBatch && input.resume_from === undefined && input.decomposition_from === undefined,
      unit, slice: availabilitySlice }, interrupted);
    reentrySession = observeInvokedReentryActor(cwd, input.milestone, interrupted, hostRuntime, input.session).sessionId;
  }
  const otherPending = pendingTransactions(cwd);
  if (otherPending.length) throw new ControllerError('transaction-pending', 'recovery obrigatório antes de novo begin');
  const resumed = serialBoundary ? serialResumed : resumedPause(cwd, input, unit, options);
  const admission = decideTimeAdmission(cwd,
    { milestone: input.milestone, unit, key, now: options && options.now, kind: 'begin' });
  if (!admission.allowed) throw new ControllerError(admission.reason_code, 'Entrada recusada pelo contrato de tempo da milestone', admission.details);
  // After replay and beside budget admission: an explicit unit, an injected
  // inventory or a stale snapshot cannot bypass the owner's S02 state.
  const estimateBegin = unit.type === 'estimate-milestone' && resumed
    ? lookupRecord(cwd, 'transaction', resumed.begin_key) : null;
  assertTimeOptionAdmission(cwd, input.milestone, unit, key, availabilitySlice, options,
    estimateBegin ? { beginKey: originalEstimateKey(cwd, estimateBegin) } : undefined);
  // Issue 343 U0d, read-only and independent of the time contract: a new execute-task begin
  // needs its slice's enrolled generation current; a new plan-slice begin is classified for
  // enrollment. Both decide before any path probe, lease or record.
  const recordMilestone = opaque(input.milestone, 'milestone', true); // the form makeTransaction records
  if (unit.type === 'execute-task') assertExecuteGeneration(cwd, recordMilestone, availabilitySlice);
  const enrolled = planBeginEnrolled(cwd, recordMilestone, unit);
  preflightPaths(cwd, key, unit.key, input.milestone);
  try { recordOwnerBoundaryActivity(cwd, input.milestone, hostRuntime); } catch { /* measurement remains unknown; no workflow decision changes */ }
  const acquired = forgeLease.acquire(cwd, unit.key, {
    ownerToken,
    requestId: key,
    hostRuntime,
    session: reentrySession ?? input.session,
    ttlMs: input.ttl_ms || input.ttlMs,
    graceMs: input.grace_ms || input.graceMs,
    now: options && options.now,
  });
  if (!acquired.ok) throw new ControllerError(acquired.reason === 'lease-active' ? 'lease-active' : 'lease-required', `acquire negado: ${acquired.reason}`);
  let transaction;
  try {
    fail(options, 'before-make-transaction');
    transaction = makeTransaction(cwd, input, 'begin', unit, key, ownerToken, acquired.generation, hostRuntime, nowOf(options));
    if (interrupted) {
      transaction.interruption_reentry = { terminal_sha256: interrupted.terminal_sha256, actor: clone(interrupted.actor) };
      transaction.event.interruption_reentry_sha256 = interruptionReentryChecksum(transaction.interruption_reentry, transaction);
    }
    if (originalWorkflow) {
      transaction.workflow_binding = workflowBinding(transaction, originalWorkflow);
      transaction.event.workflow_binding_sha256 = sha(transaction.workflow_binding);
      assertWorkflowBinding(transaction);
    }
    if (resumed) transaction.resumed_pause = resumed;
    if (decomposed) transaction.decomposition_entry = decomposed;
    if (parentVerification) transaction.decomposition_verification = parentVerification;
    if (admission.record || admission.decision === 'boundary-continuation' && admission.details.contract !== 'absent') {
      transaction.time_admission = admission.record || { decision: admission.decision, ...admission.details };
    }
    // The enrollment of this real begin: its key, lease generation, owner digest and owner.
    if (enrolled) transaction.plan_generation = clone(planGenerationOf(cwd, transaction.milestone, unit, key, acquired.generation, ownerToken));
    // Issue 343 U1: the member binding of a batch begin (validated again on every read).
    if (boundBatch) transaction.batch = clone(boundBatch);
    saveTransaction(cwd, transaction, nowOf(options), options);
  } catch (error) {
    let durable;
    try {
      durable = lookupRecord(cwd, 'transaction', key) || lookupRecord(cwd, 'result', key);
    } catch (inspectionError) {
      error.reconciliation = { required: true, reason: 'durability-ambiguous', cause: inspectionError.message };
      throw error;
    }
    if (durable || acquired.reason !== 'acquired') {
      error.reconciliation = { required: true, reason: durable ? 'durable-record' : 'reused-lease' };
    } else {
      try {
        fail(options, 'before-rollback-release');
        const released = forgeLease.release(cwd, unit.key, ownerToken, acquired.generation, { requestId: key });
        error.rollback = released;
        if (!released.ok) error.reconciliation = { required: true, reason: released.reason };
      } catch (releaseError) {
        error.reconciliation = { required: true, reason: 'rollback-failed', cause: releaseError.message };
      }
    }
    throw error;
  }
  fail(options, 'after-intent');
  const output = runTransaction(cwd, transaction, ownerToken, acquired.generation, options, input.session);
  output.owner_token = ownerToken;
  output.generation = acquired.generation;
  return output;
}

function transition(cwd, request, options) {
  resolvePrefs(cwd, options);
  const input = object(request, 'request');
  if (assertAction(input.action) === 'begin') return begin(cwd, input, options);
  return withMutex(cwd, 'unit-controller-transactions', () => transitionInside(cwd, request, options));
}
function transitionInside(cwd, request, options, verifiedPartial = false) {
  const input = object(request, 'request');
  const action = assertAction(input.action);
  const unit = unitFromRequest(input);
  const ownerToken = opaque(input.owner_token === undefined ? input.ownerToken : input.owner_token, 'owner_token', true);
  const generation = opaque(input.generation, 'generation', true);
  const hostRuntime = forgeRuntime.normalizeHostRuntime(input.host_runtime === undefined ? input.hostRuntime : input.host_runtime);
  const key = transactionKey(input, action, unit);
  const existing = lookupRecord(cwd, 'transaction', key);
  if (existing && (existing.unit.key !== unit.key || existing.milestone !== input.milestone || existing.action !== action)) {
    throw new ControllerError('record-conflict', 'idempotency_key pertence a outra operação');
  }
  if (existing) return runTransaction(cwd, existing, ownerToken, generation, options);
  const otherPending = pendingTransactions(cwd);
  if (otherPending.length) throw new ControllerError('transaction-pending', 'recovery obrigatório antes de nova transição');
  const held = assertLease(cwd, unit.key, ownerToken, generation);
  const success = action === 'complete' && completionSucceeds(input);
  const resumedBegin = (success || action === 'pause') && held.request_id?.startsWith('forge-orchestrate-resume-execution:')
    ? lookupRecord(cwd, 'transaction', held.request_id) : null;
  let resumedPublication;
  if (resumedBegin?.resumed_pause?.publication_required) {
    if (resumedBegin.phase !== 'committed' || resumedBegin.action !== 'begin' || resumedBegin.unit.key !== unit.key
        || resumedBegin.milestone !== input.milestone || resumedBegin.host_runtime !== hostRuntime
        || resumedBegin.owner_digest !== ownerDigest(ownerToken) || resumedBegin.lease_generation !== generation) {
      throw new ControllerError('unit-identity-mismatch', 'completion differs from the resumed begin');
    }
    if (success) resumedPublication = proveResumedPublication(cwd, resumedBegin);
    else if (!verifiedPartial && readPublisherRecord(publisherRecordFile(cwd, resumedBegin, 'started'))) {
      if (!readPublisherRecord(publisherRecordFile(cwd, resumedBegin))) {
        throw new ControllerError('resumed-publisher-unsettled', 'the registered publisher requires measured reconciliation');
      }
      proveResumedPublication(cwd, resumedBegin);
    }
  }
  // Legacy recovery never accepts a pre-recovery delivery, even through the
  // public controller API rather than the workflow's current-delivery gate.
  if (success && unit.type === 'execute-task') {
    const begin = held.request_id ? lookupRecord(cwd, 'transaction', held.request_id) : null;
    if (begin?.decomposition_verification?.kind === 'legacy-recovery') {
      if (begin.phase !== 'committed' || begin.action !== 'begin' || begin.milestone !== input.milestone
          || begin.unit.key !== unit.key || begin.lease_generation !== generation
          || begin.owner_digest !== ownerDigest(ownerToken) || begin.host_runtime !== hostRuntime) {
        throw new ControllerError('unit-identity-mismatch', 'completion differs from the legacy recovery begin');
      }
      const mutation = require('./forge-plan-validation').readDecompositionAdmission(cwd, begin.decomposition_verification.mutation_ref);
      const effective = legacyDecompositionRecord(cwd, mutation, begin.decomposition_verification.children, 'completion');
      if (effective?.record_sha256 !== begin.decomposition_verification.recovery_sha256) {
        throw new ControllerError('record-conflict', 'legacy completion belongs to another recovery revision');
      }
      const proof = require('./forge-milestone-time-clock').readCurrentTaskDelivery({ cwd, milestone: begin.milestone,
        slice: begin.after.state.active_slice, task: unit.id, begunAt: begin.created_at, completedAt: nowOf(options) });
      if (proof.status !== 'proven') throw new ControllerError('execution-delivery-required', 'legacy parent needs a new current delivery bound to its begin');
      input.result = { ...input.result, output: { ...input.result?.output, owner_delivery_proof: {
        begin_key: begin.idempotency_key, begin_sha256: sha(begin), proof_kind: proof.proof_kind,
        current_source_conformity: proof.current_source_conformity, delivery_fingerprint: proof.fingerprint,
        captures: proof.captures.map(c => ({ reference: c.reference, sha256: c.sha256, captured_at: c.captured_at })) } } };
    }
  }
  // Issue 343 U0d: a new successful plan-slice completion of an enrolled lineage admits the
  // owner plan first; a refusal leaves no intent and the lease held for a corrected plan.
  const planValidationRecord = success && unit.type === 'plan-slice'
    ? admitPlanCompletion(cwd, opaque(input.milestone, 'milestone', true), unit, generation, ownerToken, hostRuntime, options) : null;
  if (planValidationRecord) fail(options, 'after-plan-validation');
  const completedAt = nowOf(options);
  if (success) assertCompletableSlice(cwd, input.milestone, unit, completedAt, resumedPublication, options);
  const transaction = makeTransaction(cwd, input, action, unit, key, ownerToken, generation, hostRuntime, completedAt,
    { planValidation: planValidationRecord, resumedPublication });
  if (options && options.batchTerminalState) transaction.after.prepared_state = clone(options.batchTerminalState);
  saveTransaction(cwd, transaction, nowOf(options), options);
  fail(options, 'after-intent');
  return runTransaction(cwd, transaction, ownerToken, generation, options);
}
// ── Issue 343 U5: the controller-terminal seam of a batch member (B5) ─────────
//
// The serial consolidation of forge-execution-batch acknowledges a member through THIS controller's
// own complete transaction, never a copy of it. prepareBatchTerminal (under the transaction mutex,
// writing nothing) builds that transaction at one fixed instant and returns the exact final effects
// the unchanged runTransaction leaves at that instant: the transaction, result and boundary records,
// the milestone event stream, the released lease (absent) and canonical STATE bytes at prepared_at.
// commitBatchTerminal runs transitionInside at the same instant with that exact STATE pre/postimage, so its
// readback is exactly those effects, and a replay resumes the same transaction. The begin must be the
// committed batch member begin of this owner and host; the prepared request carries no owner token
// (the caller supplies it again to commit) and nothing here is read from caller JSON as authority.
const BATCH_TERMINAL_KEYS = Object.freeze(['milestone', 'unit', 'begin_key', 'host_runtime', 'prepared_at', 'output']);
const BATCH_TERMINAL_PREPARED_KEY = 'prepared_state';
function batchTerminalInput(cwd, input, ownerToken) {
  const value = object(input, 'request');
  if (Object.keys(value).some(key => !BATCH_TERMINAL_KEYS.includes(key) && key !== BATCH_TERMINAL_PREPARED_KEY) || BATCH_TERMINAL_KEYS.some(key => !own(value, key))) {
    throw new ControllerError('invalid-request', 'pedido terminal do membro do batch inválido');
  }
  const token = opaque(ownerToken, 'owner_token', true);
  const milestone = opaque(value.milestone, 'milestone', true);
  const unit = unitFromRequest({ unit: value.unit });
  const hostRuntime = forgeRuntime.normalizeHostRuntime(value.host_runtime);
  const beginKey = opaque(value.begin_key, 'begin_key', true);
  const at = typeof value.prepared_at === 'string' ? Date.parse(value.prepared_at) : NaN;
  if (!Number.isFinite(at) || iso(at) !== value.prepared_at) throw new ControllerError('invalid-request', 'prepared_at inválido');
  const begin = lookupRecord(cwd, 'transaction', beginKey);
  if (!begin || begin.action !== 'begin' || begin.phase !== 'committed' || !own(begin, 'batch')
      || !executionBatch().validBinding(begin.batch, beginKey, begin.unit) || begin.unit.key !== unit.key || begin.milestone !== milestone
      || begin.host_runtime !== hostRuntime || begin.owner_digest !== ownerDigest(token)) {
    throw new ControllerError('unit-identity-mismatch', 'o begin do membro do batch diverge do pedido terminal');
  }
  return { at, unit, request: { action: 'complete', milestone, unit: unit.key, host_runtime: hostRuntime, owner_token: token,
    generation: begin.lease_generation, idempotency_key: `${beginKey}:complete`, result: { status: 'succeeded', output: value.output } } };
}
// The exact bytes writeAtomic publishes for a record that has no legacy copy.
function recordBytes(record) { return `${JSON.stringify({ ...record, storage_checksum: sha(record) }, null, 2)}\n`; }
function fileDigest(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch (error) { if (error && error.code === 'ENOENT') return null; throw error; }
}
function ownerPath(cwd, file) { return path.relative(cwd, file).split(path.sep).join('/'); }
function prepareBatchTerminal(cwd, input, ownerToken, options) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => {
    const { at, unit, request } = batchTerminalInput(cwd, input, ownerToken);
    const key = request.idempotency_key;
    if (lookupRecord(cwd, 'transaction', key)) throw new ControllerError('transaction-pending', 'o terminal deste membro já começou');
    if (pendingTransactions(cwd).length) throw new ControllerError('transaction-pending', 'recovery obrigatório antes do terminal do batch');
    assertLease(cwd, unit.key, request.owner_token, request.generation);
    const transaction = makeTransaction(cwd, request, 'complete', unit, key, request.owner_token, request.generation, request.host_runtime, at);
    if (own(input, BATCH_TERMINAL_PREPARED_KEY)) throw new ControllerError('invalid-request', 'terminal request is already prepared');
    const preparedState = forgeState.prepareUpdateFields(cwd, transaction.milestone, transaction.after.state_patch, { at: iso(at) });
    transaction.after.prepared_state = clone(preparedState);
    // The final record runTransaction leaves: committed, its boundary handed off at the same instant.
    const final = clone(transaction);
    final.phase = 'committed'; final.updated_at = iso(at);
    if (final.boundary) { final.boundary.handoff_ready = true; final.boundary.committed_at = iso(at); }
    const events = eventsFile(cwd, transaction.milestone), stream = readEvents(events);
    const content = `${stream.concat({ ...transaction.event, sequence: stream.length + 1 }).map(item => JSON.stringify(item)).join('\n')}\n`;
    const transactionPath = transactionFile(cwd, key), result = resultFile(cwd, key), boundary = boundaryFile(cwd, unit.key);
    const state = forgeState.statePath(cwd, transaction.milestone), lease = forgeLease.leaseFile(cwd, unit.key);
    const effects = [
      { path: ownerPath(cwd, transactionPath), before: fileDigest(transactionPath), after: { sha256: sha(recordBytes(final)) } },
      { path: ownerPath(cwd, result), before: fileDigest(result), after: { sha256: sha(recordBytes(transaction.result)) } },
      { path: ownerPath(cwd, events), before: fileDigest(events), after: { sha256: sha(content) } },
      { path: ownerPath(cwd, boundary), before: fileDigest(boundary), after: { sha256: sha(recordBytes(final.boundary)) } },
      { path: ownerPath(cwd, state), before: preparedState.before_sha256, after: { sha256: preparedState.after_sha256 } },
      { path: ownerPath(cwd, lease), before: fileDigest(lease), after: null },
    ];
    return { prepared_at: iso(at), effects, request: { ...clone(input), prepared_state: clone(preparedState) } };
  });
}
function commitBatchTerminal(cwd, input, ownerToken, options) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => {
    const { at, request } = batchTerminalInput(cwd, input, ownerToken);
    if (!own(input, BATCH_TERMINAL_PREPARED_KEY)) throw new ControllerError('invalid-request', 'exact prepared STATE required');
    const existing = lookupRecord(cwd, 'transaction', request.idempotency_key);
    if (existing) {
      if (!existing.after.prepared_state || sha(existing.after.prepared_state) !== sha(input.prepared_state)) {
        throw new ControllerError('record-conflict', 'prepared STATE differs from terminal transaction');
      }
    } else {
      const candidate = makeTransaction(cwd, request, 'complete', unitFromRequest(request), request.idempotency_key,
        request.owner_token, request.generation, request.host_runtime, at);
      forgeState.assertPreparedUpdate(cwd, request.milestone, candidate.after.state_patch, input.prepared_state, { at: iso(at) });
    }
    return transitionInside(cwd, request, { ...(options || {}), now: () => at, batchTerminal: true, batchTerminalState: clone(input.prepared_state) });
  });
}

function persistResult(cwd, request, options) { return transition(cwd, { ...request, action: 'persist-result' }, options); }
function complete(cwd, request, options) { return transition(cwd, { ...request, action: 'complete' }, options); }
function pause(cwd, request, options) { return transition(cwd, { ...request, action: 'pause' }, options); }
function failUnit(cwd, request, options) { return transition(cwd, { ...request, action: 'fail' }, options); }
function expireSafe(cwd, request, options) { return transition(cwd, { ...request, action: 'expired-safe' }, options); }

function resume(cwd, request, options) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => resumeInside(cwd, request, options));
}
function resumeInside(cwd, request, options) {
  const input = request || {};
  const records = input.idempotency_key
    ? [lookupRecord(cwd, 'transaction', input.idempotency_key)].filter(Boolean)
    : pendingTransactions(cwd);
  const results = [];
  for (const record of records) {
    if (record.terminal_failure || record.linked_entry) throw new ControllerError('linked-operation-required', 'replay exige operação vinculada e adapters vivos');
    const ownerToken = input.owner_token === undefined ? input.ownerToken : input.owner_token;
    const generation = input.generation || record.lease_generation;
    results.push(runTransaction(cwd, record, ownerToken, generation, options, input.session));
  }
  return { ok: true, reason: records.length ? 'transition-committed' : 'already-committed', recovered: results.length, results };
}

// A local task key has no slice identity in a claim. Authenticate the exact
// completed task plan first, then compare canonical declaration sets. Claim
// birth is provenance data from the canonical caller, not a signature: a
// newer claim or an ambiguous repeated local key cannot reuse this boundary.
function heldClaimPlanScope(cwd, tx, proof, heldClaim, contract, records) {
  const codeRoots=require('./forge-code-roots'), delivery=require('./forge-delivery');
  const reject=detail=>{throw new ControllerError('boundary-not-transferable',detail);};
  const completionAt=Date.parse(tx.event?.ts);
  if (!Number.isFinite(completionAt) || !(heldClaim.at>0 && heldClaim.at<completionAt)) reject('held claim completion time is not attributable');
  const journal=readEvents(eventsFile(cwd,tx.milestone));
  for (const other of records) {
    if (other.milestone!==tx.milestone || other.unit?.key!==tx.unit.key || other.action!=='complete' || other.phase!=='committed'
        || other.result?.status!=='succeeded' || other.after?.state?.active_slice===tx.after.state.active_slice) continue;
    const events=journal.filter(row=>row.idempotency_key===other.idempotency_key), at=Date.parse(other.event?.ts);
    const published=events.length===1?{...events[0]}:null;if(published)delete published.sequence;
    if (!/^S\d{2,}$/.test(other.after?.state?.active_slice||'') || other.boundary?.kind!=='completed' || other.boundary.handoff_ready!==true
        || !Number.isFinite(at) || !published || sha(published)!==sha(other.event)) {
      reject('held claim repeated local task history is unproven');
    }
    if (heldClaim.at<=at) reject('held claim repeated local task scope is ambiguous');
  }
  const slice=tx.after.state.active_slice, task=tx.unit.id, base=`.gsd/milestones/${tx.milestone}/slices/${slice}/tasks/${task}`;
  const planReference=`${base}/${task}-PLAN.md`, deliveryReference=`${base}/${task}-DELIVERY.json`;
  const read=reference=>{
    const file=path.resolve(cwd,reference), observed=require('./forge-autonomy-sources').readBoundedStableFile(file,2*1024*1024,{expectedReal:file});
    if(observed.error)throw new ControllerError('record-conflict','held claim plan evidence changed');return observed.buffer;
  };
  const deliveryBytes=read(deliveryReference), planBytes=read(planReference);let stored;
  try{stored=JSON.parse(deliveryBytes.toString('utf8'));}catch{throw new ControllerError('record-conflict','held claim plan evidence changed');}
  if (proof.reference!==deliveryReference || stored.delivery_fingerprint!==proof.fingerprint
      || delivery.finalizeOutput(stored).delivery_fingerprint!==proof.fingerprint
      || delivery.unitKey(stored.unit)!==delivery.unitKey({type:'task',id:task,slice,milestone:tx.milestone})
      || stored.plan?.reference!==planReference || stored.plan.fingerprint!==codeRoots.digest(planBytes)) {
    reject('held claim exact task plan is not authenticated');
  }
  try {
    const measured=contract||codeRoots.singleContract(cwd,heldClaim.code_dir);
    // Observe historical declarations; do not re-admit an old task as a new
    // plan merely to read its known writes. Missing writes remain unknown.
    const fields=require('./forge-must-haves').parseExecutionFields(planBytes.toString('utf8')), modern=fields.roots_schema!==undefined;
    if (!Array.isArray(fields.writes)||!fields.writes.length) reject('held claim task writes are unproven');
    if (modern) {
      if(String(fields.roots_schema)!=='2')reject('held claim task roots are unproven');
      const declaredRoots=codeRoots.validateContract({schema_version:2,owner:measured.owner,primary_root_id:fields.primary_root_id,code_roots:fields.code_roots});
      if(codeRoots.digest(declaredRoots)!==codeRoots.digest(measured))reject('held claim task roots differ');
    }else if(measured.code_roots.length!==1)reject('held claim legacy task roots are ambiguous');
    const writes=fields.writes.map(value=>codeRoots.wire(codeRoots.resolvePath(measured,value,{legacy:!modern})));
    const declared=heldClaim.paths.map(value=>codeRoots.wire(codeRoots.resolvePath(measured,value,{legacy:heldClaim.schema_version!==2})));
    const normalized=rows=>[...new Set(rows.map(row=>JSON.stringify([row.root_id,codeRoots.key(row.path)])))].sort();
    if (sha(normalized(declared))!==sha(normalized(writes))) reject('held claim differs from the authenticated task writes');
  } catch(error) { if(error instanceof ControllerError)throw error;reject('held claim task writes are unproven'); }
  return()=>{if(!read(planReference).equals(planBytes)||!read(deliveryReference).equals(deliveryBytes))throw new ControllerError('record-conflict','held claim plan evidence changed');};
}

// A recipient of an uninvoked-begin interruption can stop before opening its new
// begin. The unit then retains its claim on a verified administrative boundary,
// not on a completion. Only that exact, witnessed, never-invoked interruption of
// the claimed task can carry the retained claim to the next owner; nothing it did
// is accepted and the claim bytes are preserved, never re-recorded.
function verifyInterruptedClaimBoundary(cwd, terminalKey, heldClaim) {
  const tx=lookupRecord(cwd,'transaction',terminalKey), boundary=tx?.boundary;
  if (!tx || tx.phase!=='committed' || tx.action!=='expired-safe' || tx.result?.status!=='cancelled'
      || tx.result?.reason_code!=='owner-stopped-uninvoked-begin' || tx.result?.output?.artifacts_accepted!==false
      || tx.result?.output?.provider_called!==false || boundary?.kind!=='expired-safe' || boundary.handoff_ready!==true
      || boundary.idempotency_key!==terminalKey || !boundary.committed_at || boundary.milestone!==tx.milestone
      || !tx.owner_interruption || !witnessedOwnerInterruption(cwd,tx)) throw new ControllerError('boundary-not-transferable','uninvoked interruption boundary is not proven');
  const basis=readRecordJson(interruptionFile(cwd,tx.owner_interruption.operation_id));
  if (!uninvokedSingleInterruption(basis) || basis.targets[0].terminal_key!==terminalKey
      || basis.targets[0].begin_key!==tx.owner_interruption.target_begin) throw new ControllerError('boundary-not-transferable','interruption is not a single uninvoked begin');
  const result=lookupRecord(cwd,'result',terminalKey);
  const events=readEvents(eventsFile(cwd,tx.milestone)).filter(row=>row.idempotency_key===terminalKey);
  const event=events.length===1?{...events[0]}:null;if(event)delete event.sequence;
  if (!result || sha(result)!==boundary.result_checksum || !event || sha(event)!==boundary.event_checksum
      || sha(event)!==sha(tx.event)) throw new ControllerError('record-conflict','interruption evidence changed');
  const claims=require('./forge-write-claim');
  try { claims.validateHeldClaim(heldClaim); } catch { throw new ControllerError('boundary-not-transferable','held claim is invalid'); }
  // The interruption manifest pinned the exact claim it settled; any rewrite
  // (other paths, contract, generation or baselines) no longer matches.
  if (!heldClaim.paths.length || heldClaim.unit!==tx.unit.key || tx.unit.type!=='execute-task' || !LOCAL_TASK_ID.test(tx.unit.id || '')
      || typeof basis.claim_sha256!=='string' || basis.claim_sha256!==sha(heldClaim)) {
    throw new ControllerError('boundary-not-transferable','held claim is not the exact claim of the interrupted task');
  }
  const codeRoots=require('./forge-code-roots');
  try {
    const contract=heldClaim.schema_version===2 ? codeRoots.validateContract(heldClaim.execution_contract,{owner:cwd,revalidate:true}) : null;
    const primary=contract ? contract.code_roots.find(root=>root.id===contract.primary_root_id).path : heldClaim.code_dir;
    if (typeof heldClaim.code_dir!=='string' || !primary
        || codeRoots.key(fs.realpathSync.native(heldClaim.code_dir))!==codeRoots.key(fs.realpathSync.native(primary))) throw new Error('root');
  } catch { throw new ControllerError('boundary-not-transferable','held claim roots are not current'); }
  return { unit: tx.unit.key, milestone: tx.milestone, idempotency_key: terminalKey, committed_at: boundary.committed_at };
}
// Validate an immutable completed boundary even while its separately verified
// delivery-only successor is open. This is not a current handoff/zero-lease
// assertion and does not release or transfer any lease.
function verifyCommittedCompletionBoundary(cwd, completionKey, heldClaim) {
  const tx=lookupRecord(cwd,'transaction',completionKey), boundary=tx?.boundary;
  if (!tx || tx.phase!=='committed' || tx.action!=='complete' || tx.result?.status!=='succeeded'
      || boundary?.kind!=='completed' || boundary.handoff_ready!==true || boundary.idempotency_key!==completionKey
      || !boundary.committed_at || boundary.milestone!==tx.milestone) throw new ControllerError('boundary-not-transferable','original completion boundary is not proven');
  const result=lookupRecord(cwd,'result',completionKey);
  const events=readEvents(eventsFile(cwd,tx.milestone)).filter(row=>row.idempotency_key===completionKey);
  const event=events.length===1?{...events[0]}:null;if(event)delete event.sequence;
  if (!result || sha(result)!==boundary.result_checksum || !event || sha(event)!==boundary.event_checksum
      || sha(event)!==sha(tx.event)) throw new ControllerError('record-conflict','original completion evidence changed');
  if (heldClaim) {
    // Between units an uncommitted workspace is intentional. Transfer the owner,
    // not the claim: only its exact completed task's historical owner proof can
    // authorize retaining these bytes. A legacy success marker alone cannot.
    const claims = require('./forge-write-claim');
    try { claims.validateHeldClaim(heldClaim); } catch { throw new ControllerError('boundary-not-transferable','held claim is invalid'); }
    if (!heldClaim.paths.length || heldClaim.unit !== tx.unit.key || tx.unit.type !== 'execute-task'
        || !/^S\d{2,}$/.test(tx.after?.state?.active_slice || '') || !LOCAL_TASK_ID.test(tx.unit.id || '')) {
      throw new ControllerError('boundary-not-transferable','held claim does not identify this completed task');
    }
    const slice=tx.after.state.active_slice, proof=require('./forge-milestone-time-clock').readHistoricalTaskDelivery({cwd,
      milestone:tx.milestone,slice,task:tx.unit.id,completedAt:tx.event.ts});
    const binding=tx.result.output?.owner_delivery_proof;
    const records=discoverRecords(cwd,'transaction');
    if (!scopedCompletion(cwd,tx.milestone,slice,tx.unit.id,records)
        || proof.status!=='proven' || !binding || binding.delivery_fingerprint!==proof.fingerprint
        || binding.current_source_conformity!=='matched' || binding.begin_key===undefined
        || sha(binding.captures)!==sha(proof.captures.map(c=>({reference:c.reference,sha256:c.sha256,captured_at:c.captured_at})))) {
      throw new ControllerError('boundary-not-transferable','held claim completion delivery is not proven');
    }
    const begin=lookupRecord(cwd,'transaction',binding.begin_key);
    if (!begin || begin.action!=='begin' || begin.phase!=='committed' || binding.begin_sha256!==sha(begin)
        || begin.milestone!==tx.milestone || begin.unit.key!==tx.unit.key || begin.lease_generation!==tx.lease_generation
        || begin.owner_digest!==tx.owner_digest || begin.host_runtime!==tx.host_runtime) {
      throw new ControllerError('boundary-not-transferable','held claim begin lineage is not proven');
    }
    const codeRoots=require('./forge-code-roots'), contract=heldClaim.schema_version===2
      ? codeRoots.validateContract(heldClaim.execution_contract,{owner:cwd,revalidate:true}) : null;
    const expectedRoot=contract?null:heldClaim.code_dir&&codeRoots.key(fs.realpathSync.native(heldClaim.code_dir));
    if (!contract && !expectedRoot) throw new ControllerError('boundary-not-transferable','held claim root is unknown');
    if (contract && (typeof heldClaim.code_dir!=='string'
        || codeRoots.key(fs.realpathSync.native(heldClaim.code_dir))!==codeRoots.key(contract.code_roots.find(root=>root.id===contract.primary_root_id).path))) {
      throw new ControllerError('boundary-not-transferable','held claim primary root is inconsistent');
    }
    const assertPlanScope=heldClaimPlanScope(cwd,tx,proof,heldClaim,contract,records);
    const modernRoots = new Set();
    let legacyCaptures = 0;
    for (const capture of proof.captures) {
      const file=path.resolve(cwd,capture.reference);
      const read=require('./forge-autonomy-sources').readBoundedStableFile(file,2*1024*1024,{expectedReal:file});
      if (read.error || crypto.createHash('sha256').update(read.buffer).digest('hex')!==capture.sha256) throw new ControllerError('record-conflict','held claim capture changed');
      const envelope=JSON.parse(read.buffer.toString('utf8'));
      const legacyRoot=envelope.schema_version===1 && typeof envelope.code_dir==='string' && path.isAbsolute(envelope.code_dir)
        ? codeRoots.key(fs.realpathSync.native(envelope.code_dir)) : null;
      // Root-qualified source envelopes retain schema1. Presence of even one
      // explicit binding field selects the modern contract; partial/foreign
      // fields can never fall back to physical-only legacy admission.
      const modern=['root_id','root_identity_sha256','execution_contract_sha256'].some(field=>own(envelope,field));
      const root=modern&&contract?.code_roots.find(row=>row.id===envelope.root_id);
      const rootsMatch=modern
        ? envelope.schema_version===1 && root && envelope.execution_contract_sha256===codeRoots.digest(contract)
          && envelope.root_identity_sha256===root.identity_sha256 && typeof envelope.code_dir==='string'
          && path.isAbsolute(envelope.code_dir) && legacyRoot===codeRoots.key(root.path)
        // A pure legacy capture predates explicit root binding. Its measured
        // physical root must be the sole root; never adopt it into multiroot.
        : contract ? contract.code_roots.length===1 && legacyRoot===codeRoots.key(contract.code_roots[0].path)
        : legacyRoot===expectedRoot;
      if (!rootsMatch) {
        throw new ControllerError('boundary-not-transferable','held claim capture root differs');
      }
      if (modern) modernRoots.add(root.id); else legacyCaptures++;
    }
    if (modernRoots.size && (legacyCaptures || modernRoots.size!==contract.code_roots.length
        || contract.code_roots.some(root=>!modernRoots.has(root.id)))) {
      throw new ControllerError('boundary-not-transferable','held claim capture root set differs');
    }
    assertPlanScope();
  }
  return {unit:tx.unit.key,milestone:tx.milestone,result_checksum:boundary.result_checksum,committed_at:boundary.committed_at};
}

function handoff(cwd, request, options) {
  const input = object(request, 'request');
  resolvePrefs(cwd, options);
  const unit = unitFromRequest(input);
  const nextHost = forgeRuntime.normalizeHostRuntime(input.next_host_runtime === undefined ? input.nextHostRuntime : input.next_host_runtime);
  const pending = pendingTransactions(cwd);
  if (pending.length) throw new ControllerError('transaction-pending', 'handoff negado enquanto há transação incompleta');
  const boundary = lookupRecord(cwd, 'boundary', unit.key);
  if (!boundary) throw new ControllerError('boundary-missing', `boundary ausente para ${unit.key}`);
  if (!BOUNDARY_KINDS.includes(boundary.kind) || boundary.handoff_ready !== true || !boundary.committed_at) {
    throw new ControllerError('boundary-not-transferable', `boundary não transferível: ${boundary.kind || 'unknown'}`);
  }
  const result = lookupRecord(cwd, 'result', boundary.idempotency_key);
  const event = readEvents(eventsFile(cwd, boundary.milestone)).find(item => item.idempotency_key === boundary.idempotency_key);
  const eventContent = event && { ...event }; if (eventContent) delete eventContent.sequence;
  if (!result || sha(result) !== boundary.result_checksum || !eventContent || sha(eventContent) !== boundary.event_checksum) {
    throw new ControllerError('record-conflict', 'checksum de resultado/evento da boundary divergente');
  }
  const observation = forgeLease.observe(cwd, unit.key, options || {});
  if (observation.lease) throw new ControllerError('lease-active', 'handoff exige zero lease, inclusive expirado não recuperado');
  // A handoff is a capability-free validation result.  It never contains the
  // old provider session, owner token, credentials, or conversation content.
  return {
    ok: true,
    reason: 'handoff-ready',
    unit: unit.key,
    milestone: boundary.milestone,
    boundary_kind: boundary.kind,
    previous_host_runtime: boundary.previous_host_runtime,
    next_host_runtime: nextHost,
    outcome: boundary.outcome,
    result_ref: boundary.result_ref,
    result_checksum: boundary.result_checksum,
    state_checksum: boundary.state_checksum,
    committed_at: boundary.committed_at,
  };
}

function projectLogicalHistory(cwd, milestone) {
  const state = forgeState.read(cwd, milestone);
  const events = readEvents(eventsFile(cwd, milestone)).map(event => {
    const copy = { ...event };
    delete copy.host_runtime;
    delete copy.ts;
    return copy;
  });
  const results = discoverRecords(cwd, 'result').filter(item => item.milestone === milestone)
    .map(item => { const copy = { ...item }; delete copy.committed_at; return copy; });
  return { state: logicalState(state), events, results };
}

// Failure consumption is a new terminal transaction. The old begin, receipt,
// candidate and recovery clock are immutable inputs, never patched history.
function interruptionFile(cwd, id, archive = false) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new ControllerError('owner-interruption-scope-mismatch', 'invalid operation id');
  const file = path.join(rootDir(cwd), archive ? 'owner-interruption-witnesses' : 'owner-interruptions', id + '.json');
  for (let cursor = file; cursor !== path.resolve(cwd); cursor = path.dirname(cursor)) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw new ControllerError('owner-interruption-path-invalid', 'linked interruption path');
    if (cursor === path.dirname(cursor)) throw new ControllerError('owner-interruption-path-invalid', 'foreign interruption path');
  }
  return file;
}
function ownerInterruptionQuestions(basis) {
  if (!Array.isArray(basis?.safety) || basis.safety.length !== basis.targets.length) throw new ControllerError('questions-invalid', 'complete interruption question inventory required');
  return basis.safety.reduce((all, safety) => require('./forge-interaction').mergePendingQuestions(all, safety.pending_questions), []);
}
// A cleanup archive preserves existing completion authority; it never mints an
// interruption, changes ownership, grants reentry or accepts worker artifacts.
function storedOwnerInterruptionWitness(cwd, basis) {
  const record = forgeRuns.get(cwd, basis.milestone);
  const live = Array.isArray(record?.owner_resume_history) && record.owner_resume_history.find(row =>
    row.kind === 'interrupted-owner-transfer' && row.operation_id === basis.operation_id);
  const archived = readRecordJson(interruptionFile(cwd, basis.operation_id, true));
  if (archived && (archived.schema_version !== 1 || archived.operation_id !== basis.operation_id
    || archived.milestone !== basis.milestone || !archived.witness)) throw new ControllerError('owner-interruption-witness-invalid', 'invalid completion archive');
  if (live && archived && sha(live) !== sha(archived.witness)) throw new ControllerError('owner-interruption-witness-invalid', 'live and archived witnesses differ');
  const witness = live || archived?.witness;
  if (witness) verifyOwnerInterruption(cwd, witness);
  return witness || null;
}
function archiveOwnerInterruptionWitnesses(cwd, milestone) {
  // The canonical remove caller holds its existing registry and run fences.
  // Read the REAL registry; no caller-supplied witness is accepted here.
  const record = forgeRuns.get(cwd, milestone);
  const history = record?.owner_resume_history;
  if (history !== undefined && !Array.isArray(history)) throw new ControllerError('owner-interruption-witness-invalid', 'unknown owner history');
  const witnesses = (history || []).filter(row => row.kind === 'interrupted-owner-transfer');
  if (pendingOwnerInterruptions(cwd).some(basis => basis.milestone === milestone)) throw new ControllerError('owner-interruption-pending', 'cannot remove an unfinished interruption anchor');
  if (pendingInvokedReentry(cwd, milestone)) {
    throw new ControllerError('owner-interruption-reentry-pending', 'cannot remove the owner before the authorized reentry');
  }
  // Validate all before writing the first archive. A failure leaves the run.
  const entries = witnesses.map(witness => {
    const basis = verifyOwnerInterruption(cwd, witness);
    return { file: interruptionFile(cwd, basis.operation_id, true), content: {
      schema_version: 1, operation_id: basis.operation_id, milestone, witness: clone(witness) } };
  });
  for (const entry of entries) {
    const previous = readRecordJson(entry.file);
    if (previous && sha(previous) !== sha(entry.content)) throw new ControllerError('owner-interruption-witness-invalid', 'archive conflict');
  }
  for (const entry of entries) if (!fs.existsSync(entry.file)) writeAtomic(entry.file, entry.content);
}

// Issue 550: one target only, positively observed by the live host as never invoked.
// Follow-up: one target only, invoked by the stopped owner with no receipt or saved
// response, retired with an explicit live reentry authorization. Both close
// expired-safe; neither accepts artifacts nor creates a worker receipt.
function singleInterruption(basis) {
  return Array.isArray(basis?.targets) && basis.targets.length === 1 && Array.isArray(basis.safety)
    && basis.safety.length === 1 && ['not-invoked', 'invoked-unverified'].includes(basis.safety[0]?.invocation_status);
}
function uninvokedSingleInterruption(basis) {
  return singleInterruption(basis) && basis.safety[0].invocation_status === 'not-invoked';
}
function invokedSingleInterruption(basis) {
  return singleInterruption(basis) && basis.safety[0].invocation_status === 'invoked-unverified';
}
const STARTED_SIDECAR_PHASE_CLOCK = 'created-at-v1';
function validStartedSidecarPhaseClock(policy, terminal) {
  // Already-stored laboratory terminals predate the deterministic clock.
  if (policy === undefined) return !terminal || !Object.hasOwn(terminal, 'started_sidecar_phase_clock');
  if (policy !== STARTED_SIDECAR_PHASE_CLOCK) return false;
  if (!terminal) return true;
  const at = Date.parse(terminal.created_at);
  return terminal.started_sidecar_phase_clock === policy
    && Number.isFinite(at) && iso(at) === terminal.created_at && terminal.updated_at === terminal.created_at;
}
function validStartedSidecarAttempt(attempt) {
  return attempt && typeof attempt.dispatch_id === 'string' && attempt.dispatch_id.length > 0 && attempt.dispatch_id.length <= 256
    && !/[\r\n\0]/.test(attempt.dispatch_id) && Object.keys(attempt).length === 5
    && ['receipt_sha256', 'request_sha256', 'custody_sha256', 'reconciliation_sha256']
      .every(key => typeof attempt[key] === 'string' && /^[a-f0-9]{64}$/.test(attempt[key]));
}
function verifyOwnerInterruption(cwd, witness) {
  const basis = readRecordJson(interruptionFile(cwd, witness.operation_id));
  const uninvoked = uninvokedSingleInterruption(basis), invoked = invokedSingleInterruption(basis), single = uninvoked || invoked;
  if (!basis || sha(basis) !== witness.manifest_sha256 || basis.run_before_sha256 !== witness.previous_record_sha256
    || basis.milestone !== witness.milestone || !Array.isArray(witness.terminals)
    || witness.terminals.length !== basis.targets.length) throw new ControllerError('owner-interruption-witness-invalid', 'interruption manifest differs');
  for (let i = 0; i < basis.targets.length; i++) {
    const target = basis.targets[i], pin = witness.terminals[i], begin = lookupRecord(cwd, 'transaction', target.begin_key);
    const terminal = lookupRecord(cwd, 'transaction', target.terminal_key);
    const result = terminal && lookupRecord(cwd, 'result', target.terminal_key);
    const event = terminal && readEvents(eventsFile(cwd, basis.milestone)).find(row => row.idempotency_key === target.terminal_key);
    const content = event && { ...event }; if (content) delete content.sequence;
    const started = basis.safety?.[i]?.started_sidecar_attempt;
    if (!begin || sha(begin) !== target.begin_checksum || !terminal || pin.key !== target.terminal_key
      || pin.sha256 !== sha(terminal) || terminal.phase !== 'committed' || terminal.action !== (single ? 'expired-safe' : 'fail')
      || terminal.owner_interruption?.operation_id !== witness.operation_id || terminal.owner_interruption.target_begin !== target.begin_key
      || terminal.owner_interruption.manifest_sha256 !== sha(basis)
      || terminal.owner_interruption.role !== (i === 0 ? 'original' : 'successor')
      || i === 0 && !single && sha(terminal.terminal_failure?.safety.pending_questions) !== sha(ownerInterruptionQuestions(basis))
      || single && Object.hasOwn(terminal, 'terminal_failure')
      || invoked && (terminal.result?.reason_code !== 'owner-stopped-unverified-begin'
        || typeof basis.safety[0].reentry_authorization_reference !== 'string' || !basis.safety[0].reentry_authorization_reference.trim()
        || terminal.result?.output?.reentry_authorization_reference !== basis.safety[0].reentry_authorization_reference)
      || started && (!invoked || begin.unit.type !== 'execute-task' || !validStartedSidecarAttempt(started)
        || !validStartedSidecarPhaseClock(basis.safety[i].started_sidecar_phase_clock, terminal)
        || basis.safety[i].receipt_sha256 !== started.receipt_sha256
        || terminal.result?.output?.provider_called !== 'unknown'
        || terminal.result?.output?.started_sidecar_attempt_sha256 !== sha(started))
      || !started && Object.hasOwn(terminal.result?.output || {}, 'started_sidecar_attempt_sha256')
      || terminal.owner_digest !== begin.owner_digest || terminal.lease_generation !== begin.lease_generation
      || terminal.unit.key !== begin.unit.key || terminal.milestone !== begin.milestone
      || !terminal.boundary?.handoff_ready || terminal.result?.status !== (single ? 'cancelled' : 'failed')
      || terminal.result?.output?.artifacts_accepted !== false || !result || sha(result) !== sha(terminal.result)
      || !content || sha(content) !== sha(terminal.event)) throw new ControllerError('owner-interruption-witness-invalid', 'administrative terminal differs');
  }
  return basis;
}
function pendingOwnerInterruptions(cwd) {
  const directory = path.join(rootDir(cwd), 'owner-interruptions');
  if (!fs.existsSync(directory)) return [];
  if (fs.lstatSync(directory).isSymbolicLink()) throw new ControllerError('owner-interruption-path-invalid', 'linked interruption directory');
  return fs.readdirSync(directory).map(name => {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new ControllerError('owner-interruption-path-invalid', 'unknown interruption entry');
    const basis = readRecordJson(interruptionFile(cwd, name.slice(0, -5)));
    const witness = basis && storedOwnerInterruptionWitness(cwd, basis);
    if (witness) return null;
    return basis;
  }).filter(Boolean);
}
function witnessedOwnerInterruption(cwd, transaction) {
  if (!transaction?.owner_interruption) return false;
  const basis = readRecordJson(interruptionFile(cwd, transaction.owner_interruption.operation_id));
  if (!basis) return false;
  const witness = storedOwnerInterruptionWitness(cwd, basis);
  if (!witness) return false;
  return witness.terminals.some(pin => pin.key === transaction.idempotency_key && pin.sha256 === sha(transaction));
}
function interruptionReentryChecksum(target, begin) {
  return sha({ terminal_sha256: target.terminal_sha256, actor: target.actor, begin_key: begin.idempotency_key,
    unit: begin.unit.key, slice: begin.after.state.active_slice, milestone: begin.milestone,
    generation: begin.lease_generation, owner_digest: begin.owner_digest, host_runtime: begin.host_runtime });
}
function pendingInvokedReentry(cwd, milestone, inspectingOperation) {
  const history = forgeRuns.get(cwd, milestone)?.owner_resume_history;
  const transfers = Array.isArray(history) ? history.filter(row => row?.kind === 'interrupted-owner-transfer'
    && (!Array.isArray(row.terminals) || row.terminals.length === 1)) : [];
  // The independently retained run history can still name a lost manifest or
  // terminal. Verify that anchor even when the interruption directory is gone.
  const witnesses = new Map(), settledSuccessors = [];
  for (const witness of transfers) {
    const basis = verifyOwnerInterruption(cwd, witness);
    if (invokedSingleInterruption(basis)) witnesses.set(basis.operation_id, basis);
    if (singleInterruption(basis)) settledSuccessors.push(basis);
  }
  if (!witnesses.size && !fs.existsSync(path.join(rootDir(cwd), 'owner-interruptions'))) return null;
  const records = discoverRecords(cwd, 'transaction').filter(row => row.milestone === milestone && row.phase === 'committed');
  const interruptions = records.filter(row => row.action === 'expired-safe' && row.owner_interruption
    && row.result?.reason_code === 'owner-stopped-unverified-begin');
  if (!interruptions.length) return null;
  const events = readEvents(eventsFile(cwd, milestone));
  const position = row => {
    const matches = events.flatMap((event, index) => event.idempotency_key === row.idempotency_key ? [index] : []);
    if (matches.length !== 1) return -1;
    const { sequence, ...event } = events[matches[0]];
    return Number.isSafeInteger(sequence) && sha(event) === sha(row.event) ? matches[0] : -1;
  };
  // A begin committed before the reentry fence existed carries no pin. It still
  // discharged the obligation when the recipient actor itself owned it and a later
  // verified single-target interruption, retained by the run or its archive,
  // names exactly that begin and generation with the recipient as previous owner.
  // Current code always pins a reentry, so an unpinned begin after the boundary
  // can only come from that history; any other begin keeps the fence.
  // The interruption that created the obligation can never witness itself: its
  // targets[0] names the interrupted BEGIN (prior generation), never the reentry.
  const successorMatches = (basis, row, actor) => singleInterruption(basis)
    && basis.previous_session_sha256 === actor.session_sha256 && basis.previous_host_runtime === actor.host_runtime
    && basis.targets[0].begin_key === row.idempotency_key && basis.targets[0].generation === row.lease_generation
    && basis.targets[0].begin_checksum === recordChecksum(row);
  const settledLegacySuccessor = (row, actor) => settledSuccessors.some(basis => successorMatches(basis, row, actor))
    || records.some(terminal => {
      const interruption = terminal.owner_interruption;
      if (terminal.action !== 'expired-safe' || interruption?.role !== 'original'
          || interruption.target_begin !== row.idempotency_key || terminal.lease_generation !== row.lease_generation
          || position(terminal) <= position(row)) return false;
      const basis = readRecordJson(interruptionFile(cwd, interruption.operation_id));
      if (!successorMatches(basis, row, actor)) return false;
      const witness = storedOwnerInterruptionWitness(cwd, basis);
      return Boolean(witness?.terminals.some(pin => pin.key === terminal.idempotency_key && pin.sha256 === sha(terminal)));
    });
  const legacyReentry = (row, prior, target, boundary) => row.action === 'begin' && !row.batch && !row.linked_entry
    && !row.resumed_pause && !row.decomposition_entry && !Object.hasOwn(row, 'interruption_reentry')
    && !Object.hasOwn(row.event || {}, 'interruption_reentry_sha256')
    && row.unit.key === prior.unit.key && row.after.state.active_slice === target.slice
    && row.lease_generation !== prior.lease_generation && row.host_runtime === target.actor.host_runtime
    && position(row) > boundary
    && settledLegacySuccessor(row, target.actor);
  const pending = [];
  for (const terminal of interruptions) {
    const operation = terminal.owner_interruption.operation_id;
    let basis = witnesses.get(operation);
    if (!basis) {
      // Only the same fenced, in-progress interruption may inspect the owner
      // inventory after its terminal commits but before the transfer witness.
      if (operation === inspectingOperation) continue;
      basis = readRecordJson(interruptionFile(cwd, operation));
      const witness = basis && storedOwnerInterruptionWitness(cwd, basis);
      if (!witness || !invokedSingleInterruption(basis)) throw new ControllerError('owner-interruption-witness-invalid', 'missing ordinary reentry witness');
    }
    const prior = lookupRecord(cwd, 'transaction', terminal.owner_interruption.target_begin);
    const slice = prior.after.state.active_slice, boundary = position(terminal);
    if (boundary < 0) throw new ControllerError('owner-interruption-witness-invalid', 'reentry boundary event differs');
    const target = { slice, unit: prior.unit.key, actor: basis.actor, terminal_sha256: sha(terminal) };
    if (!records.some(row => row.action === 'begin' && !row.batch && !row.linked_entry && !row.resumed_pause && !row.decomposition_entry
        && row.unit.key === prior.unit.key && row.after.state.active_slice === slice
        && row.lease_generation !== prior.lease_generation && row.host_runtime === target.actor.host_runtime
        && row.event.interruption_reentry_sha256 === interruptionReentryChecksum(target, row)
        && position(row) > boundary)
        && !records.some(row => legacyReentry(row, prior, target, boundary))) pending.push(target);
  }
  if (pending.length > 1) throw new ControllerError('owner-interruption-reentry-selection-mismatch', 'ambiguous pending reentry');
  return pending[0] || null;
}
function assertInvokedReentrySelection(selection, target) {
  if (!selection.ok || selection.unit.key !== target.unit || selection.slice !== target.slice) {
    throw new ControllerError('owner-interruption-reentry-selection-mismatch', 'reconcile the owner inventory before the exact ordinary reentry');
  }
}
function observeInvokedReentryActor(cwd, milestone, target, hostRuntime, session) {
  const run = forgeRuns.get(cwd, milestone);
  const observed = run && forgeRuns.observeHostSession(hostRuntime, session ?? run.session_id);
  if (!run?.active || !forgeRuns.knownResumeBinding(run) || !observed || observed.sessionId !== run.session_id
      || session != null && session !== observed.sessionId || observed.hostRuntime !== run.host_runtime
      || observed.source !== run.owner_session_source || observed.hostRuntime !== target.actor.host_runtime
      || sha(observed.sessionId) !== target.actor.session_sha256) {
    throw new ControllerError('owner-interruption-actor-mismatch', 'ordinary reentry requires the exact observed transfer recipient');
  }
  return observed;
}
function assertInvokedReentryQuestions(cwd, milestone, run, pending = run?.pending_questions || []) {
  assertQuestionsResolved(pending);
  const inventory = require('./forge-pending-questions').listPendingQuestions({ cwd, filter: { type: 'milestone', id: milestone } });
  if (run?.pending_decisions?.length || inventory.census.invalid || inventory.census.excess
      || ![null, 'no-questions', 'no-matching-questions'].includes(inventory.empty_reason)) {
    throw new ControllerError('pending-questions', 'run decisions or durable questions remain unverified');
  }
  assertQuestionsResolved(inventory.questions);
}
// Historical route-chain records have no universal dispatch-authority schema.
// Read the referenced real lines, then require a LIVE host adapter to attest
// their relationship to the original request and the final native attempt.
function interruptionRouteEvidence(cwd, milestone, references) {
  if (!Array.isArray(references) || !references.length || references.length > 64) {
    throw new ControllerError('owner-interruption-supersession-invalid', 'recorded route evidence required');
  }
  const pathKey = file => require('./forge-code-roots').key(path.resolve(file));
  const owner = fs.realpathSync.native(cwd);
  // The owner may be reached through a platform alias (/var on macOS, an
  // observed Windows junction). Only its exact protected descendants are
  // traversed; links within .gsd remain forbidden.
  const allowed = [undefined, milestone].map(id => ({ input: eventsFile(cwd, id), file: eventsFile(owner, id) }));
  const seen = new Set();
  return references.map(reference => {
    if (!reference || typeof reference.path !== 'string' || !path.isAbsolute(reference.path)
      || !Number.isSafeInteger(reference.line) || reference.line < 1
      || !/^[a-f0-9]{64}$/.test(reference.sha256 || '')) {
      throw new ControllerError('owner-interruption-supersession-invalid', 'exact owner event line required');
    }
    const matched = allowed.find(row => pathKey(reference.path) === pathKey(row.input) || pathKey(reference.path) === pathKey(row.file));
    if (!matched) throw new ControllerError('owner-interruption-supersession-invalid', 'exact owner event line required');
    const file = matched.file;
    for (let cursor = file; pathKey(cursor) !== pathKey(owner); cursor = path.dirname(cursor)) {
      if (fs.lstatSync(cursor).isSymbolicLink()) throw new ControllerError('owner-interruption-path-invalid', 'linked evidence path');
    }
    if (!fs.statSync(file).isFile()) throw new ControllerError('owner-interruption-supersession-invalid', 'event evidence is not a file');
    const line = fs.readFileSync(file, 'utf8').split('\n')[reference.line - 1];
    if (line === undefined || crypto.createHash('sha256').update(line).digest('hex') !== reference.sha256) {
      throw new ControllerError('owner-interruption-evidence-changed', 'recorded event line differs');
    }
    let event; try { event = JSON.parse(line); } catch { throw new ControllerError('owner-interruption-supersession-invalid', 'invalid event evidence'); }
    if (event.event !== 'route-chain-advance') throw new ControllerError('owner-interruption-supersession-invalid', 'a recorded route advance is required');
    const key = file + ':' + reference.line;
    if (seen.has(key)) throw new ControllerError('owner-interruption-supersession-invalid', 'duplicate event evidence');
    seen.add(key);
    return { path: fs.realpathSync.native(file), line: reference.line, sha256: reference.sha256 };
  });
}
function inspectSupersededInterruption(cwd, begin, context, basis, held, options) {
  context = originalAttemptContext(cwd, begin, context, options);
  const reject = () => { throw new ControllerError('saved-response-replay-required', 'canonical evidence must use its original replay path unless a live host proves supersession'); };
  const supersession = context.supersession;
  if (typeof options.attestSupersededAttempt !== 'function' || !supersession || !context.request
    || context.saved_response !== 'ready/blocked' || typeof context.receipt_path !== 'string') reject();
  const recovery = require('./forge-attempt-recovery'), sidecar = require('./forge-unit-sidecar');
  // #382: a revalidated archived proof replaces only identity/fingerprint
  // derivation; every R1, process, root and attestation check below remains.
  const archived = archivedProof(cwd, begin, context);
  const identity = archived ? archived.identity : recovery.requestIdentity(recovery.canonicalRequest(context.request));
  if (`${identity.unit_type}/${identity.task_id || identity.slice_id || identity.milestone_id}` !== begin.unit.key
    || identity.milestone_id !== begin.milestone || identity.host !== begin.host_runtime
    || identity.owner !== (process.platform === 'win32' ? fs.realpathSync(cwd).toLowerCase() : fs.realpathSync(cwd))
    || identity.slice_id && identity.slice_id !== begin.after.state.active_slice
    || path.resolve(sidecar.artifactAttemptFiles(context.request).receiptFile) !== path.resolve(context.receipt_path)) {
    throw new ControllerError('attempt-identity-mismatch', 'superseded request does not match the original begin');
  }
  const file = path.resolve(context.receipt_path);
  for (let cursor = file; ; cursor = path.dirname(cursor)) {
    if (fs.lstatSync(cursor).isSymbolicLink()) throw new ControllerError('owner-interruption-path-invalid', 'linked receipt path');
    if (cursor === path.dirname(cursor)) break;
  }
  if (!fs.statSync(file).isFile()) reject();
  // Without a live binding the historical receipt keeps writer_possible unknown.
  const inspection = recovery.inspectReceipt(file, { request: archived?.linked ? undefined : context.request, processProbe: options.processProbe });
  const receipt = inspection.receipt, fingerprint = archived ? archived.fingerprint : sidecar.artifactFingerprint(context.request);
  if (archived && archived.receipt_sha256 !== inspection.receipt_sha256) throw new ControllerError('owner-interruption-evidence-changed', 'archived receipt changed');
  if (receipt.fingerprint !== fingerprint || receipt.dispatch_id !== context.request.dispatchId
    || receipt.recovery_identity_sha256 && receipt.recovery_identity_sha256 !== require('./forge-code-roots').digest(identity)) {
    throw new ControllerError('attempt-identity-mismatch', 'superseded receipt differs from its exact request');
  }
  if (receipt.phase !== 'ready' || receipt.result?.status !== 'blocked' || receipt.saved_candidate) reject();
  if (inspection.process_stopped !== true) throw new ControllerError('process-not-stopped', 'earlier sidecar process is active or unknown');
  const native = supersession.final_native_attempt;
  if (!native || typeof native.id !== 'string' || !native.id.trim() || native.id === receipt.dispatch_id
    || native.host_runtime !== begin.host_runtime || native.worker_mode !== 'native' || native.status !== 'partial'
    || native.receipt_path !== null || typeof native.observation_reference !== 'string' || !native.observation_reference.trim()) reject();
  const requestRoots = [...new Set([cwd, context.request.cwd, context.request.contextRoot,
    ...(context.request.execution_contract?.code_roots || []).map(root => root.path)].filter(Boolean).map(root => fs.realpathSync.native(root)))].sort();
  const evidence = { request_identity: identity, request_fingerprint: fingerprint, request_roots: requestRoots,
    receipt: { path: fs.realpathSync.native(file), sha256: inspection.receipt_sha256, dispatch_id: receipt.dispatch_id, phase: 'ready', status: 'blocked' },
    route_evidence: interruptionRouteEvidence(cwd, begin.milestone, supersession.route_evidence),
    final_native_attempt: { id: native.id, host_runtime: native.host_runtime, worker_mode: 'native', status: 'partial',
      receipt_path: null, observation_reference: native.observation_reference } };
  const challenge = { operation_id: basis.operation_id, run_record_sha256: held.expectedRecordSha256,
    begin_key: begin.idempotency_key, begin_checksum: sha(begin), unit: begin.unit.key, milestone: begin.milestone,
    host_runtime: begin.host_runtime, owner_digest: begin.owner_digest, lease_generation: begin.lease_generation, evidence };
  const attestation = options.attestSupersededAttempt(clone(challenge));
  if (!attestation || attestation.challenge_sha256 !== sha(challenge) || attestation.superseded !== true
    || attestation.final_native_receiptless !== true || attestation.final_native_status !== 'partial'
    || typeof attestation.reference !== 'string' || !attestation.reference.trim()) {
    throw new ControllerError('owner-interruption-supersession-attestation-required', 'live host must verify actual chain advance and final native observation');
  }
  // The callback may inspect tools/files; recheck the very same immutable data.
  if (crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== evidence.receipt.sha256
    || sha(interruptionRouteEvidence(cwd, begin.milestone, evidence.route_evidence)) !== sha(evidence.route_evidence)) {
    throw new ControllerError('owner-interruption-evidence-changed', 'superseded evidence changed during attestation');
  }
  if (archived) {
    let again;
    try { again = archivedProof(cwd, begin, context); } catch { again = null; }
    if (!again || again.archive_sha256 !== archived.archive_sha256 || again.receipt_sha256 !== evidence.receipt.sha256) {
      throw new ControllerError('owner-interruption-evidence-changed', 'archived request changed during attestation');
    }
  }
  const merge = require('./forge-interaction').mergePendingQuestions;
  return { evidence: { ...evidence, attestation_reference: attestation.reference },
    questions: merge(merge(receipt.input_pending_questions || [], receipt.pending_questions || []), receipt.result.questions || []) };
}
function interruptionLockEffects(cwd, handle, name) {
  const metadata = forgeLock.ownedMetadata(handle, cwd, name);
  const directory = forgeLock.lockPath(cwd, name);
  const file = forgeLock.metaPath(directory);
  const expected = sha(JSON.stringify(handle.metadata));
  if (!forgeLock.matchesDirectoryLayout(directory, metadata.owner_token, ['metadata.json']) || fileDigest(file) !== expected) {
    throw new ControllerError('owner-interruption-fence-lost', 'controller lock bytes differ');
  }
  return [
    { path: ownerPath(cwd, directory) + '/', sha256: 'directory', required: true },
    { path: ownerPath(cwd, path.join(directory, `owner-${metadata.owner_token}`)) + '/', sha256: 'directory', required: true },
    { path: ownerPath(cwd, file), sha256: expected, required: true },
  ];
}
function startedSidecarLockEffects(cwd, mutex, registryLockEffects, leaseGuard, unit) {
  const effects = interruptionLockEffects(cwd, mutex, 'unit-controller-transactions').concat(registryLockEffects);
  if (leaseGuard) {
    const leaseLock = forgeLease.assertTerminalGuard(leaseGuard, cwd, unit).guard;
    effects.push(...interruptionLockEffects(cwd, leaseLock, forgeLease.mutexName(unit)));
  }
  return effects;
}

function invokedInterruptionResult(safety) {
  return { status: 'cancelled', reason_code: 'owner-stopped-unverified-begin', output: {
    administrative_interruption: true, worker_result: 'unverified', artifacts_accepted: false, provider_called: 'unknown',
    reentry_authorization_reference: safety.reentry_authorization_reference,
    ...(safety.started_sidecar_attempt ? { started_sidecar_attempt_sha256: sha(safety.started_sidecar_attempt) } : {}),
  } };
}
const INTERRUPTED_OWNER_TOKEN = 'administrative-interruption-not-an-old-owner-token';
function startedSidecarTerminalSeed(terminal) {
  return { ...terminal, phase: 'intent', updated_at: terminal.created_at,
    boundary: { ...terminal.boundary, handoff_ready: false, committed_at: null } };
}
function startedSidecarTerminalEffects(cwd, basis, target, begin, terminal, pinnedRead) {
  if (!basis.safety) return [];
  if (!validStartedSidecarPhaseClock(basis.safety[0]?.started_sidecar_phase_clock, terminal)) {
    throw new ControllerError('record-conflict', 'invalid started sidecar terminal phase timestamp');
  }
  const effects = [{ path: ownerPath(cwd, interruptionFile(cwd, basis.operation_id)),
    sha256: sha(recordBytes(basis)), required: Boolean(terminal) }];
  if (!terminal) return effects;
  const at = Date.parse(terminal.created_at), phase = PHASES.indexOf(terminal.phase);
  if (!Number.isFinite(at) || phase < 0) throw new ControllerError('record-conflict', 'invalid started sidecar terminal phase');
  const expected = pinnedRead?.seed || makeTransaction(cwd, { milestone: basis.milestone, result: invokedInterruptionResult(basis.safety[0]),
    state_patch: { active_slice: begin.after.state.active_slice, active_task: begin.unit.id, owner: null } },
  'expired-safe', begin.unit, target.terminal_key, INTERRUPTED_OWNER_TOKEN, begin.lease_generation, begin.host_runtime, at);
  const expectedOwner = { operation_id: basis.operation_id, target_begin: begin.idempotency_key,
    manifest_sha256: sha(basis), role: 'original', actor: basis.actor };
  const ready = { ...expected.boundary, handoff_ready: true, committed_at: terminal.created_at };
  if (!terminal.owner_interruption || terminal.action !== expected.action || terminal.host_runtime !== expected.host_runtime || terminal.owner_digest !== begin.owner_digest
    || terminal.lease_generation !== begin.lease_generation || terminal.unit.key !== begin.unit.key
    || terminal.milestone !== basis.milestone || sha(terminal.owner_interruption) !== sha(expectedOwner)
    || sha(terminal.after.state_patch) !== sha(expected.after.state_patch) || terminal.after.state_checksum !== expected.after.state_checksum
    || sha(terminal.result) !== sha(expected.result) || sha(terminal.event) !== sha(expected.event)
    || sha(terminal.boundary) !== sha(phase >= PHASES.indexOf('boundary-ready') ? ready : expected.boundary)
    || Object.hasOwn(terminal, 'terminal_failure')) {
    throw new ControllerError('record-conflict', 'started sidecar terminal is not the canonical disposition');
  }
  const state = terminal.after.prepared_state;
  if (pinnedRead) {
    if (!state || typeof state.content !== 'string' || sha(state.content) !== state.after_sha256
      || pinnedRead.stateSha !== state.after_sha256 && (phase >= PHASES.indexOf('state-published') || pinnedRead.stateSha !== state.before_sha256)) {
      throw new ControllerError('record-conflict', 'started sidecar prepared STATE image differs');
    }
  } else forgeState.assertPreparedUpdate(cwd, basis.milestone, expected.after.state_patch, state, { at: terminal.created_at });
  const beforeOrAfter = (file, digest, after, first) => {
    if (phase >= PHASES.indexOf(first)) effects.push({ path: ownerPath(cwd, file), sha256: digest, required: phase >= PHASES.indexOf(after) });
  };
  const txPath = recordPaths(cwd, 'transaction', target.terminal_key)[0];
  effects.push({ path: ownerPath(cwd, txPath), sha256: sha(recordBytes(terminal)), required: true });
  beforeOrAfter(recordPaths(cwd, 'result', target.terminal_key)[0], sha(recordBytes(expected.result)), 'result-published', 'intent');
  const eventsPath = eventsFile(cwd, basis.milestone), events = pinnedRead?.events || readEvents(eventsPath);
  const stored = events.filter(row => row.idempotency_key === terminal.idempotency_key);
  const sequence = terminal.started_sidecar_event_sequence;
  if (!Number.isInteger(sequence) || sequence !== events.length + (stored.length ? 0 : 1)
    || stored.length && (stored.length !== 1 || events.at(-1) !== stored[0] || stored[0].sequence !== sequence)) {
    throw new ControllerError('record-conflict', 'started sidecar terminal event sequence differs');
  }
  if (phase >= PHASES.indexOf('result-published')) effects.push({ path: ownerPath(cwd, eventsPath),
    append_line: JSON.stringify({ ...expected.event, sequence }) + '\n', required: phase >= PHASES.indexOf('event-published') });
  const boundaryPath = recordPaths(cwd, 'boundary', begin.unit.key)[0];
  const boundary = phase >= PHASES.indexOf('lease-released') ? ready : expected.boundary;
  // A crash after publishing the ready boundary can leave the transaction at
  // lease-released. Its exact unready boundary is still a valid preimage here.
  beforeOrAfter(boundaryPath, sha(recordBytes(boundary)), 'boundary-pending', 'event-published');
  if (phase === PHASES.indexOf('lease-released')) effects.at(-1).previous_sha256 = sha(recordBytes(expected.boundary));
  beforeOrAfter(forgeState.statePath(cwd, basis.milestone), state.after_sha256, 'state-published', 'boundary-pending');
  beforeOrAfter(forgeLease.leaseFile(cwd, begin.unit.key), null, 'lease-released', 'lease-release-pending');
  return effects;
}

function inspectInterruptionTargets(cwd, handle, basis, options, leaseGuard) {
  const mutex = ownerActivityLocks.get(path.resolve(cwd));
  if (!mutex || !forgeLock.assertOwned(mutex)) throw new ControllerError('owner-interruption-fence-lost', 'controller fence lost');
  const held = forgeRuns.assertOwnerInterruptionAuthority(handle, cwd);
  const required = [cwd];
  const claim = held.record.write_claim, claimApi = require('./forge-write-claim');
  const heldClaim = claim && claimApi.isHeld(claim);
  const sidecar = options.startedSidecarObservation !== undefined;
  if (sidecar && (!heldClaim || claim.schema_version !== 2 || typeof claim.generation !== 'string'
    || basis.targets.length !== 1 || claim.unit !== basis.targets[0].unit)) {
    throw new ControllerError('owner-interruption-sidecar-scope-invalid', 'started sidecar recovery requires one begin and a held write claim');
  }
  if (heldClaim) claimApi.validateHeldClaim(claim);
  if (claim) {
    const roots = sidecar ? claim.execution_contract.code_roots : require('./forge-code-roots').claimGroups(claim);
    required.push(...roots.map(row => row.path));
  }
  const proofs = [];
  for (let i = 0; i < basis.targets.length; i++) {
    const target = basis.targets[i], begin = lookupRecord(cwd, 'transaction', target.begin_key);
    if (!begin || sha(begin) !== target.begin_checksum) throw new ControllerError('owner-interruption-lineage-changed', 'begin changed');
    if (sidecar) {
      if (begin.unit.type !== 'execute-task' || begin.batch || begin.linked_entry || begin.resumed_pause
        || begin.decomposition_entry || target.lease_sha256 === null) {
        throw new ControllerError('owner-interruption-sidecar-scope-invalid', 'started sidecar recovery requires an ordinary execute-task begin with an observed lease');
      }
      for (const [kind, key] of [['boundary', begin.unit.key], ['result', target.terminal_key], ['transaction', target.terminal_key]]) {
        const legacy = recordPaths(cwd, kind, key)[1];
        if (legacy && fs.existsSync(legacy)) throw new ControllerError('record-conflict', 'started sidecar terminal requires canonical publication paths');
      }
      const terminal = lookupRecord(cwd, 'transaction', target.terminal_key);
      const effects = startedSidecarLockEffects(cwd, mutex, held.registryLockEffects, leaseGuard, begin.unit.key);
      const typed = basis.safety?.[i]?.started_sidecar_phase_clock === STARTED_SIDECAR_PHASE_CLOCK;
      const persisted = typed && fs.existsSync(interruptionFile(cwd, basis.operation_id));
      effects.push(...(persisted ? readStartedSidecarEffects(cwd, options.startedSidecarObservation)
        : startedSidecarTerminalEffects(cwd, basis, target, begin, terminal)));
      const observation = require('./forge-interrupted-sidecar-recovery').assertObservation(options.startedSidecarObservation, {
        cwd, run: clone(held.record), begin: clone(begin), target: clone(target), operation_id: basis.operation_id,
        terminal, pinned: clone(basis.safety?.[0]?.started_sidecar_attempt || null), effects,
      });
      const started = observation?.started_sidecar_attempt;
      if (!validStartedSidecarAttempt(started) || typeof observation.observation_reference !== 'string'
        || !observation.observation_reference.trim() || !Array.isArray(observation.pending_questions)) {
        throw new ControllerError('owner-interruption-sidecar-evidence-invalid', 'exact started sidecar observation required');
      }
      const roots = physicalRoots(observation.roots);
      const canonical = require('./forge-code-roots').key;
      const paths = new Set(required.map(file => canonical(fs.realpathSync.native(file))));
      if (roots.length !== paths.size || roots.some(root => !paths.has(canonical(root.path)))) {
        throw new ControllerError('roots-unverified', 'started sidecar observation does not match all claim roots');
      }
      const phaseClock = basis.safety ? basis.safety[i].started_sidecar_phase_clock : STARTED_SIDECAR_PHASE_CLOCK;
      proofs.push({ roots, pending_questions: require('./forge-interaction').mergePendingQuestions(observation.pending_questions, held.record.pending_questions || []),
        invocation_status: 'invoked-unverified', observation_reference: observation.observation_reference,
        receipt_sha256: started.receipt_sha256, started_sidecar_attempt: clone(started),
        ...(phaseClock === undefined ? {} : { started_sidecar_phase_clock: phaseClock }),
        reentry_authorization_reference: observation.reentry_authorization_reference,
        historical_reason: 'sidecar-coordinator-stopped', provenance_gaps: ['provider-call-unverified'],
        process_stopped: true, roots_reconciled: true });
      continue;
    }
    const context = options.inspectInterruption({ cwd, run: clone(held.record), begin: clone(begin),
      role: i === 0 ? 'original' : 'successor', operation_id: basis.operation_id });
    if (!context || context.begin_key !== target.begin_key || context.begin_checksum !== target.begin_checksum
      || typeof context.observation_reference !== 'string' || !context.observation_reference.trim()) throw new ControllerError('owner-interruption-evidence-missing', 'positive begin-bound host observation required');
    const single = basis.targets.length === 1;
    // A lone original may be positively not-invoked (#550) or invoked by the
    // stopped owner without receipt; the latter additionally needs the live
    // reentry authorization below. Unknown remains refused.
    const expected = single ? ['not-invoked', 'invoked-unverified'] : i === 0 ? ['invoked-unverified'] : ['not-invoked'];
    if (!expected.includes(context.invocation_status)) throw new ControllerError('owner-interruption-invocation-unknown', single
      ? 'single original begin requires a positively observed not-invoked or invoked-unverified dispatch'
      : 'original unverified / successor not-invoked required');
    if (single && context.invocation_status === 'invoked-unverified' && begin.unit.type !== 'execute-task') {
      throw new ControllerError('owner-interruption-reentry-scope-invalid', 'ordinary reentry is limited to an interrupted task');
    }
    let superseded = null;
    if (context.receipt_path !== null || context.saved_response !== 'none-observed') {
      if (i !== 0 || single) throw new ControllerError('saved-response-replay-required', 'successors must remain positively uninvoked and receiptless');
      superseded = inspectSupersededInterruption(cwd, begin, context, basis, held, options);
    }
    if (!Array.isArray(context.pending_questions)) throw new ControllerError('questions-invalid', 'explicit question inventory required');
    const merge = require('./forge-interaction').mergePendingQuestions;
    const pending = merge(merge(held.record.pending_questions || [], context.pending_questions), superseded?.questions || []);
    const roots = physicalRoots(context.roots);
    if (required.some(file => !roots.some(root => root.path === fs.realpathSync.native(file)))) throw new ControllerError('roots-unverified', 'interruption omitted a physical root');
    if (superseded && superseded.evidence.request_roots.some(file => !roots.some(root => root.path === file))) {
      throw new ControllerError('roots-unverified', 'interruption omitted a superseded attempt root');
    }
    if (options.processProbe({ cwd, begin: clone(begin), context, purpose: 'owner-interruption' }) !== 'stopped') throw new ControllerError('process-not-stopped', 'old native/process identity is active or unknown');
    for (const root of roots) {
      const proof = options.reconcileRoots({ cwd, root, context, begin: clone(begin) });
      if (!proof || proof.root_id !== root.root_id || proof.process_stopped !== true || proof.reconciled !== true) throw new ControllerError('roots-unreconciled', 'interruption root not reconciled');
    }
    proofs.push({ roots, pending_questions: pending, invocation_status: context.invocation_status,
      observation_reference: context.observation_reference, receipt_sha256: superseded?.evidence.receipt.sha256 || null,
      ...(superseded ? { superseded_attempt: superseded.evidence } : {}),
      historical_reason: 'owner-stopped-unverified-lineage', provenance_gaps: [single && context.invocation_status === 'not-invoked' ? 'dispatch-not-started' : 'receiptless-legacy-native'],
      process_stopped: true, roots_reconciled: true });
  }
  const reentry = proofs.length === 1 && proofs[0].invocation_status === 'invoked-unverified';
  const checkReentry = () => {
    const target = basis.targets[0], begin = lookupRecord(cwd, 'transaction', target.begin_key);
    assertInvokedReentryQuestions(cwd, basis.milestone, held.record, proofs[0].pending_questions);
    const current = select(cwd, { milestone: basis.milestone }, { ...options, inventoryReader: undefined, [REENTRY_INSPECTION]: basis.operation_id });
    assertInvokedReentrySelection(current, { unit: target.unit, slice: begin.after.state.active_slice });
    return begin.after.state.active_slice;
  };
  const persistedReentry = invokedSingleInterruption(basis);
  if (basis.safety && (reentry || persistedReentry) && (reentry !== persistedReentry
      || basis.safety[0].observation_reference !== proofs[0].observation_reference)) {
    throw new ControllerError('owner-interruption-evidence-changed', 'the live invocation observation changed');
  }
  if (sidecar) {
    const reference = proofs[0].reentry_authorization_reference;
    if (typeof reference !== 'string' || !reference.trim()) {
      throw new ControllerError('owner-interruption-reentry-authorization-required', 'started sidecar recovery needs live reentry authorization');
    }
    checkReentry();
  } else {
    const challenge = { operation_id: basis.operation_id, record_sha256: held.expectedRecordSha256,
      milestone: basis.milestone, actor: held.actor, targets: basis.targets.map(row => ({ begin_key: row.begin_key, begin_checksum: row.begin_checksum })),
      roots: proofs.map(row => row.roots),
      // A lone invoked original returns to ordinary selection with separate authorization.
      ...(reentry ? { reentry: { unit: basis.targets[0].unit, begin_key: basis.targets[0].begin_key, slice: checkReentry(),
        observation_reference: proofs[0].observation_reference, mode: 'ordinary-begin-same-unit', artifacts_accepted: false } } : {}),
      ...(proofs.some(row => row.superseded_attempt) ? { superseded_attempts: proofs.map(row => row.superseded_attempt || null) } : {}) };
    const attestation = options.attestOwnerInterruption(clone(challenge));
    if (!attestation || attestation.challenge_sha256 !== sha(challenge) || attestation.previous_owner_stopped !== true
      || attestation.workspace_quiescent !== true || typeof attestation.reference !== 'string' || !attestation.reference.trim()) throw new ControllerError('owner-interruption-attestation-required', 'live host must attest stopped owner and reconciled workspace');
    if (reentry) {
      const stored = basis.safety?.[0]?.reentry_authorization_reference;
      if (attestation.reentry_authorized !== true || typeof attestation.reentry_reference !== 'string' || !attestation.reentry_reference.trim()
        || stored !== undefined && stored !== attestation.reentry_reference) throw new ControllerError('owner-interruption-reentry-authorization-required', 'invoked lone original needs a live explicit reentry authorization');
      checkReentry();
      proofs[0].reentry_authorization_reference = attestation.reentry_reference;
    }
  }
  // A lone original also pins its observed invocation and reentry authorization:
  // a replayed phase whose live observation drifts refuses instead of skipping the
  // reentry reattestation. Multi-target lineages keep their historical identity.
  const safetyIdentity = rows => rows.map(row => ({ roots: row.roots, pending_questions: row.pending_questions,
    ...(rows.length === 1 ? { invocation_status: row.invocation_status,
      reentry_authorization_reference: row.reentry_authorization_reference ?? null } : {}),
    ...(row.superseded_attempt ? { receipt_sha256: row.receipt_sha256, superseded_attempt: row.superseded_attempt } : {}),
    ...(row.started_sidecar_attempt ? { receipt_sha256: row.receipt_sha256, started_sidecar_attempt: row.started_sidecar_attempt,
      started_sidecar_phase_clock: row.started_sidecar_phase_clock } : {}) }));
  if (basis.safety && sha(safetyIdentity(basis.safety)) !== sha(safetyIdentity(proofs))) {
    throw new ControllerError('owner-interruption-evidence-changed', 'interruption roots/questions/attempt evidence changed');
  }
  return proofs;
}
function ownerInterruptionIdentity(milestone, recordSha256, lineage) { return sha({ milestone, record_sha256: recordSha256, lineage }); }
function startedSidecarPublicationPlan(cwd, basis, target, terminal) {
  return { owner: cwd, milestone: basis.milestone, run_before_sha256: basis.run_before_sha256,
    begin_key: target.begin_key, begin_checksum: target.begin_checksum, operation_id: basis.operation_id,
    actor: clone(basis.actor), claim_sha256: basis.claim_sha256, lease_sha256: target.lease_sha256,
    started_sidecar_attempt: clone(basis.safety[0].started_sidecar_attempt),
    manifest_raw_sha256: sha(recordBytes(basis)), terminal_seed_sha256: sha(recordBytes(startedSidecarTerminalSeed(terminal))),
    terminal_created_at: terminal.created_at };
}
function startedSidecarStaging(cwd, basis, target, authority, leaseGuard, observation) {
  const roots = require('./forge-code-roots'), windows = require('./forge-owner-transport-window');
  const { lock } = require('./forge-artifact-reconciliation');
  const owner = roots.realDirectory(cwd);
  const control = path.join(roots.realDirectory(require('os').tmpdir()), path.basename(windows.controlRoot(owner)));
  const managedRoots = forgeRuns.assertOwnerInterruptionAuthority(authority, cwd).record.write_claim.execution_contract.code_roots;
  if ([owner, ...managedRoots.map(root => roots.realDirectory(root.path))].some(root => roots.within(root, control))) {
    throw new ControllerError('owner-interruption-staging-path-invalid', 'publication staging must be outside protected roots');
  }
  const publicationGuard = windows.currentPublicationGuard(owner, true);
  const mutex = ownerActivityLocks.get(path.resolve(cwd));
  const targets = new Set([
    interruptionFile(cwd, basis.operation_id),
    recordPaths(cwd, 'transaction', target.terminal_key)[0],
    recordPaths(cwd, 'result', target.terminal_key)[0],
    eventsFile(cwd, basis.milestone),
    recordPaths(cwd, 'boundary', target.unit)[0],
    forgeState.statePath(cwd, basis.milestone),
  ]);
  return { owner, control, operation: basis.operation_id, targets, assertAuthority() {
    lock.assertGuard(owner, windows.currentPublicationGuard(owner, true) === publicationGuard ? publicationGuard : undefined);
    if (!mutex || !forgeLock.assertOwned(mutex)) throw new ControllerError('owner-interruption-fence-lost', 'controller fence lost');
    forgeRuns.assertOwnerInterruptionAuthority(authority, cwd, target.unit);
    forgeLease.assertTerminalGuard(leaseGuard, cwd, target.unit);
    const pin = require('./forge-interrupted-sidecar-recovery').assertPublicationPin(observation, cwd);
    if (pin.operation_id !== basis.operation_id || pin.begin_checksum !== target.begin_checksum
      || pin.manifest_raw_sha256 !== sha(recordBytes(basis))) invalidStartedSidecarPublication();
  } };
}
function invalidStartedSidecarPublication() {
  throw new ControllerError('owner-interruption-publication-pin-mismatch', 'started sidecar publication differs from its authenticated intent');
}
function readStartedSidecarFile(cwd, file) {
  const relative = path.relative(cwd, file);
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts[0] !== '.gsd' || parts.length < 2 || parts.includes('..')) invalidStartedSidecarPublication();
  let cursor = cwd, stat;
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    try { stat = fs.lstatSync(cursor); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      invalidStartedSidecarPublication();
    }
  }
  if (stat.size > 16 * 1024 * 1024) invalidStartedSidecarPublication();
  const read = require('./forge-autonomy-sources').readBoundedStableFile(file, stat.size);
  if (read.error || read.stat.nlink !== 1 || read.stat.dev !== stat.dev || read.stat.ino !== stat.ino
    || read.stat.size !== stat.size || read.stat.mtimeMs !== stat.mtimeMs || read.stat.ctimeMs !== stat.ctimeMs) {
    invalidStartedSidecarPublication();
  }
  return read.buffer;
}
function readStartedSidecarJson(bytes, exact = false) {
  let parsed;
  try { parsed = JSON.parse(bytes); } catch { invalidStartedSidecarPublication(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalidStartedSidecarPublication();
  const { storage_checksum: checksum, ...record } = parsed;
  if ((checksum !== undefined && checksum !== sha(record)) || (exact && !bytes.equals(Buffer.from(recordBytes(record))))) {
    invalidStartedSidecarPublication();
  }
  return record;
}
function readStartedSidecarEffects(cwd, handle, committedRunBefore) {
  cwd = fs.realpathSync.native(cwd);
  const pin = require('./forge-interrupted-sidecar-recovery').assertPublicationPin(handle, cwd);
  const roots = require('./forge-code-roots');
  const at = Date.parse(pin?.terminal_created_at);
  if (!pin || roots.key(pin.owner) !== roots.key(cwd) || forgeIds.entityKind(pin.milestone) !== 'milestone' || !forgeIds.isValid(pin.milestone)
    || typeof pin.begin_key !== 'string' || !pin.begin_key
    || !Number.isFinite(at) || iso(at) !== pin.terminal_created_at
    || !['run_before_sha256', 'begin_checksum', 'operation_id', 'claim_sha256', 'lease_sha256',
      'manifest_raw_sha256', 'terminal_seed_sha256'].every(key => /^[a-f0-9]{64}$/.test(pin[key]))
    || !validStartedSidecarAttempt(pin.started_sidecar_attempt)) invalidStartedSidecarPublication();
  const actor = forgeRuns.observeHostSession(pin.actor?.host_runtime, process.env.FORGE_CLAUDE_OWNER_SESSION_ID);
  if (!actor || pin.actor.session_sha256 !== sha(actor.sessionId) || pin.operation_id !== ownerInterruptionIdentity(
    pin.milestone, pin.run_before_sha256, { begin_key: pin.begin_key, begin_checksum: pin.begin_checksum, successors: [] })) {
    invalidStartedSidecarPublication();
  }
  const read = file => readStartedSidecarFile(cwd, file);
  const runBytes = committedRunBefore ?? read(forgeRuns.runFile(cwd, pin.milestone));
  if (!runBytes || roots.digest(runBytes) !== pin.run_before_sha256) invalidStartedSidecarPublication();
  const run = readStartedSidecarJson(runBytes);
  const beginCopies = recordPaths(cwd, 'transaction', pin.begin_key).map(read).filter(Boolean);
  if (beginCopies.length !== 1) invalidStartedSidecarPublication();
  const begin = validateRecord(readStartedSidecarJson(beginCopies[0]), 'transaction', pin.begin_key);
  const claim = run.write_claim;
  if (sha(begin) !== pin.begin_checksum || begin.action !== 'begin' || begin.phase !== 'committed'
    || begin.milestone !== pin.milestone || begin.host_runtime !== run.host_runtime || begin.unit.type !== 'execute-task'
    || begin.batch || begin.linked_entry || begin.resumed_pause || begin.decomposition_entry
    || run.id !== pin.milestone || run.active !== true || run.kind !== 'milestone'
    || claim?.schema_version !== 2 || typeof claim.generation !== 'string' || claim.unit !== begin.unit.key
    || !require('./forge-write-claim').isHeld(claim) || sha(claim) !== pin.claim_sha256) invalidStartedSidecarPublication();
  const terminalKey = 'owner-interruption:' + sha({ operation_id: pin.operation_id, begin_key: pin.begin_key });
  const manifest = read(interruptionFile(cwd, pin.operation_id));
  const [terminalPath, alternate] = recordPaths(cwd, 'transaction', terminalKey);
  if (alternate && read(alternate)) invalidStartedSidecarPublication();
  const terminalBytes = read(terminalPath);
  const leaseBytes = read(forgeLease.leaseFile(cwd, begin.unit.key));
  if (!terminalBytes && (!leaseBytes || roots.digest(leaseBytes) !== pin.lease_sha256)) invalidStartedSidecarPublication();
  if (!terminalBytes) forgeLease.assertRetainedInterruptedLease(cwd, begin.unit.key, pin, null, leaseBytes);
  if (!manifest) {
    if (terminalBytes) invalidStartedSidecarPublication();
    return [];
  }
  if (roots.digest(manifest) !== pin.manifest_raw_sha256) invalidStartedSidecarPublication();
  const basis = readStartedSidecarJson(manifest, true), target = basis.targets?.[0], safety = basis.safety?.[0];
  if (basis.schema_version !== 1 || !invokedSingleInterruption(basis) || safety.started_sidecar_phase_clock !== STARTED_SIDECAR_PHASE_CLOCK
    || basis.milestone !== pin.milestone || basis.operation_id !== pin.operation_id || basis.run_before_sha256 !== pin.run_before_sha256
    || basis.claim_sha256 !== pin.claim_sha256 || sha(basis.actor) !== sha(pin.actor)
    || basis.previous_host_runtime !== run.host_runtime || basis.previous_session_sha256 !== sha(run.session_id)
    || sha(safety.started_sidecar_attempt) !== sha(pin.started_sidecar_attempt) || safety.receipt_sha256 !== pin.started_sidecar_attempt.receipt_sha256
    || target.operation_id !== pin.operation_id || target.begin_key !== pin.begin_key || target.begin_checksum !== pin.begin_checksum
    || target.unit !== begin.unit.key || target.generation !== begin.lease_generation || target.terminal_key !== terminalKey
    || target.lease_sha256 !== pin.lease_sha256) invalidStartedSidecarPublication();
  if (!terminalBytes) return startedSidecarTerminalEffects(cwd, basis, target, begin, null).map(row => ({ ...row, required: true }));
  const terminal = validateRecord(readStartedSidecarJson(terminalBytes, true), 'transaction', terminalKey);
  const phase = PHASES.indexOf(terminal.phase);
  if (!terminal.boundary || terminal.created_at !== pin.terminal_created_at || phase < 0
    || (leaseBytes ? roots.digest(leaseBytes) !== pin.lease_sha256 || phase >= PHASES.indexOf('lease-released')
      : phase < PHASES.indexOf('lease-release-pending'))) invalidStartedSidecarPublication();
  const seed = startedSidecarTerminalSeed(terminal);
  if (sha(recordBytes(seed)) !== pin.terminal_seed_sha256) invalidStartedSidecarPublication();
  forgeLease.assertRetainedInterruptedLease(cwd, begin.unit.key, pin, terminal.phase, leaseBytes);
  const state = read(forgeState.statePath(cwd, basis.milestone));
  const events = eventsFile(cwd, basis.milestone);
  return startedSidecarTerminalEffects(cwd, basis, target, begin, terminal, {
    seed, stateSha: state && roots.digest(state), events: parseEvents(events, read(events)?.toString('utf8') || ''),
  });
}
function writeStartedSidecarRegistry(cwd, handle, file, content, assertCurrent) {
  const roots = require('./forge-code-roots'), windows = require('./forge-owner-transport-window');
  const recovery = require('./forge-interrupted-sidecar-recovery');
  const owner = roots.realDirectory(cwd), guard = windows.currentPublicationGuard(owner, true);
  const plan = recovery.assertPublicationPin(handle, owner);
  const directory = windows.controlRoot(owner);
  const targets = new Set([forgeRuns.runFile(owner, plan.milestone), path.join(owner, '.gsd', 'forge', 'auto-mode.json')]);
  const staging = { owner, control: roots.realDirectory(directory), operation: plan.operation_id, targets, assertAuthority() {
    require('./forge-artifact-reconciliation').lock.assertHeld(owner, guard);
    if (recovery.assertPublicationPin(handle, owner).operation_id !== plan.operation_id) invalidStartedSidecarPublication();
    assertCurrent();
  } };
  writeAtomic(file, content, true, { [STARTED_SIDECAR_STAGING]: staging });
}
function makeInterruptionTerminal(cwd, basis, target, begin, first, index, at) {
  const uninvoked = uninvokedSingleInterruption(basis), invoked = invokedSingleInterruption(basis);
  const safety = basis.safety[index], role = index === 0 ? 'original' : 'successor';
  const typed = safety.started_sidecar_phase_clock === STARTED_SIDECAR_PHASE_CLOCK;
  const stateBytes = typed ? readStartedSidecarFile(cwd, forgeState.statePath(cwd, basis.milestone)) : undefined;
  const tx = uninvoked || invoked ? makeTransaction(cwd, { milestone: basis.milestone,
    result: uninvoked ? { status: 'cancelled', reason_code: 'owner-stopped-uninvoked-begin', output: {
      administrative_interruption: true, worker_result: 'not-invoked', artifacts_accepted: false, provider_called: false } }
      : invokedInterruptionResult(safety),
    state_patch: { active_slice: first.after.state.active_slice,
      active_task: begin.unit.type === 'execute-task' ? begin.unit.id : '\u2014', owner: null } },
  'expired-safe', begin.unit, target.terminal_key, INTERRUPTED_OWNER_TOKEN, begin.lease_generation, begin.host_runtime, at, { stateBytes })
    : makeTransaction(cwd, { milestone: basis.milestone,
      result: { status: 'failed', reason_code: 'owner-stopped-unverified-lineage', output: {
        administrative_interruption: true, worker_result: 'unverified', artifacts_accepted: false, provider_called: 'unknown' } },
      state_patch: { phase: 'blocked', active_slice: first.after.state.active_slice, active_task: '\u2014', owner: null } },
    'fail', begin.unit, target.terminal_key, INTERRUPTED_OWNER_TOKEN, begin.lease_generation, begin.host_runtime, at);
  // These are target namespace fields, never an adopted credential.
  tx.owner_digest = begin.owner_digest;
  tx.owner_interruption = { operation_id: basis.operation_id, target_begin: begin.idempotency_key,
    manifest_sha256: sha(basis), role, actor: clone(basis.actor) };
  if (safety.started_sidecar_attempt) {
    if (safety.started_sidecar_phase_clock !== undefined) tx.started_sidecar_phase_clock = safety.started_sidecar_phase_clock;
    const events = eventsFile(cwd, basis.milestone);
    const stateOptions = { at: tx.created_at };
    if (typed) {
      tx.started_sidecar_event_sequence = parseEvents(events, readStartedSidecarFile(cwd, events)?.toString('utf8') || '').length + 1;
      tx.after.prepared_state = forgeState.prepareUpdateFieldsFromBytes(cwd, tx.milestone, tx.after.state_patch,
        stateBytes, stateOptions);
    } else {
      tx.started_sidecar_event_sequence = readEvents(events).length + 1;
      tx.after.prepared_state = forgeState.prepareUpdateFields(cwd, tx.milestone, tx.after.state_patch, stateOptions);
    }
  }
  if (role === 'original' && !uninvoked && !invoked) tx.terminal_failure = { kind: 'owner-interruption', begin_key: begin.idempotency_key,
    begin_checksum: sha(begin), slice: begin.after.state.active_slice,
    safety: { ...safety, pending_questions: ownerInterruptionQuestions(basis) } };
  return tx;
}
function settleInterruptedLineage(cwd, handle, options) {
  const held = forgeRuns.assertOwnerInterruptionAuthority(handle, cwd), input = object(options.lineage, 'lineage');
  const operationId = ownerInterruptionIdentity(held.record.id, held.expectedRecordSha256, input);
  const file = interruptionFile(cwd, operationId);
  let basis = readRecordJson(file);
  if (basis && (basis.schema_version !== 1 || !Array.isArray(basis.targets) || !Array.isArray(basis.safety))) throw new ControllerError('owner-interruption-lineage-changed', 'malformed durable interruption basis');
  const first = lookupRecord(cwd, 'transaction', input.begin_key);
  if (!first || first.action !== 'begin' || first.phase !== 'committed' || first.milestone !== held.record.id
    || first.host_runtime !== held.record.host_runtime || input.begin_checksum !== sha(first)
    || !Array.isArray(input.successors)) throw new ControllerError('owner-interruption-lineage-invalid', 'exact original begin and all successors required');
  const roster = [first, ...laterBegins(cwd, first)];
  if (roster.some(row => row.owner_digest !== first.owner_digest || row.host_runtime !== held.record.host_runtime)) throw new ControllerError('owner-interruption-foreign-lineage', 'foreign owner/host begin cannot be administratively retired');
  const transactions = transactionDir(cwd);
  if (fs.existsSync(transactions)) {
    if (fs.lstatSync(transactions).isSymbolicLink()) throw new ControllerError('owner-resume-transactions-unknown', 'linked transaction directory');
    for (const name of fs.readdirSync(transactions)) {
      const entry = fs.lstatSync(path.join(transactions, name));
      if (!name.endsWith('.json') || !entry.isFile() || entry.isSymbolicLink()) throw new ControllerError('owner-resume-transactions-unknown', 'unknown transaction debris');
    }
  }
  if (sha(input.successors) !== sha(roster.slice(1).map(row => ({ key: row.idempotency_key, checksum: sha(row) })))) throw new ControllerError('owner-interruption-lineage-invalid', 'ordered successor roster differs');
  if (new Set(roster.map(row => row.unit.key)).size !== roster.length) throw new ControllerError('owner-interruption-lineage-invalid', 'repeated unit targets unsupported');
  const terminalKeys = roster.map(row => 'owner-interruption:' + sha({ operation_id: operationId, begin_key: row.idempotency_key }));
  const unrelated = pendingTransactions(cwd).filter(row => !terminalKeys.includes(row.idempotency_key));
  if (unrelated.length) throw new ControllerError('transaction-pending', 'unrelated pending transaction blocks interruption');
  if (pendingOwnerInterruptions(cwd).some(row => row.operation_id !== operationId)) throw new ControllerError('owner-interruption-pending', 'another administrative interruption remains pending');
  const records = discoverRecords(cwd, 'transaction');
  if (incompleteUnits(cwd, held.record.id).some(row => !roster.some(begin => begin.idempotency_key === row.idempotency_key))
    || records.some(row => row.milestone === held.record.id && !terminalKeys.includes(row.idempotency_key)
      && roster.some(begin => row.action !== 'begin' && row.unit.key === begin.unit.key && row.lease_generation === begin.lease_generation))) throw new ControllerError('owner-interruption-lineage-invalid', 'foreign terminal or unfinished unit exists');
  // Issue 550: only the stopped previous session's own EXPIRED byte-level locks are admitted
  // (archived below, after every live proof); any other lock still refuses before any effect.
  const sessionLocks = { runId: held.record.id, sessionId: held.record.session_id, currentSessionId: held.actor.sessionId, now: options.now };
  const lockInventory = require('./forge-filelock').interruptedSessionLocks(cwd, sessionLocks);
  if (!lockInventory.ok) throw new ControllerError('owner-resume-file-lock-present', 'unreconciled file lock: ' + lockInventory.foreign.join(', '));
  if (options.startedSidecarObservation !== undefined && lockInventory.locks.length) {
    throw new ControllerError('owner-resume-file-lock-present', 'unreconciled file-lock state blocks the started sidecar terminal');
  }
  const leaseFiles = roster.map(row => path.basename(forgeLease.leaseFile(cwd, row.unit.key)));
  const leaseDir = forgeLease.leasesDir(cwd);
  if (fs.existsSync(leaseDir) && (fs.lstatSync(leaseDir).isSymbolicLink() || fs.readdirSync(leaseDir).some(name => !leaseFiles.includes(name)))) throw new ControllerError('owner-resume-lease-present', 'foreign/unknown lease blocks interruption');
  if (!basis) {
    basis = { schema_version: 1, operation_id: operationId, milestone: held.record.id,
      run_before_sha256: held.expectedRecordSha256, claim_sha256: sha(held.record.write_claim || null),
      previous_host_runtime: held.record.host_runtime, previous_session_sha256: sha(held.record.session_id),
      actor: { host_runtime: held.actor.hostRuntime, session_sha256: sha(held.actor.sessionId) },
      targets: roster.map((row, i) => {
        const leaseFile = forgeLease.leaseFile(cwd, row.unit.key), observed = forgeLease.readLease(leaseFile);
        if (observed.corrupt || observed.record && (!forgeLease.validRecord(observed.record, row.unit.key)
          || observed.record.generation !== row.lease_generation || ownerDigest(observed.record.owner_token) !== row.owner_digest)) throw new ControllerError('lease-owner-mismatch', 'old generation/owner differs');
        return { operation_id: operationId, begin_key: row.idempotency_key, begin_checksum: sha(row), unit: row.unit.key,
          generation: row.lease_generation, terminal_key: terminalKeys[i], lease_sha256: observed.record ? sha(fs.readFileSync(leaseFile).toString('utf8')) : null };
      }) };
  } else if (basis.operation_id !== operationId || basis.run_before_sha256 !== held.expectedRecordSha256
    || basis.claim_sha256 !== sha(held.record.write_claim || null)
    || sha(basis.targets.map(row => row.begin_checksum)) !== sha(roster.map(sha))) throw new ControllerError('owner-interruption-lineage-changed', 'durable interruption basis differs');
  for (let i = 0; i < roster.length; i++) {
    const begin = roster[i], target = basis.targets[i];
    if (!target || target.operation_id !== operationId || target.begin_key !== begin.idempotency_key
      || target.unit !== begin.unit.key || target.generation !== begin.lease_generation || target.terminal_key !== terminalKeys[i]
      || target.lease_sha256 !== null && !/^[a-f0-9]{64}$/.test(target.lease_sha256)) throw new ControllerError('owner-interruption-lineage-changed', 'durable target differs');
    const observed = forgeLease.readLease(forgeLease.leaseFile(cwd, begin.unit.key));
    if (observed.corrupt || observed.record && (!forgeLease.validRecord(observed.record, begin.unit.key)
      || observed.record.generation !== begin.lease_generation || ownerDigest(observed.record.owner_token) !== begin.owner_digest)) throw new ControllerError('lease-owner-mismatch', 'target owner/generation changed');
  }
  const proofs = inspectInterruptionTargets(cwd, handle, basis, options);
  forgeRuns.bindOwnerInterruptionAuthority(handle, cwd, basis);
  const typedMutex = options.startedSidecarObservation && require('./forge-interrupted-sidecar-recovery')
    .publicationMutexAuthority(options.startedSidecarObservation, cwd);
  // Validate EVERY target before writing any intent or releasing the first lease.
  for (const target of basis.targets) {
    const checked = forgeLease.withTerminalGuard(cwd, target.unit, guard => forgeLease.inspectInterrupted(guard, handle, cwd, target.unit),
      { publicationMutex: typedMutex, slot: 1 });
    if (!checked.ok) throw new ControllerError('lease-owner-mismatch', checked.reason);
  }
  if (!basis.safety) basis.safety = proofs;
  forgeRuns.assertOwnerInterruptionCapacity(handle, cwd, basis);
  for (const lock of lockInventory.locks) {
    forgeRuns.assertOwnerInterruptionAuthority(handle, cwd);
    const archived = require('./forge-filelock').archiveInterruptedSessionLock(cwd, lock, sessionLocks, handle, basis.targets.at(-1).unit);
    if (!archived.ok) throw new ControllerError('owner-resume-file-lock-present', 'file lock changed during interruption: ' + lock.name);
  }
  const typed = basis.safety[0].started_sidecar_phase_clock === STARTED_SIDECAR_PHASE_CLOCK;
  const sidecarProof = options.startedSidecarObservation;
  const recovery = sidecarProof === undefined ? null : require('./forge-interrupted-sidecar-recovery');
  const pinnedPlan = recovery?.assertPublicationPin(sidecarProof, cwd, { allowUnassigned: true });
  if (typed ? !recovery || !pinnedPlan && fs.existsSync(file) : pinnedPlan) invalidStartedSidecarPublication();
  if (!typed && !fs.existsSync(file)) { writeAtomic(file, basis); fail(options, 'owner-interruption-after-manifest'); }
  for (let i = basis.targets.length - 1; i >= 0; i--) {
    const target = basis.targets[i], begin = roster[i];
    const output = forgeLease.withTerminalGuard(cwd, target.unit, guard => {
      let tx = lookupRecord(cwd, 'transaction', target.terminal_key);
      const started = basis.safety[i].started_sidecar_attempt;
      const phaseClock = started ? basis.safety[i].started_sidecar_phase_clock : undefined;
      const writeOptions = typed ? { ...options,
        [STARTED_SIDECAR_STAGING]: startedSidecarStaging(cwd, basis, target, handle, guard, sidecarProof),
      } : options;
      const check = () => {
        forgeRuns.assertOwnerInterruptionAuthority(handle, cwd, target.unit);
        inspectInterruptionTargets(cwd, handle, basis, options, guard);
        const checked = forgeLease.inspectInterrupted(guard, handle, cwd, target.unit);
        if (!checked.ok) throw new ControllerError('lease-owner-mismatch', checked.reason);
      };
      check();
      if (typed) {
        const existingIntent = tx;
        if (existingIntent && !pinnedPlan) invalidStartedSidecarPublication();
        tx ||= makeInterruptionTerminal(cwd, basis, target, begin, first, i,
          pinnedPlan ? Date.parse(pinnedPlan.terminal_created_at) : nowOf(options));
        const plan = startedSidecarPublicationPlan(cwd, basis, target, tx);
        if (pinnedPlan) {
          if (sha(plan) !== sha(pinnedPlan)) invalidStartedSidecarPublication();
        } else {
          check();
          const mutex = ownerActivityLocks.get(path.resolve(cwd));
          const { registryLockEffects } = forgeRuns.assertOwnerInterruptionAuthority(handle, cwd);
          const lockEffects = startedSidecarLockEffects(cwd, mutex, registryLockEffects, guard, target.unit);
          recovery.sealPublication(sidecarProof, plan, { lock_effects: lockEffects });
          if (sha(recovery.assertPublicationPin(sidecarProof, cwd)) !== sha(plan)) invalidStartedSidecarPublication();
          fail(options, 'owner-interruption-after-publication-seal');
        }
        check();
        if (!fs.existsSync(file)) {
          readStartedSidecarEffects(cwd, sidecarProof);
          writeAtomic(file, basis, false, writeOptions); fail(options, 'owner-interruption-after-manifest');
        }
        if (!existingIntent) {
          saveTransaction(cwd, tx, Date.parse(tx.created_at), writeOptions);
          fail(options, 'owner-interruption-after-intent');
        }
      }
      if (!tx) {
        // Issue 550: a lone begin whose dispatch never started produced no worker
        // output. It is released as expired-safe (not a failure needing a linked
        // entry), so the unit returns to ordinary selection with a normal begin.
        // A lone invoked begin needs the live reentry authorization recorded in
        // the manifest. The started sidecar variant additionally pins custody and
        // reconciliation. No worker artifacts are accepted by this disposition.
        tx = makeInterruptionTerminal(cwd, basis, target, begin, first, i, nowOf(options));
        if (started) check();
        saveTransaction(cwd, tx, nowOf(options), options);
        fail(options, 'owner-interruption-after-intent');
      }
      if (tx.owner_interruption?.operation_id !== operationId || tx.owner_interruption.manifest_sha256 !== sha(basis)) throw new ControllerError('record-conflict', 'interruption terminal differs');
      // Every started-sidecar phase can be reconstructed from the same intent
      // after a restart, regardless of the new caller's clock.
      const phaseOptions = phaseClock === STARTED_SIDECAR_PHASE_CLOCK
        ? { ...writeOptions, now: () => Date.parse(tx.created_at) } : options;
      const publisherOptions = typed ? phaseOptions : undefined;
      if (tx.phase === 'intent') { check(); publishResult(cwd, tx.result, publisherOptions); setPhase(cwd, tx, 'result-published', phaseOptions); }
      if (tx.phase === 'result-published') { check(); publishEvent(cwd, tx.milestone, tx.event, publisherOptions); setPhase(cwd, tx, 'event-published', phaseOptions); }
      if (tx.phase === 'event-published') { check(); publishBoundary(cwd, tx.boundary, publisherOptions); setPhase(cwd, tx, 'boundary-pending', phaseOptions); }
      if (tx.phase === 'boundary-pending') {
        check(); const current = logicalState(forgeState.read(cwd, begin.milestone));
        for (const key of Object.keys(tx.after.state_patch)) {
          if (Object.prototype.hasOwnProperty.call(tx.after.state, key)
            && stableStringify(current[key]) !== stableStringify(tx.before.state[key])
            && stableStringify(current[key]) !== stableStringify(tx.after.state[key])) throw new ControllerError('state-successor-conflict', 'administrative STATE patch conflicts with current state');
        }
        publishState(cwd, tx, publisherOptions); setPhase(cwd, tx, 'state-published', phaseOptions);
      }
      if (tx.phase === 'state-published') { check(); setPhase(cwd, tx, 'lease-release-pending', phaseOptions); }
      if (tx.phase === 'lease-release-pending') {
        check();
        const released = forgeLease.releaseInterrupted(guard, handle, cwd, target.unit,
          phaseClock === STARTED_SIDECAR_PHASE_CLOCK ? sidecarProof : undefined);
        if (!released.ok) throw new ControllerError('lease-owner-mismatch', released.reason); setPhase(cwd, tx, 'lease-released', phaseOptions); }
      if (tx.phase === 'lease-released') { check(); tx.boundary.handoff_ready = true;
        tx.boundary.committed_at = started ? tx.created_at : iso(nowOf(options));
        publishBoundary(cwd, tx.boundary, publisherOptions); setPhase(cwd, tx, 'boundary-ready', phaseOptions); }
      if (tx.phase === 'boundary-ready') { check(); setPhase(cwd, tx, 'committed', phaseOptions); }
      return { ok: true };
    }, { publicationMutex: typedMutex, slot: 2 });
    if (!output.ok) throw new ControllerError('lease-owner-mismatch', output.reason);
  }
  fail(options, 'owner-interruption-before-owner-transfer');
  return { operation_id: operationId, milestone: basis.milestone, manifest_sha256: sha(basis),
    terminals: basis.targets.map(target => ({ key: target.terminal_key, sha256: sha(lookupRecord(cwd, 'transaction', target.terminal_key)) })) };
}
function assertInterruptedEntryActor(cwd, failure, input, options) {
  if (!witnessedOwnerInterruption(cwd, failure)) throw new ControllerError('owner-interruption-witness-invalid', 'unwitnessed administrative failure');
  const record = forgeRuns.get(cwd, failure.milestone);
  if (Array.isArray(record?.pending_decisions) && record.pending_decisions.length) throw new ControllerError('pending-questions', 'run decisions remain unresolved');
  const observed = forgeRuns.observeHostSession(input.host_runtime, options.expectedSession);
  if (!record || record.active !== true || !forgeRuns.knownResumeBinding(record) || !observed
    || record.host_runtime !== observed.hostRuntime || record.session_id !== observed.sessionId
    || ownerDigest(input.owner_token) === failure.owner_digest) throw new ControllerError('owner-interruption-actor-mismatch', 'current observed owner and a new token are required');
}

function verifiedFailure(cwd, transaction, eventIndex) {
  if (!transaction?.terminal_failure || transaction.phase !== 'committed') return null;
  if (transaction.owner_interruption && !witnessedOwnerInterruption(cwd, transaction)) return null;
  const begin = lookupRecord(cwd, 'transaction', transaction.terminal_failure.begin_key);
  const result = lookupRecord(cwd, 'result', transaction.idempotency_key);
  const event = eventIndex ? eventIndex.get(transaction.idempotency_key)
    : readEvents(eventsFile(cwd, transaction.milestone)).find(item => item.idempotency_key === transaction.idempotency_key);
  const content = event && { ...event }; if (content) delete content.sequence;
  if (!begin || sha(begin) !== transaction.terminal_failure.begin_checksum || !result || sha(result) !== sha(transaction.result)
    || !content || sha(content) !== sha(transaction.event) || result.status !== 'failed') {
    throw new ControllerError('record-conflict', 'vínculo de falha consumida divergente');
  }
  return { transaction, begin, result, slice: transaction.terminal_failure.slice };
}
function failureProjection(cwd, milestone) {
  return failureProjectionFromRecords(cwd, milestone, discoverRecords(cwd, 'transaction'));
}
function failureProjectionFromRecords(cwd, milestone, records) {
  const failures = records.filter(item => item.milestone === milestone && item.terminal_failure && item.phase === 'committed')
    .map(item => verifiedFailure(cwd, item)).filter(Boolean);
  for (const failure of failures) {
    const entries = records.filter(item => item.action === 'begin' && item.phase === 'committed'
      && item.linked_entry && item.linked_entry.failure_key === failure.transaction.idempotency_key);
    for (const entry of entries) {
      if (entry.linked_entry.failure_checksum !== sha(failure.transaction)) throw new ControllerError('record-conflict', 'entrada aponta para falha divergente');
    }
    failure.entry = entries.length ? entries[entries.length - 1] : null;
  }
  return failures;
}
// Exempt only ancestors whose immutable links and scope are fully verified.
function failureAncestors(cwd, key, eventIndex) {
  const keys = new Set();
  let failure = lookupRecord(cwd, 'transaction', key), expected = null;
  while (failure) {
    if (keys.has(failure.idempotency_key)) throw new ControllerError('entry-ancestry-invalid', 'failure cycle');
    const checked = verifiedFailure(cwd, failure, eventIndex), begin = checked?.begin;
    // Terminal failures encode the STATE no-slice sentinel as null.
    const beginSlice = begin?.after?.state?.active_slice === '—' ? null : begin?.after?.state?.active_slice;
    if (!checked || begin.action !== 'begin' || begin.phase !== 'committed'
      || begin.unit.key !== failure.unit.key || begin.milestone !== failure.milestone
      || begin.owner_digest !== failure.owner_digest || begin.host_runtime !== failure.host_runtime
      || beginSlice !== failure.terminal_failure.slice
      || expected && (expected.failure_checksum !== sha(failure) || expected.unit !== failure.unit.key
        || expected.milestone !== failure.milestone || expected.slice !== failure.terminal_failure.slice
        || expected.owner_digest !== failure.owner_digest && !failure.owner_interruption || expected.host_runtime !== failure.host_runtime
        || sha(expected.roots) !== sha(failure.terminal_failure.safety.roots)
        || expected.begin_checksum !== failure.terminal_failure.begin_checksum)) {
      throw new ControllerError('entry-ancestry-invalid', 'failure ancestry identity mismatch');
    }
    keys.add(failure.idempotency_key);
    if (!begin.linked_entry) break;
    const link = begin.linked_entry;
    if (link.owner_digest !== failure.owner_digest || link.host_runtime !== failure.host_runtime
      || sha(link.roots) !== sha(failure.terminal_failure.safety.roots)) throw new ControllerError('entry-ancestry-invalid', 'entry roots/owner mismatch');
    expected = { ...link, unit: failure.unit.key, milestone: failure.milestone, slice: failure.terminal_failure.slice };
    failure = lookupRecord(cwd, 'transaction', link.failure_key);
    if (!failure) throw new ControllerError('entry-ancestry-invalid', 'missing ancestor');
  }
  if (!keys.size) throw new ControllerError('entry-ancestry-invalid', 'missing failure');
  return keys;
}
function assertUnitAvailable(cwd, milestone, unit, slice, options, linked = {}) {
  if (pendingOwnerInterruptions(cwd).length) throw new ControllerError('owner-interruption-pending', 'administrative interruption has not been committed by its owner');
  if (pendingTransactions(cwd).some(item => item.idempotency_key !== linked.transactionKey && (item.terminal_failure || item.linked_entry))) throw new ControllerError('transaction-pending', 'transação vinculada incompleta impede begin');
  const ancestors = linked.failureKey ? failureAncestors(cwd, linked.failureKey) : new Set();
  const failures = failureProjection(cwd, milestone).filter(item => !ancestors.has(item.transaction.idempotency_key));
  const current = forgeState.read(cwd, milestone);
  const inventory = !current ? {} : options && typeof options.inventoryReader === 'function'
    ? options.inventoryReader(cwd, milestone, current) : discoverInventory(cwd, milestone, current);
  const candidates = inventory.slices?.filter(item => item.id === (slice || (/slice$/.test(unit.type) ? unit.id : null))
    || !slice && unit.type === 'execute-task' && item.tasks?.some(task => task.id === unit.id)) || [];
  const candidate = candidates.length === 1 ? candidates[0] : null;
  const targetSlice = slice || (/slice$/.test(unit.type) ? unit.id : null);
  const knownTaskScope = candidate && candidate.id === targetSlice && candidate.tasks?.some(task => task.id === unit.id);
  // Task IDs repeat in each slice. Unknown scope remains fail-closed; a known
  // independent slice must not inherit another slice's same-named task failure.
  const sameUnit = item => item.begin.unit.key === unit.key && (unit.type !== 'execute-task'
    || !targetSlice || !knownTaskScope || !item.slice || item.slice === targetSlice);
  if (failures.some(item => sameUnit(item) || !item.entry && item.slice && item.slice === targetSlice)) {
    throw new ControllerError('failure-deferred', 'unidade exige reentrada vinculada autorizada');
  }
  if (inventory.dependency_validation && candidate && (candidate.dependency_status !== 'valid'
    || candidate.dependencies.some(id => !inventory.slices.some(other => other.id === id && other.checked)))) {
    throw new ControllerError('dependencies-blocked', 'dependências da unidade não verificadas');
  }
}
function terminalIdentity(cwd, input) {
  const begin = lookupRecord(cwd, 'transaction', opaque(input.begin_key, 'begin_key', true));
  const unit = unitFromRequest(input);
  const host = forgeRuntime.normalizeHostRuntime(input.host_runtime);
  if (!begin || begin.action !== 'begin' || begin.phase !== 'committed' || begin.unit.key !== unit.key
    || begin.milestone !== input.milestone || begin.host_runtime !== host || begin.owner_digest !== ownerDigest(input.owner_token)
    || input.slice && input.slice !== begin.after.state.active_slice
    || input.generation && input.generation !== begin.lease_generation
    || own(input, 'begin_checksum') && input.begin_checksum !== undefined && input.begin_checksum !== sha(begin)) {
    throw new ControllerError('unit-identity-mismatch', 'snapshot e begin durável divergentes');
  }
  return begin;
}
function physicalRoots(roots) {
  if (!Array.isArray(roots) || !roots.length) throw new ControllerError('roots-unverified', 'raízes da tentativa ausentes');
  const ids = new Set();
  return roots.map(root => {
    if (!root || typeof root.root_id !== 'string' || ids.has(root.root_id)) throw new ControllerError('roots-unverified', 'root_id inválido');
    ids.add(root.root_id);
    const real = fs.realpathSync.native(root.path), stat = fs.statSync(real, { bigint: true });
    if (!stat.isDirectory()) throw new ControllerError('roots-unverified', 'raiz não é diretório');
    return { root_id: root.root_id, path: real, dev: String(stat.dev), ino: String(stat.ino) };
  }).sort((a, b) => a.root_id.localeCompare(b.root_id));
}
function inspectFailure(cwd, begin, failure, options, terminal) {
  if (!options || typeof options.inspectAttempt !== 'function' || typeof options.processProbe !== 'function') {
    throw new ControllerError('failure-inspector-required', 'inspeção viva do host obrigatória');
  }
  const context = originalAttemptContext(cwd, begin, options.inspectAttempt({ cwd, begin: clone(begin), references: clone(failure || {}) }), options);
  if (!context || typeof context.receipt_path !== 'string' || !context.request) throw new ControllerError('attempt-evidence-missing', 'receipt/pedido original ausente');
  const recovery = require('./forge-attempt-recovery.js');
  // The live terminal guard keeps priority; an archived proof (#382) is only a
  // historical identity source and never relaxes saved-response replay below.
  const terminalInspection = terminal && context.request.linked_begin_key
    ? recovery.inspectTerminalRequest(context.request, { ...options, ...terminal }) : null;
  const archived = terminalInspection ? null : archivedProof(cwd, begin, context);
  const historical = terminalInspection || archived;
  const identity = historical?.identity || recovery.requestIdentity(recovery.canonicalRequest(context.request));
  if (`${identity.unit_type}/${identity.task_id || identity.slice_id || identity.milestone_id}` !== begin.unit.key
    || identity.milestone_id !== begin.milestone || identity.host !== begin.host_runtime
    || identity.slice_id && begin.after.state.active_slice !== identity.slice_id) {
    throw new ControllerError('attempt-identity-mismatch', 'pedido original não corresponde ao begin');
  }
  // Terminal data is not a dispatch binding. Without one the inspector keeps
  // writer_possible unknown, conservatively requiring every root reconciled.
  const inspection = recovery.inspectReceipt(context.receipt_path, { request: terminalInspection || archived?.linked ? undefined : context.request, processProbe: options.processProbe });
  if (inspection.receipt.recovery_identity_sha256 && inspection.receipt.recovery_identity_sha256 !== require('./forge-code-roots').digest(identity)
    || archived && archived.receipt_sha256 !== inspection.receipt_sha256
    || inspection.receipt.fingerprint && inspection.receipt.fingerprint !== (historical?.fingerprint || require('./forge-unit-sidecar').artifactFingerprint(context.request))) {
    throw new ControllerError('attempt-identity-mismatch', 'receipt não corresponde ao pedido original');
  }
  if (!inspection.receipt_checked || inspection.process_stopped !== true) throw new ControllerError('process-not-stopped', 'processo ativo ou desconhecido');
  if (inspection.valid_saved_response || inspection.receipt?.saved_candidate) {
    if (typeof options.replaySavedResponse === 'function') options.replaySavedResponse({ context, inspection });
    throw new ControllerError('saved-response-replay-required', 'resposta salva exige validação/publicação pelo contrato original');
  }
  if (!['failed', 'abandoned'].includes(inspection.phase) || typeof inspection.receipt.failure?.reason_code !== 'string'
    || !inspection.receipt.failure.reason_code.trim()) {
    throw new ControllerError('terminal-failure-required', 'receipt sem evidência de falha terminal');
  }
  const roots = physicalRoots(context.roots);
  const requiredPaths = [cwd, context.request.cwd, context.request.contextRoot, context.request.execution_contract?.owner,
    ...(context.request.execution_contract?.code_roots || []).map(root => root.path)].filter(Boolean);
  if (requiredPaths.some(rootPath => !roots.some(root => root.path === fs.realpathSync.native(rootPath)))) {
    throw new ControllerError('roots-unverified', 'manifesto omite raiz física da tentativa');
  }
  if (inspection.writer_possible !== false) {
    if (typeof options.reconcileRoots !== 'function') throw new ControllerError('roots-unreconciled', 'writer possível exige reconciliação de todas as raízes');
    for (const root of roots) {
      const proof = options.reconcileRoots({ cwd, root, context, inspection, begin: clone(begin) });
      if (!proof || proof.process_stopped !== true || proof.reconciled !== true || proof.root_id !== root.root_id) {
        throw new ControllerError('roots-unreconciled', `raiz pendente: ${root.root_id}`);
      }
    }
  }
  const questions = context.pending_questions || [];
  if (!Array.isArray(questions) || questions.some(item => !item.id || !['pending', 'resolved'].includes(item.status))) throw new ControllerError('questions-invalid', 'pendências sem identidade');
  return { receipt_sha256: inspection.receipt_sha256, roots, pending_questions: clone(questions),
    historical_reason: inspection.receipt.failure.reason_code,
    provenance_gaps: context.provenance_gaps || [], process_stopped: true, roots_reconciled: true };
}
function assertNoSuccessor(cwd, begin, terminalKey) {
  const events = readEvents(eventsFile(cwd, begin.milestone));
  const index = events.findIndex(item => item.idempotency_key === begin.idempotency_key);
  if (index < 0) throw new ControllerError('begin-event-missing', 'begin sem evento durável');
  if (events.slice(index + 1).some(item => item.action === 'begin' && item.idempotency_key !== begin.idempotency_key)) {
    throw new ControllerError('successor-conflict', 'unidade já possui begin sucessor');
  }
  assertNoTerminal(cwd, begin, terminalKey, events.slice(index + 1));
}
function assertNoTerminal(cwd, begin, terminalKey, later) {
  if (later.some(item => item.unit === begin.unit.key && item.idempotency_key !== terminalKey
    && ['complete', 'fail', 'pause', 'expired-safe', 'persist-result'].includes(item.action))
    || discoverRecords(cwd, 'transaction').some(item => item.unit.key === begin.unit.key && item.milestone === begin.milestone
      && item.lease_generation === begin.lease_generation && item.idempotency_key !== terminalKey
      && ['complete', 'fail', 'pause', 'expired-safe', 'persist-result'].includes(item.action))) {
    throw new ControllerError('terminal-conflict', 'unidade já possui transição terminal');
  }
  if (pendingTransactions(cwd).some(item => item.idempotency_key !== terminalKey)) throw new ControllerError('transaction-pending', 'transação pendente impede consumo');
}
function laterBegins(cwd, begin) {
  const events = readEvents(eventsFile(cwd, begin.milestone));
  const index = events.findIndex(row => row.idempotency_key === begin.idempotency_key && row.action === 'begin');
  if (index < 0) throw new ControllerError('begin-event-missing', 'begin has no published event');
  const seen = new Set();
  return events.slice(index + 1).filter(row => row.action === 'begin').map(event => {
    const row = lookupRecord(cwd, 'transaction', event.idempotency_key);
    if (!row || row.phase !== 'committed' || row.action !== 'begin' || row.milestone !== begin.milestone
      || row.unit.key !== event.unit || seen.has(row.idempotency_key)) throw new ControllerError('record-conflict', 'successor history ambiguous');
    seen.add(row.idempotency_key); return row;
  });
}
// ── Issue 440 (S02/T06): read-only admission of a recovery successor ────────────
// After a proved abandonment (forge-attempt-abandon) the recovery opens a NEW
// attempt under the SAME controller begin the abandoned attempt held: same
// committed begin, lease generation, owner and run write claim (DS4). This only
// reads under the transaction mutex: no record, lease, claim or generation is
// created or renewed. reenter (a new generation) is a different path.
const ATTEMPT_SUCCESSOR_CODES = Object.freeze(['attempt-successor-begin-changed', 'attempt-successor-generation-changed',
  'attempt-successor-claim-divergent', 'attempt-successor-terminal']);
function admitAttemptSuccessor(cwd, input, options = {}) {
  return withMutex(cwd, 'unit-controller-transactions', () => admitAttemptSuccessorInside(cwd, input, options || {}));
}
function admitAttemptSuccessorInside(cwd, input, options) {
  const request = object(input, 'request');
  const unit = forgeLease.normalizeUnitKey(opaque(request.unit, 'unit', true));
  const milestone = opaque(request.milestone, 'milestone', true), beginKey = opaque(request.begin_key, 'begin_key', true);
  const generation = opaque(request.lease_generation, 'lease_generation', true), ownerToken = opaque(request.owner_token, 'owner_token', true);
  const hostRuntime = forgeRuntime.normalizeHostRuntime(request.host_runtime), runId = opaque(request.run_id, 'run_id', true);
  const claim = object(request.claim, 'claim');
  const refuse = (code, message) => { throw new ControllerError(code, message); };
  if (pendingTransactions(cwd).length) refuse('transaction-pending', 'transação pendente impede o novo begin da recuperação');
  const begin = lookupRecord(cwd, 'transaction', beginKey);
  if (!begin || begin.action !== 'begin' || begin.phase !== 'committed' || begin.unit?.key !== unit || begin.milestone !== milestone
      || begin.host_runtime !== hostRuntime || begin.owner_digest !== ownerDigest(ownerToken)) refuse('attempt-successor-begin-changed', 'begin original ausente, não commitado ou de outro owner');
  if (begin.lease_generation !== generation) refuse('attempt-successor-generation-changed', 'geração de lease diferente da tentativa abandonada');
  let later, events;
  try { later = laterBegins(cwd, begin); events = readEvents(eventsFile(cwd, begin.milestone)); }
  catch (error) { if (error instanceof ControllerError) refuse('attempt-successor-begin-changed', 'histórico do begin ambíguo'); throw error; }
  if (later.some(row => row.unit.key === unit)) refuse('attempt-successor-begin-changed', 'a unidade já possui begin posterior');
  const index = events.findIndex(row => row.idempotency_key === begin.idempotency_key && row.action === 'begin');
  try { assertNoTerminal(cwd, begin, undefined, events.slice(index + 1)); }
  catch (error) {
    if (error?.code === 'terminal-conflict') refuse('attempt-successor-terminal', 'a unidade já possui transição terminal');
    throw error;
  }
  const held = forgeLease.readLease(forgeLease.leaseFile(cwd, unit));
  if (!held.record || !forgeLease.validRecord(held.record, unit) || held.record.generation !== generation
      || held.record.owner_token !== ownerToken || held.record.request_id !== beginKey) refuse('attempt-successor-generation-changed', 'lease atual não é a geração do begin original');
  const run = forgeRuns.get(cwd, runId);
  if (!run?.active || !run.write_claim || run.write_claim.released || claim.released || claim.generation === undefined
      || sha(run.write_claim) !== sha(claim)) refuse('attempt-successor-claim-divergent', 'claim de escrita do run diverge do claim da tentativa');
  // The canonical transport admission (no boundary key): time always prevails.
  let admission;
  try { admission = decideTimeAdmission(cwd, { milestone, unit, now: options.now, kind: 'begin' }); }
  catch { admission = { allowed: false, reason_code: 'milestone-time-invalid' }; }
  if (!admission.allowed) throw new ControllerError(admission.reason_code, 'Entrada recusada pelo contrato de tempo da milestone', admission.details);
  return Object.freeze({ ok: true, admitted: true, begin_key: beginKey, begin_checksum: sha(begin), lease_generation: generation,
    owner_digest: begin.owner_digest, run_id: runId, claim_sha256: sha(run.write_claim), time_admission: admission.decision, provider_called: false });
}
function uninvokedEvidence(cwd, begin, successor, original, options) {
  if (successor.owner_digest !== begin.owner_digest || successor.host_runtime !== begin.host_runtime) throw new ControllerError('successor-owner-mismatch', 'successor owner differs');
  const context = options.inspectAttempt({ cwd, begin: clone(successor), references: { purpose: 'abandon-before-dispatch', original_begin_key: begin.idempotency_key } });
  // This is the live host's positive observation of no invocation. A missing
  // receipt, PID, elapsed TTL or a serialized flag never makes this assertion.
  if (context?.begin_key !== successor.idempotency_key || context.begin_checksum !== sha(successor)
    || context.invocation_status !== 'not-invoked' || typeof context.observation_reference !== 'string' || !context.observation_reference.trim()
    || !context.request || context.receipt_path != null) throw new ControllerError('successor-not-proved-uninvoked', 'positive host observation required');
  const recovery = require('./forge-attempt-recovery'), api = require('./forge-code-roots');
  const identity = recovery.requestIdentity(recovery.canonicalRequest(context.request));
  if (`${identity.unit_type}/${identity.task_id || identity.slice_id || identity.milestone_id}` !== successor.unit.key
    || identity.milestone_id !== begin.milestone || identity.host !== successor.host_runtime
    || identity.slice_id && identity.slice_id !== successor.after.state.active_slice
    || api.digest(context.request.claim || null) !== original.claim_sha256) throw new ControllerError('successor-scope-mismatch', 'successor request/claim differs');
  const roots = physicalRoots(context.roots);
  if (sha(roots) !== sha(original.roots) || [context.request.cwd, context.request.contextRoot,
    context.request.execution_contract?.owner, ...(context.request.execution_contract?.code_roots || []).map(root => root.path)]
    .filter(Boolean).some(file => !roots.some(root => root.path === fs.realpathSync.native(file)))) throw new ControllerError('roots-unverified', 'successor physical roots differ');
  if (options.processProbe({ begin_key: successor.idempotency_key, invocation_status: 'not-invoked', observation_reference: context.observation_reference }) !== 'stopped') throw new ControllerError('process-not-stopped', 'successor writer unknown');
  for (const root of roots) {
    const result = options.reconcileRoots({ cwd, root, context, begin: clone(successor), inspection: { invocation_status: 'not-invoked' } });
    if (result?.root_id !== root.root_id || result.process_stopped !== true || result.reconciled !== true) throw new ControllerError('roots-unreconciled', 'successor root unreconciled');
  }
  return { original_begin_key: begin.idempotency_key, original_begin_checksum: sha(begin),
    begin_key: successor.idempotency_key, begin_checksum: sha(successor), request_sha256: recovery.callerRequestHash(context.request),
    claim_sha256: original.claim_sha256, roots, observation_sha256: sha(context.observation_reference) };
}
function compensationKey(begin, successor) { return 'abandon-before-dispatch:' + sha({ original: sha(begin), successor: sha(successor) }); }
function reconcilePartialSuccessors(cwd, input, options = {}) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => {
    const begin = terminalIdentity(cwd, input), original = inspectSettledAttempt(cwd, begin, options, ['partial', 'blocked']);
    const observed = forgeRuns.inspectOwnerResume(cwd, begin.milestone, { hostRuntime: begin.host_runtime, expectedSession: options.expectedSession });
    const held = forgeRuns.get(cwd, begin.milestone);
    if (!['same-owner-active', 'same-owner-inactive'].includes(observed.status)
      || require('./forge-code-roots').digest(held?.write_claim || null) !== original.claim_sha256) throw new ControllerError('successor-owner-mismatch', 'observed existing owner and exact claim required');
    const successors = laterBegins(cwd, begin);
    const locators = successors.map(row => ({ key: row.idempotency_key, checksum: sha(row) }));
    if (!successors.length || !Array.isArray(input.successors) || sha(input.successors) !== sha(locators)) throw new ControllerError('successor-inventory-mismatch', 'exact ordered successor inventory required');
    const prepared = successors.map(row => {
      const proof = uninvokedEvidence(cwd, begin, row, original, options), key = compensationKey(begin, row);
      const existing = lookupRecord(cwd, 'transaction', key);
      if (existing && (existing.action !== 'pause' || existing.unit.key !== row.unit.key || existing.milestone !== row.milestone
        || existing.owner_digest !== row.owner_digest || existing.host_runtime !== row.host_runtime || existing.lease_generation !== row.lease_generation
        || sha(existing.result?.output?.abandoned_before_dispatch) !== sha(proof))) throw new ControllerError('successor-terminal-conflict', 'compensation identity differs');
      const records = discoverRecords(cwd, 'transaction').filter(tx => tx.milestone === begin.milestone && tx.unit.key === row.unit.key
        && tx.lease_generation === row.lease_generation && ['complete', 'pause', 'fail', 'expired-safe'].includes(tx.action));
      if (records.some(tx => tx.idempotency_key !== key || sha(tx.result?.output?.abandoned_before_dispatch) !== sha(proof))) throw new ControllerError('successor-terminal-conflict', 'successor has a different terminal');
      return { row, proof, key };
    });
    // Validate ALL successors before the first effect. Every partial phase is
    // replayed by the original transaction runtime; old begins/events survive.
    const transactions = [];
    for (const { row, proof, key } of prepared.reverse()) {
      if (sha(uninvokedEvidence(cwd, begin, row, original, options)) !== sha(proof)) throw new ControllerError('attempt-evidence-changed', 'successor observation changed');
      transactions.push(transitionInside(cwd, { milestone: begin.milestone, unit: row.unit, host_runtime: row.host_runtime,
        owner_token: input.owner_token, generation: row.lease_generation, idempotency_key: key, action: 'pause',
        result: { status: 'cancelled', output: { abandoned_before_dispatch: proof } } }, options).transaction);
    }
    return { ok: true, reason: 'successors-abandoned-before-dispatch', transactions };
  });
}
function assertPartialLineage(cwd, begin, key, proof, options) {
  const successors = laterBegins(cwd, begin);
  if (!successors.length) return assertNoSuccessor(cwd, begin, key);
  const compensatedKeys = new Set();
  for (const row of successors) {
    const compensation = lookupRecord(cwd, 'transaction', compensationKey(begin, row));
    const live = uninvokedEvidence(cwd, begin, row, proof, options);
    if (!compensation || compensation.phase !== 'committed' || compensation.action !== 'pause' || !compensation.boundary?.handoff_ready
      || compensation.unit.key !== row.unit.key || compensation.milestone !== row.milestone || compensation.owner_digest !== row.owner_digest
      || compensation.host_runtime !== row.host_runtime || compensation.lease_generation !== row.lease_generation
      || sha(compensation.result?.output?.abandoned_before_dispatch) !== sha(live)) throw new ControllerError('successor-conflict', 'successor needs exact canonical uninvoked compensation');
    compensatedKeys.add(compensation.idempotency_key);
  }
  const events = readEvents(eventsFile(cwd, begin.milestone)), index = events.findIndex(row => row.idempotency_key === begin.idempotency_key);
  assertNoTerminal(cwd, begin, key, events.slice(index + 1).filter(row => !compensatedKeys.has(row.idempotency_key)));
}
function terminalReplay(cwd, transaction) {
  verifiedFailure(cwd, transaction);
  return { ok: true, reason: 'failure-consumed', transaction: publicTransaction(transaction, cwd),
    failure_key: transaction.idempotency_key, failure_checksum: sha(transaction),
    pending_questions: clone(transaction.terminal_failure.safety.pending_questions) };
}
function runTerminal(cwd, transaction, begin, input, options, guard) {
  if (transaction.phase === 'committed') return terminalReplay(cwd, transaction);
  const check = () => {
    forgeLease.assertTerminalGuard(guard, cwd, begin.unit.key);
    assertNoSuccessor(cwd, begin, transaction.idempotency_key);
    const lease = forgeLease.inspectTerminal(guard, cwd, begin.unit.key, input.owner_token, begin.lease_generation);
    if (!lease.ok) throw new ControllerError('lease-owner-mismatch', lease.reason);
    const live = inspectFailure(cwd, begin, input.failure, options, { guard, ownerToken: input.owner_token,
      transactionKey: transaction.idempotency_key, transactionChecksum: sha(transaction) });
    if (live.receipt_sha256 !== transaction.terminal_failure.safety.receipt_sha256 || sha(live.roots) !== sha(transaction.terminal_failure.safety.roots)
      || sha(live.pending_questions) !== sha(transaction.terminal_failure.safety.pending_questions)) throw new ControllerError('attempt-evidence-changed', 'evidência mudou durante o consumo');
    return lease;
  };
  check();
  if (transaction.phase === 'intent') { check(); publishResult(cwd, transaction.result); setPhase(cwd, transaction, 'result-published', options); }
  if (transaction.phase === 'result-published') { check(); publishEvent(cwd, transaction.milestone, transaction.event); setPhase(cwd, transaction, 'event-published', options); }
  if (transaction.phase === 'event-published') { check(); publishBoundary(cwd, transaction.boundary); setPhase(cwd, transaction, 'boundary-pending', options); }
  if (transaction.phase === 'boundary-pending') {
    check();
    const current = logicalState(forgeState.read(cwd, begin.milestone));
    for (const key of Object.keys(transaction.after.state_patch)) {
      if (!Object.prototype.hasOwnProperty.call(transaction.after.state, key)) continue;
      if (stableStringify(current[key]) !== stableStringify(transaction.before.state[key])
        && stableStringify(current[key]) !== stableStringify(transaction.after.state[key])) throw new ControllerError('state-successor-conflict', 'STATE mudou nos campos da transação');
    }
    publishState(cwd, transaction); setPhase(cwd, transaction, 'state-published', options);
  }
  if (transaction.phase === 'state-published') { check(); setPhase(cwd, transaction, 'lease-release-pending', options); }
  if (transaction.phase === 'lease-release-pending') {
    check();
    const released = forgeLease.releaseTerminal(guard, cwd, begin.unit.key, input.owner_token, begin.lease_generation);
    if (!released.ok) throw new ControllerError('lease-owner-mismatch', released.reason);
    setPhase(cwd, transaction, 'lease-released', options);
  }
  if (transaction.phase === 'lease-released') {
    check(); transaction.boundary.handoff_ready = true; transaction.boundary.committed_at = iso(nowOf(options));
    publishBoundary(cwd, transaction.boundary); setPhase(cwd, transaction, 'boundary-ready', options);
  }
  if (transaction.phase === 'boundary-ready') { check(); setPhase(cwd, transaction, 'committed', options); }
  return terminalReplay(cwd, transaction);
}
// The locator is data. The live inspector must bind its actual request/receipt
// and stopped writer to THIS begin, including all physical roots. JSON flags,
// inactivity, an expired lease and a partial string are insufficient.
function inspectSettledAttempt(cwd, begin, options, statuses, { replaySource = true, allowNativePartial = false, reactivatingOwner } = {}) {
  if (typeof options?.inspectAttempt !== 'function' || typeof options?.processProbe !== 'function'
    || typeof options?.reconcileRoots !== 'function') throw new ControllerError('attempt-inspector-required', 'live attempt and root reconciliation required');
  const context = originalAttemptContext(cwd, begin, options.inspectAttempt({ cwd, begin: clone(begin), references: {} }), options);
  if (!context?.request || typeof context.receipt_path !== 'string' || context.begin_key !== begin.idempotency_key
    || context.begin_checksum !== sha(begin)) throw new ControllerError('attempt-evidence-missing', 'actual begin-bound request and receipt required');
  const recovery = require('./forge-attempt-recovery'), rootsApi = require('./forge-code-roots');
  const archived = archivedProof(cwd, begin, context);
  const identity = archived ? archived.identity : recovery.requestIdentity(recovery.canonicalRequest(context.request));
  if (`${identity.unit_type}/${identity.task_id || identity.slice_id || identity.milestone_id}` !== begin.unit.key || identity.milestone_id !== begin.milestone || identity.host !== begin.host_runtime || identity.slice_id && identity.slice_id !== begin.after.state.active_slice) throw new ControllerError('attempt-identity-mismatch', 'request scope differs from begin');
  // The settled proof records the caller hash. From an archive it exists only
  // when the retained wire bytes reproduce it; a stored hash never substitutes.
  if (archived && archived.caller_request_sha256 === null) throw new ControllerError('request-retention-caller-hash-unavailable', 'archived request cannot reproduce the original caller hash');
  const inspection = recovery.inspectReceipt(context.receipt_path, { request: archived?.linked ? undefined : context.request, processProbe: options.processProbe });
  let receipt = inspection.receipt;
  if (receipt.fingerprint !== (archived ? archived.fingerprint : require('./forge-unit-sidecar').artifactFingerprint(context.request))
    || archived && archived.receipt_sha256 !== inspection.receipt_sha256
    || receipt.recovery_identity_sha256 && receipt.recovery_identity_sha256 !== rootsApi.digest(identity)) throw new ControllerError('attempt-identity-mismatch', 'receipt differs from actual request');
  if (inspection.process_stopped !== true) throw new ControllerError('process-not-stopped', 'writer has not been proved stopped');
  const request = context.request;
  const nativePartial = allowNativePartial && receipt.phase === 'executed'
    && receipt.kind === 'milestone-native-continuation' && receipt.result?.status === 'partial'
    && identity.scope === 'milestone' && identity.phase === 'execute' && identity.unit_type === 'execute-task'
    && request.route?.worker_mode === 'native' && request.route.dispatch_allowed === true
    && request.execution_contract && !archived && !begin.batch && !begin.linked_entry && !request.linked_begin_key
    && request.batch_id === undefined && !request.memberHandle && !request.claim?.batch_roots;
  if ((!nativePartial && receipt.phase !== 'ready') || !statuses.includes(receipt.result?.status)) {
    throw new ControllerError('settled-result-required', 'canonical settled result with the declared status required');
  }
  if (replaySource && receipt.execution) require('./forge-task-execution').assertReplay(context.request, receipt);
  const roots = physicalRoots(context.roots);
  const required = [cwd, context.request.cwd, context.request.contextRoot, context.request.execution_contract?.owner,
    ...(context.request.execution_contract?.code_roots || []).map(root => root.path)].filter(Boolean);
  if (required.some(file => !roots.some(root => root.path === fs.realpathSync.native(file)))) throw new ControllerError('roots-unverified', 'attempt root omitted');
  if (nativePartial && (rootsApi.key(identity.owner) !== rootsApi.key(fs.realpathSync.native(cwd))
      || begin.workflow_binding && request.workflowId !== begin.workflow_binding.workflow_id
      || reactivatingOwner && request.runId !== reactivatingOwner))
    throw new ControllerError('attempt-identity-mismatch', 'native request owner or workflow differs from begin');
  if (nativePartial && request.execution_contract.code_roots.some(root =>
    !roots.some(observed => observed.root_id === root.id && observed.path === fs.realpathSync.native(root.path))))
    throw new ControllerError('roots-unverified', 'native attempt root identity differs');
  for (const root of roots) {
    const observed = options.reconcileRoots({ cwd, root, context, inspection, begin: clone(begin) });
    if (!observed || observed.root_id !== root.root_id || observed.process_stopped !== true || observed.reconciled !== true) throw new ControllerError('roots-unreconciled', 'actual root reconciliation required');
  }
  let unclaimedDelta;
  if (nativePartial) {
    try {
      receipt = require('./forge-native-recovery-delivery').inspectReturnedPartial({
        request, identity, receiptFile: context.receipt_path, receiptSha: inspection.receipt_sha256, checkInputs: replaySource,
        reactivatingOwner: reactivatingOwner !== undefined,
        ...(typeof options.attestNativePartialChanges === 'function' ? {
          attestUnclaimedChanges(challenge) {
            const accepted = options.attestNativePartialChanges({ ...challenge, begin_key: begin.idempotency_key });
            if (accepted === challenge.delta_sha256) unclaimedDelta = accepted;
            return accepted;
          },
        } : {}),
      });
    } catch {
      throw new ControllerError('attempt-evidence-changed', 'native partial custody or root state differs');
    }
    const current = recovery.inspectReceipt(context.receipt_path, { processProbe: options.processProbe });
    if (current.receipt_sha256 !== inspection.receipt_sha256) throw new ControllerError('attempt-evidence-changed', 'native partial receipt changed');
    if (current.process_stopped !== true) throw new ControllerError('process-not-stopped', 'writer has not been proved stopped');
  }
  const { mergePendingQuestions } = require('./forge-interaction');
  const unresolvedInputs = (receipt.input_pending_questions || []).filter(row => row?.status !== 'resolved');
  const retained = nativePartial ? request.pending_questions || []
    : mergePendingQuestions(receipt.pending_questions || [], unresolvedInputs);
  const pending = mergePendingQuestions(retained, receipt.result.questions || []);
  return { begin_key: begin.idempotency_key, begin_checksum: sha(begin), receipt_sha256: inspection.receipt_sha256,
    request_sha256: archived ? archived.caller_request_sha256 : recovery.callerRequestHash(context.request), claim_sha256: rootsApi.digest(context.request.claim || null),
    status: receipt.result.status, roots, pending_questions: mergePendingQuestions(pending, context.pending_questions || []),
    ...(unclaimedDelta === undefined ? {} : { native_unclaimed_delta_sha256: unclaimedDelta }) };
}
// A settled ready attempt can be administratively paused for repair.
// This records no accepted parent delivery and cannot be supplied as JSON proof.
function decompositionPlanBinding(cwd, begin, options, proof, plan) {
  const context = originalAttemptContext(cwd, begin, options.inspectAttempt({ cwd, begin: clone(begin), references: { purpose: 'decompose-plan-binding' } }), options);
  if (!context?.request?.planFile || context.begin_key !== begin.idempotency_key || context.begin_checksum !== sha(begin)) throw new ControllerError('attempt-evidence-missing', 'original plan input binding required');
  const recovery = require('./forge-attempt-recovery');
  const inspection = recovery.inspectReceipt(context.receipt_path), receipt = inspection.receipt;
  if (inspection.receipt_sha256 !== proof.receipt_sha256) throw new ControllerError('attempt-evidence-changed', 'original receipt changed');
  // Native receipts retain the input hash. A milestone sidecar can use the
  // verification seal in its place once the full seal has been revalidated.
  const request = recovery.canonicalRequest(context.request);
  const seal = receipt.execution === undefined && request.scope === 'milestone'
    && request.route?.worker_mode === 'sidecar' && receipt.route?.worker_mode === 'sidecar'
    ? receipt.verification_seal : undefined;
  const original = receipt.execution?.inputs?.[request.planFile] ?? seal?.plan_sha256;
  if (typeof original !== 'string' || !/^[a-f0-9]{64}$/.test(original)) throw new ControllerError('attempt-evidence-missing', 'original plan hash is unknown; never infer an anchor');
  const digest = text => crypto.createHash('sha256').update(text).digest('hex'), candidates = new Set([plan.content]);
  const count = require('./forge-repair').readRepairCount(plan.content);
  if (Number.isSafeInteger(count) && count > 0) {
    candidates.add(plan.content.replace(/^(repair_count:[ \t]*)\d+/m, (_line, prefix) => prefix + (count - 1)));
    if (count === 1) candidates.add(plan.content.replace(/^(\uFEFF?---\r?\n)repair_count: 1\r?\n/, '$1'));
  }
  const prior = [...candidates].find(text => digest(text) === original);
  if (prior === undefined) throw new ControllerError('attempt-evidence-changed', 'only the exact original plan or canonical repair counter increment is accepted');
  if (seal) {
    const roots = require('./forge-code-roots');
    const archived = archivedProof(cwd, begin, context);
    const callerHash = archived ? archived.caller_request_sha256 : recovery.callerRequestHash(context.request);
    const identity = { dispatch_id: request.dispatchId,
      fingerprint: archived ? archived.fingerprint : require('./forge-unit-sidecar').artifactFingerprint(context.request),
      recovery_identity_sha256: roots.digest(archived ? archived.identity : recovery.requestIdentity(request)) };
    if (callerHash !== proof.request_sha256 || receipt.dispatch_id !== identity.dispatch_id
      || receipt.fingerprint !== identity.fingerprint || receipt.recovery_identity_sha256 !== identity.recovery_identity_sha256) {
      throw new ControllerError('attempt-evidence-changed', 'verification seal request binding changed');
    }
    try { require('./forge-verify').assertExecutionVerification(seal, request.execution_contract, prior, identity); }
    catch { throw new ControllerError('attempt-evidence-changed', 'original milestone sidecar verification seal is invalid'); }
  }
  return { original_plan_sha256: original, plan_transition: prior === plan.content ? 'unchanged' : 'repair-counter-only' };
}
// A parent is decomposed from any settled attempt: a finished one (done) and one
// that stopped with work left (partial/blocked) alike. The attempt is never
// accepted as delivery here: the pause records it as cancelled evidence, the
// children carry the admitted work, and every request/receipt/stopped-writer/root
// proof below stays exact for each status.
const DECOMPOSABLE_ATTEMPT_STATUSES = Object.freeze(['done', 'partial', 'blocked']);
function pauseDecomposition(cwd, input, options = {}) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => {
    const begin = terminalIdentity(cwd, input);
    if (begin.unit.type !== 'execute-task' || begin.batch) throw new ControllerError('unit-identity-mismatch', 'only the current single task can decompose');
    const existing = lookupRecord(cwd, 'transaction', input.idempotency_key);
    if (existing && (existing.action !== 'pause' || existing.result?.output?.decomposition_attempt?.begin_key !== begin.idempotency_key)) throw new ControllerError('record-conflict', 'decompose pause key differs');
    // Administrative repair does not publish/accept the old result. The owner
    // may have incremented repair_count, but its executable contract must still
    // be the admitted generation; receipt/request and stopped/root proof stay exact.
    require('./forge-plan-validation').assertSliceGeneration(cwd, { milestone: begin.milestone, slice: begin.after.state.active_slice });
    const live = inspectSettledAttempt(cwd, begin, options, DECOMPOSABLE_ATTEMPT_STATUSES, { replaySource: false });
    if (live.pending_questions.some(row => row.status === 'pending')) throw new ControllerError('pending-questions', 'decompose retains unanswered decisions');
    const plan = require('./forge-plan-validation').readOwnerTaskPlan(cwd, { milestone: begin.milestone, slice: begin.after.state.active_slice, task: begin.unit.id });
    if (plan.status !== 'ok') throw new ControllerError('attempt-evidence-missing', 'the current canonical parent plan is unavailable');
    const workflow = options.workflow?.workflow_id;
    if (typeof workflow !== 'string' || !workflow.trim()) throw new ControllerError('unit-identity-mismatch', 'the actual loop workflow is required');
    const count = options.workflow.step_count, maximum = options.workflow.max_steps;
    if (!Number.isInteger(count) || count < 1 || !Number.isInteger(maximum) || count > maximum) throw new ControllerError('unit-identity-mismatch', 'the real reserved parent step is required');
    const planBinding = decompositionPlanBinding(cwd, begin, options, live, plan);
    const proof = { ...live, ...planBinding, workflow_id: workflow, parent_step: count, max_steps: maximum,
      plan_sha256: existing?.result.output.decomposition_attempt.plan_sha256 || plan.sha256 };
    if (existing && sha(existing.result.output.decomposition_attempt) !== sha(proof)) throw new ControllerError('attempt-evidence-changed', 'decompose attempt changed');
    if (!existing) assertNoSuccessor(cwd, begin, input.idempotency_key);
    const currentAutoMode = forgeState.read(cwd, begin.milestone)?.auto_mode;
    return transitionInside(cwd, { ...input, action: 'pause', unit: begin.unit, generation: begin.lease_generation,
      state_patch: { active_slice: begin.after.state.active_slice, active_task: begin.after.state.active_task,
        ...(currentAutoMode !== undefined ? { auto_mode: currentAutoMode } : {}) },
      result: { status: 'cancelled', output: { decomposition_attempt: proof } } }, options);
  });
}
// The canonical historical completion of every child, then a new REAL parent
// execution/verification. A checkbox, callback or imported aggregate cannot
// replace any child delivery, begin, completion, or the new parent's own proof.
function decompositionChildren(cwd, mutation, records) {
  const children = [];
  for (const id of mutation.added_task_ids) {
    if (!scopedCompletion(cwd, mutation.milestone, mutation.slice, id, records)) return null;
    const lineage = records.filter(row => row.phase === 'committed' && row.milestone === mutation.milestone
      && row.unit.key === 'execute-task/' + id && row.after.state.active_slice === mutation.slice
      && ['begin', 'complete'].includes(row.action)).map(row => ({ key: row.idempotency_key, checksum: sha(row) })).sort((x,y) => x.key.localeCompare(y.key));
    const delivery = fs.readFileSync(path.join(cwd, '.gsd/milestones', mutation.milestone, 'slices', mutation.slice, 'tasks', id, id + '-DELIVERY.json'));
    children.push({ task_id: id, lineage, delivery_sha256: crypto.createHash('sha256').update(delivery).digest('hex') });
  }
  return children;
}
// A new recovery publication is never an old pause, entry, reservation or completion.
// Its only effect is admission to a genuine serial parent verification.
function legacyDecompositionFile(cwd, mutation, create = false, correction = false) {
  let cursor = fs.realpathSync.native(cwd);
  for (const part of ['.gsd', 'forge', 'legacy-decomposition-recoveries']) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) {
      if (!create) return null;
      fs.mkdirSync(cursor);
    }
    const stat = fs.lstatSync(cursor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ControllerError('record-conflict', 'unsafe legacy recovery directory');
  }
  const file = path.join(cursor, sha(mutation.mutation_ref) + (correction ? '.correction.json' : '.json'));
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new ControllerError('record-conflict', 'unsafe legacy recovery record');
  }
  return file;
}
function legacyDecompositionCurrent(cwd, mutation, children, originalPlan) {
  const rootApi = require('./forge-code-roots');
  const parent = require('./forge-plan-validation').readOwnerTaskPlan(cwd, {milestone:mutation.milestone,slice:mutation.slice,task:mutation.parent_task_id});
  if (parent.status !== 'ok') throw new ControllerError('attempt-evidence-missing', 'current parent plan unavailable');
  const plan = originalPlan ?? parent.content;
  const fields = require('./forge-must-haves').parseExecutionFields(plan);
  const contract = fields.roots_schema !== undefined
    ? rootApi.validateContract({schema_version:2,owner:cwd,primary_root_id:fields.primary_root_id,code_roots:fields.code_roots})
    : rootApi.singleContract(cwd,cwd);
  const writes = rootApi.validatePlan(plan,contract).writes.map(entry=>rootApi.resolvePath(contract,entry));
  const roots = new Set([fs.realpathSync.native(cwd), ...contract.code_roots.map(root=>root.path)]);
  const pins = writes.map(entry => {
    if (/[*?]/.test(entry.path)) throw new ControllerError('roots-unreconciled', 'legacy recovery requires exact file writes');
    let digest = null;
    if (fs.existsSync(entry.absolute)) {
      const stat = fs.lstatSync(entry.absolute);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new ControllerError('roots-unreconciled', 'unsafe current parent write');
      digest = crypto.createHash('sha256').update(fs.readFileSync(entry.absolute)).digest('hex');
    }
    return {root_id:entry.root_id,path:entry.path,sha256:digest};
  });
  for (const child of children) {
    const delivery = JSON.parse(fs.readFileSync(path.join(cwd, '.gsd/milestones', mutation.milestone, 'slices', mutation.slice,
      'tasks', child.task_id, child.task_id + '-DELIVERY.json'), 'utf8'));
    const childContract = rootApi.validateContract(delivery.execution_contract);
    if (rootApi.key(childContract.owner) !== rootApi.key(contract.owner)) throw new ControllerError('roots-unreconciled', 'child delivery belongs to another owner');
    for (const root of childContract.code_roots) roots.add(root.path);
  }
  return {parent_contract:contract,pins,roots:[...roots].sort()};
}
function legacyDecompositionOriginal(cwd, mutation, children) {
  const file = legacyDecompositionFile(cwd, mutation);
  if (!file || !fs.existsSync(file)) return null;
  const value = JSON.parse(fs.readFileSync(file, 'utf8')), { record_sha256, ...body } = value;
  if (record_sha256 !== sha(body) || body.schema_version !== 1 || body.kind !== 'legacy-decomposition-recovery'
      || body.owner !== require('./forge-code-roots').key(fs.realpathSync.native(cwd))
      || body.mutation_ref !== mutation.mutation_ref || body.admission_sha256 !== mutation.admission_sha256
      || body.parent_plan_sha256 !== mutation.parent_plan_sha256 || body.children_sha256 !== sha(children)
      || !['claude', 'codex'].includes(body.host_runtime) || !/^sha256:[a-f0-9]{64}$/.test(body.owner_digest)
      || typeof body.authorization_reference !== 'string' || !body.authorization_reference.trim()) {
    throw new ControllerError('record-conflict', 'legacy recovery evidence changed');
  }
  return value;
}

function readLegacyCorrectionRecord(cwd, mutation, original) {
  const file = legacyDecompositionFile(cwd, mutation, false, true);
  if (!file || !fs.existsSync(file)) return null;
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { record_sha256, ...body } = value;
  const begin = body.begin_key && lookupRecord(cwd, 'transaction', body.begin_key);
  const pause = body.pause_key && lookupRecord(cwd, 'transaction', body.pause_key);
  if (record_sha256 !== sha(body) || body.schema_version !== 1 || body.kind !== 'legacy-decomposition-correction'
      || body.owner !== require('./forge-code-roots').key(fs.realpathSync.native(cwd))
      || body.mutation_ref !== mutation.mutation_ref || body.admission_sha256 !== mutation.admission_sha256
      || (original && (body.original_sha256 !== original.record_sha256 || body.children_sha256 !== original.children_sha256
        || body.owner_digest !== original.owner_digest || body.host_runtime !== original.host_runtime))
      || ![body.plan_sha256, body.before_evidence_sha256, body.current_evidence_sha256, body.pause_sha256,
        body.begin_sha256].every(digest => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
      || begin?.action !== 'begin' || begin.phase !== 'committed' || sha(begin) !== body.begin_sha256
      || begin.decomposition_verification?.kind !== 'legacy-recovery'
      || begin.decomposition_verification.recovery_sha256 !== body.original_sha256
      || begin.milestone !== mutation.milestone || begin.unit.key !== 'execute-task/' + mutation.parent_task_id
      || begin.after.state.active_slice !== mutation.slice || begin.owner_digest !== body.owner_digest
      || begin.host_runtime !== body.host_runtime
      || pause?.action !== 'pause' || pause.phase !== 'committed' || pause.boundary?.handoff_ready !== true
      || sha(pause) !== body.pause_sha256 || pause.lease_generation !== begin.lease_generation
      || pause.milestone !== begin.milestone || pause.unit.key !== begin.unit.key
      || pause.owner_digest !== begin.owner_digest || pause.host_runtime !== begin.host_runtime
      || typeof body.authorization_reference !== 'string' || !body.authorization_reference.trim()) {
    throw new ControllerError('record-conflict', 'legacy correction record changed');
  }
  return value;
}

function legacyCorrectionPlanMatches(cwd, mutation, planSha, records) {
  const children = decompositionChildren(cwd, mutation, records);
  if (!children) return false;
  const original = legacyDecompositionOriginal(cwd, mutation, children);
  return original !== null && readLegacyCorrectionRecord(cwd, mutation, original)?.plan_sha256 === planSha;
}

function requiresLegacyParentVerification(cwd, milestone, slice, task) {
  if (!fs.existsSync(path.join(cwd, '.gsd', 'forge', 'legacy-decomposition-recoveries'))) return false;
  const mutations = require('./forge-plan-validation').admittedDecompositions(cwd, { milestone, slice }, {
    legacyCorrectionPlanMatches: (mutation, planSha) => legacyCorrectionPlanMatches(cwd, mutation, planSha, discoverRecords(cwd, 'transaction')),
  });
  return mutations.some(mutation => {
    if (mutation.parent_task_id !== task) return false;
    const file = legacyDecompositionFile(cwd, mutation);
    return file !== null && fs.existsSync(file);
  });
}

function legacyDecompositionRecord(cwd, mutation, children, revalidateCurrent = true) {
  const original = legacyDecompositionOriginal(cwd, mutation, children);
  if (!original) return null;
  const correction = readLegacyCorrectionRecord(cwd, mutation, original);
  const effective = correction ?? original;
  if (revalidateCurrent) {
    const current = sha(legacyDecompositionCurrent(cwd, mutation, children));
    const currentPlan = correction && require('./forge-plan-validation').readOwnerTaskPlan(cwd, {
      milestone: mutation.milestone, slice: mutation.slice, task: mutation.parent_task_id,
    });
    if (current !== effective.current_evidence_sha256
        && (!correction || revalidateCurrent === 'completion' || current !== correction.before_evidence_sha256)) {
      throw new ControllerError('record-conflict', 'legacy recovery evidence changed');
    }
    if (correction && currentPlan.sha256 !== correction.plan_sha256) {
      throw new ControllerError('record-conflict', 'legacy correction plan changed');
    }
  }
  return effective;
}

function pausedLegacyParent(cwd, mutation, records = discoverRecords(cwd, 'transaction')) {
  const children = decompositionChildren(cwd, mutation, records);
  if (!children) return null;
  const recovery = legacyDecompositionOriginal(cwd, mutation, children);
  if (!recovery) return null;
  const own = records.filter(row => row.phase === 'committed' && row.milestone === mutation.milestone
    && row.unit.key === 'execute-task/' + mutation.parent_task_id && row.after.state.active_slice === mutation.slice);
  if (scopedCompletion(cwd, mutation.milestone, mutation.slice, mutation.parent_task_id, records)) return null;
  const begins = own.filter(row => row.action === 'begin'
    && row.decomposition_verification?.recovery_sha256 === recovery.record_sha256
    && row.owner_digest === recovery.owner_digest && row.host_runtime === recovery.host_runtime);
  if (begins.length !== 1) return null;
  const [begin] = begins;
  const pauses = own.filter(row => row.action === 'pause' && row.boundary?.handoff_ready === true && row.lease_generation === begin.lease_generation
    && row.owner_digest === begin.owner_digest && row.host_runtime === begin.host_runtime);
  if (pauses.length !== 1) return null;
  const [pause] = pauses;
  const origin = readPauseOrigin(cwd, pause.idempotency_key, begin.idempotency_key);
  if (!origin || origin.kind === 'question' || sha(lookupRecord(cwd, 'boundary', begin.unit.key)) !== sha(pause.boundary)) return null;
  return { recovery, begin, pause, children };
}

function legacyResumeVerification(cwd, pauseKey, unit) {
  if (unit.type !== 'execute-task') return undefined;
  const pause = lookupRecord(cwd, 'transaction', pauseKey);
  if (!pause || pause.action !== 'pause' || pause.unit.key !== unit.key) return undefined;
  const records = discoverRecords(cwd, 'transaction');
  const begin = records.find(row => row.action === 'begin' && row.phase === 'committed' && row.unit.key === unit.key
    && row.milestone === pause.milestone && row.lease_generation === pause.lease_generation
    && row.owner_digest === pause.owner_digest && row.host_runtime === pause.host_runtime);
  if (begin?.decomposition_verification?.kind !== 'legacy-recovery') return undefined;
  const mutation = require('./forge-plan-validation').readDecompositionAdmission(cwd, begin.decomposition_verification.mutation_ref);
  const progress = decompositionProgress(cwd, mutation, records);
  if (!progress.verification) throw new ControllerError('decomposition-verification-required', 'legacy paused parent needs current verification evidence');
  return { original: begin.decomposition_verification, current: progress.verification };
}

function legacyCorrectionExpected(original, measured, changes) {
  const key = pin => pin.root_id + '::' + pin.path;
  const before = new Map(measured.pins.map(pin => [key(pin), pin]));
  const previous = new Set(original.pins.map(key));
  if (sha(original.parent_contract) !== sha(measured.parent_contract) || sha(original.roots) !== sha(measured.roots)
      || sha([...before.keys()].filter(name => previous.has(name))) !== sha([...previous])
      || !Array.isArray(changes) || !changes.length || changes.length > before.size) {
    throw new ControllerError('roots-unreconciled', 'legacy correction cannot change roots or remove parent writes');
  }
  const observed = new Set();
  for (const change of changes) {
    const name = change && key(change), pin = before.get(name);
    if (!pin || observed.has(name) || !pin.sha256 || pin.sha256 !== change.before_sha256
        || typeof change.after_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(change.after_sha256)
        || pin.sha256 === change.after_sha256) {
      throw new ControllerError('attempt-evidence-changed', 'legacy correction needs distinct reviewed file hashes within the amended plan');
    }
    observed.add(name);
    before.set(name, { ...pin, sha256: change.after_sha256 });
  }
  if ([...before.keys()].some(name => !previous.has(name) && !observed.has(name))) {
    throw new ControllerError('roots-unreconciled', 'additional writes must be part of the reviewed legacy correction');
  }
  return { ...measured, pins: [...before.values()] };
}

function authorizeLegacyCorrection(cwd, input, dependencies, options) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => {
    const validation = require('./forge-plan-validation');
    const mutation = validation.readDecompositionAdmission(cwd, input.mutation_ref);
    const historical = pausedLegacyParent(cwd, mutation);
    if (!historical || historical.pause.idempotency_key !== input.pause_key
        || ownerDigest(input.owner_token) !== historical.recovery.owner_digest
        || input.host_runtime !== historical.recovery.host_runtime) {
      throw new ControllerError('unit-identity-mismatch', 'legacy correction requires the exact paused parent and original actor');
    }
    if (readLegacyCorrectionRecord(cwd, mutation, historical.recovery)) {
      throw new ControllerError('record-conflict', 'legacy correction is already authorized');
    }
    const plan = validation.legacyCorrectionPlan(cwd, mutation, input.original_plan);
    const original = legacyDecompositionCurrent(cwd, mutation, historical.children, input.original_plan);
    const measured = legacyDecompositionCurrent(cwd, mutation, historical.children);
    if (sha(original) !== historical.recovery.current_evidence_sha256) {
      throw new ControllerError('attempt-evidence-changed', 'unattributed change to the original legacy recovery');
    }
    const expected = legacyCorrectionExpected(original, measured, input.changes);
    const context = { owner: fs.realpathSync.native(cwd), mutation, original, measured, expected, ...plan,
      roots: measured.roots, pause: historical.pause, begin: historical.begin, changes: input.changes,
      authorization_reference: input.authorization_reference };
    if (!noOwnerLeases(cwd) || incompleteUnits(cwd, mutation.milestone).length) {
      throw new ControllerError('lease-active', 'legacy correction requires a settled owner boundary');
    }
    const authority = dependencies.attestAuthorization(clone(context));
    if (!input.authorization_reference || input.authorization_reference === historical.recovery.authorization_reference
        || authority?.authorized !== true || authority.reference !== input.authorization_reference) {
      throw new ControllerError('maintenance-authorization-required', 'explicit legacy correction authorization required');
    }
    const observed = dependencies.inspectRecovery(clone(context));
    if (observed?.stopped !== true || observed.reconciled !== true || !Array.isArray(observed.pending_questions)
        || observed.pending_questions.length || !Array.isArray(observed.roots)
        || sha([...new Set(observed.roots.map(root => fs.realpathSync.native(root)))].sort()) !== sha(measured.roots)) {
      throw new ControllerError('roots-unreconciled', 'legacy correction needs reconciled roots, writers and pending questions');
    }
    if (!noOwnerLeases(cwd) || sha(validation.legacyCorrectionPlan(cwd, mutation, input.original_plan)) !== sha(plan)
        || sha(legacyDecompositionCurrent(cwd, mutation, historical.children)) !== sha(measured)) {
      throw new ControllerError('attempt-evidence-changed', 'legacy correction inputs changed during admission');
    }
    const body = {
      schema_version: 1, kind: 'legacy-decomposition-correction', owner: historical.recovery.owner,
      mutation_ref: mutation.mutation_ref, admission_sha256: mutation.admission_sha256,
      original_sha256: historical.recovery.record_sha256, children_sha256: historical.recovery.children_sha256,
      owner_digest: historical.recovery.owner_digest, host_runtime: historical.recovery.host_runtime,
      begin_key: historical.begin.idempotency_key, begin_sha256: sha(historical.begin),
      pause_key: historical.pause.idempotency_key, pause_sha256: sha(historical.pause),
      before_evidence_sha256: sha(measured), current_evidence_sha256: sha(expected), ...plan,
      authorization_reference: input.authorization_reference, created_at: new Date().toISOString(),
    };
    const value = { ...body, record_sha256: sha(body) };
    writeAtomic(legacyDecompositionFile(cwd, mutation, true, true), JSON.stringify(value) + '\n', true, options, true);
    return clone(value);
  });
}

function createLegacyDecompositionRecovery(dependencies) {
  if (typeof dependencies?.attestAuthorization !== 'function' || typeof dependencies?.inspectRecovery !== 'function') {
    throw new ControllerError('attempt-inspector-required', 'live maintenance authority and writer/root reconciliation required');
  }
  return Object.freeze({ admit(cwd, input, options = {}) {
    resolvePrefs(cwd, options);
    return withMutex(cwd, 'unit-controller-transactions', () => {
      const mutation = require('./forge-plan-validation').readDecompositionAdmission(cwd, input.mutation_ref);
      const admitted = require('./forge-plan-validation').admittedDecompositions(cwd, { milestone: mutation.milestone, slice: mutation.slice });
      if (!admitted.some(item => sha(item) === sha(mutation)) || typeof input.owner_token !== 'string' || !input.owner_token.trim()
          || !['claude', 'codex'].includes(input.host_runtime) || typeof input.authorization_reference !== 'string' || !input.authorization_reference.trim()) {
        throw new ControllerError('unit-identity-mismatch', 'exact current admission and explicit actor required');
      }
      const records = discoverRecords(cwd, 'transaction'), children = decompositionChildren(cwd, mutation, records);
      if (!children) throw new ControllerError('decomposition-verification-required', 'every child requires its genuine completion and delivery');
      const current = legacyDecompositionCurrent(cwd,mutation,children);
      const context = { owner: fs.realpathSync.native(cwd), mutation: clone(mutation), children: clone(children), ...clone(current),
        host_runtime: input.host_runtime, owner_digest: ownerDigest(input.owner_token), authorization_reference: input.authorization_reference };
      const checkLive = () => {
        if (!noOwnerLeases(cwd) || incompleteUnits(cwd, mutation.milestone).length) throw new ControllerError('lease-active', 'legacy recovery requires a settled owner boundary');
        const authority = dependencies.attestAuthorization(clone(context));
        if (authority?.authorized !== true || authority.reference !== input.authorization_reference) throw new ControllerError('maintenance-authorization-required', 'explicit scoped maintenance authority required');
        const observed = dependencies.inspectRecovery(clone(context));
        if (observed?.stopped !== true || observed.reconciled !== true || !Array.isArray(observed.pending_questions) || observed.pending_questions.length
            || !Array.isArray(observed.roots) || sha([...new Set(observed.roots.map(root => fs.realpathSync.native(root)))].sort()) !== sha(context.roots)) {
          throw new ControllerError('roots-unreconciled', 'every physical root and writer must be reconciled with no pending questions');
        }
      };
      checkLive();
      const prior = legacyDecompositionRecord(cwd, mutation, children);
      if (prior) {
        if (prior.owner_digest !== context.owner_digest || prior.host_runtime !== context.host_runtime
            || prior.authorization_reference !== context.authorization_reference) throw new ControllerError('unit-identity-mismatch', 'legacy recovery belongs to another actor');
        return clone(prior);
      }
      if (records.some(row => row.milestone === mutation.milestone && row.after?.state?.active_slice === mutation.slice
          && (row.unit?.key === 'execute-task/' + mutation.parent_task_id
            || mutation.added_task_ids.includes(row.unit?.id) && row.decomposition_entry))) {
        throw new ControllerError('unit-identity-mismatch', 'normal or mixed decomposition lineage cannot use legacy recovery');
      }
      if (sha(decompositionChildren(cwd, mutation, discoverRecords(cwd, 'transaction'))) !== sha(children)) throw new ControllerError('attempt-evidence-changed', 'child evidence changed');
      checkLive();
      if (sha(legacyDecompositionCurrent(cwd,mutation,children)) !== sha(current)) throw new ControllerError('attempt-evidence-changed', 'current parent sources or roots changed');
      const body = { schema_version: 1, kind: 'legacy-decomposition-recovery', owner: require('./forge-code-roots').key(context.owner),
        mutation_ref: mutation.mutation_ref, admission_sha256: mutation.admission_sha256, parent_plan_sha256: mutation.parent_plan_sha256,
        children_sha256: sha(children), current_evidence_sha256:sha(current), owner_digest: context.owner_digest, host_runtime: context.host_runtime,
        authorization_reference: context.authorization_reference, created_at: new Date().toISOString() };
      const value = { ...body, record_sha256: sha(body) };
      const file = legacyDecompositionFile(cwd, mutation, true);
      writeAtomic(file, JSON.stringify(value) + '\n', true, options, true);
      return clone(value);
    });
  }, correct(cwd, input, options = {}) {
    return authorizeLegacyCorrection(cwd, input, dependencies, options);
  } });
}
function decompositionProgress(cwd, mutation, records) {
  const children = decompositionChildren(cwd, mutation, records);
  if (!children) return { verified: false, verification: null };
  const entries = records.filter(row => row.phase === 'committed' && row.action === 'begin' && row.decomposition_entry?.mutation_ref === mutation.mutation_ref
    && mutation.added_task_ids.includes(row.unit.id) && validDecompositionEntry(cwd, row));
  const pauses = [...new Set(entries.map(row => row.decomposition_entry.pause_key))];
  let binding;
  if (!entries.length) {
    const recovery = legacyDecompositionRecord(cwd, mutation, children, false);
    if (!recovery) return { verified: false, verification: null };
    binding = { kind: 'legacy-recovery', mutation_ref: mutation.mutation_ref, admission_sha256: mutation.admission_sha256,
      recovery_sha256: recovery.record_sha256, children_sha256: sha(children), children,
      ...(recovery.kind === 'legacy-decomposition-correction' ? { correction_sha256: recovery.record_sha256 } : {}) };
  } else {
    if (pauses.length !== 1) return { verified: false, verification: null };
    const paused = lookupRecord(cwd, 'transaction', pauses[0]);
    binding = { mutation_ref: mutation.mutation_ref, admission_sha256: mutation.admission_sha256,
      pause_key: paused.idempotency_key, pause_checksum: sha(paused), children_sha256: sha(children), children };
  }
  const own = records.filter(row => row.unit.key === 'execute-task/' + mutation.parent_task_id
    && row.milestone === mutation.milestone && row.after.state.active_slice === mutation.slice);
  const begins = own.filter(row => row.action === 'begin' && row.phase === 'committed' && sha(row.decomposition_verification || null) === sha(binding));
  const verified = begins.some(begin => {
    const lineage = own.filter(row => row.owner_digest === begin.owner_digest && row.lease_generation === begin.lease_generation);
    if (!scopedCompletion(cwd, mutation.milestone, mutation.slice, mutation.parent_task_id,lineage)) return false;
    if (binding.kind !== 'legacy-recovery') return true;
    return lineage.some(row => {
      if(row.action !== 'complete' || row.phase !== 'committed')return false;
      const proof=require('./forge-milestone-time-clock').readHistoricalTaskDelivery({cwd,milestone:mutation.milestone,
        slice:mutation.slice,task:mutation.parent_task_id,completedAt:row.event.ts});
      const saved=row.result?.output?.owner_delivery_proof;
      return proof.status==='proven' && saved?.begin_key===begin.idempotency_key && saved.begin_sha256===sha(begin)
        && saved.current_source_conformity==='matched' && saved.delivery_fingerprint===proof.fingerprint
        && sha(saved.captures)===sha(proof.captures.map(c=>({reference:c.reference,sha256:c.sha256,captured_at:c.captured_at})))
        && saved.captures.length>0 && saved.captures.every(c=>Date.parse(c.captured_at)>=Date.parse(begin.created_at));
    });
  });
  // After a genuinely verified parent, successor tasks may change its code.
  // Preserve historical completion; enforce immutable recovery pins only until
  // that fresh completion (including at the public controller commit above).
  if(binding.kind==='legacy-recovery'&&!verified)legacyDecompositionRecord(cwd,mutation,children);
  return { verified, verification: verified ? null : binding };
}
function decompositionVerification(cwd, input, unit, ownerToken, hostRuntime) {
  const provided = input.decomposition_verification_from;
  const mutation = require('./forge-plan-validation').readDecompositionAdmission(cwd, provided?.mutation_ref);
  if (unit.type !== 'execute-task' || unit.id !== mutation.parent_task_id || input.milestone !== mutation.milestone || input.slice !== mutation.slice) throw new ControllerError('unit-identity-mismatch', 'verification is of the exact original parent');
  const progress = decompositionProgress(cwd, mutation, discoverRecords(cwd, 'transaction'));
  if (!progress.verification || sha(progress.verification) !== sha(provided)) throw new ControllerError('decomposition-verification-required', 'actual child completion and delivery proofs required');
  if (progress.verification.kind === 'legacy-recovery') {
    const recovery = legacyDecompositionRecord(cwd, mutation, progress.verification.children);
    if (recovery.owner_digest !== ownerDigest(ownerToken) || recovery.host_runtime !== hostRuntime) throw new ControllerError('unit-identity-mismatch', 'legacy verification belongs to another owner/host');
    return progress.verification;
  }
  const paused = lookupRecord(cwd, 'transaction', progress.verification.pause_key);
  if (paused.owner_digest !== ownerDigest(ownerToken) || paused.host_runtime !== hostRuntime) throw new ControllerError('unit-identity-mismatch', 'verification belongs to another owner/host');
  return progress.verification;
}
function decompositionEntry(cwd, input, unit, ownerToken, hostRuntime, options) {
  const ref = input.decomposition_from;
  if (!ref || typeof ref.pause_key !== 'string' || typeof ref.pause_checksum !== 'string' || typeof ref.mutation_ref !== 'string') throw new ControllerError('unit-identity-mismatch', 'decompose continuation binding is required');
  const paused = lookupRecord(cwd, 'transaction', ref.pause_key), stored = paused?.result?.output?.decomposition_attempt;
  if (!paused || paused.action !== 'pause' || paused.phase !== 'committed' || !paused.boundary?.handoff_ready || !stored
      || sha(paused) !== ref.pause_checksum || paused.owner_digest !== ownerDigest(ownerToken) || paused.host_runtime !== hostRuntime
      || paused.milestone !== input.milestone || paused.unit.type !== 'execute-task'
      || options.workflow?.workflow_id !== stored.workflow_id || options.workflow?.step_count !== stored.parent_step
      || options.workflow?.max_steps !== stored.max_steps) throw new ControllerError('unit-identity-mismatch', 'foreign decompose pause or step reservation');
  const mutation = require('./forge-plan-validation').readDecompositionAdmission(cwd, ref.mutation_ref);
  if (mutation.milestone !== input.milestone || mutation.slice !== input.slice || mutation.slice !== paused.after.state.active_slice
      || mutation.parent_task_id !== paused.unit.id || mutation.parent_plan_sha256 !== stored.plan_sha256
      || unit.type !== 'execute-task' || !mutation.added_task_ids.includes(unit.id)) throw new ControllerError('unit-identity-mismatch', 'child is not of this exact admitted mutation');
  const spent = discoverRecords(cwd, 'transaction').filter(row => row.action === 'begin'
    && row.decomposition_entry?.pause_key === paused.idempotency_key);
  if (spent.length > 1 || spent.length === 1 && (spent[0].idempotency_key !== input.idempotency_key
      || spent[0].unit.key !== unit.key || !validDecompositionEntry(cwd, spent[0]))) throw new ControllerError('record-conflict', 'the parent step reservation is already consumed');
  if (!spent.length) {
    const ready = select(cwd, { milestone: input.milestone }, options);
    if (!ready.ok || ready.slice !== input.slice || ready.unit?.key !== unit.key) throw new ControllerError('unit-identity-mismatch', 'only the canonical first ready child replaces the parent step');
  }
  {
    const begin = lookupRecord(cwd, 'transaction', stored.begin_key);
    if (!begin || sha(begin) !== stored.begin_checksum) throw new ControllerError('attempt-evidence-changed', 'parent begin changed');
    const { plan_sha256, original_plan_sha256, plan_transition, workflow_id, parent_step, max_steps, ...original } = stored, live = inspectSettledAttempt(cwd, begin, options, DECOMPOSABLE_ATTEMPT_STATUSES, { replaySource: false });
    if (sha(original) !== sha(live) || live.pending_questions.some(row => row.status === 'pending')) throw new ControllerError('attempt-evidence-changed', 'paused evidence or questions changed');
    const oldLease = forgeLease.readLease(forgeLease.leaseFile(cwd, paused.unit.key));
    if (oldLease.record || oldLease.corrupt) throw new ControllerError('lease-active', 'the parent is not released');
  }
  return { pause_key: paused.idempotency_key, pause_checksum: sha(paused), mutation_ref: ref.mutation_ref,
    admission_sha256: mutation.admission_sha256, parent_begin_key: stored.begin_key, parent_begin_checksum: stored.begin_checksum,
    workflow_id: stored.workflow_id, replaces_parent_step: stored.parent_step, max_steps: stored.max_steps };
}
function validDecompositionEntry(cwd, next) {
  try {
    const link = next.decomposition_entry;
    const input = { milestone: next.milestone, slice: next.after.state.active_slice,
      decomposition_from: { pause_key: link.pause_key, pause_checksum: link.pause_checksum, mutation_ref: link.mutation_ref } };
    // Historical validation has no callback or runtime grant: only exact
    // canonical pause/mutation/begin checksums can close this lineage edge.
    const paused = lookupRecord(cwd, 'transaction', link.pause_key);
    if (!paused || next.owner_digest !== paused.owner_digest || next.host_runtime !== paused.host_runtime) return false;
    const mutation = require('./forge-plan-validation').readDecompositionAdmission(cwd, link.mutation_ref);
    return sha(paused) === link.pause_checksum && mutation.admission_sha256 === link.admission_sha256
      && paused.result.output.decomposition_attempt.begin_key === link.parent_begin_key
      && paused.result.output.decomposition_attempt.begin_checksum === link.parent_begin_checksum
      && paused.result.output.decomposition_attempt.workflow_id === link.workflow_id
      && paused.result.output.decomposition_attempt.parent_step === link.replaces_parent_step
      && paused.result.output.decomposition_attempt.max_steps === link.max_steps
      && mutation.parent_plan_sha256 === paused.result.output.decomposition_attempt.plan_sha256
      && mutation.parent_task_id === paused.unit.id && mutation.milestone === input.milestone && mutation.slice === input.slice
      && next.unit.type === 'execute-task' && mutation.added_task_ids.includes(next.unit.id);
  } catch { return false; }
}
function pausePartial(cwd, input, options = {}) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => {
    const begin = terminalIdentity(cwd, input), key = input.idempotency_key;
    const existing = lookupRecord(cwd, 'transaction', key);
    if (existing && (existing.action !== 'pause' || existing.result?.output?.partial_attempt?.begin_key !== begin.idempotency_key)) throw new ControllerError('record-conflict', 'partial pause key differs');
    const proof = inspectSettledAttempt(cwd, begin, options, ['partial', 'blocked'], { allowNativePartial: true });
    if (!existing) assertPartialLineage(cwd, begin, key, proof, options);
    if (input.result?.status !== proof.status || existing && sha(existing.result.output.partial_attempt) !== sha(proof)) throw new ControllerError('attempt-evidence-changed', 'partial evidence changed');
    return transitionInside(cwd, { ...input, action: 'pause', unit: begin.unit, generation: begin.lease_generation,
      state_patch: { active_slice: begin.after.state.active_slice, active_task: begin.after.state.active_task },
      result: { status: 'cancelled', output: { partial_attempt: proof } } }, options, true);
  });
}
function verifyCompletedAttempt(cwd, begin, options) {
  return inspectSettledAttempt(cwd, begin, options, ['done']);
}
// Read-only proof used inside resumeOwner's existing controller→registry fence.
// It grants no owner transfer, claim release or writer authority of its own.
function inspectPausedAttempt(cwd, record, options) {
  const pending = incompleteUnits(cwd, record.id).filter(row => row.action === 'pause' && row.result?.output?.partial_attempt);
  if (pending.length !== 1) throw new ControllerError('owner-resume-partial-boundary-required', 'one exact paused attempt required');
  const paused = pending[0], stored = paused.result.output.partial_attempt;
  handoff(cwd, { unit: paused.unit.key, next_host_runtime: record.host_runtime }, options);
  const begin = lookupRecord(cwd, 'transaction', stored.begin_key);
  if (!begin || sha(begin) !== stored.begin_checksum) throw new ControllerError('attempt-evidence-changed', 'partial begin changed');
  const live = inspectSettledAttempt(cwd, begin, options, ['partial', 'blocked'], {
    replaySource: false, allowNativePartial: true, reactivatingOwner: record.id,
  });
  if (sha(live) !== sha(stored) || live.claim_sha256 !== require('./forge-code-roots').digest(record.write_claim)) throw new ControllerError('attempt-evidence-changed', 'partial claim or attempt changed');
  require('./forge-code-roots').claimGroups(record.write_claim);
  return { unit: paused.unit.key, receipt_sha256: live.receipt_sha256, request_sha256: live.request_sha256 };
}
function consumedFailureKey(begin) {
  return `consume-failure:${sha({ begin: begin.idempotency_key, checksum: sha(begin) })}`;
}

// Only a committed, checksummed failure and its bound reentry may extend
// the original estimate's producer lineage.
function estimateReentryHistory(cwd, milestone) {
  const unit = 'estimate-milestone/' + milestone;
  const file = eventsFile(physicalOwner(cwd), milestone);
  const limit = require('./forge-phase-cost').MAX_BYTES;
  const source = require('./forge-autonomy-sources').readBoundedStableFile(file, limit, { expectedReal: file });
  if (source.error) throw new ControllerError('record-conflict', 'histórico de estimativa ilegível');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(source.buffer);
  const events = new Map(), entries = new Map();
  for (const row of parseEvents(file, text)) {
    if (row?.milestone !== milestone || row.unit !== unit || typeof row.idempotency_key !== 'string') continue;
    const { sequence, ...event } = row;
    const key = event.idempotency_key;
    if (events.has(key)) throw new ControllerError('record-conflict', 'eventos de estimativa duplicados');
    events.set(key, event);
    if (event.event !== 'unit-began' || event.action !== 'begin' || !/^linked-entry:[a-f0-9]{64}$/.test(key)) continue;
    const entry = lookupRecord(cwd, 'transaction', key);
    if (!entry || entry.phase !== 'committed') continue;
    const linked = entry.linked_entry;
    if (!linked || entry.action !== 'begin' || entry.unit?.key !== unit || entry.milestone !== milestone
        || sha(entry.event) !== sha(event) || entries.has(linked.failure_key)) {
      throw new ControllerError('record-conflict', 'eventos de reentrada de estimativa divergentes');
    }
    entries.set(linked.failure_key, entry);
  }
  return { events, entries };
}

function linkedEstimateSuccessors(cwd, milestone) {
  let history;
  return begin => {
    const key = consumedFailureKey(begin);
    const failure = lookupRecord(cwd, 'transaction', key);
    if (!failure || failure.phase !== 'committed') return null;
    history ||= estimateReentryHistory(cwd, milestone);
    const entry = history.entries.get(key);
    if (!entry || entry.linked_entry.begin_checksum !== sha(begin)) return null;
    historicalLinkedEntry(cwd, entry.idempotency_key, history.events);
    return entry;
  };
}

function consumeFailure(cwd, request, options = {}) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => {
    const input = object(request, 'request'), begin = terminalIdentity(cwd, input);
    const key = consumedFailureKey(begin);
    let transaction = lookupRecord(cwd, 'transaction', key);
    if (transaction && transaction.phase === 'committed') return terminalReplay(cwd, transaction);
    const output = forgeLease.withTerminalGuard(cwd, begin.unit.key, guard => {
      assertNoSuccessor(cwd, begin, key);
      const lease = forgeLease.inspectTerminal(guard, cwd, begin.unit.key, input.owner_token, begin.lease_generation);
      if (!lease.ok) throw new ControllerError('lease-owner-mismatch', lease.reason);
      if (!transaction) {
        const safety = inspectFailure(cwd, begin, input.failure, options);
        transaction = makeTransaction(cwd, { milestone: begin.milestone, result: { status: 'failed', reason_code: safety.historical_reason,
          output: { historical_reason: safety.historical_reason, provenance_gaps: safety.provenance_gaps, pending_questions: safety.pending_questions } },
          state_patch: { phase: 'blocked', active_task: '—', owner: null } }, 'fail', begin.unit, key, input.owner_token, begin.lease_generation, begin.host_runtime, nowOf(options));
        transaction.terminal_failure = { begin_key: begin.idempotency_key, begin_checksum: sha(begin), slice: begin.after.state.active_slice === '—' ? null : begin.after.state.active_slice,
          lease_at_intent: lease.present ? 'matching-present' : 'proven-absent', safety };
        saveTransaction(cwd, transaction, nowOf(options), options); fail(options, 'after-intent');
      }
      return runTerminal(cwd, transaction, begin, input, options, guard);
    });
    if (!output.ok) throw new ControllerError(output.reason, 'guard terminal indisponível');
    return output;
  });
}

// The live host reattests explicit answers from its evidence, including after
// restart. Serialized resolved flags alone are never authority.
function currentEntryQuestions(cwd, failure, options) {
  return withMutex(cwd, 'unit-controller-questions', () => updateEntryQuestions(cwd, failure, options));
}
function updateEntryQuestions(cwd, failure, options) {
  const interaction = require('./forge-interaction');
  const identity = { failure_key: failure.idempotency_key, failure_checksum: sha(failure),
    unit: failure.unit.key, milestone: failure.milestone, slice: failure.terminal_failure.slice,
    owner_digest: failure.owner_digest, host_runtime: failure.host_runtime, roots: failure.terminal_failure.safety.roots };
  if (sha(physicalRoots(identity.roots)) !== sha(identity.roots)) throw new ControllerError('entry-roots-mismatch', 'physical roots changed');
  const file = path.join(rootDir(cwd), 'entry-questions', sha(identity) + '.json');
  const inventoryFile = path.join(rootDir(cwd), 'entry-question-inventories', sha(identity) + '.json');
  for (const target of [file, inventoryFile]) for (let cursor = target; cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    if (fs.existsSync(cursor) && fs.lstatSync(cursor).isSymbolicLink()) throw new ControllerError('question-state-path-invalid', 'linked question state path');
    if (path.resolve(cursor) === path.resolve(cwd)) break;
  }
  const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (previous && (previous.schema_version !== 1 || previous.identity_sha256 !== require('./forge-code-roots').digest(identity))) {
    throw new ControllerError('question-state-scope-mismatch', 'foreign question state');
  }
  const historical = failure.terminal_failure.safety.pending_questions;
  const inventory = readRecordJson(inventoryFile);
  const required = discoverRecords(cwd, 'transaction').some(record => record.linked_entry?.failure_key === failure.idempotency_key
    && record.linked_entry.question_inventory_version === 1);
  if (!inventory && (required || previous)) throw new ControllerError('question-inventory-missing', 'durable question inventory missing');
  if (inventory && inventory.identity_sha256 !== require('./forge-code-roots').digest(identity)) throw new ControllerError('question-state-scope-mismatch', 'foreign question inventory');
  // Inventory is independent of the replaceable answer projection. Publish it
  // first: interruption may conservatively retain a pending question, never lose it.
  const saveInventory = questions => writeAtomic(inventoryFile, { schema_version: 1,
    identity_sha256: require('./forge-code-roots').digest(identity),
    questions: clone(questions) });
  if (typeof options.questionStateAdapter !== 'function') {
    if (previous || inventory?.questions.length || historical.some(q => q.status === 'pending')) throw new ControllerError('pending-questions', 'live question attestation required');
    if (!inventory) saveInventory(historical);
    return clone(historical);
  }
  let questions = interaction.mergePendingQuestions(historical, previous?.questions || []);
  questions = interaction.mergePendingQuestions(questions, inventory?.questions || []);
  questions = interaction.mergePendingQuestions(questions, options.observedPendingQuestions || []);
  const live = options.questionStateAdapter({ identity: clone(identity), previous: clone(previous), inventory: clone(inventory), historical: clone(historical), questions: clone(questions) });
  if (!live || !Array.isArray(live.answers)) throw new ControllerError('question-state-attestation-required', 'explicit attested answers required');
  questions = interaction.mergePendingQuestions(questions, live.questions || []);
  if (live.answers.length) questions = interaction.resolvePendingQuestions(questions, live.answers);
  for (const old of [...inventory?.questions || [], ...previous?.questions || []]) {
    const current = questions.find(q => q.id === old.id);
    if (old.status === 'resolved' && (current.status !== 'resolved' || current.answer !== old.answer)) throw new ControllerError('question-state-attestation-required', 'persisted answer not reattested');
  }
  saveInventory(questions);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return interaction.persistQuestionState(file, identity, questions, live.answers);
}
function assertQuestionsResolved(questions) {
  if (questions.some(q => q.status === 'pending')) {
    const error = new ControllerError('pending-questions', 'decisão funcional pendente');
    error.pending_questions = clone(questions); throw error;
  }
}
function entryScope(cwd, input, failure, options) {
  if (typeof options.captureEntryBaseline !== 'function' || !options.entryAuthority || typeof options.entryAuthority.issue !== 'function') {
    throw new ControllerError('entry-authority-required', 'baseline e autorização viva da nova unidade obrigatórias');
  }
  const baseline = options.captureEntryBaseline({ cwd, failure: clone(failure), entry: clone(input.entry) });
  if (!baseline || !/^[a-f0-9]{64}$/.test(baseline.sha256 || '')) throw new ControllerError('entry-baseline-invalid', 'baseline atual inválida');
  const roots = physicalRoots(baseline.roots);
  if (sha(roots) !== sha(failure.terminal_failure.safety.roots)) throw new ControllerError('entry-roots-mismatch', 'raízes físicas da entrada divergentes');
  const entryId = opaque(input.entry?.entry_id, 'entry_id', true);
  const previousEntry = lookupRecord(cwd, 'transaction', `linked-entry:${sha(entryId)}`);
  const identity = { entry_id: entryId, failure_key: failure.idempotency_key,
    failure_checksum: sha(failure), begin_checksum: failure.terminal_failure.begin_checksum, baseline_sha256: baseline.sha256,
    roots, owner_digest: ownerDigest(input.owner_token), host_runtime: forgeRuntime.normalizeHostRuntime(input.host_runtime), classification: 'new-unit',
    ...(!previousEntry || previousEntry.linked_entry?.question_inventory_version === 1 ? { question_inventory_version: 1 } : {}) };
  const digest = sha(identity), rootsDigest = sha(roots), now = nowOf(options);
  const scope = { unit: failure.unit.key, roots_sha256: rootsDigest, routes: [identity.host_runtime], purpose: 'linked-unit-entry',
    request_identity_sha256: digest, owner_digest: identity.owner_digest, gates_preserved: true, expires_at: now + 60000 };
  const capability = options.entryAuthority.issue(input.entry.authorization_ref, scope, () => now);
  const valid = require('./forge-attempt-recovery.js').exceptionFor(capability,
    { unit: failure.unit.key, roots_sha256: rootsDigest, request_identity_sha256: digest, purpose: 'linked-unit-entry' }, now);
  if (!valid || valid.purpose !== 'linked-unit-entry' || valid.owner_digest !== identity.owner_digest || !valid.routes.includes(identity.host_runtime)) {
    throw new ControllerError('entry-authorization-invalid', 'autorização da nova unidade recusada');
  }
  return { ...identity, authorization_ref: input.entry.authorization_ref, entry_digest: digest };
}
function reenter(cwd, request, options = {}) {
  resolvePrefs(cwd, options);
  return withMutex(cwd, 'unit-controller-transactions', () => {
    const input = object(request, 'request'), failure = lookupRecord(cwd, 'transaction', input.entry?.failure_key);
    const verified = failure && verifiedFailure(cwd, failure);
    if (!verified || input.entry.failure_checksum !== sha(failure) || failure.unit.key !== unitFromRequest(input).key || failure.milestone !== input.milestone
      || !failure.owner_interruption && failure.owner_digest !== ownerDigest(input.owner_token)
      || failure.host_runtime !== forgeRuntime.normalizeHostRuntime(input.host_runtime)) throw new ControllerError('entry-failure-mismatch', 'falha consumida não corresponde à entrada');
    failureAncestors(cwd, failure.idempotency_key);
    if (failure.owner_interruption) assertInterruptedEntryActor(cwd, failure, input, options);
    const linked = entryScope(cwd, input, failure, options), key = `linked-entry:${sha(linked.entry_id)}`;
    const questions = currentEntryQuestions(cwd, failure, options);
    assertQuestionsResolved(questions);
    let existing = lookupRecord(cwd, 'transaction', key);
    if (existing && sha(existing.linked_entry) !== sha(linked)) throw new ControllerError('entry-conflict', 'entry_id reutilizado com conteúdo divergente');
    if (pendingTransactions(cwd).some(item => item.idempotency_key !== key)) throw new ControllerError('transaction-pending', 'transação pendente impede reentrada');
    assertUnitAvailable(cwd, input.milestone, failure.unit, failure.terminal_failure.slice, options,
      { failureKey: failure.idempotency_key, transactionKey: key });
    if (existing?.phase === 'committed') {
      assertLease(cwd, existing.unit.key, input.owner_token, existing.lease_generation);
      return { ok: true, reason: 'entry-ready', transaction: publicTransaction(existing, cwd), linked_entry: clone(linked), pending_questions: questions };
    }
    if (!existing) {
      const admission = decideTimeAdmission(cwd,
        { milestone: input.milestone, unit: failure.unit, key, now: options.now, kind: 'reenter' });
      if (!admission.allowed) throw new ControllerError(admission.reason_code, 'Reentrada recusada pelo contrato de tempo da milestone', admission.details);
      // Only a new entry is readmitted against the real owner state; a committed one replays above.
      const estimateBegin = failure.unit.type === 'estimate-milestone'
        ? lookupRecord(cwd, 'transaction', failure.terminal_failure.begin_key) : null;
      assertTimeOptionAdmission(cwd, input.milestone, failure.unit, key, failure.terminal_failure.slice, options,
        estimateBegin ? { beginKey: originalEstimateKey(cwd, estimateBegin) } : undefined);
      if (failureProjection(cwd, input.milestone).some(item => item.transaction.idempotency_key === failure.idempotency_key && item.entry)) throw new ControllerError('entry-conflict', 'falha já possui entrada');
      const concurrent = discoverRecords(cwd, 'transaction').some(item => item.milestone === input.milestone && item.action === 'begin'
        && item.idempotency_key !== failure.terminal_failure.begin_key && forgeLease.observe(cwd, item.unit.key).lease);
      if (concurrent) throw new ControllerError('lease-active', 'outra unidade operacional permanece ativa');
      const observation = forgeLease.observe(cwd, failure.unit.key);
      if (!observation.ok || observation.lease) throw new ControllerError('lease-active', 'reentrada exige lease ausente e íntegra');
      // Issue 343 U0d: a linked reentry is a new begin too. An execute-task rechecks its
      // slice's enrolled generation; a plan-slice inherits the enrollment of its failed
      // predecessor begin (never lost, never invented for a pre-requirement lineage).
      if (failure.unit.type === 'execute-task') assertExecuteGeneration(cwd, failure.milestone, failure.terminal_failure.slice);
      const enrolled = failure.unit.type === 'plan-slice' && predecessorEnrolled(cwd, failure.milestone, failure.unit, failure);
      const acquired = forgeLease.acquire(cwd, failure.unit.key, { ownerToken: input.owner_token, hostRuntime: linked.host_runtime, requestId: key, now: options.now });
      if (!acquired.ok) throw new ControllerError('lease-active', 'lease concorrente');
      try {
        existing = makeTransaction(cwd, { milestone: failure.milestone, state_patch: { active_slice: failure.terminal_failure.slice || '—' } },
          'begin', failure.unit, key, input.owner_token, acquired.generation, linked.host_runtime, nowOf(options));
        existing.linked_entry = linked;
        if (admission.record) existing.time_admission = admission.record;
        if (enrolled) existing.plan_generation = clone(planGenerationOf(cwd, failure.milestone, failure.unit, key, acquired.generation, input.owner_token));
        saveTransaction(cwd, existing, nowOf(options), options);
      } catch (error) {
        let durable;
        try { durable = lookupRecord(cwd, 'transaction', key); }
        catch (inspectionError) {
          error.reconciliation = { required: true, reason: 'durability-ambiguous', cause: inspectionError.message };
          throw error;
        }
        if (durable || acquired.reason !== 'acquired') {
          error.reconciliation = { required: true, reason: durable ? 'durable-record' : 'reused-lease' };
        } else {
          try {
            error.rollback = forgeLease.release(cwd, failure.unit.key, input.owner_token, acquired.generation, { requestId: key });
            if (!error.rollback.ok) error.reconciliation = { required: true, reason: error.rollback.reason };
          } catch (releaseError) {
            error.reconciliation = { required: true, reason: 'rollback-failed', cause: releaseError.message };
          }
        }
        throw error;
      }
      fail(options, 'after-intent');
    }
    const result = runTransaction(cwd, existing, input.owner_token, existing.lease_generation, options);
    return { ...result, reason: 'entry-ready', linked_entry: clone(linked), pending_questions: questions };
  });
}

// Revalidation at the real sidecar boundary, including restart, uses live host
// adapters again. A linked JSON record is a locator, never a capability.
function validateLinkedEntry(cwd, key, options = {}) {
  const entry = validateLinkedScope(cwd, key, options);
  const begin = lookupRecord(cwd, 'transaction', key);
  assertLease(cwd, begin.unit.key, options.ownerToken, begin.lease_generation);
  return entry;
}
function validateLinkedScope(cwd, key, options) {
  const begin = lookupRecord(cwd, 'transaction', key);
  if (!begin?.linked_entry || begin.action !== 'begin' || begin.phase !== 'committed') throw new ControllerError('entry-invalid', 'begin vinculado ausente');
  const linked = begin.linked_entry;
  const failure = lookupRecord(cwd, 'transaction', linked.failure_key);
  failureAncestors(cwd, linked.failure_key);
  if (!failure || linked.failure_checksum !== sha(failure)) throw new ControllerError('entry-conflict', 'linked failure changed');
  const ownerToken = options.ownerToken;
  if (failure.owner_interruption) assertInterruptedEntryActor(cwd, failure, { owner_token: ownerToken, host_runtime: linked.host_runtime }, options);
  const live = entryScope(cwd, { owner_token: ownerToken, host_runtime: linked.host_runtime,
    entry: { entry_id: linked.entry_id, authorization_ref: linked.authorization_ref } }, failure, options);
  if (sha(live) !== sha(linked)) throw new ControllerError('entry-conflict', 'entrada mudou desde autorização');
  const questions = currentEntryQuestions(cwd, failure, options);
  assertQuestionsResolved(questions);
  return { entry_digest: linked.entry_digest, entry_id: linked.entry_id, begin_key: key, unit: begin.unit.key, roots: linked.roots, classification: 'new-unit', pending_questions: questions };
}

// #382 read-only historical data: the identity a committed linked begin had,
// proven by its own checksummed failure chain. No owner token, lease, question
// or authorization is validated or implied; this is never a linked binding.
function inspectHistoricalLinkedEntry(cwd, key) {
  return historicalLinkedEntry(cwd, key);
}
function historicalLinkedEntry(cwd, key, eventIndex) {
  const begin = lookupRecord(cwd, 'transaction', key);
  if (!begin?.linked_entry || begin.action !== 'begin' || begin.phase !== 'committed') throw new ControllerError('entry-invalid', 'begin vinculado ausente');
  const linked = begin.linked_entry;
  const failure = lookupRecord(cwd, 'transaction', linked.failure_key);
  failureAncestors(cwd, linked.failure_key, eventIndex);
  if (!failure || linked.failure_checksum !== sha(failure)) throw new ControllerError('entry-conflict', 'linked failure changed');
  return clone({ entry_id: linked.entry_id, entry_digest: linked.entry_digest, begin_key: key, begin_checksum: sha(begin),
    unit: begin.unit.key, roots: linked.roots, host_runtime: begin.host_runtime, milestone: begin.milestone,
    failure_key: linked.failure_key, failure_checksum: linked.failure_checksum, classification: 'new-unit' });
}
function recordChecksum(record) { return sha(record); }
// Consumer side of the archived proof: revalidated synchronously each use; absent
// proof keeps the existing external-request + live-binding path unchanged.
// Existing live administrative callbacks may return only a receipt locator.
// Independent expected identity still comes from the host's executable observer;
// the controller owns creation of the process-local historical proof.
function originalAttemptContext(cwd, begin, context, options) {
  if (!context || context.request !== undefined
      || options.observeOriginalAttempt === undefined) return context;
  if (context.archived_inspection !== undefined) throw new ControllerError('attempt-identity-mismatch',
    'requestless context cannot import an inspection proof', { archived_reason: 'archived-inspection-invalid' });
  if (typeof options.observeOriginalAttempt !== 'function') throw Object.assign(new Error('archived-inspection-host-required'), { code: 'archived-inspection-host-required' });
  if (typeof context.receipt_path !== 'string') return context;
  if (context.begin_key !== undefined && context.begin_key !== begin.idempotency_key
      || context.begin_checksum !== undefined && context.begin_checksum !== sha(begin)) throw new ControllerError('attempt-identity-mismatch', 'host observation belongs to another begin');
  const inspector = require('./forge-attempt-recovery').createArchivedRequestInspector({
    observeOriginalAttempt: observation => options.observeOriginalAttempt(observation) });
  const original = inspector.inspect({ cwd, begin: clone(begin), receiptPath: context.receipt_path });
  return { ...context, ...original };
}

function archivedProof(cwd, begin, context) {
  if (context.archived_inspection === undefined) return null;
  try {
    return require('./forge-attempt-recovery').revalidateArchivedInspection(context.archived_inspection,
      { cwd, begin, receiptPath: context.receipt_path, request: context.request });
  } catch (error) {
    throw new ControllerError('attempt-identity-mismatch', `archived inspection refused: ${error.code || 'invalid'}`, { archived_reason: error.code || 'invalid' });
  }
}

function validateTerminalLinkedEntry(cwd, key, options = {}) {
  const begin = lookupRecord(cwd, 'transaction', key);
  if (!begin?.linked_entry) throw new ControllerError('entry-invalid', 'begin vinculado ausente');
  forgeLease.assertTerminalGuard(options.guard, cwd, begin.unit.key);
  const transaction = lookupRecord(cwd, 'transaction', options.transactionKey);
  const expectedKey = `consume-failure:${sha({ begin: begin.idempotency_key, checksum: sha(begin) })}`;
  if (!transaction || !PHASES.includes(transaction.phase) || transaction.phase === 'committed' || transaction.action !== 'fail'
    || transaction.idempotency_key !== expectedKey || sha(transaction) !== options.transactionChecksum
    || transaction.terminal_failure?.begin_key !== key || transaction.terminal_failure.begin_checksum !== sha(begin)
    || transaction.terminal_failure.slice !== (begin.after.state.active_slice === '—' ? null : begin.after.state.active_slice)
    || transaction.unit.key !== begin.unit.key || transaction.milestone !== begin.milestone
    || transaction.host_runtime !== begin.host_runtime || transaction.owner_digest !== begin.owner_digest
    || transaction.lease_generation !== begin.lease_generation || ownerDigest(options.ownerToken) !== begin.owner_digest) {
    throw new ControllerError('terminal-inspection-invalid', 'transacao terminal divergente');
  }
  assertNoSuccessor(cwd, begin, expectedKey);
  const lease = forgeLease.inspectTerminal(options.guard, cwd, begin.unit.key, options.ownerToken, begin.lease_generation);
  if (!lease.ok) throw new ControllerError('lease-owner-mismatch', lease.reason);
  if (!lease.present && !['lease-release-pending', 'lease-released', 'boundary-ready'].includes(transaction.phase)) {
    throw new ControllerError('lease-required', 'lease ausente antes da fronteira de liberacao');
  }
  return validateLinkedScope(cwd, key, options);
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    if (!argv[index].startsWith('--')) continue;
    const key = argv[index].slice(2);
    const next = argv[index + 1];
    args[key] = next && !next.startsWith('--') ? (index++, next) : true;
  }
  return args;
}
function cliMain() {
  const args = parseArgs(process.argv.slice(2));
  const cwd = args.cwd || process.cwd();
  try {
    const request = args.json ? JSON.parse(args.json) : {};
    let output;
    if (args.select) output = select(cwd, { ...request, milestone: args.select });
    else if (args.begin) output = begin(cwd, { ...request, milestone: request.milestone || args.milestone, unit: request.unit || args.begin });
    else if (args.transition) output = transition(cwd, { ...request, action: request.action || args.transition });
    else if (args['persist-result']) output = persistResult(cwd, request);
    else if (args.complete) output = complete(cwd, request);
    else if (args.pause) output = pause(cwd, request);
    else if (args.fail) output = failUnit(cwd, request);
    else if (args['expired-safe']) output = expireSafe(cwd, request);
    else if (args.resume) output = resume(cwd, request);
    else if (args.handoff) output = handoff(cwd, { ...request, unit: request.unit || args.handoff });
    else throw new ControllerError('invalid-request', 'comando ausente');
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    process.stderr.write(`${error.code || 'unit-controller-error'}: ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  PROTOCOL_VERSION, BOUNDARY_KINDS, ACTIONS, PHASES, REASON_CODES, TIME_ADMISSION_CODES, ControllerError,
  selectNextUnit, discoverInventory, select, begin, beginSerial, transition, persistResult,
  complete, pause, fail: failUnit, expireSafe, resume, handoff,
  withOwnerBoundary, verifyCommittedCompletionBoundary, validatePendingExecutionState, administrativelyReleasedBegin, pendingTransactions, incompleteUnits, pausePartial, pauseDecomposition, reconcilePartialSuccessors, inspectPausedAttempt, verifyCompletedAttempt, validatePausedEntry, projectLogicalHistory, logicalState, resolvePrefs,
  transactionDir, resultDir, boundaryDir, eventsFile, transactionFile,
  resultFile, boundaryFile, readEvents, readJson, writeAtomic,
  lookupRecord, recordCandidatePaths, preflightPaths,
  consumeFailure, reenter, failureProjection, validateLinkedEntry, validateTerminalLinkedEntry, inspectHistoricalLinkedEntry, recordChecksum, sliceClosure,
  // Issue 343 U5: the controller-terminal seam of a batch member's serial consolidation.
  prepareBatchTerminal, commitBatchTerminal,
  settleInterruptedLineage, verifyOwnerInterruption, pendingOwnerInterruptions, ownerInterruptionIdentity, writeStartedSidecarRegistry,
  ownerInterruptionQuestions, archiveOwnerInterruptionWitnesses,
  dependencies: { forgeState, forgeRuns, forgePrefs, forgeRuntime, forgeIds, forgeLease },
};
// Issue 440 (S02/T06): exported non-enumerable so the pinned public inventory
// (Object.keys of this module) stays byte-identical until its owner re-pins it.
Object.defineProperties(module.exports, {
  interruptionLockEffects: { value: interruptionLockEffects, enumerable: false },
  readStartedSidecarEffects: { value: readStartedSidecarEffects, enumerable: false },
  revalidateStartedSidecarInterruption: { value: (cwd, handle, basis, options) => inspectInterruptionTargets(cwd, handle, basis, options), enumerable: false },
  verifyInterruptedClaimBoundary: { value: verifyInterruptedClaimBoundary, enumerable: false },
  hasPendingInvokedReentry: { value: (cwd, milestone) => pendingInvokedReentry(cwd, milestone) !== null, enumerable: false },
  createLegacyDecompositionRecovery: { value: createLegacyDecompositionRecovery, enumerable: false },
  hasPausedLegacyParent: { value: (cwd, mutation) => pausedLegacyParent(cwd, mutation) !== null, enumerable: false },
  ATTEMPT_SUCCESSOR_CODES: { value: ATTEMPT_SUCCESSOR_CODES, enumerable: false },
  admitAttemptSuccessor: { value: admitAttemptSuccessor, enumerable: false },
  dispatchPauseKey: { value: dispatchPauseKey, enumerable: false },
  resumedBeginKey: { value: resumedBeginKey, enumerable: false },
  readPauseOrigin: { value: readPauseOrigin, enumerable: false },
  resumedPauseOrigin: { value: resumedPauseOrigin, enumerable: false },
  linkedEstimateSuccessors: { value: linkedEstimateSuccessors, enumerable: false },
  registerResumedPublisher: { value: registerResumedPublisher, enumerable: false },
  validateResumedPublisher: { value: validateResumedPublisher, enumerable: false },
  readResumedPublisher: { value: readResumedPublisher, enumerable: false },
  assertResumedPublisher: { value: assertResumedPublisher, enumerable: false },
  retainResumedNativePlanReturn: { value: retainResumedNativePlanReturn, enumerable: false },
  readResumedNativePlanReturn: { value: readResumedNativePlanReturn, enumerable: false },
  sealResumedPublisher: { value: sealResumedPublisher, enumerable: false },
});

// Time-selection producer proofs can require this module during CLI selection.
// Publish the same API as require() callers before entering that circular path.
if (require.main === module) cliMain();
