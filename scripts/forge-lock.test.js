#!/usr/bin/env node
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const lock = require('./forge-lock.js');

function temporary() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'forge lock espaço-測試-'));
  fs.mkdirSync(path.join(cwd, '.gsd'), { recursive: true });
  return cwd;
}
function remove(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function child(cwd, name, barrier) {
  const source = [
    "const l=require(process.argv[1]);",
    "const fs=require('fs');",
    "const cwd=process.argv[2],name=process.argv[3],barrier=process.argv[4];",
    "while(!fs.existsSync(barrier)){}",
    "const h=l.tryAcquireSync(cwd,name,{ttlMs:5000});",
    "process.stdout.write(JSON.stringify({won:!!h,token:h&&h.ownerToken}));",
    "if(h)setTimeout(()=>h.release(),80);"
  ].join('');
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['-e', source, path.join(__dirname, 'forge-lock.js'), cwd, name, barrier], { shell: false });
    let output = ''; let error = '';
    proc.stdout.on('data', data => { output += data; });
    proc.stderr.on('data', data => { error += data; });
    proc.on('error', reject);
    proc.on('exit', code => resolve({ code, output, error }));
  });
}
async function testExactOneWinner() {
  const cwd = temporary(); const barrier = path.join(cwd, 'go');
  try {
    const attempts = [child(cwd, 'cross-platform', barrier), child(cwd, 'cross-platform', barrier)];
    fs.writeFileSync(barrier, 'go');
    const results = await Promise.all(attempts);
    assert.deepStrictEqual(results.map(result => result.code), [0, 0]);
    const winners = results.map(result => JSON.parse(result.output)).filter(result => result.won);
    assert.strictEqual(winners.length, 1, `expected one winner: ${JSON.stringify(results)}`);
  } finally { remove(cwd); }
}
function testOwnerScopedRenewalAndRelease() {
  const cwd = temporary();
  try {
    const first = lock.tryAcquireSync(cwd, 'owner', { ttlMs: 5_000 });
    assert(first);
    const fake = { lockDir: first.lockDir, ownerToken: 'not-the-owner', generation: first.generation };
    assert.deepStrictEqual(lock.renewHandle(fake), { ok: false, reason: 'owner_mismatch' });
    assert.deepStrictEqual(lock.releaseHandle(fake), { ok: false, reason: 'owner_mismatch' });
    assert.strictEqual(lock.releaseSync(cwd, 'owner'), false, 'legacy release cannot prove ownership');
    assert.strictEqual(first.renew().ok, true);
    assert.strictEqual(first.release().ok, true);
    assert.deepStrictEqual(first.release(), { ok: false, reason: 'owner_mismatch' });
  } finally { remove(cwd); }
}
function testStaleRecoveryAndABA() {
  const cwd = temporary();
  try {
    const old = lock.tryAcquireSync(cwd, 'aba', { ttlMs: 10, now: () => 10, tokenFactory: (() => { let n = 0; return () => `token${++n}`; })() });
    assert(old);
    const successor = lock.tryAcquireSync(cwd, 'aba', { ttlMs: 10, now: () => 100 });
    assert(successor, 'expired generation is quarantined then reacquired');
    assert.notStrictEqual(successor.generation, old.generation);
    assert.deepStrictEqual(old.release(), { ok: false, reason: 'owner_mismatch' }, 'old callback cannot unlink new generation');
    assert.strictEqual(lock.status(cwd, 'aba').metadata.generation, successor.generation);
    assert.strictEqual(successor.release().ok, true);
  } finally { remove(cwd); }
}
function testCrashBeforeMetadataIsRecoverable() {
  const cwd = temporary();
  try {
    const dir = lock.lockPath(cwd, 'crash'); fs.mkdirSync(dir, { recursive: true });
    const stale = new Date(0); fs.utimesSync(dir, stale, stale);
    const acquired = lock.tryAcquireSync(cwd, 'crash', { ttlMs: 10, now: () => 100 });
    assert(acquired);
    assert.strictEqual(acquired.release().ok, true);
  } finally { remove(cwd); }
}

function testExplicitBootstrapRecoveryAfterActualCrash() {
  const cwd = temporary();
  try {
    const dir = lock.lockPath(cwd, 'bootstrap');
    const result = spawnSync(process.execPath, ['-e', `
      const fs = require('fs'), lock = require(process.argv[1]), mkdir = fs.mkdirSync;
      const target = lock.lockPath(process.argv[2], 'bootstrap');
      fs.mkdirSync = function(file, ...args) {
        const value = mkdir.call(fs, file, ...args);
        if (file === target) process.exit(73);
        return value;
      };
      lock.acquireSync(process.argv[2], 'bootstrap', {allowStaleRecovery:false});
    `, require.resolve('./forge-lock'), cwd], { encoding: 'utf8', timeout: 5000 });
    assert.strictEqual(result.status, 73, result.stderr);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
    assert.strictEqual(lock.tryAcquireSync(cwd, 'bootstrap', { ttlMs: 1, now: () => Date.now() + 86400000, allowStaleRecovery: false }), null);
    assert.strictEqual(lock.recoverIncompleteLock(cwd, 'bootstrap').reason, 'recovery_requires_stopped_writers');
    const recovery = lock.recoverIncompleteLock(cwd, 'bootstrap', { confirmStopped: true });
    assert.strictEqual(recovery.ok, true);
    assert.deepStrictEqual(fs.readdirSync(recovery.evidence), []);
    const owner = lock.tryAcquireSync(cwd, 'bootstrap', { allowStaleRecovery: false });
    assert(owner);
    assert.strictEqual(lock.recoverIncompleteLock(cwd, 'bootstrap', { confirmStopped: true }).reason, 'guard_metadata_present');
    assert.strictEqual(owner.release().ok, true);
  } finally { remove(cwd); }
}

function testReleaseFailureIsExplicitAndEvidenceIsRecoverable() {
  const cwd = temporary();
  const unlink = fs.unlinkSync;
  try {
    const owner = lock.tryAcquireSync(cwd, 'release-failure', { allowStaleRecovery: false });
    const metadata = fs.readFileSync(lock.metaPath(owner.lockDir));
    fs.unlinkSync = function(file, ...args) {
      if (file === lock.metaPath(owner.lockDir)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return unlink.call(fs, file, ...args);
    };
    assert.deepStrictEqual(owner.release(), { ok: false, reason: 'release_failed', errno: 'EACCES' });
    fs.unlinkSync = unlink;
    assert.strictEqual(lock.tryAcquireSync(cwd, 'release-failure', { allowStaleRecovery: false }), null);
    assert.strictEqual(lock.recoverIncompleteLock(cwd, 'release-failure').ok, false);
    const recovered = lock.recoverIncompleteLock(cwd, 'release-failure', { confirmStopped: true });
    assert.strictEqual(recovered.reason, 'guard_release_recovered');
    assert.deepStrictEqual(fs.readFileSync(lock.metaPath(recovered.evidence)), metadata);
    assert(fs.existsSync(path.join(recovered.evidence, `owner-${owner.ownerToken}.released`)));
    const next = lock.tryAcquireSync(cwd, 'release-failure', { allowStaleRecovery: false });
    assert(next);
    assert.strictEqual(owner.release().ok, false, 'old token cannot release successor');
    const marker = path.join(next.lockDir, `owner-${next.ownerToken}`);
    const unrelated = path.join(next.lockDir, 'owner-unrelated.released');
    fs.renameSync(marker, unrelated);
    assert.strictEqual(lock.recoverIncompleteLock(cwd, 'release-failure', { confirmStopped: true }).reason,
      'guard_metadata_present', 'a different released token cannot prove this owner released');
    fs.renameSync(unrelated, marker);
    assert.strictEqual(next.release().ok, true);
  } finally { fs.unlinkSync = unlink; remove(cwd); }
}

async function testLiveInitializingWriterIsNeverAutomaticallyRecovered() {
  const cwd = temporary();
  const barrier = path.join(cwd, 'finish-initializing');
  const proc = spawn(process.execPath, ['-e', `
    const fs = require('fs'), lock = require(process.argv[1]), mkdir = fs.mkdirSync;
    const target = lock.lockPath(process.argv[2], 'initializing');
    fs.mkdirSync = function(file, ...args) {
      const result = mkdir.call(fs, file, ...args);
      if (file === target) {
        process.stdout.write('initializing');
        const sleeper = new Int32Array(new SharedArrayBuffer(4)), deadline = Date.now() + 5000;
        while (!fs.existsSync(process.argv[3])) {
          if (Date.now() >= deadline) process.exit(74);
          Atomics.wait(sleeper, 0, 0, 10);
        }
      }
      return result;
    };
    const owner = lock.acquireSync(process.argv[2], 'initializing', {allowStaleRecovery:false});
    if (!owner.release().ok) process.exit(75);
  `, require.resolve('./forge-lock'), cwd, barrier], { stdio: ['ignore', 'pipe', 'pipe'] });
  const completion = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('exit', code => resolve(code));
  });
  try {
    await new Promise((resolve, reject) => {
      proc.stdout.once('data', resolve);
      proc.once('error', reject);
      proc.once('exit', () => reject(new Error('initializer exited before barrier')));
    });
    const dir = lock.lockPath(cwd, 'initializing');
    assert.deepStrictEqual(fs.readdirSync(dir), []);
    assert.strictEqual(lock.tryAcquireSync(cwd, 'initializing', { ttlMs: 1, now: () => Date.now() + 86400000, allowStaleRecovery: false }), null);
    assert.strictEqual(lock.recoverIncompleteLock(cwd, 'initializing').ok, false);
    assert.deepStrictEqual(fs.readdirSync(dir), [], 'active initializer is untouched');
    fs.writeFileSync(barrier, 'continue');
    assert.strictEqual(await completion, 0);
    assert.strictEqual(lock.status(cwd, 'initializing').held, false);
  } finally { proc.kill(); await completion; remove(cwd); }
}
function testInitialWindowsMkdirRetry() {
  const source = fs.readFileSync(require.resolve('./forge-lock.js'), 'utf8');
  function fixture(label, { platform = 'win32', code = 'EPERM', phase = 'initial', failures = Infinity, retries = 3, budget = null, held = false } = {}) {
    const cwd = temporary(), name = `mkdir-${label}`, target = lock.lockPath(cwd, name);
    const original = Object.assign(new Error(`injected ${phase} failure`), { code, syscall: phase === 'initial' ? 'mkdir' : 'write', path: target });
    const originalStack = original.stack;
    let attempts = 0, waits = 0, clock = 1000, uuid = 0, probes = 0;
    const fakeFs = Object.create(fs);
    fakeFs.mkdirSync = function(file, ...args) {
      if (file === target) {
        attempts++;
        if (phase === 'initial' && attempts <= failures) throw original;
      }
      if (phase === 'owner' && path.dirname(file) === target && path.basename(file).startsWith('owner-')) throw original;
      return fs.mkdirSync(file, ...args);
    };
    fakeFs.writeFileSync = function(file, ...args) {
      if (phase === 'metadata' && path.dirname(file) === target && path.basename(file).startsWith('metadata.json.')) throw original;
      return fs.writeFileSync(file, ...args);
    };
    const module = {}, request = { retries, backoffMin: 1, backoffMax: 1 };
    if (budget) request.acquisitionBudget = { remaining_attempts: budget, deadline_ms: clock + 100 };
    const context = {
      module, exports: module.exports = {}, console,
      require(name) {
        if (name === 'fs') return fakeFs;
        if (name === 'path') return path;
        if (name === 'crypto') return { randomUUID: () => `fixture-${++uuid}` };
        throw Error('unexpected lock dependency');
      },
      process: { platform, pid: 424242, kill(pid, signal) { probes++; assert.strictEqual(signal, 0); } },
      Date: { now: () => clock },
      Atomics: { wait(array, index, expected, ms) { waits++; clock += ms; } },
    };
    const holder = held ? lock.tryAcquireSync(cwd, name, { allowStaleRecovery: false }) : null;
    try {
      require('vm').runInNewContext(source, context, { filename: require.resolve('./forge-lock.js') });
      let handle = null, error = null;
      try { handle = module.exports.acquireProcessSync(cwd, name, request); } catch (caught) { error = caught; }
      assert.strictEqual(original.stack, originalStack, 'original syscall diagnostic was not rewritten');
      assert.strictEqual(original.code, code); assert.strictEqual(original.path, target);
      if (handle) {
        assert.strictEqual(error, null); assert.strictEqual(module.exports.assertOwned(handle), true);
        assert.strictEqual(handle.release().ok, true);
      }
      return { error, original, attempts, waits, probes, remaining: request.acquisitionBudget?.remaining_attempts, acquired: !!handle };
    } finally { holder?.release(); remove(cwd); }
  }
  const transient = fixture('transient', { failures: 1 });
  assert.strictEqual(transient.acquired, true); assert.strictEqual(transient.attempts, 2);
  assert.strictEqual(transient.waits, 1); assert.strictEqual(transient.probes, 0);
  const persistent = fixture('persistent', { retries: 10, budget: 2 });
  assert.strictEqual(persistent.error, persistent.original, 'exhaustion rethrows the exact original Error');
  assert.strictEqual(persistent.attempts, 2); assert.strictEqual(persistent.waits, 1);
  assert.strictEqual(persistent.remaining, 0); assert.strictEqual(persistent.probes, 0);
  for (const phase of ['owner', 'metadata']) {
    const later = fixture(phase, { phase });
    assert.strictEqual(later.error, later.original); assert.strictEqual(later.attempts, 1);
    assert.strictEqual(later.waits, 0); assert.strictEqual(later.probes, 0);
  }
  for (const opts of [{ platform: 'linux' }, { platform: 'darwin' }, { code: 'EACCES' }]) {
    const unchanged = fixture(`unchanged-${opts.platform || opts.code}`, opts);
    assert.strictEqual(unchanged.error, unchanged.original); assert.strictEqual(unchanged.attempts, 1);
    assert.strictEqual(unchanged.waits, 0);
  }
  const busy = fixture('later-busy', { failures: 1, retries: 2, held: true });
  assert.strictEqual(busy.error.code, 'LOCK_BUSY', 'later genuine contention clears earlier EPERM');
  assert.notStrictEqual(busy.error, busy.original); assert.strictEqual(busy.attempts, 2);
  assert.strictEqual(busy.probes, 1);
}

async function testPrivateProcessDirectory() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'forge private process lock-'));
  const directory = path.join(parent, 'cache'); fs.mkdirSync(directory, { mode: 0o700 });
  const opts = { processDirectory: directory, retries: 1, ttlMs: 1 };
  const originalKill = process.kill;
  try {
    assert.strictEqual(lock.lockPath(parent, 'default'), path.join(parent, '.gsd', '.locks', 'default'));
    const first = lock.acquireProcessSync(parent, 'refresh', opts);
    assert.strictEqual(first.lockDir, path.join(directory, 'refresh'));
    assert.strictEqual(fs.existsSync(path.join(parent, '.gsd')), false, 'no synthetic project state');
    process.kill = (pid, signal) => { assert.strictEqual(pid, process.pid); assert.strictEqual(signal, 0); };
    assert.throws(() => lock.acquireProcessSync(parent, 'refresh', { ...opts, now: () => Date.now() + 86400000 }),
      error => error.code === 'LOCK_BUSY', 'age cannot take a live process mutex');
    for (const code of ['EPERM', 'EIO']) {
      process.kill = () => { throw Object.assign(Error('fixture inaccessible'), { code }); };
      assert.throws(() => lock.acquireProcessSync(parent, 'refresh', opts), error => error.code === 'LOCK_BUSY');
    }
    process.kill = () => { throw Object.assign(Error('fixture absent'), { code: 'ESRCH' }); };
    const next = lock.acquireProcessSync(parent, 'refresh', opts);
    assert.notStrictEqual(next.generation, first.generation);
    assert.deepStrictEqual(first.release(), { ok: false, reason: 'owner_mismatch' });
    assert.strictEqual(lock.assertOwned(next), true); assert.strictEqual(next.release().ok, true);
    process.kill = originalKill;
    const pending = lock.lockPath(parent, 'pending', { ...opts, processOwnerOnly: true });
    fs.mkdirSync(pending); fs.utimesSync(pending, 1, 1);
    process.kill = () => { throw Error('a missing PID is not absence proof'); };
    assert.throws(() => lock.acquireProcessSync(parent, 'pending', opts), error => error.code === 'LOCK_BUSY');
    process.kill = originalKill;
    assert.throws(() => lock.acquireProcessSync(parent, '..', opts), /invalid process lock name/);
    assert.throws(() => lock.acquireProcessSync(parent, 'relative', { ...opts, processDirectory: 'relative' }), /invalid process directory/);
    const regular = path.join(parent, 'regular'); fs.writeFileSync(regular, '');
    assert.throws(() => lock.acquireProcessSync(parent, 'file', { ...opts, processDirectory: regular }), /unsafe process directory/);
    const link = path.join(parent, 'link'); fs.symlinkSync(directory, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => lock.acquireProcessSync(parent, 'link', { ...opts, processDirectory: link }), /unsafe process directory/);
    if (process.platform !== 'win32') {
      fs.chmodSync(directory, 0o755);
      assert.throws(() => lock.acquireProcessSync(parent, 'public', opts), /unsafe process directory/);
      fs.chmodSync(directory, 0o700);
    }
    await assert.rejects(lock.acquire(parent, 'async', { ...opts, processOwnerOnly: true }), /requires non-recovering process ownership/);
  } finally { process.kill = originalKill; remove(parent); }
}

async function testAsyncPrivateProcessDirectory() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'forge async owned process lock-'));
  const directory = path.join(parent, 'auth'); fs.mkdirSync(directory, { mode: 0o700 });
  const opts = { processDirectory: directory, processOwnerOnly: true, allowStaleRecovery: false, retries: 3, backoffMin: 1, backoffMax: 2, ttlMs: 1 };
  const originalKill = process.kill;
  try {
    const first = await lock.acquire(parent, 'read', opts);
    assert.strictEqual(first.lockDir, path.join(directory, 'read'));
    assert(!fs.existsSync(path.join(parent, '.gsd')), 'no invented Owner/GSD layout');
    const bytes = fs.readFileSync(lock.metaPath(first.lockDir)); let probes = 0;
    process.kill = () => { probes++; throw Object.assign(Error('DATA absent'), { code: 'ESRCH' }); };
    const budget = { remaining_attempts: 2, deadline_ms: Date.now() + 30000 };
    await assert.rejects(lock.acquire(parent, 'read', { ...opts, now: () => Date.now() + 86400000, acquisitionBudget: budget }), e => e.code === 'LOCK_BUSY');
    assert.strictEqual(budget.remaining_attempts, 0);
    assert.strictEqual(probes, 0, 'async private mode never probes/reclaims a dead PID');
    assert.deepStrictEqual(fs.readFileSync(lock.metaPath(first.lockDir)), bytes, 'expired TTL is retained without stealing');
    assert.deepStrictEqual(lock.releaseHandle({ ...first, ownerToken: 'foreign' }), { ok: false, reason: 'owner_mismatch' });
    assert.deepStrictEqual(lock.releaseHandle({ ...first, generation: 'foreign' }), { ok: false, reason: 'owner_mismatch' });
    const expired = { remaining_attempts: 1, deadline_ms: Date.now() - 1 };
    await assert.rejects(lock.acquire(parent, 'expired', { ...opts, acquisitionBudget: expired }), e => e.code === 'LOCK_BUSY');
    assert(!fs.existsSync(path.join(directory, 'expired')), 'expired wait creates no lock');
    await assert.rejects(lock.acquire(parent, 'invalid-budget', { ...opts, acquisitionBudget: { remaining_attempts: -1, deadline_ms: Date.now() } }), /invalid shared acquisition budget/);
    let acquired = false;
    const nextPromise = lock.acquire(parent, 'read', { ...opts, retries: 20, acquisitionBudget: { remaining_attempts: 20, deadline_ms: Date.now() + 30000 } }).then(h => { acquired = true; return h; });
    await Promise.resolve(); assert.strictEqual(acquired, false);
    assert.strictEqual(first.release().ok, true); const next = await nextPromise;
    assert(lock.assertOwned(next)); assert.notStrictEqual(next.generation, first.generation);
    assert.deepStrictEqual(first.release(), { ok: false, reason: 'owner_mismatch' }); assert(next.release().ok);
    await assert.rejects(lock.acquire(parent, 'unsafe', { ...opts, processDirectory: 'relative' }), /invalid process directory/);
    await assert.rejects(lock.acquire(parent, 'recover', { ...opts, allowStaleRecovery: true }), /non-recovering process ownership/);
    const link = path.join(parent, 'link'); fs.symlinkSync(directory, link, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(lock.acquire(parent, 'linked', { ...opts, processDirectory: link }), /unsafe process directory/);
    console.log('PASS async processDirectory no-GSD/no-TTL-or-PID-reclaim, finite acquisitionBudget and token/generation release');
  } finally { process.kill = originalKill; remove(parent); }
}

function publicationFixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-publication-lock-')));
  const owner = path.join(root, 'owner'), escrowDirectory = path.join(root, 'escrow');
  fs.mkdirSync(path.join(owner, '.gsd', '.locks'), { recursive: true });
  fs.mkdirSync(escrowDirectory, { mode: 0o700 });
  return { root, owner, escrowDirectory, unitLeaseName: `unit-lease-${'a'.repeat(48)}` };
}

function testPublicationMutexEscrow() {
  const fixture = publicationFixture();
  const { owner, escrowDirectory, unitLeaseName } = fixture;
  const name = 'unit-controller-transactions', directory = lock.lockPath(owner, name);
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const witnesses = new Map();
  let live = true, pinAccepted = false, collision = false, reportMoveOnly = false;
  const moves = [];
  const adapter = { ...fixture, assertCurrent: () => live,
    pin(witness) {
      const { sha256, ...row } = witness;
      assert.strictEqual(sha256, sha(JSON.stringify(row)));
      const staged = path.join(escrowDirectory, `${witness.role}-${witness.slot}.prepared`);
      assert.strictEqual(sha(fs.readFileSync(lock.metaPath(staged))), witness.metadata_sha256);
      assert.strictEqual(sha(`owner-${witness.owner_token}`), witness.marker_sha256);
      assert(lock.matchesDirectoryLayout(staged, witness.owner_token, ['metadata.json']));
      assert.strictEqual(lock.readPublicationMutexWitness(owner, witness.name, witness.slot), null);
      const key = `${witness.role}-${witness.slot}`;
      if (witnesses.has(key)) assert.strictEqual(witnesses.get(key), witness);
      witnesses.set(key, witness);
      return pinAccepted ? sha256 : undefined;
    },
    renameNoReplace({ source, destination, phase, witness }) {
      assert.strictEqual(witnesses.get(`${witness.role}-${witness.slot}`), witness);
      moves.push(phase);
      if (reportMoveOnly) return true;
      if (phase === 'publish' && collision) fs.mkdirSync(destination);
      // This synchronous fixture models enforcement by the native adapter.
      if (fs.existsSync(destination)) throw Object.assign(new Error('occupied'), { code: 'EEXIST' });
      fs.renameSync(source, destination);
      return true;
    },
  };
  const originalKill = process.kill;
  try {
    const errorCode = code => error => error.code === code;
    assert.throws(() => lock.createPublicationMutexAuthority({ ...adapter, renameNoReplace: undefined }), errorCode('publication-mutex-authority-required'));
    assert.throws(() => lock.acquirePublicationMutexSync(owner, name, Object.freeze({})), errorCode('publication-mutex-authority-required'));
    const authority = lock.createPublicationMutexAuthority(adapter);
    assert.throws(() => lock.acquirePublicationMutexSync(owner, name, authority, { slot: 2 }), errorCode('publication-mutex-authority-required'));
    assert.throws(() => lock.acquirePublicationMutexSync(owner, `unit-lease-${'b'.repeat(48)}`, authority), errorCode('publication-mutex-authority-required'));
    assert.throws(() => lock.readPublicationMutexWitness(owner, name, 2), errorCode('publication-mutex-witness-invalid'));
    assert.throws(() => lock.readPublicationMutexWitness(owner, `${unitLeaseName}\n`), errorCode('publication-mutex-witness-invalid'));
    live = false;
    assert.throws(() => lock.acquirePublicationMutexSync(owner, name, authority), errorCode('publication-mutex-authority-required'));
    assert.deepStrictEqual(fs.readdirSync(escrowDirectory), []);
    live = true;
    assert.throws(() => lock.acquirePublicationMutexSync(owner, name, authority), errorCode('publication-mutex-pin-unconfirmed'));
    assert(!fs.existsSync(directory));
    assert.deepStrictEqual(moves, []);
    const prepared = path.join(escrowDirectory, 'controller-1.prepared'), stagedMetadata = lock.metaPath(prepared);
    const stagedBytes = fs.readFileSync(stagedMetadata);
    fs.appendFileSync(stagedMetadata, '\n');
    assert.throws(() => lock.acquirePublicationMutexSync(owner, name, authority), errorCode('publication-mutex-package-changed'));
    fs.writeFileSync(stagedMetadata, stagedBytes);
    pinAccepted = true; reportMoveOnly = true;
    assert.throws(() => lock.acquirePublicationMutexSync(owner, name, authority), errorCode('publication-mutex-move-unconfirmed'));
    assert(!fs.existsSync(directory));
    reportMoveOnly = false; collision = true;
    assert.throws(() => lock.acquirePublicationMutexSync(owner, name, authority), errorCode('LOCK_BUSY'));
    assert.deepStrictEqual(fs.readdirSync(directory), [], 'a legacy writer can be paused between mkdir and metadata');
    assert(fs.existsSync(prepared));
    fs.rmdirSync(directory); collision = false;
    const held = lock.acquirePublicationMutexSync(owner, name, authority);
    const metadata = fs.readFileSync(lock.metaPath(directory));
    const published = lock.readPublicationMutexWitness(owner, name);
    assert.deepStrictEqual(published, witnesses.get('controller-1'));
    const alias = path.join(fixture.root, 'owner-alias');
    fs.symlinkSync(owner, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => lock.readPublicationMutexWitness(alias, name), errorCode('publication-mutex-layout-invalid'));
    const marker = path.join(directory, `owner-${held.ownerToken}`), alienMarker = `${marker}.foreign`;
    fs.renameSync(marker, alienMarker);
    assert.throws(() => lock.readPublicationMutexWitness(owner, name), errorCode('publication-mutex-layout-invalid'));
    fs.renameSync(alienMarker, marker);
    const extraEntry = path.join(directory, 'unexpected');
    fs.writeFileSync(extraEntry, 'unexpected');
    assert.throws(() => lock.readPublicationMutexWitness(owner, name), errorCode('publication-mutex-layout-invalid'));
    fs.unlinkSync(extraEntry);
    fs.appendFileSync(lock.metaPath(directory), '\n');
    assert.throws(() => lock.readPublicationMutexWitness(owner, name), errorCode('publication-mutex-metadata-invalid'));
    const modified = { ...held.metadata, ttl_ms: held.metadata.ttl_ms + 1 };
    fs.writeFileSync(lock.metaPath(directory), JSON.stringify(modified));
    assert.notStrictEqual(lock.readPublicationMutexWitness(owner, name).sha256, published.sha256);
    fs.writeFileSync(lock.metaPath(directory), metadata);
    assert.deepStrictEqual(lock.readPublicationMutexWitness(owner, name), published);
    assert(lock.assertOwned(held));
    assert.strictEqual(lock.ownedMetadata(held, owner, name), held.metadata);
    assert(!lock.assertOwned({ ...held }), 'raw readback is no capability');
    assert.throws(() => lock.ownedMetadata({ ...held }, owner, name), errorCode('lock-owned-handle-required'));
    process.kill = () => { assert.fail('typed recovery must not probe a PID'); };
    assert.throws(() => lock.acquireProcessSync(owner, name, { retries: 1 }), errorCode('LOCK_BUSY'));
    assert.strictEqual(lock.tryAcquireSync(owner, name, { ttlMs: 1, now: () => Date.now() + 86400000 }), null);
    assert.strictEqual(lock.recoverIncompleteLock(owner, name, { confirmStopped: true, allowDeadProcessOwner: true }).ok, false);
    assert.strictEqual(lock.releaseSync(owner, name, held.ownerToken, held.generation), false);
    assert.strictEqual(lock.releaseHandle(held).ok, false);
    assert.strictEqual(lock.renewHandle(held).ok, false);
    assert.strictEqual(held.renew().ok, false);
    assert.deepStrictEqual(fs.readFileSync(lock.metaPath(directory)), metadata);
    fs.unlinkSync(lock.metaPath(directory));
    assert.throws(() => lock.readPublicationMutexWitness(owner, name), errorCode('publication-mutex-metadata-invalid'));
    assert.strictEqual(lock.tryAcquireSync(owner, name, { ttlMs: 1, now: () => Date.now() + 86400000 }), null);
    assert.strictEqual(lock.recoverIncompleteLock(owner, name, { confirmStopped: true }).ok, false);
    assert.strictEqual(held.release().ok, false);
    fs.writeFileSync(lock.metaPath(directory), metadata);
    const archive = path.join(escrowDirectory, 'controller-1.retired');
    fs.mkdirSync(archive);
    assert.strictEqual(held.release().ok, false);
    assert(lock.assertOwned(held));
    assert.deepStrictEqual(fs.readdirSync(archive), []);
    fs.rmdirSync(archive);
    live = false;
    assert.strictEqual(held.release().ok, false);
    assert(lock.assertOwned(held));
    live = true;
    assert(held.release().ok);
    assert.deepStrictEqual(fs.readFileSync(lock.metaPath(archive)), metadata);
    assert(!fs.existsSync(directory));
    assert.strictEqual(lock.readPublicationMutexWitness(owner, name), null);
    const successor = lock.acquireProcessSync(owner, name, { retries: 1 });
    assert.throws(() => lock.readPublicationMutexWitness(owner, name), errorCode('publication-mutex-metadata-invalid'));
    assert(held.release().ok, 'idempotent retirement does not touch a legacy successor');
    assert(lock.assertOwned(successor));
    assert(successor.renew().ok);
    assert(successor.release().ok);
    const registry = lock.acquirePublicationMutexSync(owner, 'runs-ownership', authority);
    const inspectLease = lock.acquirePublicationMutexSync(owner, unitLeaseName, authority);
    assert(inspectLease.release().ok);
    const terminalLease = lock.acquirePublicationMutexSync(owner, unitLeaseName, authority, { slot: 2 });
    assert.deepStrictEqual(lock.readPublicationMutexWitness(owner, unitLeaseName, 2), witnesses.get('lease-2'));
    assert.notStrictEqual(terminalLease.generation, inspectLease.generation);
    assert(inspectLease.release().ok);
    assert(lock.assertOwned(terminalLease));
    assert(terminalLease.release().ok);
    assert(registry.release().ok);
    console.log('PASS typed mutex pins its exact staging, refuses collisions and legacy takeover, and retires without touching a successor');
  } finally { process.kill = originalKill; remove(fixture.root); }
}

function testPublicationMutexCrashPlacement() {
  const name = 'runs-ownership';
  for (const cut of ['before-pin', 'after-publish', 'after-release']) {
    const fixture = publicationFixture();
    try {
      const { owner, escrowDirectory } = fixture;
      const directory = lock.lockPath(owner, name);
      const pin = path.join(escrowDirectory, 'pin.json');
      const result = spawnSync(process.execPath, ['-e', `
        const fs = require('fs'), lock = require(process.argv[1]);
        const fixture = JSON.parse(process.argv[2]), cut = process.argv[3], pin = process.argv[4];
        const authority = lock.createPublicationMutexAuthority({
          ...fixture, assertCurrent: () => true,
          pin(witness) {
            if (cut === 'before-pin') process.exit(73);
            fs.writeFileSync(pin, JSON.stringify(witness)); return witness.sha256;
          },
          renameNoReplace({ source, destination, phase }) {
            if (fs.existsSync(destination)) throw Error('occupied');
            fs.renameSync(source, destination);
            if (cut === 'after-' + phase) process.exit(73);
            return true;
          },
        });
        lock.acquirePublicationMutexSync(fixture.owner, 'runs-ownership', authority).release();
      `, require.resolve('./forge-lock'), JSON.stringify(fixture), cut, pin], { encoding: 'utf8', timeout: 5000 });
      assert.strictEqual(result.status, 73, result.stderr || result.error);
      if (cut === 'before-pin') {
        assert(fs.existsSync(path.join(escrowDirectory, 'registry-1.prepared')));
        assert(!fs.existsSync(pin));
        assert(!fs.existsSync(directory));
      } else {
        assert(!fs.existsSync(path.join(escrowDirectory, 'registry-1.prepared')));
        const active = cut === 'after-publish';
        const exact = active ? directory : path.join(escrowDirectory, 'registry-1.retired');
        const witness = JSON.parse(fs.readFileSync(pin, 'utf8'));
        const raw = fs.readFileSync(lock.metaPath(exact));
        assert.strictEqual(crypto.createHash('sha256').update(raw).digest('hex'), witness.metadata_sha256);
        assert(lock.matchesDirectoryLayout(exact, witness.owner_token, ['metadata.json']));
        assert.strictEqual(fs.existsSync(directory), active);
        assert.deepStrictEqual(lock.readPublicationMutexWitness(owner, name), active ? witness : null);
        if (active) assert.throws(() => lock.acquireProcessSync(owner, name, { retries: 1 }), e => e.code === 'LOCK_BUSY');
      }
    } finally { remove(fixture.root); }
  }
  console.log('PASS hard exit before the pin and after either move keeps the exact allowed disk layout');
}

async function main() {
  console.log(`forge-lock tests on ${process.platform}`);
  testInitialWindowsMkdirRetry();
  await testPrivateProcessDirectory();
  await testAsyncPrivateProcessDirectory();
  testPublicationMutexEscrow();
  testPublicationMutexCrashPlacement();
  const processRoot = temporary();
  try {
    const held = lock.acquireProcessSync(processRoot, 'process-owner', { ttlMs: 1 });
    const bytes = fs.readFileSync(lock.metaPath(held.lockDir));
    assert.throws(() => lock.acquireProcessSync(processRoot, 'process-owner', { retries: 1, now: () => Date.now() + 86400000 }), error => error.code === 'LOCK_BUSY');
    const originalKill = process.kill;
    try {
      process.kill = () => { throw Object.assign(Error('inaccessible'), { code: 'EPERM' }); };
      assert.throws(() => lock.acquireProcessSync(processRoot, 'process-owner', { retries: 1 }), error => error.code === 'LOCK_BUSY');
    } finally { process.kill = originalKill; }
    assert.deepStrictEqual(fs.readFileSync(lock.metaPath(held.lockDir)), bytes);
    assert(held.release().ok);
  } finally { remove(processRoot); }
  testOwnerScopedRenewalAndRelease();
  testStaleRecoveryAndABA();
  testCrashBeforeMetadataIsRecoverable();
  testExplicitBootstrapRecoveryAfterActualCrash();
  testReleaseFailureIsExplicitAndEvidenceIsRecoverable();
  await testLiveInitializingWriterIsNeverAutomaticallyRecovered();
  await testExactOneWinner();
  console.log('forge-lock tests passed');
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
