#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const tree = require('./forge-process-tree');
const custody = require('./forge-interrupted-sidecar-custody');
const { digest, key } = require('./forge-code-roots');

const [mode, directory] = process.argv.slice(2);
const binding = Object.freeze({ dispatch_id: 'fixture-614', fingerprint: 'retained-custody-fixture',
  recovery_identity_sha256: 'a'.repeat(64), unit: 'execute-task/T01', claim_generation: 2, lease_generation: 3 });
const BEFORE = '1'.repeat(64), PUBLICATION = '2'.repeat(64), WRONG = '3'.repeat(64);
const ZERO = '0'.repeat(64);
const PROOF_SHA_FIELDS = ['record_sha256', 'journal_sha256', 'binding_sha256', 'retained_origin_sha256'];
const EPOCH_BINDING = Object.freeze({ operation_sha256: digest('exact publication operation'), actor_sha256: digest('exact publication actor') });

function inputs(lab, reviewFix = false) {
  const owner = path.join(lab, 'owner'), code = path.join(lab, 'code');
  const resultFile = path.join(lab, 'attempt');
  if (reviewFix) return { binding: { ...binding, unit: 'review-fix/S01', lease_generation: null }, resultFile,
    recordFile: resultFile + '.process-tree.jsonl', roots: [owner, code], retainedOrigin: { profile: 'svn-review-fix-v1', owner,
      request_sha256: 'b'.repeat(64), receipt_sha256: 'c'.repeat(64), claim_sha256: 'd'.repeat(64),
      admission_identity_sha256: 'e'.repeat(64), reset_sha256: 'f'.repeat(64), worker_profile_sha256: '9'.repeat(64) } };
  return { binding, resultFile, recordFile: resultFile + '.process-tree.jsonl', roots: [owner, code],
    retainedOrigin: { owner, request_sha256: 'b'.repeat(64), receipt_sha256: 'c'.repeat(64),
      claim_sha256: 'd'.repeat(64), begin_key: 'fixture-begin-614', begin_sha256: 'e'.repeat(64),
      coordination_generation: 'fixture-owner-lock-614' } };
}

function loaded(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function until(inspect, label, time = 20000) {
  const deadline = Date.now() + time;
  while (Date.now() < deadline) {
    const value = inspect();
    if (value) return value;
    await delay(125);
  }
  throw new Error('Timed out: ' + label);
}

async function prepare(lab) {
  const preparation = await tree.prepareCustody({ temp: lab });
  assert.equal(tree.preparationStatus(preparation).available, true, JSON.stringify(tree.preparationStatus(preparation)));
  const expected = path.join(lab, 'ForgeInterruptedSidecar-v1'), existed = fs.existsSync(expected);
  assert.equal(tree.retainedCustodyVault(preparation), expected);
  assert.equal(fs.existsSync(expected), existed, 'vault locator is read-only');
  assert.throws(() => tree.retainedCustodyVault({}), { code: 'process-tree-custody-unproved' });
  return preparation;
}

function producerFixtureIdentity(lab) {
  return { attempt_sha256: digest('original attempt'), anchor_sha256: digest('original virgin producer anchor'),
    result_file_sha256: digest(key(inputs(lab).resultFile)) };
}

function fixtureProducerTransition(lab, seq, phase) {
  return { kind: 'managed-held-producer-v1', owner: inputs(lab).roots[0], ...producerFixtureIdentity(lab),
    sequence: seq, row_sha256: digest('producer row ' + seq), previous_row_sha256: seq === 1 ? null : digest('producer row ' + (seq - 1)),
    path: '.gsd/forge/events.jsonl', surface_id: 'owner-events', writer: 'scripts/forge-unit-sidecar.js#appendProtectedOwnerEvents',
    before_sha256: digest('before bytes ' + seq), after_sha256: digest('after bytes ' + seq),
    before_journal_sha256: seq === 1 ? null : digest('producer journal ' + (seq - 1)), after_journal_sha256: digest('producer journal ' + seq),
    phase };
}

function exerciseManagedProducer(handle, lab, stage) {
  const prepared = fixtureProducerTransition(lab, stage, 'prepare'), confirmed = { ...prepared, phase: 'confirm' };
  const checkAck = (verb, value) => ({ phase: verb, challenge_sha256: digest(value) });
  if (stage === 1) {
    const identity = producerFixtureIdentity(lab);
    assert.throws(() => tree.initializeRetainedProducer({}, identity), { code: 'process-tree-custody-unproved' });
    assert.throws(() => tree.initializeRetainedProducer(handle, { ...identity, result_file_sha256: WRONG }),
      { code: 'process-tree-binding-mismatch' });
    assert.deepEqual(tree.initializeRetainedProducer(handle, identity), { status: 'initialized' });
    assert.throws(() => tree.initializeRetainedProducer(handle, { ...identity, anchor_sha256: WRONG }),
      { code: 'process-tree-binding-mismatch' });
  } else {
    assert.throws(() => tree.prepareRetainedProducer(handle, { ...prepared, previous_row_sha256: WRONG }),
      { code: 'process-tree-binding-mismatch' });
    assert.throws(() => tree.prepareRetainedProducer(handle, { ...prepared, before_journal_sha256: WRONG }),
      { code: 'process-tree-binding-mismatch' });
  }
  assert.throws(() => tree.confirmRetainedProducer(handle, confirmed), { code: 'process-tree-binding-mismatch' });
  assert.throws(() => tree.prepareRetainedProducer(handle, { ...prepared, writer: 'unverified-synthetic-producer' }),
    { code: 'process-tree-binding-mismatch' });
  assert.deepEqual(tree.prepareRetainedProducer(handle, prepared), checkAck('prepare', prepared));
  assert.deepEqual(tree.prepareRetainedProducer(handle, prepared), checkAck('prepare', prepared));
  assert.throws(() => tree.confirmRetainedProducer(handle, { ...confirmed, after_sha256: WRONG }), { code: 'process-tree-binding-mismatch' });
  assert.deepEqual(tree.confirmRetainedProducer(handle, confirmed), checkAck('confirm', confirmed));
  assert.deepEqual(tree.confirmRetainedProducer(handle, confirmed), checkAck('confirm', confirmed));
}

async function coordinator(lab, producerMode = null) {
  const preparation = await prepare(lab);
  const worker = tree.startAttemptTree({ ...inputs(lab), preparation, command: process.execPath, args: [__filename, 'worker', lab],
    retainedProducer: producerMode !== null, options: { cwd: lab, stdio: 'ignore', windowsHide: true, env: {} } });
  if (process.env.FORGE_614_NATIVE_DIAGNOSTIC === '1') process.stderr.write('spawned ' + worker.child.pid + '\n');
  assert.equal(worker.tree.mode, 'custody');
  worker.child.on('error', error => {
    process.stderr.write(String(error.code || error) + '\n');
    process.exitCode = 1;
  });
  const exited = new Promise(resolve => worker.child.on('close', resolve));
  if (producerMode) {
    await until(() => loaded(path.join(lab, 'running.json')), 'worker for producer CAS');
    exerciseManagedProducer(worker.tree.producer, lab, 1);
    fs.writeFileSync(path.join(lab, 'finish-worker'), '', { flag: 'wx' });
  }
  const code = await exited;
  if (process.env.FORGE_614_NATIVE_DIAGNOSTIC === '1') process.stderr.write('closed ' + code + '\n');
  if (code !== 0) throw new Error('fixture supervisor exited ' + code + ' ' + JSON.stringify(worker.tree.prove()));
  const joined = await worker.tree.join();
  assert.equal(joined.status, 'stopped');
  fs.writeFileSync(path.join(lab, 'transport-closed.json'), JSON.stringify({ code, joined: joined.status }), { flag: 'wx' });
  if (producerMode) {
    exerciseManagedProducer(worker.tree.producer, lab, 2);
    if (producerMode === 'pending') tree.prepareRetainedProducer(worker.tree.producer, fixtureProducerTransition(lab, 3, 'prepare'));
    fs.writeFileSync(path.join(lab, 'producer-observed.json'), JSON.stringify({ mode: producerMode }), { flag: 'wx' });
  }
  await delay(60000);
}

async function heldCoordinator(lab, holdMode, reviewFix = false) {
  const preparation = await prepare(lab);
  const attempt = tree.startAttemptTree({ ...inputs(lab, reviewFix), preparation, command: process.execPath, args: [__filename, 'worker', lab],
    retainedProducer: true, holdForProducer: true, options: { cwd: lab, stdio: 'ignore', windowsHide: true, env: {} } });
  const exited = new Promise(resolve => attempt.child.on('close', resolve));
  attempt.child.on('error', error => process.stderr.write(String(error.code || error) + '\n'));
  const marker = path.join(lab, 'running.json');
  if (holdMode === 'stop') {
    assert.throws(() => tree.stopRetainedProducer({}), { code: 'process-tree-custody-unproved' });
    assert.throws(() => tree.stopRetainedProducer(attempt.tree.producer), { code: 'process-tree-binding-mismatch' });
  }
  assert.throws(() => tree.initializeRetainedProducer(attempt.tree.producer, producerFixtureIdentity(lab)), { code: 'process-tree-custody-unproved' });
  const hello = tree.helloRetainedProducer(attempt.tree.producer);
  assert.equal(hello.status, 'suspended');
  assert.match(hello.root_created, /^[1-9][0-9]+$/);
  assert.equal(fs.existsSync(marker), false);
  assert.throws(() => tree.releaseRetainedProducer(attempt.tree.producer), { code: 'process-tree-binding-mismatch' });
  assert.deepEqual(tree.initializeRetainedProducer(attempt.tree.producer, producerFixtureIdentity(lab)), { status: 'initialized' });
  const prepared = fixtureProducerTransition(lab, 1, 'prepare');
  assert.deepEqual(tree.prepareRetainedProducer(attempt.tree.producer, prepared),
    { phase: 'prepare', challenge_sha256: digest(prepared) });
  assert.throws(() => tree.releaseRetainedProducer(attempt.tree.producer), { code: 'process-tree-binding-mismatch' });
  assert.equal(fs.existsSync(marker), false, 'pending mutation and refused release execute no worker instruction');
  fs.writeFileSync(path.join(lab, 'held-ready.json'), JSON.stringify(hello), { flag: 'wx' });
  if (holdMode === 'release' || holdMode === 'stop') {
    const confirmed = { ...prepared, phase: 'confirm' };
    assert.deepEqual(tree.confirmRetainedProducer(attempt.tree.producer, confirmed),
      { phase: 'confirm', challenge_sha256: digest(confirmed) });
    assert.equal(fs.existsSync(marker), false, 'confirmed origin alone does not release the worker');
    assert.deepEqual(tree.releaseRetainedProducer(attempt.tree.producer), { status: 'released' });
    assert.throws(() => tree.releaseRetainedProducer(attempt.tree.producer), { code: 'process-tree-binding-mismatch' });
    fs.writeFileSync(path.join(lab, 'held-released.json'), '', { flag: 'wx' });
  }
  if (holdMode === 'stop') {
    await until(() => fs.existsSync(path.join(lab, 'request-stop')), 'observed owned worker before cancellation');
    assert.deepEqual(tree.stopRetainedProducer(attempt.tree.producer), { status: 'stop-requested' });
    assert.equal(await exited, 1);
    assert.equal((await attempt.tree.join()).status, 'stopped');
    assert.deepEqual(tree.stopRetainedProducer(attempt.tree.producer), { status: 'already-joined' });
    exerciseManagedProducer(attempt.tree.producer, lab, 2);
    fs.writeFileSync(path.join(lab, 'held-stopped.json'), '', { flag: 'wx' });
    return;
  }
  const code = await exited;
  if (holdMode === 'timeout') {
    assert.equal(code, tree.RESERVED_EXIT);
    assert.equal((await attempt.tree.join()).status, 'stopped');
    assert.equal(fs.existsSync(marker), false, 'a timed-out suspended root never started');
    fs.writeFileSync(path.join(lab, 'held-timeout.json'), '', { flag: 'wx' });
  }
  await delay(60000);
}

function fixtureChild(action, lab) {
  return cp.spawn(process.execPath, [__filename, action, lab], { cwd: lab, windowsHide: true, stdio: 'ignore' });
}

async function worker(lab) {
  const child = fixtureChild('grandchild', lab);
  fs.writeFileSync(path.join(lab, 'running.json'), JSON.stringify({ pid: process.pid, grandchild: child.pid,
    inherited_packet: Object.hasOwn(process.env, 'FORGE_PROCESS_TREE_PARTS') }), { flag: 'wx' });
  await until(() => fs.existsSync(path.join(lab, 'finish-worker')), 'worker release', 55000);
  process.exit(0);
}

function stdioCloser(lab) {
  const runtime = path.join(process.env.SystemRoot, 'Microsoft.NET', process.arch === 'ia32' ? 'Framework' : 'Framework64', 'v4.0.30319');
  const source = path.join(lab, 'close-stdio.cs'), exe = path.join(lab, 'close-stdio.exe');
  fs.writeFileSync(source, 'using System;using System.Runtime.InteropServices;using System.Text;'
    + 'public static class Closer{[DllImport("kernel32.dll")]static extern IntPtr GetStdHandle(int n);'
    + '[DllImport("kernel32.dll")]static extern bool CloseHandle(IntPtr h);'
    + '[DllImport("kernel32.dll")]static extern bool WriteFile(IntPtr h,byte[] b,uint n,out uint w,IntPtr o);'
    + '[DllImport("kernelbase.dll")]static extern bool CompareObjectHandles(IntPtr a,IntPtr b);'
    + 'static void SendAndClose(int fd,string s){IntPtr h=GetStdHandle(fd);uint w;byte[] b=Encoding.ASCII.GetBytes(s);'
    + 'if(!WriteFile(h,b,(uint)b.Length,out w,IntPtr.Zero))throw new Exception();'
    + 'for(int i=4;i<65536;i+=4){IntPtr a=new IntPtr(i);if(a!=h&&CompareObjectHandles(h,a))CloseHandle(a);}CloseHandle(h);}'
    + 'public static int Main(string[] args){SendAndClose(-11,"stdout\\n");SendAndClose(-12,"stderr\\n");'
    + 'DateTime deadline=DateTime.UtcNow.AddSeconds(20);while(!System.IO.File.Exists(args[0])&&DateTime.UtcNow<deadline)System.Threading.Thread.Sleep(10);'
    + 'return System.IO.File.Exists(args[0])?0:1;}}');
  const compiled = cp.spawnSync(path.join(runtime, 'csc.exe'), ['/noconfig', '/nologo', '/target:winexe', '/nostdlib+',
    '/reference:' + path.join(runtime, 'mscorlib.dll'), '/out:' + exe, source], { windowsHide: true, encoding: 'utf8', cwd: lab });
  assert.equal(compiled.status, 0, compiled.stdout);
  return exe;
}

async function checkTransportStdio(lab, preparation) {
  const description = inputs(lab);
  const release = path.join(lab, 'release-stdio');
  const command = stdioCloser(lab);
  // This synthetic executable needs only the Windows spawn defaults.
  const options = { cwd: lab, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: {} };
  const plan = tree.internals.planCustody(command, [release], options);
  assert.equal(plan.supported, true, `stdio fixture admission: ${plan.reason}`);
  const normal = tree.startAttemptTree({ ...description, resultFile: path.join(lab, 'normal'),
    binding: { ...description.binding, dispatch_id: 'fixture-614-normal' }, preparation,
    command, args: [release], options });
  const exit = new Promise(resolve => normal.child.once('close', resolve));
  const outputs = new Map();
  try {
    for (const stream of [normal.child.stdout, normal.child.stderr]) {
      let body = '';
      stream.on('data', chunk => { body += chunk; });
      stream.once('end', () => outputs.set(stream, body));
    }
    await until(() => outputs.size === 2, 'early stdout and stderr EOF');
    assert.deepEqual([...outputs.values()].sort(), ['stderr\n', 'stdout\n']);
    assert.equal(normal.child.exitCode, null);
    fs.writeFileSync(release, '', { flag: 'wx' });
    assert.equal(await exit, 0);
  } finally {
    if (normal.child.exitCode === null && normal.child.signalCode === null) normal.child.kill();
    await exit;
    const journal = normal.tree.journalFile;
    if (fs.existsSync(journal)) {
      const [started] = fs.readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse);
      await stopSyntheticKeeper(lab, preparation, { pid: started.supervisor_pid, created: started.supervisor_created });
    }
  }
}

async function stopSyntheticKeeper(lab, preparation, peer) {
  if (tree.identities([peer], preparation)?.[0].state === 'alive') process.kill(peer.pid);
  await until(() => tree.identities([peer], preparation)?.[0].state !== 'alive', 'fixture keeper gone');
  await until(() => fs.readdirSync(path.join(lab, 'ForgeInterruptedSidecar-v1')).length === 0, 'fixture enrollment cleanup');
}

function sendFixtureWire(preparation, enrolled, frame, peer) {
  const fields = ['1', 'observe-retained', enrolled.nonce, frame];
  if (peer) fields.push(String(peer.pid), peer.created, String(enrolled.session));
  const packet = tree.nativeAssembly(preparation) + ':' + fields.map(value => Buffer.from(value).toString('base64')).join('.');
  const chunks = packet.match(/.{1,30000}/g);
  const env = { FORGE_PROCESS_TREE_PARTS: String(chunks.length) };
  for (const [i, chunk] of chunks.entries()) env['FORGE_PROCESS_TREE_' + i] = chunk;
  const output = cp.spawnSync(tree.POWERSHELL, tree.SUPERVISOR_ARGS, { env, windowsHide: true, encoding: 'utf8', timeout: 4500 });
  assert.equal(output.status, 0, output.error?.message || output.stderr);
  return output.stdout;
}

async function recover(lab, readMode) {
  const preparation = await prepare(lab);
  const proof = tree.proveRetainedDescendantsStopped({ ...inputs(lab, readMode === 'recover-review-fix'), preparation });
  const answer = { status: proof.status, evidence: proof.evidence };
  if (proof.status === 'stopped') {
    const repeated = tree.assertDescendants(proof.handle);
    for (const key of PROOF_SHA_FIELDS) {
      assert.equal(repeated.evidence[key], proof.evidence[key]);
    }
    if (readMode === 'readpins') answer.pins = [tree.readRetainedReconciliation(proof.handle), tree.readRetainedReconciliation(proof.handle, 'publication')];
    if (readMode === 'readproducer') {
      try { answer.producer = tree.readRetainedProducerHead(proof.handle); }
      catch (error) { answer.producerRefusal = error.code; }
    }
  }
  console.log(JSON.stringify(answer));
}

async function producerMain(producerMode) {
  if (process.platform !== 'win32') return console.log('SKIP Windows native retained Job Object required');
  const temp = fs.realpathSync.native(os.tmpdir());
  const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, 'forge-614-native-custody-')));
  assert.equal(path.dirname(lab), temp);
  const description = inputs(lab);
  for (const directory of description.roots) fs.mkdirSync(directory);
  const preparation = await prepare(lab);
  const owned = cp.spawn(process.execPath, [__filename, 'coordinator-' + producerMode, lab],
    { cwd: lab, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise(resolve => owned.once('close', resolve));
  let stderr = '', original = null;
  owned.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const journal = description.resultFile + '.process-tree.custody.jsonl';
    await until(() => {
      if (owned.exitCode !== null || /(?:AssertionError|ProcessTreeError|^Error:)/m.test(stderr)) {
        throw new Error(stderr || 'fixture coordinator exited before producer CAS');
      }
      if (!original && fs.existsSync(journal)) {
        const row = JSON.parse(fs.readFileSync(journal, 'utf8').split('\n')[0]);
        original = { pid: row.supervisor_pid, created: row.supervisor_created };
      }
      return loaded(path.join(lab, 'producer-observed.json'));
    }, 'canonical fixture producer after root exit', 32000);
    assert.equal(owned.exitCode, null);
    const cas = path.join(lab, 'ForgeInterruptedSidecar-v1');
    const names = fs.readdirSync(cas);
    assert.equal(names.length, 1);
    const id = names[0].replace(/\.dpapi$/, ''), enrolled = custody.store('read', id, lab);
    assert.equal(Object.hasOwn(enrolled, 'producerCredential'), false);
    const identity = producerFixtureIdentity(lab);
    const challenge = 'b'.repeat(64), empty = ['0', ZERO, ZERO, ZERO, ZERO, ZERO];
    const wrongRole = custody.signProducerRequest(enrolled.key, challenge, id,
      ['producer-init', identity.attempt_sha256, identity.anchor_sha256, identity.result_file_sha256, ...empty]);
    assert.equal(sendFixtureWire(preparation, enrolled, wrongRole, original), '', 'recovery credential cannot authenticate producer actions');
    const earlyRead = custody.signProducerRequest(enrolled.key, challenge, id, ['producer-read', ZERO, ZERO, ZERO, ...empty]);
    assert.match(sendFixtureWire(preparation, enrolled, earlyRead, original), / producer-read refused /, 'reader blocked until original exits');
    assert.equal(owned.kill(), true);
    await exited;
    const stopped = await until(() => {
      const proof = tree.proveRetainedDescendantsStopped({ ...description, preparation });
      return proof.status === 'stopped' && proof;
    }, 'fresh observer sees dead coordinator and stopped job');
    const fresh = JSON.parse(cp.execFileSync(process.execPath, [__filename, 'readproducer', lab], {
      cwd: lab, encoding: 'utf8', windowsHide: true, timeout: 22000 }));
    if (producerMode === 'pending') {
      assert.equal(fresh.producerRefusal, 'process-tree-custody-unproved');
      assert.throws(() => tree.pinRetainedReconciliation(stopped.handle, BEFORE), { code: 'process-tree-binding-mismatch' });
    } else {
      assert.deepEqual(fresh.producer, { ...identity, rows: 2, row_sha256: digest('producer row 2'),
        journal_sha256: digest('producer journal 2'), reference: 'retained-producer:' + stopped.evidence.retained_origin_sha256 });
    }
    console.log('PASS ' + producerMode + ' native producer head after transport and coordinator exit');
  } finally {
    if (owned.exitCode === null && owned.signalCode === null) owned.kill();
    await exited;
    if (original) await stopSyntheticKeeper(lab, preparation, original);
    assert.equal(fs.realpathSync.native(lab), lab);
    assert.equal(path.dirname(lab), temp);
    assert.match(path.basename(lab), /^forge-614-native-custody-[A-Za-z0-9]+$/);
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

async function heldMain(holdMode, reviewFix = false) {
  if (process.platform !== 'win32') return console.log('SKIP Windows native retained Job Object required');
  const temp = fs.realpathSync.native(os.tmpdir());
  const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, 'forge-614-native-custody-')));
  assert.equal(path.dirname(lab), temp);
  const description = inputs(lab, reviewFix);
  for (const directory of description.roots) fs.mkdirSync(directory);
  const preparation = await prepare(lab);
  const owned = cp.spawn(process.execPath, [__filename, reviewFix ? 'coordinator-hold-review-fix' : 'coordinator-hold-' + holdMode, lab],
    { cwd: lab, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise(resolve => owned.once('close', resolve));
  let stderr = '', original = null;
  owned.stderr.on('data', chunk => { stderr += chunk; });
  const journal = description.resultFile + '.process-tree.custody.jsonl';
  const stillWorking = () => {
    if (owned.exitCode !== null || /(?:AssertionError|ProcessTreeError|^Error:)/m.test(stderr)) throw new Error(stderr || 'held fixture coordinator failed');
    if (!original && fs.existsSync(journal)) {
      const row = JSON.parse(fs.readFileSync(journal, 'utf8').split('\n')[0]);
      original = { pid: row.supervisor_pid, created: row.supervisor_created };
    }
    return true;
  };
  try {
    await until(() => stillWorking() && loaded(path.join(lab, 'held-ready.json')), 'authenticated native HELLO with suspended root');
    if (holdMode === 'release' || holdMode === 'stop') {
      await until(() => stillWorking() && fs.existsSync(path.join(lab, 'held-released.json'))
        && loaded(path.join(lab, 'running.json')), 'worker runs after exact native release');
    } else {
      assert.equal(fs.existsSync(path.join(lab, 'running.json')), false);
      if (holdMode === 'timeout') {
        await until(() => stillWorking() && fs.existsSync(path.join(lab, 'held-timeout.json')), 'bounded gate timeout', 34000);
      }
    }
    if (holdMode === 'stop') {
      const active = tree.proveRetainedDescendantsStopped({ ...description, preparation });
      assert.equal(active.status, 'alive');
      assert(active.evidence.active >= 2);
      assert.throws(() => tree.stopRetainedProducer(active.handle), { code: 'process-tree-custody-unproved' });
      fs.writeFileSync(path.join(lab, 'request-stop'), '', { flag: 'wx' });
      assert.equal(await exited, 0, stderr);
      assert(fs.existsSync(path.join(lab, 'held-stopped.json')));
    } else {
      assert.equal(owned.kill(), true);
      await exited;
    }
    const stopped = await until(() => {
      const proof = tree.proveRetainedDescendantsStopped({ ...description, preparation });
      return proof.status === 'stopped' && proof;
    }, 'stopped original native custody after held coordinator death');
    const didRelease = holdMode === 'release' || holdMode === 'stop';
    assert.equal(stopped.evidence.root_released, didRelease);
    assert.equal(stopped.evidence.no_release_reason, didRelease ? null
      : holdMode === 'timeout' ? 'startup-timeout' : 'coordinator-stopped');
    assert.equal(fs.existsSync(path.join(lab, 'running.json')), didRelease);
    if (didRelease) assert.equal(tree.readRetainedProducerHead(stopped.handle).rows, holdMode === 'stop' ? 2 : 1);
    else assert.throws(() => tree.readRetainedProducerHead(stopped.handle), { code: 'process-tree-custody-unproved' });
    if (reviewFix) {
      const inspect = (overrides = {}) => tree.proveRetainedDescendantsStopped({ ...description, ...overrides, preparation });
      for (const field of ['request_sha256', 'receipt_sha256', 'claim_sha256', 'admission_identity_sha256', 'reset_sha256', 'worker_profile_sha256']) {
        assert.equal(inspect({ retainedOrigin: { ...description.retainedOrigin, [field]: WRONG } }).status, 'unknown', field);
      }
      assert.equal(inspect({ retainedOrigin: { ...description.retainedOrigin, profile: 'unrecognized-profile' } }).status, 'unknown');
      assert.equal(inspect({ retainedOrigin: { ...description.retainedOrigin, begin_key: 'borrowed-execute-begin' } }).status, 'unknown');
      assert.equal(inspect({ retainedOrigin: inputs(lab).retainedOrigin }).status, 'unknown');
      assert.equal(inspect({ binding: { ...description.binding, lease_generation: 3 } }).status, 'unknown');
      assert.equal(inspect({ binding }).status, 'unknown');
      const foreign = path.join(lab, 'foreign');
      fs.mkdirSync(foreign);
      assert.equal(inspect({ roots: [description.roots[0], foreign] }).status, 'unknown');
      assert.equal(inspect({ retainedOrigin: { ...description.retainedOrigin, owner: foreign } }).status, 'unknown');
      const fresh = JSON.parse(cp.execFileSync(process.execPath, [__filename, 'recover-review-fix', lab], {
        cwd: lab, encoding: 'utf8', windowsHide: true, timeout: 20000 }));
      assert.equal(fresh.status, 'stopped');
      assert.deepEqual(PROOF_SHA_FIELDS.map(field => fresh.evidence[field]), PROOF_SHA_FIELDS.map(field => stopped.evidence[field]));
      assert.equal(tree.proveDescendantsStopped(description).status, 'unknown');
      console.log('PASS SVN review-fix identity binds admission, reset, worker profile and physical roots through exact held custody');
    }
    console.log('PASS native suspended producer startup ' + holdMode + ' and exact worker lifecycle');
  } finally {
    if (owned.exitCode === null && owned.signalCode === null) owned.kill();
    await exited;
    if (original) await stopSyntheticKeeper(lab, preparation, original);
    assert.equal(fs.realpathSync.native(lab), lab);
    assert.equal(path.dirname(lab), temp);
    assert.match(path.basename(lab), /^forge-614-native-custody-[A-Za-z0-9]+$/);
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

async function epochCandidate(lab, role) {
  const preparation = await prepare(lab);
  const proof = tree.proveRetainedDescendantsStopped({ ...inputs(lab), preparation });
  assert.equal(proof.status, 'stopped');
  if (role === 'epoch-competitor') {
    assert.throws(() => tree.claimRetainedPublicationWriter(proof.handle, EPOCH_BINDING),
      { code: 'process-tree-publication-writer-live' });
    return;
  }
  if (role === 'epoch-retry') {
    const retry = tree.claimRetainedPublicationWriter(proof.handle, EPOCH_BINDING);
    assert.equal(retry.current.epoch, 2);
    const { current, predecessor, sealed } = retry;
    assert.equal(sealed.status, 'stopped');
    const earlier = tree.readRetainedPublicationMutexes(retry.handle, 'controller');
    assert.deepEqual(earlier, [{ ...predecessor, role: 'controller', sha256: BEFORE }]);
    assert.equal(tree.pinRetainedPublicationMutex(retry.handle, 'controller', WRONG), WRONG);
    assert.deepEqual(tree.pinRetainedReconciliation(proof.handle, PUBLICATION, 'publication'), { status: 'pinned', sha256: PUBLICATION });
    assert.deepEqual(tree.assertRetainedPublicationWriter(retry.handle), { current, predecessor, sealed });
    console.log(JSON.stringify({ current, predecessor, sealed }));
    return;
  }
  const first = tree.claimRetainedPublicationWriter(proof.handle, EPOCH_BINDING);
  const repeated = tree.claimRetainedPublicationWriter(proof.handle, EPOCH_BINDING);
  assert.equal(first.current.epoch, 1);
  assert.equal(first.current.pid, process.pid);
  assert.equal(first.predecessor, null);
  assert.equal(first.sealed, null);
  assert.deepEqual(tree.assertRetainedPublicationWriter(first.handle), { current: repeated.current, predecessor: null, sealed: null });
  assert.deepEqual(tree.pinRetainedReconciliation(proof.handle, BEFORE), { status: 'pinned', sha256: BEFORE });
  assert.deepEqual(tree.readRetainedPublicationMutexes(first.handle, 'controller'), []);
  assert.equal(tree.pinRetainedPublicationMutex(first.handle, 'controller', BEFORE), BEFORE);
  assert.equal(tree.pinRetainedPublicationMutex(first.handle, 'controller', BEFORE), BEFORE);
  assert.throws(() => tree.pinRetainedPublicationMutex(first.handle, 'controller', WRONG), { code: 'process-tree-binding-mismatch' });
  fs.writeFileSync(path.join(lab, 'epoch-first.json'), JSON.stringify(first.current), { flag: 'wx' });
  await until(() => fs.existsSync(path.join(lab, 'epoch-permit-seal')), 'allow the current writer to pin publication', 50000);
  assert.deepEqual(tree.pinRetainedReconciliation(proof.handle, PUBLICATION, 'publication'), { status: 'pinned', sha256: PUBLICATION });
  const sealed = { ...first.current, status: 'live' };
  assert.deepEqual(tree.assertRetainedPublicationWriter(first.handle), { current: first.current, predecessor: null, sealed });
  fs.writeFileSync(path.join(lab, 'epoch-first-sealed.json'), JSON.stringify(sealed), { flag: 'wx' });
  await until(() => fs.existsSync(path.join(lab, 'epoch-exit')), 'first writer exits normally', 50000);
  assert.deepEqual(tree.assertRetainedPublicationWriter(first.handle), { current: first.current, predecessor: null, sealed });
}

async function epochMain() {
  if (process.platform !== 'win32') return console.log('SKIP Windows native retained Job Object required');
  const temp = fs.realpathSync.native(os.tmpdir());
  const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, 'forge-614-native-custody-')));
  assert.equal(path.dirname(lab), temp);
  const description = inputs(lab);
  for (const directory of description.roots) fs.mkdirSync(directory);
  const preparation = await prepare(lab);
  const journal = description.resultFile + '.process-tree.custody.jsonl';
  const original = cp.spawn(process.execPath, [__filename, 'coordinator', lab], {
    cwd: lab, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const originalExited = new Promise(resolve => original.once('close', resolve));
  let writer, writerExited, peer, stderr = '';
  original.stderr.on('data', data => { stderr += data; });
  try {
    await until(() => {
      if (original.exitCode !== null) throw new Error(stderr || 'original fixture exited early');
      if (!peer && fs.existsSync(journal)) {
        const row = JSON.parse(fs.readFileSync(journal, 'utf8').split('\n')[0]);
        peer = { pid: row.supervisor_pid, created: row.supervisor_created };
      }
      return loaded(path.join(lab, 'running.json'));
    }, 'original fixture starts under custody');
    assert.equal(original.kill(), true);
    await originalExited;
    const stopped = await until(() => {
      const proof = tree.proveRetainedDescendantsStopped({ ...description, preparation });
      return proof.status === 'stopped' && proof;
    }, 'original coordinator and job gone before writer epochs');
    writer = cp.spawn(process.execPath, [__filename, 'epoch-candidate', lab], {
      cwd: lab, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    });
    writerExited = new Promise(resolve => writer.once('close', resolve));
    writer.stderr.on('data', data => { stderr += data; });
    const first = await until(() => {
      if (writer.exitCode !== null && writer.exitCode !== undefined) throw new Error(stderr || 'first writer fixture exited early');
      return loaded(path.join(lab, 'epoch-first.json'));
    }, 'first real recovery process claims');
    assert.equal(first.pid, writer.pid);
    assert.equal(first.epoch, 1);
    assert.equal(tree.identities([{ pid: writer.pid, created: first.created }], preparation)?.[0]?.state, 'alive');
    assert.throws(() => tree.claimRetainedPublicationWriter(stopped.handle, { ...EPOCH_BINDING, operation_sha256: WRONG }),
      { code: 'process-tree-binding-mismatch' });
    assert.throws(() => tree.claimRetainedPublicationWriter(stopped.handle, { ...EPOCH_BINDING, actor_sha256: WRONG }),
      { code: 'process-tree-binding-mismatch' });
    const competitor = cp.spawnSync(process.execPath, [__filename, 'epoch-competitor', lab], {
      cwd: lab, windowsHide: true, encoding: 'utf8', timeout: 18000,
    });
    assert.equal(competitor.status, 0, competitor.stderr || competitor.error?.message);
    assert.throws(() => tree.assertRetainedPublicationWriter({}), { code: 'process-tree-custody-unproved' });
    assert.throws(() => tree.pinRetainedReconciliation(stopped.handle, WRONG, 'publication'), { code: 'process-tree-binding-mismatch' });
    assert.deepEqual(tree.readRetainedReconciliation(stopped.handle, 'publication'), { status: 'unassigned', sha256: null });
    fs.writeFileSync(path.join(lab, 'epoch-permit-seal'), '', { flag: 'wx' });
    assert.deepEqual(await until(() => loaded(path.join(lab, 'epoch-first-sealed.json')), 'current writer seals'), { ...first, status: 'live' });
    fs.writeFileSync(path.join(lab, 'epoch-exit'), '', { flag: 'wx' });
    assert.equal(await writerExited, 0, stderr);
    assert.notEqual(tree.identities([{ pid: writer.pid, created: first.created }], preparation)?.[0]?.state, 'alive');
    assert.throws(() => tree.claimRetainedPublicationWriter(stopped.handle, { ...EPOCH_BINDING, actor_sha256: WRONG }),
      { code: 'process-tree-binding-mismatch' });
    const secondRun = cp.spawnSync(process.execPath, [__filename, 'epoch-retry', lab], {
      cwd: lab, windowsHide: true, encoding: 'utf8', timeout: 22000,
    });
    assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.error?.message);
    const second = JSON.parse(secondRun.stdout);
    assert.equal(second.current.epoch, 2);
    assert.deepEqual(second.predecessor, { ...first, status: 'stopped' });
    assert.deepEqual(second.sealed, second.predecessor);
    const third = tree.claimRetainedPublicationWriter(stopped.handle, EPOCH_BINDING);
    assert.equal(third.current.pid, process.pid);
    assert.equal(third.current.epoch, 3);
    assert.deepEqual(third.predecessor, { ...second.current, status: 'stopped' });
    assert.deepEqual(third.sealed, { ...first, status: 'stopped' });
    assert.deepEqual(tree.readRetainedPublicationMutexes(third.handle, 'controller'), [
      { ...first, role: 'controller', status: 'stopped', sha256: BEFORE },
      { ...second.current, role: 'controller', status: 'stopped', sha256: WRONG },
    ]);
    assert.deepEqual(tree.readRetainedPublicationMutexes(third.handle, 'registry'), []);
    assert.throws(() => tree.readRetainedPublicationMutexes(third.handle, 'foreign'), { code: 'process-tree-binding-mismatch' });

    const id = fs.readdirSync(tree.retainedCustodyVault(preparation))[0].replace(/\.dpapi$/, '');
    const enrolled = custody.store('read', id, lab);
    const wireFor = (pid, born) => custody.signEpochRequest(enrolled.key, 'd'.repeat(64), id,
      ['epoch-claim', EPOCH_BINDING.operation_sha256, EPOCH_BINDING.actor_sha256, String(pid), born]);
    const stale = String(BigInt(third.current.created) + 1n);
    assert.match(sendFixtureWire(preparation, enrolled, wireFor(process.pid, stale), peer),
      / epoch-claim identity-unproved [a-f0-9]{64} [a-f0-9]{64} 0 0 0 0 0 0 0 0 /);
    assert.match(sendFixtureWire(preparation, enrolled, wireFor(first.pid, first.created), peer),
      / epoch-claim identity-unproved /, 'request from one live process cannot impersonate a different creator');
    if (process.argv.includes('--after-ordinary-grace')) {
      await delay(181000);
      const extended = tree.proveRetainedDescendantsStopped({ ...description, preparation });
      assert.equal(extended.status, 'stopped', 'the authenticated publisher keeps the original proof beyond the ordinary grace');
    }
    assert.deepEqual(tree.assertRetainedPublicationWriter(third.handle), {
      current: third.current, predecessor: third.predecessor, sealed: third.sealed,
    });
    if (process.argv.includes('--publication-rename')) {
      const owner = description.retainedOrigin.owner;
      const control = path.join(temp, path.basename(require('./forge-owner-transport-window').controlRoot(owner)));
      const escrow = path.join(control, 'retained-publication-mutexes', EPOCH_BINDING.operation_sha256, String(third.current.epoch));
      const source = path.join(escrow, 'registry-1.prepared');
      const active = path.join(owner, '.gsd', '.locks', 'runs-ownership');
      const stored = path.join(escrow, 'registry-1.retired');
      fs.mkdirSync(source, { recursive: true });
      fs.mkdirSync(active, { recursive: true });
      fs.writeFileSync(path.join(source, 'canary'), 'stage bytes', { flag: 'wx' });
      const physical = fs.lstatSync(source, { bigint: true });
      const directory = { device: String(physical.dev), file: String(physical.ino), birth: String(physical.birthtimeNs) };
      const witness = { role: 'registry', slot: 1, sha256: 'd'.repeat(64) };
      const publish = () => tree.renameRetainedPublicationMutex(third.handle, { source, destination: active, phase: 'publish', witness });
      try {
        assert.throws(publish, { code: 'process-tree-publication-mutex-rename-refused' }, 'keeper requires a prior exact pin');
        tree.pinRetainedPublicationMutex(third.handle, 'registry', witness.sha256, directory);
        assert.throws(publish, { code: 'process-tree-publication-mutex-rename-refused' }, 'keeper refuses an occupied target');
        assert.deepEqual(fs.readdirSync(active), []);
        assert.equal(fs.readFileSync(path.join(source, 'canary'), 'utf8'), 'stage bytes');
        fs.rmdirSync(active);
        const swapped = path.join(escrow, 'original');
        fs.renameSync(source, swapped);
        fs.mkdirSync(source);
        assert.throws(publish, { code: 'process-tree-publication-mutex-rename-refused' }, 'keeper refuses a substituted directory');
        assert(!fs.existsSync(active));
        fs.rmdirSync(source);
        fs.renameSync(swapped, source);
        publish();
        assert(!fs.existsSync(source));
        assert.equal(fs.readFileSync(path.join(active, 'canary'), 'utf8'), 'stage bytes');
        tree.renameRetainedPublicationMutex(third.handle, { source: active, destination: stored, phase: 'release', witness });
        assert(!fs.existsSync(active));
        assert.equal(fs.readFileSync(path.join(stored, 'canary'), 'utf8'), 'stage bytes');
        fs.unlinkSync(path.join(stored, 'canary'));
        fs.rmdirSync(stored);
      } finally {
        for (let directory = escrow; directory !== path.dirname(control); directory = path.dirname(directory)) {
          if (fs.existsSync(directory) && !fs.readdirSync(directory).length) fs.rmdirSync(directory);
        }
      }
      console.log('PASS Windows publication mutex rename refuses an occupied canonical path and moves the whole package');
      const lease = require('./forge-unit-lease').leaseFile(owner, description.binding.unit);
      const stashRoot = path.join(control, 'retained-unit-leases', EPOCH_BINDING.operation_sha256);
      const stash = path.join(stashRoot, path.basename(lease));
      const leaseBytes = Buffer.from('fixture lease bytes');
      const checksum = digest(leaseBytes);
      fs.mkdirSync(path.dirname(lease), { recursive: true });
      fs.mkdirSync(stashRoot, { recursive: true });
      fs.writeFileSync(lease, leaseBytes, { flag: 'wx' });
      fs.writeFileSync(stash, 'existing file', { flag: 'wx' });
      const moveLease = () => tree.stashRetainedPublicationLease(third.handle, { source: lease, destination: stash, checksum });
      try {
        assert.throws(moveLease, { code: 'process-tree-publication-mutex-rename-refused' });
        assert.equal(fs.readFileSync(stash, 'utf8'), 'existing file');
        assert.deepEqual(fs.readFileSync(lease), leaseBytes);
        fs.unlinkSync(stash);
        assert.equal(moveLease(), true);
        assert(!fs.existsSync(lease));
        assert.deepEqual(fs.readFileSync(stash), leaseBytes);
      } finally {
        if (fs.existsSync(stash)) fs.unlinkSync(stash);
        for (const directory of [stashRoot, path.dirname(stashRoot), control]) {
          if (fs.existsSync(directory) && !fs.readdirSync(directory).length) fs.rmdirSync(directory);
        }
      }
      console.log('PASS Windows retained lease stash refuses an occupied destination and preserves exact bytes');
    }
    console.log('PASS kernel publication epochs with exclusivity, an authenticated sealed writer across successors, and exact process identity');
  } finally {
    if (original.exitCode === null && original.signalCode === null) original.kill();
    await originalExited;
    if (writer) {
      if (writer.exitCode === null && writer.signalCode === null) {
        if (!fs.existsSync(path.join(lab, 'epoch-permit-seal'))) fs.writeFileSync(path.join(lab, 'epoch-permit-seal'), '', { flag: 'wx' });
        if (!fs.existsSync(path.join(lab, 'epoch-exit'))) fs.writeFileSync(path.join(lab, 'epoch-exit'), '', { flag: 'wx' });
      }
      await writerExited;
    }
    if (peer) await stopSyntheticKeeper(lab, preparation, peer);
    assert.equal(fs.realpathSync.native(lab), lab);
    assert.equal(path.dirname(lab), temp);
    assert.match(path.basename(lab), /^forge-614-native-custody-[A-Za-z0-9]+$/);
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

async function main(late = true) {
  if (process.platform !== 'win32') {
    console.log('SKIP Windows native retained Job Object required');
    return;
  }
  const temp = fs.realpathSync.native(os.tmpdir());
  const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, 'forge-614-native-custody-')));
  assert.equal(path.dirname(lab), temp);
  const description = inputs(lab);
  for (const name of description.roots) fs.mkdirSync(name);
  const preparation = await prepare(lab);
  await checkTransportStdio(lab, preparation);
  const coordinator = cp.spawn(process.execPath, [__filename, 'coordinator', lab], { cwd: lab, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let failure = '', originalPeer = null;
  coordinator.stderr.on('data', chunk => { failure += chunk; });
  const exited = new Promise(resolve => coordinator.once('close', resolve));
  const inspect = options => tree.proveRetainedDescendantsStopped({ ...description, ...options, preparation });
  const journalFile = description.resultFile + '.process-tree.custody.jsonl';
  try {
    const info = await until(() => {
      if (coordinator.exitCode !== null) {
        const journal = fs.existsSync(journalFile) ? fs.readFileSync(journalFile, 'utf8') : null;
        throw new Error('fixture coordinator exited early: ' + JSON.stringify({ code: coordinator.exitCode, failure, journal }));
      }
      return loaded(path.join(lab, 'running.json'));
    }, 'synthetic provider running');
    assert.equal(info.inherited_packet, false);
    const identities = tree.identities([{ pid: info.pid }, { pid: info.grandchild }], preparation);
    assert(identities?.length === 2 && identities.every(row => row.state === 'alive'));
    const initialJournal = fs.readFileSync(journalFile, 'utf8').trim().split('\n').map(JSON.parse);
    originalPeer = { pid: initialJournal[0].supervisor_pid, created: initialJournal[0].supervisor_created };
    const enrollments = fs.readdirSync(path.join(lab, 'ForgeInterruptedSidecar-v1'));
    assert.equal(enrollments.length, 1);
    const physical = description.roots.map(root => fs.realpathSync.native(root).toLowerCase());
    const legacyScope = digest({ record: description.recordFile.toLowerCase(), roots: physical, binding: description.binding,
      scope: { ...description.retainedOrigin, owner: physical[0] } });
    assert.equal(enrollments[0], `${legacyScope}.dpapi`, 'the historical execute-task scope digest stays byte-compatible');
    assert.equal(inspect().status, 'alive');
    assert.equal(inspect({ retainedOrigin: { ...description.retainedOrigin, receipt_sha256: 'f'.repeat(64) } }).status, 'unknown');
    assert.equal(inspect({ retainedOrigin: { ...description.retainedOrigin, coordination_generation: 'different-lock' } }).status, 'unknown');
    assert.equal(tree.proveDescendantsStopped(description).status, 'unknown', 'disk-only observation must fail while live');

    if (late) {
      fs.writeFileSync(path.join(lab, 'finish-worker'), '', { flag: 'wx' });
      assert.deepEqual(await until(() => loaded(path.join(lab, 'transport-closed.json')), 'normal transport exit while coordinator survives'),
        { code: 0, joined: 'stopped' });
      assert.equal(tree.identities([originalPeer], preparation)?.[0].state, 'alive', 'native peer retained after real transport close');
      assert.equal(inspect().status, 'unknown', 'live coordinator can still retain or publish its response');
      assert.equal(coordinator.exitCode, null);
    }
    assert.equal(coordinator.kill(), true);
    await exited;
    let afterExit;
    try {
      await until(() => {
        afterExit = inspect();
        return afterExit.status === 'stopped';
      }, 'retained peer joins after coordinator death');
    } catch (error) {
      const events = fs.readFileSync(journalFile, 'utf8').trim().split('\n').map(line => JSON.parse(line).event);
      throw new Error(error.message + ' ' + JSON.stringify({ status: afterExit?.status, reason: afterExit?.reason_code,
        evidence: afterExit?.evidence, events, peer: tree.identities([originalPeer], preparation)?.[0]?.state }));
    }
    assert(tree.identities(identities, preparation).every(row => ['exited', 'absent', 'reused'].includes(row.state)));
    const fresh = JSON.parse(cp.execFileSync(process.execPath, [__filename, 'recover', lab], {
      cwd: lab, encoding: 'utf8', windowsHide: true, timeout: 20000 }));
    assert.equal(fresh.status, 'stopped');
    assert.match(fresh.evidence.retained_origin_sha256, /^[0-9a-f]{64}$/);
    assert.equal(fresh.evidence.coordinator_pid, coordinator.pid);
    assert.match(fresh.evidence.coordinator_created, /^[1-9][0-9]+$/);
    assert.equal(tree.proveDescendantsStopped(description).status, 'unknown', 'disk-only observation must fail after death');

    const originalJournal = fs.readFileSync(journalFile);
    try {
      fs.appendFileSync(journalFile, '{}\n');
      assert.equal(inspect().reason_code, 'process-tree-record-invalid');
    } finally { fs.writeFileSync(journalFile, originalJournal); }

    const handle = inspect().handle;
    assert.deepEqual(tree.readRetainedReconciliation(handle), { status: 'unassigned', sha256: null });
    assert.deepEqual(tree.readRetainedReconciliation(handle, 'publication'), { status: 'unassigned', sha256: null });
    assert.throws(() => tree.pinRetainedReconciliation(handle, PUBLICATION, 'publication'), { code: 'process-tree-binding-mismatch' });
    assert.throws(() => tree.acknowledgeRetainedReconciliation(handle, PUBLICATION), { code: 'process-tree-binding-mismatch' });
    assert.throws(() => tree.pinRetainedReconciliation(handle, BEFORE, 'unknown'), { code: 'process-tree-binding-mismatch' });
    assert.throws(() => tree.pinRetainedReconciliation({}, BEFORE), { code: 'process-tree-custody-unproved' });

    const id = enrollments[0].replace(/\.dpapi$/, ''), enrolled = custody.store('read', id, lab);
    const challenge = 'a'.repeat(64);
    assert.equal(sendFixtureWire(preparation, enrolled, [challenge, 'pin', 'reconciliation', WRONG, WRONG].join(' ')), '', 'bad MAC');
    const wrongScope = custody.signRequest(enrolled.key, challenge, WRONG, 'pin', 'reconciliation', WRONG);
    assert.equal(sendFixtureWire(preparation, enrolled, wrongScope), '', 'different original scope');
    const wrongPeer = custody.signRequest(enrolled.key, challenge, enrolled.scope_sha256, 'pin', 'reconciliation', WRONG);
    assert.equal(sendFixtureWire(preparation, enrolled, wrongPeer, { ...originalPeer, created: '1' }), '', 'wrong pipe peer creation identity');
    assert.deepEqual(tree.readRetainedReconciliation(handle), { status: 'unassigned', sha256: null });

    assert.deepEqual(tree.pinRetainedReconciliation(handle, BEFORE), { status: 'pinned', sha256: BEFORE });
    assert.deepEqual(tree.pinRetainedReconciliation(handle, BEFORE), { status: 'pinned', sha256: BEFORE });
    assert.throws(() => tree.pinRetainedReconciliation(handle, WRONG), { code: 'process-tree-binding-mismatch' });
    assert.deepEqual(tree.pinRetainedReconciliation(handle, PUBLICATION, 'publication'), { status: 'pinned', sha256: PUBLICATION });
    assert.throws(() => tree.pinRetainedReconciliation(handle, WRONG, 'publication'), { code: 'process-tree-binding-mismatch' });
    assert.throws(() => tree.acknowledgeRetainedReconciliation(handle, BEFORE), { code: 'process-tree-binding-mismatch' });
    const freshPins = JSON.parse(cp.execFileSync(process.execPath, [__filename, 'readpins', lab], {
      cwd: lab, encoding: 'utf8', windowsHide: true, timeout: 22000 }));
    assert.deepEqual(freshPins.pins, [{ status: 'pinned', sha256: BEFORE }, { status: 'pinned', sha256: PUBLICATION }]);
    assert.deepEqual(tree.acknowledgeRetainedReconciliation(handle, PUBLICATION), { status: 'acknowledged', sha256: PUBLICATION });
    await until(() => {
      const proof = inspect();
      return proof.status === 'unknown' && proof;
    }, 'keeper retirement after exact acknowledged publication');
    assert.equal(inspect().status, 'unknown');
    assert.throws(() => tree.readRetainedReconciliation(handle), { code: 'process-tree-custody-unproved' });
    console.log('PASS native retained custody with exact BEGIN, claim, receipt, two pins and scoped ACK across coordinator death ' + (late ? 'after transport exit' : 'while transport is alive'));
  } finally {
    if (coordinator.exitCode === null && coordinator.signalCode === null) coordinator.kill();
    await exited;
    if (originalPeer) await stopSyntheticKeeper(lab, preparation, originalPeer);
    assert.equal(fs.realpathSync.native(lab), lab);
    assert.equal(path.dirname(lab), temp);
    assert.match(path.basename(lab), /^forge-614-native-custody-[A-Za-z0-9]+$/);
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

const work = mode === 'coordinator' ? coordinator(directory) : mode === 'worker' ? worker(directory)
  : mode === 'coordinator-confirmed' || mode === 'coordinator-pending' ? coordinator(directory, mode.slice('coordinator-'.length))
  : mode === 'coordinator-hold-review-fix' ? heldCoordinator(directory, 'release', true)
  : ['coordinator-hold-release', 'coordinator-hold-loss', 'coordinator-hold-timeout', 'coordinator-hold-stop'].includes(mode)
    ? heldCoordinator(directory, mode.slice('coordinator-hold-'.length))
  : mode === 'grandchild' ? delay(55000) : ['recover', 'readpins', 'readproducer', 'recover-review-fix'].includes(mode) ? recover(directory, mode)
  : mode === 'test-producer' ? producerMain('confirmed') : mode === 'test-producer-pending' ? producerMain('pending')
  : mode === 'test-hold-review-fix' ? heldMain('release', true)
  : ['test-hold-release', 'test-hold-loss', 'test-hold-timeout', 'test-hold-stop'].includes(mode) ? heldMain(mode.slice('test-hold-'.length))
  : ['epoch-candidate', 'epoch-competitor', 'epoch-retry'].includes(mode) ? epochCandidate(directory, mode)
  : mode === 'test-publication-epoch' ? epochMain()
  : main(mode !== 'test-active').then(() => mode === undefined && process.platform === 'win32' ? heldMain('release', true) : undefined);
work.catch(error => { console.error(error); process.exitCode = 1; });
