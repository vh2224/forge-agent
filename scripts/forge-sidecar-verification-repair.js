'use strict';

// Owner-only criterion repair of a retained milestone attempt. A returned
// response is custody: it becomes eligible only after the original S0, claim,
// complete delta and protected surfaces have been independently revalidated.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const roots = require('./forge-code-roots'), execution = require('./forge-task-execution');
const records = new WeakMap(), measuredOutputAnchors = new WeakMap();
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code, provider_called: false }); };
const SHA = /^[a-f0-9]{64}$/;
function bytes(file, limit = 16 * 1024 * 1024) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > limit) fail('verification-repair-file-invalid');
  const read = require('./forge-autonomy-sources').readBoundedStableFile(file, limit, { expectedReal: fs.realpathSync.native(file) });
  if (read.error) fail('verification-repair-file-unstable');
  return read.buffer;
}
function create(options = {}) {
  const { request, ownerReconciliation } = options;
  // Issue 498 on a retained response: the corrected plan is an owner surface, so
  // a verify-policy correction is only usable under a live owner reconciliation.
  if (options.policyCorrection !== undefined && ownerReconciliation === undefined) fail('verification-repair-owner-reconciliation-required');
  if (ownerReconciliation !== undefined) return require('./forge-protected-owner-activity').withOwnerReconciliation(
    ownerReconciliation, request, () => construct(options));
  return construct(options);
}
// A separate, reviewed repair of a test prerequisite can be part of a new
// verification without becoming a write attributed to the original executor.
// Each admitted delta is a tracked test explicitly named by a failed npm check.
// Product files, the original receipt and the sealed checks stay pinned.
function captureTestDependency(contract) {
  if (contract.code_roots.length !== 1 || contract.code_roots[0].vcs !== 'svn') fail('verification-test-dependency-scope');
  const [root] = contract.code_roots;
  const snapshot = require('./forge-surgical-reset').captureAttemptSnapshot(root.path);
  return { svnState: snapshot.svn_state, codeState: [{ root_id: root.id, identity_sha256: root.identity_sha256,
    start_sha: snapshot.start_sha, pre_dirty: snapshot.pre_dirty, vcs: snapshot.vcs }] };
}
function assertRetainedSvnEvidence(parent, root, snapshot, entries, reason) {
  const retained = parent.milestone_delivery?.svn_evidence;
  const observed = execution.svnCodeEvidence(root, snapshot, entries);
  if (!Array.isArray(retained) || retained.length !== 1 || roots.digest(retained[0]) !== roots.digest(observed)) fail(reason);
}
function reconcileSvnTestDependencies({ request, contract, parent, state, checked, correction, observed }) {
  const corrections = Array.isArray(correction) ? correction : [correction];
  if (!corrections.length || contract.code_roots.length !== 1) fail('verification-test-dependency-proof-required');
  const [root] = contract.code_roots;
  const saved = parent.milestone_delivery?.code_state;
  const original = saved?.find(row => row.root_id === root.id);
  const prepared = state.repos.find(row => row.root_id === root.id);
  const { codeState, svnState } = observed, [current] = codeState;
  if (!original || !prepared) fail('verification-test-dependency-not-clean-before');
  if (!require('./forge-vcs').validateSvnStrictSnapshot(prepared.svn_state)) fail('verification-test-dependency-svn-census');
  const testName = /(?:^|\/)__tests__\/[A-Za-z0-9_./-]+\.test\.[cm]?[jt]sx?$/;
  const seen = new Set(), originalRows = new Map();
  const rowKey = row => roots.key(path.resolve(root.path, row.path));
  function assertRoot(measured) {
    const entries = measured.entries.map(row => originalRows.get(rowKey(row)) || row);
    assertRetainedSvnEvidence(parent, root, measured, entries, 'verification-test-dependency-unapproved-delta');
  }

  const proofs = corrections.map(correction => {
    if (typeof correction?.attest !== 'function' || !SHA.test(correction.before_sha256 ?? '')
        || !SHA.test(correction.after_sha256 ?? '') || correction.before_sha256 === correction.after_sha256
        || !Number.isInteger(correction.check_index) || correction.check_index < 0)
      fail('verification-test-dependency-proof-required');
    const target = roots.resolvePath(contract, { root_id: root.id, path: correction.path });
    const key = roots.key(target.absolute);
    if (root.vcs !== 'svn' || !testName.test(target.path) || checked.writes.some(claim => roots.covers(claim, target)) || seen.has(key))
      fail('verification-test-dependency-scope');
    seen.add(key);
    const samePath = row => rowKey(row) === key;
    if (original.pre_dirty.some(samePath) || prepared.pre_dirty.some(samePath)) fail('verification-test-dependency-not-clean-before');
    const failed = parent.delivery_capture?.gate?.roots?.find(row => row.root_id === root.id)?.result?.checks?.[correction.check_index];
    const sealed = parent.verification_seal.roots.find(row => row.root_id === root.id)?.commands?.[correction.check_index];
    const npm = /^npm --prefix ([A-Za-z0-9_@./-]+) test -- ([A-Za-z0-9_@./ -]+)$/.exec(sealed ?? '');
    if (parent.phase !== 'executed' || parent.delivery_capture?.passed !== false || !failed || failed.command !== sealed || failed.skipped
        || !Number.isInteger(failed.exitCode) || failed.exitCode === 0 || !npm
        || !npm[2].split(' ').some(arg => path.posix.join(npm[1], arg) === target.path))
      fail('verification-test-dependency-not-failing-check');

    const entries = current.pre_dirty.filter(samePath);
    if (entries.length !== 1 || entries[0].hash !== correction.after_sha256) fail('verification-test-dependency-unapproved-delta');
    const prior = prepared.svn_state.entries.find(samePath), priorInventory = prepared.svn_state.baseline.inventory.find(samePath);
    if (prior?.kind !== 'file' || prior.status?.item !== 'normal' || !priorInventory || prior.hash !== correction.before_sha256)
      fail('verification-test-dependency-not-clean-before');
    const expected = { ...prior, hash: correction.after_sha256, status: { ...prior.status, item: 'modified' } };
    originalRows.set(key, prior);
    const assertSvn = measured => {
      if (!measured || roots.digest(measured.entries.find(samePath)) !== roots.digest(expected)
          || roots.digest(measured.baseline.inventory.find(samePath)) !== roots.digest(priorInventory))
        fail('verification-test-dependency-content-only');
    };
    const readBase = () => require('child_process').execFileSync('svn', ['cat', '-r', 'BASE', '--', target.absolute + '@'],
      { cwd: root.path, windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
    if (hash(readBase()) !== correction.before_sha256 || hash(bytes(target.absolute)) !== correction.after_sha256)
      fail('verification-test-dependency-file-changed');
    const facts = Object.freeze({ dispatch_id: request.dispatchId, root_id: root.id, path: target.path,
      before_sha256: correction.before_sha256, after_sha256: correction.after_sha256,
      check_index: correction.check_index, command_sha256: hash(sealed), failed_exit_code: failed.exitCode });
    const observe = () => {
      const proof = correction.attest(facts);
      if (proof?.observed !== true || proof.facts_sha256 !== roots.digest(facts) || typeof proof.reference !== 'string'
          || !proof.reference.trim() || proof.reference.length > 512 || /[\r\n]/.test(proof.reference))
        fail('verification-test-dependency-attestation-required');
      if (hash(bytes(target.absolute)) !== facts.after_sha256) fail('verification-test-dependency-file-changed');
      return proof.reference;
    };
    return { entry: entries[0], facts, assertSvn, observe };
  });
  if (roots.digest([{ ...current, pre_dirty: current.pre_dirty.filter(row => !seen.has(rowKey(row))) }]) !== roots.digest(saved))
    fail('verification-test-dependency-unapproved-delta');
  for (const proof of proofs) proof.assertSvn(svnState);
  assertRoot(svnState);
  const evidence = proofs.map(proof => ({ ...proof.facts, reference: proof.observe() }));
  return { evidence, snapshots: state.repos.map(row => row === prepared
    ? { ...row, pre_dirty: [...row.pre_dirty, ...proofs.map(proof => proof.entry)] } : row), readCodeState() {
      for (const [index, proof] of proofs.entries())
        if (proof.observe() !== evidence[index].reference) fail('verification-test-dependency-attestation-changed');
      const current = captureTestDependency(contract);
      for (const proof of proofs) proof.assertSvn(current.svnState);
      assertRoot(current.svnState);
      return current.codeState;
    } };
}
function readOriginalContext(request, receipt) {
  const input = receipt.recovery_baseline?.context_input;
  if (typeof input?.path !== 'string' || !path.isAbsolute(input.path) || typeof request.contextFile !== 'string'
      || !path.isAbsolute(request.contextFile) || roots.key(path.resolve(input.path)) !== roots.key(path.resolve(request.contextFile))
      || !SHA.test(input.sha256 ?? '')) fail('verification-measured-output-context-unbound');
  const context = bytes(request.contextFile);
  if (hash(context) !== input.sha256) fail('verification-measured-output-context-unbound');
  return context;
}

// Take a strict snapshot after the original writer and gate stop and before
// the owner copies the exact measured output.
// A live development watcher can rewrite Webpack's disposable pack files when
// the measured output is attached. Keep the complete SVN census, and project
// only direct pack files in one explicitly named, ignored cache directory.
function webpackPackProjection(snapshot, cache) {
  const parent = path.posix.dirname(cache);
  const container = path.posix.dirname(parent);
  const dependencies = path.posix.dirname(container);
  const emptyProperties = hash('[]');
  for (const dir of [cache, parent, container, dependencies]) {
    const entry = snapshot.entries.find(row => row.path === dir);
    if (entry?.kind !== 'dir' || entry.status.props !== 'none' || entry.properties_hash !== emptyProperties
        || entry.status.item !== (dir === dependencies ? 'ignored' : 'normal'))
      fail('verification-measured-output-cache-unbound');
  }
  if (snapshot.baseline.inventory.some(row => row.path === cache || row.path.startsWith(cache + '/')))
    fail('verification-measured-output-cache-unbound');
  return entry => {
    if (path.posix.dirname(entry.path) !== cache || !/^(?:index|\d+)\.pack(?:\.old)?$/.test(path.posix.basename(entry.path))) return false;
    if (entry.kind !== 'file' || entry.status.item !== 'normal' || entry.status.props !== 'none'
        || entry.properties_hash !== emptyProperties)
      fail('verification-measured-output-cache-unbound');
    return true;
  };
}


function validateSvnBaseAdvance(advance) {
  if (advance === undefined) return undefined;
  if (!SHA.test(advance?.before_sha256 ?? '') || !SHA.test(advance?.after_sha256 ?? '')
      || !Array.isArray(advance.paths) || advance.paths.length < 1 || advance.paths.length > 64
      || advance.paths.some(relative => typeof relative !== 'string' || !relative))
    fail('verification-measured-output-svn-advance-unbound');
  const paths = advance.paths.map(relative => roots.key(relative));
  if (new Set(paths).size !== paths.length) fail('verification-measured-output-svn-advance-unbound');
  return Object.freeze({ before_sha256: advance.before_sha256, after_sha256: advance.after_sha256,
    paths: Object.freeze(paths.sort()) });
}

function readCommittedSvnFile(entry, absolute, previous, originalMax) {
  const vcs = require('./forge-vcs'), { execFileSync } = require('node:child_process');
  const options = { windowsHide: true, timeout: 20_000, maxBuffer: 2 * 1024 * 1024 };
  try {
    const root = new URL(entry.repository_root), url = new URL(entry.url);
    const repoPath = decodeURIComponent(url.pathname.slice(root.pathname.replace(/\/$/, '').length));
    const target = absolute + '@' + entry.revision;
    const start = previous ? String(BigInt(previous.revision) + 1n) : '1';
    const xml = execFileSync('svn', ['log', '--xml', '--verbose', '--stop-on-copy', '--non-interactive', '--no-auth-cache',
      '-r', start + ':' + entry.revision, '--', target], { ...options, encoding: 'utf8' });
    const paths = vcs.parseSvnEvidenceXml(xml, 'log').children.flatMap(log =>
      (log.children.find(node => node.name === 'paths')?.children ?? [])
        .map(node => ({ ...node.attrs, path: node.text, revision: log.attrs.revision })));
    const hasCopy = change => change['copyfrom-path'] !== undefined || change['copyfrom-rev'] !== undefined;
    if (paths.some(change => repoPath.startsWith(change.path.replace(/\/$/, '') + '/')
        && (change.action !== 'M' || hasCopy(change)))) return null;
    const changes = paths.filter(change => change.path === repoPath);
    if (!changes.length || changes.length > 64 || (!previous && BigInt(changes[0].revision) <= originalMax)) return null;
    if (!changes.every((change, index) => change.action === (!previous && index === 0 ? 'A' : 'M')
        && change.kind === 'file' && !hasCopy(change))) return null;
    if (previous) {
      const previousUrl = execFileSync('svn', ['info', '--show-item', 'url', '--non-interactive', '--no-auth-cache',
        '-r', previous.revision, '--', target], { ...options, encoding: 'utf8' }).trim();
      if (previousUrl !== previous.url) return null;
    }
    const baseBytes = execFileSync('svn', ['cat', '-r', 'BASE', '--', target], { ...options, maxBuffer: 16 * 1024 * 1024 });
    return { sha256: hash(baseBytes), history: changes.map(change => ({ revision: change.revision, action: change.action })) };
  } catch { return null; }
}

function reconcileCommittedSvnBase({ advance, canonical, parent, contract, observed, receipt }) {
  const reason = 'verification-measured-output-svn-advance-unbound';
  const vcs = require('./forge-vcs'), recovery = require('./forge-attempt-recovery');
  const [root] = contract.code_roots, newBase = observed.svnState.baseline;
  const baseline = parent.recovery_baseline;
  if (contract.code_roots.length !== 1 || !baseline) fail(reason);
  recovery.validateStateTarget(baseline.state_file, canonical, contract);
  const stored = JSON.parse(bytes(baseline.state_file, recovery.RECOVERY_STATE_MAX_BYTES));
  const { reconciliation, ...original } = stored;
  const plan = bytes(canonical.planFile);
  const oldSnapshot = original.repos?.find(item => item.root_id === root.id)?.svn_state;
  const oldBase = oldSnapshot?.baseline;
  if (reconciliation || original.attempt !== canonical.dispatchId || roots.digest(original) !== baseline.state_sha256
      || roots.digest(original.execution_contract) !== roots.digest(contract) || hash(plan) !== baseline.input.sha256
      || !vcs.validateSvnStrictSnapshot(oldSnapshot) || oldSnapshot.coverage.scope !== 'all-local-descendants'
      || oldBase.fingerprint !== advance.before_sha256 || newBase.fingerprint !== advance.after_sha256
      || oldBase.code_dir !== newBase.code_dir || roots.digest(oldBase.local_nodes) !== roots.digest(newBase.local_nodes)
      || oldBase.svnversion.replace(/[\d:]/g, '') !== newBase.svnversion.replace(/[\d:]/g, ''))
    fail(reason);
  const from = parent.milestone_delivery?.code_state?.[0]?.start_sha, to = observed.codeState[0]?.start_sha;
  const observedCode = observed.codeState.map(row => ({ ...row, start_sha: from }));
  if (!from || !to || from === to || roots.digest(observedCode) !== roots.digest(parent.milestone_delivery?.code_state))
    fail(reason);
  const old = new Map(oldBase.inventory.map(row => [row.path, row]));
  const current = new Map(newBase.inventory.map(row => [row.path, row]));
  const oldEntries = new Map(oldSnapshot.entries.map(row => [row.path, row]));
  const entries = new Map(observed.svnState.entries.map(row => [row.path, row]));
  const { writes } = roots.validatePlan(plan.toString('utf8'), contract);
  const claim = roots.claimGroups(canonical.claim).find(group => group.identity_sha256 === root.identity_sha256
    && roots.key(group.path) === roots.key(root.path));
  if (!claim) fail(reason);
  const reserved = [...writes.map(row => row.path), ...claim.paths];
  const { pathsOverlap } = require('./forge-parallelism');
  const originalMax = BigInt(oldBase.svnversion.replace(/[SP]/g, '').split(':').at(-1));
  const emptyProperties = hash('[]');
  const remaining = new Set(advance.paths), projections = new Map(), changes = [];
  for (const relative of new Set([...old.keys(), ...current.keys()])) {
    const before = old.get(relative), after = current.get(relative);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const entry = entries.get(relative), prior = oldEntries.get(relative);
    const clean = entry?.kind === 'file' && entry.status.item === 'normal' && ['none', 'normal'].includes(entry.status.props);
    if (!remaining.delete(relative) || !relative || vcs.isSvnProtectedMetadata(relative) || !clean
        || after?.kind !== 'file' || reserved.some(target => pathsOverlap(target, relative))) fail(reason);
    if (before) {
      if (prior?.kind !== 'file' || prior.status.item !== 'normal'
          || prior.properties_hash !== entry.properties_hash || BigInt(after.revision) <= BigInt(before.revision)
          || roots.digest({ ...before, revision: after.revision }) !== roots.digest(after)) fail(reason);
    } else {
      const dir = path.posix.dirname(relative);
      const parentNode = old.get(dir === '.' ? '' : dir);
      const parentUrl = parentNode?.url.replace(/\/$/, '');
      const afterUrl = after.url.slice(0, after.url.lastIndexOf('/'));
      if (prior || !parentUrl || afterUrl !== parentUrl || entry.properties_hash !== emptyProperties
          || BigInt(after.revision) <= originalMax
          || roots.key(decodeURIComponent(after.url.slice(afterUrl.length + 1))) !== path.posix.basename(relative)) fail(reason);
    }
    const committed = readCommittedSvnFile(after, path.resolve(root.path, relative), before, originalMax);
    if (committed?.sha256 !== entry.hash) fail(reason);
    projections.set(relative, prior ?? null);
    changes.push({ path: relative, before: before?.revision ?? null, after: after.revision,
      sha256: committed.sha256, history: committed.history });
  }
  if (remaining.size || !changes.length) fail(reason);
  // Restore only the proven BASE changes before matching the original post-join census.
  const reconstructed = observed.svnState.entries
    .map(entry => projections.has(entry.path) ? projections.get(entry.path) : entry).filter(Boolean);
  assertRetainedSvnEvidence(parent, root, { ...observed.svnState, baseline: oldBase }, reconstructed, reason);
  return { before_sha256: oldBase.fingerprint, after_sha256: newBase.fingerprint, from, to, changes,
    original_receipt_sha256: hash(receipt) };
}

function observePremeasuredOutput({ request, output, assertAuthority, attestStoppedWriter, webpackPackCache, svnBaseAdvance } = {}) {
  if (typeof assertAuthority !== 'function' || typeof attestStoppedWriter !== 'function')
    fail('verification-measured-output-proof-required');
  const canonical = require('./forge-attempt-recovery').canonicalRequest(request);
  const side = require('./forge-unit-sidecar');
  side.validateRecoveryRequest(canonical);
  const contract = roots.validateContract(canonical.execution_contract, { owner: canonical.contextRoot, revalidate: true });
  const target = roots.resolvePath(contract, { root_id: contract.primary_root_id, path: output });
  const root = contract.code_roots.find(row => row.id === target.root_id);
  const parentFile = side.artifactAttemptFiles(canonical).receiptFile, receipt = bytes(parentFile), parent = JSON.parse(receipt);
  const baseAdvance = validateSvnBaseAdvance(svnBaseAdvance);
  let cache = null;
  if (webpackPackCache !== undefined) {
    const location = roots.resolvePath(contract, { root_id: target.root_id, path: webpackPackCache });
    cache = path.relative(root.path, location.absolute).replace(/\\/g, '/');
    if (process.platform === 'win32') cache = cache.toLowerCase();
    const packageRoot = path.resolve(location.absolute, '../../../..');
    const commands = parent.verification_seal?.roots?.find(row => row.root_id === root.id)?.commands ?? [];
    // A monorepo may keep the widget outside the package that tests it.
    const verifiesPackage = commands.some(command => {
      const npmTest = /^npm --prefix ([A-Za-z0-9_@./-]+) test -- [A-Za-z0-9_@./ -]+$/.exec(command);
      return npmTest && roots.key(path.resolve(root.path, npmTest[1])) === roots.key(packageRoot);
    });
    if (!/(?:^|\/)node_modules\/\.cache\/webpack\/[a-z0-9][a-z0-9_.-]*$/i.test(cache)
        || roots.within(location.absolute, target.absolute) || !roots.within(packageRoot, target.absolute) && !verifiesPackage)
      fail('verification-measured-output-cache-unbound');
  }
  const challenge = Object.freeze({ owner: contract.owner, unit: 'execute-task/' + canonical.taskId,
    dispatch_id: canonical.dispatchId, request_sha256: roots.digest(canonical), parent_receipt_sha256: hash(receipt),
    ...(cache ? { webpack_pack_cache: cache } : {}), ...(baseAdvance ? { svn_base_advance: baseAdvance } : {}) });
  const missing = parent.delivery_capture?.artifacts?.find(row => row.root_id === target.root_id)?.result?.missing;
  if (parent.phase !== 'executed' || parent.dispatch_id !== canonical.dispatchId || parent.delivery_capture?.passed !== false
      || !missing?.some(row => row.path === roots.qualified(target) && row.reason === 'expected_output_missing')
      || !side.requestMatchingReceipt(parent.fingerprint, canonical) || fs.existsSync(target.absolute))
    fail('verification-measured-output-not-declared-missing');
  function assertLive() {
    if (assertAuthority(challenge) !== true || attestStoppedWriter(challenge) !== true || !bytes(parentFile).equals(receipt))
      fail('verification-measured-output-proof-required');
    readOriginalContext(canonical, parent);
  }
  assertLive();
  const observed = captureTestDependency(contract);
  if (!require('./forge-vcs').validateSvnStrictSnapshot(observed.svnState) || fs.existsSync(target.absolute))
    fail('verification-measured-output-unapproved-delta');

  let advance;
  if (baseAdvance) {
    advance = reconcileCommittedSvnBase({ advance: baseAdvance, canonical, parent, contract, observed, receipt });
  } else {
    if (roots.digest(observed.codeState) !== roots.digest(parent.milestone_delivery?.code_state))
      fail('verification-measured-output-unapproved-delta');
    assertRetainedSvnEvidence(parent, root, observed.svnState, undefined, 'verification-measured-output-unapproved-delta');
  }
  assertLive();
  const cap = Object.freeze({});
  const pack = cache && webpackPackProjection(observed.svnState, cache);
  measuredOutputAnchors.set(cap, { challenge, path: roots.qualified(target),
    entriesSha256: pack ? hash(JSON.stringify(observed.svnState.entries.filter(row => !pack(row)))) : observed.svnState.coverage.fingerprint,
    baselineSha256: observed.svnState.baseline.fingerprint,
    ...(cache ? { cache, fullEntriesSha256: observed.svnState.coverage.fingerprint } : {}), ...(advance ? { advance } : {}) });
  return cap;
}

// A pre-measured output can be supplied by the owner without attributing it
// to the stopped executor. The original request must identify its exact bytes.
function reconcilePremeasuredOutput({ request, contract, parent, state, checked, proof, observed }) {
  if (typeof proof?.attest !== 'function' || typeof proof.source !== 'string' || !path.isAbsolute(proof.source)
      || !SHA.test(proof.sha256 ?? '') || !SHA.test(proof.contextSha256 ?? '') || contract.code_roots.length !== 1 || !request.contextFile)
    fail('verification-measured-output-proof-required');
  const [root] = contract.code_roots, target = roots.resolvePath(contract, { root_id: root.id, path: proof.path });
  const qualified = roots.qualified(target), checkpoint = measuredOutputAnchors.get(proof.anchor);
  if (!checkpoint || checkpoint.path !== qualified || checkpoint.challenge.request_sha256 !== roots.digest(request)
      || checkpoint.challenge.parent_receipt_sha256 !== proof.parentSha256) fail('verification-measured-output-proof-required');
  const exact = entry => roots.qualified(entry) === qualified;
  const capture = parent.delivery_capture?.artifacts?.find(row => row.root_id === root.id)?.result;
  if (parent.phase !== 'executed' || parent.delivery_capture?.passed !== false
      || !checked.outputs.some(exact) || !checked.artifacts.some(exact) || !checked.writes.some(claim => roots.covers(claim, target))
      || !capture?.missing?.some(row => row.path === qualified && row.reason === 'expected_output_missing')
      || !capture.rows?.some(row => row.path === qualified && row.exists === false))
    fail('verification-measured-output-not-declared-missing');
  const validateTarget = require('./forge-xllm').validateResultFileTarget;
  validateTarget(proof.source, contract.owner);
  validateTarget(proof.source, root.path);
  const source = fs.realpathSync.native(proof.source);
  const sourceDigest = () => hash(bytes(source));
  const context = readOriginalContext(request, parent), sourceInContext = source.replace(/\\/g, '/');
  const contextText = context.toString('utf8').replace(/\\/g, '/');
  if (!Number.isFinite(Date.parse(parent.started_at)) || fs.statSync(source).mtimeMs > Date.parse(parent.started_at)
      || hash(context) !== proof.contextSha256 || contextText.split(sourceInContext + '. SHA-256 ' + proof.sha256 + '.').length !== 2
      || sourceDigest() !== proof.sha256 || hash(bytes(target.absolute)) !== proof.sha256)
    fail('verification-measured-output-source-unbound');

  const prepared = state.repos.find(row => row.root_id === root.id);
  const saved = parent.milestone_delivery?.code_state, original = saved?.find(row => row.root_id === root.id);
  const { codeState, svnState } = observed, [current] = codeState;
  const samePath = row => roots.key(path.resolve(root.path, row.path)) === roots.key(target.absolute);
  if (!original || !prepared || original.pre_dirty.some(samePath) || prepared.pre_dirty.some(samePath)
      || !require('./forge-vcs').validateSvnStrictSnapshot(prepared.svn_state)
      || prepared.svn_state.entries.some(samePath) || prepared.svn_state.baseline.inventory.some(samePath))
    fail('verification-measured-output-existing-before');
  const entries = current.pre_dirty.filter(samePath);
  const retainedStart = checkpoint.advance?.from ?? current.start_sha;
  if (entries.length !== 1 || entries[0].hash !== proof.sha256
      || checkpoint.advance && current.start_sha !== checkpoint.advance.to
      || roots.digest([{ ...current, start_sha: retainedStart, pre_dirty: current.pre_dirty.filter(row => !samePath(row)) }]) !== roots.digest(saved))
    fail('verification-measured-output-unapproved-delta');
  // Whole-checkout SVN status reports the first unversioned directory, not
  // each leaf under it. Such leaves have a synthesized 'normal' census row.
  function isUnversioned(measured, entry) {
    if (entry.status.item === 'unversioned') return true;
    if (entry.status.item !== 'normal') return false;
    for (let parent = path.posix.dirname(entry.path); parent !== '.'; parent = path.posix.dirname(parent)) {
      const ancestor = measured.entries.find(row => row.path === parent);
      if (ancestor?.kind !== 'dir' || ancestor.status.props !== 'none') return false;
      if (ancestor.status.item === 'unversioned') return true;
      if (ancestor.status.item !== 'normal') return false;
    }
    return false;
  }
  function assertUnversioned(measured) {
    const entry = measured?.entries.find(samePath);
    if (entry?.kind !== 'file' || entry.hash !== proof.sha256 || entry.status.props !== 'none'
        || measured.baseline.inventory.some(samePath) || !isUnversioned(measured, entry))
      fail('verification-measured-output-not-unversioned');
    const pack = checkpoint.cache && webpackPackProjection(measured, checkpoint.cache);
    if (measured.baseline.fingerprint !== checkpoint.baselineSha256
        || hash(JSON.stringify(measured.entries.filter(row => !samePath(row) && (!pack || !pack(row))))) !== checkpoint.entriesSha256)
      fail('verification-measured-output-unapproved-delta');
  }
  assertUnversioned(svnState);
  const facts = Object.freeze({ dispatch_id: request.dispatchId, root_id: root.id, path: target.path,
    source_sha256: proof.sha256, context_sha256: hash(context), post_join_svn_sha256: checkpoint.entriesSha256,
    ...(checkpoint.cache ? { webpack_pack_cache: checkpoint.cache, full_post_join_svn_sha256: checkpoint.fullEntriesSha256 } : {}),
    ...(checkpoint.advance ? { svn_base_advance: structuredClone(checkpoint.advance) } : {}) });
  const factsSha256 = roots.digest(facts);
  function observe() {
    const value = proof.attest(structuredClone(facts));
    if (value?.observed !== true || value.facts_sha256 !== factsSha256 || typeof value.reference !== 'string'
        || !value.reference.trim() || value.reference.length > 512 || /[\r\n]/.test(value.reference))
      fail('verification-measured-output-attestation-required');
    if (sourceDigest() !== proof.sha256 || hash(bytes(target.absolute)) !== proof.sha256)
      fail('verification-measured-output-source-unbound');
    return value.reference;
  }
  const reference = observe();
  return { evidence: { ...facts, reference }, snapshots: state.repos.map(row => row === prepared
    ? { ...row, ...(checkpoint.advance ? { start_sha: checkpoint.advance.to, svn_state: svnState } : {}),
      pre_dirty: [...row.pre_dirty, entries[0]] } : row), readCodeState() {
      if (observe() !== reference) fail('verification-measured-output-attestation-changed');
      const current = captureTestDependency(contract);
      assertUnversioned(current.svnState);
      return current.codeState;
    } };
}
// Older receipts advanced the owner's journal but missed the code view
// when both were the same physical root. Only that journal entry can move.
function retainedDeliveryRoots(parent, owner) {
  const delivery = parent.milestone_delivery;
  const baseline = parent.recovery_baseline;
  const eventsPath = '.gsd/forge/events.jsonl';
  return delivery.protected_roots.map(row => {
    if (roots.key(row.path) !== roots.key(owner)) return row;
    const before = row.snapshot[eventsPath];
    const after = delivery.protected_owner[eventsPath];
    if (before === after) return row;
    const retained = baseline.protected_roots.find(entry =>
      entry.root_id === row.root_id && roots.key(entry.path) === roots.key(owner));
    const snapshot = { ...row.snapshot, [eventsPath]: after };
    if (!SHA.test(before ?? '') || !SHA.test(after ?? '') || baseline.protected_owner[eventsPath] !== after
        || !retained || roots.digest(retained.snapshot) !== roots.digest(snapshot))
      fail('verification-repair-shared-owner-checkpoint-unbound');

    const { limits } = require('./forge-managed-surfaces').getDeclaration().surfaces.find(surface => surface.id === 'owner-events');
    const journal = bytes(path.join(owner, eventsPath), limits.max_bytes);
    if (hash(journal) !== after) fail('verification-repair-shared-owner-checkpoint-unbound');
    const prefix = crypto.createHash('sha256');
    for (let start = 0, end = journal.indexOf(10); end >= 0; end = journal.indexOf(10, start)) {
      prefix.update(journal.subarray(start, end + 1));
      if (prefix.copy().digest('hex') === before) return { ...row, snapshot };
      start = end + 1;
    }
    fail('verification-repair-shared-owner-checkpoint-unbound');
  });
}
function construct({ request, bindings, reference, assertAuthority, attestStoppedWriter, readPendingQuestions, policyCorrection, testDependencyCorrection, premeasuredOutput } = {}) {
  if (![assertAuthority, attestStoppedWriter, readPendingQuestions].every(fn => typeof fn === 'function')
      || typeof reference !== 'string' || !reference.trim() || reference.length > 512 || /[\r\n]/.test(reference)) fail('verification-repair-live-adapter-required');
  const correction = policyCorrection !== undefined;
  if (testDependencyCorrection !== undefined && correction) fail('verification-test-dependency-proof-required');
  if (premeasuredOutput !== undefined && (correction || testDependencyCorrection !== undefined)) fail('verification-measured-output-proof-required');
  if (correction && (!Buffer.isBuffer(policyCorrection?.originalPlanBytes) || typeof policyCorrection.approveCorrection !== 'function'
      || typeof policyCorrection.attestFailure !== 'function')) fail('verification-repair-correction-proof-required');
  const r = require('./forge-attempt-recovery').canonicalRequest(structuredClone(request));
  const side = require('./forge-unit-sidecar'), verify = require('./forge-verify'), runs = require('./forge-runs');
  if (r.scope !== 'milestone' || r.unitType !== 'execute-task' || !r.execution_contract
      || r.route?.worker_mode !== 'sidecar' || r.linked_begin_key || r.batch_id || r.ownerBroker) fail('verification-repair-scope-unsupported');
  side.validateRecoveryRequest(r);
  const owner = fs.realpathSync.native(r.contextRoot), contract = roots.validateContract(r.execution_contract, { owner, revalidate: true });
  const parentFile = side.artifactAttemptFiles(r).receiptFile, parentBytes = bytes(parentFile), parent = JSON.parse(parentBytes);
  if (testDependencyCorrection !== undefined || premeasuredOutput !== undefined) {
    const observation = Object.freeze({ owner, unit: `execute-task/${r.taskId}`, dispatch_id: r.dispatchId,
      request_sha256: roots.digest(r), parent_receipt_sha256: hash(parentBytes) });
    if (assertAuthority(observation) !== true || attestStoppedWriter(observation) !== true) fail('verification-test-dependency-proof-required');
  }
  const recoveryId = roots.digest(require('./forge-attempt-recovery').requestIdentity(r));
  const historicalRequest = side.requestMatchingReceipt(parent.fingerprint, r);
  if (!['failed', 'executed'].includes(parent.phase) || parent.dispatch_id !== r.dispatchId || !historicalRequest
      || parent.recovery_identity_sha256 !== recoveryId || !parent.before || parent.execution || parent.verification_successor) fail('verification-repair-parent-invalid');
  if (parent.retained_request) require('./forge-request-retention').assertForReceipt(historicalRequest, parent);
  const baseline = parent.recovery_baseline;
  if (!baseline || baseline.schema_version !== 1 || baseline.dispatch_id !== r.dispatchId || baseline.fingerprint !== parent.fingerprint
      || roots.digest(baseline.execution_contract) !== roots.digest(contract)) fail('verification-repair-baseline-invalid');
  require('./forge-attempt-recovery').validateStateTarget(baseline.state_file, r, contract);
  const stateBytes = bytes(baseline.state_file, require('./forge-attempt-recovery').RECOVERY_STATE_MAX_BYTES), state = JSON.parse(stateBytes), { reconciliation, ...immutableState } = state;
  const plan = bytes(r.planFile), planText = plan.toString('utf8');
  const originalPlan = correction ? Buffer.from(policyCorrection.originalPlanBytes) : plan, originalPlanText = originalPlan.toString('utf8');
  if (reconciliation || roots.digest(immutableState) !== baseline.state_sha256 || state.attempt !== r.dispatchId
      || roots.digest(state.execution_contract) !== roots.digest(contract) || roots.key(baseline.input.path) !== roots.key(r.planFile)
      || hash(originalPlan) !== baseline.input.sha256) fail('verification-repair-baseline-invalid');
  const identity = { dispatch_id: r.dispatchId, fingerprint: parent.fingerprint, recovery_identity_sha256: recoveryId };
  verify.assertExecutionVerification(parent.verification_seal, contract, originalPlanText, identity);
  let seal = structuredClone(parent.verification_seal), correctionEvidence = null, failedRepair = null;
  if (correction) {
    // Issue 498: only the verify: block may differ; the new seal is derived from
    // the corrected plan with the same request, identity and bindings.
    const strip = require('./forge-sidecar-verification-successor').withoutVerifyBlock;
    if (hash(plan) === baseline.input.sha256 || strip(originalPlanText) !== strip(planText)) fail('verification-repair-correction-scope');
    const original = verify.normalizeExecutionVerification(contract, originalPlanText, r.verification || {}, {}, identity);
    if (roots.digest(original) !== roots.digest(parent.verification_seal)) fail('verification-repair-original-seal');
    seal = verify.normalizeExecutionVerification(contract, planText, r.verification || {}, {}, identity);
    if (seal.roots.every((row, index) => roots.digest(row.commands) === roots.digest(original.roots[index].commands)))
      fail('verification-repair-correction-unchanged');
  }
  const declared = structuredClone(bindings);
  const loc = side.locations(r);
  require('./forge-delivery').validateExecutionBindings(planText, contract, loc.rules[loc.delivery.input].unit, declared, seal);
  let result = parent.result, responseFile = null, responseBytes = null;
  if (parent.phase === 'failed') {
    responseFile = r.resultFile + '.returned.json'; responseBytes = bytes(responseFile);
    const response = JSON.parse(responseBytes), anchor = parent.returned_response;
    if (!anchor || anchor.version !== 1 || anchor.channel !== 'resultFile.returned.json' || anchor.sha256 !== hash(responseBytes)
        || anchor.bytes !== responseBytes.length || response.version !== 1 || response.dispatch_id !== r.dispatchId
        || response.request_fingerprint !== parent.fingerprint || response.trust !== 'transport-normalized; unit-validation-pending'
        || !['execution-protected-metadata', 'execution-verification-failed'].includes(parent.failure?.reason_code)) fail('verification-repair-response-anchor-required');
    result = response.result;
  }
  // The retained response is the transport-assembled result (#439): validate that shape.
  if (!require('./forge-xllm').validateAssembledExecuteResult(result) || result.status !== 'done') fail('verification-repair-result-invalid');
  execution.assertProtected(owner, baseline.protected_owner);
  if (!Array.isArray(baseline.protected_roots) || baseline.protected_roots.length !== contract.code_roots.length) fail('verification-repair-roots-invalid');
  for (const root of contract.code_roots) {
    const original = baseline.protected_roots.find(row => row.root_id === root.id && roots.key(row.path) === roots.key(root.path));
    if (!original) fail('verification-repair-roots-invalid');
    execution.assertProtected(root.path, original.snapshot);
  }
  const checked = roots.validatePlan(planText, contract);
  const observedSupplement = testDependencyCorrection === undefined && premeasuredOutput === undefined ? null : captureTestDependency(contract);
  const dependency = testDependencyCorrection === undefined ? null : reconcileSvnTestDependencies({ request: r, contract, parent,
    state, checked, correction: testDependencyCorrection, observed: observedSupplement });
  const measured = premeasuredOutput === undefined ? null : reconcilePremeasuredOutput({ request: r, contract, parent,
    state, checked, proof: { ...premeasuredOutput, parentSha256: hash(parentBytes) }, observed: observedSupplement });
  const supplement = dependency || measured;
  const verifiedFiles = execution.verifyResult(r.cwd, { execution_contract: contract, claims: checked.writes, snapshots: supplement?.snapshots ?? state.repos }, result);
  const codeState = observedSupplement?.codeState ?? execution.replayState(r.cwd, contract);
  if (parent.milestone_delivery && (parent.milestone_delivery.plan_sha256 !== hash(originalPlan)
      || !supplement && roots.digest(parent.milestone_delivery.code_state) !== roots.digest(codeState)
      || roots.digest(parent.milestone_delivery.verified_files) !== roots.digest(verifiedFiles))) fail('verification-repair-code-changed');
  if (correction) {
    // The failure is the actual capture of an earlier repair of this same parent
    // under the original seal; a caller's assertion alone is not an observation.
    const original = parent.verification_seal;
    const observation = policyCorrection.attestFailure(Object.freeze({ dispatch_id: r.dispatchId, parent_receipt_sha256: hash(parentBytes),
      original_seal_sha256: original.sha256, roots: original.roots.map(row => ({ root_id: row.root_id, command_sha256: row.commands.map(command => hash(command)) })) }));
    const root = original.roots.find(row => row.root_id === observation?.root_id), command = root?.commands[observation?.check_index];
    if (observation?.observed !== true || observation.reason_code !== 'execution-verification-failed' || !Number.isInteger(observation.exit_code)
        || observation.exit_code === 0 || typeof observation.reference !== 'string' || !observation.reference.trim() || observation.reference.length > 512
        || /[\r\n]/.test(observation.reference) || !Number.isInteger(observation.check_index) || observation.check_index < 0 || !command
        || observation.command_sha256 !== hash(command) || typeof observation.receipt_file !== 'string') fail('verification-repair-failure-observation-required');
    const failedFile = path.resolve(observation.receipt_file);
    if (roots.key(path.dirname(failedFile)) !== roots.key(path.dirname(path.resolve(r.resultFile)))
        || !/^forge-verification-repair-[a-f0-9]{48}\.receipt\.json$/.test(path.basename(failedFile))) fail('verification-repair-failure-capture-mismatch');
    const failedBytes = bytes(failedFile), failed = JSON.parse(failedBytes);
    const capturedRoots = failed.delivery_capture?.gate?.roots;
    const matchingRoots = Array.isArray(capturedRoots) ? capturedRoots.filter(row => row?.root_id === observation.root_id) : [];
    const [capturedRoot] = matchingRoots, physicalRoot = contract.code_roots.find(row => row.id === observation.root_id);
    const check = capturedRoot?.result?.checks?.[observation.check_index];
    if (failed.phase !== 'executed' || failed.dispatch_id !== r.dispatchId || failed.fingerprint !== parent.fingerprint
        || failed.recovery_identity_sha256 !== recoveryId || failed.verification_successor?.kind !== 'owner-criterion-verification-repair'
        || failed.verification_successor.parent_receipt_sha256 !== hash(parentBytes) || failed.verification_successor.policy_correction
        || failed.verification_successor.code_sha256 !== roots.digest(codeState) || failed.verification_successor.retained_result_sha256 !== roots.digest(result)
        || roots.digest(failed.verification_seal ?? null) !== roots.digest(original) || failed.delivery_capture?.passed !== false
        || failed.delivery_capture.verification_policy_sha256 !== original.sha256 || matchingRoots.length !== 1
        || capturedRoot.root_identity_sha256 !== physicalRoot.identity_sha256 || capturedRoot.code_dir !== physicalRoot.path
        || capturedRoot.execution_contract_sha256 !== original.execution_contract_sha256 || capturedRoot.verification_policy_sha256 !== original.sha256
        || check?.skipped || check?.command !== command || check.exitCode !== observation.exit_code) fail('verification-repair-failure-capture-mismatch');
    failedRepair = { file: failedFile, bytes: failedBytes, observation: structuredClone(observation) };
  }
  const actor = runs.observeHostSession(r.route.host_runtime, process.env.FORGE_CLAUDE_OWNER_SESSION_ID);
  if (!actor) fail('verification-repair-owner-required');
  const inputFiles = [...new Set([r.planFile, r.contextFile, r.securityFile, r.researchFile, r.roadmapFile, r.promptFile].filter(Boolean))]
    .map(file => ({ file, sha256: measured && file === r.contextFile ? measured.evidence.context_sha256 : hash(bytes(file)) }));
  const outputBytes = fs.existsSync(r.resultFile) ? bytes(r.resultFile) : null;
  const challenge = Object.freeze({ owner, unit: `execute-task/${r.taskId}`, dispatch_id: r.dispatchId,
    request_sha256: roots.digest(r), parent_receipt_sha256: hash(parentBytes), original_baseline_sha256: hash(stateBytes),
    retained_result_sha256: roots.digest(result), code_sha256: roots.digest(codeState), bindings_sha256: roots.digest(declared) });
  function check() {
    const currentActor = runs.observeHostSession(actor.hostRuntime, process.env.FORGE_CLAUDE_OWNER_SESSION_ID), record = runs.get(owner, r.runId || r.milestoneId);
    if (assertAuthority(structuredClone(challenge)) !== true || attestStoppedWriter(structuredClone(challenge)) !== true
        || currentActor?.sessionId !== actor.sessionId || !record?.active || record.session_id !== actor.sessionId
        || record.host_runtime !== actor.hostRuntime || roots.digest(record.write_claim) !== roots.digest(r.claim)) fail('verification-repair-authority-required');
    const pending = readPendingQuestions(structuredClone(challenge));
    if (!Array.isArray(pending) || pending.some(row => row?.status !== 'resolved')) fail('verification-repair-pending-questions');
    side.validateRecoveryRequest(r); roots.validateContract(contract, { owner, revalidate: true });
    if (!bytes(parentFile).equals(parentBytes) || !bytes(baseline.state_file, require('./forge-attempt-recovery').RECOVERY_STATE_MAX_BYTES).equals(stateBytes)
        || outputBytes === null && fs.existsSync(r.resultFile) || outputBytes !== null && (!fs.existsSync(r.resultFile) || !bytes(r.resultFile).equals(outputBytes))
        || responseFile && !bytes(responseFile).equals(responseBytes) || inputFiles.some(row => hash(bytes(row.file)) !== row.sha256)
        || roots.digest(supplement ? supplement.readCodeState() : execution.replayState(r.cwd, contract)) !== roots.digest(codeState)
        || failedRepair && !bytes(failedRepair.file).equals(failedRepair.bytes)) fail('verification-repair-source-changed');
    if (parent.retained_request) require('./forge-request-retention').assertForReceipt(historicalRequest, parent);
  }
  check();
  if (correction) {
    const approvalChallenge = Object.freeze({ dispatch_id: r.dispatchId, parent_receipt_sha256: hash(parentBytes),
      failed_repair_receipt_sha256: hash(failedRepair.bytes), original_plan_sha256: hash(originalPlan), corrected_plan_sha256: hash(plan),
      original_seal_sha256: parent.verification_seal.sha256, corrected_seal_sha256: seal.sha256,
      corrected_commands: Object.freeze(seal.roots.map(row => Object.freeze({ root_id: row.root_id, commands: Object.freeze([...row.commands]) }))) });
    const approval = policyCorrection.approveCorrection(approvalChallenge);
    if (approval?.approved !== true || typeof approval.reference !== 'string' || !approval.reference.trim() || approval.reference.length > 512
        || /[\r\n]/.test(approval.reference)) fail('verification-repair-correction-approval-required');
    check();
    const { observation } = failedRepair;
    correctionEvidence = { kind: 'operator-verification-policy-correction', reference: approval.reference,
      original_plan_sha256: approvalChallenge.original_plan_sha256, corrected_plan_sha256: approvalChallenge.corrected_plan_sha256,
      original_seal_sha256: approvalChallenge.original_seal_sha256, corrected_seal_sha256: approvalChallenge.corrected_seal_sha256,
      failed_repair_receipt_sha256: approvalChallenge.failed_repair_receipt_sha256,
      failure_observation: { reference: observation.reference, root_id: observation.root_id, check_index: observation.check_index,
        command_sha256: observation.command_sha256, exit_code: observation.exit_code } };
  }
  const info = { schema_version: 1, kind: 'owner-criterion-verification-repair', reference, ...challenge,
    verification_seal_sha256: seal.sha256, provider_called: false, worker_budget_unchanged: true,
    ...(dependency?.evidence.length === 1 ? { test_dependency_correction: dependency.evidence[0] }
      : dependency ? { test_dependency_corrections: dependency.evidence } : {}),
    ...(measured ? { premeasured_output: measured.evidence } : {}),
    ...(correctionEvidence ? { original_verification_seal_sha256: parent.verification_seal.sha256, policy_correction: correctionEvidence } : {}) };
  const prefix = path.join(path.dirname(r.resultFile), 'forge-verification-repair-' + crypto.randomBytes(24).toString('hex'));
  const receiptFile = prefix + '.receipt.json', resultFile = prefix + '.result.json';
  for (const file of [receiptFile, resultFile]) for (const root of [owner, ...contract.code_roots.map(row => row.path)]) require('./forge-xllm').validateResultFileTarget(file, root);
  const milestoneDelivery = parent.milestone_delivery ? {
    ...parent.milestone_delivery, protected_roots: retainedDeliveryRoots(parent, owner),
    ...(supplement ? { code_state: codeState } : {}),
  } : { plan_sha256: hash(originalPlan), verified_files: verifiedFiles,
    protected_owner: baseline.protected_owner, protected_roots: baseline.protected_roots, code_state: codeState };
  const seed = { ...structuredClone(parent), phase: 'executed', result: structuredClone(result), verification_successor: info,
    verification_seal: structuredClone(seal), milestone_delivery: milestoneDelivery };
  delete seed.delivery_capture;
  function assertRecord(record) {
    check();
    for (const key of ['fingerprint', 'dispatch_id', 'recovery_identity_sha256', 'verification_seal', 'verification_successor', 'result', 'before', 'milestone_delivery', 'recovery_baseline', 'route']) {
      if (roots.digest(record[key] ?? null) !== roots.digest(seed[key] ?? null)) fail('verification-repair-record-changed');
    }
  }
  const handle = Object.freeze({}); records.set(handle, { requestHash: roots.digest(r), check, assertRecord, seal, info, historicalRequest,
    bindings: declared, receiptFile, resultFile, seed, used: false });
  return handle;
}
function read(handle, request, record) {
  const held = records.get(handle);
  if (!held || roots.digest(require('./forge-attempt-recovery').canonicalRequest(request)) !== held.requestHash) fail('verification-successor-capability-required');
  if (record === undefined) held.check();
  else held.assertRecord(record);
  return { check: held.check, assertRecord: held.assertRecord, seal: structuredClone(held.seal), info: structuredClone(held.info),
    historicalFingerprint: held.seed.fingerprint, historicalRequest: structuredClone(held.historicalRequest),
    bindings: structuredClone(held.bindings), receiptFile: held.receiptFile, resultFile: held.resultFile,
    expectedOwner(record, expected) { held.assertRecord(record); return require('./forge-protected-owner-activity').expectedProtectedOwner(request.contextRoot, expected); },
    initialize() { held.check(); if (held.used || fs.existsSync(held.receiptFile) || fs.existsSync(held.resultFile)) fail('verification-successor-already-used');
      held.used = true; fs.writeFileSync(held.receiptFile, JSON.stringify(held.seed, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); },
  };
}
module.exports = { create, read, observePremeasuredOutput };
