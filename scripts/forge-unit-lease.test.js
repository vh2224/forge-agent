#!/usr/bin/env node
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lease = require('./forge-unit-lease.js');
const { MAX_PROTECTED_WINDOW_MS } = require('./forge-worker-timeout.js');

function temporary() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'forge unit lease espaço-測試-'));
}

function remove(directory) {
  fs.rmSync(directory, { recursive: true, force: true });
}

function sandbox(callback) {
  const cwd = temporary();
  try { return callback(cwd); } finally { remove(cwd); }
}

function test(name, callback) {
  try {
    const value = callback();
    if (value && typeof value.then === 'function') return value.then(() => console.log(`ok - ${name}`));
    console.log(`ok - ${name}`);
    return Promise.resolve();
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

function fixtureOptions(now, hostRuntime, extras) {
  return Object.assign({
    now: () => now,
    ttlMs: 100,
    graceMs: 25,
    hostRuntime,
    session: `${hostRuntime}-session`,
  }, extras || {});
}

function disk(cwd, unit) {
  return JSON.parse(fs.readFileSync(lease.leaseFile(cwd, unit), 'utf8'));
}

function assertNoSecret(value) {
  const text = JSON.stringify(value);
  assert(!text.includes('owner_token'), 'public response must omit owner_token');
  assert(!text.includes('request_id'), 'public response must omit request_id');
}

function assertPublic(value, hostRuntime) {
  assert(value && value.lease, 'expected public lease');
  assert.strictEqual(value.lease.owner, 'redacted');
  assert.strictEqual(value.lease.host_runtime, hostRuntime);
  assertNoSecret(value.lease);
}

function testPersistedShapeAndSanitizedObserve() {
  sandbox(cwd => {
    const acquired = lease.acquire(cwd, { type: 'execute-task', id: 'T03' }, fixtureOptions(1000, 'claude', {
      ownerToken: 'owner-a', requestId: 'request-a',
    }));
    assert.strictEqual(acquired.ok, true);
    assert.strictEqual(acquired.reason, 'acquired');
    assert.strictEqual(acquired.owner_token, 'owner-a');
    const stored = disk(cwd, 'execute-task/T03');
    for (const key of ['unit', 'owner_token', 'host_runtime', 'session', 'generation', 'acquired_at', 'heartbeat_at', 'expires_at', 'grace_ms']) {
      assert(Object.prototype.hasOwnProperty.call(stored, key), `storage requires ${key}`);
    }
    assert.strictEqual(stored.protocol_version, lease.PROTOCOL_VERSION);
    assert.strictEqual(stored.expires_at, 1100);
    assert.strictEqual(stored.grace_ms, 25);
    const observed = lease.observe(cwd, 'execute-task/T03', { now: () => 1001 });
    assert.strictEqual(observed.reason, 'lease-active');
    assertPublic(observed, 'claude');
    assert.strictEqual(observed.lease.session, 'claude-session');
    assert.strictEqual(JSON.stringify(observed).includes('owner-a'), false);
  });
}

function testOwnerTokenAndGenerationAreAuthorization() {
  sandbox(cwd => {
    const acquired = lease.acquire(cwd, 'execute-task/T03', fixtureOptions(1, 'codex', { ownerToken: 'owner-good' }));
    const wrongToken = lease.heartbeat(cwd, 'execute-task/T03', 'owner-wrong', acquired.generation, fixtureOptions(2, 'claude'));
    const wrongGeneration = lease.release(cwd, 'execute-task/T03', 'owner-good', 'different-generation');
    assert.deepStrictEqual(wrongToken, { ok: false, reason: 'owner-mismatch' });
    assert.deepStrictEqual(wrongGeneration, { ok: false, reason: 'owner-mismatch' });
    const stillHeld = lease.observe(cwd, 'execute-task/T03', { now: () => 2 });
    assert.strictEqual(stillHeld.reason, 'lease-active');
    const renewed = lease.heartbeat(cwd, 'execute-task/T03', 'owner-good', acquired.generation, fixtureOptions(50, 'claude'));
    assert.strictEqual(renewed.reason, 'renewed');
    assert.strictEqual(renewed.lease.host_runtime, 'codex', 'host is acquisition audit metadata, not heartbeat authority');
    const released = lease.release(cwd, 'execute-task/T03', 'owner-good', acquired.generation);
    assert.strictEqual(released.reason, 'released');
    assert.deepStrictEqual(lease.release(cwd, 'execute-task/T03', 'owner-good', acquired.generation), { ok: true, reason: 'already-released' });
  });
}

function testSameTokenRequestIsIdempotent() {
  sandbox(cwd => {
    const first = lease.acquire(cwd, 'plan-slice/S02', fixtureOptions(10, 'claude', { ownerToken: 'fixed-owner', requestId: 'retry-1' }));
    const repeated = lease.acquire(cwd, 'plan-slice/S02', fixtureOptions(11, 'codex', { ownerToken: 'fixed-owner', requestId: 'retry-1' }));
    assert.strictEqual(first.generation, repeated.generation);
    assert.strictEqual(repeated.reason, 'already-acquired');
    assert.strictEqual(disk(cwd, 'plan-slice/S02').host_runtime, 'claude');
    const denied = lease.acquire(cwd, 'plan-slice/S02', fixtureOptions(12, 'codex', { ownerToken: 'different-owner', requestId: 'retry-2' }));
    assert.strictEqual(denied.reason, 'lease-active');
    assertPublic(denied, 'claude');
    assert.strictEqual(lease.release(cwd, 'plan-slice/S02', first.owner_token, first.generation).reason, 'released');
  });
}

function testGraceBoundaryAndRecoveryAreClockControlled() {
  sandbox(cwd => {
    const first = lease.acquire(cwd, 'execute-task/T03', fixtureOptions(100, 'claude', { ownerToken: 'stale-owner' }));
    assert.strictEqual(lease.observe(cwd, 'execute-task/T03', { now: () => 201 }).reason, 'expired-awaiting-grace');
    const beforeGrace = lease.recover(cwd, 'execute-task/T03', { now: () => 224 });
    assert.strictEqual(beforeGrace.reason, 'expired-awaiting-grace');
    const atBoundary = lease.recover(cwd, 'execute-task/T03', { now: () => 225 });
    assert.strictEqual(atBoundary.reason, 'expired-awaiting-grace', 'expiry plus grace must be strictly passed');
    const recovered = lease.recover(cwd, 'execute-task/T03', { now: () => 226 });
    assert.strictEqual(recovered.reason, 'recovered');
    assert.strictEqual(recovered.previous.generation, first.generation);
    assertNoSecret(recovered.previous);
    assert.deepStrictEqual(lease.recover(cwd, 'execute-task/T03', { now: () => 226 }), { ok: true, reason: 'already-released' });
    const second = lease.acquire(cwd, 'execute-task/T03', fixtureOptions(227, 'codex', { ownerToken: 'next-owner' }));
    assert.notStrictEqual(second.generation, first.generation);
    assert.strictEqual(lease.release(cwd, 'execute-task/T03', first.owner_token, first.generation).reason, 'owner-mismatch');
    assert.strictEqual(lease.release(cwd, 'execute-task/T03', second.owner_token, second.generation).reason, 'released');
  });
}

function testHeartbeatWinsOnlyWhileItStillOwnsGeneration() {
  sandbox(cwd => {
    const original = lease.acquire(cwd, 'execute-task/T04', fixtureOptions(0, 'claude', { ownerToken: 'owner-one' }));
    const heartbeat = lease.heartbeat(cwd, 'execute-task/T04', original.owner_token, original.generation, fixtureOptions(130, 'codex'));
    assert.strictEqual(heartbeat.reason, 'renewed');
    assert.strictEqual(heartbeat.lease.expires_at, 230);
    const blockedRecovery = lease.recover(cwd, 'execute-task/T04', { now: () => 231 });
    assert.strictEqual(blockedRecovery.reason, 'expired-awaiting-grace');
    const recovery = lease.recover(cwd, 'execute-task/T04', { now: () => 256 });
    assert.strictEqual(recovery.reason, 'recovered');
    assert.deepStrictEqual(lease.heartbeat(cwd, 'execute-task/T04', original.owner_token, original.generation, fixtureOptions(257, 'claude')), { ok: false, reason: 'already-released' });
  });
}

function testUnicodePathsHaveOneLogicalLeaseFile() {
  sandbox(cwd => {
    const decomposed = ' execute-task/te\u0301ste 測試 ';
    const composed = 'execute-task/téste 測試';
    assert.strictEqual(lease.normalizeUnitKey(decomposed), composed);
    const acquired = lease.acquire(cwd, decomposed, fixtureOptions(1, 'claude', { ownerToken: 'unicode-owner' }));
    const competing = lease.acquire(cwd, composed, fixtureOptions(2, 'codex', { ownerToken: 'unicode-other' }));
    assert.strictEqual(competing.reason, 'lease-active');
    assert.strictEqual(lease.leaseFile(cwd, decomposed), lease.leaseFile(cwd, composed));
    assert(!path.basename(lease.leaseFile(cwd, composed)).includes('測試'));
    assert.notStrictEqual(lease.leaseFile(cwd, 'execute-task/AG'), lease.leaseFile(cwd, 'execute-task/Aa'), 'physical filenames must not fold encoded case');
    assert.strictEqual(lease.release(cwd, composed, acquired.owner_token, acquired.generation).reason, 'released');
  });
}

function testWindowsPublicationContention() {
  const Module = require('module'), mutex = require('./forge-lock.js');
  const filename = require.resolve('./forge-unit-lease.js');
  const source = fs.readFileSync(filename, 'utf8').replace(/^#![^\n]*\n/, '');
  function load(platform) {
    const copy = new Module(filename + '#publication-' + platform, module);
    copy.filename = filename; copy.paths = Module._nodeModulePaths(path.dirname(filename));
    copy._compile('const process = Object.create(global.process); Object.defineProperty(process,"platform",{value:' + JSON.stringify(platform) + '});\n' + source, filename);
    return copy.exports;
  }
  for (const scenario of ['EPERM-once', 'EACCES-once', 'EBUSY-twice', 'exhausted', 'non-Windows', 'other-io', 'lookalike', 'guard-lost', 'cleanup-failed', 'acquire', 'protected']) sandbox(cwd => {
    const api = load(scenario === 'non-Windows' ? 'linux' : 'win32'), unit = 'execute-task/publication';
    const held = scenario === 'acquire' ? null : api.acquire(cwd, unit, fixtureOptions(1, 'codex', { ownerToken: 'private-owner' }));
    const file = api.leaseFile(cwd, unit), before = held ? fs.readFileSync(file) : null;
    fs.mkdirSync(api.leasesDir(cwd), { recursive: true });
    const foreign = path.join(api.leasesDir(cwd), 'foreign.tmp'); fs.writeFileSync(foreign, 'foreign');
    const native = { rename: fs.renameSync, unlink: fs.unlinkSync, owned: mutex.assertOwned, wait: Atomics.wait };
    const injected = Object.assign(new Error('PRIVATE-IO-SECRET'), { code: scenario === 'lookalike' ? 'lease-publish-contended' : scenario === 'other-io' ? 'EIO' : scenario.startsWith('EACCES') ? 'EACCES' : scenario.startsWith('EBUSY') ? 'EBUSY' : 'EPERM' });
    let renames = 0, owned = 0, waited = false, temporary; const waits = [], renameChecks = [];
    let output;
    try {
      mutex.assertOwned = function (handle) { owned++; return !(scenario === 'guard-lost' && waited) && native.owned(handle); };
      Atomics.wait = function (array, index, expected, ms) { assert(array instanceof Int32Array); assert.equal(index, 0); assert.equal(expected, 0); waits.push(ms); waited = true; return 'timed-out'; };
      fs.renameSync = function (from, to) {
        if (to !== file) return native.rename.apply(this, arguments);
        assert(!temporary || from === temporary, 'retry uses the same temporary'); temporary = from; renames++; renameChecks.push(owned);
        const failures = scenario.endsWith('-once') ? 1 : scenario === 'EBUSY-twice' ? 2 : Infinity;
        if (renames <= failures) throw injected;
        return native.rename.apply(this, arguments);
      };
      fs.unlinkSync = function (target) { if (scenario === 'cleanup-failed' && target === temporary) throw Object.assign(new Error('PRIVATE-CLEANUP'), { code: 'EPERM' }); return native.unlink.apply(this, arguments); };
      const operation = () => scenario === 'acquire'
        ? api.acquire(cwd, unit, fixtureOptions(50, 'codex', { ownerToken: 'private-owner' }))
        : scenario === 'protected' ? api.openProtectedWindow(cwd, unit, 'private-owner', held.generation, { now: () => 50, durationMs: 1000 })
        : api.heartbeat(cwd, unit, 'private-owner', held.generation, fixtureOptions(50, 'codex'));
      if (['non-Windows', 'other-io', 'lookalike'].includes(scenario)) assert.throws(operation, error => error === injected);
      else if (scenario === 'guard-lost') assert.throws(operation, error => error.code === 'GUARD_LOST');
      else output = operation();
    } finally {
      fs.renameSync = native.rename; fs.unlinkSync = native.unlink; mutex.assertOwned = native.owned; Atomics.wait = native.wait;
    }
    assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign', 'cleanup preserves unrelated temporary');
    const success = ['EPERM-once', 'EACCES-once', 'EBUSY-twice'].includes(scenario);
    assert.deepEqual(waits, scenario.endsWith('-once') ? [50] : scenario === 'guard-lost' ? [50] : ['non-Windows', 'other-io', 'lookalike'].includes(scenario) ? [] : [50, 100]);
    assert.equal(renames, scenario.endsWith('-once') ? 2 : scenario === 'guard-lost' || ['non-Windows', 'other-io', 'lookalike'].includes(scenario) ? 1 : 3);
    assert(renameChecks.every((count, index) => count >= index + 2), 'live guard checked before each rename, including after waits');
    if (success) {
      assert.equal(output.reason, 'renewed'); assert.equal(output.generation, held.generation);
      const current = disk(cwd, unit); assert.equal(current.owner_token, 'private-owner'); assert.equal(current.generation, held.generation);
      assert.equal(current.acquired_at, 1); assert.equal(current.heartbeat_at, 50); assert.equal(current.expires_at, 150); assert.equal(current.grace_ms, 25);
    } else {
      if (output) { assert.deepEqual(output, { ok: false, reason: 'lease-publish-contended' }); assertNoSecret(output); assert(!JSON.stringify(output).includes('PRIVATE')); }
      if (before) assert(fs.readFileSync(file).equals(before), 'refused renewal retains the exact canonical bytes and expiry');
      else assert(!fs.existsSync(file), 'failed acquire publishes no lease');
    }
    assert.equal(fs.existsSync(temporary), scenario === 'cleanup-failed', 'own temporary cleaned unless cleanup itself refuses');
    const probe = mutex.acquireProcessSync(cwd, api.mutexName(unit), { retries: 1 }); assert(probe.release().ok, 'publication always releases its mutex');
    if (held) assert.equal(api.heartbeat(cwd, unit, 'private-owner', held.generation, fixtureOptions(60, 'codex')).reason, 'renewed', 'a later heartbeat can retry normally');
    else assert.equal(api.acquire(cwd, unit, fixtureOptions(60, 'codex', { ownerToken: 'private-owner' })).reason, 'acquired');
    const renewed = api.observe(cwd, unit, { now: () => 60 }); assert.equal(renewed.reason, 'lease-active');
    assert.equal(api.acquire(cwd, unit, fixtureOptions(60, 'codex', { ownerToken: 'private-owner' })).reason, 'already-acquired');
  });
}

function testFailpointsLeaveAtMostOneCanonicalRecord() {
  sandbox(cwd => {
    const unit = 'execute-task/failpoints';
    assert.throws(() => lease.acquire(cwd, unit, fixtureOptions(1, 'claude', { failpoint: point => point === 'before-write' })), /failpoint/);
    assert.strictEqual(lease.observe(cwd, unit).lease, null);
    assert.throws(() => lease.acquire(cwd, unit, fixtureOptions(2, 'claude', { failpoint: point => point === 'after-write-before-rename' })), /failpoint/);
    assert.strictEqual(lease.observe(cwd, unit).lease, null);
    const first = lease.acquire(cwd, unit, fixtureOptions(3, 'claude', { ownerToken: 'after-rename-owner' }));
    assert.throws(() => lease.heartbeat(cwd, unit, first.owner_token, first.generation, fixtureOptions(4, 'claude', { failpoint: point => point === 'after-rename' })), /failpoint/);
    const current = lease.observe(cwd, unit, { now: () => 4 });
    assert.strictEqual(current.reason, 'lease-active');
    assert.strictEqual(disk(cwd, unit).heartbeat_at, 4);
    const files = fs.readdirSync(lease.leasesDir(cwd)).filter(name => name.endsWith('.json'));
    assert.strictEqual(files.length, 1, 'canonical directory has one lease record');
    assert.strictEqual(lease.release(cwd, unit, first.owner_token, first.generation).reason, 'released');
  });
}

function testInvalidOrInterruptedRecordRecoversWithoutPromotingTemp() {
  sandbox(cwd => {
    const unit = 'execute-task/recover-corrupt';
    const file = lease.leaseFile(cwd, unit);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{half-json', 'utf8');
    fs.writeFileSync(path.join(path.dirname(file), `.${path.basename(file)}.orphan.tmp`), '{not-a-lease', 'utf8');
    const recovered = lease.recover(cwd, unit, { now: () => 1 });
    assert.strictEqual(recovered.reason, 'recovered');
    assert.strictEqual(fs.existsSync(file), false);
    const next = lease.acquire(cwd, unit, fixtureOptions(2, 'codex', { ownerToken: 'recovered-owner' }));
    assert.strictEqual(next.reason, 'acquired');
    assert.strictEqual(lease.release(cwd, unit, next.owner_token, next.generation).reason, 'released');
  });
}

function testRuntimeDirectionsAreSymmetric() {
  sandbox(cwd => {
    for (const [firstHost, secondHost] of [['claude', 'codex'], ['codex', 'claude']]) {
      const unit = `execute-task/${firstHost}-to-${secondHost}`;
      const first = lease.acquire(cwd, unit, fixtureOptions(10, firstHost, { ownerToken: `${firstHost}-owner` }));
      const second = lease.acquire(cwd, unit, fixtureOptions(11, secondHost, { ownerToken: `${secondHost}-owner` }));
      assert.strictEqual(first.reason, 'acquired');
      assert.strictEqual(second.reason, 'lease-active');
      assert.strictEqual(second.lease.host_runtime, firstHost);
      assert.strictEqual(lease.release(cwd, unit, first.owner_token, first.generation).reason, 'released');
    }
  });
}

function childAcquire(cwd, unit, hostRuntime, token, barrier) {
  const source = [
    "const fs=require('fs');",
    "const l=require(process.argv[1]);",
    "const cwd=process.argv[2],unit=process.argv[3],host=process.argv[4],token=process.argv[5],barrier=process.argv[6];",
    "while(!fs.existsSync(barrier)){}",
    "const r=l.acquire(cwd,unit,{hostRuntime:host,ownerToken:token,ttlMs:5000,graceMs:100});",
    "process.stdout.write(JSON.stringify(r));"
  ].join('');
  return new Promise((resolve, reject) => {
    const processChild = childProcess.spawn(process.execPath, [
      '-e', source, path.join(__dirname, 'forge-unit-lease.js'), cwd, unit, hostRuntime, token, barrier,
    ], { shell: false });
    let output = ''; let error = '';
    processChild.stdout.on('data', data => { output += data; });
    processChild.stderr.on('data', data => { error += data; });
    processChild.on('error', reject);
    processChild.on('exit', code => resolve({ code, output, error }));
  });
}

async function testRealMultiProcessContention() {
  const cwd = temporary();
  const barrier = path.join(cwd, 'start barrier');
  try {
    const unit = 'execute-task/contended-測試';
    const attempts = [
      childAcquire(cwd, unit, 'claude', 'claude-process-owner', barrier),
      childAcquire(cwd, unit, 'codex', 'codex-process-owner', barrier),
      childAcquire(cwd, unit, 'claude', 'claude-process-owner-2', barrier),
      childAcquire(cwd, unit, 'codex', 'codex-process-owner-2', barrier),
    ];
    fs.writeFileSync(barrier, 'go', 'utf8');
    const results = await Promise.all(attempts);
    assert(results.every(entry => entry.code === 0 || entry.code === 1), 'CLI uses only success or contention exits');
    const parsed = results.map(entry => {
      assert.strictEqual(entry.error, '');
      return JSON.parse(entry.output);
    });
    const winners = parsed.filter(entry => entry.ok && entry.reason === 'acquired');
    const losers = parsed.filter(entry => !entry.ok && entry.reason === 'lease-active');
    assert.strictEqual(winners.length, 1, `exactly one durable winner: ${JSON.stringify(parsed)}`);
    assert.strictEqual(losers.length, 3, `all other owners are rejected: ${JSON.stringify(parsed)}`);
    for (const loser of losers) assertNoSecret(loser.lease);
  } finally { remove(cwd); }
}

function testInputBoundaryRejectsUnsafeValues() {
  sandbox(cwd => {
    assert.throws(() => lease.acquire(cwd, '', fixtureOptions(1, 'claude')), /unit inválida/);
    assert.throws(() => lease.acquire(cwd, 'safe\u0000unsafe', fixtureOptions(1, 'claude')), /unit inválida/);
    assert.throws(() => lease.acquire(cwd, 'safe', fixtureOptions(1, 'unknown-runtime')), /invalid-host-runtime/);
    assert.throws(() => lease.acquire(cwd, 'safe', fixtureOptions(1, 'claude', { session: '' })), /session inválido/);
    assert.throws(() => lease.acquire(cwd, 'safe', fixtureOptions(1, 'claude', { ttlMs: 0 })), /ttl deve ser positivo/);
  });
}

function testAcquirePerformsSafeRecoveryAfterGrace() {
  sandbox(cwd => {
    const unit = 'execute-task/acquire-recovery';
    const old = lease.acquire(cwd, unit, fixtureOptions(10, 'claude', { ownerToken: 'old-owner' }));
    const before = lease.acquire(cwd, unit, fixtureOptions(135, 'codex', { ownerToken: 'early-owner' }));
    assert.strictEqual(before.reason, 'expired-awaiting-grace');
    const successor = lease.acquire(cwd, unit, fixtureOptions(136, 'codex', { ownerToken: 'new-owner' }));
    assert.strictEqual(successor.reason, 'acquired');
    assert.strictEqual(successor.recovered.generation, old.generation);
    assert.strictEqual(successor.lease.host_runtime, 'codex');
    assert.notStrictEqual(successor.generation, old.generation);
    assert.deepStrictEqual(lease.release(cwd, unit, old.owner_token, old.generation), { ok: false, reason: 'owner-mismatch' });
    assert.strictEqual(lease.release(cwd, unit, successor.owner_token, successor.generation).reason, 'released');
  });
}

function testPidAndRunMetadataCannotAuthorizeTakeover() {
  sandbox(cwd => {
    const unit = 'execute-task/no-pid-authorization';
    const held = lease.acquire(cwd, unit, fixtureOptions(20, 'claude', { ownerToken: 'pid-owner' }));
    const file = lease.leaseFile(cwd, unit);
    const record = disk(cwd, unit);
    record.holder_pid = process.pid;
    record.holder_run_id = 'apparently-active-run';
    fs.writeFileSync(file, JSON.stringify(record), 'utf8');
    const blocked = lease.acquire(cwd, unit, fixtureOptions(21, 'codex', { ownerToken: 'not-authorized' }));
    assert.strictEqual(blocked.reason, 'lease-active');
    const recovered = lease.recover(cwd, unit, { now: () => 146 });
    assert.strictEqual(recovered.reason, 'recovered');
    assert.strictEqual(recovered.previous.generation, held.generation);
    assert.strictEqual(lease.observe(cwd, unit, { now: () => 146 }).lease, null);
  });
}

function testObjectAndStringUnitFormsNeverCreateParallelPaths() {
  sandbox(cwd => {
    const objectUnit = { type: 'complete-slice', id: 'S02' };
    const stringUnit = 'complete-slice/S02';
    assert.strictEqual(lease.mutexName(objectUnit), lease.mutexName(stringUnit));
    const one = lease.acquire(cwd, objectUnit, fixtureOptions(1, 'claude', { ownerToken: 'object-owner' }));
    const two = lease.acquire(cwd, stringUnit, fixtureOptions(2, 'codex', { ownerToken: 'string-owner' }));
    assert.strictEqual(two.reason, 'lease-active');
    assert.strictEqual(fs.readdirSync(lease.leasesDir(cwd)).filter(name => name.endsWith('.json')).length, 1);
    assert.strictEqual(lease.release(cwd, stringUnit, one.owner_token, one.generation).reason, 'released');
  });
}

function testProtocolAndSchemaReasonCodesDoNotDrift() {
  // The schema is a wire contract: keep storage, public status, and result
  // reason codes coupled to the executable module rather than a prose-only
  // promise. This remains dependency-free on every supported host.
  const schemaPath = path.join(__dirname, '..', 'schemas', 'forge-unit-lease.schema.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  assert.strictEqual(schema.$defs.protocolVersion.const, lease.PROTOCOL_VERSION);
  const declared = schema.$defs.reasonCode.enum.slice().sort();
  assert.deepStrictEqual(declared, lease.REASON_CODES.slice().sort());
  assert(schema.$defs.leaseRecord.required.includes('owner_token'));
  assert(schema.$defs.publicLease.required.includes('owner'));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(schema.$defs.publicLease.properties, 'owner_token'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(schema.$defs.publicLease.properties, 'request_id'), false);
}

function testCliProducesMachineReadableResults() {
  // Keep the CLI boundary usable by non-Node orchestration hosts as well.
  sandbox(cwd => {
    const script = path.join(__dirname, 'forge-unit-lease.js');
    const acquired = childProcess.spawnSync(process.execPath, [
      script, '--acquire', 'execute-task/cli', '--cwd', cwd, '--host', 'claude', '--token', 'cli-owner', '--ttl', '500', '--grace', '50',
    ], { encoding: 'utf8', shell: false });
    assert.strictEqual(acquired.status, 0, acquired.stderr);
    const parsed = JSON.parse(acquired.stdout);
    assert.strictEqual(parsed.reason, 'acquired');
    const observed = childProcess.spawnSync(process.execPath, [
      script, '--observe', 'execute-task/cli', '--cwd', cwd,
    ], { encoding: 'utf8', shell: false });
    assert.strictEqual(observed.status, 0, observed.stderr);
    const publicResult = JSON.parse(observed.stdout);
    assert.strictEqual(publicResult.reason, 'lease-active');
    assertNoSecret(publicResult.lease);
    const rejected = childProcess.spawnSync(process.execPath, [
      script, '--release', 'execute-task/cli', '--cwd', cwd, '--token', 'wrong', '--generation', parsed.generation,
    ], { encoding: 'utf8', shell: false });
    assert.strictEqual(rejected.status, 1);
    const released = childProcess.spawnSync(process.execPath, [
      script, '--release', 'execute-task/cli', '--cwd', cwd, '--token', 'cli-owner', '--generation', parsed.generation,
    ], { encoding: 'utf8', shell: false });
    assert.strictEqual(released.status, 0, released.stderr);
    assert.strictEqual(JSON.parse(released.stdout).reason, 'released');
  });
}

function testLegacyOmissionUsesRuntimeBoundaryWithoutBackfill() {
  sandbox(cwd => {
    const unit = 'execute-task/legacy-input';
    const acquired = lease.acquire(cwd, unit, {
      now: () => 1,
      ttlMs: 100,
      graceMs: 25,
      ownerToken: 'legacy-owner',
    });
    assert.strictEqual(acquired.reason, 'acquired');
    assert.strictEqual(acquired.lease.host_runtime, 'claude');
    assert.strictEqual(disk(cwd, unit).session, null);
    const after = lease.observe(cwd, unit, { now: () => 2 });
    assert.strictEqual(after.lease.host_runtime, 'claude');
    assert.strictEqual(after.lease.session, null);
    assert.strictEqual(lease.release(cwd, unit, acquired.owner_token, acquired.generation).reason, 'released');
  });
}

function testObservationDoesNotMutateOrRecoverLease() {
  sandbox(cwd => {
    const unit = 'execute-task/passive-observer';
    const held = lease.acquire(cwd, unit, fixtureOptions(1, 'claude', { ownerToken: 'observer-owner' }));
    const expired = lease.observe(cwd, unit, { now: () => 127 });
    assert.strictEqual(expired.reason, 'recovered');
    assert.strictEqual(expired.lease.recoverable, true);
    assert.strictEqual(disk(cwd, unit).generation, held.generation, 'observe cannot take over or delete a lease');
    const ownerHeartbeat = lease.heartbeat(cwd, unit, held.owner_token, held.generation, fixtureOptions(128, 'codex'));
    assert.strictEqual(ownerHeartbeat.reason, 'renewed');
    assert.strictEqual(lease.observe(cwd, unit, { now: () => 129 }).reason, 'lease-active');
    assert.strictEqual(lease.release(cwd, unit, held.owner_token, held.generation).reason, 'released');
  });
}

function testRequestBoundReleaseAndSuccessor() {
  sandbox(cwd => {
    const unit = 'execute-task/request-bound';
    const options = fixtureOptions(1, 'codex', { ownerToken: 'owner', requestId: 'r'.repeat(1500) });
    const acquired = lease.acquire(cwd, unit, options);
    assert.strictEqual(lease.acquire(cwd, unit, options).reason, 'already-acquired');
    assert.strictEqual(lease.release(cwd, unit, 'owner', acquired.generation, { requestId: 'wrong' }).reason, 'owner-mismatch');
    assert.strictEqual(disk(cwd, unit).request_id, options.requestId);
    const child = childProcess.spawnSync(process.execPath, ['-e', `
      const fs = require('fs'); const lock = require(process.argv[1]); const lease = require(process.argv[2]);
      const cwd = process.argv[3], unit = process.argv[4];
      const guard = lock.acquireSync(cwd, lease.mutexName(unit));
      try { const file = lease.leaseFile(cwd, unit); const record = JSON.parse(fs.readFileSync(file));
        record.request_id = 'successor-request'; fs.writeFileSync(file, JSON.stringify(record));
      } finally { guard.release(); }
    `, path.join(__dirname, 'forge-lock.js'), path.join(__dirname, 'forge-unit-lease.js'), cwd, unit], { encoding: 'utf8' });
    assert.strictEqual(child.status, 0, child.stderr);
    assert.strictEqual(lease.release(cwd, unit, 'owner', acquired.generation, { requestId: options.requestId }).reason, 'owner-mismatch');
    assert.strictEqual(disk(cwd, unit).request_id, 'successor-request', 'the losing rollback retains the successor request');
    assert.strictEqual(lease.release(cwd, unit, 'owner', acquired.generation, { requestId: 'successor-request' }).reason, 'released');
    assert.strictEqual(lease.release(cwd, unit, 'owner', acquired.generation).reason, 'already-released', 'legacy four-argument API remains idempotent');
  });
}

async function main() {
  await test('interruption cannot release with a serialized or foreign authority', () => sandbox(cwd => {
    fs.mkdirSync(path.join(cwd, '.gsd'), { recursive: true });
    const held = lease.acquire(cwd, 'plan-slice/S02', { ownerToken: 'old', hostRuntime: 'codex' });
    const original = fs.readFileSync(lease.leaseFile(cwd, 'plan-slice/S02'));
    lease.withTerminalGuard(cwd, 'plan-slice/S02', guard => {
      for (const authority of [{}, { approved: true, generation: held.generation }, JSON.parse(JSON.stringify({}))]) {
        assert.throws(() => lease.releaseInterrupted(guard, authority, cwd, 'plan-slice/S02'), error => error.code === 'owner-interruption-authority-required');
        assert(fs.readFileSync(lease.leaseFile(cwd, 'plan-slice/S02')).equals(original));
      }
    });
  }));
  console.log(`forge-unit-lease tests on ${process.platform}`);
  await test('persisted shape and sanitized observe', testPersistedShapeAndSanitizedObserve);
  await test('owner token and generation authorize lifecycle', testOwnerTokenAndGenerationAreAuthorization);
  await test('same owner token and request are idempotent', testSameTokenRequestIsIdempotent);
  await test('grace boundary and recovery are clock controlled', testGraceBoundaryAndRecoveryAreClockControlled);
  await test('heartbeat does not survive a recovered generation', testHeartbeatWinsOnlyWhileItStillOwnsGeneration);
  await test('Unicode unit keys map to one cross-platform lease path', testUnicodePathsHaveOneLogicalLeaseFile);
  await test('Windows publication contention is bounded, private and ownership fenced', testWindowsPublicationContention);
  await test('failpoints preserve a single canonical record', testFailpointsLeaveAtMostOneCanonicalRecord);
  await test('invalid and interrupted records are recoverable', testInvalidOrInterruptedRecordRecoversWithoutPromotingTemp);
  await test('Claude and Codex directions obey the same lease rule', testRuntimeDirectionsAreSymmetric);
  await test('real Node processes contend for exactly one durable lease', testRealMultiProcessContention);
  await test('input boundary rejects unsafe values', testInputBoundaryRejectsUnsafeValues);
  await test('acquire performs recovery only after expiry plus grace', testAcquirePerformsSafeRecoveryAfterGrace);
  await test('PID and run metadata cannot authorize takeover', testPidAndRunMetadataCannotAuthorizeTakeover);
  await test('object and string forms use one lease path', testObjectAndStringUnitFormsNeverCreateParallelPaths);
  await test('schema and module reason codes do not drift', testProtocolAndSchemaReasonCodesDoNotDrift);
  await test('CLI returns machine-readable lifecycle results', testCliProducesMachineReadableResults);
  await test('legacy omission stays at the runtime input boundary', testLegacyOmissionUsesRuntimeBoundaryWithoutBackfill);
  await test('observation is passive even after expiry and grace', testObservationDoesNotMutateOrRecoverLease);
  await test('request-bound rollback refuses a successor published by another process', testRequestBoundReleaseAndSuccessor);
  await test('protected window is bounded, opaque, read-only and never revives an expired owner', testProtectedWindow);
  await test('protected window authoring binds the exact guarded lease rename', testProtectedWindowAuthoring);
  await test('terminal handle releases exact expired generation and proves absence without renewal', () => sandbox(cwd => {
    const unit = 'execute-task/terminal', held = lease.acquire(cwd, unit, fixtureOptions(1, 'codex', { ownerToken: 'terminal-owner' }));
    const before = fs.readFileSync(lease.leaseFile(cwd, unit));
    let escaped;
    lease.withTerminalGuard(cwd, unit, handle => {
      escaped = handle;
      assert.strictEqual(lease.inspectTerminal(handle, cwd, unit, 'terminal-owner', held.generation).present, true);
      assert.strictEqual(lease.releaseTerminal(handle, cwd, unit, 'foreign', held.generation).ok, false);
      assert.deepStrictEqual(fs.readFileSync(lease.leaseFile(cwd, unit)), before);
      assert(lease.releaseTerminal(handle, cwd, unit, 'terminal-owner', held.generation).ok);
      assert.strictEqual(lease.releaseTerminal(handle, cwd, unit, 'terminal-owner', held.generation).present, false);
    });
    assert.throws(() => lease.assertTerminalGuard(escaped, cwd, unit), /guard|GUARD/i);
    assert.throws(() => lease.assertTerminalGuard({}, cwd, unit), /guard|GUARD/i);
  }));
  await test('protected window covers the standard tier ceiling plus grace', testProtectedWindowCoversTierCeiling);
  console.log('forge-unit-lease tests passed');
}

function testProtectedWindow() {
  sandbox(cwd => {
    let now = 10;
    const unit = 'execute-task/window', held = lease.acquire(cwd, unit, fixtureOptions(now, 'codex', { ownerToken: 'held' }));
    const open = () => lease.openProtectedWindow(cwd, unit, 'held', held.generation, { now: () => now, durationMs: 200 });
    assert.strictEqual(lease.openProtectedWindow(cwd, unit, 'foreign', held.generation, { durationMs: 1 }).ok, false);
    const window = open(), file = lease.leaseFile(cwd, unit), bytes = fs.readFileSync(file, 'utf8');
    assert(window.ok);
    assert.strictEqual(window.generation, held.generation);
    for (now of [20, 100, 209]) { assert(window.heartbeat().ok); assert.strictEqual(fs.readFileSync(file, 'utf8'), bytes); }
    lease.assertProtectedWindow(window, cwd, unit);
    assert.throws(() => lease.assertProtectedWindow(JSON.parse(JSON.stringify(window)), cwd, unit), /window-invalid/);
    assert.throws(() => lease.assertProtectedWindow(window, cwd, 'foreign'), /window-invalid/);
    now = 210;
    assert.strictEqual(window.check().ok, false);
    assert.strictEqual(window.close().ok, false);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), bytes, 'expiry and close must never revive ownership');
    assert.strictEqual(open().reason, 'expired-awaiting-grace');
    // The bound follows the largest tier safety ceiling plus grace (was 300000).
    assert.strictEqual(MAX_PROTECTED_WINDOW_MS, 5460000);
    for (const durationMs of [0, -1, Infinity, 1.5, MAX_PROTECTED_WINDOW_MS + 1]) assert.throws(() => lease.openProtectedWindow(cwd, unit, 'held', held.generation, { durationMs }), /duration/);
    now = 236;
    const replacement = lease.acquire(cwd, unit, fixtureOptions(now, 'claude', { ownerToken: 'replacement' }));
    assert(replacement.ok);
    assert.strictEqual(open().ok, false);
    const next = lease.openProtectedWindow(cwd, unit, replacement.owner_token, replacement.generation, { now: () => now, durationMs: 50 });
    try { throw Error('fixture failure'); } catch (_) { /* cleanup is mandatory even on failure */ } finally { next.close(); }
    assert.throws(() => lease.assertProtectedWindow(next, cwd, unit), /window-invalid/);
    const active = lease.openProtectedWindow(cwd, unit, replacement.owner_token, replacement.generation, { now: () => now, durationMs: 50 });
    lease.release(cwd, unit, replacement.owner_token, replacement.generation);
    assert.strictEqual(active.heartbeat().ok, false, 'release/replacement invalidates a live handle');
  });
}

function testProtectedWindowAuthoring() {
  sandbox(cwd => {
    const owner = fs.realpathSync.native(cwd), unit = 'execute-task/authored-window', token = 'held';
    const withMutation = action => require('./forge-owner-transport-window').withMutation(owner, action);
    const held = lease.acquire(owner, unit, fixtureOptions(10, 'codex', { ownerToken: token }));
    const file = lease.leaseFile(owner, unit);
    const old = lease.openProtectedWindow(owner, unit, token, held.generation, { now: () => 10, durationMs: 200 });
    const record = disk(owner, unit), before = Buffer.from(JSON.stringify(record) + '\r\n');
    fs.writeFileSync(file, before);
    const open = (authorWrite, { time = 20, ...options } = {}) => lease.openProtectedWindow(owner, unit, token, held.generation,
      { now: () => time, durationMs: 300, authorWrite, ...options });
    const checkCode = (action, code) => assert.throws(action, error => error.code === code);
    const blocked = () => assert.fail('unapproved lease operation cannot reach author');
    checkCode(() => open(blocked), 'reconciliation-lock-handle-required');
    const expected = Buffer.from(JSON.stringify({ ...record, heartbeat_at: 20, expires_at: 320 }, null, 2) + '\n');
    let escaped;
    const renewed = withMutation(() => open((proof, publishLease) => {
      assert(old.heartbeat().ok);
      assert.deepEqual(fs.readFileSync(file), before);
      checkCode(() => lease.inspectProtectedLeaseWrite({ ...proof }, publishLease), 'protected-lease-write-proof-required');
      checkCode(() => lease.inspectProtectedLeaseWrite(proof, () => {}), 'protected-lease-write-proof-required');
      const change = lease.inspectProtectedLeaseWrite(proof, publishLease);
      assert.deepEqual(change, {
        owner, unit, generation: held.generation, path: path.relative(owner, file).split(path.sep).join('/'),
        beforeBytes: before, afterBytes: expected,
      });
      change.afterBytes.fill(0);
      publishLease();
      assert.deepEqual(fs.readFileSync(file), expected);
      escaped = publishLease;
    }));
    assert(renewed.ok);
    assert(old.close().ok);
    assert(renewed.heartbeat().ok);
    checkCode(escaped, 'protected-lease-write-proof-required');
    withMutation(() => {
      assert(open(blocked).ok, 'byte-identical renewal needs no author');
      const borrowed = open(blocked, { reuseExisting: true });
      assert(borrowed.borrowed);
      assert(borrowed.close().ok);
      assert.equal(open(blocked, { time: 320 }).reason, 'expired-awaiting-grace');
      checkCode(() => open(async () => {}, { time: 30 }), 'protected-lease-write-sync-required');
      checkCode(() => open(() => Promise.resolve(), { time: 30 }), 'protected-lease-write-sync-required');
      checkCode(() => open((proof, publishLease) => { escaped = publishLease; }, { time: 30 }), 'protected-lease-write-publication-required');
      checkCode(escaped, 'protected-lease-write-proof-required');
      let clock = 30;
      checkCode(() => open((proof, publishLease) => { clock = 320; publishLease(); }, { now: () => clock }), 'protected-lease-write-expired');
      assert.deepEqual(fs.readFileSync(file), expected);
      const changed = Buffer.concat([expected, Buffer.from(' ')]);
      checkCode(() => open((proof, publishLease) => publishLease(), { time: 30, failpoint(point) {
        if (point === 'after-write-before-rename') fs.writeFileSync(file, changed);
      } }), 'protected-lease-write-unstable');
      assert.deepEqual(fs.readFileSync(file), changed, 'late competing write survives');
      checkCode(() => open((proof, publishLease) => {
        publishLease();
        checkCode(publishLease, 'protected-lease-write-already-published');
      }, { time: 30 }), 'protected-lease-write-already-published');
      assert.equal(disk(owner, unit).heartbeat_at, 30, 'first durable write is not rolled back');
    });
    renewed.close();
  });
}

function testProtectedWindowCoversTierCeiling() {
  sandbox(cwd => {
    let now = 1000;
    const unit = 'execute-task/long-window', held = lease.acquire(cwd, unit, fixtureOptions(now, 'claude', { ownerToken: 'held' }));
    assert(held.ok);
    const before = JSON.parse(fs.readFileSync(lease.leaseFile(cwd, unit), 'utf8')).expires_at;
    const durationMs = 1800000 + 60000; // standard ceiling + grace
    const window = lease.openProtectedWindow(cwd, unit, 'held', held.generation, { now: () => now, durationMs });
    assert(window.ok);
    assert.strictEqual(window.deadline_at, 1000 + durationMs);
    const record = JSON.parse(fs.readFileSync(lease.leaseFile(cwd, unit), 'utf8'));
    assert.strictEqual(record.expires_at, Math.max(before, 1000 + durationMs));
    now = 1000 + 1800000;
    assert.strictEqual(window.check().reason, 'lease-active');
    lease.assertProtectedWindow(window, cwd, unit);
    now = 1000 + 1860000;
    assert.strictEqual(window.check().reason, 'owner-mismatch');
    assert.throws(() => lease.assertProtectedWindow(window, cwd, unit), /window-invalid/);
    const max = lease.openProtectedWindow(cwd, unit, 'held', held.generation, { now: () => 1000, durationMs: MAX_PROTECTED_WINDOW_MS });
    assert(max.ok, 'the largest tier ceiling plus grace is accepted');
    max.close();
  });
  // Use the ACTUAL private Activity derivation with the actual canonical
  // profile cap and worker resolver; no copy of the production arithmetic.
  const Module = require('module'), activityFile = require.resolve('./forge-protected-owner-activity');
  const activitySource = fs.readFileSync(activityFile, 'utf8'), copy = new Module(activityFile + '#owner-clock-data', module);
  copy.filename = activityFile;copy.paths = Module._nodeModulePaths(path.dirname(activityFile));
  copy._compile(activitySource + '\nmodule.exports.__ownerClockData = nativeOwnerProtectionWindow;\n', activityFile);
  const derive = copy.exports.__ownerClockData, timeout = require('./forge-worker-timeout');
  const route = Object.freeze({ tier: 'standard', workers_timeout: 1800, workers_timeout_source: 'tier-default' });
  const beforeRoute = JSON.stringify(route), workerMs = timeout.ceilingFromRoute(route).ms, plan = derive(route, true);
  assert.strictEqual(workerMs, 1800000);assert.strictEqual(plan.worker_ceiling_ms, workerMs);
  assert.strictEqual(plan.preparation_ms, require('./forge-native-host-profile').prepareTimeoutCapMs());
  assert.strictEqual(plan.duration_ms, 3660000);assert.strictEqual(plan.composite_covered, true);
  assert.strictEqual(derive(route, false).duration_ms, 1860000, 'nonlive profile protection is unchanged');
  assert.strictEqual(JSON.stringify(route), beforeRoute, 'no route/worker budget mutation');
  const maximum = derive({ ...route, workers_timeout: 5400, workers_timeout_source: 'explicit' }, true);
  assert.strictEqual(maximum.duration_ms, MAX_PROTECTED_WINDOW_MS);assert.strictEqual(maximum.worker_ceiling_ms, 5400000);
  assert.strictEqual(maximum.composite_covered, false, 'legacy max91 is not a full prep30 plus worker90 grant');
  assert.strictEqual(derive({ ...route, workers_timeout: 3600, workers_timeout_source: 'explicit' }, true).composite_covered, true);
  assert.throws(() => derive({ ...route, workers_timeout: 5401, workers_timeout_source: 'explicit' }, true),
    error => error.code === 'protected-owner-window-ceiling-unsupported', 'reject above old maximum BEFORE clamping');
  sandbox(cwd => {
    let now = 1000;const openedAt = now;
    const acquire = (unit, token) => {const held = lease.acquire(cwd, unit, fixtureOptions(now, 'claude', { ownerToken: token }));assert(held.ok);return held;};
    const unit = 'execute-task/preparation-and-work', held = acquire(unit, 'owner-clock');
    const active = lease.openProtectedWindow(cwd, unit, 'owner-clock', held.generation, { now: () => now, durationMs: plan.duration_ms });
    const expiryUnit = 'execute-task/exact-owner-expiry', expiryHeld = acquire(expiryUnit, 'owner-expiry');
    const expiry = lease.openProtectedWindow(cwd, expiryUnit, 'owner-expiry', expiryHeld.generation, { now: () => now, durationMs: plan.duration_ms });
    const oldUnit = 'execute-task/old-worker-only', oldHeld = acquire(oldUnit, 'old-window');
    const old = lease.openProtectedWindow(cwd, oldUnit, 'old-window', oldHeld.generation, { now: () => now, durationMs: timeout.protectedWindowMs(workerMs).duration_ms });
    assert(active.ok && expiry.ok && old.ok);assert.strictEqual(active.deadline_at, openedAt + plan.duration_ms);
    const leaseFile = lease.leaseFile(cwd, unit), retained = fs.readFileSync(leaseFile, 'utf8');
    now += 23 * 60000;assert(active.heartbeat().ok && old.heartbeat().ok, '23min preparation alone is not worker completion');
    assert.throws(() => lease.openProtectedWindow(cwd, unit, 'foreign', held.generation, { now: () => now, durationMs: 60000, reuseExisting: true }), /protected-window-active/);
    assert.throws(() => lease.openProtectedWindow(cwd, unit, 'owner-clock', held.generation, { now: () => now, durationMs: plan.duration_ms, reuseExisting: true }), /protected-window-active/, 'reuse cannot restart a full span after preparation');
    const borrowed = lease.openProtectedWindow(cwd, unit, 'owner-clock', held.generation, { now: () => now, durationMs: 60000, reuseExisting: true });
    assert(borrowed.ok && borrowed.borrowed);assert.strictEqual(borrowed.deadline_at, active.deadline_at);assert(borrowed.close().ok);
    now += 15 * 60000;assert.strictEqual(old.check().ok, false, 'old31min protection expires during the same run');
    assert(now > openedAt + 1860000);assert.strictEqual(timeout.ceilingFromRoute(route).ms, workerMs);
    assert(active.heartbeat().ok);lease.assertProtectedWindow(active, cwd, unit);assert.strictEqual(fs.readFileSync(leaseFile, 'utf8'), retained, 'checks do not rewrite or extend the protected lease');
    assert(active.close().ok, 'same Owner can settle at38min while the original worker30 budget remains unchanged');
    now = expiry.deadline_at - 1;assert(expiry.check().ok);now++;
    const expiredFile = lease.leaseFile(cwd, expiryUnit), expiredBytes = fs.readFileSync(expiredFile, 'utf8');
    assert.strictEqual(expiry.heartbeat().ok, false);assert.throws(() => lease.assertProtectedWindow(expiry, cwd, expiryUnit), /window-invalid/);
    assert.strictEqual(lease.openProtectedWindow(cwd, expiryUnit, 'owner-expiry', expiryHeld.generation, { now: () => now, durationMs: plan.duration_ms, reuseExisting: true }).reason, 'expired-awaiting-grace');
    assert.strictEqual(fs.readFileSync(expiredFile, 'utf8'), expiredBytes, 'expiry/reuse cannot rebase or revive a handle');
  });
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
