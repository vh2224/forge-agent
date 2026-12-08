#!/usr/bin/env node
// forge-doctor — schema-version + projection-versioned checks for Forge Agent
//
// Library exports:
//   CURRENT_SCHEMA              // string — 'fragment-store@3.0.0'
//   checkSchema(cwd)            // (cwd?) → { ok, expected, actual, message }
//   checkProjectionVersioned(cwd) // (cwd?) → { ok, tracked: string[], skipped?: string, message }
//   checkPlanRepoDeclared(cwd)  // (cwd?) → { ok, plans: string[], skipped?: string, message }  (advisory)
//   checkWorkspaceConsistency(cwd) // (cwd?) → { ok: true, workspaces, divergentCount, skipped?, message }  (advisory, D3)
//   checkResources(cwd, options)   // (cwd?, { platform?, poolDir? }?) → { ok: true, verdict?, pool?, census?, skipped?, message }  (advisory)
//   checkMemoryQuarantine(cwd)     // (cwd?) → { ok: true, pending, files: string[], skipped?, message }  (advisory, S03/T03)
//   checkClaimStuck(cwd)           // (cwd?) → { ok: true, verdict, stuck, unmeasured, census, skipped?, message }  (advisory, #120)
//
// CLI:
//   node forge-doctor.js --check schema [--cwd <dir>]
//   node forge-doctor.js --check projection-versioned [--cwd <dir>]
//   node forge-doctor.js --check plan-repo-declared [--cwd <dir>]
//   node forge-doctor.js --check workspace-consistency [--cwd <dir>]
//   node forge-doctor.js --check run-overlap [--cwd <dir>]
//   node forge-doctor.js --check resources [--cwd <dir>]
//   node forge-doctor.js --check memory-quarantine [--cwd <dir>]
//   node forge-doctor.js --check claim-stuck [--cwd <dir>]
//   node forge-doctor.js --check all [--cwd <dir>]
//   node forge-doctor.js --fix [--cwd <dir>]
//   node forge-doctor.js --regen-projection [--cwd <dir>]
//   node forge-doctor.js --help
//
// Exit codes: 0 all checks pass, 1 check failed, 2 bad arguments.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// ── Imports from forge-ignore ─────────────────────────────────────────────────
const { PROJECTION_IGNORE_PATHS, detectVcs } = require('./forge-ignore');
const { audit: auditReview } = require('./forge-review-audit');
const { detect: detectCapabilities } = require('./forge-capabilities');
const maintenance = require('./forge-maintenance');

// ── Constants ─────────────────────────────────────────────────────────────────
const CURRENT_SCHEMA = 'fragment-store@3.0.0';
const SCHEMA_FILE = '.gsd/SCHEMA-VERSION';

// Single source of truth for the check names this CLI accepts via `--check`.
// `runCheck` dispatches these; the unknown-check message and `--help` text
// must both be derived from this array — never hand-repeated.
const VALID_CHECKS = ['schema', 'projection-versioned', 'review-model-drift', 'plan-repo-declared', 'capabilities', 'workspace-consistency', 'run-overlap', 'resources', 'memory-quarantine', 'claim-stuck', 'artifact-routing', 'native-hooks'];

// ── checkSchema ───────────────────────────────────────────────────────────────
/**
 * Reads .gsd/SCHEMA-VERSION and compares to CURRENT_SCHEMA.
 * @param {string} [cwd] - Working directory (default: process.cwd())
 * @returns {{ ok: boolean, expected: string, actual: string|null, message: string }}
 */
function checkSchema(cwd) {
  const dir = cwd || process.cwd();
  const schemaPath = path.join(dir, SCHEMA_FILE);

  if (!fs.existsSync(schemaPath)) {
    return {
      ok: false,
      expected: CURRENT_SCHEMA,
      actual: null,
      message: `SCHEMA-VERSION not found at ${schemaPath}. Run --fix to create it.`,
    };
  }

  const actual = fs.readFileSync(schemaPath, 'utf8').trim();

  if (actual === CURRENT_SCHEMA) {
    return {
      ok: true,
      expected: CURRENT_SCHEMA,
      actual,
      message: `Schema version matches: ${actual}`,
    };
  }

  return {
    ok: false,
    expected: CURRENT_SCHEMA,
    actual,
    message: `Schema version mismatch — expected "${CURRENT_SCHEMA}", got "${actual}". Run --fix to update.`,
  };
}

// ── checkProjectionVersioned ──────────────────────────────────────────────────
/**
 * Checks if any projection monolith is tracked by VCS (should be ignored).
 * Uses PROJECTION_IGNORE_PATHS from forge-ignore.js — single source of truth.
 *
 * The membership question goes through the `forge-vcs.js` seam (`isTracked`),
 * never through a VCS command parsed here. This layer previously read
 * `svn status <path>` textually and got the answer backwards on both ends —
 * an ignored path prints `I <path>` (read as tracked) and a versioned clean
 * one prints nothing (read as untracked). Re-implementing VCS access beside
 * the seam is what produced that; the seam owns the oracle now.
 *
 * @param {string} [cwd] - Working directory (default: process.cwd())
 * @returns {{ ok: boolean, tracked: string[], skipped?: string, unreadable?: string[], message: string }}
 */
function checkProjectionVersioned(cwd) {
  const dir = cwd || process.cwd();
  const vcs = detectVcs(dir);

  if (vcs === 'none') {
    return {
      ok: true,
      tracked: [],
      skipped: 'not-git',
      message: 'No VCS detected — projection-versioned check skipped.',
    };
  }

  const { isTracked } = require('./forge-vcs');

  const tracked = [];
  const unreadable = [];
  for (const projPath of PROJECTION_IGNORE_PATHS) {
    const probe = isTracked(dir, projPath, { vcs });
    // `ok: false` is "could not ask" (VCS binary absent), never "the answer is
    // no". Accusing on an unanswered probe is how this check lost the operator's
    // trust in the first place — it is reported, not counted.
    if (!probe.ok) unreadable.push(projPath);
    else if (probe.tracked) tracked.push(projPath);
  }

  const label = vcs === 'svn' ? 'SVN' : 'git';
  const suffix = unreadable.length
    ? ` (${unreadable.length} path(s) could not be probed: ${unreadable.join(', ')})`
    : '';

  if (tracked.length === 0) {
    return {
      ok: true,
      tracked: [],
      ...(unreadable.length ? { unreadable } : {}),
      message: `No projection monoliths are tracked by ${label}.${suffix}`,
    };
  }

  // Both failure texts are verbatim what they were before the seam refactor —
  // `commands/forge-doctor.md` reproduces the git one as sample output.
  const accusation = vcs === 'svn'
    ? `${tracked.length} projection monolith(s) tracked by SVN (should be ignored): ${tracked.join(', ')}`
    : `${tracked.length} projection monolith(s) accidentally tracked by git (should be in .gitignore): ${tracked.join(', ')}`;
  return {
    ok: false,
    tracked,
    ...(unreadable.length ? { unreadable } : {}),
    message: `${accusation}${suffix}`,
  };
}

// ── checkPlanRepoDeclared ─────────────────────────────────────────────────────
//
// Advisory (TASK-018). `repo:` is a frontmatter field introduced AFTER plans already
// existed, so a milestone planned before it — or by an older planner — carries plans that
// cannot be attributed to one repo in a multi-repo workspace. The resolver refuses those
// units fail-closed (`sidecar-code-dir-undeclared`), which is correct but only visible one
// unit at a time, mid-run. This layer answers the question up front: WHICH pending plans
// will refuse. It never writes: filling `repo:` by guesswork is worse than leaving it
// absent, because the resolver TRUSTS the declaration (P4 returns before the probe).

const PLAN_FILE_RE = /-PLAN\.md$/i;
const TASK_PLAN_FILE_RE = /^T.*-PLAN\.md$/i;
// The predicate this layer reports on. Deliberately ONE field: the class ("frontmatter key
// added after plans exist") is broader, but a second real case has to show up before
// generalizing is anything but speculation.
const REQUIRED_PLAN_FIELD = 'repo';

// Recursive walker, zero deps. Never descends into `archive/` and never returns a path
// under `.gsd/archive/` — an archived plan will never be dispatched again, so flagging it
// would be pure noise.
function collectPlanFiles(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'archive') continue;
      collectPlanFiles(full, out);
    } else if (ent.isFile() && PLAN_FILE_RE.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Lists pending plans that declare no `repo:` in a multi-repo workspace.
 * @param {string} [cwd] - Working directory (default: process.cwd())
 * @returns {{ ok: boolean, plans: string[], skipped?: string, message: string }}
 */
function checkPlanRepoDeclared(cwd) {
  const dir = cwd || process.cwd();

  const { discoverRepos } = require('./forge-repos');
  let repos = [];
  try { repos = discoverRepos(dir) || []; } catch (_) { repos = []; }
  if (repos.length < 2) {
    return {
      ok: true,
      plans: [],
      skipped: 'single-repo',
      message: `Workspace has ${repos.length} repo(s) — \`${REQUIRED_PLAN_FIELD}:\` is only needed in a multi-repo workspace; check skipped.`,
    };
  }

  const { parseScalarField, frontmatterOf } = require('./forge-code-dir');

  const candidates = [];
  const milestonesDir = path.join(dir, '.gsd', 'milestones');
  for (const p of collectPlanFiles(milestonesDir, [])) {
    if (TASK_PLAN_FILE_RE.test(path.basename(p))) candidates.push(p);
  }
  const tasksDir = path.join(dir, '.gsd', 'tasks');
  for (const p of collectPlanFiles(tasksDir, [])) candidates.push(p);

  const plans = [];
  for (const planPath of candidates) {
    if (planPath.replace(/\\/g, '/').includes('/.gsd/archive/')) continue;

    // Already executed → declaring `repo:` now changes nothing.
    const planDir = path.dirname(planPath);
    let siblings = [];
    try { siblings = fs.readdirSync(planDir); } catch (_) { siblings = []; }
    if (siblings.some(name => /-SUMMARY\.md$/i.test(name))) continue;

    let text = '';
    try { text = fs.readFileSync(planPath, 'utf8'); } catch (_) { continue; }
    const fm = frontmatterOf(text);
    const status = String(parseScalarField(fm, 'status') || '').toUpperCase();
    if (status === 'DONE' || status === 'DECOMPOSED') continue;

    if (!parseScalarField(fm, REQUIRED_PLAN_FIELD)) {
      plans.push(path.relative(dir, planPath).replace(/\\/g, '/'));
    }
  }

  plans.sort();

  if (plans.length === 0) {
    return {
      ok: true,
      plans: [],
      message: `All pending plans declare \`${REQUIRED_PLAN_FIELD}:\` (${repos.length} repos in workspace).`,
    };
  }

  return {
    ok: true, // advisory — a missing `repo:` is legitimate in a single-repo workspace and
              // is already handled fail-closed by the resolver; this never fails the run.
    plans,
    message: `${plans.length} pending plan(s) declare no \`${REQUIRED_PLAN_FIELD}:\` in a multi-repo workspace (${repos.length} repos). `
      + 'Those whose `writes:`/`expected_output:` cannot be attributed to a single repo will be refused with '
      + '`sidecar-code-dir-undeclared` and fall back to Claude. '
      + `Declaring \`${REQUIRED_PLAN_FIELD}: <repo-dir-name>\` in the plan frontmatter removes the ambiguity up front — `
      + '`--fix` does NOT fill it: the resolver trusts the declaration, so a guessed value is worse than an absent one.',
  };
}

/** Runtime capability diagnostics retained alongside the v4.2 workspace checks. */
function checkCapabilities(cwd, options = {}) {
  let legacy = { probes: {} };
  try { legacy = detectCapabilities(cwd, options); } catch (error) {
    // `--check all` remains useful in a minimal fixture or an uninitialised
    // directory; the richer maintenance report below carries the actionable
    // diagnostic when a catalog is present.
    legacy = { probes: {}, error: error.message };
  }
  const report = maintenance.diagnose({
    ...options,
    repo: options.repo || path.resolve(__dirname, '..'),
    cwd,
    runtime: options.runtime || 'claude',
  });
  const failures = (report.required_failures || []).map((id) => {
    const probe = report.probes && report.probes[id];
    return { id, status: probe && probe.status, reason_code: probe && probe.reason_code };
  });
  const probeFailures = new Set(failures.map((failure) => failure.id));
  const coveredByProbe = (item) => (item.capability === 'core-runtime' && probeFailures.has('node'))
    || (item.capability === 'runtime-adapter' && probeFailures.has(item.runtime));
  const capabilityFailures = (report.diagnostics || [])
    .filter((item) => item.severity === 'fatal' && !coveredByProbe(item))
    .map((item) => ({ capability_id: item.capability, host: item.runtime, status: item.status, reason_code: item.reason_code }));
  const warnings = Object.keys(report.probes || {}).sort()
    .map((id) => report.probes[id])
    .filter((probe) => probe.reason_code === 'not-selected'
      || (probe.status !== 'available' && !(report.required_failures || []).includes(probe.id)))
    .map((probe) => ({ id: probe.id, status: probe.status, reason_code: probe.reason_code }));
  const message = report.ok
    ? `Capabilities ${report.runtime}: required capabilities available (${warnings.length} conditional warning(s)).`
    : `Capabilities ${report.runtime}: ${failures.length} runtime probe failure(s); ${report.fatal_count} fatal diagnostic(s), including ${capabilityFailures.length} capability finding(s) not covered by probes; see diagnostics.`;
  return {
    check: 'capabilities',
    ok: report.ok,
    protocol_version: report.protocol_version,
    runtime: report.runtime,
    // Keep legacy probe fields byte-compatible; richer maintenance diagnostics
    // are additive. Installation failures remain visible even with healthy probes.
    probes: report.probes || legacy.probes || {},
    diagnostics: report.diagnostics || [],
    failures,
    capability_failures: capabilityFailures,
    fatal_count: report.fatal_count,
    warnings,
    message,
  };
}

// ── checkWorkspaceConsistency ─────────────────────────────────────────────────
/**
 * Advisory guard (D3, T04): confronts the registry (~/.claude) against the
 * on-disk marker of each indexed workspace and surfaces divergence. Wraps
 * `auditWorkspaces` from `forge-workspace-consistency.js` — this function does
 * not implement the comparison itself, it only shapes the result the way this
 * CLI's other checks are shaped, following `checkPlanRepoDeclared`'s form.
 *
 * ALWAYS `ok: true` — divergence here is advisory information, never a
 * failure. See `forge-workspace-consistency.js` for the full rationale (D3
 * mandates this guard never blocks).
 *
 * @param {string} [cwd] - Working directory (default: process.cwd())
 * @returns {{ ok: true, workspaces: object[], divergentCount: number, skipped?: string, message: string }}
 */
function checkWorkspaceConsistency(cwd) {
  const dir = cwd || process.cwd();
  const { auditWorkspaces } = require('./forge-workspace-consistency');

  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) {
    return {
      ok: true,
      workspaces: [],
      divergentCount: 0,
      skipped: 'no-home',
      message: 'forge-workspace-consistency: sem HOME resolvível — check pulado (advisory).',
    };
  }

  let result;
  try {
    result = auditWorkspaces({ home, cwd: dir });
  } catch (e) {
    return {
      ok: true, // advisory — an internal error here still must not fail `--check all`
      workspaces: [],
      divergentCount: 0,
      skipped: `error: ${e.message}`,
      message: `forge-workspace-consistency: erro ao auditar (${e.message}) — advisory, não bloqueia.`,
    };
  }

  if (result.skipped) {
    return {
      ok: true,
      workspaces: [],
      divergentCount: 0,
      skipped: result.skipped,
      message: `forge-workspace-consistency: ${result.skipped} — nada a confrontar.`,
    };
  }

  const divergent = result.workspaces.filter((w) => w.status === 'divergent');
  const unreadable = result.workspaces.filter((w) => w.status === 'marker-unreadable');

  if (divergent.length === 0 && unreadable.length === 0) {
    return {
      ok: true,
      workspaces: result.workspaces,
      divergentCount: 0,
      message: `${result.workspaces.length} workspace(s) indexado(s) verificado(s) — registry e marcador consistentes (advisory).`,
    };
  }

  const lines = [];
  for (const w of divergent) {
    for (const d of w.diffs) {
      const reg = d.registry_path || '(ausente)';
      const mk = d.marker_path || '(ausente)';
      lines.push(`${w.workspace}: ${d.name} [${d.kind}] registry=${reg} marcador=${mk}`);
    }
  }
  for (const w of unreadable) {
    lines.push(`${w.workspace}: marcador ilegível (${w.error})`);
  }

  return {
    ok: true, // advisory — never fails `--check all`; D3 requires exit 0 always
    workspaces: result.workspaces,
    divergentCount: divergent.length,
    message: `${divergent.length + unreadable.length} workspace(s) com registry × marcador divergentes ou ilegíveis (advisory, nunca bloqueia):\n    `
      + lines.join('\n    '),
  };
}

// ── checkRunOverlap ──────────────────────────────────────────────────────────
/**
 * Advisory guard (S07/T03): confronts the touch snapshots forge-touch.js
 * records against every other active run and surfaces cross-run file
 * collisions. Wraps `collectRunTouches`/`computeOverlap` from
 * `forge-overlap.js` — this function does not implement the comparison
 * itself, it only shapes the result the way this CLI's other checks are
 * shaped, following `checkWorkspaceConsistency`'s form.
 *
 * ALWAYS `ok: true` — overlap here is advisory information, never a failure.
 * See `forge-overlap.js` for the locked boundary (signals, never sequences)
 * and the verdict floor (`pairs_compared === 0` → `inconclusive`, never a
 * silent `clean`).
 *
 * @param {string} [cwd] - Working directory (default: process.cwd())
 * @returns {{ ok: true, verdict?: string, overlaps: object[], skipped?: string, message: string }}
 */
function checkRunOverlap(cwd) {
  const dir = cwd || process.cwd();
  const { collectRunTouches, computeOverlap, formatOverlap } = require('./forge-overlap');

  const runsDir = path.join(dir, '.gsd', 'forge', 'runs');
  if (!fs.existsSync(runsDir)) {
    return {
      ok: true,
      overlaps: [],
      skipped: 'no-runs-registry',
      message: 'forge-overlap: sem .gsd/forge/runs/ — nada a confrontar (advisory).',
    };
  }

  let result;
  try {
    result = computeOverlap(collectRunTouches(dir, {}));
  } catch (e) {
    return {
      ok: true, // advisory — an internal error here still must not fail `--check all`
      overlaps: [],
      skipped: `error: ${e.message}`,
      message: `forge-overlap: erro ao confrontar (${e.message}) — advisory, não bloqueia.`,
    };
  }

  return {
    ok: true, // advisory — never fails `--check all`, including verdict === 'overlap'
    verdict: result.verdict,
    overlaps: result.overlaps,
    census: {
      runs_examined: result.runs_examined,
      runs_with_touch_data: result.runs_with_touch_data,
      pairs_compared: result.pairs_compared,
      files_compared: result.files_compared,
      skipped: result.skipped.length,
    },
    message: formatOverlap(result),
  };
}

// ── checkResources ───────────────────────────────────────────────────────────
/**
 * Advisory guard (S05/T02): surfaces the S05/T01 census plus a LIVE read of
 * current resource pressure and pool occupancy, in the shape of every other
 * check on this CLI (molde: `checkRunOverlap`). This function does not decide
 * anything about admission/sizing (CONTEXT D10) — it consumes
 * `forge-resources-census.js` (T01), `resolveResourceBudget` (forge-resources.js)
 * and `poolStatus` (forge-resource-pool.js) and formats what they already
 * computed.
 *
 * `noEvents: true` is passed to `resolveResourceBudget` deliberately — this
 * diagnostic runs the resolver LIVE to report current pressure, and without
 * `noEvents` every invocation of this check would append a `resource-admission`
 * event, contaminating the very census it reports (S05-PLAN.md § "O diagnóstico
 * não pode poluir o log que audita"). Proven by a byte-identical events.jsonl
 * before/after test.
 *
 * ALWAYS `ok: true` — resource pressure/pool/census here is advisory
 * information, never a failure. `--check all` never turns red because of this
 * check, including when the census verdict is `degraded`.
 *
 * @param {string} [cwd] - Working directory (default: process.cwd())
 * @param {object} [options] - `{ platform, poolDir }` — both forwarded for
 *   test injection (forced platform degradation, isolated pool root).
 * @returns {{ ok: true, verdict?: string, skipped?: string, message: string }}
 */
function checkResources(cwd, options) {
  const dir = cwd || process.cwd();
  const opts = options || {};

  try {
    const { resolveResourceBudget } = require('./forge-resources.js');
    const { poolStatus } = require('./forge-resource-pool.js');
    const {
      collectResourceEvents, buildCensus, reconcileW3, formatCensus,
    } = require('./forge-resources-census.js');

    // (a) Live pressure — noEvents:true so the diagnostic never contaminates
    // the very stream it audits.
    const contract = resolveResourceBudget({ cwd: dir, noEvents: true, platform: opts.platform });

    const aggregateMb = contract.workers * contract.heapMb;
    const totalMb = Math.round(os.totalmem() / (1024 * 1024));

    const pressureLines = [
      `forge-doctor: pressão viva — reason=${contract.reason} nível=${contract.pressureLevel === null ? 'n/a' : contract.pressureLevel}`
      + ` workers=${contract.workers} heapMb=${contract.heapMb} playwrightWorkers=${contract.playwrightWorkers}`
      + ` enforcement=${contract.enforcement} fonte=${contract.source}`
      + `${contract.maxConcurrentClamp !== undefined ? ` clamp=${contract.maxConcurrentClamp}` : ''}`,
      `  heap agregado: ${aggregateMb} MB (workers × heapMb) vs RAM ${totalMb} MB`
      + `${contract.shadowWait && contract.shadowWait.triggered ? ' · shadow-wait ativo' : ''}`,
    ];

    // (b) Pool occupancy.
    const pool = poolStatus({ poolDir: opts.poolDir });
    const poolLine = pool.ok
      ? `  pool: ceiling=${pool.ceiling} held=${pool.held} free=${pool.free}`
      + ` (${(pool.slots || []).filter((s) => s.state === 'held').length} held-observados)`
      : `  pool: ${pool.reason}`;

    // (c) T01 census + W3 reconciliation.
    const collected = collectResourceEvents(dir, {});
    const census = buildCensus(collected);
    census.w3 = reconcileW3(dir, collected, {});

    const message = [...pressureLines, poolLine, formatCensus(census)].join('\n');

    return {
      ok: true, // advisory — never fails `--check all`, including verdict === 'degraded'
      verdict: census.verdict,
      pool: pool.ok ? { ceiling: pool.ceiling, held: pool.held, free: pool.free } : { reason: pool.reason },
      census: {
        events_scanned: census.events_scanned,
        resource_events: census.resource_events,
        degraded_count: census.degraded_count,
        skipped: census.skipped.length,
      },
      message,
    };
  } catch (e) {
    return {
      ok: true, // advisory — an internal error here still must not fail `--check all`
      skipped: `error: ${e.message}`,
      message: `forge-doctor: erro ao diagnosticar recursos (${e.message}) — advisory, não bloqueia.`,
    };
  }
}

// ── checkMemoryQuarantine ─────────────────────────────────────────────────────
/**
 * Advisory guard (S03/T03): surfaces the memory-quarantine sidecar
 * (`forge-memory-quarantine.js`, T02) — facts refused by `writeFragment`
 * because the target unit is already a `grouped-member` — to the doctor,
 * counted AND named (S03-RISK warning 1: "há pendências" without a number is
 * silence with different clothes). Wraps `listQuarantine`; this function does
 * not implement quarantine itself, it only shapes the result the way this
 * CLI's other checks are shaped (molde: `checkRunOverlap`).
 *
 * ALWAYS `ok: true` — pending quarantine entries are advisory information,
 * never a failure. An empty or missing quarantine directory is `pending: 0`,
 * never an error. An unreadable/corrupted entry is counted as `unreadable`,
 * never dropped silently.
 *
 * @param {string} [cwd] - Working directory (default: process.cwd())
 * @returns {{ ok: true, pending: number, files: string[], skipped?: string, message: string }}
 */
function checkMemoryQuarantine(cwd) {
  const dir = cwd || process.cwd();

  let entries;
  try {
    const { listQuarantine } = require('./forge-memory-quarantine');
    entries = listQuarantine(dir);
  } catch (e) {
    return {
      ok: true, // advisory — an internal error here still must not fail `--check all`
      pending: 0,
      files: [],
      skipped: `error: ${e.message}`,
      message: `forge-doctor: erro ao ler a quarentena de memória (${e.message}) — advisory, não bloqueia.`,
    };
  }

  if (!Array.isArray(entries) || entries.length === 0) {
    return {
      ok: true,
      pending: 0,
      files: [],
      message: 'forge-doctor: quarentena de memória — 0 pendências.',
    };
  }

  const unreadable = entries.filter((e) => e.unreadable);
  const readable = entries.filter((e) => !e.unreadable);
  const names = entries.map((e) => path.basename(e.path));

  const lines = [
    `forge-doctor: quarentena de memória — ${entries.length} pendência(s)`
    + `${unreadable.length > 0 ? ` (${unreadable.length} ilegível(is))` : ''}:`,
  ];
  for (const e of readable) {
    lines.push(`    - ${path.basename(e.path)} (unit=${e.unit_id || 'n/a'}, reason=${e.reason || 'n/a'})`);
  }
  for (const e of unreadable) {
    lines.push(`    - ${path.basename(e.path)} (unreadable: ${e.error || 'n/a'})`);
  }

  return {
    ok: true, // advisory — never fails `--check all`, pending count included
    pending: entries.length,
    files: names,
    message: lines.join('\n'),
  };
}


// Explicit read-only diagnostic, not native-tool capability detection or a
// controller gate. The resolver and observed agent bytes keep their authority.
function checkNativeBinding(cwd, options = {}) {
  const families = { 'plan-milestone': 'forge-planner', 'plan-slice': 'forge-planner', 'execute-task': 'forge-executor' };
  const unitType = options.unitType, host = options.hostRuntime;
  const report = { check: 'native-binding', ok: false, status: 'unknown', reason_code: 'native-binding-input-invalid',
    unit_type: Object.hasOwn(families, unitType) ? unitType : null, agent_type: Object.hasOwn(families, unitType) ? families[unitType] : null,
    host_runtime: ['claude', 'codex'].includes(host) ? host : null, worker_mode: null, runtime_authorized: null,
    model_requested: null, model_resolved: null, effort_requested: null, effort_resolved: null, effort_reason: null,
    effort_observed: null, source_sha256: null, native_tool_availability: 'unknown', provider_called: false,
    effect: 'read-only-binding-diagnosis', message: 'Informe unidade e host explícitos para diagnosticar somente o binding.' };
  if (!report.unit_type || !report.host_runtime) return report;
  const safe = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.:|\-]{0,159}$/i.test(value)
    && !/(?:token|credential|password|secret)/i.test(value) ? value : null;
  let route;
  try {
    const input = { cwd: path.resolve(cwd || process.cwd()), unitType, hostRuntime: host };
    for (const key of ['unitId','milestoneId','planPath','roadmapPath','workerMode','workerEngine','sidecarDeclared']) {
      if (options[key] !== undefined) input[key] = options[key];
    }
    route = require('./forge-dispatch-resolve').resolveDispatch(input);
  } catch { return { ...report, reason_code: 'native-binding-resolution-failed', message: 'Não foi possível resolver a unidade; nenhum binding ou ferramenta foi declarado compatível.' }; }
  // A fallback route is not evidence of the operator's current preferences.
  // Fail before reporting authorization, model/effort or observing a binding.
  if (route.prefs_ok !== true) return { ...report, reason_code: 'native-binding-preferences-invalid',
    message: 'As preferências não puderam ser validadas; a rota e o binding atuais permanecem desconhecidos. Nenhum modelo ou esforço foi substituído.' };
  Object.assign(report, { worker_mode: route.worker_mode || null, runtime_authorized: route.dispatch_allowed === true,
    model_requested: safe(route.model_requested), model_resolved: safe(route.model_resolved || route.model),
    effort_requested: safe(route.effort_requested), effort_resolved: safe(route.effort), effort_reason: safe(route.effort_reason) });
  if (route.config_ok !== true || route.dispatch_allowed !== true) return { ...report,
    reason_code: safe(route.dispatch_reason_code) || 'resolved-dispatch-refused', message: 'A resolução não autoriza a rota; nenhum modelo, esforço ou transporte foi substituído.' };
  if (route.host_runtime !== 'claude' || route.resolved_worker_engine !== 'claude' || route.worker_mode !== 'native') {
    return { ...report, ok: true, status: 'not-applicable', reason_code: 'native-agent-binding-not-applicable',
      message: 'Esta rota não usa frontmatter de agente Claude nativo; a disponibilidade real do transporte continua desconhecida.' };
  }
  if (typeof options.agentPath !== 'string' || !options.agentPath.trim()) return { ...report,
    reason_code: 'native-effort-binding-evidence-missing', message: 'Forneça o arquivo de agente efetivamente selecionado pelo host; nenhuma definição foi presumida.' };
  let file, fingerprint, observed;
  try {
    file = path.resolve(cwd || process.cwd(), options.agentPath);
    const stat = fs.statSync(file); if (!stat.isFile() || stat.size > 256 * 1024) throw Error('invalid binding source');
    fingerprint = options.agentSha256 === undefined
      ? require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex') : options.agentSha256;
    observed = require('./forge-native-invocation').observeClaudeAgentBinding({ agentType: families[unitType], agentPath: file, sourceFingerprint: fingerprint });
  } catch { return { ...report, reason_code: 'native-effort-binding-source-unreadable', message: 'O arquivo de agente indicado não pôde ser observado de forma limitada e somente leitura.' }; }
  if (!observed.ok) return { ...report, reason_code: safe(observed.reason_code) || 'native-effort-binding-evidence-missing',
    message: 'A observação do arquivo de agente foi recusada; nenhum binding foi aceito.' };
  const efforts = require('./forge-model-policy').EFFORT_SCALE;
  if (!efforts.includes(observed.effort)) return { ...report, reason_code: 'native-effort-binding-evidence-missing',
    message: 'O esforço declarado pelo agente não pertence ao contrato reconhecido; o valor bruto não é exposto.' };
  Object.assign(report, { effort_observed: observed.effort, source_sha256: observed.source_fingerprint });
  if (observed.effort !== route.effort) return { ...report, status: 'incompatible', reason_code: 'native-effort-binding-mismatch',
    message: 'O esforço resolvido diverge do frontmatter observado. Um caller com Agent effort observado no schema ativo pode usar agent-argument; este CLI não observa essa ferramenta e não prova incompatibilidade desse argumento. A rota foi preservada; este diagnóstico não inicia nem altera leases.' };
  return { ...report, ok: true, status: 'compatible-binding', reason_code: 'native-agent-binding-compatible',
    message: 'Somente o binding de esforço coincide com os bytes observados. A ferramenta nativa e o despacho real ainda não foram validados.' };
}

// File-scoped registration only: no hook execution, route or authentication grant.
function checkNativeHooks(cwd, options = {}) {
  const runtime = typeof options.runtimeHome === 'string' ? path.resolve(cwd || process.cwd(), options.runtimeHome) : require('./forge-home').resolveRuntimeHome('claude', process.env.CLAUDE_CONFIG_DIR ? { claudeHome: process.env.CLAUDE_CONFIG_DIR } : {});
  const file = typeof options.settingsFile === 'string' ? path.resolve(cwd || process.cwd(), options.settingsFile) : path.join(runtime, 'settings.json');
  const reasons = new Set(['compatible','missing','incompatible','disabled','invalid-json','invalid-schema','ambiguous','settings-missing','runtime-mismatch','untrusted-file','file-changed','helper-unavailable','invalid-arguments','io-failed'].map(value => 'native-hooks-' + value));
  const project = raw => { const report = JSON.parse(raw); if (!report || typeof report.ok !== 'boolean' || report.changed !== false || report.admission !== false || report.scope !== 'settings-file' || !reasons.has(report.reason)) throw Error('unsupported diagnostic'); return { ok: report.ok, changed: false, reason: report.reason, ...(['compatible','missing','incompatible'].includes(report.registration) ? {registration:report.registration} : {}), scope:'settings-file', admission:false, message:'Somente o registro deste arquivo foi inspecionado; não comprova configuração mesclada nem autenticidade do host. Reparo explícito: node "<FORGE_SCRIPTS_DIR>/merge-settings.js" "<CLAUDE_RUNTIME_HOME>/settings.json" --hooks-only.' }; };
  try {
    return project(execFileSync(process.execPath, [path.join(__dirname, 'merge-settings.js'), file, '--check-hooks'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore','pipe','pipe'], maxBuffer: 16384, env: { ...process.env, CLAUDE_CONFIG_DIR: runtime } }));
  } catch (error) {
    try { return project(error.stdout); } catch { /* no raw transport diagnostics */ }
    return { ok: false, changed: false, reason: 'native-hooks-inspection-unavailable', scope: 'settings-file', admission: false, message: 'O registro não pôde ser inspecionado; nenhuma configuração foi alterada e nenhuma autoridade do host foi inferida.' };
  }
}

// ── module.exports ────────────────────────────────────────────────────────────
module.exports = {
  CURRENT_SCHEMA,
  VALID_CHECKS,
  checkSchema,
  checkProjectionVersioned,
  checkPlanRepoDeclared,
  checkCapabilities,
  checkNativeBinding,
  checkNativeHooks,
  checkWorkspaceConsistency,
  checkRunOverlap,
  checkResources,
  checkMemoryQuarantine,
  checkClaimStuck,
  checkArtifactRouting: (cwd, options) => require('./forge-artifact-routing-diagnostic').checkArtifactRouting(cwd, options),
  createOwnerRecoveryAdapter: options => require('./forge-owner-window-recovery').createObservedHostAdapter(options),
  createInterruptedSidecarRecoveryAdapter: async ({ coordination, authorizeReentry, readPendingQuestions } = {}) => {
    require('./forge-owner-window-recovery').assertAdapter(coordination);
    const processTreePreparation = await require('./forge-process-tree').prepareRetainedCustody();
    return require('./forge-interrupted-sidecar-recovery').createHostAdapter({
      coordination, authorizeReentry, readPendingQuestions, processTreePreparation,
    });
  },
  recoverInterruptedSidecar: ({ request, ...interruptedSidecar }) =>
    require('./forge-unit-sidecar').recoverUnitSidecar(request, {}, { interruptedSidecar }),
  createPreparationSettlementAdapter: options => require('./forge-owner-transport-window').createObservedPreparationAdapter(options),
  retireLegacyPreparation: (options,host) => require('./forge-legacy-preparation-retirement').retire(options,host),
  settleFailedPreparation: (request, adapter) => require('./forge-owner-transport-window').settleFailedPreparation(request, adapter),
  inspectOwnerWindow: options => require('./forge-owner-window-recovery').inspect(options),
  createSidecarRetirementAdapter: options => require('./forge-owner-window-recovery').createAdministrativeAdapter(options),
  inspectSidecarRetirement: options => require('./forge-owner-window-recovery').inspectAdministrativeRetirement(options),
  retireSidecarWindow: options => require('./forge-owner-window-recovery').retireAdministrativeSidecarWindow(options),
  recoverOwnerWindow: options => {
    const api = require('./forge-owner-window-recovery'), inspection = api.inspect(options);
    return api.recover({ ...options, expected: options.expected || inspection.observation_sha256 });
  },
  inspectTaskRetirement: options => require('./forge-task-retirement').inspect(options),
  retireTask: options => {
    const api = require('./forge-task-retirement'), inspection = api.inspect(options);
    return api.closeTask({ ...options, expected: options.expected || inspection.observation_sha256 });
  },
  // Additive export (R1 guard): lets the regression test assert the RENDERED
  // icon, not just the check result shape. No existing signature changed.
  formatResults,
};

// ── CLI ───────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { args[key] = next; i++; }
    else { args[key] = true; }
  }
  return args;
}

// ── checkClaimStuck ──────────────────────────────────────────────────────────
/**
 * Advisory guard (issue #120): surfaces the runs the reaper can NEVER reach —
 * active, holding a write claim, and with a heartbeat already past the same
 * threshold `forge-run-reaper.js` uses. Wraps `findStuckClaims`
 * (`forge-claim-stuck.js`); this function does not implement the census, it
 * only shapes the result the way this CLI's other checks are shaped (molde:
 * `checkRunOverlap`).
 *
 * Why it earns a place on the dashboard: today that state has no automatic
 * exit and no name. It shows up to the operator as a recurring `Bloqueado:`
 * with no root cause, and the only remedy (`/forge-pause <run>`) is invisible
 * unless you already know which run is stuck. Counting AND naming them is what
 * makes the state legible — and it is also the measurement that later decides
 * the policy question the issue deliberately leaves open.
 *
 * ALWAYS `ok: true` — a stuck run is advisory information, never a failure of
 * this CLI. `--check all` never turns red because of it, including when the
 * verdict is `stuck`. Deciding what to DO about the run is not this check's
 * job and not this module's (see forge-claim-stuck.js § What this module
 * REFUSES to do).
 *
 * @param {string} [cwd] - Working directory (default: process.cwd())
 * @returns {{ ok: true, verdict: string, stuck: object[], unmeasured: object[], census: object, skipped?: string, message: string }}
 */
function checkClaimStuck(cwd) {
  const dir = cwd || process.cwd();

  const runsDir = path.join(dir, '.gsd', 'forge', 'runs');
  if (!fs.existsSync(runsDir)) {
    return {
      ok: true,
      verdict: 'inconclusive',
      stuck: [],
      unmeasured: [],
      census: { runs_examined: 0, runs_classified: 0, claim_holders: 0, skipped: [], unparseable: [] },
      skipped: 'no-runs-registry',
      message: 'forge-claim-stuck: sem .gsd/forge/runs/ — nada a classificar (advisory).',
    };
  }

  let result;
  try {
    const { findStuckClaims, formatStuck } = require('./forge-claim-stuck');
    result = findStuckClaims(dir, {});
    return {
      ok: true, // advisory — never fails `--check all`, including verdict === 'stuck'
      verdict: result.verdict,
      stuck: result.stuck,
      unmeasured: result.unmeasured,
      census: result.census,
      threshold_ms: result.threshold_ms,
      message: formatStuck(result),
    };
  } catch (e) {
    return {
      ok: true, // advisory — an internal error here still must not fail `--check all`
      verdict: 'inconclusive',
      stuck: [],
      unmeasured: [],
      census: { runs_examined: 0, runs_classified: 0, claim_holders: 0, skipped: [], unparseable: [] },
      skipped: `error: ${e.message}`,
      message: `forge-claim-stuck: erro ao classificar runs (${e.message}) — advisory, não bloqueia.`,
    };
  }
}

function runCheck(name, cwd, options = {}) {
  const checks = name === 'all' ? VALID_CHECKS.slice() : [name];
  const explicit = name !== 'all';

  let allOk = true;
  const results = [];

  for (const c of checks) {
    if (c === 'schema') {
      const r = checkSchema(cwd);
      results.push({ check: 'schema', ...r });
      if (!r.ok) allOk = false;
    } else if (c === 'projection-versioned') {
      const r = checkProjectionVersioned(cwd);
      results.push({ check: 'projection-versioned', ...r });
      if (!r.ok) allOk = false;
    } else if (c === 'review-model-drift') {
      const report = auditReview(path.join(cwd, '.gsd', 'forge', 'events.jsonl'), cwd);
      results.push({ check: c, ok: true, report, message: `${report.drifts.length} advisory review model drift(s) (compares history against TODAY's advocate_model preference — a past preference change can surface old, then-compliant events as drift).` });
    } else if (c === 'plan-repo-declared') {
      const r = checkPlanRepoDeclared(cwd);
      results.push({ check: c, ...r });
      // Advisory: `r.ok` is always true, so this never flips `allOk`.
      if (!r.ok) allOk = false;
    } else if (c === 'artifact-routing') {
      results.push({ check: c, ...module.exports.checkArtifactRouting(cwd, options) });
    } else if (c === 'native-hooks') {
      const r = checkNativeHooks(cwd, options); results.push({ check: c, ...r }); if (!r.ok && explicit) allOk = false;
    } else if (c === 'capabilities') {
      const r = checkCapabilities(cwd, options);
      results.push(r);
      // Capability availability is actionable when explicitly requested, but
      // remains advisory in the aggregate doctor dashboard so missing paid
      // CLIs do not block unrelated schema/workspace diagnostics.
      if (!r.ok && explicit) allOk = false;
    } else if (c === 'workspace-consistency') {
      const r = checkWorkspaceConsistency(cwd);
      results.push({ check: c, ...r });
      // Advisory (D3): `r.ok` is always true, so this never flips `allOk` — a
      // registry × marker divergence must never fail `--check all`.
      if (!r.ok) allOk = false;
    } else if (c === 'run-overlap') {
      const r = checkRunOverlap(cwd);
      results.push({ check: c, ...r });
      // Advisory: `r.ok` is always true, so this never flips `allOk` — a
      // cross-run overlap must never fail `--check all`.
      if (!r.ok) allOk = false;
    } else if (c === 'resources') {
      const r = checkResources(cwd, options);
      results.push({ check: c, ...r });
      // Advisory: `r.ok` is always true, so this never flips `allOk` — live
      // pressure/pool/census here must never fail `--check all`.
      if (!r.ok) allOk = false;
    } else if (c === 'memory-quarantine') {
      const r = checkMemoryQuarantine(cwd);
      results.push({ check: c, ...r });
      // Advisory: `r.ok` is always true, so this never flips `allOk` — pending
      // quarantine entries must never fail `--check all`.
      if (!r.ok) allOk = false;
    } else if (c === 'claim-stuck') {
      const r = checkClaimStuck(cwd);
      results.push({ check: c, ...r });
      // Advisory: `r.ok` is always true, so this never flips `allOk` — a run
      // out of the reaper's reach is a fact to surface, never a failure of the
      // diagnostic that surfaced it.
      if (!r.ok) allOk = false;
    } else {
      process.stderr.write(`forge-doctor: unknown check "${c}". Valid: ${VALID_CHECKS.join(', ')}, all\n`);
      process.exit(2);
    }
  }

  return { allOk, results };
}

function formatResults(results) {
  const lines = [];
  for (const r of results) {
    // R5 (S05 review, arbitrated): an `inconclusive`/errored advisory result
    // rendering ✓ invites the wrong inference — this milestone's whole thesis
    // is that inconclusive != clean. Both `resources` and `run-overlap` now
    // warn on anything short of a genuinely clean/measured result; exit code
    // stays 0 in every case (advisory posture unchanged).
    const advisoryWarn = (r.check === 'plan-repo-declared' && Array.isArray(r.plans) && r.plans.length > 0)
      || (r.check === 'artifact-routing' && r.verdict !== 'compatible')
      || (r.check === 'workspace-consistency' && r.divergentCount > 0)
      || (r.check === 'run-overlap' && (r.verdict === 'overlap' || r.verdict === 'inconclusive'))
      || (r.check === 'resources' && ((r.verdict && r.verdict !== 'clean') || Boolean(r.skipped)))
      // Same R5 arbitration (R1, conceded): `checkMemoryQuarantine` returns
      // `{ ok: true, pending: 0, skipped: 'error: ...' }` when `listQuarantine`
      // throws — a ✓ there claims 'quarentena limpa' precisely when the state was
      // never measured. Mirrors the `resources` clause on this same expression.
      || (r.check === 'memory-quarantine' && (r.pending > 0 || Boolean(r.skipped)))
      // Same R5 arbitration: a run out of the reaper's reach, and an `inconclusive` census that
      // classified nothing, must not both render ✓ next to a genuinely measured clean.
      || (r.check === 'claim-stuck' && r.verdict !== 'clean');
    const icon = advisoryWarn ? '⚠' : (r.ok ? '✓' : '✗');
    const label = r.check === 'schema' ? 'Layer 2 — Schema version'
      : r.check === 'review-model-drift' ? 'Advisory — Review model drift'
      : r.check === 'plan-repo-declared' ? 'Advisory — Plan repo declaration'
      : r.check === 'capabilities' ? 'Runtime — Capabilities'
      : r.check === 'workspace-consistency' ? 'Advisory — Workspace registry × marker consistency'
      : r.check === 'run-overlap' ? 'Advisory — Cross-run overlap'
      : r.check === 'resources' ? 'Advisory — Resource control'
      : r.check === 'memory-quarantine' ? 'Advisory — Memory quarantine'
      : r.check === 'claim-stuck' ? 'Advisory — Runs fora do alcance do reaper'
      : r.check === 'projection-versioned' ? 'Layer 3 — Projection versioned'
      // Named, never inherited. This chain used to END at the projection label, so a check added
      // without one rendered under ANOTHER check's name — a diagnostic lying about what it
      // measured, which is the exact failure this file exists to catch elsewhere.
      : r.check;
    lines.push(`  ${icon} ${label}`);
    lines.push(`    ${r.message}`);
    if (!r.ok && r.tracked && r.tracked.length > 0) {
      for (const t of r.tracked) lines.push(`      - ${t}`);
    }
    if (advisoryWarn && r.check === 'plan-repo-declared') {
      for (const p of r.plans) lines.push(`      - ${p}`);
    }
    if (r.check === 'capabilities') {
      for (const failure of r.failures || []) lines.push(`      - ${failure.id}: ${failure.status} (${failure.reason_code})`);
      if ((r.capability_failures || []).length) {
        lines.push('      Fatal capability findings not covered by probes:');
        for (const failure of r.capability_failures) lines.push(`      - ${failure.capability_id} [${failure.host}]: ${failure.status} (${failure.reason_code})`);
      }
      for (const warning of r.warnings || []) if (warning.reason_code !== 'not-selected') lines.push(`      - warning ${warning.id}: ${warning.status} (${warning.reason_code})`);
    }
  }
  return lines.join('\n');
}

function cliMain() {
  const args = parseArgs(process.argv.slice(2));
  // Named registration inspection cannot be combined with a mutating operation.
  const hookArgv = process.argv.slice(2);
  if (hookArgv.some((value, index) => value === '--check' && hookArgv[index + 1] === 'native-hooks')) {
    const allowed = new Set(['--check','--cwd','--settings-file','--runtime-home','--json']), seen = new Set(); let invalid = false;
    for (let i = 0; i < hookArgv.length; i++) { const flag = hookArgv[i]; if (!allowed.has(flag) || seen.has(flag)) { invalid = true; break; } seen.add(flag); if (flag !== '--json' && (!hookArgv[++i] || hookArgv[i].startsWith('--'))) { invalid = true; break; } }
    if (invalid || args.check !== 'native-hooks') { process.stdout.write(JSON.stringify({ ok:false, changed:false, reason:'native-hooks-invalid-arguments', scope:'settings-file', admission:false }) + '\n'); process.exitCode=2; return; }
  }


  // New explicit operation; existing inspect/recover/retire flags remain strict.
  if ('legacy-preparation-retirement' in args) {
    const argv=process.argv.slice(2),allowed=new Set(['--legacy-preparation-retirement','--cwd','--request','--receipt-copy']),seen=new Set(),forward=[];let valid=true;
    for(let i=0;i<argv.length;i++){const flag=argv[i];if(!allowed.has(flag)||seen.has(flag)){valid=false;break;}seen.add(flag);if(flag==='--legacy-preparation-retirement')continue;if(!argv[i+1]||argv[i+1].startsWith('--')){valid=false;break;}forward.push(flag,argv[++i]);}
    if(!valid||!seen.has('--cwd')||!seen.has('--request')){process.stdout.write(JSON.stringify({status:'partial',reason_code:'legacy-retirement-cli-input-invalid'})+'\n');process.exitCode=2;return;}
    return require('./forge-legacy-preparation-retirement').serve(forward).then(result=>{process.stdout.write(JSON.stringify(result)+'\n');if(result.status!=='retired')process.exitCode=1;},error=>{process.stdout.write(JSON.stringify({status:'partial',reason_code:/^[a-z0-9-]+$/.test(error.code||'')?error.code:'legacy-retirement-failed',historical_join:'not-observed'})+'\n');process.exitCode=1;});
  }


  // These CLI entries inspect only. A live callback capability cannot be
  // serialized through flags or a request file and never comes from --apply.
  if ('owner-window' in args || 'retire-task' in args) {
    const allowed = new Set(['owner-window','retire-task','request','receipt-copy','outcome','successor','cwd','json','apply']);
    const argv = process.argv.slice(2), seen = new Set(); let invalid = false;
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i], key = flag.slice(2);
      if (!flag.startsWith('--') || !allowed.has(key) || seen.has(key)) { invalid = true; break; }
      seen.add(key);
      if (!['owner-window','json','apply'].includes(key) && (!argv[++i] || argv[i].startsWith('--'))) { invalid = true; break; }
    }
    const windowMode = args['owner-window'] === true;
    if (invalid || ('owner-window' in args) === ('retire-task' in args)
      || ('owner-window' in args && !windowMode) || windowMode && ('outcome' in args || 'successor' in args)
      || !windowMode && (typeof args['retire-task'] !== 'string' || typeof args.request !== 'string')
      || !windowMode && args.outcome !== undefined && !['cancelled','superseded'].includes(args.outcome)
      || ('json' in args && args.json !== true) || ('apply' in args && args.apply !== true)) {
      process.stderr.write('forge-doctor: owner recovery inspection accepts one mode, --request, --cwd, --json and retirement intent; no duplicate or unknown flags.\n');
      process.exitCode = 2; return;
    }
    try {
      const recovery = require('./forge-owner-window-recovery');
      const request = args.request ? JSON.parse(recovery.readEvidence(path.resolve(args.request), 8 * 1024 * 1024)) : undefined;
      const receiptCopy = args['receipt-copy'] ? path.resolve(args['receipt-copy']) : undefined;
      if (!windowMode && request.taskId !== args['retire-task']) throw Object.assign(new Error(), { code: 'task-retirement-request-mismatch' });
      const owner = path.resolve(args.cwd || process.cwd());
      if(windowMode&&args.apply&&require('./forge-owner-transport-window').observed(owner)?.binding?.coordination==='native-host-profile-v1'){
        const recovered=require('./forge-native-boot-recovery').recover({owner,request});
        process.stdout.write(JSON.stringify(recovered)+'\n');return;
      }
      const report = windowMode ? module.exports.inspectOwnerWindow({ owner, request, receiptCopy })
        : module.exports.inspectTaskRetirement({ owner, request, receiptCopy, outcome: args.outcome || (args.successor ? 'superseded' : 'cancelled'), successorId: args.successor });
      if (windowMode && report.recovery === 'blocked') {
        process.stdout.write(args.json ? JSON.stringify(report) + '\n' : report.message + '\n');
        process.exitCode = 1; return;
      }
      if (args.apply) {
        process.stdout.write(JSON.stringify({ status: 'blocked', reason_code: 'owner-window-live-host-required', inspection: report,
          message: 'A ação exige o adaptador vivo do host; --apply e arquivos não atestam escritores nem decisões.' }) + '\n');
        process.exitCode = 2; return;
      }
      const message = windowMode ? report.status === 'absent' ? 'Nenhuma janela do owner observada; isto não atesta escritores encerrados.'
        : 'Janela do owner retida. Recupere pelo adaptador vivo após comprovar join e reconciliar o escopo exato.'
        : report.closed ? 'Task encerrada administrativamente; código e evidências preservados sem aceite de implementação.'
        : 'Task aberta. Encerramento exige decisão explícita, join e reconciliação; worktree será preservado.';
      process.stdout.write(args.json ? JSON.stringify(report) + '\n' : message + '\n');
    } catch (error) {
      const reason = /^[A-Za-z0-9_-]{1,120}$/.test(error.code || '') ? error.code : 'owner-recovery-diagnostic-failed';
      process.stdout.write(JSON.stringify({ status: 'partial', reason_code: reason }) + '\n'); process.exitCode = 1;
    }
    return;
  }


  // A named exclusive diagnostic accepts explicit unit context. It never
  // observes or fabricates active tool capabilities, dispatches or opens leases.
  if ('diagnose-native-binding' in args) {
    const allowed = new Set(['diagnose-native-binding','runtime','cwd','agent','agent-sha256','unit-id','milestone','plan','roadmap','worker-mode','json']);
    const argv = process.argv.slice(2), seen = new Set(); let invalid = false;
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i];
      if (!flag.startsWith('--') || !allowed.has(flag.slice(2)) || seen.has(flag)) { invalid = true; break; }
      seen.add(flag);
      if (flag !== '--json' && (!argv[++i] || argv[i].startsWith('--'))) { invalid = true; break; }
    }
    if (invalid || !['plan-milestone','plan-slice','execute-task'].includes(args['diagnose-native-binding'])
      || !['claude','codex'].includes(args.runtime) || ('json' in args && args.json !== true)) {
      process.stderr.write('forge-doctor: --diagnose-native-binding exige unidade e --runtime explícitos; aceita somente contexto, arquivo de agente e --json.\n');
      process.exitCode = 2; return;
    }
    const report = checkNativeBinding(args.cwd, { unitType: args['diagnose-native-binding'], hostRuntime: args.runtime,
      agentPath: args.agent, agentSha256: args['agent-sha256'], unitId: args['unit-id'], milestoneId: args.milestone,
      planPath: args.plan, roadmapPath: args.roadmap, workerMode: args['worker-mode'] });
    process.stdout.write(args.json ? JSON.stringify(report) + '\n' : report.message + '\n');
    process.exitCode = report.ok ? 0 : 1; return;
  }

  // Exclusive read-only mode: reject conflicts before any existing dispatch.
  if ('diagnose-recovery' in args || 'controller-key' in args) {
    const diagnostic = require('./forge-recovery-diagnostic');
    const allowed = new Set(['diagnose-recovery', 'controller-key', 'cwd', 'json']);
    const argv = process.argv.slice(2);
    const seen = new Set();
    let invalid = false;
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i];
      if (!flag.startsWith('--') || !allowed.has(flag.slice(2)) || seen.has(flag)) { invalid = true; break; }
      seen.add(flag);
      if (flag !== '--json' && (!argv[++i] || argv[i].startsWith('--'))) { invalid = true; break; }
    }
    if (invalid || !diagnostic.validId(args['diagnose-recovery'])
      || ('controller-key' in args && !diagnostic.validKey(args['controller-key']))
      || ('cwd' in args && typeof args.cwd !== 'string') || ('json' in args && args.json !== true)) {
      process.stderr.write('forge-doctor: --diagnose-recovery exige ID válido e aceita somente --controller-key, --cwd e --json.\n');
      process.exitCode = 2; return;
    }
    try {
      const result = diagnostic.inspectRecovery({ cwd: args.cwd, id: args['diagnose-recovery'], controllerKey: args['controller-key'] });
      process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : diagnostic.renderRecovery(result));
      process.exitCode = result.status === 'ok' ? 0 : 1;
    } catch {
      const failure = diagnostic.createRecoveryReport(args['diagnose-recovery'], 'diagnostic');
      process.stdout.write(args.json ? `${JSON.stringify(failure)}\n` : diagnostic.renderRecovery(failure));
      process.exitCode = 1;
    }
    return;
  }

  if (args.help) {
    process.stdout.write(`forge-doctor — Forge schema-version and projection-versioned checks

Flags:
  --owner-window [--request <json>] [--receipt-copy <file>] [--cwd <dir>] [--json]
                                 inspect the exact held owner window, read-only
  --retire-task <id> --request <json> [--outcome cancelled|superseded]
    [--successor <milestone-id>] [--receipt-copy <file>]
                                 inspect administrative closure, read-only
                                 --apply cannot supply the required live host proof;
                                 use shared/forge-owner-recovery.md host adapter
  --check <name> [--cwd <dir>]   run check: ${VALID_CHECKS.join(' | ')} |
                                 all
  --runtime <name>               capabilities host: claude | codex | both
  --json                         emit deterministic JSON for capability checks
  --diagnose-native-binding <plan-milestone|plan-slice|execute-task>
    --runtime <claude|codex> [--agent <file>] [--agent-sha256 <digest>]
    [--plan <file>] [--roadmap <file>] [--unit-id <id>] [--milestone <id>]
    [--worker-mode <native|sidecar>] [--cwd <dir>] [--json]
                                 read-only binding diagnosis; tool availability unknown
  --diagnose-recovery <id>        diagnóstico somente leitura; texto pt-BR ou --json
    [--controller-key <key>]      controller por chave explícita, só milestones
                                 exclusivo; não autoriza ações nem atestações
  --recover-claim <run-id>       preview manual recovery of a stuck live claim
    --apply --confirm-owner-stopped --confirm-workspace-quiescent
  --restore-claim <run-id>       preview; apply requires --confirm-workspace-quiescent
  --fix [--cwd <dir>] [--migrate] [--dry-run]\n                                 write SCHEMA-VERSION if missing; suggest ignore
                                 fixes. Refuses to stamp an unmigrated store unless
                                 --migrate is given (then runs forge-migrate first).\n  --dry-run                      preview --fix/--fix --migrate only; no project writes
  --regen-projection [--cwd <dir>] [--force]  regenerate monolith projections from
                                 fragment store (refuses to overwrite a populated
                                 monolith from an empty store unless --force)
  --cwd <dir>                    working directory (default: process.cwd())
  --help                         show this help

Exit codes:
  0  all requested checks passed
  1  one or more checks failed
  2  bad arguments
  Diagnóstico: 0 observação válida; 1 parcial/incerto; 2 argumentos inválidos.
  Exit 0 do diagnóstico nunca significa trabalho concluído.
`);
    return;
  }

  // Fix previews are explicit, boolean and exclusive. A misspelled/unsupported
  // modifier must never be silently ignored at a writing command boundary.
  if ('fix' in args) {
    const allowed = new Set(['fix', 'migrate', 'dry-run', 'cwd']);
    if (Object.keys(args).some(key => !allowed.has(key)) || args.fix !== true
      || ('migrate' in args && args.migrate !== true)
      || ('dry-run' in args && args['dry-run'] !== true)
      || ('cwd' in args && (typeof args.cwd !== 'string' || !args.cwd))) {
      process.stderr.write('forge-doctor: --fix accepts only --migrate, --dry-run and --cwd <dir>; boolean flags take no value.\n');
      process.exitCode = 2; return;
    }
  } else if ('dry-run' in args) {
    process.stderr.write('forge-doctor: --dry-run is supported only with --fix [--migrate]; no action taken.\n');
    process.exitCode = 2; return;
  }
  const dryRun = args['dry-run'] === true;
  const cwdArg = typeof args.cwd === 'string' ? path.resolve(args.cwd) : process.cwd();

  if (args['recover-claim'] || args['restore-claim']) {
    if (args['recover-claim'] && args['restore-claim']) {
      process.stderr.write('forge-doctor: choose exactly one of --recover-claim or --restore-claim\n');
      process.exit(2); return;
    }
    const recovery = require('./forge-claim-recovery.js');
    const runId = String(args['recover-claim'] || args['restore-claim']);
    let result;
    if (args['restore-claim']) result = recovery.restore(cwdArg, runId, { apply: args.apply === true, confirmWorkspaceQuiescent: args['confirm-workspace-quiescent'] === true });
    else if (args.apply) result = recovery.apply(cwdArg, runId, { confirmOwnerStopped: args['confirm-owner-stopped'] === true, confirmWorkspaceQuiescent: args['confirm-workspace-quiescent'] === true });
    else result = recovery.inspect(cwdArg, runId);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.ok ? 0 : 1); return;
  }

  if (args.fix) {
    const schemaPath = path.join(cwdArg, SCHEMA_FILE);
    const gsdDir = path.join(cwdArg, '.gsd');
    let fixed = [];
    const fixHeading = `forge-doctor --fix${dryRun ? ' (dry-run; no files written)' : ''}:\n`;

    // Ensure .gsd/ exists
    if (!dryRun && !fs.existsSync(gsdDir)) {
      fs.mkdirSync(gsdDir, { recursive: true });
    }

    // Migration gate: never stamp SCHEMA-VERSION on an unmigrated working copy.
    // A stamped-but-empty store makes --regen-projection destructive (it would
    // overwrite populated monoliths with empty skeletons). Require an explicit
    // --migrate to decompose the monoliths into fragments before stamping.
    const { isUnmigrated, storeState } = require('./forge-store-state');
    if (isUnmigrated(cwdArg)) {
      const st = storeState(cwdArg);
      const unmig = Object.entries(st)
        .filter(([, s]) => s.state === 'unmigrated')
        .map(([name, s]) => `${name} (${s.monolithPath}: ${s.monolithEntries} entries, 0 fragments)`);

      if (!args.migrate) {
        process.stdout.write(fixHeading);
        process.stdout.write('  Refusing to stamp SCHEMA-VERSION — fragment store is not migrated.\n');
        process.stdout.write('  The following monoliths still hold the source of truth:\n');
        for (const u of unmig) process.stdout.write(`    - ${u}\n`);
        process.stdout.write('\n  Run the migration first (decomposes monoliths → fragments, then stamps):\n');
        process.stdout.write('    node scripts/forge-migrate.js\n');
        process.stdout.write('  Or let --fix run it for you:\n');
        process.stdout.write('    node scripts/forge-doctor.js --fix --migrate\n');
        process.exit(1);
        return;
      }

      // --migrate: delegate to the umbrella migrator. migrateAll() backs up each
      // monolith to .bak, decomposes into fragments, verifies, and stamps
      // SCHEMA-VERSION itself. Lazy-required to avoid the forge-migrate ↔
      // forge-doctor require cycle.
      const { migrateAll } = require('./forge-migrate');
      let results;
      try {
        results = migrateAll(cwdArg, { dryRun });
      } catch (e) {
        process.stderr.write(`forge-doctor --fix --migrate: migration failed: ${e.message}\n`);
        process.exit(1);
        return;
      }
      const migErr = ['ledger', 'decisions', 'memory'].find(n => results[n] && results[n].error);
      if (migErr) {
        process.stderr.write(`forge-doctor --fix --migrate: ${migErr} migration errored: ${results[migErr].error}\n`);
        process.stderr.write(dryRun ? '  Dry-run wrote no files; resolve the migration error before apply.\n' : '  Partial state preserved; .bak files kept. See above.\n');
        process.exit(1);
        return;
      }
      process.stdout.write(`forge-doctor --fix --migrate${dryRun ? ' (dry-run; no files written)' : ''}:\n`);
      for (const n of ['ledger', 'decisions', 'memory']) {
        const r = results[n];
        if (r) process.stdout.write(dryRun
          ? `  ${n}: ${r.would_write || 0} fragment(s) would be written, verification: ${r.verification}\n`
          : `  ${n}: ${r.written} fragment(s) written, verification: ${r.verification}\n`);
      }
      process.stdout.write(`  SCHEMA-VERSION ${dryRun ? 'preview' : 'stamped'}: ${results.schema_version_written}\n`);
      process.exit(0);
      return;
    }

    if (!fs.existsSync(schemaPath)) {
      if (!dryRun) fs.writeFileSync(schemaPath, CURRENT_SCHEMA + '\n', 'utf8');
      fixed.push(`${dryRun ? 'Would create' : 'Created'} ${SCHEMA_FILE} with "${CURRENT_SCHEMA}"`);
    } else {
      const current = fs.readFileSync(schemaPath, 'utf8').trim();
      if (current !== CURRENT_SCHEMA) {
        if (!dryRun) fs.writeFileSync(schemaPath, CURRENT_SCHEMA + '\n', 'utf8');
        fixed.push(`${dryRun ? 'Would update' : 'Updated'} ${SCHEMA_FILE}: "${current}" → "${CURRENT_SCHEMA}"`);
      } else {
        fixed.push(`${SCHEMA_FILE} already at "${CURRENT_SCHEMA}" — no change`);
      }
    }

    // Suggest ignore fixes for tracked projections
    const projResult = checkProjectionVersioned(cwdArg);
    if (!projResult.ok && projResult.tracked.length > 0) {
      process.stdout.write(fixHeading);
      for (const f of fixed) process.stdout.write(`  ${f}\n`);
      process.stdout.write(`\nProjection monoliths tracked by VCS:\n`);
      for (const t of projResult.tracked) process.stdout.write(`  - ${t}\n`);
      process.stdout.write(`\nTo fix, run:\n  node scripts/forge-ignore.js --apply\n`);
    } else {
      process.stdout.write(fixHeading);
      for (const f of fixed) process.stdout.write(`  ${f}\n`);
    }
    process.exit(0);
    return;
  }

  if (args['regen-projection']) {
    const projectionScript = path.resolve(__dirname, 'forge-projection.js');
    const projArgs = ['--write-all'];
    if (cwdArg !== process.cwd()) projArgs.push('--cwd', cwdArg);
    if (args.force) projArgs.push('--force');
    try {
      execFileSync(process.execPath, [projectionScript].concat(projArgs), { stdio: 'inherit' });
      process.stdout.write('Monoliths regenerated. (.gsd/{AUTO-MEMORY,DECISIONS,LEDGER,CHECKER-MEMORY}.md refreshed from fragments.)\n');
      process.exit(0);
    } catch (err) {
      // forge-projection exits 1 when a target was blocked (empty store would
      // overwrite a populated monolith). The block reasons were printed to
      // stderr via stdio:inherit — add the operator-facing next step.
      process.stderr.write('forge-doctor --regen-projection: regeneration incomplete.\n');
      process.stderr.write('  An unmigrated store would overwrite a populated monolith.\n');
      process.stderr.write('  Run the migration first:  node scripts/forge-migrate.js\n');
      process.stderr.write('  Or force-overwrite (data loss):  node scripts/forge-doctor.js --regen-projection --force\n');
      process.exit(1);
    }
    return;
  }

  if (args.check) {
    const { allOk, results } = runCheck(args.check, cwdArg, {
      runtime: args.runtime,
      settingsFile: typeof args['settings-file'] === 'string' ? args['settings-file'] : undefined,
      runtimeHome: typeof args['runtime-home'] === 'string' ? args['runtime-home'] : undefined,
      platform: typeof args.platform === 'string' ? args.platform : undefined,
      poolDir: typeof args['pool-dir'] === 'string' ? args['pool-dir'] : undefined,
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ ok: allOk, results })}\n`);
      process.exit(allOk ? 0 : 1);
      return;
    }
    process.stdout.write('Forge Doctor\n============\n\n');
    process.stdout.write(formatResults(results) + '\n');
    const passed = results.filter(r => r.ok).length;
    process.stdout.write(`\n  Summary: ${passed}/${results.length} checks passed\n`);
    process.exit(allOk ? 0 : 1);
    return;
  }

  process.stderr.write('forge-doctor: no command specified. Use --help.\n');
  process.exit(2);
}

if (require.main === module) cliMain();
