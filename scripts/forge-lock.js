#!/usr/bin/env node
'use strict';

// A short, cross-platform mutex.  It is deliberately not a unit lease.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_RETRIES = 10;
const DEFAULT_BACKOFF_MIN = 100;
const DEFAULT_BACKOFF_MAX = 300;
// Only an error from the initial Windows mkdir is eligible for bounded retry.
// Keep the original Error object and diagnostics untouched.
const initialMkdirRefusals = new WeakSet();
const ownedHandles = new WeakMap();
const publicationAuthorities = new WeakMap();
const publicationHandles = new WeakMap();
const PUBLICATION_MUTEX = 'retained-publication-v1';
const PUBLICATION_TOKEN = `${PUBLICATION_MUTEX}-`;
const PUBLICATION_METADATA_FIELDS = ['name', 'generation', 'owner_token', 'acquired_at', 'renewed_at',
  'ttl_ms', 'holder_pid', 'holder_run_id', 'mutex_protocol'].join(',');
const publicationRole = name => name === 'unit-controller-transactions' ? 'controller'
  : name === 'runs-ownership' ? 'registry'
    : typeof name === 'string' && name.length === 59 && /^unit-lease-[a-f0-9]{48}$/.test(name) ? 'lease' : null;
const publicationPathRole = directory => {
  const name = path.basename(directory);
  return publicationRole(process.platform === 'win32' ? name.toLowerCase().replace(/\.+$/, '') : name);
};
const isPublicationMutex = meta => meta?.mutex_protocol === PUBLICATION_MUTEX
  || typeof meta?.owner_token === 'string' && meta.owner_token.startsWith(PUBLICATION_TOKEN);

function locksDir(cwd, opts = {}) {
  if (opts.processDirectory === undefined) return path.join(cwd, '.gsd', '.locks');
  if (opts.processOwnerOnly !== true || typeof opts.processDirectory !== 'string'
      || !path.isAbsolute(opts.processDirectory)) throw new Error('forge-lock: invalid process directory');
  const directory = path.resolve(opts.processDirectory), stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()
      || (process.platform !== 'win32' && ((stat.mode & 0o077)
        || typeof process.getuid === 'function' && stat.uid !== process.getuid())))
    throw new Error('forge-lock: unsafe process directory');
  // Windows retains the cache caller's existing path policy; POSIX modes do not attest its ACL.
  return directory;
}
function ensureLocksDir(cwd, opts = {}) {
  if (opts.processDirectory !== undefined) { locksDir(cwd, opts); return; }
  const gsd = path.join(cwd, '.gsd');
  if (!fs.existsSync(gsd)) {
    const error = new Error(`forge-lock: ${cwd} has no .gsd/ — refusing to create one (run /forge-init first)`);
    error.code = 'ENOGSD';
    throw error;
  }
  fs.mkdirSync(locksDir(cwd), { recursive: true });
}
function lockPath(cwd, name, opts) {
  const directory = locksDir(cwd, opts), component = validateName(name).replace(/[^\w.-]/g, '_');
  if (opts?.processDirectory !== undefined && (component === '.' || component === '..'))
    throw new Error('forge-lock: invalid process lock name');
  return path.join(directory, component);
}
function metaPath(lockDir) { return path.join(lockDir, 'metadata.json'); }
function markerPath(lockDir, token) { return path.join(lockDir, `owner-${token}`); }
function nowOf(opts) { return opts && typeof opts.now === 'function' ? opts.now() : Date.now(); }
function tokenOf(opts) { return opts && typeof opts.tokenFactory === 'function' ? opts.tokenFactory() : crypto.randomUUID().replace(/-/g, ''); }
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function jitter(min, max) { return min + Math.floor(Math.random() * Math.max(1, max - min)); }
function validateName(name) { if (!name || String(name).length > 160) throw new Error('forge-lock: nome inválido'); return String(name); }
function positive(value, fallback, label) { const n = value === undefined ? fallback : Number(value); if (!Number.isFinite(n) || n <= 0) throw new Error(`forge-lock: ${label} deve ser positivo`); return n; }
function readMetadata(lockDir) { try { return JSON.parse(fs.readFileSync(metaPath(lockDir), 'utf8')); } catch { return null; } }
function lockAge(lockDir, now) { try { return now - fs.statSync(lockDir).mtimeMs; } catch { return null; } }
function writeAtomic(file, value) { const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`; fs.writeFileSync(temp, JSON.stringify(value), 'utf8'); fs.renameSync(temp, file); }
function sameOwner(meta, handle) { return !!meta && meta.owner_token === handle.ownerToken && meta.generation === handle.generation; }
function quarantine(lockDir, suffix) { const target = `${lockDir}.quarantine-${suffix}-${crypto.randomUUID()}`; try { fs.renameSync(lockDir, target); return target; } catch { return null; } }
function removeTree(dir) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 }); return true; } catch { return false; } }

// A stale contender first claims the observed owner marker.  That claim makes an
// old release callback fail before any directory is renamed, avoiding ABA.
function stealIfStale(lockDir, ttlMs, now) {
  const meta = readMetadata(lockDir);
  // At these process-only paths an anonymous age-based move can race a
  // complete publication mutex taking the place of a retiring legacy lock.
  if (isPublicationMutex(meta) || !meta?.owner_token && publicationPathRole(lockDir)) return false;
  const persistedTtl = meta && Number.isFinite(Number(meta.ttl_ms)) ? Number(meta.ttl_ms) : ttlMs;
  const age = meta && Number.isFinite(meta.renewed_at) ? now - meta.renewed_at : lockAge(lockDir, now);
  if (age === null || age <= persistedTtl) return false;
  if (meta && meta.owner_token) {
    try { fs.renameSync(markerPath(lockDir, meta.owner_token), markerPath(lockDir, `${meta.owner_token}.stale`)); }
    catch { return false; }
  }
  const quarantined = quarantine(lockDir, 'stale');
  if (!quarantined) return false;
  removeTree(quarantined);
  return true;
}

// Short process mutexes have a different recovery rule from age-based locks.
// ESRCH is the only automatic death proof; an initializing, reused or inaccessible
// PID remains busy. Claim the exact owner's marker before moving its directory.
function recoverDeadProcess(lockDir) {
  const meta = readMetadata(lockDir);
  if (isPublicationMutex(meta) || !meta || !Number.isSafeInteger(meta.holder_pid) || meta.holder_pid <= 0
      || !/^[A-Za-z0-9._-]{1,160}$/.test(meta.owner_token || '') || !meta.generation) return false;
  try { process.kill(meta.holder_pid, 0); return false; }
  catch (error) { if (error.code !== 'ESRCH') return false; }
  if (!sameOwner(readMetadata(lockDir), { ownerToken: meta.owner_token, generation: meta.generation })) return false;
  const marker = markerPath(lockDir, meta.owner_token);
  try { fs.renameSync(marker, `${marker}.dead-${process.pid}-${crypto.randomUUID()}`); }
  catch { return false; }
  // A failed claimant leaves evidence and fails closed; no age-based fallback.
  if (!sameOwner(readMetadata(lockDir), { ownerToken: meta.owner_token, generation: meta.generation })) return false;
  return !!quarantine(lockDir, 'dead-process');
}

function makeHandle(cwd, name, lockDir, metadata) {
  const handle = { lockDir, metadata, ownerToken: metadata.owner_token, generation: metadata.generation };
  ownedHandles.set(handle, { lockDir, ownerToken: metadata.owner_token, generation: metadata.generation });
  handle.release = () => releaseHandle(handle);
  handle.renew = (opts) => renewHandle(handle, opts);
  return handle;
}
function create(cwd, name, opts) {
  const lockDir = lockPath(cwd, name, opts);
  const now = nowOf(opts);
  const metadata = { name, generation: tokenOf(opts), owner_token: tokenOf(opts), acquired_at: now, renewed_at: now, ttl_ms: positive(opts && opts.ttlMs, DEFAULT_TTL_MS, 'ttl'), holder_pid: (opts && opts.holderPid) || process.pid, holder_run_id: (opts && opts.holderRunId) || null };
  try { fs.mkdirSync(lockDir); }
  catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') initialMkdirRefusals.add(error);
    throw error;
  }
  try { fs.mkdirSync(markerPath(lockDir, metadata.owner_token)); writeAtomic(metaPath(lockDir), metadata); }
  catch (error) { removeTree(lockDir); throw error; }
  return makeHandle(cwd, name, lockDir, metadata);
}

async function acquire(cwd, name, opts) {
  opts = opts || {}; validateName(name);
  if (opts.processDirectory !== undefined && (opts.processOwnerOnly !== true || opts.allowStaleRecovery !== false)) throw new Error('forge-lock: async process directory requires non-recovering process ownership');
  const ttlMs = positive(opts.ttlMs, DEFAULT_TTL_MS, 'ttl');
  const retries = positive(opts.retries, DEFAULT_RETRIES, 'retries');
  const backoffMin = positive(opts.backoffMin, DEFAULT_BACKOFF_MIN, 'backoff');
  const backoffMax = positive(opts.backoffMax, DEFAULT_BACKOFF_MAX, 'backoff');
  const acquisitionBudget = opts.acquisitionBudget;
  if (acquisitionBudget && (!Number.isInteger(acquisitionBudget.remaining_attempts) || acquisitionBudget.remaining_attempts < 0 || !Number.isFinite(acquisitionBudget.deadline_ms))) throw new Error('forge-lock: invalid shared acquisition budget');
  ensureLocksDir(cwd, opts); const dir = lockPath(cwd, name, opts);
  for (let attempt = 0; attempt < retries; attempt++) {
    if (acquisitionBudget) {
      if (acquisitionBudget.remaining_attempts === 0 || Date.now() >= acquisitionBudget.deadline_ms) break;
      acquisitionBudget.remaining_attempts--;
    }
    try { return create(cwd, name, { ...opts, ttlMs }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (opts.allowStaleRecovery !== false && stealIfStale(dir, ttlMs, nowOf(opts))) { attempt--; continue; }
      if (attempt + 1 < retries && (!acquisitionBudget || acquisitionBudget.remaining_attempts > 0)) {
        const wait = acquisitionBudget ? Math.min(jitter(backoffMin, backoffMax), Math.max(0, acquisitionBudget.deadline_ms - Date.now())) : jitter(backoffMin, backoffMax);
        if (wait > 0) await sleep(wait);
      }
    }
  }
  const metadata = readMetadata(dir); const age = lockAge(dir, nowOf(opts));
  const error = new Error(`forge-lock: mutex ocupado para "${name}"`); error.code = 'LOCK_BUSY'; error.metadata = metadata; error.age_ms = age; throw error;
}
function tryAcquireSync(cwd, name, opts) {
  opts = opts || {}; validateName(name); const ttlMs = positive(opts.ttlMs, DEFAULT_TTL_MS, 'ttl');
  try { ensureLocksDir(cwd, opts); } catch (error) { if (error.code === 'ENOGSD') return null; throw error; }
  const dir = lockPath(cwd, name, opts);
  try { return create(cwd, name, { ...opts, ttlMs }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; if (opts.processOwnerOnly ? recoverDeadProcess(dir) : opts.allowStaleRecovery !== false && stealIfStale(dir, ttlMs, nowOf(opts))) { try { return create(cwd, name, { ...opts, ttlMs }); } catch { } } return null; }
}
function acquireProcessSync(cwd, name, opts = {}) {
  return acquireSync(cwd, name, { ...opts, allowStaleRecovery: false, processOwnerOnly: true, holderPid: process.pid });
}
// Synchronous consumers (the state/run registries predate promises) still need
// the same owner-scoped mutex. Atomics.wait is available in Node on every host
// we support and avoids shell-specific sleep helpers.
function acquireSync(cwd, name, opts) {
  opts = opts || {}; validateName(name);
  const retries = positive(opts.retries, DEFAULT_RETRIES, 'retries');
  const ttlMs = positive(opts.ttlMs, DEFAULT_TTL_MS, 'ttl');
  const backoffMin = positive(opts.backoffMin, DEFAULT_BACKOFF_MIN, 'backoff');
  const backoffMax = positive(opts.backoffMax, DEFAULT_BACKOFF_MAX, 'backoff');
  const acquisitionBudget = opts.acquisitionBudget;
  if (acquisitionBudget && (!Number.isInteger(acquisitionBudget.remaining_attempts) || acquisitionBudget.remaining_attempts < 0 || !Number.isFinite(acquisitionBudget.deadline_ms))) throw new Error('forge-lock: invalid shared acquisition budget');
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let lastMkdirRefusal = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (acquisitionBudget) {
      if (acquisitionBudget.remaining_attempts === 0 || Date.now() >= acquisitionBudget.deadline_ms) break;
      acquisitionBudget.remaining_attempts--;
    }
    let handle;
    try {
      handle = tryAcquireSync(cwd, name, { ...opts, ttlMs });
      lastMkdirRefusal = null; // A later ordinary busy result is not the earlier syscall failure.
    } catch (error) {
      if (!initialMkdirRefusals.has(error)) throw error;
      initialMkdirRefusals.delete(error);
      lastMkdirRefusal = error;
    }
    if (handle) return handle;
    if (attempt + 1 < retries && (!acquisitionBudget || acquisitionBudget.remaining_attempts > 0)) {
      const wait = acquisitionBudget ? Math.min(jitter(backoffMin, backoffMax), Math.max(0, acquisitionBudget.deadline_ms - Date.now())) : jitter(backoffMin, backoffMax);
      if (wait > 0) Atomics.wait(sleeper, 0, 0, wait);
    }
  }
  if (lastMkdirRefusal) throw lastMkdirRefusal;
  const error = new Error(`forge-lock: mutex ocupado para "${name}"`);
  error.code = 'LOCK_BUSY';
  throw error;
}

function publicationError(code) { return Object.assign(new Error(`forge-lock: ${code}`), { code }); }
const publicationSha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const publicationIdentity = stat => Object.freeze({ device: String(stat.dev), file: String(stat.ino), birth: String(stat.birthtimeNs) });
const samePublicationIdentity = (a, b) => a.device === b.device && a.file === b.file && a.birth === b.birth;

function publicationDirectory(directory) {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(directory, fs.realpathSync.native(directory))) {
    throw publicationError('publication-mutex-unsafe-directory');
  }
  return stat;
}

function publicationPathExists(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

function assertPublicationRoots(state) {
  for (const [directory, before] of state.directories) {
    if (!samePublicationIdentity(before, publicationIdentity(publicationDirectory(directory)))) {
      throw publicationError('publication-mutex-directory-changed');
    }
  }
}

function assertPublicationAuthority(state) {
  if (state.assertCurrent() !== true) throw publicationError('publication-mutex-authority-required');
  assertPublicationRoots(state);
}

// This is an internal adapter boundary. The live keeper/owner adapter supplies
// assertion, pinning, and an OS-level no-replace directory move. The generic
// lock API/CLI never constructs this capability or routes to it.
function createPublicationMutexAuthority({ owner, escrowDirectory, unitLeaseName, assertCurrent, pin, renameNoReplace } = {}) {
  if (!path.isAbsolute(typeof owner === 'string' ? owner : '') || !path.isAbsolute(typeof escrowDirectory === 'string' ? escrowDirectory : '')
      || typeof unitLeaseName !== 'string' || publicationRole(unitLeaseName) !== 'lease'
      || [assertCurrent, pin, renameNoReplace].some(callback => typeof callback !== 'function' || callback.constructor?.name === 'AsyncFunction')) {
    throw publicationError('publication-mutex-authority-required');
  }
  owner = path.resolve(owner);
  escrowDirectory = path.resolve(escrowDirectory);
  const locks = locksDir(owner), fromOwner = path.relative(owner, escrowDirectory), fromEscrow = path.relative(escrowDirectory, owner);
  const isOutside = relative => relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (!isOutside(fromOwner) || !isOutside(fromEscrow)) throw publicationError('publication-mutex-unsafe-directory');
  const escrow = publicationDirectory(escrowDirectory), lockRoot = publicationDirectory(locks);
  if (escrow.dev !== lockRoot.dev) throw publicationError('publication-mutex-volume-mismatch');
  if (process.platform !== 'win32' && ((escrow.mode & 0o077n) || escrow.uid !== BigInt(process.getuid()))) {
    throw publicationError('publication-mutex-unsafe-directory');
  }
  const state = { owner, escrowDirectory, unitLeaseName, assertCurrent, pin, renameNoReplace, packages: new Map(),
    directories: [[escrowDirectory, publicationIdentity(escrow)], [locks, publicationIdentity(lockRoot)]] };
  assertPublicationAuthority(state);
  const authority = Object.freeze({});
  publicationAuthorities.set(authority, state);
  return authority;
}

function readPublicationMetadata(directory) {
  const file = metaPath(directory);
  try {
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size < 1n || before.size > 4096n) {
      throw publicationError('publication-mutex-metadata-invalid');
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const unchanged = stat => samePublicationIdentity(publicationIdentity(before), publicationIdentity(stat))
      && stat.nlink === 1n && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs && stat.size === before.size;
    try {
      if (!unchanged(fs.fstatSync(fd, { bigint: true }))) throw publicationError('publication-mutex-metadata-invalid');
      const bytes = Buffer.alloc(Number(before.size));
      const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (length !== bytes.length || !unchanged(fs.lstatSync(file, { bigint: true }))) {
        throw publicationError('publication-mutex-metadata-invalid');
      }
      return bytes;
    } finally { fs.closeSync(fd); }
  } catch { throw publicationError('publication-mutex-metadata-invalid'); }
}

function exactPublicationMutex(directory, witness) {
  return publicationPathExists(directory) && samePublicationIdentity(witness.directory, publicationIdentity(publicationDirectory(directory)))
    && exactPublicationLayout(directory, witness.owner_token)
    && publicationSha(readPublicationMetadata(directory)) === witness.metadata_sha256;
}

function stablePublicationDirectory(before, after) {
  return samePublicationIdentity(publicationIdentity(before), publicationIdentity(after))
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function exactPublicationLayout(directory, ownerToken) {
  const marker = `owner-${ownerToken}`, listing = fs.opendirSync(directory, { bufferSize: 3 });
  try {
    const first = listing.readSync()?.name, second = listing.readSync()?.name;
    if (!(first === marker && second === 'metadata.json' || first === 'metadata.json' && second === marker)
        || listing.readSync() !== null) return false;
  } finally { listing.closeSync(); }
  const markerPath = path.join(directory, marker), before = publicationDirectory(markerPath);
  const contents = fs.opendirSync(markerPath, { bufferSize: 1 });
  try { return contents.readSync() === null && stablePublicationDirectory(before, publicationDirectory(markerPath)); }
  finally { contents.closeSync(); }
}

function publicationWitness(owner, role, slot, metadata, bytes, directory) {
  const identity = { protocol: PUBLICATION_MUTEX, owner, role, slot, name: metadata.name, owner_token: metadata.owner_token,
    marker_sha256: publicationSha(`owner-${metadata.owner_token}`), metadata_sha256: publicationSha(bytes), directory };
  return Object.freeze({ ...identity, sha256: publicationSha(JSON.stringify(identity)) });
}

function validPublicationSlot(role, slot) { return !!role && (slot === 1 || role === 'lease' && slot === 2); }

function readPublicationMutexWitness(cwd, name, slot = 1) {
  const role = publicationRole(name);
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !validPublicationSlot(role, slot)) {
    throw publicationError('publication-mutex-witness-invalid');
  }
  const owner = path.resolve(cwd), lockRoot = locksDir(owner), directory = lockPath(owner, name);
  const measuredDirectory = file => {
    try { return publicationDirectory(file); }
    catch { throw publicationError('publication-mutex-layout-invalid'); }
  };
  const rootsBefore = [measuredDirectory(owner), measuredDirectory(lockRoot)];
  if (fs.realpathSync.native(owner) !== owner) throw publicationError('publication-mutex-layout-invalid');
  const rootsUnchanged = () => [owner, lockRoot].every((file, index) =>
    samePublicationIdentity(publicationIdentity(rootsBefore[index]), publicationIdentity(measuredDirectory(file))));
  if (!publicationPathExists(directory)) {
    if (!rootsUnchanged()) throw publicationError('publication-mutex-package-changed');
    return null;
  }
  const before = measuredDirectory(directory), bytes = readPublicationMetadata(directory);
  let metadata;
  try { metadata = JSON.parse(bytes); }
  catch { throw publicationError('publication-mutex-metadata-invalid'); }
  if (!metadata || Object.keys(metadata).join(',') !== PUBLICATION_METADATA_FIELDS || metadata.name !== name
      || metadata.mutex_protocol !== PUBLICATION_MUTEX || !publicationTokenSuffix(metadata.generation)
      || typeof metadata.owner_token !== 'string' || !metadata.owner_token.startsWith(PUBLICATION_TOKEN)
      || !publicationTokenSuffix(metadata.owner_token.slice(PUBLICATION_TOKEN.length))
      || !Number.isSafeInteger(metadata.acquired_at) || metadata.acquired_at < 0 || metadata.renewed_at !== metadata.acquired_at
      || !Number.isFinite(metadata.ttl_ms) || metadata.ttl_ms <= 0 || !Number.isSafeInteger(metadata.holder_pid) || metadata.holder_pid < 1
      || metadata.holder_run_id !== null || !bytes.equals(Buffer.from(JSON.stringify(metadata)))) {
    throw publicationError('publication-mutex-metadata-invalid');
  }
  let layout;
  try { layout = exactPublicationLayout(directory, metadata.owner_token); } catch { layout = false; }
  if (!layout) throw publicationError('publication-mutex-layout-invalid');
  const identity = publicationIdentity(before), after = measuredDirectory(directory);
  if (!rootsUnchanged() || !stablePublicationDirectory(before, after) || !bytes.equals(readPublicationMetadata(directory))) {
    throw publicationError('publication-mutex-package-changed');
  }
  return publicationWitness(owner, role, slot, metadata, bytes, identity);
}

function publicationTokenSuffix(value) { return typeof value === 'string' && value.length === 32 && /^[a-f0-9]{32}$/.test(value); }

function preparePublicationMutex(state, name, role, slot, ttlMs) {
  const prepared = path.join(state.escrowDirectory, `${role}-${slot}.prepared`);
  const archive = path.join(state.escrowDirectory, `${role}-${slot}.retired`);
  if (publicationPathExists(archive)) throw publicationError('publication-mutex-archive-occupied');
  const now = Date.now(), metadata = Object.freeze({ name, generation: tokenOf(), owner_token: PUBLICATION_TOKEN + tokenOf(),
    acquired_at: now, renewed_at: now, ttl_ms: ttlMs, holder_pid: process.pid, holder_run_id: null, mutex_protocol: PUBLICATION_MUTEX });
  const marker = path.basename(markerPath(prepared, metadata.owner_token)), bytes = Buffer.from(JSON.stringify(metadata));
  fs.mkdirSync(prepared, { mode: 0o700 });
  fs.mkdirSync(path.join(prepared, marker), { mode: 0o700 });
  fs.writeFileSync(metaPath(prepared), bytes, { mode: 0o600, flag: 'wx' });
  const witness = publicationWitness(state.owner, role, slot, metadata, bytes, publicationIdentity(publicationDirectory(prepared)));
  const entry = { state, prepared, archive, metadata, witness, retired: false };
  state.packages.set(`${role}-${slot}`, entry);
  return entry;
}

function movePublicationMutex(entry, phase, source, destination) {
  const { state, witness } = entry;
  assertPublicationAuthority(state);
  if (!exactPublicationMutex(source, witness)) throw publicationError('publication-mutex-package-changed');
  // The adapter must compare the source identity and publish without replacing
  // even an empty destination. A check followed by a replacing rename races mkdir.
  if (state.renameNoReplace(Object.freeze({ source, destination, phase, witness })) !== true) {
    throw publicationError('publication-mutex-move-unconfirmed');
  }
  assertPublicationAuthority(state);
  if (!exactPublicationMutex(destination, witness)) throw publicationError('publication-mutex-move-unconfirmed');
}

function acquirePublicationMutexSync(cwd, name, authority, { slot = 1, ttlMs = DEFAULT_TTL_MS } = {}) {
  const state = publicationAuthorities.get(authority), role = publicationRole(name);
  if (!state || path.relative(state.owner, path.resolve(cwd)) || !validPublicationSlot(role, slot)
      || role === 'lease' && name !== state.unitLeaseName) {
    throw publicationError('publication-mutex-authority-required');
  }
  positive(ttlMs, DEFAULT_TTL_MS, 'ttl');
  assertPublicationAuthority(state);
  const directory = lockPath(state.owner, name);
  if (publicationPathExists(directory)) throw publicationError('LOCK_BUSY');
  const entry = state.packages.get(`${role}-${slot}`) || preparePublicationMutex(state, name, role, slot, ttlMs);
  if (entry.retired || publicationPathExists(entry.archive) || entry.metadata.ttl_ms !== ttlMs
      || !exactPublicationMutex(entry.prepared, entry.witness)) {
    throw publicationError('publication-mutex-package-changed');
  }
  assertPublicationAuthority(state);
  if (state.pin(entry.witness) !== entry.witness.sha256) throw publicationError('publication-mutex-pin-unconfirmed');
  try { movePublicationMutex(entry, 'publish', entry.prepared, directory); }
  catch (error) { if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw publicationError('LOCK_BUSY'); throw error; }
  const handle = Object.freeze({ lockDir: directory, metadata: entry.metadata, ownerToken: entry.metadata.owner_token,
    generation: entry.metadata.generation, release: () => retirePublicationMutex(entry, directory),
    renew: () => ({ ok: false, reason: 'owner_mismatch' }) });
  publicationHandles.set(handle, entry);
  return handle;
}

function retirePublicationMutex(entry, directory) {
  try {
    assertPublicationAuthority(entry.state);
    if (publicationPathExists(entry.archive)) {
      if (!exactPublicationMutex(entry.archive, entry.witness) || exactPublicationMutex(directory, entry.witness)) {
        return { ok: false, reason: 'release_failed' };
      }
    } else {
      movePublicationMutex(entry, 'release', directory, entry.archive);
    }
    entry.retired = true;
    return { ok: true, reason: 'released' };
  } catch (error) { return { ok: false, reason: 'release_failed', errno: error.code || null }; }
}

function renewHandle(handle, opts) {
  opts = opts || {}; const meta = readMetadata(handle.lockDir);
  if (isPublicationMutex(meta) || !sameOwner(meta, handle) || !fs.existsSync(markerPath(handle.lockDir, handle.ownerToken))) return { ok: false, reason: 'owner_mismatch' };
  const renewed = { ...meta, renewed_at: nowOf(opts), ttl_ms: positive(opts.ttlMs, meta.ttl_ms || DEFAULT_TTL_MS, 'ttl') };
  try { writeAtomic(metaPath(handle.lockDir), renewed); handle.metadata = renewed; return { ok: true, reason: 'renewed', metadata: renewed }; }
  catch { return { ok: false, reason: 'already_released' }; }
}
function assertOwned(handle) {
  const publication = publicationHandles.get(handle);
  if (publication) {
    try {
      assertPublicationRoots(publication.state);
      return !publication.retired && exactPublicationMutex(handle.lockDir, publication.witness);
    } catch { return false; }
  }
  const meta = readMetadata(handle.lockDir);
  return !isPublicationMutex(meta) && sameOwner(meta, handle) && fs.existsSync(markerPath(handle.lockDir, handle.ownerToken));
}
// A durable archive retains the whole lock. Check its closed layout without
// acquiring, renewing or granting authority over that lock.
function matchesDirectoryLayout(lockDir, ownerToken, files) {
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(ownerToken)) return false;
  const stat = fs.lstatSync(lockDir);
  const physicalParent = fs.realpathSync.native(path.dirname(lockDir));
  const expected = path.join(physicalParent, path.basename(lockDir));
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(expected, fs.realpathSync.native(lockDir))) return false;
  const marker = markerPath(lockDir, ownerToken);
  const names = [path.basename(marker), ...files].sort();
  if (JSON.stringify(fs.readdirSync(lockDir).sort()) !== JSON.stringify(names)) return false;
  const markerStat = fs.lstatSync(marker);
  return markerStat.isDirectory() && !markerStat.isSymbolicLink() && fs.readdirSync(marker).length === 0;
}
// A copied public metadata/handle object is not a locally acquired capability.
function ownedMetadata(handle, cwd, name) {
  const publication = publicationHandles.get(handle);
  if (publication && (path.relative(publication.state.owner, path.resolve(cwd)) || publication.witness.name !== name || !assertOwned(handle))) {
    throw publicationError('lock-owned-handle-required');
  }
  if (publication) return handle.metadata;
  const identity = handle && ownedHandles.get(handle);
  const metadata = identity && readMetadata(identity.lockDir);
  if (!identity || identity.lockDir !== lockPath(cwd, name) || !sameOwner(metadata, identity)
      || !fs.existsSync(markerPath(identity.lockDir, identity.ownerToken)))
    throw Object.assign(new Error('lock-owned-handle-required'), { code: 'lock-owned-handle-required' });
  return metadata;
}
function releaseHandle(handle) {
  const meta = readMetadata(handle.lockDir);
  if (isPublicationMutex(meta) || !sameOwner(meta, handle)) return { ok: false, reason: 'owner_mismatch' };
  const marker = markerPath(handle.lockDir, handle.ownerToken);
  try { fs.renameSync(marker, `${marker}.released`); } catch { return { ok: false, reason: 'owner_mismatch' }; }
  // We only remove the directory after claiming our unique marker. A new owner
  // cannot be created until this directory is gone.
  try { fs.unlinkSync(metaPath(handle.lockDir)); fs.rmdirSync(`${marker}.released`); fs.rmdirSync(handle.lockDir); return { ok: true, reason: 'released' }; }
  catch (error) { return { ok: false, reason: 'release_failed', errno: error.code || null }; }
}
// Legacy release lacks proof of ownership. It is kept observable but safely denied.
function releaseSync(cwd, name, ownerToken, generation) {
  if (!ownerToken || !generation) return false;
  return releaseHandle({ lockDir: lockPath(cwd, name), ownerToken, generation }).ok;
}
function status(cwd, name, opts) { const dir = lockPath(cwd, name); if (!fs.existsSync(dir)) return { held: false }; return { held: true, metadata: readMetadata(dir), age_ms: lockAge(dir, nowOf(opts || {})) }; }

// A crash between mkdir and metadata publication has no PID to measure. It
// must never be inferred dead from age: an initializing writer looks identical.
// This is an explicit maintenance operation, not an acquisition fallback.
// confirmStopped asserts ALL writers/contenders have been stopped externally.
// Preserve the complete directory as evidence. With metadata, archive only a
// proven interrupted release: exact token's .released marker, no active marker.
// This also requires stopped contenders: automatic retries of a partial release
// could race the original releaser and remove a successor (ABA).
// allowDeadProcessOwner is reserved for short process mutexes, never leases.
function recoverIncompleteLock(cwd, name, opts = {}) {
  if (opts.confirmStopped !== true) return { ok: false, reason: 'recovery_requires_stopped_writers' };
  const dir = lockPath(cwd, name, opts);
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, reason: 'guard_not_directory' };
    let raw;
    try { raw = fs.readFileSync(metaPath(dir), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    let reason = 'guard_recovered';
    if (raw !== undefined) {
      let meta;
      try { meta = JSON.parse(raw); } catch { return { ok: false, reason: 'guard_metadata_present' }; }
      if (isPublicationMutex(meta) || !meta || !/^[A-Za-z0-9._-]{1,160}$/.test(meta.owner_token || '') || !meta.generation) {
        return { ok: false, reason: 'guard_metadata_present' };
      }
      const marker = markerPath(dir, meta.owner_token);
      let active = false;
      try { fs.lstatSync(marker); active = true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (active) {
        // Only callers recovering a short process mutex may opt in. A durable
        // compatibility fence remains owned after its creator exits.
        let dead = false;
        const eligible = opts.allowDeadProcessOwner === true
          || (typeof opts.allowDeadProcessOwner === 'function' && opts.allowDeadProcessOwner(meta) === true);
        if (eligible && Number.isSafeInteger(meta.holder_pid) && meta.holder_pid > 0) {
          try { process.kill(meta.holder_pid, 0); } catch (error) { dead = error.code === 'ESRCH'; }
        }
        if (!dead) return { ok: false, reason: 'guard_metadata_present' };
        reason = 'guard_dead_process_recovered';
      } else {
        let released;
        try { released = fs.lstatSync(`${marker}.released`); }
        catch (error) { if (error.code === 'ENOENT') return { ok: false, reason: 'guard_metadata_present' }; throw error; }
        if (!released.isDirectory() || released.isSymbolicLink()) return { ok: false, reason: 'guard_metadata_present' };
        reason = 'guard_release_recovered';
      }
    } else if (publicationPathRole(dir) && fs.readdirSync(dir).some(member => member.startsWith(`owner-${PUBLICATION_TOKEN}`))) {
      return { ok: false, reason: 'guard_metadata_present' };
    }
    const evidence = `${dir}.recovery-${crypto.randomUUID()}`;
    fs.renameSync(dir, evidence);
    return { ok: true, reason, evidence };
  } catch (error) {
    return { ok: false, reason: error.code === 'ENOENT' ? 'guard_not_held' : 'guard_recovery_failed', errno: error.code };
  }
}

function parseArgs(argv) { const out = {}; for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { const k = argv[i].slice(2), n = argv[i + 1]; out[k] = n && !n.startsWith('--') ? (i++, n) : true; } return out; }
async function cliMain() { const args = parseArgs(process.argv.slice(2)), cwd = args.cwd || process.cwd(); try { if (args.acquire || args['try-acquire']) { const fn = args.acquire ? acquire : tryAcquireSync; const h = await fn(cwd, args.acquire || args['try-acquire'], { ttlMs: args.ttl && Number(args.ttl), holderRunId: args.holder, retries: args.retries && Number(args.retries) }); if (!h) { process.stderr.write('busy\n'); process.exitCode = 1; return; } process.stdout.write(JSON.stringify({ lockDir: h.lockDir, metadata: h.metadata }) + '\n'); } else if (args.release) { const ok = releaseSync(cwd, args.release, args.token, args.generation); process.stdout.write(ok ? 'released\n' : 'not held (token obrigatório)\n'); process.exitCode = ok ? 0 : 1; } else if (args.status) process.stdout.write(JSON.stringify(status(cwd, args.status), null, 2) + '\n'); else { process.stderr.write('forge-lock: comando inválido\n'); process.exitCode = 2; } } catch (e) { process.stderr.write(`forge-lock error: ${e.message}\n`); process.exitCode = 1; } }
if (require.main === module) cliMain();
module.exports = { acquire, acquireSync, acquireProcessSync, tryAcquireSync, releaseSync, releaseHandle, renewHandle, assertOwned, matchesDirectoryLayout, ownedMetadata, status, recoverIncompleteLock, locksDir, lockPath, metaPath, stealIfStale, DEFAULT_TTL_MS };
Object.defineProperties(module.exports, {
  createPublicationMutexAuthority: { value: createPublicationMutexAuthority },
  acquirePublicationMutexSync: { value: acquirePublicationMutexSync },
  readPublicationMutexWitness: { value: readPublicationMutexWitness },
});
