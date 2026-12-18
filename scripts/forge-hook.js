#!/usr/bin/env node
// Forge Hook — fires on PreToolUse / PostToolUse (Agent + Write matchers)
//              and on SessionStart / SubagentStart / SubagentStop / PreCompact / PostCompact events
// Writes dispatch progress to a temp file that forge-statusline.js reads.
// Session-aware after M004: resolves run via data.session_id → .gsd/forge/runs/*.json
//
// Called by Claude Code hooks (configured in ~/.claude/settings.json):
//   SessionStart    → node ~/.claude/forge-hook.js session-start
//   PreToolUse      → node ~/.claude/forge-hook.js pre
//   PostToolUse     → node ~/.claude/forge-hook.js post
//   SubagentStart   → node ~/.claude/forge-hook.js subagent-start
//   SubagentStop    → node ~/.claude/forge-hook.js subagent-stop
//   PreCompact      → node ~/.claude/forge-hook.js pre-compact
//   PostCompact     → node ~/.claude/forge-hook.js post-compact

const fs   = require('fs');
const path = require('path');
const os   = require('os');

const phase = process.argv[2] || 'post'; // 'pre', 'post', 'subagent-start', 'subagent-stop', 'pre-compact', 'post-compact'

// ── Resolve scripts dir — works both in dev (sibling) and installed (~/.claude/scripts/) ──
// Installed: this file lives at ~/.claude/forge-hook.js, scripts at ~/.claude/scripts/
// Dev: this file lives at scripts/forge-hook.js, runs.js at scripts/forge-runs.js (sibling)
function loadCoreModule(name) {
  // Source/core scripts remain coupled to sibling modules. Installed Claude
  // projections have no runtime scripts; bootstrap the shared path resolver.
  if (path.basename(__dirname) === 'scripts') {
    try { return require(path.join(__dirname, name)); } catch {}
  }
  try {
    const configured = typeof process.env.FORGE_HOME === 'string' && process.env.FORGE_HOME.trim();
    const names = process.platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME', 'USERPROFILE'];
    const userHome = names.map(key => (process.env[key] || '').trim()).find(Boolean) || os.homedir();
    const bootstrap = path.resolve(configured || path.join(userHome, '.forge-agent'), 'scripts', 'forge-home.js');
    const home = require(bootstrap).resolveForgePaths();
    return require(path.join(home.shared.scripts, name));
  } catch { return null; }
}
let runs = loadCoreModule('forge-runs.js');
let filelock = loadCoreModule('forge-filelock.js');

// ── Evidence-path module (S01/T01) — same dev/installed dual-path resolution ──
// Owner of the evidence file-name shape and of the NAMED axis sentinels. A
// partial install must stay fail-open (MEM008): a null module falls back to the
// literal sentinel values at the single call site that needs them, so the hook
// never throws on a user's tool-call path.
let evidencePath = null;
try { evidencePath = require(path.join(__dirname, 'scripts', 'forge-evidence-path.js')); }
catch {
  try { evidencePath = require(path.join(__dirname, 'forge-evidence-path.js')); }
  catch { evidencePath = null; }
}

// ── Workspace module (S01/T06) — same dev/installed dual-path resolution ──
// `resolveOwner` is the ONLY tree-walk for `.gsd` this repo allows (Standards).
// Loader is narrowed like the schema-guard precedent (forge-decisions.js /
// forge-ledger.js / forge-memory.js / forge-projection.js): a MODULE_NOT_FOUND
// naming this module itself is a legitimate "not colocated in this install
// layout" fail-open; anything else (a real init fault) is a fault this hook
// still must never crash on (MEM008), so it is swallowed too but never mistaken
// for "the module tried and lied" — resolveOwnerDir() below treats a null
// workspaceMod as "no owner resolvable", same as resolveOwner() returning null.
// Installed runtime projections have no scripts directory. Use the same
// canonical Core resolver as run/session and native-window dependencies.
let workspaceMod = loadCoreModule('forge-workspace.js');

// ── Resolve context-monitor module — same dev/installed pattern ──
let ctxMonitor = null;
try {
  ctxMonitor = require(path.join(__dirname, 'scripts', 'forge-context-monitor.js'));
} catch {
  try {
    ctxMonitor = require(path.join(__dirname, 'forge-context-monitor.js'));
  } catch { ctxMonitor = null; }
}

// Preferences engine — same installed/dev dual-path resolution as runs above.
// A partial install must stay fail-open: hooks are on the user's tool-call path.
let prefsEngine = null;
try { prefsEngine = require(path.join(__dirname, 'scripts', 'forge-prefs.js')); }
catch { try { prefsEngine = require(path.join(__dirname, 'forge-prefs.js')); } catch {} }

// Passive consumer error signal shared with doctor/viewer (S06).  Do not create
// .gsd/forge in arbitrary repositories: when Forge is not initialized, skip it.
const updatePrefsErrorFlag = (cwd, error) => {
  try {
    const forgeDir = path.join(cwd, '.gsd', 'forge');
    if (!fs.existsSync(forgeDir)) return;
    const flag = path.join(forgeDir, 'prefs-error.json');
    if (error) {
      fs.writeFileSync(flag, JSON.stringify({
        file: error.file || cwd,
        line: error.line == null ? null : error.line,
        message: String(error.message || 'prefs-read-error'),
        ts: Date.now(),
      }), 'utf8');
    } else {
      try { fs.unlinkSync(flag); } catch {}
    }
  } catch { /* passive error reporting itself must never abort a tool call */ }
};

// MEM022/S03: hooks keep the inert fallback, plus one best-effort diagnostic
// event per process.  Never create .gsd/forge in an arbitrary repository.
let _prefsBlockedEventLogged = false;
const appendPrefsBlockedEvent = (cwd, error) => {
  try {
    if (_prefsBlockedEventLogged || !error) return;
    const forgeDir = path.join(cwd, '.gsd', 'forge');
    if (!fs.existsSync(forgeDir)) return;
    const event = {
      ts: new Date().toISOString(),
      event: 'prefs-blocked',
      code: error.code || 'prefs-read-error',
      file: error.file || cwd,
    };
    fs.appendFileSync(path.join(forgeDir, 'events.jsonl'), JSON.stringify(event) + '\n', 'utf8');
    _prefsBlockedEventLogged = true;
  } catch { /* diagnostic telemetry must never abort a tool call (MEM008) */ }
};

// Engine calls are deliberately contained here.  This keeps every hook prefs
// consumer fail-open, while making malformed config visible to passive tooling.
const resolvePrefsSafe = (cwd) => {
  if (!prefsEngine || typeof prefsEngine.readPrefsCached !== 'function') {
    return { prefs: {}, hadError: false };
  }
  try {
    const result = prefsEngine.readPrefsCached(cwd) || {};
    const error = Array.isArray(result.errors) && result.errors.length ? result.errors[0] : null;
    updatePrefsErrorFlag(cwd, error);
    appendPrefsBlockedEvent(cwd, error);
    return { prefs: result.prefs || {}, hadError: Boolean(error) };
  } catch (err) {
    const error = { code: err && err.code, file: err && err.file || cwd, line: null, message: err && err.message };
    updatePrefsErrorFlag(cwd, error);
    appendPrefsBlockedEvent(cwd, error);
    return { prefs: {}, hadError: true };
  }
};

// Sanitize run_id for safe filesystem use (evidence-{runId}-{unitId}.jsonl)
function sanitizeRunId(id) {
  return String(id || 'adhoc').replace(/[^\w.\-]/g, '_');
}

// Resolve the run owning this hook fire. Multi-run safe.
//
// Session resolution is read-only and requires one exact host/session match.
// This module is a Claude Code hook; the host axis is observed from that
// carrier, never copied from the hook payload or inferred from an active run.
const resolveRunForSession = (cwd, sessionId, hostRuntime = 'claude') => {
  if (!runs) return null;
  try { return runs.resolveBySessionOwner(cwd, { sessionId, hostRuntime }); }
  catch { return null; }
};

// Registry updates are conditional under its mutator lock. On no-match or
// failure, a registry alias remains a pure projection and is never healed.
// True pre-registry legacy data needs its own already matching identity.
// A unit lease means a worker or recovery protected window may be open, and the
// run record plus its auto-mode.json alias are protected owner metadata there.
// Serialize the lease census and heartbeat with controller BEGIN and owner
// publication. Host-internal subagents can fire while the owner is idle.
const ownerLeasesQuiet = cwd => {
  try { return fs.readdirSync(path.join(cwd, '.gsd', 'forge', 'leases')).length === 0; }
  catch (error) { return error?.code === 'ENOENT'; }
};
const bumpHeartbeat = (cwd, sessionId) => {
  // An already visible lease can refuse without creating a controller lock
  // in the owner's snapshot. Only the census under the boundary permits a write.
  if (!runs || !ownerLeasesQuiet(cwd)) return;
  const owner = { sessionId, hostRuntime: 'claude' };
  try {
    const record = resolveRunForSession(cwd, sessionId);
    // Most hook events have no Forge owner. Avoid acquiring the controller
    // lock unless a matching run or a possible pre-registry alias exists.
    if (!record && (fs.existsSync(runs.runsDir(cwd))
        || !fs.existsSync(path.join(cwd, '.gsd', 'forge', 'auto-mode.json')))) return;
    loadCoreModule('forge-unit-controller.js')?.withOwnerBoundary(cwd, boundary => {
      if (!boundary.noLeases()) return;
      const current = resolveRunForSession(cwd, sessionId);
      if (current) { runs.bumpOwnedHeartbeat(cwd, current.id, owner); return; }
      runs.bumpLegacyOwnedHeartbeat(cwd, owner);
    });
  } catch { /* uncertainty never authorizes an alias or ownership write */ }
};

// Resolve the directory that OWNS this hook fire — never the raw cwd.
//
// Two-degree ladder (S01/T06), each degree named:
//   1. resolveOwner(cwd, {stopAt: os.homedir()}) — the sole `.gsd` tree-walk
//      this repo allows (forge-workspace.js:150). Handles the plain case: cwd
//      is the workspace, or a subdirectory of it.
//   2. RunRecord.cwd via resolveRunForSession — handles worktree isolation,
//      where the CWD the worker actually runs in (CODE_DIR) has NO `.gsd` in
//      any ancestor (measured 2026-08-14: classify() returns 'none' for every
//      ancestor up to stopAt), but the run that dispatched it recorded the
//      ORIGINAL workspace in `cwd` at registration (forge-runs.js `add()`:
//      `cwd: record.cwd || cwd`). `r.root`/`r.project` are NOT used here —
//      measured null on the live run this task was executed under (additive
//      fields, not populated by this milestone).
//
// Neither degree found → null. Caller MUST treat null as "do not write,
// do not mkdirSync" — never as "create one here" (same contract resolveOwner
// itself documents).
const resolveOwnerDir = (cwd, sessionId) => {
  if (workspaceMod && typeof workspaceMod.resolveOwner === 'function') {
    try {
      const owner = workspaceMod.resolveOwner(cwd, { stopAt: os.homedir() });
      if (owner) return owner;
    } catch { /* fall through to the RunRecord degree */ }
  }
  const r = resolveRunForSession(cwd, sessionId);
  // Security (T06-SECURITY.md, Input Validation blocker 3): `r.cwd` is DATA
  // read from a RunRecord file, not a trusted constant. A record hand-edited
  // or corrupted to carry a bogus `cwd` must not become a NEW directory this
  // hook writes into — it is accepted only when it independently classifies
  // as a real project (`isProject`, same WORK_ENTRIES predicate `resolveOwner`
  // itself uses). Anything else → null, never "create one here".
  if (r && typeof r.cwd === 'string' && r.cwd) {
    if (workspaceMod && typeof workspaceMod.isProject === 'function') {
      try {
        if (workspaceMod.isProject(r.cwd)) return r.cwd;
        return null;
      } catch { return null; }
    }
    // workspaceMod unavailable — cannot validate r.cwd, so it cannot be
    // trusted either (MEM008 silent-fail still holds: exit 0, just no write).
    return null;
  }
  return null;
};

// Resolve unit context for evidence file naming.
//
// Returns the THREE axes `{ milestone, slice, unit }` (S01/T02) alongside the
// pre-existing `{ runId, unitId, kind }` — the old fields are kept verbatim so
// the current file-name call site (:744) keeps working byte-for-byte until T03
// adopts the composite key. Only the RETURN CONTRACT widens here.
//
// An absent milestone/slice axis resolves to the NAMED sentinel exported by
// forge-evidence-path.js — never `''`. An empty axis spliced into a name
// produces `evidence--T01.jsonl`, which re-opens exactly the parse ambiguity
// T01 closed.
//
// Both paths (resolved run record, and the auto-mode.json legacy fallback)
// return all three axes; the fallback has no milestone axis to read from the
// alias, so it names that absence instead of inventing one.
const resolveUnitContext = (cwd, sessionId) => {
  const NO_MS = (evidencePath && evidencePath.SENTINEL_NO_MILESTONE) || '_no-milestone_';
  const NO_SL = (evidencePath && evidencePath.SENTINEL_NO_SLICE) || '_no-slice_';
  const r = resolveRunForSession(cwd, sessionId);
  if (r) {
    const unit = (r.worker || '').split('/')[1] || 'adhoc';
    // Only a milestone-kind run's id IS a milestone id. A task run's id is a
    // task id — naming it "milestone" would be a fabricated axis.
    const milestone = r.kind === 'milestone' && r.id ? r.id : NO_MS;
    const slice = r.worker_slice ? r.worker_slice : NO_SL;
    return { runId: r.id, unitId: unit, kind: r.kind, milestone, slice, unit };
  }
  try {
    const autoFile = path.join(cwd, '.gsd', 'forge', 'auto-mode.json');
    const auto = JSON.parse(fs.readFileSync(autoFile, 'utf8'));
    if (auto && typeof auto.worker === 'string' && auto.worker.length > 0) {
      const parts = auto.worker.split('/');
      const unit = parts.length === 2 ? parts[1] : 'adhoc';
      return {
        runId: null,
        unitId: unit,
        kind: null,
        milestone: NO_MS,
        slice: auto.worker_slice ? auto.worker_slice : NO_SL,
        unit,
      };
    }
  } catch { /* no auto-mode / unreadable → adhoc */ }
  return { runId: null, unitId: 'adhoc', kind: null, milestone: NO_MS, slice: NO_SL, unit: 'adhoc' };
};

// Read forge_isolation.file_locks pref (default true). Returns boolean.
// Skipped check when forge_isolation.mode is worktree (separate FS — no locks needed).
const readFileLocksEnabled = (cwd) => {
  // When prefs are blocked, resolvePrefsSafe intentionally returns {} here;
  // these existing consumer defaults keep the hook inert and fail-open.
  const isolation = resolvePrefsSafe(cwd).prefs.forge_isolation || {};
  const mode = String(isolation.mode || 'shared').toLowerCase();
  const value = isolation.file_locks;
  const enabled = value === undefined ? true : (value === true || String(value).toLowerCase() === 'true');
  if (mode === 'worktree') return false;
  return enabled;
};

// Read evidence.mode from merged prefs (user → repo → local, last wins).
// Valid values: lenient | strict | disabled. Defaults to lenient.
const readEvidenceMode = (cwd) => {
  let mode = String((resolvePrefsSafe(cwd).prefs.evidence || {}).mode || 'lenient').toLowerCase();
  if (mode !== 'lenient' && mode !== 'strict' && mode !== 'disabled') {
    mode = 'lenient';
  }
  return mode;
};

const truncate = (s, max) => {
  if (typeof s !== 'string') return '';
  return s.length <= max ? s : s.slice(0, max) + '…';
};

// ── S03/T03: PreToolUse Bash command-rewrite branch helpers ────────────────
// (`forge-command-rewrite.js` + `forge-resources.js` lazy-required below, dual
// dev/installed path — same idiom as `runs`/`filelock` at the top of the
// file.) Kept as small standalone helpers so the branch body reads linearly.

// Dual-path lazy require: dev (sibling under scripts/) then installed
// (~/.claude/<name>). Returns null (never throws) on total absence — an
// absent module means the branch is inert (T01 key_links contract).
function requireDualPath(name) {
  try { return require(path.join(__dirname, 'scripts', name)); }
  catch {
    try { return require(path.join(__dirname, name)); }
    catch { return null; }
  }
}

// Test-only counting shim (B1 proof). Inert unless FORGE_REWRITE_TEST_COUNTERS
// is set — never touched in production. Each call appends one line naming the
// stage reached, so a test can assert ZERO lines were written for a
// non-candidate command (the lexical gate short-circuited before any of
// these fs/pool/resolver checkpoints ran).
function recordRewriteStage(stage) {
  const counterFile = process.env.FORGE_REWRITE_TEST_COUNTERS;
  if (!counterFile) return;
  try { fs.appendFileSync(counterFile, stage + '\n', 'utf8'); } catch { /* MEM008 */ }
}

// Test-only fault injection (B2 proof). FORGE_REWRITE_FAULT names the stage
// ('tokenizer'|'resolver'|'pool'|'emission') to synthetically fail at — a
// seam honored ONLY under this env var, same pattern as
// FORGE_RESOURCES_PRESSURE (S01) / the fixedNow clock injection (S02).
// Production never sets this var, so the throws below never fire outside a
// test process.
function rewriteFaultStage() {
  return process.env.FORGE_REWRITE_FAULT || '';
}

// Bridge file path — grant persisted so the PostToolUse Bash branch can
// release the lease it took here (W5). Keyed by session_id so concurrent
// sessions on the same box never collide.
function rewriteBridgePath(sessionId) {
  return path.join(os.tmpdir(), `forge-rewrite-grant-${sanitizeRunId(sessionId || 'nosession')}.json`);
}

// Best-effort append to .gsd/forge/events.jsonl — same append idiom as
// appendPrefsBlockedEvent above. Never throws (MEM008); silently a no-op if
// the repo has no .gsd/forge yet.
function appendRewriteEvent(cwd, eventName, fields) {
  try {
    const forgeDir = path.join(cwd, '.gsd', 'forge');
    if (!fs.existsSync(forgeDir)) return;
    const event = Object.assign({ ts: new Date().toISOString(), event: eventName }, fields || {});
    fs.appendFileSync(path.join(forgeDir, 'events.jsonl'), JSON.stringify(event) + '\n', 'utf8');
  } catch { /* MEM008 */ }
}

// Forge workers below have a machine-readable return contract consumed by the
// orchestration skills.  Claude Code's SubagentStop hook can repair a missing
// contract in-place: blocking the first stop feeds the reason back to the SAME
// subagent, preserving its context and avoiding a costly fresh dispatch.
//
// forge-memory is deliberately absent.  It is a command-only agent whose
// contract is the fragment written through forge-memory.js, not a final result
// block.  Unknown/custom agents must remain untouched by a global hook.
const RESULT_BLOCK_AGENTS = new Set([
  'forge-advocate',
  'forge-completer',
  'forge-discusser',
  'forge-executor',
  'forge-plan-checker',
  'forge-planner',
  'forge-researcher',
  'forge-reviewer',
  'forge-worker',
]);

const validateForgeSubagentResult = (data) => {
  const agentType = String(data && data.agent_type || '');
  if (!RESULT_BLOCK_AGENTS.has(agentType)) {
    return { ok: true, reason: 'not-forge-worker', tracked: false, hasBlock: null };
  }

  const message = String(data && data.last_assistant_message || '');
  const workerResult = loadCoreModule('forge-worker-result.js');
  if (!workerResult) return { ok: true, reason: 'result-classifier-unavailable', tracked: true,
    hasBlock: message.includes('---GSD-WORKER-RESULT---'), hasValidResult: false };
  const classified = workerResult.classifyReturn(message);
  const hasBlock = classified.marker_count > 0;
  const hasValidResult = classified.shape === 'complete';

  // Claude Code sets stop_hook_active on the continuation caused by a blocking
  // stop hook.  Fail open then, even if the worker ignored the feedback, so a
  // malformed model response can never create an infinite hook loop.
  //
  // Failing open is right; reporting the escape as success is not.  This branch
  // used to return before `hasBlock` was ever computed, so the caller wrote
  // `status: 'done'` for a worker that never emitted the contract — the very
  // "a truncated agent is indistinguishable from a finished one" pathology,
  // stamped into the artifact meant to tell them apart.  `hasBlock` now rides
  // along on every return so the caller can fail open AND say what happened.
  if (data && data.stop_hook_active === true) {
    return { ok: true, reason: 'retry-escape', tracked: true, hasBlock, hasValidResult };
  }

  if (!hasValidResult) {
    return {
      ok: false,
      tracked: true,
      hasBlock,
      hasValidResult,
      // The wording matters more than it looks. The previous text said "only
      // inspect your current result and emit the missing structured block",
      // which a compliant agent obeys literally: it emits the result block
      // ALONE. For agents whose deliverable is inline prose in that same
      // message (forge-advocate's per-objection verdicts, forge-reviewer's
      // findings), the orchestrator then reads a scoreboard with the payload
      // stripped off. That is a measured failure mode, not a hypothetical:
      // M018 lost six advocate defenses this way, three of them returning
      // exactly `refuted=3 conceded=2 open=1` and nothing else. So the repair
      // instruction must ask for the COMPLETE answer while still forbidding
      // the expensive part (re-running tools).
      reason: [
        `Forge contract missing for ${agentType}.`,
        'Re-emit your COMPLETE final answer in ONE message: every inline deliverable your agent instructions require (per-objection verdicts, findings, summary prose), followed by the ---GSD-WORKER-RESULT--- block.',
        workerResult.resultStatusInstruction(),
        'Do not re-run tools or redo investigation — restate the conclusions you already reached.',
        'A message containing only the result block discards your work: the orchestrator reads this message and nothing else.',
      ].join(' '),
    };
  }

  return { ok: true, reason: 'valid', tracked: true, hasBlock: true, hasValidResult: true };
};

// Durable record of a worker that stopped without its contract.
//
// The blocking stdout above is transient: it goes to the subagent, never to the
// orchestrator, and nothing survives the turn.  When the repair pass also comes
// back without the block, the orchestrator is handed a truncated message and no
// way to know a contract miss even happened — so it infers, and the inference is
// where sessions start improvising.  One append-only line puts the fact
// somewhere the model does not author.
//
// Silent-fail throughout (MEM008): a hook must never abort the tool call it
// observes.  Never creates `.gsd/forge` — in a non-Forge repo there is nothing
// to record and nothing to scaffold.
const recordContractMiss = (cwd, data, missPhase, agentType) => {
  try {
    const forgeDir = path.join(cwd, '.gsd', 'forge');
    if (!fs.existsSync(forgeDir)) return;
    const message = String(data && data.last_assistant_message || '');
    fs.appendFileSync(path.join(forgeDir, 'contract-miss.jsonl'), JSON.stringify({
      ts        : new Date().toISOString(),
      session_id: data && data.session_id ? String(data.session_id) : '',
      agent_id  : data && data.agent_id ? String(data.agent_id) : '',
      agent_type: agentType,
      phase     : missPhase, // 'repair-requested' → blocked once | 'escaped' → failed open
      chars     : message.length,
      tail      : truncate(message.slice(-240), 240),
    }) + '\n', 'utf8');
  } catch { /* recording a miss must never become a second failure */ }
};

// ── Schema-mismatch guard helpers (SessionStart) ──────────────────────────────
// Lazy-load forge-doctor (owns checkSchema + CURRENT_SCHEMA). Same dev/installed
// resolution as runs/filelock above: installed → ~/.claude/scripts/, dev → sibling.
const loadDoctor = () => {
  try { return require(path.join(__dirname, 'scripts', 'forge-doctor.js')); } catch {}
  try { return require(path.join(__dirname, 'forge-doctor.js')); } catch {}
  return null;
};

// Lazy-load forge-schema-guard (owns parseSchemaSemver + cmpSemver). Same
// dev/installed resolution as loadDoctor above. When the helper doesn't
// resolve (missing file, broken require), buildSchemaWarning below falls back
// to the generic divergence message — it never reintroduces a local copy of
// the comparator and never throws (MEM008: hook is absolute silent-fail).
const loadSchemaGuard = () => {
  try { return require(path.join(__dirname, 'scripts', 'forge-schema-guard.js')); } catch {}
  try { return require(path.join(__dirname, 'forge-schema-guard.js')); } catch {}
  return null;
};

// Build the high-visibility warning injected into session context on mismatch.
// res = { ok, expected (local tooling schema), actual (repo .gsd/SCHEMA-VERSION) }.
// Direction matters: tooling OLDER than repo is the dangerous case (a closing
// milestone may be written to a monolith the repo now ignores → silently dropped).
const buildSchemaWarning = (res) => {
  const tooling = res.expected; // CURRENT_SCHEMA baked into the local tooling
  const repo    = res.actual;   // .gsd/SCHEMA-VERSION committed in the repo
  const guard = loadSchemaGuard();
  const header = '⚠️ ATENÇÃO — incompatibilidade de schema do Forge';

  if (!guard || typeof guard.parseSchemaSemver !== 'function' || typeof guard.cmpSemver !== 'function') {
    return [
      header,
      `A tooling Forge (${tooling}) e o schema do repo (${repo}) divergem.`,
      'Rode /forge-update ou /forge-doctor --fix --migrate antes de fechar milestone.',
    ].join('\n');
  }

  const tv = guard.parseSchemaSemver(tooling);
  const rv = guard.parseSchemaSemver(repo);
  const dir = (tv && rv) ? guard.cmpSemver(tv, rv) : null;

  if (dir === -1) {
    // tooling < repo — the headline failure mode
    return [
      header,
      `Sua tooling Forge local (${tooling}) é MAIS ANTIGA que o schema deste repositório (${repo}).`,
      'Rode /forge-update ANTES de fechar qualquer milestone — senão sua entrada de LEDGER/DECISIONS',
      'pode ser gravada num arquivo que o repo ignora e NÃO será commitada (perda silenciosa).',
    ].join('\n');
  }
  if (dir === 1) {
    // tooling > repo — repo needs migrating up
    return [
      header,
      `Sua tooling Forge local (${tooling}) é MAIS NOVA que o schema deste repositório (${repo}).`,
      'Rode /forge-doctor --fix --migrate para migrar o repo ao schema atual antes de continuar.',
    ].join('\n');
  }
  // Unparseable on one side — generic divergence notice
  return [
    header,
    `A tooling Forge (${tooling}) e o schema do repo (${repo}) divergem.`,
    'Rode /forge-update ou /forge-doctor --fix --migrate antes de fechar milestone.',
  ].join('\n');
};

// Testability seam (S01/T02): the hook is a CLI first — `require`-ing it must
// NOT wire stdin (a listener that never sees `end` would hang the requiring
// process). Exporting resolveUnitContext lets its three-axis contract be
// exercised directly instead of asserted through a spawned hook fire.
module.exports = { resolveUnitContext, sanitizeRunId, resolveRunForSession, resolveOwnerDir };
if (require.main !== module) return;

// This explicit relay entry is fail-closed and does not use the ordinary hook
// fail-open path. It retains no authority from serialized joined/provider flags.
if (phase === 'native-live') {
  // This separate exec-form entry is fail-closed only for a live native window.
  // A locator is data. The Bridge authenticates the fixed hook producer and rechecks bootstrap within the cooperative boundary.
  const phases = { pre: 'PreToolUse', post: 'PostToolUse', 'post-failure': 'PostToolUseFailure',
    'permission-denied': 'PermissionDenied', 'subagent-start': 'SubagentStart',
    'subagent-stop': 'SubagentStop', stop: 'Stop', 'session-end': 'SessionEnd',
    'config-change': 'ConfigChange', 'pre-model-switch': 'PreModelSwitch', 'post-model-switch': 'PostModelSwitch' };
  const livePhase = process.argv[3], limit = 2 * 1024 * 1024;
  let chunks = [], size = 0, over = false, done = false;
  // Stop/SubagentStop continuation escape. Claude Code sets stop_hook_active on
  // the turn a blocking Stop hook forced; blocking again only loops until the
  // host's consecutive-block cap. A Stop refusal guards no tool call, so on the
  // continuation the turn may end while the refusal code stays on stderr. Only
  // the parsed, routed payload can set this; argv or partial input cannot.
  let stopEscape = false;
  const refuse = error => {
    if (done) return; done = true;
    const code = /^[a-z0-9-]{1,100}$/.test(error?.code || '') ? error.code : 'native-host-hook-refused';
    process.stdout.write('{}\n'); process.stderr.write(code + '\n'); process.exitCode = 2;
    if(code==='native-host-live-foreign-session')process.stderr.write(JSON.stringify({schema_version:1,kind:'forge-native-boot-recovery-guidance',code,message:'A janela permanece retida. Em terminal externo ao Claude, use node <FORGE_SCRIPTS_DIR>/forge-doctor.js --owner-window --cwd <OWNER> --request <ORIGINAL_REQUEST.json> --apply --json. Recuperação de boot só atende novas janelas com âncora autenticada, BootId posterior e uptime regressiva; legado ou verificação tardia recusam. Nenhum reboot é executado.'})+'\n');
    if (stopEscape) { process.stderr.write('native-host-live-stop-escape\n'); process.exitCode = 0; }
    // Optional client-local observation only. Own data descriptors avoid getters;
    // malformed diagnostics never change the original code/stdout/exit refusal.
    try {
      if (code === 'native-host-live-ipc-cap') {
        const property = Object.getOwnPropertyDescriptor(error, 'ipc_diagnostic');
        const value = property && Object.hasOwn(property, 'value') ? property.value : null;
        if (value && typeof value === 'object' && !Array.isArray(value)
            && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
          const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(descriptors);
          const fields = keys.length === 2 ? ['schema_version', 'stage'] : ['schema_version', 'stage', 'connected', 'header_written', 'challenge_verified'];
          if (keys.length === fields.length && keys.every(key => typeof key === 'string' && fields.includes(key)
              && Object.hasOwn(descriptors[key], 'value') && descriptors[key].enumerable)
              && descriptors.schema_version.value === 1 && ['envelope-not-queued', 'envelope-queued'].includes(descriptors.stage.value)
              && (fields.length === 2 || fields.slice(2).every(key => typeof descriptors[key].value === 'boolean'))) {
            const diagnostic = Object.fromEntries(fields.map(key => [key, descriptors[key].value]));
            process.stderr.write(JSON.stringify({ schema_version: 1, kind: 'forge-native-live-ipc-timeout', ...Object.fromEntries(Object.entries(diagnostic).filter(([key]) => key !== 'schema_version')) }) + '\n');
          }
        }
      }
    } catch (_) { /* Optional diagnostics cannot replace the original refusal. */ }
  };
  if (process.argv.length !== 4 || !Object.hasOwn(phases, livePhase)) {
    refuse({ code: 'native-host-hook-arguments' }); return;
  }
  process.stdin.on('data', bytes => {
    size += bytes.length;
    if (size > limit) over = true;
    if (!over) chunks.push(bytes);
  });
  process.stdin.on('error', refuse);
  process.stdin.on('end', () => {
    if (done) return; // An earlier stdin failure cannot dispatch on later end.
    Promise.resolve().then(async () => {
      if (done) return;
      if (over) throw Object.assign(new Error('native-host-hook-input-limit'), { code: 'native-host-hook-input-limit' });
      // Retain original bytes before routing-only decoding; the owner retains
      // the same capture before semantic/terminal parsing and prewrite admission.
      const bytes = Buffer.concat(chunks); chunks = [];
      const capture = bytes.toString('utf8');
      if (!Buffer.from(capture).equals(bytes)) throw Object.assign(new Error('native-host-hook-utf8'), { code: 'native-host-hook-utf8' });
      let data; try { data = JSON.parse(capture); } catch { throw Object.assign(new Error('native-host-hook-json'), { code: 'native-host-hook-json' }); }
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.hook_event_name !== phases[livePhase]
          || typeof data.cwd !== 'string' || !path.isAbsolute(data.cwd) || typeof data.session_id !== 'string')
        throw Object.assign(new Error('native-host-hook-routing'), { code: 'native-host-hook-routing' });
      stopEscape = (livePhase === 'stop' || livePhase === 'subagent-stop') && data.stop_hook_active === true;
      // Before a window exists, a compound Bash prepare could outlive the
      // prepare child and run an unobserved suffix after the window opens.
      // This shared PURE grammar guard grants no authority, capability or join.
      // The owner separately authenticates the actual original OS/argv/ancestry.
      if (livePhase === 'pre' && data.tool_name === 'Bash') {
        const bridge = loadCoreModule('forge-native-host-bridge.js');
        const command = data.tool_input?.command;
        if (typeof bridge?.validateInitialPrepareCommand === 'function') {
          bridge.validateInitialPrepareCommand(command);
        } else if (typeof command === 'string' && command.includes('forge-native-host-bridge.js')) {
          throw Object.assign(new Error('native-host-prepare-command-validator-unavailable'), { code: 'native-host-prepare-command-validator-unavailable' });
        }
      }
      const owner = resolveOwnerDir(data.cwd, data.session_id);
      const wireIntent = data.tool_name === 'Agent' && typeof data.tool_input?.prompt === 'string' && data.tool_input.prompt.startsWith('forge-native-agent-input:v1:');
      // Missing owner uses the bounded session locator inside the Bridge.
      const windows = loadCoreModule('forge-owner-transport-window.js');
      if (typeof windows?.observed !== 'function') throw Object.assign(new Error('native-host-hook-window-unavailable'), { code: 'native-host-hook-window-unavailable' });
      // Bridge rechecks the current Native window after DATA-only routing.
      const bridge = loadCoreModule('forge-native-host-bridge.js');
      if (typeof bridge?.relayCurrentHostHook !== 'function') throw Object.assign(new Error('native-host-live-relay-unavailable'), { code: 'native-host-live-relay-unavailable' });
      const reply = await bridge.relayCurrentHostHook({ owner, phase: livePhase, capture, hookSource: __filename, routing: { cwd: data.cwd, session_id: data.session_id } });
      if (!reply || typeof reply !== 'object' || ![0, 2].includes(reply.exit_code)
          || !reply.hook_output || typeof reply.hook_output !== 'object' || Array.isArray(reply.hook_output))
        throw Object.assign(new Error('native-host-live-relay-response'), { code: 'native-host-live-relay-response' });
      let outputLimit = 16384; // Generic hook JSON cap is unchanged.
      if (reply.hook_output.hookSpecificOutput && Object.hasOwn(reply.hook_output.hookSpecificOutput, 'updatedInput')) {
        if (typeof bridge.agentInputOutputLimit !== 'function') throw Object.assign(new Error('native-host-agent-input-output-unproved'), { code: 'native-host-agent-input-output-unproved' });
        outputLimit = bridge.agentInputOutputLimit(reply);
        if (outputLimit !== 1048576) throw Object.assign(new Error('native-host-agent-input-output-unproved'), { code: 'native-host-agent-input-output-unproved' });
      }
      if (Buffer.byteLength(JSON.stringify(reply.hook_output)) > outputLimit) throw Object.assign(new Error('native-host-live-relay-response'), { code: 'native-host-live-relay-response' });
      if (stopEscape && (reply.exit_code === 2 || reply.hook_output.decision === 'block')) {
        // A JSON decision:block at exit 0 would still block: emit no decision.
        if (!done) { done = true; process.stdout.write('{}\n'); process.stderr.write('native-host-live-stop-escape\n'); process.exitCode = 0; }
        return;
      }
      if (!done) { done = true; process.stdout.write(JSON.stringify(reply.hook_output) + '\n'); process.exitCode = reply.exit_code; }
    }).catch(refuse);
  });
  return;
}

if (phase === '--native-host-relay') {
  try {
    const argv = process.argv.slice(3), values = new Map();
    if (argv.length !== 4) throw Object.assign(new Error('native-host-hook-arguments'), { code: 'native-host-hook-arguments' });
    for (let i = 0; i < argv.length; i += 2) {
      const flag = argv[i], value = argv[i + 1];
      if (!['--attempt', '--observation'].includes(flag) || values.has(flag)
          || typeof value !== 'string' || !path.isAbsolute(value))
        throw Object.assign(new Error('native-host-hook-arguments'), { code: 'native-host-hook-arguments' });
      values.set(flag, value);
    }
    if (values.size !== 2) throw Object.assign(new Error('native-host-hook-arguments'), { code: 'native-host-hook-arguments' });
    const bridge = loadCoreModule('forge-native-host-bridge.js');
    if (typeof bridge?.relayHookObservation !== 'function')
      throw Object.assign(new Error('native-host-hook-relay-unavailable'), { code: 'native-host-hook-relay-unavailable' });
    Promise.resolve(bridge.relayHookObservation({ attempt: values.get('--attempt'),
      observation: values.get('--observation'), hookSource: __filename })).then(() => {
      // Relay admission is not writer join, successful verification or ready.
      process.stdout.write(JSON.stringify({ ok: true, kind: 'native-host-hook-relay-retained' }) + '\n');
    }).catch(error => {
      const code = /^[a-z0-9-]{1,100}$/.test(error?.code || '') ? error.code : 'native-host-hook-relay-failed';
      process.stderr.write(code + '\n'); process.exitCode = 1;
    });
  } catch (error) {
    const code = /^[a-z0-9-]{1,100}$/.test(error?.code || '') ? error.code : 'native-host-hook-relay-failed';
    process.stderr.write(code + '\n'); process.exitCode = 1;
  }
  return;
}

process.stdin.setEncoding('utf8');
let raw = '';
process.stdin.on('data', chunk => (raw += chunk));
process.stdin.on('end', () => {
  try {
    const data = JSON.parse(raw);
    const sessionId = data.session_id || '';
    const cwd       = data.cwd || process.cwd();

    // ── SessionStart: warn on forge tooling ↔ repo schema mismatch ──────────
    // Deterministic guard (does NOT depend on the model reading CLAUDE.md):
    // fires on startup/resume/clear/compact. When the local tooling schema
    // differs from the committed .gsd/SCHEMA-VERSION, inject a loud notice so
    // the user runs /forge-update before a milestone close silently drops a
    // ledger entry into a now-ignored monolith. Never blocks the session.
let bootstrapSessionNotice = '';
function bootstrapNotice(code) {
  const allowed = new Set(['native-host-original-hook-required','native-host-session-pin-conflict','native-host-resume-prior-alive','native-host-resume-prior-unknown','native-host-resume-prior-invalid','native-host-bootstrap-version-invalid']);
  const named = allowed.has(code) ? code : 'native-host-bootstrap-unavailable';
  if (named === 'native-host-session-pin-conflict') {
    bootstrapSessionNotice = 'Forge: bootstrap nativo recusado (' + named + '). Os pins do bootstrap não coincidem com esta sessão. Se houve forge-update ou atualização do Claude, encerre esta sessão e abra uma sessão NOVA, sem --resume nem --fork-session. Não apague nem reescreva o carrier. Reparo de hooks/settings não atualiza os pins desta sessão.';
    return;
  }
  bootstrapSessionNotice = 'Forge: bootstrap nativo recusado (' + named + '). A ausência do carrier não identifica a causa. Verifique o registro com forge-doctor --check native-hooks; para reparar explicitamente só os hooks: node "<FORGE_SCRIPTS_DIR>/merge-settings.js" "<CLAUDE_RUNTIME_HOME>/settings.json" --hooks-only. A configuração mesclada e a autenticidade do host ainda precisam ser validadas; retomar sozinho pode não reparar o registro.';
}
function publishClaudeOwnerEnvironment(data) {
  // SessionStart supplies this native payload and env-file channel. The skill
  // independently cross-checks its native current-session substitution later.
  const id = data && data.session_id, target = process.env.CLAUDE_ENV_FILE;
  if (data?.hook_event_name !== 'SessionStart' || typeof id !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(id)
      || typeof target !== 'string' || !path.isAbsolute(target)) { if (data?.hook_event_name === 'SessionStart') bootstrapNotice('native-host-bootstrap-unavailable'); return false; }
  let descriptor;
  try {
    const parent = path.dirname(target), physical = fs.realpathSync.native(parent);
    const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
    if (key(path.resolve(parent)) !== key(physical)) return false;
    let existing;
    try { existing = fs.lstatSync(target); } catch (error) { if (error.code !== 'ENOENT') return false; }
    if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.size > 65536)) return false;
    descriptor = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0), 0o600);
    const opened = fs.fstatSync(descriptor), current = fs.lstatSync(target);
    if (!opened.isFile() || current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino || opened.size > 65536) return false;
    let nativeEnvironment = '', preserveNativeCarrier = false;
    try {
      const bridge = loadCoreModule('forge-native-host-bridge.js');
      if (typeof bridge?.collectOriginalHookBootstrap === 'function') {
        const data = bridge.collectOriginalHookBootstrap({ hookSource: __filename });
        const fields = ['schema_version','kind','pid','started','exe','exe_sha256','exe_version','hook_source','hook_sha256','config_dir'];
        if (!data || typeof data !== 'object' || Array.isArray(data)
            || Reflect.ownKeys(data).length !== fields.length || fields.some(key => { const d = Object.getOwnPropertyDescriptor(data,key); return !d || !Object.hasOwn(d,'value') || !d.enumerable; })
            || data.schema_version !== 1 || data.kind !== 'claude-hook-bootstrap'
            || !Number.isSafeInteger(data.pid) || data.pid <= 0
            || typeof data.started !== 'string' || !data.started || data.started.length > 128 || /[\r\n\0]/.test(data.started)
            || ![data.exe_sha256,data.hook_sha256].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
            || ![data.exe,data.hook_source,data.config_dir].every(value => typeof value === 'string' && path.isAbsolute(value) && !/[\r\n\0]/.test(value)))
          throw new Error('native-host-bootstrap-shape');
        const profile = loadCoreModule('forge-native-host-profile.js');
        if (typeof profile?.normalizeObservedHostVersion !== 'function') throw new Error('native-host-bootstrap-profile-unavailable');
        const version = profile.normalizeObservedHostVersion(data.exe_version);
        const values = { FORGE_NATIVE_HOST_PID: String(data.pid), FORGE_NATIVE_HOST_STARTED: data.started,
          FORGE_NATIVE_HOST_EXE: data.exe, FORGE_NATIVE_HOST_EXE_SHA256: data.exe_sha256, FORGE_NATIVE_HOST_EXE_VERSION: version,
          FORGE_NATIVE_HOST_HOOK: data.hook_source, FORGE_NATIVE_HOST_HOOK_SHA256: data.hook_sha256,
          FORGE_NATIVE_HOST_CONFIG_DIR: data.config_dir, FORGE_NATIVE_HOST_BOOTSTRAP_SOURCE: 'claude-sessionstart-process-v1' };
        const quote = value => "'" + value.replace(/'/g, "'\"'\"'") + "'";
        nativeEnvironment = Object.entries(values).map(([key,value]) => 'export ' + key + '=' + quote(value) + '\n').join('');
        // The original file is the session carrier. Read it through a separate
        // bounded descriptor and bind that read to the held append descriptor.
        const reader = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        let prior;
        try {
          const a = fs.fstatSync(reader);
          if (!a.isFile() || a.nlink !== 1 || a.dev !== opened.dev || a.ino !== opened.ino || a.size !== opened.size || a.size > 65536) throw new Error('native-host-session-env-changed');
          const bytes = Buffer.alloc(a.size); let offset = 0;
          while (offset < bytes.length) { const count = fs.readSync(reader,bytes,offset,bytes.length-offset,null); if (!count) throw new Error('native-host-session-env-changed'); offset += count; }
          const b = fs.fstatSync(reader), writer = fs.fstatSync(descriptor), current = fs.lstatSync(target);
          if (current.isSymbolicLink() || current.nlink !== 1 || ['dev','ino','size','mtimeMs','ctimeMs'].some(key => a[key] !== b[key] || b[key] !== writer[key] || writer[key] !== current[key])) throw new Error('native-host-session-env-changed');
          prior = bytes.toString('utf8');
        } finally { fs.closeSync(reader); }
        if (prior.includes('FORGE_NATIVE_HOST_')) {
          const newline = String.fromCharCode(10), slash = String.fromCharCode(92);
          const ownerBlock = newline + "export FORGE_CLAUDE_OWNER_SESSION_ID='" + id + "'" + newline + "export FORGE_CLAUDE_OWNER_SOURCE='claude-sessionstart-env-v1'" + newline;
          const block = ownerBlock + nativeEnvironment;
          if (prior.endsWith(block) && !prior.slice(0,-block.length).includes('FORGE_NATIVE_HOST_')) return true;
          // Recognize only complete generations produced by this exact writer.
          // Stable binary/source/config pins never rotate in this narrow seam.
          const escape = value => Array.from(value, character => ('.*+?^${}()|[]' + slash).includes(character) ? slash + character : character).join('');
          const stableTail = nativeEnvironment.split(newline).slice(2).join(newline);
          const pattern = new RegExp(escape(ownerBlock) + "export FORGE_NATIVE_HOST_PID='([1-9][0-9]{0,15})'" + newline + "export FORGE_NATIVE_HOST_STARTED='([1-9][0-9]{0,127})'" + newline + escape(stableTail), 'g');
          let last;
          const remaining = prior.replace(pattern, (whole,pid,started) => { if (!Number.isSafeInteger(Number(pid))) throw new Error('native-host-session-pin-conflict'); last={pid,started}; return ''; });
          const ordinary = remaining.split(ownerBlock).join('');
          if (!last || ordinary.includes('FORGE_NATIVE_HOST_') || ordinary.includes('FORGE_CLAUDE_OWNER_SESSION_ID') || ordinary.includes('FORGE_CLAUDE_OWNER_SOURCE'))
            throw Object.assign(new Error('native-host-session-pin-conflict'),{code:'native-host-session-pin-conflict'});
          if (last.pid === String(data.pid) && last.started === data.started) return true;
          try {
            if (typeof bridge.assertOriginalHookResumeBootstrap !== 'function' || bridge.assertOriginalHookResumeBootstrap(data,{sessionId:id,previousProcess:{pid:Number(last.pid),started:last.started}}) !== true)
              throw Object.assign(new Error('native-host-session-pin-conflict'),{code:'native-host-session-pin-conflict'});
          } catch (error) {
            const code = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error,'code')?.value : undefined;
            if (['native-host-resume-prior-alive','native-host-resume-prior-unknown','native-host-resume-prior-invalid'].includes(code)) preserveNativeCarrier = true;
            throw error;
          }
          if (Buffer.byteLength(prior) + Buffer.byteLength(block) > 65536)
            throw Object.assign(new Error('native-host-session-env-bound'),{code:'native-host-session-env-bound'});
        }
      } else bootstrapNotice('native-host-bootstrap-unavailable');
    } catch (error) {
      nativeEnvironment = '';
      bootstrapNotice(error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined);
      // Keep the ordinary session environment and exit posture. Diagnostic
      // evidence is typed/scalar only: never Error.message, CIM, argv or paths.
      try {
        const own = (value, key) => value && typeof value === 'object'
          ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
        const safeString = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,160}$/.test(value);
        const code = own(error, 'code'), stage = own(error, 'stage'), provider = own(error, 'provider_called');
        const diagnostic = { kind: 'forge-native-bootstrap-refused',
          code: safeString(code) ? code : 'native-host-bootstrap-unavailable',
          ...(safeString(stage) ? { stage } : {}),
          provider_called: [true, false, 'unknown'].includes(provider) ? provider : 'unknown' };
        const observed = own(error, 'os_diagnostic'), facts = {};
        for (const key of ['action','spawn_code','signal','typed_error','exception_type']) {
          const value = own(observed, key); if (value === null || safeString(value)) facts[key] = value;
        }
        for (const key of ['status','hresult','stderr_captured_bytes']) {
          const value = own(observed, key); if (value === null || Number.isSafeInteger(value)) facts[key] = value;
        }
        const item = own(observed, 'item_index');
        if (item === null || Number.isSafeInteger(item) && item >= 0 && item <= 2) facts.item_index = item;
        const hash = own(observed, 'stderr_captured_sha256'), truncated = own(observed, 'stderr_may_be_truncated');
        if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) facts.stderr_captured_sha256 = hash;
        if (typeof truncated === 'boolean') facts.stderr_may_be_truncated = truncated;
        if (Object.keys(facts).length) diagnostic.os_diagnostic = facts;
        const line = JSON.stringify(diagnostic) + '\n';
        if (Buffer.byteLength(line) <= 2048) process.stderr.write(line);
      } catch { /* Diagnostic failure must not erase ordinary session identity. */ }
    }
    if (preserveNativeCarrier) return false;
    fs.writeSync(descriptor, "\nexport FORGE_CLAUDE_OWNER_SESSION_ID='" + id + "'\nexport FORGE_CLAUDE_OWNER_SOURCE='claude-sessionstart-env-v1'\n" + nativeEnvironment);
    return true;
  } catch { bootstrapNotice('native-host-bootstrap-unavailable'); return false; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

    if (phase === 'session-start') {
      bootstrapSessionNotice = '';
      publishClaudeOwnerEnvironment(data);
      const notices = bootstrapSessionNotice ? [bootstrapSessionNotice] : [];
      try {
        if (fs.existsSync(path.join(cwd, '.gsd'))) {
          const doctor = loadDoctor();
          if (doctor && typeof doctor.checkSchema === 'function') {
            const res = doctor.checkSchema(cwd);
            if (!res.ok && res.actual != null) notices.push(buildSchemaWarning(res));
          }
        }
      } catch { /* never block session start (MEM008) */ }
      if (notices.length) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: notices.join('\n\n') } }));
      return;
    }

    // ── SubagentStart: log start timestamp for timing ───────────────────────
    if (phase === 'subagent-start') {
      const agentType  = data.agent_type  || 'unknown';
      const agentId    = data.agent_id    || '';
      const liveFile   = path.join(os.tmpdir(), `forge-live-${sessionId || 'unknown'}.json`);

      let existing = {};
      try { existing = JSON.parse(fs.readFileSync(liveFile, 'utf8')); } catch {}

      fs.writeFileSync(liveFile, JSON.stringify({
        ...existing,
        status          : 'dispatching',
        subagent_type   : agentType,
        agent_id        : agentId,
        subagent_started: Date.now(),
      }), 'utf8');

      bumpHeartbeat(cwd, sessionId);
      return;
    }

    // ── SubagentStop: compute real worker duration ───────────────────────────
    if (phase === 'subagent-stop') {
      const liveFile  = path.join(os.tmpdir(), `forge-live-${sessionId || 'unknown'}.json`);

      let existing = {};
      try { existing = JSON.parse(fs.readFileSync(liveFile, 'utf8')); } catch {}

      const started   = existing.subagent_started || Date.now();
      const durationMs = Date.now() - started;

      const contract = validateForgeSubagentResult(data);
      const agentType = String(data && data.agent_type || existing.subagent_type || '');

      if (!contract.ok) {
        recordContractMiss(cwd, data, 'repair-requested', agentType);
        fs.writeFileSync(liveFile, JSON.stringify({
          ...existing,
          status           : 'repairing-contract',
          subagent_duration: durationMs,
        }), 'utf8');

        bumpHeartbeat(cwd, sessionId);
        process.stdout.write(JSON.stringify({
          decision: 'block',
          reason: contract.reason,
        }));
        return;
      }

      // Failed open on the repair pass and STILL no contract.  The stop is
      // allowed (no infinite loop), but it is not reported as `done`: the
      // orchestrator's missing-result branch keys off exactly this distinction.
      const escaped = contract.tracked === true && contract.hasValidResult === false;
      if (escaped) recordContractMiss(cwd, data, 'escaped', agentType);

      fs.writeFileSync(liveFile, JSON.stringify({
        ...existing,
        status           : escaped ? 'contract-missed' : 'done',
        subagent_duration: durationMs,
        completed_at     : Date.now(),
      }), 'utf8');

      bumpHeartbeat(cwd, sessionId);
      return;
    }

    // ── PreCompact: backup STATE.md before context compression ──────────────
    if (phase === 'pre-compact') {
      try {
        const owner = resolveOwnerDir(cwd, sessionId);
        if (owner) loadCoreModule('forge-owner-transport-window.js').backupCompactState(owner, sessionId);
      } catch { /* Hook diagnostics must not abort context compaction. */ }
      return;
    }

    // ── PostCompact: write recovery signal if forge-auto was active ────────────
    // M004: scoped per-session — compact-signal-{sessionId}.json
    // Legacy fallback: also writes unscoped compact-signal.json (helps pre-M004 boot)
    if (phase === 'post-compact') {
      const owner = resolveOwnerDir(cwd, sessionId);
      if (!owner) return;
      let recoverySignal = false;
      let runId = null;
      let worker = null;

      const r = resolveRunForSession(owner, sessionId);
      if (r && r.active === true) {
        recoverySignal = true;
        runId = r.id;
        worker = r.worker;
      }

      if (!recoverySignal) {
        try {
          const autoFile = path.join(owner, '.gsd', 'forge', 'auto-mode.json');
          const autoMode = JSON.parse(fs.readFileSync(autoFile, 'utf8'));
          if (autoMode && autoMode.active === true && (!autoMode.session_id || autoMode.session_id === sessionId)) {
            recoverySignal = true;
            worker = autoMode.worker || null;
          }
        } catch {}
      }

      if (recoverySignal) {
        try {
          loadCoreModule('forge-owner-transport-window.js').recordCompactSignal(owner, {
            recovered_at: Date.now(), milestone: runId, worker, session_id: sessionId || null,
          });
        } catch { /* Hook diagnostics must not abort context compaction. */ }
      }
      return;
    }

    // ── Stop: block Claude from stopping when a fresh Forge run is active ────
    // Guards run in order; any allow path returns immediately.
    // Stop policy keeps its separate read-only lookup; it performs no heartbeat or owner transfer.
    // Counter lives in os.tmpdir() — max 3 consecutive blocks, then allow + reset.
    if (phase === 'stop') {
      try {
        const REASON  = 'Active Forge run with fresh heartbeat — the dispatch loop must not stop mid-run.';
        const CONTINUE = 'A Forge run is still active in this workspace. Re-read .gsd/STATE.md, derive the next unit from the dispatch table, and continue the dispatch loop. To stop intentionally: create .gsd/forge/pause or deactivate the run via scripts/forge-runs.js --update <id> --json \'{"active":false}\'.';

        const stopCounterFile = path.join(os.tmpdir(), `forge-stop-blocks-${sessionId}.json`);

        const readCount = () => {
          try {
            const parsed = JSON.parse(fs.readFileSync(stopCounterFile, 'utf8'));
            return (typeof parsed.count === 'number') ? parsed.count : 0;
          } catch { return 0; }
        };
        const writeCount = (n) => {
          try { fs.writeFileSync(stopCounterFile, JSON.stringify({ count: n, updated_at: Date.now() }), 'utf8'); } catch {}
        };
        const resetCount = () => writeCount(0);

        // Guard 1: stop_hook_active flag — allow when explicitly set (counter untouched)
        if (data.stop_hook_active === true) return;

        // Guard 2: no .gsd/forge/ — not a forge workspace, no-op (~1 stat)
        if (!fs.existsSync(path.join(cwd, '.gsd', 'forge'))) return;

        // Guard 3: pause file present — allow + reset counter
        if (fs.existsSync(path.join(cwd, '.gsd', 'forge', 'pause'))) {
          resetCount();
          return;
        }

        // Guard 4: resolve run READ-ONLY (never resolveRunForSession)
        let run = null;
        if (runs) {
          run = runs.resolveBySessionId(cwd, sessionId);
        }
        // Legacy fallback: check auto-mode.json (read-only, no update)
        if (!run) {
          try {
            const autoFile = path.join(cwd, '.gsd', 'forge', 'auto-mode.json');
            const auto = JSON.parse(fs.readFileSync(autoFile, 'utf8'));
            if (auto && auto.active === true && auto.session_id === sessionId) {
              run = auto;
            }
          } catch {}
        }
        if (!run) {
          resetCount();
          return; // no matching run for this session
        }

        // Guard 5: stale heartbeat — allow + reset counter
        // last_heartbeat is a numeric epoch in production (forge-runs.js writes
        // Date.now()); ISO strings are tolerated for hand-edited/legacy records.
        const hb = run.last_heartbeat;
        const threshold = (runs && runs.ACTIVE_THRESHOLD_MS) ? runs.ACTIVE_THRESHOLD_MS : 15 * 60 * 1000;
        const hbMs = (typeof hb === 'number') ? hb : (hb ? Date.parse(hb) : NaN);
        if (!hb || isNaN(hbMs) || (Date.now() - hbMs) >= threshold) {
          resetCount();
          return;
        }

        // Guard 5.5 (2026-08-24): worker in flight — allow + reset. A non-null
        // run.worker means the orchestrator DISPATCHED a unit and is waiting on
        // the async Agent() result; ending the turn is the loop's CORRECT state
        // there (the completion notification re-invokes it). Measured before
        // this guard: every wait boundary of a live run cost 1 block + 1 filler
        // tool call just to satisfy the hook — friction, not protection. A
        // stale worker stamp cannot wedge this open: the heartbeat travels WITH
        // the worker stamp, and Guard 5 already allowed on a stale heartbeat.
        if (run.worker) {
          resetCount();
          return;
        }

        // Guard 6: counter exhausted (>= 3) — allow + reset (5th will block again)
        const count = readCount();
        if (count >= 3) {
          writeCount(0);
          return;
        }

        // Guard 7: block — increment counter, emit block output
        writeCount(count + 1);
        process.stdout.write(JSON.stringify({
          decision: 'block',
          reason: REASON,
          hookSpecificOutput: {
            hookEventName: 'Stop',
            additionalContext: CONTINUE,
          },
        }));
      } catch { /* silent-fail — hook must never crash (MEM008) */ }
      return;
    }

    // ── PreToolUse / PostToolUse: track Agent dispatches ────────────────────
    const toolName  = data.tool_name  || '';
    const toolInput = data.tool_input || {};

    // ── Safety guards (PreToolUse only) ─────────────────────────────────────
    if (phase === 'pre') {
      let blockMessage = null;

      // ── Bash guards ────────────────────────────────────────────────────────
      if (toolName === 'Bash') {
        const cmd = toolInput.command || '';

        if (/git\s+commit\b/.test(cmd) && /--no-verify\b/.test(cmd)) {
          blockMessage = '[forge-hook] Bloqueado: git commit --no-verify contorna hooks de pre-commit. Corrija a falha do hook.';
        }

        if (!blockMessage && /git\s+push\b/.test(cmd)) {
          const cmdWithoutSafe = cmd.replace(/--force-with-lease\S*/g, '');
          if (/--force\b/.test(cmdWithoutSafe) || /(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*(?:\s|$)/.test(cmdWithoutSafe)) {
            blockMessage = '[forge-hook] Bloqueado: git push --force pode sobrescrever commits remotos. Use --force-with-lease se necessário.';
          }
        }

        if (!blockMessage && /\brm\b/.test(cmd) && /\.gsd/.test(cmd)) {
          const flagsMatch = cmd.match(/\B-([a-zA-Z]+)/g) || [];
          const allFlags   = flagsMatch.join('');
          if (allFlags.includes('r') && allFlags.includes('f')) {
            blockMessage = '[forge-hook] Bloqueado: remoção destrutiva de .gsd/ protege o estado do Forge.';
          }
        }
      }

      // ── Write guard — protect append-only files (DECISIONS.md, LEDGER.md) ─
      if (!blockMessage && toolName === 'Write') {
        const filePath = toolInput.file_path || '';
        const isAppendOnly = /[/\\]\.gsd[/\\](DECISIONS|LEDGER)\.md$/.test(filePath);
        if (isAppendOnly) {
          try {
            if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
              const name = path.basename(filePath);
              blockMessage = `[forge-hook] Bloqueado: Write em ${name} (append-only). Use Edit: Read o arquivo completo primeiro (sem limit, paginando se grande), depois Edit com old_string = última linha existente (exata) e new_string = essa linha + newline + nova(s) linha(s). Ou Bash: cat >> ${filePath.replace(/.*\.gsd/, '.gsd')} << 'EOF' (nunca >).`;
            }
          } catch { /* can't stat — allow */ }
        }
      }

      // ── Write / Edit guards — block hardcoded secrets ────────────────────
      if (!blockMessage && (toolName === 'Write' || toolName === 'Edit')) {
        const filePath  = toolInput.file_path || '';
        const content   = toolName === 'Write' ? (toolInput.content || '') : (toolInput.new_string || '');

        const isSafeEnvFile = /\.env\.(example|sample)$/i.test(filePath);

        if (!isSafeEnvFile) {
          const secretPattern = /(API_KEY|SECRET_KEY|PRIVATE_KEY|PASSWORD)\s*=\s*["'][^${\s]{8,}/;
          const lines = content.split('\n');
          const hasBareSecret = lines.some(line => {
            const trimmed = line.trimStart();
            if (trimmed.startsWith('#') || trimmed.startsWith('//')) return false;
            return secretPattern.test(line);
          });
          if (hasBareSecret) {
            blockMessage = '[forge-hook] Bloqueado: possível secret hardcoded detectado. Use variável de ambiente.';
          }
        }
      }

      // ── File-lock cross-run check (M004+, shared/branch modes only) ────────
      // Standalone preparation returns artifacts to the owner. Deny writes
      // before the ordinary lock path can itself change the owner's snapshot.
      if (!blockMessage && (toolName === 'Write' || toolName === 'Edit') && sessionId) {
        try {
          const owner = resolveOwnerDir(cwd, sessionId);
          const windows = owner && loadCoreModule('forge-owner-transport-window.js');
          const seen = windows?.observed(owner);
          const binding = seen?.binding;
          if (binding?.kind === 'artifact-preparation' && binding.coordination === 'observed-host-session-v1'
              && binding.host_runtime === 'claude') {
            const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
            const sessionHash = hash(sessionId);
            if (binding.host_session_sha256 === sessionHash) {
              const run = resolveRunForSession(owner, sessionId);
              const identity = run && { id: run.id, kind: run.kind, host_runtime: run.host_runtime, session_sha256: sessionHash };
              if (run?.id !== binding.task_id || run.kind !== 'task' || hash(JSON.stringify(identity)) !== binding.run_owner_sha256
                  || windows.observed(owner)?.sha256 !== seen.sha256) {
                throw new Error('preparation-owner-unmeasured');
              }
              blockMessage = '[forge-hook] Bloqueado (preparation-read-only). Retorne os artefatos no resultado da preparação.';
            }
          }
        } catch {
          blockMessage = '[forge-hook] Bloqueado (preparation-owner-unmeasured). O estado da janela do owner não pôde ser confirmado.';
        }
      }
      let nativeFileLockDeferred=false;
      if(!blockMessage&&toolName==='Write'&&filelock&&runs&&sessionId&&readFileLocksEnabled(cwd)){
        try{const nativeBridge=loadCoreModule('forge-native-host-bridge.js');if(typeof nativeBridge?.deferCurrentHostFileLock==='function'){
          const proof=nativeBridge.deferCurrentHostFileLock({owner:resolveOwnerDir(cwd,sessionId),capture:JSON.stringify(data),hookSource:__filename});
          if(proof!==null){nativeBridge.assertFileLockDeferral(proof);nativeFileLockDeferred=true;}
        }}catch(error){blockMessage='[forge-hook] Bloqueado: não foi possível coordenar o file-lock Native ('+String(error?.code||'native-host-filelock-deferral-refused').replace(/[^A-Za-z0-9_-]/g,'').slice(0,160)+')';}
      }
      if (!blockMessage && (toolName === 'Write' || toolName === 'Edit') && !nativeFileLockDeferred && filelock && runs && sessionId) {
        const filePath = toolInput.file_path || '';
        if (filePath && readFileLocksEnabled(cwd)) {
          try {
            const r = resolveRunForSession(cwd, sessionId);
            if (r && r.active) {
              const rel = path.isAbsolute(filePath) ? path.relative(cwd, filePath) : filePath;
              // The persisted token is the ownership proof.  Run/session IDs
              // remain diagnostic and are only used to discover this run's
              // identity for a reentrant edit.  The status API intentionally
              // never exposes the persisted owner token.
              const current = filelock.checkFileLock(cwd, rel);
              const sameSession = current && current.held && current.holder &&
                current.holder.run_id === r.id && current.holder.session_id === sessionId;
              // A hook invocation cannot safely recover a private token from a
              // public status read.  Treat the same active run/session as a
              // reentrant owner and let the file-lock layer continue to fence
              // competing run/session identities.
              // 4a (PR #110): the reentrant path RENEWS. It used to return `{acquired:true,
              // reentrant:true}` without touching the lock, so `renewed_at` never advanced and the
              // clock measured *time since the FIRST write* instead of *time since the last* —
              // exactly the premise the clock-only doctrine assumed true in order to justify itself.
              // `acquireFileLock` cannot be reused here (a hook cannot recover the private
              // owner_token from a public status read, so it would steal from itself by another
              // door). `touchFileLock` compares identity — run_id AND session_id — and refuses
              // anything else with `owner_mismatch`, in which case we fall through to normal
              // acquisition rather than pretending the renewal happened.
              let result;
              if (sameSession) {
                const touched = filelock.touchFileLock(cwd, rel, { runId: r.id, sessionId });
                result = touched && touched.ok
                  ? { acquired: true, reentrant: true, renewed: true }
                  : filelock.acquireFileLock(cwd, rel, r.id, sessionId, { intent: toolName.toLowerCase() });
              } else {
                result = filelock.acquireFileLock(cwd, rel, r.id, sessionId, { intent: toolName.toLowerCase() });
              }
              if (!result.acquired) {
                const h = result.holder || {};
                const ageS = Math.round((h.age_ms || 0) / 1000);
                if (result.reason === 'guard_busy') {
                  blockMessage = `[forge-hook] Bloqueado: mutex do arquivo "${rel}" está ocupado; tente novamente.`;
                } else if (result.reason === 'holder_unmeasured') {
                  // 4b: fail-closed, NAMED, with the operator's only exit written where they read it.
                  // The lock is held by a run whose liveness could not be measured (illegible or
                  // truncated `runs/<id>.json`). No code path can convert this one — the reaper only
                  // reaches records it can read — so the way out is a human act, and it is spelled out.
                  blockMessage = `[forge-hook] Bloqueado: arquivo "${rel}" preso por run ${h.run_id || 'desconhecido'} cuja atividade NÃO pôde ser medida (registro ilegível). `
                    + `A idade sozinha não libera este lock — liveness vence o relógio. Saídas: /forge-pause ${h.run_id || '<run>'}, `
                    + `ou remova o registro ilegível .gsd/forge/runs/${h.run_id || '<run>'}.json.`;
                } else if (h.run_diagnostic === 'active-run') {
                  blockMessage = `[forge-hook] Bloqueado: arquivo "${rel}" em uso por run ${h.run_id || 'desconhecido'} (VIVA) há ${ageS}s. `
                    + `Um dono vivo nunca perde o lock para a idade. Aguarde ou execute /forge-pause ${h.run_id || ''}.`;
                } else {
                  blockMessage = `[forge-hook] Bloqueado: arquivo "${rel}" em uso por run ${h.run_id || 'desconhecido'} há ${ageS}s. Aguarde ou execute /forge-pause ${h.run_id || ''}.`;
                }
              }
            }
          } catch (error) {
            blockMessage = `[forge-hook] Bloqueado: não foi possível validar o file-lock de "${filePath}" (${error.message}). Tente novamente.`;
          }
        }
      }

      // ── Command-rewrite branch (S03/T03) ───────────────────────────────────
      // Runs only when nothing above blocked the command (guard ordering,
      // T03 truth #1: a blocked command is NEVER rewritten). B1: the lexical
      // gate (`looksLikeRunnerCommand`, pure string, zero I/O) short-circuits
      // BEFORE any fs/spawnSync/prefs/pool/resolver work — the resolver
      // module isn't even required for a non-candidate command. B2/MEM008:
      // this entire branch is wrapped so ANY exception at ANY stage
      // (tokenizer, resolver, pool acquire, emission serialization) falls
      // through with the command byte-identical, hook exit 0, no stdout
      // rewrite emission — this branch blocks NOTHING, ever (unlike the
      // guards above, which `exit(2)`). This branch NEVER emits
      // `permissionDecision` — T02 measured `updatedInput` is honored
      // without it in the headless path `forge-hook.js` runs in
      // (T02-SUMMARY Answer 1), so the permission-widening hazard (S03-PLAN
      // Notes) never arises: no chain segment is ever auto-allowed here.
      if (!blockMessage && toolName === 'Bash') {
        try {
          const cmd = toolInput.command || '';
          const rewriteMod = requireDualPath('forge-command-rewrite.js');
          if (rewriteMod && typeof rewriteMod.looksLikeRunnerCommand === 'function') {
            const fault = rewriteFaultStage();
            const isCandidate = rewriteMod.looksLikeRunnerCommand(cmd);
            // Synthetic tokenizer-stage fault (test-only, B2 proof) — thrown
            // AFTER the real (successful) gate call, simulating a tokenizer
            // failure downstream of the pure check without touching T01's
            // module. Never reachable without FORGE_REWRITE_FAULT set.
            if (fault === 'tokenizer') throw new Error('forced-fault:tokenizer');
            if (isCandidate) {
              let acquiredHandle = null;
              let resourcesMod = null;
              try {
                recordRewriteStage('resolver-require');
                resourcesMod = requireDualPath('forge-resources.js');
                if (fault === 'resolver') throw new Error('forced-fault:resolver');
                if (resourcesMod && typeof resourcesMod.acquireCommandBudget === 'function') {
                  recordRewriteStage('resolver-acquire');
                  // TTL derives from tool_input.timeout per S02's
                  // deriveSlotTtlMs contract (forge-resource-pool.js) — this
                  // branch performs zero sizing math itself (D10).
                  const contract = resourcesMod.acquireCommandBudget({
                    cwd,
                    commandTimeoutMs: toolInput.timeout,
                    session: sessionId,
                  });
                  if (contract && contract.pool && contract.pool.handle &&
                      Array.isArray(contract.pool.handle.slots) && contract.pool.handle.slots.length) {
                    acquiredHandle = contract.pool.handle;
                  }
                  if (fault === 'pool') throw new Error('forced-fault:pool');

                  if (contract && contract.enforcement === 'off') {
                    // `resources.enforcement: off` (S06/T03) — same bypass as
                    // forge-verify.js / forge-reverify.js. Releases the lease
                    // (W5) and returns WITHOUT writing the `updatedInput`
                    // stdout payload, so the executor's command passes
                    // through byte-identical. FAIL-SAFE: only the exact
                    // string `off` bypasses; any other value leaves the
                    // rewrite ON. D10: reads, never derives.
                    if (acquiredHandle) {
                      try {
                        recordRewriteStage('release-enforcement-off');
                        resourcesMod.releaseCommandBudget(acquiredHandle, { cwd });
                      } catch { /* MEM008 */ }
                    }
                    appendRewriteEvent(cwd, 'rewrite-skipped', { reason: 'intact:enforcement-off' });
                    return;
                  }

                  if (contract && contract.admit === false) {
                    // Critical pressure: admission refused — the same guard
                    // forge-verify.js / forge-reverify.js already carry. D3
                    // is LOCKED: never refuse the spawn. Skip the rewrite and
                    // let the command through byte-identical rather than hand
                    // the planner a zero-worker contract: `--maxWorkers=0` /
                    // `VITEST_MAX_FORKS=0` are FALSY to the runners, so the
                    // "cap" the rewrite would announce does not exist (full
                    // parallelism), and playwright's `--workers=0` can break
                    // the command outright. Emitting `rewrite-applied` here
                    // would be telemetry claiming control at the exact moment
                    // there is none. The reason reuses the enum member
                    // forge-resources.js owns (D8) — if a stale installed
                    // copy lacks REASON_CODES the member access throws and
                    // the inner catch still falls through intact (MEM008).
                    const refusedReason =
                      resourcesMod.REASON_CODES.INTACT_ADMISSION_REFUSED_ADVISORY;
                    if (acquiredHandle) {
                      // W5: an admit:false contract holds no slots today
                      // (acquireCommandBudget returns before the pool), but a
                      // future acquire path that does grant one must not leak
                      // its lease through this branch.
                      try {
                        recordRewriteStage('release-admission-refused');
                        resourcesMod.releaseCommandBudget(acquiredHandle, { cwd });
                      } catch { /* MEM008 */ }
                    }
                    appendRewriteEvent(cwd, 'rewrite-skipped', { reason: refusedReason });
                    return;
                  }

                  const plan = rewriteMod.planRewrite(cmd, contract, { cwd });
                  if (plan.outcome === 'rewritten') {
                    if (fault === 'emission') throw new Error('forced-fault:emission');
                    if (acquiredHandle) {
                      const cmdHash = require('crypto').createHash('sha256').update(plan.command).digest('hex');
                      try {
                        recordRewriteStage('bridge-write');
                        fs.writeFileSync(rewriteBridgePath(sessionId), JSON.stringify({
                          cmdHash,
                          grant: acquiredHandle,
                          ts: Date.now(),
                        }), 'utf8');
                      } catch { /* MEM008 — bridge write is best-effort */ }
                    }
                    appendRewriteEvent(cwd, 'rewrite-applied', {
                      runner: plan.runner,
                      workers: contract.workers,
                      heapMb: contract.heapMb,
                    });
                    // Single-stdout invariant: this is the ONLY stdout write
                    // of the pre invocation on this path. No
                    // permissionDecision field (see comment above the
                    // branch).
                    process.stdout.write(JSON.stringify({
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        updatedInput: { command: plan.command },
                      },
                    }));
                    return;
                  }
                  // outcome === 'intact': release any lease taken above
                  // immediately (W5 — non-error intact path).
                  if (acquiredHandle) {
                    try {
                      recordRewriteStage('release-intact');
                      resourcesMod.releaseCommandBudget(acquiredHandle, { cwd });
                    } catch { /* MEM008 */ }
                  }
                  appendRewriteEvent(cwd, 'rewrite-skipped', { reason: plan.reason });
                }
              } catch (innerErr) {
                // W5: release-on-error — a lease acquired above MUST be
                // released here, BEFORE falling through with the command
                // intact. Never re-throw; the outer catch would still
                // degrade safely, but releasing here (not there) is what
                // the leaked-lease test asserts against.
                if (acquiredHandle && resourcesMod && typeof resourcesMod.releaseCommandBudget === 'function') {
                  try {
                    recordRewriteStage('release-error');
                    resourcesMod.releaseCommandBudget(acquiredHandle, { cwd });
                  } catch { /* MEM008 */ }
                }
                // Fall through — command proceeds byte-identical, no stdout
                // rewrite emission (B2).
              }
            }
          }
        } catch { /* MEM008 — top-level guard: command proceeds byte-identical */ }
      }

      if (blockMessage) {
        process.stderr.write(blockMessage + '\n');
        process.exit(2);
      }
    }

    // ── PostToolUse: evidence capture (Bash/Write/Edit only) ─────────────────
    // S01/T03: file name is owned by forge-evidence-path.js's composite key
    // (milestone~slice~unit), built from the three axes resolveUnitContext
    // (S01/T02) now returns. `evidencePath` is the same lazy/tolerant
    // require used by every sibling module in this file — module missing →
    // this branch degrades to the legacy bare/adhoc name and NEVER aborts
    // the tool call (MEM008).
    //
    // S01/T06: the OWNER is resolved BEFORE the unit — never the raw cwd.
    // Without this order the branch below can `mkdirSync` a fresh `.gsd/` at
    // whatever directory the shell happened to be anchored in (the SVN/protected-wc
    // orphans this task closes). When no owner resolves, `mkdirSync` is
    // UNREACHABLE: the whole branch returns instead — never "create one here".
    if (phase === 'post' && (toolName === 'Bash' || toolName === 'Write' || toolName === 'Edit')) {
      try {
        const mode = readEvidenceMode(cwd);
        // No owner resolvable → skip entirely. `mkdirSync` below is UNREACHABLE
        // in that case, not merely unlikely — never "create one here" (a bare
        // `return` here would also skip the unrelated phase==='post' blocks
        // below, e.g. the context monitor, so the guard is an `if`, not a
        // short-circuit return).
        const ownerDir = mode !== 'disabled' ? resolveOwnerDir(cwd, sessionId) : null;
        if (mode !== 'disabled' && ownerDir) {
          const ctx = resolveUnitContext(ownerDir, sessionId);
          const evidenceDir  = path.join(ownerDir, '.gsd', 'forge');
          const fileSlug = evidencePath && typeof evidencePath.buildEvidenceFileName === 'function'
            ? evidencePath.buildEvidenceFileName({ milestone: ctx.milestone, slice: ctx.slice, unit: ctx.unit })
            : (ctx.runId
                ? `evidence-${sanitizeRunId(ctx.runId)}-${ctx.unitId}.jsonl`
                : `evidence-${ctx.unitId}.jsonl`);
          const evidenceFile = path.join(evidenceDir, fileSlug);

          const toolResponse = data.tool_response || {};
          const line = {
            ts          : Date.now(),
            tool        : toolName,
            cmd         : truncate(toolInput.command || '', 200),
            file        : toolInput.file_path || null,
            ok          : toolResponse.success !== false && toolResponse.interrupted !== true,
            interrupted : toolResponse.interrupted === true,
          };

          let serialized = JSON.stringify(line);
          if (Buffer.byteLength(serialized, 'utf8') > 512) {
            line.cmd = truncate(line.cmd, 80);
            line.file = truncate(line.file || '', 200) || null;
            serialized = JSON.stringify(line);
            if (Buffer.byteLength(serialized, 'utf8') > 512) {
              line.cmd = '[truncated]';
              serialized = JSON.stringify(line);
            }
          }

          loadCoreModule('forge-owner-transport-window.js').appendHookEvidence(ownerDir, fileSlug, serialized);
        }
      } catch { /* silent-fail — hook must never crash Claude Code (MEM008) */ }
    }

    // ── PostToolUse: release the command-rewrite bridge (S03/T03, W5) ──────
    // If a Pre invocation rewrote this command it left a bridge keyed by
    // session_id with the sha256 of the REWRITTEN command. Match here means
    // Claude actually ran the rewritten command (releasing the lease it
    // consumed). A mismatch — or no bridge at all — means either this isn't
    // a rewrite candidate, or Claude ignored the rewrite (T02 Q3 case): left
    // untouched for TTL reap, never counted as a release success.
    if (phase === 'post' && toolName === 'Bash') {
      try {
        const bridgePath = rewriteBridgePath(sessionId);
        const bridgeRaw = fs.readFileSync(bridgePath, 'utf8');
        const bridge = JSON.parse(bridgeRaw);
        const executedHash = require('crypto').createHash('sha256').update(toolInput.command || '').digest('hex');
        if (bridge && bridge.cmdHash === executedHash) {
          const resourcesMod = requireDualPath('forge-resources.js');
          if (resourcesMod && typeof resourcesMod.releaseCommandBudget === 'function') {
            resourcesMod.releaseCommandBudget(bridge.grant, { cwd });
          }
          try { fs.unlinkSync(bridgePath); } catch { /* MEM008 */ }
        }
        // Mismatch: leave the bridge in place for TTL reap — do not delete,
        // do not release (the rewritten command never actually ran).
      } catch { /* no bridge, unreadable, or release failure — MEM008 no-op */ }
    }

    // ── PostToolUse: proactive context monitor (writes additionalContext, never blocks) ──
    // Complements (does not replace) the PostCompact reactive recovery.
    if (phase === 'post') {
      try {
        if (ctxMonitor && sessionId) {
          const prefs = ctxMonitor.readContextMonitorPrefs(cwd);
          if (prefs.enabled) {
            const bridgeFile = path.join(os.tmpdir(), `forge-ctx-${sessionId}.json`);
            let bridge = null;
            try { bridge = JSON.parse(fs.readFileSync(bridgeFile, 'utf8')); } catch {}
            if (bridge && !ctxMonitor.isStale(bridge.ts)) {
              const severity = ctxMonitor.severityFor(bridge.context_pct_remaining, prefs.thresholds);
              const debounceFile = path.join(os.tmpdir(), `forge-ctx-debounce-${sanitizeRunId(sessionId)}.json`);
              let dstate = {};
              try { dstate = JSON.parse(fs.readFileSync(debounceFile, 'utf8')); } catch {}
              const decision = ctxMonitor.shouldInject(severity, dstate);
              try { fs.writeFileSync(debounceFile, JSON.stringify(decision.nextState), 'utf8'); } catch {}
              if (decision.inject) {
                process.stdout.write(JSON.stringify({
                  hookSpecificOutput: {
                    hookEventName: 'PostToolUse',
                    additionalContext: ctxMonitor.buildAdditionalContext(severity, prefs.thresholds),
                  },
                }));
              }
            }
          }
        }
      } catch { /* silent-fail — context monitor never aborts a tool call (MEM008) */ }
    }

    // ── PostToolUse: usage poll (token-auth sessions only) ───────────────────
    // Under ANTHROPIC_AUTH_TOKEN, Claude Code omits rate_limits, so the
    // statusline's 5h/weekly bars and forge-auto's exhaustion handoff go blind.
    // forge-usage-poll.js reads the unified-* headers and writes the bridge the
    // statusline (display fallback) and forge-auto (handoff) consume. Detached +
    // self-throttling (adaptive cadence); a coarse 90s mtime floor here keeps
    // rapid tool calls from spawning node needlessly. Best-effort (MEM008).
    if (phase === 'post' && sessionId && process.env.ANTHROPIC_AUTH_TOKEN) {
      try {
        const bridge = path.join(os.tmpdir(), `forge-ratelimit-${sessionId}.json`);
        let fresh = false;
        try { fresh = (Date.now() - fs.statSync(bridge).mtimeMs) < 90000; } catch {}
        if (!fresh) {
          let poller = path.join(__dirname, 'scripts', 'forge-usage-poll.js');
          if (!fs.existsSync(poller)) poller = path.join(__dirname, 'forge-usage-poll.js');
          if (fs.existsSync(poller)) {
            const child = require('child_process').spawn(
              process.execPath, [poller, '--session', sessionId],
              { detached: true, stdio: 'ignore' });
            child.unref();
          }
        }
      } catch { /* never block a tool call (MEM008) */ }
    }

    // Only track Agent tool dispatches (from here on)
    if (toolName !== 'Agent') return;

    const description  = toolInput.description  || '(sem descrição)';
    const subagentType = toolInput.subagent_type || 'general-purpose';
    const now          = Date.now();

    const liveFile = path.join(os.tmpdir(), `forge-live-${sessionId || 'unknown'}.json`);

    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(liveFile, 'utf8')); } catch {}

    let state;
    if (phase === 'pre') {
      state = {
        status       : 'dispatching',
        description,
        subagent_type: subagentType,
        started_at   : now,
        completed_at : null,
        duration_ms  : null,
        count        : existing.count || 0,
      };
    } else {
      const startedAt = existing.started_at || now;
      state = {
        status       : 'done',
        description,
        subagent_type: subagentType,
        started_at   : startedAt,
        completed_at : now,
        duration_ms  : now - startedAt,
        count        : (existing.count || 0) + 1,
      };
    }

    fs.writeFileSync(liveFile, JSON.stringify(state), 'utf8');
  } catch {
    // Never crash — hooks must exit cleanly
  }
});
