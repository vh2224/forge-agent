#!/usr/bin/env node
'use strict';

/*
 * forge-surgical-reset.js — surgical reset engine + CLI (M013 S01).
 *
 * SAFETY-CRITICAL. This module RESETS a git working tree. A bug here can destroy
 * a user's uncommitted work. Every design decision below is load-bearing; do not
 * "simplify" without re-reading .gsd/milestones/M013/slices/S01/S01-RISK.md.
 *
 * The problem it solves: the sidecar (codex/agy) runs in the user's worktree with
 * auto_commit:false. When the sidecar fails and we fall back to Claude, we must
 * undo ONLY what the sidecar touched — never the work the user already had
 * uncommitted before dispatch. The legacy reset was `git checkout $SHA -- . &&
 * git clean -fd` which nukes ALL uncommitted work (Blocker: destroys pre-existing).
 *
 * The mechanism (locked design — do not deviate):
 *   1. BEFORE dispatch, snapshot the pre-existing dirty set as {path, hash} pairs
 *      (git hash-object of current content; hash:null for a pre-existing deletion).
 *      Persist it in the state file alongside start_sha (survives the poll loop +
 *      auto-compact — shell vars do not).
 *   2. AFTER the run, the reset target = (changes vs START_SHA) MINUS (pre_dirty
 *      paths whose CURRENT hash still equals the snapshot hash).
 *   3. OVERLAP DETECTION (non-negotiable): a pre-dirty tracked file ALWAYS appears
 *      in the post-run diff vs START_SHA even if the sidecar never touched it — a
 *      pure path-set diff cannot tell "intact" from "also-touched". So we re-hash
 *      every pre_dirty path: if any diverged, the sidecar ALSO wrote a pre-dirty
 *      file → abort, reset NOTHING (not even the non-overlapped files), exit 3.
 *
 * VCS I/O is delegated to forge-vcs.js, which uses argv arrays and NUL-delimited
 * parsing so paths with spaces/quotes/newlines remain safe.
 */

const fs = require('fs');
const path = require('path');
const vcs = require('./forge-vcs.js');

const { isGsdPath, parsePorcelainZ, parseNameStatusZ, pruneEmptyParents } = vcs;

/**
 * Named install-artifact rule (S03 B2/W4). S03 is the first networked/npm
 * install path: a failed install can leave thousands of files behind, and
 * comparing them would turn the overlap hard-guard into a volume failure.
 * The 2026-06-10 incident established why this must remain conservative: a
 * dirty worktree was removed with --force. Removing this rule makes the first
 * failed install after npm has run either inoperable or destructive.
 */
function isInstallArtifactPath(p) {
  const normalized = String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\.\//, '');
  return normalized.split('/').some((segment) => segment === 'node_modules');
}

/**
 * @param {string} p
 * @param {Set<string>} [trackedInstall] paths under node_modules that ARE tracked
 */
function isExcludedPath(p, trackedInstall) {
  if (isGsdPath(p)) return true;
  if (!isInstallArtifactPath(p)) return false;
  // A TRACKED path under node_modules is ordinary version-controlled content; the
  // install rule exists for the thousands of UNTRACKED files a failed install leaves.
  // Excluding a tracked one applied to EVERY site sharing this predicate, including
  // restoreAndRemove and verifyReset: a tracked node_modules file the sidecar modified
  // was never restored, never raised as overlap, and verifyReset then returned
  // verified:true over a tree it had not inspected (S03 review R6).
  return !(trackedInstall && trackedInstall.has(p));
}

const OPTS = { exclude: isExcludedPath, maxBuffer: 32 * 1024 * 1024 };

// Memo for the tracked-install set, keyed per (cwd, vcs). Cleared at the top of
// every resetFromState so staleness can never outlive one reset: within a reset the
// index membership of install paths is stable (this engine never runs add/rm, and
// `checkout <sha> -- <paths>` only rewrites entries for paths already tracked).
const trackedInstallCache = new Map();

function trackedInstallArtifacts(cwd, vcsName = 'git') {
  const key = `${cwd}:${vcsName}`;
  if (trackedInstallCache.has(key)) return trackedInstallCache.get(key);
  const set = new Set();
  // Non-git backends and an unaskable question both fall back to the pre-R6 posture
  // (treat every install path as excluded) rather than to the opposite, which would
  // feed a failed install's whole output into the overlap comparison — the volume
  // failure this rule was created to prevent.
  const result = vcs.listTracked(cwd, { maxBuffer: OPTS.maxBuffer, vcs: vcsName });
  if (result.ok) {
    for (const p of result.paths) if (isInstallArtifactPath(p)) set.add(p);
  }
  trackedInstallCache.set(key, set);
  return set;
}

function optionsFor(cwd, vcsName, census) {
  const trackedInstall = trackedInstallArtifacts(cwd, vcsName);
  return {
    maxBuffer: OPTS.maxBuffer,
    exclude(p) {
      const excluded = isExcludedPath(p, trackedInstall);
      if (census && excluded && isInstallArtifactPath(p)) census.add(String(p));
      return excluded;
    },
  };
}

function attachCensus(entries, census) {
  if (census && census.size > 0) {
    Object.defineProperty(entries, 'excluded_install_artifacts', {
      value: census.size,
      enumerable: false,
      configurable: true,
    });
  }
  return entries;
}

/**
 * Census the install artifacts git never reports. When node_modules is gitignored
 * (the common case) porcelain lists nothing, so the exclude callback sees nothing
 * and the telemetry would read 0. Adds REAL relative paths to the same Set the
 * callback fills, so the two sources union instead of double-counting — they were
 * summed before, reporting ~2x whenever node_modules was NOT ignored (S03 review R7).
 * Counts files only (directories are not artifacts to compare) and finds nested
 * node_modules too, matching the segment-wise predicate rather than the root alone.
 */
function censusInstallArtifacts(cwd, census, trackedInstall) {
  const pending = [''];
  while (pending.length) {
    const rel = pending.pop();
    let children;
    try { children = fs.readdirSync(path.join(cwd, rel) || cwd, { withFileTypes: true }); } catch { continue; }
    for (const child of children) {
      if (child.name === '.git') continue;
      const childRel = rel ? `${rel}/${child.name}` : child.name;
      if (child.isDirectory() && !child.isSymbolicLink()) { pending.push(childRel); continue; }
      // Tracked install paths are no longer excluded (R6), so they are not part of
      // the exclusion census either — the number must count what was left out.
      if (isInstallArtifactPath(childRel) && !trackedInstall.has(childRel)) census.add(childRel);
    }
  }
}

/**
 * git hash-object of the CURRENT content of <relPath> in <cwd>. Returns the SHA-1
 * string, or null when the file does not exist (a pre-existing/current deletion).
 * @returns {string|null}
 */
function hashObject(cwd, relPath, vcsName = 'git') {
  const result = vcs.hashPath(cwd, relPath, { ...optionsFor(cwd, vcsName), vcs: vcsName });
  return result.ok ? result.hash : null;
}

/**
 * Snapshot the pre-existing dirty set as {path, hash} pairs. .gsd/** excluded.
 * hash = git hash-object of current content; null for a pre-existing deletion.
 * Renames contribute BOTH the new path (current content) and the old path
 * (now-missing → hash:null), so an overlap on either side is detected.
 * @returns {{path:string, hash:string|null}[]}
 */
function snapshotFailure(result, message) {
  const error = new Error(message);
  if (result?.vcs !== 'svn' || !result.diagnostic || typeof result.diagnostic !== 'object') return error;
  const source = result.diagnostic, diagnostic = { schema_version: 1, layer: 'snapshot-adapter', reconciliation: 'blocked' };
  const stages = ['policy', 'inventory', 'status', 'properties', 'content', 'missing-paths', 'finalize',
    'baseline:status', 'baseline:info', 'svn:status', 'svn:info', 'svn:proplist', 'svnversion'];
  if (stages.includes(source.stage)) diagnostic.stage = source.stage;
  for (const field of ['budget_ms', 'inventory_entries', 'inventory_bytes', 'content_bytes_read', 'elapsed_ms'])
    if (Number.isSafeInteger(source[field]) && source[field] >= 0) diagnostic[field] = source[field];
  const limits = {};
  for (const field of ['maxEntries', 'maxDepth', 'maxFileBytes', 'maxTotalBytes'])
    if (Number.isSafeInteger(source.limits?.[field]) && source.limits[field] > 0) limits[field] = source.limits[field];
  if (Object.keys(limits).length) diagnostic.limits = limits;
  if (['svn-snapshot-limit', 'svn-snapshot-timeout', 'svn-snapshot-policy-invalid'].includes(result.error)) error.code = result.error;
  error.diagnostic = diagnostic;
  error.hint = 'Snapshot refused; reconciliation is incomplete. Inspect the measured stage, inventory and effective limits. '
    + 'Retain the original attempt evidence; do not raise limits, delete checkout data or skip writer snapshots as an automatic retry.';
  return error;
}

function captureSnapshot(cwd, vcsName = 'git') {
  const census = new Set();
  const result = vcs.captureDirty(cwd, { ...optionsFor(cwd, vcsName, census), vcs: vcsName });
  // Never trust `.entries` without checking `.ok` on a SAFETY-CRITICAL path: a silent
  // `[]` here would make the engine believe there was no pre-existing dirty work (R1).
  if (!result.ok) throw snapshotFailure(result, `${vcsName} status failed: ${result.error}`);
  return attachCensus(result.entries, census);
}

/**
 * All changes in the working tree vs START_SHA, .gsd/** excluded. Union of:
 *   - `git diff --name-status -z <startSha>` (tracked A/M/D/R vs the commit;
 *     a rename R → old becomes D, new becomes A);
 *   - untracked files from `git status --porcelain -uall -z` (?? → A).
 * @returns {{path:string, status:'A'|'M'|'D'}[]}
 */
function computePostChanges(cwd, startSha, vcsName = 'git', options = {}) {
  const census = new Set();
  const result = vcs.postChanges(cwd, startSha, { ...optionsFor(cwd, vcsName, census), vcs: vcsName });
  // The filesystem census is telemetry only. It used to run on EVERY call, and
  // computeLeftover calls this function again, so a full recursive walk happened
  // twice per reset on the critical path for a number nobody reads on that route.
  if (options.census !== false) censusInstallArtifacts(cwd, census, trackedInstallArtifacts(cwd, vcsName));
  return attachCensus(result.entries, census);
}

// ── the pure decision function (the heart of the engine) ────────────────────────

/**
 * PURE. Partition the post-run changes into what the reset should touch, given
 * the pre-dirty snapshot and a live re-hash function.
 *
 * @param {{path:string,status:'A'|'M'|'D'}[]} postChanges
 * @param {{path:string,hash:string|null}[]} preDirty
 * @param {(path:string)=>string|null} hashNow  re-hash of current content (injectable)
 * @returns {{restore:string[], remove:string[], preserved:string[], overlap:string[], excluded_install_artifacts?:number}}
 *
 * OVERLAP is computed over EVERY pre_dirty path (re-hashed), independent of the
 * post-run diff: a pre-dirty path whose current hash diverges from the snapshot
 * hash means the sidecar ALSO wrote it. Any overlap → the CALLER must execute
 * NOTHING (checked again in executeReset as a hard guard).
 */
function computeResetTarget(postChanges, preDirty, hashNow) {
  const preByPath = new Map(preDirty.map((d) => [d.path, d.hash]));
  const preserved = [];
  const overlap = [];

  for (const { path: p, hash: snapHash } of preDirty) {
    const current = hashNow(p);
    if (current === snapHash) preserved.push(p);
    else overlap.push(p);
  }

  const restore = [];
  const remove = [];
  for (const { path: p, status } of postChanges) {
    if (preByPath.has(p)) continue; // pre-existing → never a reset target
    if (status === 'A') remove.push(p);
    else restore.push(p); // M or D → restore from START_SHA
  }

  const target = { restore, remove, preserved, overlap };
  if (postChanges.excluded_install_artifacts > 0) {
    target.excluded_install_artifacts = postChanges.excluded_install_artifacts;
  }
  return target;
}

// ── reset execution + verification ──────────────────────────────────────────────

/**
 * Execute the reset. HARD GUARD: refuses to run when target.overlap is non-empty.
 * - restore: `git checkout START_SHA -- <paths...>` in one batched, shell-free call.
 * - remove:  fs.rmSync each file + prune emptied parent dirs.
 * Never touches preserved paths, never touches .gsd/**.
 * @returns {{restored:string[], removed:string[]}}
 */
function executeReset(cwd, startSha, target, vcsName = 'git') {
  const result = vcs.restoreAndRemove(cwd, startSha, target, { ...optionsFor(cwd, vcsName), vcs: vcsName });
  if (!result.ok) throw new Error(`surgical reset checkout failed: ${result.error}`);
  // #104: the restore is a `git checkout`, which honours `core.autocrlf`. Where
  // that converts (or where the probe could not tell), the operator hears it
  // HERE -- at the reset -- instead of meeting a silently CRLF-normalised file
  // later. `eol` is null when nothing was restored, and its `message` is null
  // whenever conversion was measured NOT to apply, so the quiet case stays
  // quiet. The behaviour is unchanged: this says what happened, it does not
  // change what happens.
  return { restored: result.restored, removed: result.removed, eol: result.eol || null };
}

/**
 * Recompute which paths, among the post-run changes vs START_SHA, are NOT
 * accounted for by the pre-dirty snapshot (i.e. still diverge from the
 * untouched pre-existing content). Shared by verifyReset (code:2 path) and by
 * the throw-path diagnostic in resetFromState (R1) — same derivation, same
 * shape, so both failure surfaces give the operator identical visibility.
 * Re-queries live state (postChanges/hashObject) rather than trusting any
 * `restored`/`removed` array, per the S03/R2 contract: those arrays are not
 * an audit trail when `ok:false`.
 * @returns {string[]}
 */
function computeLeftover(cwd, startSha, preDirty, vcsName = 'git') {
  const preByPath = new Map(preDirty.map((d) => [d.path, d.hash]));
  // No census on this route: `leftover` is consumed as a plain array (serialized in
  // the ok:false result, or read for .length by verifyReset), so attaching a
  // non-enumerable count here was dead — unlike the computePostChanges attachment,
  // which computeResetTarget really reads (S03 review R12, half-true).
  const post = computePostChanges(cwd, startSha, vcsName, { census: false });
  const leftover = [];
  for (const { path: p } of post) {
    if (!preByPath.has(p)) { leftover.push(p); continue; }
    if (hashObject(cwd, p, vcsName) !== preByPath.get(p)) leftover.push(p);
  }
  return leftover;
}

/**
 * Verify the tree after a reset: recompute the post-run changes; every remaining
 * change MUST be a pre_dirty path whose current hash still equals the snapshot
 * hash (i.e. only the preserved pre-existing work is left). Anything else is a
 * leftover → verification fails.
 * @returns {{verified:boolean, leftover:string[]}}
 */
function verifyReset(cwd, startSha, preDirty, vcsName = 'git') {
  const leftover = computeLeftover(cwd, startSha, preDirty, vcsName);
  return { verified: leftover.length === 0, leftover };
}

// ── state file (persisted snapshot; survives the poll loop + auto-compact) ───────

function writeJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  fs.renameSync(tmp, file);
}

function readState(stateFile) {
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
}

/**
 * Parse the raw `svnversion` result into a durable, comparison-safe revision
 * range. This is deliberately pure: `svnversion` itself is invoked only by the
 * VCS seam, so policy can be tested without an SVN executable or working copy.
 *
 * `M`, `S`, and `P` describe working-copy shape, not an obsolete baseline. They
 * are discarded before persistence/comparison. Revision zero is never a valid
 * dispatch baseline (it means the working copy has not been updated yet).
 * @returns {{ok:true,range:string}|{ok:false,error:string}}
 */
function parseSvnBaseline(raw) {
  const match = /^(\d+)(?::(\d+))?[MSP]*$/.exec(String(raw == null ? '' : raw).trim());
  if (!match) return { ok: false, error: 'svn-baseline-unparseable' };
  const lo = Number(match[1]);
  const hi = match[2] === undefined ? null : Number(match[2]);
  if (lo === 0 || hi === 0) return { ok: false, error: 'svn-baseline-zero-revision' };
  return { ok: true, range: hi === null ? String(lo) : `${lo}:${hi}` };
}

function sameRoot(a, b) {
  const key = value => { const real = fs.realpathSync.native(value); return process.platform === 'win32' ? real.toLowerCase() : real; };
  return typeof a === 'string' && key(a) === key(b);
}

function svnSnapshotPreference(cwd) {
  const { SVN_STRICT_TIMEOUT_MS, SVN_STRICT_MAX_TIMEOUT_MS, SVN_SNAPSHOT_PREFERENCE_MAX_BYTES } = vcs;
  const invalid = () => Object.assign(new Error('svn-snapshot-policy-invalid'), { code: 'svn-snapshot-policy-invalid' });
  let resolved;
  try { resolved = require('./forge-prefs').readPrefs(cwd); } catch { throw invalid(); }
  const value = resolved.prefs?.svn_snapshot;
  if (value === undefined) return {};
  if (!resolved.ok || !value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['timeout_ms', 'max_file_bytes', 'max_total_bytes'].includes(key))) throw invalid();
  const bounded = (limit, min, max) => Number.isSafeInteger(limit) && limit >= min && limit <= max;
  if (value.timeout_ms !== undefined && !bounded(value.timeout_ms, SVN_STRICT_TIMEOUT_MS, SVN_STRICT_MAX_TIMEOUT_MS)) throw invalid();
  const strictLimits = {};
  for (const [pref, limit] of [['max_file_bytes', 'maxFileBytes'], ['max_total_bytes', 'maxTotalBytes']]) {
    if (value[pref] === undefined) continue;
    if (!bounded(value[pref], 1, SVN_SNAPSHOT_PREFERENCE_MAX_BYTES)) throw invalid();
    strictLimits[limit] = value[pref];
  }
  return { strictLimits, ...(value.timeout_ms !== undefined ? { strictTimeoutMs: value.timeout_ms } : {}) };
}

/** Capture baseline and dirty hashes as one attempt boundary. A second baseline
 * read closes the commit/update race before an external worker is spawned. */
function captureAttemptSnapshot(cwd, options = {}) {
  const vcsName = options.vcsName || (vcs.detectVcs(cwd) === 'svn' ? 'svn' : 'git');
  const readBaseline = () => {
    const baseline = vcs.baselineId(cwd, { ...OPTS, vcs: vcsName });
    if (!baseline.ok) throw new Error(baseline.error || 'baseline-unavailable');
    if (vcsName !== 'svn') return baseline.id;
    const parsed = parseSvnBaseline(baseline.id);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.range;
  };
  const before = readBaseline();
  const preDirty = captureSnapshot(cwd, vcsName);
  const after = readBaseline();
  if (before !== after) {
    const error = new Error(`baseline moved while capturing attempt (${before} -> ${after})`);
    error.code = 'snapshot-baseline-moved'; throw error;
  }
  // A review-fix attempt observes the claim-derived scope of its native
  // preparation (native-review-source-containers-v1); other roots stay whole.
  const scope = options.svnReviewScope;
  const reviewObservation = vcsName === 'svn' && scope && sameRoot(scope.code_dir, cwd) ? scope.observation : null;
  const svnState = vcsName === 'svn' ? vcs.captureDirty(cwd, { maxBuffer: OPTS.maxBuffer, vcs: 'svn', strict: true,
    ...(reviewObservation ? { reviewObservation } : svnSnapshotPreference(cwd)) }) : null;
  if (svnState && !svnState.ok) throw snapshotFailure(svnState, svnState.error || 'svn-snapshot-unavailable');
  return { attempt_id: options.attemptId || null, start_sha: before, pre_dirty: preDirty, code_dir: path.resolve(cwd), vcs: vcsName,
    ...(svnState ? { svn_state: svnState } : {}) };
}

// Owner coordination needs the whole SVN tree. The strict snapshot already
// inventories and hashes it within budget, including dirty and ignored paths.
function captureSvnCoordinationSnapshot(cwd, { timeoutMs, ...strictLimits } = {}) {
  const result = vcs.captureDirty(cwd, { maxBuffer: OPTS.maxBuffer, vcs: 'svn', strict: true,
    strictLimits, captureMode: true, coordinationTimeoutMs: timeoutMs });
  if (!result.ok) throw snapshotFailure(result, result.error || 'svn-snapshot-unavailable');
  const baseline = parseSvnBaseline(result.baseline.observed_svnversion);
  if (!baseline.ok) throw new Error(baseline.error);
  return { start_sha: baseline.range, svn_state: result };
}

function currentBaseline(cwd, vcsName) {
  const baseline = vcs.baselineId(cwd, { ...OPTS, vcs: vcsName });
  if (!baseline.ok) throw new Error(baseline.error || 'baseline-unavailable');
  if (vcsName !== 'svn') return baseline.id;
  const parsed = parseSvnBaseline(baseline.id);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.range;
}

/** Capture every repository as one logical attempt. The final baseline pass closes
 * the window in which repo A could move while repo B was being snapshotted. */
function captureMultiAttemptSnapshot(repoRoots, options = {}) {
  if (!Array.isArray(repoRoots) || repoRoots.length < 2) throw new Error('multi-repo snapshot requires at least two roots');
  const roots = repoRoots.map(root => path.resolve(root));
  if (new Set(roots.map(root => process.platform === 'win32' ? root.toLowerCase() : root)).size !== roots.length) {
    throw new Error('multi-repo snapshot roots must be unique');
  }
  const repos = roots.map(root => captureAttemptSnapshot(root, { attemptId: options.attemptId, svnReviewScope: options.svnReviewScope }));
  for (const repo of repos) {
    const current = currentBaseline(repo.code_dir, repo.vcs);
    if (current !== repo.start_sha) {
      const error = new Error(`baseline moved while capturing multi-repo attempt (${repo.code_dir}: ${repo.start_sha} -> ${current})`);
      error.code = 'snapshot-baseline-moved'; throw error;
    }
  }
  return repos;
}

/**
 * Capture START_SHA + the pre-dirty snapshot and write BOTH in ONE atomic write.
 * @returns {object} the written state
 */
function initState(stateFile, { cwd, attempt, repoRoots, executionContract, svnReviewScope, captureSvnReview }) {
  if (captureSvnReview && (!['scoped', 'whole'].includes(captureSvnReview) || !svnReviewScope
      || executionContract || repoRoots?.length !== 1)) {
    throw new Error('isolated single-root SVN review scope required');
  }
  if (executionContract) {
    const roots = require('./forge-code-roots');
    const contract = roots.validateContract(executionContract, { revalidate: true });
    const repos = contract.code_roots.length > 1 ? captureMultiAttemptSnapshot(contract.code_roots.map(r => r.path), { attemptId: attempt })
      : [captureAttemptSnapshot(contract.code_roots[0].path, { attemptId: attempt })];
    repos.forEach(repo => { repo.root_id = contract.code_roots.find(r => roots.key(r.path) === roots.key(repo.code_dir)).id; });
    const primary = repos.find(r => r.root_id === contract.primary_root_id);
    const state = { ...primary, schema_version: 2, execution_contract: contract, attempt, repos, reason: '', result_file: '', transient_retry_count: 0 };
    writeJsonAtomic(stateFile, state); return state;
  }
  if (Array.isArray(repoRoots) && repoRoots.length > 1) {
    const primary = path.resolve(cwd);
    const repos = captureMultiAttemptSnapshot(repoRoots, { attemptId: attempt, svnReviewScope });
    if (!repos.some(repo => path.resolve(repo.code_dir) === primary)) throw new Error('primary cwd must be one of repo roots');
    const primaryState = repos.find(repo => path.resolve(repo.code_dir) === primary);
    const state = {
      attempt: attempt == null ? 1 : attempt,
      start_sha: primaryState.start_sha,
      pre_dirty: primaryState.pre_dirty,
      reason: '', result_file: '', code_dir: primary, transient_retry_count: 0,
      vcs: primaryState.vcs, repos,
    };
    writeJsonAtomic(stateFile, state);
    return state;
  }
  const snapshot = captureAttemptSnapshot(cwd, { attemptId: attempt,
    svnReviewScope: captureSvnReview === 'whole' ? undefined : svnReviewScope });
  const state = {
    attempt: attempt == null ? 1 : attempt,
    start_sha: snapshot.start_sha,
    pre_dirty: snapshot.pre_dirty,
    reason: '',
    result_file: '',
    code_dir: snapshot.code_dir,
    transient_retry_count: 0,
    vcs: snapshot.vcs,
    ...(captureSvnReview ? { svn_state: snapshot.svn_state } : {}),
  };
  if (captureSvnReview) {
    if (!snapshot.svn_state || !vcs.validateSvnStrictSnapshot(snapshot.svn_state)) throw new Error('strict SVN review snapshot required');
    return state;
  }
  writeJsonAtomic(stateFile, state);
  return state;
}

function resetMultiFromState(state) {
  const repos = state.repos;
  const prepared = [];
  // Global preflight: no mutation until every root has the expected VCS/baseline
  // and every pre-dirty hash is proven untouched.
  for (const repo of repos) {
    const detected = vcs.detectVcs(repo.code_dir) === 'svn' ? 'svn' : 'git';
    if (detected !== repo.vcs) return { code: 3, result: { ok: false, abort: 'vcs-state-mismatch', repo: repo.code_dir } };
    const baseline = currentBaseline(repo.code_dir, repo.vcs);
    if (baseline !== repo.start_sha) {
      return { code: 3, result: { ok: false, abort: 'baseline-moved', repo: repo.code_dir,
        expected: repo.start_sha, current: baseline } };
    }
    const preDirty = Array.isArray(repo.pre_dirty) ? repo.pre_dirty : [];
    const post = computePostChanges(repo.code_dir, repo.start_sha, repo.vcs);
    const target = computeResetTarget(post, preDirty, p => hashObject(repo.code_dir, p, repo.vcs));
    prepared.push({ repo, preDirty, target });
  }
  const overlap = prepared.flatMap(item => item.target.overlap.map(file => ({ repo: item.repo.code_dir, path: file })));
  if (overlap.length) return { code: 3, result: { ok: false, overlap, repos: [] } };

  const completed = [];
  try {
    for (const item of prepared) {
      const done = executeReset(item.repo.code_dir, item.repo.start_sha, item.target, item.repo.vcs);
      completed.push({ repo: item.repo.code_dir, ...done, preserved: item.target.preserved });
    }
  } catch (error) {
    error.multi_repo_partial = completed;
    error.code = error.code || 'multi-repo-reset-partial';
    throw error;
  }
  const checks = prepared.map(item => ({ repo: item.repo.code_dir,
    ...verifyReset(item.repo.code_dir, item.repo.start_sha, item.preDirty, item.repo.vcs) }));
  if (checks.some(check => !check.verified)) {
    return { code: 2, result: { ok: false, verified: false, repos: completed, checks } };
  }
  return { code: 0, result: { ok: true, verified: true, repos: completed, checks } };
}

/** Reset only a failed execute attempt owned by one declared repository. */
function resetFailedAttempt(stateFile, context = {}) {
  const state = readState(stateFile);
  if (context.mode !== 'execute') return { ok: false, reason_code: 'reset-refused-read-only' };
  if (context.failed !== true) return { ok: false, reason_code: 'reset-refused-not-failed' };
  if (state.schema_version === 2) return reconcileFailedAttempt(stateFile, context);
  if (!Array.isArray(context.repoRoots) || context.repoRoots.length !== 1) return { ok: false, reason_code: 'reset-refused-multirepo' };
  if (!context.codeDir || path.resolve(context.codeDir) !== path.resolve(state.code_dir) || path.resolve(context.codeDir) !== path.resolve(context.repoRoots[0])) {
    return { ok: false, reason_code: 'reset-refused-code-dir' };
  }
  const reset = resetFromState(stateFile);
  if (reset.code === 3) return { ok: false, reason_code: reset.result.overlap && reset.result.overlap.length ? 'reset-overlap' : (reset.result.abort || 'reset-refused'), reset: reset.result };
  if (reset.code !== 0 || !reset.result.verified) return { ok: false, reason_code: 'reset-unverified', reset: reset.result };
  return { ok: true, reason_code: 'reset-verified', reset: reset.result };
}

const SVN_RECONCILIATION_EVIDENCE = Object.freeze({
  'reset-pre-dirty-changed': 'original-pre-attempt-content-and-properties',
  'reset-unattributed-change': 'independent-delta-attribution-and-foreign-content-preservation',
});

function svnReconciliationDiagnostic(rootId, reasonCode) {
  if (typeof rootId !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(rootId)
      || typeof reasonCode !== 'string' || !Object.hasOwn(SVN_RECONCILIATION_EVIDENCE, reasonCode)) return null;
  return {
    schema_version: 1, kind: 'svn-reconciliation-evidence-required',
    root_id: rootId, reason_code: reasonCode, required_evidence: SVN_RECONCILIATION_EVIDENCE[reasonCode],
  };
}

// Authorship is supplied by a trusted caller's write journal, never inferred
// from the fact that a file changed during a provider turn. JSON cannot carry
// this capability. Every root is inspected before the first reset operation.
function reconcileFailedAttempt(stateFile, context = {}) {
  const state = readState(stateFile), roots = require('./forge-code-roots');
  const completed = [];
  let resetDiagnostic;
  const refuseDelta = (root, reasonCode) => {
    if (root.vcs === 'svn') resetDiagnostic = svnReconciliationDiagnostic(root.id, reasonCode);
    throw new Error(reasonCode);
  };
  const persist = result => {
    updateState(stateFile, { reconciliation: { ...result, observed_at: new Date().toISOString() } });
    return result;
  };
  try {
    const contract = roots.validateContract(state.execution_contract, { revalidate: true });
    if (context.failed !== true || context.processStopped !== true || typeof context.verifyOwnership !== 'function') throw new Error('reset-provenance-required');
    const prepared = contract.code_roots.map(root => {
      const before = state.repos.find(r => r.root_id === root.id);
      if (!before || currentBaseline(root.path, root.vcs) !== before.start_sha) throw new Error('baseline-moved');
      const current = captureAttemptSnapshot(root.path);
      const initial = new Map(before.pre_dirty.map(row => [row.path, row.hash]));
      const now = new Map(current.pre_dirty.map(row => [row.path, row.hash]));
      for (const [file, value] of initial) if (now.get(file) !== value) refuseDelta(root, 'reset-pre-dirty-changed');
      if (root.vcs === 'svn') {
        if (!vcs.validateSvnStrictSnapshot(before.svn_state)) throw new Error('svn-snapshot-required');
        const previous = new Map(before.svn_state.entries.map(row => [row.path, row]));
        const observed = new Map(current.svn_state.entries.map(row => [row.path, row]));
        for (const file of new Set([...previous.keys(), ...observed.keys()])) {
          if (JSON.stringify(previous.get(file)) === JSON.stringify(observed.get(file))) continue;
          if (initial.has(file)) refuseDelta(root, 'reset-pre-dirty-changed');
          roots.resolvePath(contract, { root_id: root.id, path: file });
          if (context.verifyOwnership({ attempt: state.attempt, root_id: root.id, path: file,
            before: previous.get(file), after: observed.get(file), baseline: before.start_sha }) !== true) refuseDelta(root, 'reset-unattributed-change');
        }
      }
      const changed = current.pre_dirty.filter(row => !initial.has(row.path));
      for (const row of changed) {
        roots.resolvePath(contract, { root_id: root.id, path: row.path });
        if (context.verifyOwnership({ attempt: state.attempt, root_id: root.id, path: row.path, hash: row.hash, baseline: before.start_sha }) !== true) refuseDelta(root, 'reset-unattributed-change');
      }
      const post = computePostChanges(root.path, before.start_sha, root.vcs);
      const target = computeResetTarget(post, before.pre_dirty, p => hashObject(root.path, p, root.vcs));
      if (target.overlap.length) throw new Error('reset-overlap');
      return { root, before, current, target };
    });
    for (const item of prepared) {
      if (JSON.stringify(captureAttemptSnapshot(item.root.path)) !== JSON.stringify(item.current)) throw new Error('reset-race');
      executeReset(item.root.path, item.before.start_sha, item.target, item.root.vcs);
      const checked = verifyReset(item.root.path, item.before.start_sha, item.before.pre_dirty, item.root.vcs);
      if (!checked.verified) throw new Error('reset-unverified');
      if (item.root.vcs === 'svn' && JSON.stringify(captureAttemptSnapshot(item.root.path).svn_state.entries) !== JSON.stringify(item.before.svn_state.entries)) throw new Error('reset-unverified');
      completed.push({ root_id: item.root.id, reconciled: true });
      persist({ ok: false, reason_code: 'reset-in-progress', roots: completed,
        pending_roots: prepared.filter(row => !completed.some(done => done.root_id === row.root.id)).map(row => row.root.id) });
      context.onProgress?.({ roots: completed.map(row => ({ ...row })) });
    }
    return persist({ ok: true, reason_code: 'reset-verified', roots: completed, pending_roots: [] });
  } catch (error) {
    return persist({ ok: false, reason_code: error.code || error.message, roots: completed,
      pending_roots: (state.repos || []).map(r => r.root_id).filter(id => !completed.some(r => r.root_id === id)),
      ...(resetDiagnostic ? { reset_diagnostic: resetDiagnostic } : {}) });
  }
}

/** Initialize the durable read-only plan-sidecar state without shell-built JSON.
 * Unlike initState this deliberately performs no git snapshot because plan mode cannot
 * write the workspace. Atomic JSON serialization keeps Windows paths and quotes valid. */
function initReadOnlyState(stateFile, { cwd, attempt, resultFile, contextFile }) {
  const state = {
    attempt: attempt == null ? 1 : attempt,
    reason: '',
    result_file: resultFile,
    code_dir: cwd,
    ctx_file: contextFile,
    transient_retry_count: 0,
  };
  writeJsonAtomic(stateFile, state);
  return state;
}

/** Read-modify-write, atomic, preserving all fields (esp. pre_dirty + start_sha). */
function updateState(stateFile, patch) {
  const state = readState(stateFile);
  const next = { ...state, ...patch };
  writeJsonAtomic(stateFile, next);
  return next;
}

// ── high-level reset (used by the CLI) ──────────────────────────────────────────

/**
 * Full reset flow from a state file. Returns a result object + an exit code.
 * exit 0 ok / 3 overlap-abort (reset NOTHING) / 2 verify-failed.
 */
function resetFromState(stateFile) {
  // Bound the tracked-install memo to ONE reset. The set cannot change during a
  // reset, but a long-lived process (or a test) that resets twice must re-ask
  // rather than decide a destructive question from a stale answer.
  trackedInstallCache.clear();
  const state = readState(stateFile);
  if (state.schema_version === 2) return { code: 3, result: { ok: false, abort: 'reset-provenance-required' } };
  if (Array.isArray(state.repos) && state.repos.length > 1) return resetMultiFromState(state);
  const cwd = state.code_dir;
  const startSha = state.start_sha;
  const preDirty = Array.isArray(state.pre_dirty) ? state.pre_dirty : [];
  const stateVcs = state.vcs;

  // A legacy state predates VCS discrimination. It is intentionally git-only
  // and must not probe: probing would change the existing git path and could
  // reinterpret a durable legacy state under a different VCS.
  let vcsName = 'git';
  if (stateVcs !== undefined) {
    const detectedRaw = vcs.detectVcs(cwd);
    const detected = detectedRaw === 'svn' ? 'svn' : 'git';
    if (stateVcs !== detected) {
      return {
        code: 3,
        result: {
          ok: false,
          abort: 'vcs-state-mismatch',
          expected: stateVcs,
          detected,
          overlap: [],
          preserved: [],
        },
      };
    }
    vcsName = stateVcs;
  }

  if (vcsName === 'svn') {
    const baseline = vcs.baselineId(cwd, { ...OPTS, vcs: 'svn' });
    if (!baseline.ok) throw new Error(baseline.error);
    const parsed = parseSvnBaseline(baseline.id);
    if (!parsed.ok) throw new Error(parsed.error);
    if (parsed.range !== startSha) {
      return {
        code: 3,
        result: {
          ok: false,
          abort: 'svn-revision-moved',
          baseline: startSha,
          current: parsed.range,
          overlap: [],
          preserved: [],
        },
      };
    }
  }

  const post = computePostChanges(cwd, startSha, vcsName);
  const target = computeResetTarget(post, preDirty, (p) => hashObject(cwd, p, vcsName));

  if (target.overlap.length !== 0) {
    return { code: 3, result: {
      ok: false,
      overlap: target.overlap,
      preserved: target.preserved,
      ...(target.excluded_install_artifacts > 0
        ? { excluded_install_artifacts: target.excluded_install_artifacts }
        : {}),
    } };
  }

  let done;
  try {
    done = executeReset(cwd, startSha, target, vcsName);
    if (done.eol && done.eol.message) process.stderr.write(`${done.eol.message}\n`);
  } catch (e) {
    // Best-effort diagnostic (R1): the tree is in an UNKNOWN state per the
    // S03/R2 contract, so this MUST re-query live state, never trust `result`
    // fields off the throw. If the re-query itself fails, the ORIGINAL error
    // must survive untouched — a diagnostic that swallows the real cause
    // would be worse than no diagnostic at all.
    try {
      e.leftover = computeLeftover(cwd, startSha, preDirty, vcsName);
    } catch (_diagErr) {
      // swallow: original error below is what matters
    }
    throw e;
  }
  const check = verifyReset(cwd, startSha, preDirty, vcsName);
  if (!check.verified) {
    return {
      code: 2,
      result: { ok: false, restored: done.restored, removed: done.removed, verified: false, leftover: check.leftover },
    };
  }
  return {
    code: 0,
    result: {
      ok: true,
      restored: done.restored,
      removed: done.removed,
      preserved: target.preserved,
      verified: true,
      ...(target.excluded_install_artifacts > 0
        ? { excluded_install_artifacts: target.excluded_install_artifacts }
        : {}),
    },
  };
}

// ── claimed backup + reset (S02/T03, additive) ──────────────────────────────────
//
// The M013 engine above stays the ONLY diff/reset motor and is not modified. The
// abandonment path (S02/T04) needs two guarantees its legacy callers never had:
//   1. every byte about to be reverted is first copied into an exclusive,
//      link-free backup that is re-read and verified (blobs + manifest);
//   2. the reset touches ONLY paths the attempt concretely claimed, per root.
// Both functions compose computePostChanges / computeResetTarget / executeReset /
// verifyReset / captureAttemptSnapshot. Neither writes the state file: that is
// why reconcileFailedAttempt (which persists `reconciliation`) is not reused.
// Diagnostics carry closed codes, root ids, root-relative paths, counts and
// hashes only — never absolute paths, file bytes or caller error messages.

const BACKUP_RESET_CODES = Object.freeze([
  'reset-unclaimed-change',
  'reset-concrete-claims-required',
  'backup-conflict',
  'backup-target-invalid',
  'backup-unverified',
  'reset-target-changed',
  'reset-partial',
  // reused from the existing engine/reconciliation vocabulary
  'reset-overlap',
  'baseline-moved',
  'reset-pre-dirty-changed',
  'reset-unverified',
  // internal integrity: the state/handles given to this API are not a v2
  // attempt it can prove (schema, contract, strict SVN snapshot, callbacks)
  'reset-input-invalid',
]);
const BACKUP_MANIFEST_VERSION = 1;
const SHA256_RE = /^[a-f0-9]{64}$/;

function sha256(bytes) {
  return require('crypto').createHash('sha256').update(bytes).digest('hex');
}

function safeCode(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value) ? value : null;
}

function resetRefusal(code, detail, extra = {}) {
  const reason = BACKUP_RESET_CODES.includes(code) ? code : 'reset-input-invalid';
  const error = new Error(reason);
  error.code = reason;
  error.reset_refusal = true;
  error.detail = safeCode(detail);
  error.extra = extra;
  return error;
}

function refusalResult(error, fallback) {
  if (error && error.reset_refusal) {
    return { ok: false, reason_code: error.code, ...(error.detail ? { detail: error.detail } : {}), ...error.extra };
  }
  // Unexpected failure (I/O, VCS binary, snapshot limits): never an ok:true and
  // never the original message, which may carry private paths.
  return { ok: false, reason_code: fallback, ...(safeCode(error && error.code) ? { detail: error.code } : {}) };
}

function lstatOrNull(file) {
  try { return fs.lstatSync(file, { bigint: true }); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Every EXISTING component of an absolute path, from the filesystem root, must be
 * a plain directory. A symlink or junction anywhere could redirect the backup. */
function assertNoLinkComponents(absolute, code) {
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean)) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw resetRefusal(code, 'backup-path-link');
  }
}

/** The backup directory must be link-free and outside the owner and every root
 * (both directions), measured on the physical path of its deepest existing ancestor. */
function validateBackupDir(backupDir, contract) {
  const roots = require('./forge-code-roots');
  if (typeof backupDir !== 'string' || !path.isAbsolute(backupDir) || backupDir.includes('\0')) {
    throw resetRefusal('backup-target-invalid', 'backup-dir-absolute-required');
  }
  const absolute = path.resolve(backupDir);
  assertNoLinkComponents(absolute, 'backup-target-invalid');
  let existing = absolute;
  const rest = [];
  while (!lstatOrNull(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  const physical = path.join(fs.realpathSync.native(existing), ...rest);
  for (const guarded of [contract.owner, ...contract.code_roots.map((root) => root.path)]) {
    if (roots.within(guarded, physical) || roots.within(physical, guarded)) {
      throw resetRefusal('backup-target-invalid', 'backup-dir-inside-protected-root');
    }
  }
  return absolute;
}

/** Read a backup file that must be a regular, singly-linked file. null = absent. */
function readBackupFile(file, code) {
  const stat = lstatOrNull(file);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) throw resetRefusal(code, 'backup-file-link');
  const bytes = fs.readFileSync(file);
  const again = lstatOrNull(file);
  if (!again || again.ino !== stat.ino || again.dev !== stat.dev || again.nlink !== 1n) throw resetRefusal(code, 'backup-file-replaced');
  return bytes;
}

/** Exclusive publication (wx, 0o600). An existing file is accepted only when it is
 * byte-identical (idempotence); anything else is a conflict. Always re-read. */
function publishExclusive(file, bytes) {
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = readBackupFile(file, 'backup-target-invalid');
    if (!existing || !existing.equals(bytes)) throw resetRefusal('backup-conflict');
  }
  const reread = readBackupFile(file, 'backup-target-invalid');
  if (!reread || !reread.equals(bytes)) throw resetRefusal('backup-unverified', 'backup-reread-mismatch');
}

/** Current bytes of one reset target inside a root, or null when absent. The
 * path is re-resolved through forge-code-roots (no link ancestor, no escape) and
 * the leaf must be a regular singly-linked file read through the opened handle. */
function readTargetBytes(contract, root, relPath) {
  const roots = require('./forge-code-roots');
  let resolved;
  try { resolved = roots.resolvePath(contract, { root_id: root.id, path: relPath }); } catch (error) {
    throw resetRefusal('backup-target-invalid', error.code || 'reset-target-path-invalid', { root_id: root.id });
  }
  const stat = lstatOrNull(resolved.absolute);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
    throw resetRefusal('backup-target-invalid', 'reset-target-not-regular-file', { root_id: root.id });
  }
  const fd = fs.openSync(resolved.absolute, 'r');
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.ino !== stat.ino || opened.size !== stat.size) {
      throw resetRefusal('backup-target-invalid', 'reset-target-replaced', { root_id: root.id });
    }
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function loadClaimedState(stateFile) {
  const roots = require('./forge-code-roots');
  let bytes; let state;
  try { bytes = fs.readFileSync(stateFile); state = JSON.parse(bytes.toString('utf8')); } catch {
    throw resetRefusal('reset-input-invalid', 'state-unreadable');
  }
  if (!state || state.schema_version !== 2 || !state.execution_contract || !Array.isArray(state.repos)) {
    throw resetRefusal('reset-input-invalid', 'state-schema-unsupported');
  }
  let contract;
  try { contract = roots.validateContract(state.execution_contract, { revalidate: true }); } catch (error) {
    throw resetRefusal(error.code === 'root-identity-changed' ? 'baseline-moved' : 'reset-input-invalid', error.code || 'execution-contract-invalid');
  }
  return { state, stateSha: sha256(bytes), contract, contractSha: roots.digest(state.execution_contract) };
}

/** Claims are concrete per root: { root_id, path } or 'root::path'. Globs are
 * refused (as inspectPreSpawn does); forge-code-roots normalizes separators,
 * refuses protected/escaping paths and supplies the case-folding key. */
function normalizeClaims(contract, claims) {
  const roots = require('./forge-code-roots');
  if (!Array.isArray(claims) || claims.length === 0) throw resetRefusal('reset-concrete-claims-required', 'claims-required');
  return claims.map((claim) => {
    const raw = typeof claim === 'string' ? claim : claim && claim.path;
    if (typeof raw !== 'string' || /[*?]/.test(raw)) throw resetRefusal('reset-concrete-claims-required', 'claim-glob');
    let resolved;
    try { resolved = roots.resolvePath(contract, claim); } catch (error) {
      throw resetRefusal('reset-concrete-claims-required', error.code || 'claim-invalid');
    }
    return { root_id: resolved.root_id, path: resolved.path, key: roots.key(resolved.path) };
  });
}

function claimCovers(own, relPath) {
  const k = require('./forge-code-roots').key(relPath);
  return own.some((claim) => k === claim.key || k.startsWith(`${claim.key}/`));
}

function claimAncestor(own, relPath) {
  const k = require('./forge-code-roots').key(relPath);
  return own.some((claim) => k === '' || claim.key.startsWith(`${k}/`));
}

function sortedRows(rows) {
  return JSON.stringify([...rows].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
}

/** Live inspection of one root, the same checks as reconcileFailedAttempt with
 * claims replacing the ownership callback. Throws a named refusal; mutates nothing. */
function inspectClaimedRoot(state, root, claims) {
  const before = state.repos.find((repo) => repo.root_id === root.id);
  if (!before || before.vcs !== root.vcs || typeof before.start_sha !== 'string' || !Array.isArray(before.pre_dirty)) {
    throw resetRefusal('reset-input-invalid', 'state-root-missing', { root_id: root.id });
  }
  let baseline;
  try { baseline = currentBaseline(root.path, root.vcs); } catch {
    throw resetRefusal('baseline-moved', 'baseline-unavailable', { root_id: root.id });
  }
  if (baseline !== before.start_sha) throw resetRefusal('baseline-moved', null, { root_id: root.id });
  const post = computePostChanges(root.path, before.start_sha, root.vcs);
  const target = computeResetTarget(post, before.pre_dirty, (p) => hashObject(root.path, p, root.vcs));
  if (target.overlap.length) throw resetRefusal('reset-overlap', null, { root_id: root.id, count: target.overlap.length });
  const current = captureAttemptSnapshot(root.path, { vcsName: root.vcs });
  const initial = new Map(before.pre_dirty.map((row) => [row.path, row.hash]));
  const now = new Map(current.pre_dirty.map((row) => [row.path, row.hash]));
  for (const [file, value] of initial) {
    if (now.get(file) !== value) throw resetRefusal('reset-pre-dirty-changed', null, { root_id: root.id });
  }
  const own = claims.filter((claim) => claim.root_id === root.id);
  const unclaimed = new Set();
  if (root.vcs === 'svn') {
    if (!vcs.validateSvnStrictSnapshot(before.svn_state)) throw resetRefusal('reset-input-invalid', 'svn-snapshot-required', { root_id: root.id });
    const previous = new Map(before.svn_state.entries.map((row) => [row.path, row]));
    const observed = new Map(current.svn_state.entries.map((row) => [row.path, row]));
    for (const file of new Set([...previous.keys(), ...observed.keys()])) {
      if (JSON.stringify(previous.get(file)) === JSON.stringify(observed.get(file))) continue;
      if (initial.has(file)) throw resetRefusal('reset-pre-dirty-changed', null, { root_id: root.id });
      // The backup keeps file bytes only and `svn revert` also rewinds properties, so a
      // property value the worker produced would be lost with no copy. Refuse before any
      // backup or reset mutation instead of declaring a verified backup.
      const was = previous.get(file), now2 = observed.get(file);
      const propertiesChanged = was && now2 ? was.properties_hash !== now2.properties_hash
        : !!now2 && !!now2.status && now2.status.props !== 'none';
      if (propertiesChanged) throw resetRefusal('reset-target-changed', 'svn-properties-unrecoverable', { root_id: root.id, paths: [file] });
      const kind = (observed.get(file) || previous.get(file)).kind;
      if (!claimCovers(own, file) && !(kind === 'dir' && claimAncestor(own, file))) unclaimed.add(file);
    }
  }
  const restore = [...target.restore].sort();
  const remove = [...target.remove].sort();
  for (const file of [...restore, ...remove]) if (isGsdPath(file) || !claimCovers(own, file)) unclaimed.add(file);
  if (unclaimed.size) {
    throw resetRefusal('reset-unclaimed-change', null, { root_id: root.id, paths: [...unclaimed].sort() });
  }
  return { root, before, target: { restore, remove, preserved: target.preserved, overlap: [] } };
}

function entryFor(relPath, bytes) {
  return { path: relPath, sha256: bytes ? sha256(bytes) : null, size: bytes ? bytes.length : 0 };
}

/**
 * Exclusive, verified backup of every path a claimed reset would revert.
 * Every refusal happens before any byte is written: no root changes, no
 * backup directory or manifest is created. Repeating with identical content
 * returns the same manifest sha (idempotent); any divergence is backup-conflict.
 * @returns {{ok:true, manifest_file:string, manifest_sha256:string, entries:number}|{ok:false, reason_code:string}}
 */
function backupResetTargets(stateFile, { backupDir, claims } = {}) {
  trackedInstallCache.clear();
  try {
    const { state, stateSha, contract, contractSha } = loadClaimedState(stateFile);
    const dir = validateBackupDir(backupDir, contract);
    const normalized = normalizeClaims(contract, claims);
    // Global preflight: every root is proven claimable before anything is read
    // into the backup, so a refusal on root N never leaves a backup of root 1.
    const prepared = contract.code_roots.map((root) => inspectClaimedRoot(state, root, normalized));
    const blobs = new Map();
    const manifestRoots = prepared.map(({ root, before, target }) => {
      const capture = (file, mustExist) => {
        const bytes = readTargetBytes(contract, root, file);
        if (!bytes && mustExist) throw resetRefusal('reset-target-changed', 'reset-target-vanished', { root_id: root.id });
        const entry = entryFor(file, bytes);
        if (bytes) blobs.set(entry.sha256, bytes);
        return entry;
      };
      return {
        root_id: root.id, vcs: root.vcs, start_sha: before.start_sha,
        restore: target.restore.map((file) => capture(file, false)),
        remove: target.remove.map((file) => capture(file, true)),
      };
    });
    if (sha256(fs.readFileSync(stateFile)) !== stateSha) throw resetRefusal('backup-unverified', 'state-file-changed');
    const manifest = {
      schema_version: BACKUP_MANIFEST_VERSION,
      state_file_sha256: stateSha,
      contract_sha256: contractSha,
      roots: manifestRoots,
    };
    const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8');
    const manifestFile = path.join(dir, 'manifest.json');
    const existing = readBackupFile(manifestFile, 'backup-target-invalid');
    if (existing && !existing.equals(bytes)) throw resetRefusal('backup-conflict');
    // First filesystem write of this function.
    const blobDir = path.join(dir, 'blobs');
    fs.mkdirSync(blobDir, { recursive: true, mode: 0o700 });
    assertNoLinkComponents(blobDir, 'backup-target-invalid');
    validateBackupDir(dir, contract);
    for (const [digest, content] of [...blobs].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const file = path.join(blobDir, digest);
      publishExclusive(file, content);
      if (sha256(readBackupFile(file, 'backup-unverified')) !== digest) throw resetRefusal('backup-unverified', 'blob-digest-mismatch');
    }
    publishExclusive(manifestFile, bytes);
    const manifestSha = sha256(bytes);
    verifyBackup({ manifest_file: manifestFile, manifest_sha256: manifestSha }, contract, stateSha, contractSha);
    const entries = manifestRoots.reduce((sum, row) => sum + row.restore.length + row.remove.length, 0);
    return { ok: true, manifest_file: manifestFile, manifest_sha256: manifestSha, entries };
  } catch (error) {
    return refusalResult(error, 'backup-unverified');
  }
}

function validManifestEntry(entry, nullable) {
  return entry && typeof entry.path === 'string' && entry.path && Number.isSafeInteger(entry.size) && entry.size >= 0
    && (entry.sha256 === null ? nullable && entry.size === 0 : SHA256_RE.test(entry.sha256));
}

/** Re-read the manifest by its expected sha and every blob by its digest. */
function verifyBackup(backup, contract, stateSha, contractSha) {
  if (!backup || typeof backup.manifest_file !== 'string' || !SHA256_RE.test(String(backup.manifest_sha256 || ''))) {
    throw resetRefusal('backup-unverified', 'backup-handle-invalid');
  }
  const manifestFile = path.resolve(backup.manifest_file);
  if (path.basename(manifestFile) !== 'manifest.json') throw resetRefusal('backup-unverified', 'backup-handle-invalid');
  const dir = validateBackupDir(path.dirname(manifestFile), contract);
  assertNoLinkComponents(path.join(dir, 'blobs'), 'backup-unverified');
  const bytes = readBackupFile(manifestFile, 'backup-unverified');
  if (!bytes || sha256(bytes) !== backup.manifest_sha256) throw resetRefusal('backup-unverified', 'manifest-digest-mismatch');
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); } catch { throw resetRefusal('backup-unverified', 'manifest-invalid'); }
  if (`${JSON.stringify(manifest)}\n` !== bytes.toString('utf8') || manifest.schema_version !== BACKUP_MANIFEST_VERSION
      || !Array.isArray(manifest.roots) || manifest.contract_sha256 !== contractSha) {
    throw resetRefusal('backup-unverified', 'manifest-invalid');
  }
  if (manifest.state_file_sha256 !== stateSha) throw resetRefusal('backup-unverified', 'state-file-changed');
  const ids = contract.code_roots.map((root) => root.id);
  if (JSON.stringify(manifest.roots.map((row) => row && row.root_id)) !== JSON.stringify(ids)) {
    throw resetRefusal('backup-unverified', 'manifest-roots-mismatch');
  }
  for (const row of manifest.roots) {
    if (!Array.isArray(row.restore) || !Array.isArray(row.remove) || typeof row.start_sha !== 'string'
        || !row.restore.every((entry) => validManifestEntry(entry, true)) || !row.remove.every((entry) => validManifestEntry(entry, false))) {
      throw resetRefusal('backup-unverified', 'manifest-invalid');
    }
    for (const entry of [...row.restore, ...row.remove]) {
      if (entry.sha256 === null) continue;
      const blob = readBackupFile(path.join(dir, 'blobs', entry.sha256), 'backup-unverified');
      if (!blob || blob.length !== entry.size || sha256(blob) !== entry.sha256) throw resetRefusal('backup-unverified', 'blob-digest-mismatch');
    }
  }
  return manifest;
}

/** The live target must equal the manifest target or, on resumption, be a subset
 * whose missing paths are already back at the baseline (computePostChanges no
 * longer lists them). Every live path must still hold exactly the backed-up bytes. */
function matchManifest(contract, item, recorded) {
  const roots = require('./forge-code-roots');
  const { root, before, target } = item;
  if (!recorded || recorded.vcs !== root.vcs || recorded.start_sha !== before.start_sha) {
    throw resetRefusal('backup-unverified', 'manifest-root-mismatch', { root_id: root.id });
  }
  const resumed = [];
  for (const kind of ['restore', 'remove']) {
    const byKey = new Map(recorded[kind].map((entry) => [roots.key(entry.path), entry]));
    const live = new Set(target[kind].map((file) => roots.key(file)));
    for (const file of target[kind]) {
      const entry = byKey.get(roots.key(file));
      if (!entry) throw resetRefusal('reset-target-changed', 'reset-target-outside-manifest', { root_id: root.id });
      const bytes = readTargetBytes(contract, root, file);
      if ((bytes ? sha256(bytes) : null) !== entry.sha256) throw resetRefusal('reset-target-changed', 'reset-target-bytes-changed', { root_id: root.id });
    }
    for (const entry of recorded[kind]) if (!live.has(roots.key(entry.path))) resumed.push(entry.path);
  }
  return resumed.sort();
}

/** Post-condition of one root: no leftover, the dirty set is exactly the baseline
 * pre_dirty (so the unclaimed remainder is untouched) and, for SVN, the strict
 * entries are identical to the attempt snapshot. */
function proveRootReset(root, before) {
  const checked = verifyReset(root.path, before.start_sha, before.pre_dirty, root.vcs);
  if (!checked.verified) throw resetRefusal('reset-unverified', 'reset-leftover', { root_id: root.id, count: checked.leftover.length });
  const after = captureAttemptSnapshot(root.path, { vcsName: root.vcs });
  if (after.start_sha !== before.start_sha || sortedRows(after.pre_dirty) !== sortedRows(before.pre_dirty)) {
    throw resetRefusal('reset-unverified', 'reset-snapshot-diverged', { root_id: root.id });
  }
  if (root.vcs === 'svn' && JSON.stringify(after.svn_state.entries) !== JSON.stringify(before.svn_state.entries)) {
    throw resetRefusal('reset-unverified', 'reset-svn-state-diverged', { root_id: root.id });
  }
}

/** Paths of an interrupted root that are observably back at the baseline. When the
 * tree cannot be re-queried every target path is reported as possibly altered. */
function observedAltered(item) {
  const roots = require('./forge-code-roots');
  const paths = [...item.target.restore, ...item.target.remove].sort();
  try {
    const post = new Set(computePostChanges(item.root.path, item.before.start_sha, item.root.vcs, { census: false })
      .map((entry) => roots.key(entry.path)));
    return { root_id: item.root.id, paths: paths.filter((file) => !post.has(roots.key(file))), exact: true };
  } catch {
    return { root_id: item.root.id, paths, exact: false };
  }
}

function callAssertUnchanged(assertUnchanged, observation) {
  try { assertUnchanged(Object.freeze(observation)); } catch (error) {
    throw resetRefusal('reset-target-changed', 'assert-unchanged', {
      ...(observation.root_id ? { root_id: observation.root_id } : {}),
      ...(safeCode(error && error.code) ? { assert_code: error.code } : {}),
    });
  }
}

/**
 * Surgical reset limited to claimed paths, from a verified backup. Calls
 * assertUnchanged before the first mutation and before each root, re-inspects
 * each root right before touching it and proves it afterwards. Never writes the
 * state file. A failure after any root is proven is reset-partial with the
 * altered/pending roots explicit; the same backup resumes it.
 */
function resetClaimedAttempt(stateFile, { backup, claims, assertUnchanged, onProgress } = {}) {
  trackedInstallCache.clear();
  const rootsDone = [];
  const altered = [];
  const alreadyReset = [];
  let allRoots = [];
  let inFlight = null;
  let mutated = false;
  const pending = () => allRoots.filter((id) => !rootsDone.includes(id));
  try {
    if (typeof assertUnchanged !== 'function') throw resetRefusal('reset-input-invalid', 'assert-unchanged-required');
    if (onProgress !== undefined && typeof onProgress !== 'function') throw resetRefusal('reset-input-invalid', 'on-progress-invalid');
    const { state, stateSha, contract, contractSha } = loadClaimedState(stateFile);
    allRoots = contract.code_roots.map((root) => root.id);
    const manifest = verifyBackup(backup, contract, stateSha, contractSha);
    const normalized = normalizeClaims(contract, claims);
    const recordedFor = (root) => manifest.roots.find((row) => row.root_id === root.id);
    // Global preflight: no mutation until every root matches its manifest.
    for (const root of contract.code_roots) matchManifest(contract, inspectClaimedRoot(state, root, normalized), recordedFor(root));
    callAssertUnchanged(assertUnchanged, { phase: 'before-first-mutation', roots: [...allRoots] });
    for (const root of contract.code_roots) {
      // Revalidate this root immediately before touching it.
      const item = inspectClaimedRoot(state, root, normalized);
      const resumed = matchManifest(contract, item, recordedFor(root));
      callAssertUnchanged(assertUnchanged, { phase: 'before-root', root_id: root.id });
      const paths = [...item.target.restore, ...item.target.remove].sort();
      if (paths.length) {
        inFlight = item;
        mutated = true;
        executeReset(root.path, item.before.start_sha, item.target, root.vcs);
      }
      proveRootReset(root, item.before);
      inFlight = null;
      altered.push({ root_id: root.id, paths });
      if (resumed.length) alreadyReset.push({ root_id: root.id, paths: resumed });
      rootsDone.push(root.id);
      if (onProgress) onProgress({ roots_done: [...rootsDone], pending_roots: pending() });
    }
    return { ok: true, verified: true, roots_done: [...rootsDone], pending_roots: [], altered, already_reset: alreadyReset,
      manifest_sha256: backup.manifest_sha256 };
  } catch (error) {
    if (inFlight) altered.push(observedAltered(inFlight));
    const refusal = refusalResult(error, 'reset-unverified');
    const effects = { roots_done: [...rootsDone], pending_roots: pending(), altered, already_reset: alreadyReset };
    if (rootsDone.length) {
      const { reason_code: cause, ok, ...rest } = refusal;
      return { ...rest, ok: false, reason_code: 'reset-partial', cause_code: cause, ...effects };
    }
    if (mutated) {
      const { reason_code: cause, ok, ...rest } = refusal;
      return { ...rest, ok: false, reason_code: 'reset-unverified', cause_code: cause, ...effects };
    }
    return { ...refusal, ...effects };
  }
}

module.exports = {
  reconcileFailedAttempt,
  svnReconciliationDiagnostic,
  isGsdPath,
  isInstallArtifactPath,
  parsePorcelainZ,
  parseNameStatusZ,
  parseSvnBaseline,
  captureAttemptSnapshot,
  captureSvnCoordinationSnapshot,
  svnSnapshotPreference,
  captureMultiAttemptSnapshot,
  hashObject,
  captureSnapshot,
  computePostChanges,
  computeResetTarget,
  computeLeftover,
  executeReset,
  verifyReset,
  pruneEmptyParents,
  writeJsonAtomic,
  readState,
  initState,
  initReadOnlyState,
  updateState,
  resetFromState,
  resetMultiFromState,
  resetFailedAttempt,
  // Additive (S02/T03): claimed backup + reset for attempt abandonment.
  BACKUP_RESET_CODES,
  backupResetTargets,
  resetClaimedAttempt,
};

// ── CLI (manual argv parse, no deps — mold: forge-xllm.js) ───────────────────────

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i += 1;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function usageError(msg) {
  process.stderr.write(`forge-surgical-reset: ${msg}\n`);
  process.exit(1);
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  try {
    if (args['state-init']) {
      if (!args.state || !args.cwd) usageError('--state-init requires --state <file> --cwd <dir>');
      const attempt = args.attempt != null && args.attempt !== true ? parseInt(args.attempt, 10) : 1;
      let repoRoots;
      if (args['repo-roots'] || args['repo-roots-file']) {
        try { repoRoots = JSON.parse(args['repo-roots-file'] ? fs.readFileSync(args['repo-roots-file'], 'utf8') : args['repo-roots']); }
        catch (error) { usageError(`--repo-roots must be JSON: ${error.message}`); }
      }
      const state = initState(args.state, { cwd: args.cwd, attempt, repoRoots });
      process.stdout.write(state.start_sha + '\n'); // skills capture with $( )
      process.exit(0);
    }

    if (args['state-init-read-only']) {
      if (!args.state || !args.cwd || !args['result-file'] || !args['ctx-file']) {
        usageError('--state-init-read-only requires --state <file> --cwd <dir> --result-file <file> --ctx-file <file>');
      }
      const attempt = args.attempt != null && args.attempt !== true ? parseInt(args.attempt, 10) : 1;
      initReadOnlyState(args.state, {
        cwd: args.cwd,
        attempt,
        resultFile: args['result-file'],
        contextFile: args['ctx-file'],
      });
      process.exit(0);
    }

    if (args['state-update']) {
      if (!args.state) usageError('--state-update requires --state <file>');
      const patch = {};
      if (args.reason != null && args.reason !== true) patch.reason = args.reason;
      if (args['result-file'] != null && args['result-file'] !== true) patch.result_file = args['result-file'];
      if (args['dispatch-id'] != null && args['dispatch-id'] !== true) {
        const dispatchId = String(args['dispatch-id']);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(dispatchId)) {
          usageError('--dispatch-id must be 1-128 safe identifier characters');
        }
        patch.dispatch_id = dispatchId;
      }
      if (args['transient-retry-count'] != null && args['transient-retry-count'] !== true) {
        patch.transient_retry_count = parseInt(args['transient-retry-count'], 10);
      }
      updateState(args.state, patch);
      process.exit(0);
    }

    if (args.reset) {
      if (!args.state) usageError('--reset requires --state <file>');
      try {
        const { code, result } = resetFromState(args.state);
        process.stdout.write(JSON.stringify(result) + '\n');
        process.exit(code);
      } catch (e) {
        // R1: same leftover shape as the code:2 (verify-failed) path, so the
        // operator has identical visibility on both failure surfaces. Exit
        // code stays 1 (unchanged) — this only adds a diagnostic, it never
        // reclassifies the failure as a different exit path.
        const leftover = Array.isArray(e.leftover) ? e.leftover : null;
        if (leftover) {
          process.stdout.write(JSON.stringify({ ok: false, error: e.message, leftover }) + '\n');
        }
        process.stderr.write(`forge-surgical-reset: ${e.message}\n`);
        process.exit(1);
      }
    }

    usageError('one of --state-init | --state-init-read-only | --state-update | --reset is required');
  } catch (e) {
    process.stderr.write(`forge-surgical-reset: ${e.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();
