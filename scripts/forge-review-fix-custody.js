'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const roots = require('./forge-code-roots');
const window = require('./forge-owner-transport-window');
const tree = require('./forge-process-tree');
const { readBoundedStableFile } = require('./forge-autonomy-sources');

const PROFILE = 'svn-review-fix-v1';
const scopes = new AsyncLocalStorage();
const refusals = new WeakSet();
const SHA = /^[a-f0-9]{64}$/;

function refuse(code, providerCalled = 'unknown') {
  const error = Object.assign(new Error(code), { code, provider_called: providerCalled });
  refusals.add(error);
  throw error;
}

function read(file, limit) {
  const observed = readBoundedStableFile(file, limit, { expectedReal: file });
  if (observed.error || observed.stat.nlink !== 1) refuse('review-fix-custody-record-unproved');
  return { value: JSON.parse(observed.buffer), sha256: roots.digest(observed.buffer) };
}

function writeExclusive(file, value) {
  const handle = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(handle, JSON.stringify(value) + '\n');
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

function attempt(request, receipt) {
  const sidecar = require('./forge-unit-sidecar');
  const original = receipt.review_fix_prelaunch;
  const files = sidecar.artifactAttemptFiles(request);
  const claimSha = roots.digest(request.claim);
  if (receipt.kind !== 'review-fix' || receipt.phase !== 'started' || receipt.dispatch_id !== request.dispatchId
      || receipt.fingerprint !== sidecar.artifactFingerprint(request) || !SHA.test(receipt.recovery_identity_sha256 || '')
      || !SHA.test(original?.admission_sha256 || '') || !SHA.test(original?.reset_sha256 || '')
      || original.claim_sha256 !== claimSha) {
    refuse('review-fix-custody-origins-unproved');
  }
  const cwd = roots.realDirectory(files.cwd);
  if (roots.within(files.root, cwd) || roots.within(cwd, files.root)) refuse('review-fix-custody-roots-overlap');
  const control = roots.realDirectory(window.controlRoot(files.root));
  return {
    files, cwd, control,
    descriptor: path.join(control, `review-fix-custody-${roots.digest(files.resultFile)}.json`),
    binding: { dispatch_id: receipt.dispatch_id, fingerprint: receipt.fingerprint,
      recovery_identity_sha256: receipt.recovery_identity_sha256, unit: sidecar.reviewFixUnitLabel(request),
      claim_generation: request.claim.generation, lease_generation: null },
    retained: { profile: PROFILE, owner: files.root, request_sha256: original.request_sha256,
      claim_sha256: claimSha, admission_identity_sha256: original.admission_sha256, reset_sha256: original.reset_sha256 },
  };
}

async function run(request, receipt, assertLive, action, allowRecoverySuccessor = false) {
  if (process.platform !== 'win32' || !require('./forge-review-fix-prelaunch').eligible(request, allowRecoverySuccessor)
      || typeof assertLive !== 'function') {
    refuse('review-fix-custody-profile-unsupported', false);
  }
  const prepared = await tree.prepareRetainedCustody();
  if (!tree.supportsRetainedCustody(prepared)) refuse('review-fix-custody-unavailable', false);
  const source = attempt(request, receipt);
  const vault = tree.retainedCustodyVault(prepared);
  const launcherHome = fs.mkdtempSync(path.join(vault, 'review-worker-'));
  const temporary = roots.realDirectory(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(temporary, 'forge-review-fix-worker-'));
  const scope = { request, receipt, source, prepared, vault, launcherHome, temporary, scratch,
    assertLive, owned: null, joined: null, launchPossible: false };
  return scopes.run(scope, async () => {
    const result = await action();
    await assertStopped();
    return result;
  });
}

function current() { return Boolean(scopes.getStore()); }

function promptRoot() { return scopes.getStore()?.temporary; }

async function assertStopped() {
  const scope = scopes.getStore();
  if (!scope) return;
  scope.joined ??= scope.owned?.tree.join();
  if ((await scope.joined)?.status !== 'stopped') refuse('review-fix-custody-stop-unproved');
}

async function promptCanBeRemoved() {
  if (!scopes.getStore()?.launchPossible) return true;
  try { await assertStopped(); return true; }
  catch { return false; }
}

function receiptOrigin(receipt) {
  return require('./forge-interrupted-sidecar-recovery').receiptOriginSha(receipt);
}

function launch(cmd, args, options, promptFile) {
  const scope = scopes.getStore();
  if (!scope || scope.owned || roots.key(options.cwd) !== roots.key(scope.source.cwd)) {
    refuse('review-fix-custody-launch-unproved', false);
  }
  const { request, receipt, source, prepared, vault, launcherHome, scratch, assertLive } = scope;
  const verified = read(source.files.receiptFile, 8 * 1024 * 1024);
  const original = receiptOrigin(receipt);
  if (receiptOrigin(verified.value) !== original) refuse('review-fix-custody-record-unproved', false);
  const denied = [source.files.root, source.control, vault, path.dirname(source.files.resultFile)];
  const privateNames = ['.gsd', '.codex', '.claude', '.svn'];
  for (const relative of privateNames) {
    const directory = path.join(source.cwd, relative);
    if (fs.existsSync(directory)) denied.push(directory);
  }
  const sandbox = require('./forge-claude-sandbox');
  const managedConfigHome = roots.realDirectory(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const profile = sandbox.prepare({ cwd: source.cwd, denied, launcherHome, scratch,
    managedConfigHome, readRoots: promptFile ? [promptFile] : [], networkEnabled: true });
  const wrapped = sandbox.wrap(profile, { cmd, args, options });
  const origin = { ...source.retained, receipt_sha256: original, worker_profile_sha256: wrapped.policySha256 };
  return window.withMutation(source.files.root, () => {
    assertLive();
    if (read(source.files.receiptFile, 8 * 1024 * 1024).sha256 !== verified.sha256) {
      refuse('review-fix-custody-record-unproved', false);
    }
    writeExclusive(source.descriptor, origin);
    try {
      const owned = tree.startAttemptTree({ command: wrapped.command, args: wrapped.args,
        options: wrapped.options, resultFile: source.files.resultFile, binding: source.binding,
        roots: [source.files.root, source.cwd], preparation: prepared, retainedOrigin: origin,
        retainedProducer: true, holdForProducer: true });
      scope.owned = owned;
      const producer = owned.tree.producer;
      tree.helloRetainedProducer(producer);
      tree.initializeRetainedProducer(producer, {
        attempt_sha256: roots.digest(origin), anchor_sha256: origin.reset_sha256,
        result_file_sha256: roots.digest(roots.key(source.files.resultFile)),
      });
      assertLive();
      require('./forge-review-fix-prelaunch').markLaunch(request, true);
      scope.launchPossible = true;
      tree.releaseRetainedProducer(producer);
      return owned.child;
    } catch {
      refuse('review-fix-custody-launch-unproved', scope.launchPossible ? 'unknown' : false);
    }
  });
}

function stop(child) {
  const scope = scopes.getStore();
  if (!scope?.owned?.tree.producer || scope.owned.child !== child) refuse('review-fix-custody-stop-unproved');
  return tree.stopRetainedProducer(scope.owned.tree.producer);
}

async function observe(request, receipt, receiptSha256) {
  const source = attempt(request, receipt);
  if (!fs.lstatSync(source.descriptor, { throwIfNoEntry: false })) return null;
  const observed = read(source.descriptor, 16 * 1024).value;
  const expected = { ...source.retained, receipt_sha256: receiptOrigin(receipt), worker_profile_sha256: observed.worker_profile_sha256 };
  if (!SHA.test(observed.worker_profile_sha256 || '') || roots.digest(observed) !== roots.digest(expected)) {
    refuse('review-fix-custody-record-unproved');
  }
  const preparation = await tree.prepareRetainedCustody();
  const evidence = tree.proveRetainedDescendantsStopped({
    recordFile: `${source.files.resultFile}.process-tree.jsonl`, binding: source.binding,
    roots: [source.files.root, source.cwd], retainedOrigin: expected, preparation,
  });
  if (evidence.status !== 'stopped') {
    refuse(evidence.status === 'alive' ? 'review-fix-custody-writers-active' : 'review-fix-custody-stop-unproved');
  }
  if (read(source.files.receiptFile, 8 * 1024 * 1024).sha256 !== receiptSha256) refuse('review-fix-custody-record-unproved');
  return { handle: evidence.handle, rootReleased: evidence.evidence.root_released, originSha256: roots.digest(expected) };
}

function recheck(proof) { return tree.assertDescendants(proof.handle); }

module.exports = { run, current, promptRoot, assertStopped, promptCanBeRemoved, launch, stop, observe, recheck,
  isRefusal: error => refusals.has(error) };
