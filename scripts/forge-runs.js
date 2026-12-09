#!/usr/bin/env node
// forge-runs — Runs registry CRUD for multi-run workspace
//
// Manages .gsd/forge/runs/{id}.json — the truth source for active Forge orchestrators
// in a workspace. See shared/forge-state.md §2 for schema.
//
// Library exports (require from other scripts):
//   listAll(cwd) / listActive(cwd) / get(cwd, id)
//   add(cwd, record) / update(cwd, id, patch) / remove(cwd, id)
//   bumpHeartbeat(cwd, id) / cleanupStale(cwd, thresholdMs)
//   resolveBySessionId(cwd, sessionId) / oldestActive(cwd)
//   refreshLegacyAlias(cwd) / migrateLegacyState(cwd)
//
// CLI usage (see --help):
//   node forge-runs.js --list
//   node forge-runs.js --add --observed-owner --host-runtime claude --expected-owner-session <sid> --id M065 --kind milestone --session <sid> --cwd <path>
//     (without --observed-owner the record carries no host binding: it cannot be resumed
//      by another session nor run a protected sidecar window until adopted explicitly with
//      --resume-owner --adopt-unbound-binding)
//   node forge-runs.js --bump M065
//   node forge-runs.js --cleanup-stale
//   node forge-runs.js --migrate-legacy

'use strict';

const fs   = require('fs');
const path = require('path');
const ids  = require('./forge-ids.js');
const lock = require('./forge-lock.js');
const { normalizeHostRuntime } = require('./forge-runtime.js');

const STALE_THRESHOLD_MS  = 30 * 60 * 1000;   // 30min: garbage-collect
const ACTIVE_THRESHOLD_MS = 15 * 60 * 1000;   // 15min: run "fresco" — Stop hook + statusline
const ALIAS_FILE         = 'auto-mode.json'; // legacy alias

function runsDir(cwd) {
  return path.join(cwd, '.gsd', 'forge', 'runs');
}

/**
 * Create `.gsd/forge/runs/` — but only inside a directory that already has `.gsd/`.
 *
 * Fourth `.gsd/` manufacturer closed (see forge-lock.js:33-56 for the canonical
 * pattern and the camada-2 escape of 96b6e8c this mirrors). A bare
 * `mkdirSync(..., { recursive: true })` here would enroll any directory as a
 * Forge project the moment a run is registered against it. Creating `.gsd/` is
 * `/forge-init`'s job and nothing else's.
 */
function ensureRunsDir(...args) {
  return require('./forge-owner-transport-window').withMutation(args[0], () => ensureRunsDirInsideOwnerWindow(...args));
}
function ensureRunsDirInsideOwnerWindow(cwd) {
  const gsd = path.join(cwd, '.gsd');
  if (!fs.existsSync(gsd)) {
    const err = new Error(
      `forge-runs: ${cwd} has no .gsd/ — refusing to create one (run /forge-init first)`);
    err.code = 'ENOGSD';
    throw err;
  }
  const dir = runsDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runFile(cwd, id) {
  return path.join(runsDir(cwd), `${id}.json`);
}

// ── Read ────────────────────────────────────────────────────────────────────

/**
 * The run's ADDRESS fields — `branch`, `root`, `project` — defaulted to `null`
 * on read.
 *
 * They are additive: every record written before they existed (all 7 live ones
 * at the time of writing) is missing all three, and nothing migrates them. The
 * defaulting happens HERE, on read, rather than by rewriting files, so a record
 * on disk stays byte-identical until something has a real reason to write it.
 *
 * `null` and not `undefined` deliberately. `undefined` disappears through
 * `JSON.stringify` — a caller serialising a legacy record would emit an object
 * with no `branch` key at all, indistinguishable from "this run has no branch
 * field concept", which is the silence-vs-absence confusion this milestone
 * keeps paying for. `null` says "known field, no value".
 *
 * `''` (empty string) is normalized to `null` here too, not just `undefined`.
 * (S06/T04 review R3.) The `shared`-mode resume path in forge-auto/SKILL.md
 * interpolates an empty `$RUN_BRANCH` straight into a JSON patch string
 * (`"branch":"$RUN_BRANCH"` -> `"branch":""`), bypassing `add()`'s `|| null`
 * normalization entirely — `update()` is a bare `Object.assign` with no
 * normalization of its own. Without this, `''` would round-trip on disk as
 * `''`, and Swift's `public let branch: String?` decodes `""` as `.some("")`,
 * not `.none` — an `== nil` check on the client would misclassify a
 * shared-mode run as having a branch. Normalizing on READ (here, for both
 * `get()` and `listAll()`) converges both write paths (the interpolated
 * resume patch AND any future caller) without requiring every writer to
 * remember to normalize — the same reasoning that already justified doing
 * this for `undefined` instead of fixing every call site.
 *
 * Unknown keys are preserved untouched (spread first): a record written by a
 * newer Forge must survive a round-trip through an older reader.
 */
function withAddressDefaults(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  if (rec.batch_locator != null) validateBatchLocator(rec.batch_locator, rec.id);
  if (rec.batch_retirements !== undefined) validateBatchRetirements(rec.batch_retirements, rec.id);
  return Object.assign({}, rec, {
    branch:  (rec.branch  === undefined || rec.branch  === '') ? null : rec.branch,
    root:    (rec.root    === undefined || rec.root    === '') ? null : rec.root,
    project: (rec.project === undefined || rec.project === '') ? null : rec.project,
    // ── Unit-context axis (S01/T02) ──────────────────────────────────────────
    // `worker` is "UNIT_TYPE/UNIT_ID" and carries NO slice, so the evidence log
    // could never name the slice a tool call belonged to. `worker_slice` is the
    // missing third axis, additive by READ (default applied here) exactly like
    // branch/root/project above: live records in .gsd/forge/runs/ are never
    // rewritten, and SCHEMA-VERSION is not bumped.
    worker_slice: (rec.worker_slice === undefined || rec.worker_slice === '') ? null : rec.worker_slice,
    // ── Write-claim axis (S03/T01) ────────────────────────────────────────────
    // What the current unit declares it is about to write, plus the CODE_DIR
    // it is writing from as a GIVEN fact (never derived — see
    // forge-write-claim.js). Additive by READ exactly like the fields above:
    // live records in .gsd/forge/runs/ are never rewritten, no SCHEMA-VERSION
    // bump. `null` means "never claimed"; a recorded object (even with
    // `paths: []`) means "claimed, honestly empty" — the two must never
    // collapse (see forge-write-claim.js::readClaim).
    write_claim: (rec.write_claim === undefined || rec.write_claim === '') ? null : rec.write_claim,
  });
}

// Closed set. `id` is the basename without `.json` — the key the registry itself uses, so an
// unreadable record can still be NAMED by the census that reports it.
const UNPARSEABLE_REASONS = ['json-parse-failed', 'read-failed'];

/**
 * ADDITIVE (PR #110, finding 3). `listAll` used to `catch { return null }` + `.filter(Boolean)`, so
 * a truncated `runs/*.json` vanished BEFORE any consumer could count it — and `runs_examined`
 * downstream counted post-filter, making the census report a universe that silently shrank.
 *
 * This returns both halves. `listAll` stays byte-compatible as a wrapper over `parsed`: additive by
 * READING, no migration, no SCHEMA-VERSION bump, every existing caller unchanged.
 */
function listAllDetailed(cwd, limits) {
  if (limits) return boundedCensus(cwd, limits);
  const dir = runsDir(cwd);
  if (!fs.existsSync(dir)) return { parsed: [], unparseable: [] };
  const parsed = [];
  const unparseable = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    const file = path.join(dir, f);
    const id = path.basename(f, '.json');
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (_) {
      unparseable.push({ id, file, reason: 'read-failed' });
      continue;
    }
    try {
      parsed.push(withAddressDefaults(JSON.parse(raw)));
    } catch (_) {
      unparseable.push({ id, file, reason: 'json-parse-failed' });
    }
  }
  return { parsed, unparseable };
}

// Ownership callers must bound the directory and every entry before payload I/O.
function boundedCensus(cwd, { maxRuns = 512, maxBytes = 64 * 1024 } = {}) {
  const dir = runsDir(cwd), parsed = [], unparseable = [];
  const unsafe = () => ({ parsed: [], unparseable: [{ reason: 'unsafe-registry' }] });
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 1 || maxRuns > 512 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * 1024) return unsafe();
  let handle;
  try {
    const directory = fs.lstatSync(dir);
    if (!directory.isDirectory() || directory.isSymbolicLink()) return unsafe();
    handle = fs.opendirSync(dir);
    const rows = []; let entry;
    while ((entry = handle.readSync())) {
      if (!entry.name.endsWith('.json')) continue;
      if (rows.length >= maxRuns) return unsafe();
      const file = path.join(dir, entry.name), stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return unsafe();
      rows.push({ file, stat, id: path.basename(entry.name, '.json') });
    }
    const stable = (a, b) => b.isFile() && !b.isSymbolicLink() && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(k => a[k] === b[k]);
    for (const row of rows) if (!stable(row.stat, fs.lstatSync(row.file))) return unsafe();
    for (const row of rows) {
      if (!stable(row.stat, fs.lstatSync(row.file))) return unsafe();
      const io = Object.create(fs);
      io.openSync = file => {
        if (!stable(row.stat, fs.lstatSync(file))) throw new Error('unstable registry entry');
        return fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
      };
      io.fstatSync = fd => {
        const stat = fs.fstatSync(fd);
        if (!stable(row.stat, stat)) throw new Error('unstable registry entry');
        return stat;
      };
      const read = require('./forge-autonomy-sources').readBoundedStableFile(row.file, maxBytes, { io, expectedReal: fs.realpathSync.native(row.file) });
      if (read.error || !stable(row.stat, fs.lstatSync(row.file))) return unsafe();
      try { parsed.push(withAddressDefaults(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read.buffer)))); }
      catch { unparseable.push({ id: row.id, reason: 'json-parse-failed' }); }
    }
    const after = fs.lstatSync(dir);
    if (!after.isDirectory() || after.isSymbolicLink() || ['dev', 'ino', 'mtimeMs', 'ctimeMs'].some(k => directory[k] !== after[k])) return unsafe();
    return { parsed, unparseable };
  } catch (e) { return e.code === 'ENOENT' && !handle ? { parsed, unparseable } : unsafe(); }
  finally { if (handle) handle.closeSync(); }
}

function listAll(cwd) {
  return listAllDetailed(cwd).parsed;
}

function listActive(cwd) {
  return listAll(cwd).filter(r => r.active === true);
}

function get(cwd, id) {
  const f = runFile(cwd, id);
  if (!fs.existsSync(f)) return null;
  try { return withAddressDefaults(JSON.parse(fs.readFileSync(f, 'utf8'))); }
  catch { return null; }
}

function resolveBySessionId(cwd, sessionId) {
  if (!sessionId) return null;
  return listActive(cwd).find(r => r.session_id === sessionId) || null;
}

// Host identity is observed only from this process, never selected from a run.
function observeHostSession(hostRuntime, expectedSession) {
  if (hostRuntime === 'claude') {
    const value = process.env.FORGE_CLAUDE_OWNER_SESSION_ID;
    return process.env.FORGE_CLAUDE_OWNER_SOURCE === 'claude-sessionstart-env-v1'
      && typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value)
      && expectedSession === value ? { sessionId: value, hostRuntime: 'claude', source: 'claude-sessionstart-env-v1' } : null;
  }
  if (hostRuntime !== 'codex') return null;
  for (const source of ['CODEX_THREAD_ID', 'CODEX_SESSION_ID']) {
    const value = process.env[source];
    if (typeof value === 'string' && value.trim() && value.length <= 1024 && !/[\r\n\0]/.test(value)) return { sessionId: value, hostRuntime: 'codex', source };
  }
  return null;
}

function validSessionOwner(owner) {
  return !!owner && typeof owner.sessionId === 'string' && owner.sessionId.trim() !== '' && ['claude', 'codex'].includes(owner.hostRuntime);
}

function matchesSessionOwner(record, owner) {
  return validSessionOwner(owner) && record?.active === true && record.session_id === owner.sessionId && record.host_runtime === owner.hostRuntime;
}

function resolveBySessionOwner(cwd, owner) {
  if (!validSessionOwner(owner)) return null;
  const census = boundedCensus(cwd);
  if (census.unparseable.length) return null;
  const matches = census.parsed.filter(record => matchesSessionOwner(record, owner));
  return matches.length === 1 && typeof matches[0].id === 'string' && ids.isValid(matches[0].id) ? matches[0] : null;
}

function bumpOwnedHeartbeat(cwd, id, owner, timestamp, guard) {
  const now = timestamp === undefined ? Date.now() : timestamp;
  if (!validSessionOwner(owner) || !ids.isValid(id) || !Number.isSafeInteger(now) || now <= 0) return { updated: false, record: null };
  // The trusted caller supplies its observed host/session, not a serialized
  // authorization. Recheck both axes and uniqueness INSIDE the existing mutex.
  return updateWith(cwd, id, current => {
    if (!matchesSessionOwner(current, owner) || resolveBySessionOwner(cwd, owner)?.id !== id) return null;
    if (Number.isFinite(current.last_heartbeat) && now <= current.last_heartbeat) return null;
    return { last_heartbeat: now };
  }, guard);
}

function registryPresent(cwd) {
  try { fs.lstatSync(runsDir(cwd)); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
}

function legacyOwnedRecord(cwd, owner) {
  if (!validSessionOwner(owner) || registryPresent(cwd)) return null;
  try {
    const root = fs.realpathSync.native(cwd), file = path.join(root, '.gsd', 'forge', ALIAS_FILE);
    for (const relative of ['.gsd', '.gsd/forge', '.gsd/forge/' + ALIAS_FILE]) {
      const stat = fs.lstatSync(path.join(root, relative));
      if (stat.isSymbolicLink() || (relative.endsWith(ALIAS_FILE) ? !stat.isFile() || stat.size > 65536 : !stat.isDirectory())) return null;
    }
    const read = require('./forge-autonomy-sources').readBoundedStableFile(file, 65536, { expectedReal: fs.realpathSync.native(file) });
    if (read.error) return null;
    const record = JSON.parse(read.buffer.toString('utf8'));
    return matchesSessionOwner(record, owner) ? record : null;
  } catch { return null; }
}

function bumpLegacyOwnedHeartbeat(cwd, owner, timestamp) {
  const now = timestamp === undefined ? Date.now() : timestamp;
  if (!Number.isSafeInteger(now) || now <= 0 || !legacyOwnedRecord(cwd, owner)) return false;
  // add/update share this fence: a newly created registry cannot race a legacy
  // alias write. An absent/mismatched identity never creates even the mutex.
  return withRegistryFence(cwd, () => {
    const record = legacyOwnedRecord(cwd, owner);
    if (!record || Number.isFinite(record.last_heartbeat) && now <= record.last_heartbeat) return false;
    writeAtomic(path.join(cwd, '.gsd', 'forge', ALIAS_FILE), { ...record, last_heartbeat: now });
    return true;
  });
}

function oldestActiveRecord(records) {
  const active = records.filter(r => r.active === true);
  if (active.length === 0) return null;
  return active.reduce((a, b) => (a.started_at <= b.started_at ? a : b));
}
function oldestActive(cwd) {
  return oldestActiveRecord(listAll(cwd));
}

// ── Write (atomic via temp+rename) ──────────────────────────────────────────
function writeAtomic(...args) {
  return require('./forge-owner-transport-window').withMutation(require('./forge-owner-transport-window').metadataOwner(args[0]), () => writeAtomicInsideOwnerWindow(...args));
}
function writeAtomicInsideOwnerWindow(filePath, record, cleanupAuthority) {
  if (cleanupAuthority !== STOPPED_OWNER_LOCK_UPDATE && Array.isArray(record.owner_resume_history)
      && record.owner_resume_history.some(row => row && Object.hasOwn(row, 'file_lock_cleanup'))) {
    throw resumeError('owner-resume-file-lock-authority-required');
  }
  if (record.batch_locator != null) validateBatchLocator(record.batch_locator, record.id);
  if (record.batch_retirements !== undefined) validateBatchRetirements(record.batch_retirements, record.id);
  const dir  = path.dirname(filePath);
  const base = path.basename(filePath);
  // Random suffix avoids collisions if two writers hit the same id concurrently
  const tmp  = path.join(dir, `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function normalizeMetadataPatch(patch) {
  const next = Object.assign({}, patch || {});
  if (Object.prototype.hasOwnProperty.call(next, 'batch_locator') && next.batch_locator != null) {
    next.batch_locator = validateBatchLocator(next.batch_locator);
  }
  if (Object.prototype.hasOwnProperty.call(next, 'host_runtime')) {
    if (next.host_runtime === undefined || next.host_runtime === null || next.host_runtime === '') delete next.host_runtime;
    else next.host_runtime = normalizeHostRuntime(next.host_runtime);
  }
  for (const key of ['owner', 'session', 'heartbeat', 'expires_at', 'worker_engine', 'worker_slice', 'write_claim']) {
    if (Object.prototype.hasOwnProperty.call(next, key) && next[key] === undefined) delete next[key];
  }
  return next;
}

// A locator is data, never a serialized execution capability. Keep it additive:
// old records are neither migrated nor given a fabricated batch field on read.
function validateBatchLocator(value, runId) {
  const keys = ['schema', 'phase', 'run_id', 'batch_id', 'manifest_sha256', 'isolation_ref', 'isolation_sha256', 'claim_generation', 'claim_sha256'];
  const invalid = () => { throw Object.assign(new Error('batch-locator-invalid'), { code: 'batch-locator-invalid' }); };
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== keys.sort().join(',')
      || value.schema !== 'forge-batch-locator-v1' || !['preparing', 'prepared'].includes(value.phase)
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.run_id || '')
      || runId !== undefined && value.run_id !== runId || !/^batch-[a-f0-9]{32}$/.test(value.batch_id || '')
      || !['manifest_sha256', 'claim_sha256'].every(key => /^[a-f0-9]{64}$/.test(value[key] || ''))
      || (value.phase === 'preparing' ? value.isolation_sha256 !== null : !/^[a-f0-9]{64}$/.test(value.isolation_sha256 || ''))
      || typeof value.claim_generation !== 'string' || !/^[a-f0-9-]{36}$/.test(value.claim_generation)
      || value.isolation_ref !== `.gsd/forge/batches/${value.batch_id}/isolation.json`) invalid();
  return { ...value };
}

// Historical custody is not a live batch locator or permission to restart it.
function validateBatchRetirements(value, runId) {
  const invalid = () => { throw Object.assign(new Error('batch-custody-invalid'), { code: 'batch-custody-invalid' }); };
  if (!Array.isArray(value) || value.length > 64) invalid();
  const seen = new Set();
  for (const row of value) {
    if (!row || Object.keys(row).sort().join(',') !== 'broker_manifest_sha256,locator,operation_sequence,post_unit,retained_roots,retirement_id,witness_ref'
        || !/^[a-f0-9]{64}$/.test(row.retirement_id || '') || seen.has(row.retirement_id)
        || !/^[a-f0-9]{64}$/.test(row.broker_manifest_sha256 || '') || !Number.isSafeInteger(row.operation_sequence) || row.operation_sequence < 1) invalid();
    const locator = validateBatchLocator(row.locator, runId);
    if (locator.phase !== 'prepared' || row.witness_ref !== `.gsd/forge/batches/${locator.batch_id}/retirement.json`
        || !Array.isArray(row.retained_roots) || row.retained_roots.length > 14 || !Array.isArray(row.post_unit)) invalid();
    const paths = new Set();
    for (const root of row.retained_roots) {
      if (!root || Object.keys(root).sort().join(',') !== 'identity_sha256,path,root_id' || typeof root.root_id !== 'string'
          || !path.isAbsolute(root.path || '') || !/^[a-f0-9]{64}$/.test(root.identity_sha256 || '') || paths.has(root.path)) invalid();
      paths.add(root.path);
    }
    const units = new Set();
    for (const member of row.post_unit) {
      if (!member || Object.keys(member).sort().join(',') !== 'key,member_index,unit' || !Number.isSafeInteger(member.member_index)
          || member.member_index < 0 || typeof member.unit !== 'string' || units.has(member.unit)
          || member.key !== `${row.retirement_id}:${member.member_index}:post-unit`) invalid();
      units.add(member.unit);
    }
    seen.add(row.retirement_id);
  }
  return value;
}

function withRunLock(...args) {
  return require('./forge-owner-transport-window').withMutation(args[0], () => withRunLockInsideOwnerWindow(...args));
}
function withRunLockInsideOwnerWindow(cwd, id, fn) {
  const handle = lock.acquireSync(cwd, `run-${id}`, { holderRunId: id, retries: 80 });
  try { return fn(); } finally { handle.release(); }
}

const registryGuards = new WeakMap(), heldRegistries = new Set();
function registryKey(cwd) {
  const actual = fs.realpathSync.native(cwd);
  return process.platform === 'win32' ? actual.toLowerCase() : actual;
}
function withRegistryFence(...args) {
  return require('./forge-owner-transport-window').withMutation(args[0], () => withRegistryFenceInsideOwnerWindow(...args));
}
function withRegistryFenceInsideOwnerWindow(cwd, callback, guard, publicationMutex) {
  const key = registryKey(cwd);
  const held = guard && registryGuards.get(guard);
  if (held && held.key === key && lock.assertOwned(held.handle)) return callback(guard);
  if (heldRegistries.has(key)) throw Object.assign(new Error('run ownership transfer in progress'), { code: 'EOWNERSHIPBUSY' });
  const handle = publicationMutex ? lock.acquirePublicationMutexSync(cwd, 'runs-ownership', publicationMutex)
    : lock.acquireProcessSync(cwd, 'runs-ownership', { retries: 1 });
  const token = Object.freeze({}); registryGuards.set(token, { key, handle }); heldRegistries.add(key);
  try { return callback(token); }
  finally { registryGuards.delete(token); heldRegistries.delete(key); handle.release(); }
}

function add(cwd, record, guard) {
  if (!record || !record.id || !record.kind || (!record.session_id && !record.session)) {
    throw new Error('forge-runs.add: record requires id, kind and session_id or session');
  }
  if (!fs.existsSync(path.join(cwd, '.gsd'))) ensureRunsDir(cwd);
  return withRegistryFence(cwd, () => withRunLock(cwd, record.id, () => {
  ensureRunsDir(cwd);
  // Registration is create-only under the registry fence AND the run lock.
  // Existence, including unreadable/corrupt records or links, is never consent
  // to replace ownership, pending work, or an unreleased claim.
  try {
    fs.lstatSync(runFile(cwd, record.id));
    throw Object.assign(new Error(`forge-runs.add: run already exists: ${record.id}; inspect and resume it`), { code: 'ERUNEXISTS' });
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const now = Date.now();
  const supplied = normalizeMetadataPatch(record);
  const full = Object.assign({}, supplied, {
    kind: record.kind,
    id: record.id,
    session_id: record.session_id || record.session,
    active: record.active !== false,
    started_at: record.started_at || now,
    last_heartbeat: record.last_heartbeat || now,
    worker: record.worker || null,
    worker_started: record.worker_started || null,
    // Explicit `null`, never `undefined`: undefined disappears in
    // JSON.stringify and a consumer could not tell "no value" from
    // "field absent". (S01/T02, additive-by-read axis — see withAddressDefaults.)
    worker_slice: record.worker_slice || null,
    isolation_mode: record.isolation_mode || 'shared',
    milestone_dir: record.milestone_dir || (record.kind === 'milestone' ? `.gsd/milestones/${record.id}/` : null),
    cwd: record.cwd || cwd,
    account: record.account || null,   // which Claude account is driving this run (display/audit)
    // ── Address fields (S06/T03) ────────────────────────────────────────────
    // What makes a run ADDRESSABLE rather than merely present. Before these,
    // two runs on the same project in different branches had byte-identical
    // `cwd` and nothing else to tell them apart — they were distinguishable
    // only by the accident of differing filenames, which is not an address.
    //
    // `add()` records what it is GIVEN and derives nothing. Derivation is
    // forge-run-address.js's job, and keeping the two apart is what lets the
    // resolver treat a recorded value as authoritative (precedence: record
    // beats derivation) without the record having quietly been a derivation
    // all along.
    branch:  record.branch  || null,   // git branch this run owns (`forge/{id}` under branch/worktree)
    root:    record.root    || null,   // declared root containing this run's project
    project: record.project || null,   // owning project (the nearest `.gsd/` — resolveOwner)
    // Additive fields keep older registry records readable without migration.
    worktrees: Array.isArray(record.worktrees) ? record.worktrees : [],
    attached_to: record.attached_to || null,
  });
  if (Object.prototype.hasOwnProperty.call(supplied, 'host_runtime')) full.host_runtime = supplied.host_runtime;
  if (Object.prototype.hasOwnProperty.call(supplied, 'session')) full.session = supplied.session;
  if (Object.prototype.hasOwnProperty.call(supplied, 'owner')) full.owner = supplied.owner;
  if (Object.prototype.hasOwnProperty.call(supplied, 'heartbeat')) full.heartbeat = supplied.heartbeat;
  if (Object.prototype.hasOwnProperty.call(supplied, 'expires_at')) full.expires_at = supplied.expires_at;
  if (record.kind === 'task') {
    full.task_description = record.task_description || '';
    full.pending_decisions = record.pending_decisions || [];
    full.pending_memories  = record.pending_memories  || [];
  }
  writeAtomic(runFile(cwd, record.id), full);
  refreshLegacyAlias(cwd);
  return full;
  }), guard);
}

function assertRetiredTransition(current, next) {
  if (!current?.task_retirement) return;
  for (const key of ['active','worker','worker_started','worker_slice','session_id','session','host_runtime','kind','id','task_retirement','write_claim']) {
    if (JSON.stringify(current[key]) !== JSON.stringify(next[key])) throw new Error('run-retired');
  }
}
function update(cwd, id, patch, guard) {
  return withRegistryFence(cwd, () => withRunLock(cwd, id, () => {
    const current = get(cwd, id);
    if (!current) throw new Error(`forge-runs.update: run ${id} not found`);
    if (pendingOwnerFileLockCleanup(current)) throw resumeError('owner-resume-file-lock-cleanup-pending');
    const next = Object.assign({}, current, normalizeMetadataPatch(patch));
    assertRetiredTransition(current, next);
    writeAtomic(runFile(cwd, id), next);
    refreshLegacyAlias(cwd);
    return next;
  }), guard);
}

/**
 * ADDITIVE sibling of `update` (S05/review R1) — `update` keeps its signature
 * and its behaviour, byte for byte. The difference is WHERE the read happens.
 *
 * `update(cwd, id, patch)` locks the WRITE. A caller that computed `patch`
 * from a `get()` taken BEFORE the call performs a read-modify-write ACROSS
 * the lock: the file write is serialized, the identity of what was read is
 * not. When the patch replaces a whole slot (`write_claim`), a record written
 * by someone else in that window is silently overwritten by the stale object.
 * That is not a hypothetical here — it is exactly how a fresh claim could be
 * replaced by an older one already carrying a `released` envelope, which turns
 * live in-flight writes into unfenced ones (under-block).
 *
 * `updateWith` closes the window by running the mutator INSIDE the lock, over
 * the record read inside the same lock. The mutator decides:
 *   - return an object -> that patch is applied  -> `{ updated: true,  record }`
 *   - return `null`/`undefined` -> ABORT, nothing is written -> `{ updated: false, record }`
 * Abort is a first-class outcome, not an error: a caller that finds the world
 * changed under it must be able to refuse in a NAMED way rather than write
 * anyway. The return shape is deliberately DIFFERENT from `update`'s (which
 * returns the record) so no caller can confuse the two.
 */
function updateWith(cwd, id, mutator, guard, cleanupAuthority) {
  if (typeof mutator !== 'function') {
    throw new Error('forge-runs.updateWith: mutator must be a function');
  }
  return withRegistryFence(cwd, () => withRunLock(cwd, id, () => {
    const current = get(cwd, id);
    if (!current) throw new Error(`forge-runs.updateWith: run ${id} not found`);
    if (pendingOwnerFileLockCleanup(current) && cleanupAuthority !== STOPPED_OWNER_LOCK_UPDATE) {
      throw resumeError('owner-resume-file-lock-cleanup-pending');
    }
    const retiredBefore = current.task_retirement ? JSON.parse(JSON.stringify(current)) : null;
    const patch = mutator(current);
    if (patch === null || patch === undefined) return { updated: false, record: current };
    const next = Object.assign({}, current, normalizeMetadataPatch(patch));
    assertRetiredTransition(retiredBefore, next);
    writeAtomic(runFile(cwd, id), next, cleanupAuthority);
    refreshLegacyAlias(cwd);
    return { updated: true, record: next };
  }), guard);
}

function remove(cwd, id, guard) {
  return withRegistryFence(cwd, () => withRunLock(cwd, id, () => {
    const f = runFile(cwd, id);
    if (fs.existsSync(f)) {
      if (pendingOwnerFileLockCleanup(get(cwd, id))) throw resumeError('owner-resume-file-lock-cleanup-pending');
      require('./forge-unit-controller').archiveOwnerInterruptionWitnesses(cwd, id);
      fs.unlinkSync(f);
    }
    refreshLegacyAlias(cwd);
  }), guard);
}

function bumpHeartbeat(cwd, id, ts) {
  return update(cwd, id, { last_heartbeat: ts || Date.now() });
}

function cleanupStale(cwd, thresholdMs) {
  const threshold = thresholdMs || STALE_THRESHOLD_MS;
  const now = Date.now();
  const removed = [];
  for (const r of listAll(cwd)) {
    if ((now - (r.last_heartbeat || 0)) > threshold) {
      try { remove(cwd, r.id); }
      catch (error) {
        if (['owner-interruption-reentry-pending', 'owner-resume-file-lock-cleanup-pending'].includes(error.code)) continue;
        throw error;
      }
      removed.push(r.id);
    }
  }
  return removed;
}

// ── Legacy alias (auto-mode.json mirror of oldest active) ───────────────────
function legacyAliasProjection(oldest) {
  let mirror;
  if (oldest) {
    mirror = {
      active: true,
      started_at: oldest.started_at,
      last_heartbeat: oldest.last_heartbeat,
      worker: oldest.worker,
      worker_started: oldest.worker_started,
      // Mirror the slice axis alongside worker/worker_started (S01/T02): the
      // hook's legacy fallback reads THIS file when no run resolves by
      // session_id, so an alias without the axis makes that path re-emit a
      // slice-less context — the exact hole the axis exists to close.
      // `oldest` comes from listActive → withAddressDefaults, so the field is
      // always present as null rather than undefined.
      worker_slice: oldest.worker_slice === undefined ? null : oldest.worker_slice,
    };
  } else {
    mirror = { active: false };
  }
  return mirror;
}

function refreshLegacyAlias(...args) {
  return require('./forge-owner-transport-window').withMutation(args[0], () => refreshLegacyAliasInsideOwnerWindow(...args));
}
function refreshLegacyAliasInsideOwnerWindow(cwd) {
  // Best-effort mirror: silently no-op without .gsd/ rather than manufacture it.
  // Unlike ensureRunsDir this must never throw — remove()/cleanupStale() call it
  // from paths that must not hard-fail (skills chain these with `|| true`).
  if (!fs.existsSync(path.join(cwd, '.gsd'))) return;
  const aliasPath = path.join(cwd, '.gsd', 'forge', ALIAS_FILE);
  const oldest = oldestActive(cwd);
  const mirror = legacyAliasProjection(oldest);
  try {
    fs.mkdirSync(path.dirname(aliasPath), { recursive: true });
    writeAtomic(aliasPath, mirror);
  } catch { /* alias is best-effort */ }
}

// ── Migration ───────────────────────────────────────────────────────────────
// Detect a pre-M004 STATE.md and migrate to M###-STATE.md + dashboard regen.
// Idempotent: if STATE.md already has the AUTO-GENERATED marker, no-op.
function migrateLegacyState(...args) {
  return require('./forge-owner-transport-window').withMutation(args[0], () => migrateLegacyStateInsideOwnerWindow(...args));
}
function migrateLegacyStateInsideOwnerWindow(cwd) {
  const statePath = path.join(cwd, '.gsd', 'STATE.md');
  if (!fs.existsSync(statePath)) return { migrated: false, reason: 'no STATE.md' };

  const raw = fs.readFileSync(statePath, 'utf8');
  if (raw.startsWith('<!-- AUTO-GENERATED')) {
    return { migrated: false, reason: 'already dashboard' };
  }

  // Parse legacy fields
  const m = raw.match(/\*\*Active Milestone:\*\*\s*([^\n]+)/i);
  if (!m) return { migrated: false, reason: 'no Active Milestone field' };

  const milestoneText = m[1].trim();
  const token = milestoneText.split(/\s/)[0];
  if (!token || !ids.isValid(token) || ids.entityKind(token) !== 'milestone') {
    return { migrated: false, reason: 'no active milestone in legacy STATE' };
  }
  const milestoneId = token;

  const milestoneDir = path.join(cwd, '.gsd', 'milestones', milestoneId);
  if (!fs.existsSync(milestoneDir)) {
    return { migrated: false, reason: `milestone dir ${milestoneId} not found` };
  }

  // Extract optional fields
  const slice = (raw.match(/\*\*Active Slice:\*\*\s*([^\n]+)/i)   || [, '—'])[1].trim();
  const task  = (raw.match(/\*\*Active Task:\*\*\s*([^\n]+)/i)    || [, '—'])[1].trim();
  const phase = (raw.match(/\*\*Phase:\*\*\s*([^\n]+)/i)          || [, 'idle'])[1].trim();
  const auto  = (raw.match(/\*\*Auto-mode:\*\*\s*([^\n]+)/i)      || [, 'off'])[1].trim();
  const nextActMatch = raw.match(/## Next Action\s*\n([\s\S]*?)(?=\n##|\n---|\n\*\*|$)/i);
  const nextAction = nextActMatch ? nextActMatch[1].trim() : '(see legacy STATE.md backup)';

  // Write per-milestone state
  const nowIso = new Date().toISOString();
  const perMilestonePath = path.join(milestoneDir, `${milestoneId}-STATE.md`);
  const content = `---
milestone: ${milestoneId}
kind: milestone
created: ${nowIso}
last_updated: ${nowIso}
isolation_mode: shared
---

# ${milestoneId} State

**Active Slice:** ${slice}
**Active Task:** ${task}
**Phase:** ${phase}
**Auto-mode:** ${auto}
**Next Action:** ${nextAction}

## Notes (migrated from legacy STATE.md)

Run record migrated by forge-runs.js on ${nowIso}. Legacy single-run STATE.md was overwritten as dashboard.
`;
  fs.writeFileSync(perMilestonePath, content, 'utf8');
  return { migrated: true, milestoneId, perMilestonePath };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

// Explicit resume is a different operation from an ordinary targeted update.
// Its flags are trusted-caller attestations, like claim-recovery's flags; they
// are not OS observations and cannot be inferred from inactive/age/imported JSON.
function resumeError(reason) { return Object.assign(new Error(reason), { code: reason }); }
function resumeDigest(bytes) { return require('crypto').createHash('sha256').update(bytes).digest('hex'); }
const stoppedOwnerLockAuthorities = new WeakMap();
const STOPPED_OWNER_LOCK_UPDATE = Symbol('stopped owner lock update');
function pendingOwnerFileLockCleanup(record) {
  const row = Array.isArray(record?.owner_resume_history) ? record.owner_resume_history.at(-1) : null;
  return row && Object.hasOwn(row, 'file_lock_cleanup') ? row : null;
}
function ownerLockCleanupOperation(id, row, locks) {
  return resumeDigest(JSON.stringify([id, row.previous_record_sha256, row.previous_session_sha256,
    row.current_session_sha256, row.previous_host_runtime, row.current_host_runtime, row.at, locks]));
}
function ownerFileLockCleanupView(record, row) {
  const pattern = /^[a-f0-9]{64}$/;
  const cleanup = row?.file_lock_cleanup;
  if (!row || row.kind !== 'stopped-owner-transfer' || row.mechanism !== 'trusted-caller-attestation-v1'
      || row.previous_owner_stopped_attested !== true || row.workspace_quiescent_attested !== true
      || row.current_host_runtime !== record.host_runtime || row.current_session_sha256 !== resumeDigest(record.session_id)
      || !pattern.test(row.previous_record_sha256) || !pattern.test(row.previous_session_sha256)
      || row.previous_session_sha256 === row.current_session_sha256
      || !cleanup || !Array.isArray(cleanup.locks) || !cleanup.locks.length
      || cleanup.locks.some(item => !item || Object.keys(item).sort().join(',') !== 'canonical,name,sha256'
        || !/^v2-[a-f0-9]{64}\.json$/.test(item.name) || !pattern.test(item.sha256)
        || typeof item.canonical !== 'string' || !item.canonical || item.canonical.length > 4096)
      || new Set(cleanup.locks.map(item => item.name)).size !== cleanup.locks.length
      || cleanup.operation !== ownerLockCleanupOperation(record.id, row, cleanup.locks)) {
    throw resumeError('owner-resume-file-lock-cleanup-invalid');
  }
  return Object.freeze({ runId: record.id, previousSessionSha256: row.previous_session_sha256, operation: cleanup.operation,
    locks: Object.freeze(cleanup.locks.map(item => Object.freeze({ ...item }))) });
}
function assertStoppedOwnerTransferLockAuthority(cwd, handle, phase) {
  const held = stoppedOwnerLockAuthorities.get(handle);
  if (!held || held.cwd !== registryKey(cwd) || !['before', 'after'].includes(phase) || !held[phase]
      || !lock.assertOwned(registryGuards.get(held.guard)?.handle)) throw resumeError('owner-resume-file-lock-authority-required');
  const observed = observedResumeOwner(held.options);
  if (observed.sessionId !== held.observed.sessionId || observed.hostRuntime !== held.observed.hostRuntime
      || observed.source !== held.observed.source) throw resumeError('owner-session-unavailable');
  const current = resumeRecord(cwd, held.view.runId);
  if (current.sha256 !== held[phase]) throw resumeError('owner-resume-snapshot-changed');
  return held.view;
}
function resumeRecord(cwd, id) {
  if (typeof id !== 'string' || !ids.isValid(id)) throw resumeError('owner-resume-id-invalid');
  for (const relative of ['.gsd','.gsd/forge','.gsd/forge/runs']) {
    const stat = fs.lstatSync(path.join(cwd,relative));
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw resumeError('owner-resume-registry-unknown');
  }
  const census = boundedCensus(cwd);
  if (census.unparseable.length || census.parsed.filter(row => row.id === id).length !== 1) throw resumeError('owner-resume-registry-unknown');
  const file = runFile(cwd, id);
  const read = require('./forge-autonomy-sources').readBoundedStableFile(file, 65536, { expectedReal: fs.realpathSync.native(file) });
  if (read.error) throw resumeError('owner-resume-record-unknown');
  let record; try { record = JSON.parse(read.buffer.toString('utf8')); } catch { throw resumeError('owner-resume-record-unknown'); }
  if (record.id !== id || !['milestone','task'].includes(record.kind)) throw resumeError('owner-resume-record-unknown');
  return { record, sha256: resumeDigest(read.buffer), bytes: read.buffer };
}
function ensureStepRun(cwd, id, hostRuntime) {
  const kind = require('./forge-ids').entityKind(id);
  if (!['milestone', 'task'].includes(kind)) throw new Error('step-run-id-invalid');
  const actor = observeHostSession(hostRuntime, process.env.FORGE_CLAUDE_OWNER_SESSION_ID);
  if (!actor) throw new Error('owner-session-unavailable');
  const existing = get(cwd, id);
  if (existing) {
    if (existing.task_retirement) throw new Error('run-retired');
    if (existing.host_runtime !== actor.hostRuntime || existing.session_id !== actor.sessionId)
      throw new Error('step-run-owner-mismatch');
    if (pendingOwnerFileLockCleanup(existing)) throw resumeError('owner-resume-file-lock-cleanup-pending');
    return existing;
  }
  return add(cwd, { id, kind, session_id: actor.sessionId, host_runtime: actor.hostRuntime,
    owner_session_source: actor.source, cwd, root: cwd, isolation_mode: 'shared' });
}
function observedResumeOwner(options) {
  const observed = observeHostSession(options.hostRuntime, options.expectedSession);
  if (!observed || options.expectedSession !== undefined && observed.sessionId !== options.expectedSession) throw resumeError('owner-session-unavailable');
  return observed;
}
function knownResumeBinding(record) {
  return typeof record.active === 'boolean' && typeof record.session_id === 'string' && record.session_id.trim() !== ''
    && (record.host_runtime === 'codex' && record.session_id.length <= 1024 && !/[\r\n\0]/.test(record.session_id)
      && ['CODEX_THREAD_ID','CODEX_SESSION_ID'].includes(record.owner_session_source)
      || record.host_runtime === 'claude' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(record.session_id)
      && record.owner_session_source === 'claude-sessionstart-env-v1');
}
// A record registered without any host binding (no host_runtime and no
// owner_session_source at all, e.g. `--add` without --observed-owner or an older
// version). It is never adopted implicitly: only an explicit adoption request with
// both caller attestations binds it to the observed owner, preserving every claim.
function unboundResumeRecord(record) {
  return record?.kind === 'milestone' && !Object.hasOwn(record, 'host_runtime')
    && !Object.hasOwn(record, 'owner_session_source') && typeof record.active === 'boolean'
    && typeof record.session_id === 'string' && record.session_id.trim() !== ''
    && (!Object.hasOwn(record, 'owner_resume_history')
      || Array.isArray(record.owner_resume_history) && record.owner_resume_history.length === 0);
}
function inspectOwnerResume(cwd, id, options = {}) {
  const observed = observedResumeOwner(options), current = resumeRecord(cwd, id), record = current.record;
  if (!knownResumeBinding(record)) {
    if (options.adoptUnboundBinding !== true || !unboundResumeRecord(record)) throw resumeError('owner-resume-binding-unknown');
    return { status: 'unbound-adoption', record_sha256: current.sha256, current_host: observed.hostRuntime,
      previous_host: null, previous_session_sha256: resumeDigest(record.session_id),
      required_attestations: ['owner-stopped','workspace-quiescent'], attestation_is_os_proof: false };
  }
  const same = record.session_id === observed.sessionId && record.host_runtime === observed.hostRuntime;
  const cleanup = pendingOwnerFileLockCleanup(record);
  if (cleanup) {
    if (same && record.owner_session_source !== observed.source) throw resumeError('owner-resume-file-lock-cleanup-pending');
    ownerFileLockCleanupView(record, cleanup);
  }
  return { status: same ? cleanup ? 'same-owner-file-lock-cleanup-required' : record.active === true ? 'same-owner-active' : 'same-owner-inactive' : 'transfer-required',
    record_sha256: current.sha256, current_host: observed.hostRuntime,
    previous_host: record.host_runtime, previous_session_sha256: resumeDigest(record.session_id),
    ...(cleanup ? { file_lock_cleanup_pending: true } : {}),
    required_attestations: same ? record.active === true && !cleanup ? [] : ['workspace-quiescent'] : ['owner-stopped','workspace-quiescent'],
    attestation_is_os_proof: false };
}
function assertResumeQuiescence(cwd, record, nextHost, noLeases, partialOptions, admittedLocks) {
  const controller = require('./forge-unit-controller');
  if (controller.pendingOwnerInterruptions(cwd).length) throw resumeError('owner-interruption-pending');
  const repairScope = partialOptions?.deliveryRepair
    ? require('./forge-completion-delivery-recovery').inspectRetainedClaimResume(cwd,record,partialOptions.deliveryRepair)
    : partialOptions?.attemptRecovery ? require('./forge-protected-owner-activity').inspectAttemptResume(cwd, record, partialOptions.attemptRecovery) : null;
  const empty = directory => {
    let handle;
    try { const stat = fs.lstatSync(directory); if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      handle = fs.opendirSync(directory);
      for (let entry; (entry = handle.readSync()) !== null;) if (!admittedLocks?.has(entry.name)) return false;
      return true;
    } catch (error) { return error.code === 'ENOENT' && !handle; }
    finally { if (handle) handle.closeSync(); }
  };
  if (!noLeases(repairScope)) throw resumeError('owner-resume-lease-present');
  const transactions = controller.transactionDir(cwd);
  try {
    const stat = fs.lstatSync(transactions);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw resumeError('owner-resume-transactions-unknown');
    for (const name of fs.readdirSync(transactions)) {
      const entry = fs.lstatSync(path.join(transactions,name));
      if (!name.endsWith('.json') || !entry.isFile() || entry.isSymbolicLink()) throw resumeError('owner-resume-transactions-unknown');
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (controller.pendingTransactions(cwd).length) throw resumeError('owner-resume-transaction-pending');
  const heldClaim = require('./forge-write-claim').isHeld(record.write_claim);
  if (heldClaim) {
    if (!partialOptions) {
      try {
        require('./forge-write-claim').validateHeldClaim(record.write_claim);
        if (!record.write_claim.paths.length || !/^execute-task\/T\d+(?:\.\d+)?$/.test(record.write_claim.unit || '')) throw Error('invalid');
      } catch { throw resumeError('owner-resume-claim-held'); }
    }
    else if (partialOptions.deliveryRepair || partialOptions.attemptRecovery) { if(!repairScope)throw resumeError('owner-resume-claim-held'); }
    else controller.inspectPausedAttempt(cwd, record, partialOptions);
  }
  if (record.worker || record.worker_started) throw resumeError('owner-resume-worker-unreconciled');
  // Legacy file locks and unreadable/debris entries cannot prove quiescence.
  if (!empty(path.join(cwd, '.gsd/forge/file-locks'))) throw resumeError('owner-resume-file-lock-present');
  if (record.kind !== 'milestone') throw resumeError('owner-resume-boundary-required');
  const eventsFile = controller.eventsFile(cwd, record.id);
  const eventBytes = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : Buffer.alloc(0);
  const intervals = require('./forge-phase-cost').analyzeEventIntervals(eventBytes);
  if (intervals.open.some(row=>!repairScope || row.begin_key!==repairScope.begin_key || row.unit!==repairScope.unit || row.milestone!==record.id || row.host!==(repairScope.kind === 'attempt-recovery' ? repairScope.host_runtime : nextHost))
      || intervals.ambiguous.length || intervals.milestones.some(id => id !== record.id)) throw resumeError('owner-resume-history-unreconciled');
  if (repairScope) {
    if (repairScope.kind === 'attempt-recovery') {
      const begin = controller.lookupRecord(cwd, 'transaction', repairScope.begin_key);
      if (!begin || begin.phase !== 'committed' || begin.action !== 'begin'
          || !controller.incompleteUnits(cwd, record.id).some(row => row.idempotency_key === repairScope.begin_key)
          || !noLeases(repairScope)) throw resumeError('owner-resume-boundary-required');
      return { unit: repairScope.unit, attempt_recovery: repairScope };
    }
    const original=controller.verifyCommittedCompletionBoundary(cwd,repairScope.original_completion_key);
    if(original.unit!==repairScope.unit || original.milestone!==record.id || !noLeases(repairScope)) throw resumeError('owner-resume-boundary-required');
    return {...original,delivery_repair:repairScope};
  }
  const events = controller.readEvents(eventsFile);
  const terminal = events.filter(event => ['complete','pause','fail','expired-safe'].includes(event.action)).at(-1);
  if (!terminal) throw resumeError('owner-resume-boundary-required');
  const handoff = controller.handoff(cwd, { unit: terminal.unit, next_host_runtime: nextHost });
  if (!handoff.ok || handoff.milestone !== record.id) throw resumeError('owner-resume-boundary-required');
  if (heldClaim && !partialOptions) {
    try {
      const boundary=controller.readJson(controller.boundaryFile(cwd,record.write_claim.unit));
      if (!boundary || boundary.milestone!==record.id) throw Error('foreign');
      if (boundary.kind==='expired-safe') {
        if (controller.verifyInterruptedClaimBoundary(cwd,boundary.idempotency_key,record.write_claim).milestone!==record.id) throw Error('foreign');
      }
      else controller.verifyCommittedCompletionBoundary(cwd,boundary.idempotency_key,record.write_claim);
    } catch { throw resumeError('owner-resume-claim-held'); }
  }
  if (!noLeases()) throw resumeError('owner-resume-lease-present');
  return { unit: handoff.unit, result_checksum: handoff.result_checksum, committed_at: handoff.committed_at };
}
// Administrative interruption is deliberately separate from resumeOwner and
// receipt-backed partial recovery. The actor does not acquire an old token.
const ownerInterruptionAuthorities = new WeakMap();
function assertOwnerInterruptionAuthority(handle, cwd, unit) {
  const held = ownerInterruptionAuthorities.get(handle);
  if (!held || held.cwd !== fs.realpathSync.native(cwd)) throw resumeError('owner-interruption-authority-required');
  held.assertCurrent();
  if (unit === undefined) return { record: held.record, actor: held.actor, expectedRecordSha256: held.sha256,
    ...(held.startedSidecar ? { registryLockEffects: require('./forge-unit-controller').interruptionLockEffects(cwd, held.registryLock, 'runs-ownership') } : {}) };
  const target = held.basis?.targets.find(row => row.unit === unit);
  if (!target) throw resumeError('owner-interruption-scope-mismatch');
  return JSON.parse(JSON.stringify(target));
}
function bindOwnerInterruptionAuthority(handle, cwd, basis) {
  const held = ownerInterruptionAuthorities.get(handle);
  assertOwnerInterruptionAuthority(handle, cwd);
  if (held.basis || basis.run_before_sha256 !== held.sha256 || basis.milestone !== held.record.id) throw resumeError('owner-interruption-scope-mismatch');
  held.basis = JSON.parse(JSON.stringify(basis));
}
function interruptedOwnerSize(record, patch) {
  // Match updateWith/get's exact normalization and writeAtomic's JSON format,
  // including additive read defaults materialized by the eventual write.
  return Buffer.byteLength(JSON.stringify(Object.assign({}, withAddressDefaults(record), normalizeMetadataPatch(patch)), null, 2));
}
function interruptedOwnerPatch(record, actor, snapshotSha256, interruption, questions, clock, basis) {
  const evidence = { kind: 'interrupted-owner-transfer', at: clock.at,
    previous_record_sha256: snapshotSha256, previous_session_sha256: resumeDigest(record.session_id),
    previous_host_runtime: record.host_runtime, current_session_sha256: resumeDigest(actor.sessionId),
    current_host_runtime: actor.hostRuntime, mechanism: basis.safety?.[0]?.started_sidecar_attempt
      ? 'live-sidecar-custody-v1' : 'trusted-caller-attestation-v1',
    os_process_death_proven: false, artifacts_accepted: false, ...interruption };
  return { evidence, patch: { session_id: actor.sessionId, host_runtime: actor.hostRuntime, owner_session_source: actor.source,
    active: true, last_heartbeat: clock.last_heartbeat, worker: null, worker_started: null, worker_slice: null,
    pending_questions: questions, owner_resume_history: (record.owner_resume_history || []).concat(evidence) } };
}
function assertOwnerInterruptionCapacity(handle, cwd, basis) {
  const held = ownerInterruptionAuthorities.get(handle);
  assertOwnerInterruptionAuthority(handle, cwd);
  if (!held.basis || basis.operation_id !== held.basis.operation_id) throw resumeError('owner-interruption-scope-mismatch');
  const controller = require('./forge-unit-controller'), questions = controller.ownerInterruptionQuestions(basis);
  // Every unknown terminal/manifest hash is lowercase hexadecimal of exactly64
  // bytes in the final JSON. All other bytes and the clock are already fixed.
  const preview = { operation_id: basis.operation_id, milestone: basis.milestone, manifest_sha256: '0'.repeat(64),
    terminals: basis.targets.map(target => ({ key: target.terminal_key, sha256: '0'.repeat(64) })) };
  const planned = interruptedOwnerPatch(held.record, held.actor, held.sha256, preview, questions, held.transferClock, basis);
  const bytes = interruptedOwnerSize(held.record, planned.patch);
  if (bytes > 65536) throw resumeError('owner-resume-history-limit');
  held.capacity = { bytes, questions_sha256: controller.ownerInterruptionIdentity(basis.milestone, held.sha256, questions) };
}

function typedInterruptionClock(terminalCreatedAt) {
  const last_heartbeat = Date.parse(terminalCreatedAt);
  if (!Number.isSafeInteger(last_heartbeat) || new Date(last_heartbeat).toISOString() !== terminalCreatedAt) {
    throw resumeError('owner-interruption-clock-invalid');
  }
  return { at: terminalCreatedAt, last_heartbeat };
}

function typedRegistryImages(cwd, record, patch) {
  const next = Object.assign({}, withAddressDefaults(record), normalizeMetadataPatch(patch));
  assertRetiredTransition(record, next);
  const listed = listAll(cwd);
  if (listed.filter(row => row.id === record.id).length !== 1) throw resumeError('owner-resume-registry-unknown');
  const oldest = oldestActiveRecord(listed.map(row => row.id === record.id ? next : row));
  return { next, runFile: runFile(cwd, record.id), aliasFile: path.join(cwd, '.gsd', 'forge', ALIAS_FILE),
    runBytes: JSON.stringify(next, null, 2), aliasBytes: JSON.stringify(legacyAliasProjection(oldest), null, 2) };
}

function inspectCommittedSidecarTransfer(cwd, id, { prior, originalBytes, plan, actor }) {
  if (!Buffer.isBuffer(originalBytes) || originalBytes.length > 65536 || resumeDigest(originalBytes) !== plan.run_before_sha256) {
    throw resumeError('owner-interruption-lineage-invalid');
  }
  const before = JSON.parse(originalBytes), current = resumeRecord(cwd, id);
  if (before.id !== id || !knownResumeBinding(before) || !knownResumeBinding(current.record)
    || current.record.session_id !== actor.sessionId || current.record.host_runtime !== actor.hostRuntime
    || current.record.owner_session_source !== actor.source || prior.operation_id !== plan.operation_id) {
    throw resumeError('owner-interruption-actor-mismatch');
  }
  const controller = require('./forge-unit-controller'), basis = controller.verifyOwnerInterruption(cwd, prior);
  const interruption = { operation_id: prior.operation_id, milestone: prior.milestone,
    manifest_sha256: prior.manifest_sha256, terminals: prior.terminals };
  const clock = typedInterruptionClock(plan.terminal_created_at);
  const { patch } = interruptedOwnerPatch(before, actor, plan.run_before_sha256, interruption,
    controller.ownerInterruptionQuestions(basis), clock, basis);
  const images = typedRegistryImages(cwd, before, patch);
  const afterSha = resumeDigest(images.runBytes);
  if (current.sha256 !== afterSha) throw resumeError('owner-interruption-lineage-invalid');
  const effect = (file, sha256, required) => ({ path: path.relative(cwd, file).split(path.sep).join('/'), sha256, required });
  return { before, beforeSha: plan.run_before_sha256, afterSha,
    aliasFile: images.aliasFile, aliasBytes: images.aliasBytes,
    effects: [effect(images.runFile, afterSha, true), effect(images.aliasFile, resumeDigest(images.aliasBytes), false)] };
}

function readSettledSidecarTransfer(cwd, id, options, guard) {
  require('./forge-artifact-reconciliation').lock.assertGuard(cwd, guard);
  const actor = observedResumeOwner(options), { record } = resumeRecord(cwd, id);
  const prior = record.owner_resume_history?.find(row => row.kind === 'interrupted-owner-transfer'
    && row.previous_record_sha256 === options.expectedRecordSha256);
  const controller = require('./forge-unit-controller');
  if (!prior || !knownResumeBinding(record) || record.kind !== 'milestone' || record.session_id !== actor.sessionId
    || record.host_runtime !== actor.hostRuntime || record.owner_session_source !== actor.source
    || prior.operation_id !== controller.ownerInterruptionIdentity(id, options.expectedRecordSha256, options.lineage)) {
    throw resumeError('owner-interruption-lineage-invalid');
  }
  controller.verifyOwnerInterruption(cwd, prior);
  const { aliasFile, aliasBytes } = typedRegistryImages(cwd, record, {});
  const alias = require('./forge-autonomy-sources').readBoundedStableFile(aliasFile, 4096);
  if (alias.error || alias.stat.nlink !== 1 || !alias.buffer.equals(Buffer.from(aliasBytes))) {
    throw resumeError('owner-interruption-registry-alias-unproved');
  }
  return { status: 'already-settled', record: withAddressDefaults(record), interruption: prior };
}

function settleInterruptedOwner(cwd, id, options = {}) {
  const actor = observedResumeOwner(options);
  if (!/^[a-f0-9]{64}$/.test(options.expectedRecordSha256 || '')) throw resumeError('owner-resume-snapshot-required');
  if (options.startedSidecarObservation === undefined && (typeof options.inspectInterruption !== 'function'
    || typeof options.processProbe !== 'function' || typeof options.reconcileRoots !== 'function'
    || typeof options.attestOwnerInterruption !== 'function')) throw resumeError('owner-interruption-inspector-required');
  const publicationMutex = options.startedSidecarObservation && require('./forge-interrupted-sidecar-recovery')
    .publicationMutexAuthority(options.startedSidecarObservation, cwd);
  return require('./forge-unit-controller').withOwnerBoundary(cwd, boundaryGuard => withRegistryFence(cwd, registryGuard => {
    const controller = require('./forge-unit-controller'), snapshot = resumeRecord(cwd, id), record = snapshot.record;
    if (!knownResumeBinding(record) || record.kind !== 'milestone') throw resumeError('owner-resume-binding-unknown');
    if (pendingOwnerFileLockCleanup(record)) throw resumeError('owner-resume-file-lock-cleanup-pending');
    const historical = record.owner_resume_history || [];
    if (!Array.isArray(historical)) throw resumeError('owner-resume-history-unknown');
    const previous = historical.find(row => row.kind === 'interrupted-owner-transfer'
      && row.previous_record_sha256 === options.expectedRecordSha256);
    if (previous) {
      if (record.session_id !== actor.sessionId || record.host_runtime !== actor.hostRuntime) throw resumeError('owner-interruption-actor-mismatch');
      const identity = controller.ownerInterruptionIdentity(id, options.expectedRecordSha256, options.lineage);
      if (identity !== previous.operation_id) throw resumeError('owner-interruption-lineage-invalid');
      controller.verifyOwnerInterruption(cwd, previous);
      return { status: 'already-settled', record: get(cwd, id), interruption: previous };
    }
    if (snapshot.sha256 !== options.expectedRecordSha256) throw resumeError('owner-resume-snapshot-changed');
    if (record.host_runtime !== actor.hostRuntime) throw resumeError('owner-interruption-cross-host-unsupported');
    const handle = Object.freeze({});
    const assertCurrent = () => {
      const fenced = registryGuards.get(registryGuard);
      if (!fenced || !lock.assertOwned(fenced.handle)) throw resumeError('owner-interruption-fence-lost');
      const current = observedResumeOwner(options);
      if (current.sessionId !== actor.sessionId || current.hostRuntime !== actor.hostRuntime || current.source !== actor.source) throw resumeError('owner-session-unavailable');
      if (resumeRecord(cwd, id).sha256 !== snapshot.sha256) throw resumeError('owner-resume-snapshot-changed');
    };
    ownerInterruptionAuthorities.set(handle, { cwd: fs.realpathSync.native(cwd), record, actor, sha256: snapshot.sha256, assertCurrent,
      startedSidecar: options.startedSidecarObservation !== undefined, registryLock: registryGuards.get(registryGuard).handle,
      transferClock: { at: new Date().toISOString(), last_heartbeat: Date.now() } });
    try {
      const interruption = controller.settleInterruptedLineage(cwd, handle, options);
      assertCurrent();
      if (!boundaryGuard.noLeases()) throw resumeError('owner-resume-lease-present');
      const held = ownerInterruptionAuthorities.get(handle), basis = controller.verifyOwnerInterruption(cwd, { ...interruption, previous_record_sha256: snapshot.sha256 });
      const questions = controller.ownerInterruptionQuestions(basis);
      const observation = options.startedSidecarObservation;
      const plan = publicationMutex && require('./forge-interrupted-sidecar-recovery').assertPublicationPin(observation, cwd);
      const clock = plan ? typedInterruptionClock(plan.terminal_created_at) : held.transferClock;
      const { evidence, patch } = interruptedOwnerPatch(record, actor, snapshot.sha256, interruption, questions, clock, basis);
      if (!held.capacity || held.capacity.questions_sha256 !== controller.ownerInterruptionIdentity(id, snapshot.sha256, questions)
        || interruptedOwnerSize(record, patch) !== held.capacity.bytes) throw resumeError('owner-interruption-capacity-changed');
      if (basis.safety?.[0]?.started_sidecar_attempt) controller.revalidateStartedSidecarInterruption(cwd, handle, basis, options);
      if (plan) {
        // Every run writer shares the owner publication guard and registry fence.
        // Stage outside protected roots while those same guards cover both writes.
        const images = typedRegistryImages(cwd, record, patch);
        const write = (file, bytes, check) => controller.writeStartedSidecarRegistry(cwd, observation, file, bytes, check);
        write(images.runFile, images.runBytes, assertCurrent);
        const transferredSha = resumeDigest(images.runBytes);
        write(images.aliasFile, images.aliasBytes, () => {
          const current = observedResumeOwner(options);
          if (!lock.assertOwned(registryGuards.get(registryGuard)?.handle) || current.sessionId !== actor.sessionId
            || current.hostRuntime !== actor.hostRuntime || current.source !== actor.source || resumeRecord(cwd, id).sha256 !== transferredSha) {
            throw resumeError('owner-interruption-fence-lost');
          }
        });
        return { status: 'interrupted-and-transferred', record: images.next, interruption: evidence };
      }
      const result = updateWith(cwd, id, () => { assertCurrent(); return patch; }, registryGuard);
      return { status: 'interrupted-and-transferred', record: result.record, interruption: evidence };
    } finally { ownerInterruptionAuthorities.delete(handle); }
  }, undefined, publicationMutex), options);
}

function finishStoppedOwnerLockCleanup(cwd, id, options, observed, boundaryGuard, guard, expectedSha) {
  const snapshot = resumeRecord(cwd, id), current = snapshot.record;
  if (snapshot.sha256 !== expectedSha) throw resumeError('owner-resume-snapshot-changed');
  const row = pendingOwnerFileLockCleanup(current);
  const view = ownerFileLockCleanupView(current, row);
  const admitted = new Set(view.locks.map(item => item.name));
  const handle = Object.freeze({});
  const proof = () => assertStoppedOwnerTransferLockAuthority(cwd, handle, 'after');
  stoppedOwnerLockAuthorities.set(handle, { cwd: registryKey(cwd), guard, options, observed, view, after: expectedSha });
  try {
    proof();
    assertResumeQuiescence(cwd, current, observed.hostRuntime, boundaryGuard.noLeases, null, admitted);
    const filelock = require('./forge-filelock');
    for (let index = 0; index < view.locks.length; index++) {
      const archived = filelock.archiveStoppedOwnerTransferLock(cwd, handle, index);
      if (!archived.ok) throw resumeError('owner-resume-file-lock-present');
    }
    const { file_lock_cleanup: removed, ...completed } = row;
    completed.archived_file_locks = view.locks.map(item => item.sha256);
    return updateWith(cwd, id, record => {
      proof();
      assertResumeQuiescence(cwd, record, observed.hostRuntime, boundaryGuard.noLeases, null);
      return { owner_resume_history: [...current.owner_resume_history.slice(0, -1), completed] };
    }, guard, STOPPED_OWNER_LOCK_UPDATE).record;
  } catch (cause) {
    throw Object.assign(resumeError('owner-resume-file-lock-cleanup-pending'), { cause });
  } finally {
    stoppedOwnerLockAuthorities.delete(handle);
  }
}

function resumeOwner(cwd, id, options = {}) {
  const observed = observedResumeOwner(options);
  if (!/^[a-f0-9]{64}$/.test(options.expectedRecordSha256 || '')) throw resumeError('owner-resume-snapshot-required');
  // Same lock order as canonical begin/terminal publication: controller,
  // registry fence, run lock. Direct registry writers cannot change the snapshot
  // and canonical new begin cannot interleave the final quiescence recheck.
  return require('./forge-unit-controller').withOwnerBoundary(cwd, boundaryGuard => {
    return withRegistryFence(cwd, guard => {
      let snapshot = resumeRecord(cwd, id), current = snapshot.record;
      if (snapshot.sha256 !== options.expectedRecordSha256) throw resumeError('owner-resume-snapshot-changed');
      const adopting = !knownResumeBinding(current);
      if (adopting && (options.adoptUnboundBinding !== true || !unboundResumeRecord(current))) throw resumeError('owner-resume-binding-unknown');
      if (adopting && (options.deliveryRepair || options.attemptRecovery)) throw resumeError('owner-resume-unbound-recovery-conflict');
      // An unbound record never counts as the same owner: its host was never observed.
      const same = !adopting && current.session_id === observed.sessionId && current.host_runtime === observed.hostRuntime;
      if (pendingOwnerFileLockCleanup(current)) {
        if (same && current.owner_session_source !== observed.source || options.deliveryRepair || options.attemptRecovery) {
          throw resumeError('owner-resume-file-lock-cleanup-pending');
        }
        if (!same && options.confirmOwnerStopped !== true) throw resumeError('owner-resume-owner-stop-attestation-required');
        if (options.confirmWorkspaceQuiescent !== true) throw resumeError('owner-resume-workspace-quiescent-attestation-required');
        const finished = finishStoppedOwnerLockCleanup(cwd, id, options, observed, boundaryGuard, guard, snapshot.sha256);
        if (same) return { status: 'transferred', record: finished };
        // Keep the interrupted transfer for audit. The next transfer starts
        // from its completed record while the same fences remain held.
        snapshot = resumeRecord(cwd, id);
        current = snapshot.record;
        if (snapshot.sha256 !== resumeDigest(JSON.stringify(finished, null, 2))) {
          throw resumeError('owner-resume-snapshot-changed');
        }
      }
      if (!same && require('./forge-unit-controller').hasPendingInvokedReentry(cwd, id)) {
        throw resumeError('owner-interruption-reentry-pending');
      }
      if (same && current.active === true && !options.deliveryRepair && !options.attemptRecovery) return { status: 'unchanged', record: get(cwd,id) };
      if (!same && options.confirmOwnerStopped !== true) throw resumeError('owner-resume-owner-stop-attestation-required');
      if (options.confirmWorkspaceQuiescent !== true) throw resumeError('owner-resume-workspace-quiescent-attestation-required');
      const partial = options.deliveryRepair ? { deliveryRepair: options.deliveryRepair } : options.attemptRecovery
        ? { attemptRecovery: options.attemptRecovery } : same && typeof options.inspectAttempt === 'function' ? options : null;
      const plannedLocks = !adopting && !same && !partial
        ? require('./forge-filelock').interruptedSessionLocks(cwd, { runId: id, sessionId: current.session_id, currentSessionId: observed.sessionId })
        : { ok: true, locks: [] };
      if (!plannedLocks.ok) throw resumeError('owner-resume-file-lock-present');
      const admitted = new Set(plannedLocks.locks.map(item => item.name));
      const boundary = assertResumeQuiescence(cwd, current, observed.hostRuntime, boundaryGuard.noLeases, partial, admitted);
      const history = current.owner_resume_history === undefined ? [] : current.owner_resume_history;
      if (!Array.isArray(history)) throw resumeError('owner-resume-history-unknown');
      const evidence = { at: new Date().toISOString(), previous_record_sha256: snapshot.sha256,
        previous_session_sha256: resumeDigest(current.session_id), previous_host_runtime: adopting ? null : current.host_runtime,
        current_session_sha256: resumeDigest(observed.sessionId), current_host_runtime: observed.hostRuntime,
        kind: adopting ? 'unbound-binding-adoption' : same ? 'same-owner-reactivation' : 'stopped-owner-transfer', boundary,
        workspace_quiescent_attested: true, previous_owner_stopped_attested: !same,
        mechanism: 'trusted-caller-attestation-v1', os_process_death_proven: false };
      if (plannedLocks.locks.length) evidence.file_lock_cleanup = {
        locks: plannedLocks.locks, operation: ownerLockCleanupOperation(id, evidence, plannedLocks.locks),
      };
      const patch = { session_id: observed.sessionId, host_runtime: observed.hostRuntime,
        owner_session_source: observed.source, active: true, last_heartbeat: Date.now(), owner_resume_history: [...history, evidence] };
      if (interruptedOwnerSize(current, patch) > 65536) throw resumeError('owner-resume-history-limit');
      if(options.deliveryRepair) require('./forge-completion-delivery-recovery').publishPreparedResumeBaseline(cwd,current,options.deliveryRepair,boundary.delivery_repair);
      const commit = verifyLocks => updateWith(cwd, id, record => {
        // Recheck after acquiring the run lock, preserving all claims, receipts,
        // pending questions and unrelated metadata. No JSON supplies authority.
        if (resumeRecord(cwd,id).sha256 !== snapshot.sha256) throw resumeError('owner-resume-snapshot-changed');
        if (adopting && !unboundResumeRecord(record)) throw resumeError('owner-resume-binding-unknown');
        const live = observedResumeOwner(options);
        if (live.sessionId !== observed.sessionId || live.hostRuntime !== observed.hostRuntime || live.source !== observed.source) throw resumeError('owner-session-unavailable');
        assertResumeQuiescence(cwd, record, observed.hostRuntime, boundaryGuard.noLeases, partial, admitted);
        if (verifyLocks) verifyLocks();
        return patch;
      }, guard, verifyLocks ? STOPPED_OWNER_LOCK_UPDATE : undefined);
      if (!evidence.file_lock_cleanup) {
        return { status: adopting ? 'adopted' : same ? 'reactivated' : 'transferred', record: commit().record };
      }

      // The run image commits the full inventory while every original lock is
      // still in place. No archive is permitted before those exact bytes exist.
      const next = Object.assign({}, withAddressDefaults(current), normalizeMetadataPatch(patch));
      const afterSha = resumeDigest(JSON.stringify(next, null, 2));
      const handle = Object.freeze({}), view = ownerFileLockCleanupView(next, evidence);
      stoppedOwnerLockAuthorities.set(handle, { cwd: registryKey(cwd), guard, options, observed, view, before: snapshot.sha256 });
      try {
        const result = require('./forge-filelock').withStoppedOwnerTransferLocks(cwd, handle, commit);
        if (!result.ok) throw resumeError('owner-resume-file-lock-present');
      } catch (cause) {
        if (resumeRecord(cwd, id).sha256 !== afterSha) throw cause;
        throw Object.assign(resumeError('owner-resume-file-lock-cleanup-pending'), { cause });
      } finally {
        stoppedOwnerLockAuthorities.delete(handle);
      }
      return { status: 'transferred', record: finishStoppedOwnerLockCleanup(cwd, id, options, observed, boundaryGuard, guard, afterSha) };
    });
  });
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { args[key] = next; i++; }
    else { args[key] = true; }
  }
  return args;
}

function cliMain() {
  const args = parseArgs(process.argv.slice(2));
  const cwd  = args.cwd || process.cwd();

  if (args.help || (Object.keys(args).length === 0)) {
    process.stdout.write(`forge-runs — registry CRUD

Flags:
  --list                   list all runs (active + inactive)
  --list-active            list only active runs
  --get <id>               get single run record
  --add --id <id> --kind <milestone|task> --session <id> [--account <name>] [--worktrees <json>] [--attached-to <run-id>]
        [--branch <git-branch>] [--root <root>] [--project <path>]          create
                           (address fields are recorded as given — never derived here;
                            see forge-run-address.js --address for resolution)
  --inspect-owner-resume <id> --observed-owner --host-runtime claude|codex
  --resume-owner <id> --observed-owner --host-runtime claude|codex --expected-record-sha256 <sha>
       --confirm-workspace-quiescent [--confirm-owner-stopped]
       [--adopt-unbound-binding]   (inspect/resume an unbound milestone at a safe
                                    boundary; adoption requires both attestations
                                    and leaves unsettled attempts and leases intact)
       trusted caller attestations after actual process/receipt/root reconciliation; not OS proof
  --update <id> --json <patch-json>                       update fields
  --remove <id>            delete record
  --bump <id>              bump last_heartbeat to now
  --heartbeat [--run <id>] --worker "<unit>" [--worker-slice <S##>] | --clear
                           one-spawn worker heartbeat (legacy auto-mode.json when --run absent)
  --cleanup-stale [--threshold-ms <n>]   garbage-collect stale records
  --resolve-session <id>   find active run for session_id
  --refresh-legacy-alias   rewrite auto-mode.json mirror
  --migrate-legacy         detect legacy STATE.md, migrate
  --cwd <path>             override working directory
`);
    return;
  }

  try {
    const observedOwner = args['observed-owner'] ? observeHostSession(args['host-runtime'], args['expected-owner-session']) : null;
    if (args['observed-owner'] && (!observedOwner || args.session && args.session !== observedOwner.sessionId)) throw new Error('owner-session-unavailable-or-mismatch');
    if (args['inspect-owner-resume'] || args['resume-owner']) {
      if (!args['observed-owner']) throw resumeError('owner-session-observation-required');
      if (args.json !== undefined) throw resumeError('owner-resume-json-not-authority');
      const allowed = new Set(['inspect-owner-resume','resume-owner','observed-owner','host-runtime','expected-owner-session','expected-record-sha256','confirm-owner-stopped','confirm-workspace-quiescent','adopt-unbound-binding','cwd']);
      if (args['inspect-owner-resume'] && args['resume-owner'] || Object.keys(args).some(key => !allowed.has(key))) throw resumeError('owner-resume-arguments-invalid');
      const options = { hostRuntime: args['host-runtime'], expectedSession: args['expected-owner-session'],
        expectedRecordSha256: args['expected-record-sha256'], confirmOwnerStopped: args['confirm-owner-stopped'] === true,
        confirmWorkspaceQuiescent: args['confirm-workspace-quiescent'] === true, adoptUnboundBinding: args['adopt-unbound-binding'] === true };
      const result = args['inspect-owner-resume'] ? inspectOwnerResume(cwd, args['inspect-owner-resume'], options)
        : resumeOwner(cwd, args['resume-owner'], options);
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else if (args['ensure-step-run']) {
      process.stdout.write(JSON.stringify(ensureStepRun(cwd, args['ensure-step-run'], args['host-runtime'])) + '\n');
    } else if (args['owner-session']) {
      const observed = observeHostSession(args['host-runtime'], args['expected-owner-session']);
      if (!observed) throw new Error('owner-session-unavailable');
      process.stdout.write(observed.sessionId + '\n');
    } else if (args.list) {
      process.stdout.write(JSON.stringify(listAll(cwd), null, 2) + '\n');
    } else if (args['list-active']) {
      process.stdout.write(JSON.stringify(listActive(cwd), null, 2) + '\n');
    } else if (args.get) {
      const r = get(cwd, args.get);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      if (!r) process.exit(1);
    } else if (args.add) {
      let worktrees = [];
      if (args.worktrees !== undefined) {
        if (typeof args.worktrees !== 'string') {
          throw new Error('forge-runs: --worktrees requires a JSON array value');
        }
        try {
          worktrees = JSON.parse(args.worktrees);
        } catch (e) {
          throw new Error(`forge-runs: invalid --worktrees JSON: ${e.message}`);
        }
        if (!Array.isArray(worktrees)) {
          throw new Error('forge-runs: --worktrees must be a JSON array');
        }
      }
      const r = add(cwd, {
        id: args.id,
        kind: args.kind,
        session_id: observedOwner ? observedOwner.sessionId : args.session,
        ...(observedOwner ? { host_runtime: observedOwner.hostRuntime, owner_session_source: observedOwner.source } : {}),
        isolation_mode: args['isolation-mode'] || 'shared',
        task_description: args['task-description'],
        account: (typeof args.account === 'string') ? args.account : (process.env.FORGE_ACCOUNT || null),
        worktrees,
        attached_to: (typeof args['attached-to'] === 'string') ? args['attached-to'] : null,
        // `--branch` with no value parses as boolean true; only a real string is a value.
        branch:  (typeof args.branch  === 'string') ? args.branch  : null,
        root:    (typeof args.root    === 'string') ? args.root    : null,
        project: (typeof args.project === 'string') ? args.project : null,
        cwd,
      });
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    } else if (args.update) {
      const patch = args.json ? JSON.parse(args.json) : {};
      let r;
      if (observedOwner) {
        // This command has an explicit target: check that exact active owner,
        // even when it owns another run. Reactivation/transfer use resumeOwner;
        // implicit hook lookup remains ambiguity-sensitive.
        const changed = updateWith(cwd, args.update, current => {
          if (!matchesSessionOwner(current, observedOwner)) return null;
          return { ...patch, session_id: observedOwner.sessionId, host_runtime: observedOwner.hostRuntime, owner_session_source: observedOwner.source };
        });
        if (!changed.updated) throw new Error('owner-session-binding-unknown-or-mismatch');
        r = changed.record;
      } else r = update(cwd, args.update, patch);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    } else if (args.remove) {
      remove(cwd, args.remove);
      process.stdout.write('ok\n');
    } else if (args.heartbeat !== undefined) {
      // One-spawn worker heartbeat (2026-08-24 diagnosis): the skills used to
      // burn a `node -e Date.now()` spawn plus a --update spawn (and a cat +
      // echo pair on the legacy path) around EVERY dispatch, just to stamp or
      // clear the worker field. Date.now lives here now; the legacy
      // auto-mode.json fallback too, so the skill block is a single line.
      //   --heartbeat --run <id> --worker "unit/id" [--worker-slice S##]  → set
      //   --heartbeat --run <id> --clear                                  → clear
      //   (--run absent/empty → legacy auto-mode.json path)
      const now = Date.now();
      const clearing = args.clear === true;
      const worker = clearing ? null : (typeof args.worker === 'string' ? args.worker : null);
      const workerSlice = clearing ? null
        : (typeof args['worker-slice'] === 'string' && args['worker-slice'] !== 'null' ? args['worker-slice'] : null);
      if (!clearing && !worker) throw new Error('forge-runs: --heartbeat requires --worker "<unit>" or --clear');
      const runId = typeof args.run === 'string' ? args.run : '';
      if (runId) {
        const r = update(cwd, runId, {
          worker, worker_slice: workerSlice,
          worker_started: clearing ? null : now,
          last_heartbeat: now, active: true,
        });
        process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      } else {
        // Legacy single-run path — auto-mode.json is the only carrier.
        const legacyPath = path.join(cwd, '.gsd', 'forge', 'auto-mode.json');
        let startedAt = now;
        try {
          const txt = fs.readFileSync(path.join(cwd, '.gsd', 'forge', 'auto-mode-started.txt'), 'utf8').trim();
          if (/^\d+$/.test(txt)) startedAt = parseInt(txt, 10);
        } catch { /* absent → now */ }
        fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
        fs.writeFileSync(legacyPath, JSON.stringify({
          active: true, started_at: startedAt, last_heartbeat: now,
          worker, worker_slice: workerSlice, worker_started: clearing ? null : now,
        }) + '\n');
        process.stdout.write('ok\n');
      }
    } else if (args.bump) {
      const r = bumpHeartbeat(cwd, args.bump);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    } else if (args['cleanup-stale']) {
      const threshold = args['threshold-ms'] ? parseInt(args['threshold-ms'], 10) : STALE_THRESHOLD_MS;
      const removed = cleanupStale(cwd, threshold);
      process.stdout.write(JSON.stringify({ removed }, null, 2) + '\n');
    } else if (args['resolve-session']) {
      const r = resolveBySessionId(cwd, args['resolve-session']);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      if (!r) process.exit(1);
    } else if (args['refresh-legacy-alias']) {
      refreshLegacyAlias(cwd);
      process.stdout.write('ok\n');
    } else if (args['migrate-legacy']) {
      const result = migrateLegacyState(cwd);
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      process.stderr.write('forge-runs: unknown command. Use --help.\n');
      process.exit(2);
    }
  } catch (e) {
    process.stderr.write(`forge-runs error: ${e.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  listAll, listAllDetailed, boundedCensus, withRegistryFence, listActive, get, validateBatchLocator, validateBatchRetirements,
  add, update, updateWith, remove,
  bumpHeartbeat, cleanupStale,
  inspectOwnerResume, resumeOwner, knownResumeBinding, unboundResumeRecord, settleInterruptedOwner,
  assertOwnerInterruptionAuthority, bindOwnerInterruptionAuthority, assertOwnerInterruptionCapacity,
  assertStoppedOwnerTransferLockAuthority,
  observeHostSession, ensureStepRun, resolveBySessionId, resolveBySessionOwner, bumpOwnedHeartbeat, bumpLegacyOwnedHeartbeat, oldestActive,
  refreshLegacyAlias, migrateLegacyState, oldestActiveRecord, legacyAliasProjection,
  withAddressDefaults,
  runsDir, runFile, writeAtomic, withRunLock, normalizeMetadataPatch, inspectCommittedSidecarTransfer, readSettledSidecarTransfer,
  STALE_THRESHOLD_MS,
  ACTIVE_THRESHOLD_MS,
};

if (require.main === module) cliMain();
