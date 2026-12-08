'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const lab = require('./forge-code-roots.test');
const roots = require('./forge-code-roots');
const execution = require('./forge-task-execution');
const sidecar = require('./forge-unit-sidecar');
const managed = require('./forge-managed-attribution');
const windows = require('./forge-owner-window-recovery');
const api = require('./forge-interrupted-sidecar-reconciliation');

const content = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const expect = code => error => error?.code === code;

async function fixture(vcs, attributed, test) {
  const f = lab.fixture(vcs), environment = { ...process.env };
  let guard;
  try {
    const profile = path.join(f.dir, 'profile');
    fs.mkdirSync(profile);
    Object.assign(process.env, { HOME: profile, USERPROFILE: profile, FORGE_HOME: path.resolve(__dirname, '..') });
    const request = require('./forge-issues-429-432.test').activityRequest(f, 'codex');
    const receiptFile = sidecar.artifactAttemptFiles(request).receiptFile;
    const originalSession = process.env.CODEX_THREAD_ID;
    const root = request.execution_contract.code_roots[0];
    let commitment;
    await require('./forge-protected-owner-activity').withExecutionActivity(request, {}, async () => {
      const attempt = sidecar.beginArtifactAttempt(request);
      // The reconciliation tests isolate the post-start controls. Supply the S0
      // fixture from the same writer scope, without invoking a transport.
      const original = managed.currentAttribution(f.owner);
      const receipt = { ...attempt.record, recovery_baseline: {
        protected_owner: execution.protectedSnapshot(f.owner),
        protected_roots: [{ root_id: root.id, path: root.path, snapshot: execution.protectedSnapshot(root.path) }],
        managed_surfaces: { declaration: original.declaration, declaration_sha256: original.declaration_sha256 },
      } };
      content(receiptFile, JSON.stringify(receipt));
      if (attributed) {
        managed.writeManagedSurface({ surface: 'owner-events', path: '.gsd/forge/events.jsonl',
          writer: 'scripts/forge-unit-sidecar.js#appendProtectedOwnerEvents',
          produce: before => Buffer.concat([before, Buffer.from('{"fixture":"canonical-event"}\n')]) });
        const written = managed.currentAttribution(f.owner);
        commitment = { attempt_sha256: roots.digest(written.attempt), journal_sha256: written.journal_sha256,
          rows: written.sequence, reference: 'captured by original fixture writer' };
      }
    });
    process.env.CODEX_THREAD_ID = 'fixture-recovery-session';
    const writerObservation = challenge => ({ coverage_complete: true, previous_session_sha256: roots.digest(originalSession),
      previous_owner_stopped: true, possible_writers: 0, writers: [], joined: true, reference: 'fixture joined writer' });
    const rootObservation = () => ({ reconciled: true, reference: 'fixture pinned observation' });
    const adapter = (observeWriters = writerObservation, reconcile = rootObservation) => windows.createObservedHostAdapter({
      hostRuntime: 'codex', observeWriters, reconcile,
    });
    guard = require('./forge-artifact-reconciliation').lock({ owner: f.owner });
    const prepare = extra => api.prepare({ request, writerAdapter: adapter(), publicationGuard: guard, ...extra });
    const release = () => { guard.release(); guard = null; };
    await test({ ...f, root, request, receiptFile, commitment, adapter, prepare, release, writerObservation });
  } finally { guard?.release(); process.env = environment; f.cleanup(); }
}

async function fixedObservation(vcs) {
  await fixture(vcs, false, async f => {
    const state = '.gsd/milestones/M001/M001-STATE.md';
    const event = '.gsd/milestones/M001/M001-events.jsonl';
    const receiptBytes = fs.readFileSync(f.receiptFile);
    const code = path.join(f.root.path, 'same.txt');
    const local = path.join(f.root.path, 'operator-local.txt');
    content(code, 'worker-or-operator bytes\n');
    content(local, 'preserved local bytes\n');
    if (vcs === 'git') {
      content(path.join(f.root.path, '.git/info/exclude'), 'operator-local.txt\n');
    } else {
      lab.command('svn', ['propset', 'svn:ignore', 'operator-local.txt', '.'], f.root.path);
    }
    await assert.rejects(f.prepare({ writerAdapter: f.adapter(challenge => ({ ...f.writerObservation(challenge), possible_writers: 1 })) }),
      expect('owner-window-writer-unproven'));
    await assert.rejects(f.prepare({ publicationGuard: {} }), expect('reconciliation-lock-handle-required'));
    const handle = await f.prepare();
    assert.equal(api.evidence(handle).managed_sha256, null);
    const ownerProof = api.proof(handle, f.owner), codeProof = api.proof(handle, f.root.path);
    assert.equal(ownerProof.root_id, 'owner');
    assert.equal(codeProof.root_id, f.root.id);
    assert.equal(ownerProof.scope_sha256, codeProof.scope_sha256);
    assert.throws(() => api.proof(handle, f.b), expect('interrupted-sidecar-roots-unproved'));
    assert.throws(() => api.evidence({ ...handle }), expect('interrupted-sidecar-reconciliation-required'));
    api.assertUnchanged(handle);

    content(local, 'unapproved change inside an ignored file\n');
    assert.throws(() => api.assertUnchanged(handle), expect('interrupted-sidecar-observation-changed'));
    content(local, 'preserved local bytes\n');
    if (vcs === 'git') {
      lab.command('git', ['add', 'same.txt'], f.root.path);
      assert.throws(() => api.assertUnchanged(handle), expect('interrupted-sidecar-observation-changed'));
      lab.command('git', ['restore', '--staged', 'same.txt'], f.root.path);
    }
    const result = f.request.resultFile + '.returned.json';
    content(result, 'even a malformed retained response blocks');
    assert.throws(() => api.assertUnchanged(handle), expect('interrupted-sidecar-retained-result'));
    fs.unlinkSync(result);
    const reservation = f.request.resultFile + '.recovery.json';
    content(reservation, '{"reservation":"unexpected"}');
    assert.throws(() => api.assertUnchanged(handle), expect('interrupted-sidecar-observation-changed'));
    fs.unlinkSync(reservation);
    const empty = path.join(f.root.path, 'unexpected-empty-directory');
    fs.mkdirSync(empty);
    assert.throws(() => api.assertUnchanged(handle), expect('interrupted-sidecar-observation-changed'));
    fs.rmdirSync(empty);

    const stateFile = path.join(f.owner, state), stateBytes = fs.readFileSync(stateFile);
    const eventFile = path.join(f.owner, event), eventBytes = fs.readFileSync(eventFile);
    const nextState = 'one exact terminal state\n', line = '{"fixture":"terminal-event"}\n';
    const row = { path: state, sha256: roots.digest(nextState), required: true };
    const eventRow = { path: event, append_line: line, required: true };
    content(stateFile, nextState);
    fs.appendFileSync(eventFile, line);
    assert.throws(() => api.assertUnchanged(handle), expect('interrupted-sidecar-observation-changed'));
    api.assertUnchanged(handle, { effects: [row, eventRow] });
    const directory = '.gsd/.locks/unit-controller-transactions/owner-fixture/';
    const directoryPath = path.join(f.owner, directory), metadata = '.gsd/.locks/unit-controller-transactions/metadata.json';
    const metadataPath = path.join(f.owner, metadata), metadataBytes = '{"owner":"fixture"}';
    fs.mkdirSync(directoryPath, { recursive: true });
    content(metadataPath, metadataBytes);
    const ownership = [{ path: directory, sha256: 'directory', required: true },
      { path: metadata, sha256: '0'.repeat(64), previous_sha256: roots.digest(metadataBytes), required: true }];
    api.assertUnchanged(handle, { effects: [row, eventRow, ...ownership] });
    assert.throws(() => api.assertUnchanged(handle, { effects: [row, eventRow, ownership[1]] }), expect('interrupted-sidecar-observation-changed'));
    fs.unlinkSync(metadataPath);
    fs.rmdirSync(directoryPath);
    fs.rmdirSync(path.dirname(metadataPath));
    assert.throws(() => api.assertUnchanged(handle, { effects: [row, { ...eventRow, append_line: '{"wrong":true}\n' }] }),
      expect('interrupted-sidecar-observation-changed'));
    fs.appendFileSync(eventFile, '{"outside":"terminal"}\n');
    assert.throws(() => api.assertUnchanged(handle, { effects: [row, eventRow] }), expect('interrupted-sidecar-observation-changed'));
    content(stateFile, stateBytes);
    content(eventFile, eventBytes);
    api.assertUnchanged(handle);
    await assert.rejects(f.prepare({ writerAdapter: f.adapter(undefined, () => {
      content(stateFile, 'changed after census');
      return { reconciled: true, reference: 'fixture racing reconciliation' };
    }) }), expect('interrupted-sidecar-observation-changed'));
    assert.deepEqual(fs.readFileSync(f.receiptFile), receiptBytes);
    assert.equal(fs.readFileSync(code, 'utf8'), 'worker-or-operator bytes\n');
  });
}

async function managedObservation() {
  await fixture('git', true, async f => {
    await assert.rejects(f.prepare(), expect('interrupted-sidecar-owner-delta-unproved'));
    await assert.rejects(f.prepare({ readManagedCommitment: () => ({ ...f.commitment, journal_sha256: '0'.repeat(64) }) }),
      expect('interrupted-sidecar-owner-delta-unproved'));
    const readManagedCommitment = value => {
      assert.deepEqual(Object.keys(value).sort(), ['dispatch_id', 'owner', 'receipt_sha256']);
      assert.equal(value.receipt_sha256, roots.digest(fs.readFileSync(f.receiptFile)));
      return f.commitment;
    };
    const handle = await f.prepare({ readManagedCommitment });
    const { attempt_sha256, journal_sha256, rows } = f.commitment;
    assert.equal(api.evidence(handle).managed_sha256, roots.digest({ attempt_sha256, journal_sha256, rows }));
    const journal = f.request.resultFile + '.managed-surfaces/journal.jsonl';
    const before = fs.readFileSync(journal);
    fs.appendFileSync(journal, '{"fixture":"forged journal row"}\n');
    assert.throws(() => api.assertUnchanged(handle), expect('interrupted-sidecar-owner-delta-unproved'));
    content(journal, before);
    api.assertUnchanged(handle);
  });
}

const signPin = (secret, binding) => crypto.createHmac('sha256', Buffer.from(secret, 'hex'))
  .update(roots.digest(binding)).digest('hex');

async function freshProcessObservation() {
  await fixture('git', false, async f => {
    const lease = require('./forge-unit-lease');
    const code = path.join(f.root.path, 'same.txt');
    const local = path.join(f.root.path, 'operator-local.txt');
    const receipt = fs.readFileSync(f.receiptFile);
    const reservation = f.request.resultFile + '.recovery.json';
    content(code, 'partial write before reconciliation\n');
    content(local, 'operator addition\n');
    content(reservation, '{"reservation":"preserved from the original attempt"}\n');
    const operationId = roots.digest({ fixture: f.request.dispatchId, terminal: 'original' });
    const handle = await f.prepare(), pin = api.exportPin(handle, operationId);
    const binding = { operation_id: operationId, owner: f.owner, dispatch_id: f.request.dispatchId,
      receipt_sha256: roots.digest(receipt), scope_sha256: roots.digest(pin.scope), pin_sha256: roots.digest(pin) };
    const secret = crypto.randomBytes(32).toString('hex');
    const state = '.gsd/milestones/M001/M001-STATE.md';
    const event = '.gsd/milestones/M001/M001-events.jsonl';
    const transaction = '.gsd/forge/transactions/transaction-v1-fixture.json';
    const leaseFile = lease.leaseFile(f.owner, 'execute-task/T01');
    const stateFile = path.join(f.owner, state), eventFile = path.join(f.owner, event);
    const originalState = fs.readFileSync(stateFile, 'utf8');
    const terminalState = 'terminal postimage\n', terminalEvent = '{"fixture":"exact terminal event"}\n';
    const terminalTransaction = '{"operation":"fixture terminal","phase":"lease-released"}\n';
    content(stateFile, terminalState);
    fs.appendFileSync(eventFile, terminalEvent);
    content(path.join(f.owner, transaction), terminalTransaction);
    fs.unlinkSync(leaseFile);
    const effects = [
      { path: state, sha256: roots.digest(terminalState), required: false },
      { path: event, append_line: terminalEvent, required: true },
      { path: transaction, sha256: roots.digest(terminalTransaction), required: true },
      { path: path.relative(f.owner, leaseFile).split(path.sep).join('/'), sha256: null, required: true },
    ];
    api.assertUnchanged(handle, { effects });
    const latestPath = path.join(f.dir, 'resume-fixture.json');
    content(latestPath, JSON.stringify({ operationId, request: f.request, pin, binding, signature: signPin(secret, binding),
      identity: api.identity(handle), effects, originalState, terminalState, terminalTransaction, stateFile, transaction,
      eventFile, code, local, receiptFile: f.receiptFile, reservation }));
    f.release();
    const restarted = spawnSync(process.execPath, [__filename, '--resume-fixture', latestPath], {
      cwd: f.dir, env: { ...process.env, FORGE_614_RECONCILIATION_TEST_KEY: secret }, encoding: 'utf8', windowsHide: true,
      maxBuffer: 1024 * 1024, timeout: 120000,
    });
    assert.equal(restarted.status, 0, restarted.stderr || restarted.error?.message || restarted.stdout);
    assert.match(restarted.stdout, /PASS fresh reconciliation process/);
    assert.deepEqual(fs.readFileSync(f.receiptFile), receipt);
    assert.equal(fs.readFileSync(reservation, 'utf8'), '{"reservation":"preserved from the original attempt"}\n');
    assert.equal(fs.readFileSync(code, 'utf8'), 'partial write before reconciliation\n');
    assert.equal(fs.readFileSync(local, 'utf8'), 'operator addition\n');
    assert.equal(fs.existsSync(leaseFile), false);
    console.log(restarted.stdout.trim());
  });
}

async function resumeFixture(inputFile) {
  // The synthetic MAC stands in for the independent custodian's authentication.
  // Terminal effects are supplied by a separate, exact controller fixture seam.
  const entry = JSON.parse(fs.readFileSync(inputFile));
  const { operationId, request, pin, binding, signature, effects } = entry;
  const secret = process.env.FORGE_614_RECONCILIATION_TEST_KEY;
  delete process.env.FORGE_614_RECONCILIATION_TEST_KEY;
  assert.match(secret, /^[a-f0-9]{64}$/);
  const owner = request.contextRoot;
  const guard = require('./forge-artifact-reconciliation').lock({ owner });
  let pins = 0, censuses = 0, authorize = true;
  try {
    const prepare = ({ inputPin = pin, selectedOperation = operationId, afterCensus = () => {} } = {}) => api.prepare({
      request, publicationGuard: guard,
      writerAdapter: windows.createObservedHostAdapter({ hostRuntime: 'codex', observeWriters(challenge) {
        censuses++;
        assert.equal(challenge.resumed_operation_id, operationId);
        assert.equal(challenge.scope_sha256, binding.scope_sha256);
        assert.equal(challenge.pin_sha256, binding.pin_sha256);
        assert.match(challenge.live_phase_sha256, /^[a-f0-9]{64}$/);
        return { coverage_complete: true, previous_session_sha256: pin.scope.previous_host_session_sha256,
          previous_owner_stopped: true, possible_writers: 0, writers: [], joined: true, reference: 'fresh fixture writer census' };
      }, reconcile() {
        afterCensus();
        return { reconciled: true, reference: 'fresh fixture root reconciliation' };
      } }),
      resume: { pin: inputPin, operationId: selectedOperation, authenticatePin(seen) {
        pins++;
        return authorize && signPin(secret, seen) === signature;
      }, readEffects(seen) {
        assert.deepEqual(seen, binding);
        return structuredClone(effects);
      } },
    });
    const resumed = await prepare();
    assert.equal(censuses, 1);
    assert.equal(api.identity(resumed), entry.identity);
    assert.deepEqual(api.exportPin(resumed, operationId), pin);
    const priorPinChecks = pins;
    api.assertUnchanged(resumed);
    assert.equal(pins, priorPinChecks + 1);
    authorize = false;
    assert.throws(() => api.assertUnchanged(resumed), expect('interrupted-sidecar-pin-unproved'));
    authorize = true;
    await assert.rejects(prepare({ selectedOperation: '9'.repeat(64) }), expect('interrupted-sidecar-pin-invalid'));
    const altered = structuredClone(pin);
    altered.scope.receipt_sha256 = '8'.repeat(64);
    await assert.rejects(prepare({ inputPin: altered }), expect('interrupted-sidecar-pin-unproved'));
    assert.equal(censuses, 1);

    const foreign = path.join(owner, '.gsd', 'forge', 'transactions', 'another-transaction.json');
    content(foreign, entry.terminalTransaction);
    await assert.rejects(prepare(), expect('interrupted-sidecar-observation-changed'));
    fs.unlinkSync(foreign);
    const transaction = path.join(owner, entry.transaction);
    content(transaction, entry.terminalTransaction.replace('lease-released', 'committed'));
    assert.throws(() => api.assertUnchanged(resumed), expect('interrupted-sidecar-observation-changed'));
    content(transaction, entry.terminalTransaction);
    const event = fs.readFileSync(entry.eventFile);
    fs.appendFileSync(entry.eventFile, '{"fixture":"unauthorized append"}\n');
    await assert.rejects(prepare(), expect('interrupted-sidecar-observation-changed'));
    content(entry.eventFile, event);
    const reservation = fs.readFileSync(entry.reservation);
    content(entry.reservation, '{"reservation":"unexpected replacement"}');
    assert.throws(() => api.assertUnchanged(resumed), expect('interrupted-sidecar-observation-changed'));
    content(entry.reservation, reservation);

    await assert.rejects(prepare({ afterCensus: () => content(entry.stateFile, entry.originalState) }),
      expect('interrupted-sidecar-observation-changed'));
    assert.equal(censuses, 2, 'allowed original/postimage choice changed after the new census');
    content(entry.stateFile, entry.terminalState);
    api.assertUnchanged(resumed);
    console.log('PASS fresh reconciliation process: authenticated same baseline, exact terminal effects, foreign transaction and in-phase race refusal');
  } finally { guard.release(); }
}

async function main() {
  if (process.argv[2] === '--resume-fixture') return resumeFixture(process.argv[3]);
  if (process.argv.includes('--fresh-only')) return freshProcessObservation();
  await fixedObservation('git');
  await managedObservation();
  await freshProcessObservation();
  if (process.argv.includes('--svn')) await fixedObservation('svn');
  console.log('PASS exact interrupted Sidecar reconciliation, retained channel, roots, journal, and terminal projections');
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
