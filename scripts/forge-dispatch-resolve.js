#!/usr/bin/env node
/**
 * forge-dispatch-resolve.js
 *
 * Shared dispatch resolver.  It folds the canonical bash wiring into one pure
 * call while deliberately delegating routing, model aliases, prefs parsing,
 * and legacy tier chains to their owning modules.
 *
 * Contract JSON (default and --json) is one line.  The first eleven keys are
 * stable and ordered: engine, model, alias, tier, domain, route_source,
 * chain, chain_len, reason, effort, effort_reason.  The remaining fields are
 * additive dispatch sidecar data.  CLI flags: --unit-type, --plan, --unit-id,
 * --milestone, --roadmap, --domain, --cwd, --json, and
 * --effort-<unit-type> <effort>.
 * Unexpected CLI failures degrade to a valid legacy-shaped contract and exit 0.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { resolveRoute, readRoutingConfig } = require('./forge-routing.js');

function routingPresent(cwd) {
  try {
    const cfg = readRoutingConfig(cwd);
    return cfg.present === true && cfg.ok === true;
  } catch {
    return false;
  }
}
const { modelToAlias, modelFamily } = require('./forge-model-alias.js');
const { readPrefsCached } = require('./forge-prefs.js');
const { resolveWorkerCeiling } = require('./forge-worker-timeout');
const { readTierChain } = require('./forge-tier-chain.js');
// Imported, not re-typed: forge-must-haves.js reads the same `domain:` key from
// the same frontmatter, and a second copy of the strip rule is how the two
// readers drift apart. Requires whitespace before the `#`, which is what
// separates a comment from a `#` inside the value.
const { stripInlineComment } = require('./forge-must-haves.js');
const { resolveWorkerIdentity, resolveWorker, RuntimeContractError } = require('./forge-runtime.js');
const { evaluateDispatchGuard } = require('./forge-dispatch-guard.js');
const modelPolicy = require('./forge-model-policy.js');
const { digest } = require('./forge-code-roots');

// Bind relative resolver inputs once to the declared owner, never to a later caller's CWD.
function absoluteResolutionOptions(options) {
  const cwd = path.resolve(options.cwd || process.cwd());
  return { ...options, cwd,
    planPath: options.planPath ? path.resolve(cwd, options.planPath) : options.planPath,
    roadmapPath: options.roadmapPath ? path.resolve(cwd, options.roadmapPath) : options.roadmapPath };
}

// Observations, not authority. A recovery host must authenticate an independently
// retained historical observation before comparing these bytes with the present.
function resolutionInputs(options, identity = options) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const files = new Set();
  // Conservative source closure: include runtime modules, including optional
  // resolution dependencies. Do not parse require() from comments or fixtures.
  for (const name of fs.readdirSync(__dirname)) {
    if (/\.(js|json)$/.test(name) && !name.endsWith('.test.js')) files.add(path.join(__dirname, name));
  }
  for (const layer of require('./forge-prefs').preferenceLayerDescriptors(cwd)) {
    for (const file of [...layer.jsoncCandidates, ...layer.mdFiles, ...layer.legacyMdFiles, layer.legacyJsoncPath].filter(Boolean)) files.add(path.resolve(file));
  }
  for (const file of [options.planPath, options.roadmapPath, identity.planPath, identity.roadmapPath,
    defaultRoadmapPath(identity.milestoneId, cwd)].filter(Boolean)) files.add(path.resolve(cwd, file));
  return [...files].sort().map(file => {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('resolver-source-not-regular');
      return { path: file, physical_path: fs.realpathSync.native(file), sha256: digest(fs.readFileSync(file)) };
    } catch (error) { if (error.code === 'ENOENT') return { path: file, physical_path: null, sha256: null }; throw error; }
  });
}
function resolutionContext(options) {
  options = absoluteResolutionOptions(options);
  return { unit_type: options.unitType || null, milestone_id: options.milestoneId || null,
    unit_id: options.unitId || null, owner: path.resolve(options.cwd || process.cwd()),
    plan: options.planPath ? path.resolve(options.planPath) : null,
    roadmap: options.roadmapPath ? path.resolve(options.roadmapPath) : defaultRoadmapPath(options.milestoneId, options.cwd || process.cwd()) };
}
function resolutionOptions(options) {
  options = absoluteResolutionOptions(options);
  // Persist only inputs consumed by this resolver. Platform is deliberately
  // irrelevant to routing; unknown caller fields may contain private data.
  const keys = ['unitType', 'cwd', 'planPath', 'roadmapPath', 'milestoneId', 'unitId', 'domain', 'effortMap',
    'hostRuntime', 'host_runtime', 'workerEngine', 'worker_engine', 'workerMode', 'worker_mode',
    'sidecarDeclared', 'sidecar_declared', 'sidecar', 'scope', 'phase'];
  return JSON.parse(JSON.stringify(Object.fromEntries(keys.filter(key => options[key] !== undefined).map(key => [key, options[key]]))));
}
function resolutionPolicy(route) {
  return Object.fromEntries(['tier', 'domain', 'chain', 'reason', 'effort', 'effort_reason', 'model', 'engine', 'host_runtime',
    'worker_mode', 'resolved_worker_engine', 'policy_version', 'prefs_ok'].map(key => [key, route[key] ?? null]));
}
function assertMilestoneContext(request) {
  if (!request.milestoneId || request.scope === 'standalone-task') return;
  const route = request.route, context = route?.resolution_context;
  const options = route?.resolution_options;
  const expected = resolutionContext({ unitType: request.unitType, milestoneId: request.milestoneId,
    unitId: request.taskId || request.sliceId || request.milestoneId, cwd: request.contextRoot || request.cwd,
    planPath: request.planFile, roadmapPath: request.roadmapFile });
  const refuse = () => { throw Object.assign(new Error('milestone-resolver-context-required'), { code: 'milestone-resolver-context-required', provider_called: false }); };
  if (!context || !options || digest(context) !== digest(expected) || digest(resolutionContext(options)) !== digest(expected)) refuse();
  const actual = resolveDispatch(options);
  if (digest(actual.resolution_sources) !== digest(route.resolution_sources)
      || actual.tier !== route.tier || actual.effort !== route.effort || digest(actual.chain) !== digest(route.chain)
      || !actual.chain.some(member => member.id === (route.model_resolved || route.model))) refuse();
}

const TIER_DEFAULTS = {
  'memory-extract': 'light',
  'complete-slice': 'light',
  'complete-milestone': 'light',
  'research-milestone': 'standard',
  'research-slice': 'standard',
  'discuss-milestone': 'standard',
  'discuss-slice': 'standard',
  'execute-task': 'standard',
  // review-fix is a surgical, already-scoped edit. review-challenger and
  // review-advocate deliberately stay out: review.*_model owns them (two
  // sources would recreate audit B). plan-check remains deferred until wired.
  'review-fix': 'standard',
  'estimate-milestone': 'max',
  'plan-milestone': 'max',
  'plan-slice': 'heavy',
};

const EFFORT_DEFAULTS = {
  'estimate-milestone': 'medium',
  'plan-milestone': 'medium',
  'plan-slice': 'medium',
  'discuss-milestone': 'medium',
  'discuss-slice': 'medium',
  'research-milestone': 'medium',
  'research-slice': 'medium',
  // forge-executor's real Claude agent frontmatter is medium. Keeping the
  // implicit route aligned makes the default executable; explicit prefs,
  // frontmatter and CLI overrides still win and mismatches refuse by name.
  'execute-task': 'medium',
  'review-fix': 'medium',
  'complete-slice': 'low',
  'complete-milestone': 'low',
  'memory-extract': 'low',
};

const EFFORT_RANK = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };

function text(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

// Explicit engine preferences and model routing are independent configuration
// axes.  Preserve both inputs and diagnose a contradiction instead of changing
// the model family to make the configuration look executable.
function detectConfigConflicts(input) {
  const value = input || {};
  const configured = text(value.configuredEngine).toLowerCase();
  const model = text(value.model);
  if (!configured || !model) return [];
  const configuredDispatch = configured === 'codex' || configured === 'gpt'
    ? 'codex'
    : configured === 'claude' ? 'claude' : dispatchEngineFor(configured);
  const family = modelFamily(model);
  if (!family) return [];
  const modelDispatch = dispatchEngineFor(family);
  if (configuredDispatch === modelDispatch) return [];
  return [{
    code: 'configured-engine-model-family-conflict',
    source: text(value.source) || 'configuration',
    configured_engine: configuredDispatch,
    model,
    model_family: family,
    model_engine: modelDispatch,
  }];
}

function firstFrontmatter(raw) {
  const match = String(raw || '').match(/^---[\s\S]*?---/);
  return match ? match[0] : '';
}

function frontmatterValue(block, pattern) {
  const match = block.match(pattern);
  return match && match[1] ? match[1].trim() : '';
}

// The five requested fields use the same regex shapes as the bash snippet.
// `slice` is also read solely to reproduce its ROADMAP domain lookup fallback.
function readPlanFrontmatter(planPath) {
  const empty = { tier: '', tag: '', domain: '', effort: '', worker: '', slice: '' };
  if (!planPath) return empty;
  let block = '';
  try {
    block = firstFrontmatter(fs.readFileSync(planPath, 'utf8'));
  } catch {
    return empty;
  }
  if (!block) return empty;
  // Canonical (skills/forge-auto/SKILL.md § Engine Resolution) lowercases the
  // frontmatter worker value before comparing; mirror it so `worker: Codex`
  // is honoured rather than falling through to claude.
  const worker = frontmatterValue(block, /^worker:[ \t]*(\S+)/m).toLowerCase();
  // Every value on this line-up is compared against an enum or used as a
  // lookup key downstream, so an inline YAML comment left in the value makes
  // the comparison fail SILENTLY: `tier: heavy  # refactor` resolved to an
  // unknown tier, produced an empty model chain, and the dispatch fell back
  // to the agent frontmatter model with no warning. Strip comments from all
  // of them, not just the one a second module happens to parse.
  return {
    tier: stripInlineComment(frontmatterValue(block, /^tier:\s*(.+)$/m)).trim(),
    tag: stripInlineComment(frontmatterValue(block, /^tag:\s*(.+)$/m)).trim(),
    domain: stripInlineComment(frontmatterValue(block, /^domain:[ \t]*(.+)$/m)).trim(),
    effort: stripInlineComment(frontmatterValue(block, /^effort:\s*(.+)$/m)).trim(),
    worker: worker === 'claude' || worker === 'codex' ? worker : '',
    slice: stripInlineComment(frontmatterValue(block, /^slice:\s*(.+)$/m)).trim(),
  };
}

function defaultRoadmapPath(milestoneId, cwd) {
  const id = text(milestoneId);
  return id ? path.join(cwd, '.gsd', 'milestones', id, `${id}-ROADMAP.md`) : null;
}

function roadmapDomain(roadmapPath, key) {
  if (!roadmapPath || !key) return '';
  try {
    const line = fs.readFileSync(roadmapPath, 'utf8').split(/\r?\n/).find((item) =>
      new RegExp(`\\b${key}\\b`).test(item) && /domain:[A-Za-z0-9_-]+/.test(item));
    const match = line && line.match(/domain:([A-Za-z0-9_-]+)/);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function hasHighRisk(roadmapPath, unitId) {
  if (!roadmapPath || !unitId) return false;
  try {
    return new RegExp(`${unitId}.*risk:\\s*high`).test(fs.readFileSync(roadmapPath, 'utf8'));
  } catch {
    return false;
  }
}

// workers_timeout is the per-attempt safety ceiling: the tier ceiling unless an
// explicit workers.timeout overrides it (the inherited 300 is ignored with a
// warning). `tier` is the final resolved tier (frontmatter, docs tag, risk).
function normalizeWorkers(prefs, unitType, tier) {
  const workers = prefs && prefs.workers && typeof prefs.workers === 'object' ? prefs.workers : {};
  // Canonical WORKERS_ENGINE lowercases before the codex/claude comparison.
  const requested = text(workers[unitType]).toLowerCase();
  const workersEngine = requested === 'codex' || requested === 'claude' ? requested : 'claude';
  const ceiling = resolveWorkerCeiling({ tier, explicit: workers.timeout });
  return {
    workers_engine: workersEngine,
    workers_timeout: ceiling.seconds,
    workers_timeout_source: ceiling.source,
    workers_timeout_warning: ceiling.warning
      ? { code: ceiling.warning.code, message: ceiling.warning.message } : null,
    codex_model: typeof workers.codex_model === 'string' ? workers.codex_model : '',
  };
}

// dispatch_engine is the DISPATCH normalization of the resolved model family,
// distinct from `engine` (FAMILY, via modelFamily). It is the canonical trigger
// the orchestrator tests `== "codex"`. Map: gpt→codex, gemini→agy, everything
// else (claude / unknown family / null / '') → claude. Additive: never mutates
// `engine` or `chain[].engine` (readers depend on those staying family).
function dispatchEngineFor(family) {
  const f = text(family).toLowerCase();
  if (f === 'gpt' || f === 'codex') return 'codex';
  if (f === 'gemini') return 'agy';
  return 'claude';
}

// Thinking guard (single source — skills read the emitted thinking_header).
// The rules live in forge-model-policy.js: Fable always adaptive, Opus 5
// adaptive at xhigh/max, Sonnet 5.5 adaptive (its documented default), and the
// literal legacy prefixes for ids without an entry. Empty string means "no
// override — honor the phase's thinking: pref". Kept as an exported wrapper.
function thinkingHeaderFor(model, effort) {
  return modelPolicy.thinkingHeader({ model: text(model), effort }).header;
}

function uniqueDiagnostics(list) {
  const seen = new Set();
  return list.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The phase thinking pref that applies to the resolved Claude model, read raw:
// a value outside the pref enum (for example the API-only `between_tools`) is
// operator intent that must be diagnosed, not dropped.
function requestedThinking(prefs, model) {
  const key = modelPolicy.thinkingPrefKey(model);
  const thinking = prefs && prefs.thinking && typeof prefs.thinking === 'object' ? prefs.thinking : {};
  if (!key || !Object.prototype.hasOwnProperty.call(thinking, key)) return null;
  const value = text(thinking[key]).toLowerCase();
  return value || null;
}

// Explicit incompatible thinking refuses before inference. Only Claude workers
// consume the thinking pref; the transport is the CLI sidecar or the native tool.
function thinkingRefusal(runtime, model, effort, thinkingRequested) {
  if (!thinkingRequested || runtime.resolved_worker_engine !== 'claude') return null;
  const transport = runtime.worker_mode === 'native' ? 'claude-native' : 'claude-cli';
  const verdict = modelPolicy.evaluateThinking({ model, effort, mode: thinkingRequested, transport });
  if (verdict.ok) return null;
  return {
    code: verdict.reason_code,
    diagnostics: verdict.diagnostics,
    hint: `Thinking ${thinkingRequested} solicitado para ${model || '(sem modelo)'} não pode ser entregue `
      + `(worker ${runtime.resolved_worker_engine}/${runtime.worker_mode}, host ${runtime.host_runtime}, `
      + `transporte ${transport}, camada model-policy). Ajuste thinking nas prefs; nenhum parâmetro foi prometido e nenhum modelo foi substituído.`,
  };
}

// The sidecar needs the concrete routed Codex model, while legacy workers
// continue to provide the flat codex_model fallback when no Codex chain leads.
function sidecarModelFor(dispatchEngine, chain, codexModel) {
  const first = Array.isArray(chain) ? chain[0] : null;
  if (dispatchEngine === 'codex' && first && first.id) return first.id;
  return codexModel || '';
}

// The dispatch resolver retains its legacy model/routing contract, but also
// projects the host/worker axes introduced by forge-runtime.  Accept both the
// library's camelCase convention and the wire-format snake_case names: this
// keeps direct JSON callers from needing a second adapter.
function runtimeInput(opts, camel, snake) {
  if (Object.prototype.hasOwnProperty.call(opts, camel)) return { provided: true, value: opts[camel] };
  if (Object.prototype.hasOwnProperty.call(opts, snake)) return { provided: true, value: opts[snake] };
  return { provided: false, value: undefined };
}

function runtimeFields(opts, dispatchEngine) {
  const o = opts || {};
  const hostRuntime = runtimeInput(o, 'hostRuntime', 'host_runtime');
  const workerEngine = runtimeInput(o, 'workerEngine', 'worker_engine');
  const workerMode = runtimeInput(o, 'workerMode', 'worker_mode');
  const sidecarDeclared = runtimeInput(o, 'sidecarDeclared', 'sidecar_declared');
  const input = {
    host_runtime: hostRuntime.value,
    worker_engine: workerEngine.value,
    worker_mode: workerMode.value,
    sidecar_declared: sidecarDeclared.value,
    sidecar: o.sidecar,
  };
  try {
    // An explicit mode is caller policy and must reach the canonical validator
    // untouched. With no mode, the adapter owns the projection from the
    // already-resolved route: fill a missing worker axis, compare concrete
    // identities through forge-runtime's seam, and declare only cross-host
    // sidecars that were selected by that route.
    if (!workerMode.provided) {
      if (!workerEngine.provided) input.worker_engine = dispatchEngine;
      const identity = resolveWorkerIdentity(input);
      input.worker_mode = identity.host_runtime === identity.resolved_engine ? 'native' : 'sidecar';
      if (input.worker_mode === 'sidecar') input.sidecar_declared = true;
    }
    const worker = resolveWorker(input);
    return {
      runtime_protocol_version: worker.protocol_version,
      host_runtime: worker.host_runtime,
      worker_engine: worker.worker_engine,
      worker_mode: worker.worker_mode,
      resolved_worker_engine: worker.resolved_engine,
      sidecar_declared: worker.sidecar_declared,
      worker_reason_code: worker.reason_code,
      dispatch_allowed: true,
      dispatch_reason_code: '',
    };
  } catch (error) {
    // Invalid runtime input must be visible to the caller as a deterministic
    // pre-dispatch refusal. Do not turn it into a Claude fallback: that would
    // violate the native-host and recursion guarantees of the core contract.
    const code = error instanceof RuntimeContractError || error.code ? error.code : 'invalid-runtime-contract';
    return {
      runtime_protocol_version: '',
      host_runtime: text(input.host_runtime).toLowerCase(),
      worker_engine: text(input.worker_engine).toLowerCase(),
      worker_mode: text(input.worker_mode).toLowerCase(),
      resolved_worker_engine: '',
      sidecar_declared: input.sidecar === true || input.sidecar_declared === true,
      worker_reason_code: code,
      dispatch_allowed: false,
      dispatch_reason_code: code,
    };
  }
}

// Runtime validation owns representability; the frozen guard owns posture.
// Keeping this as a separate step prevents a posture result from laundering a
// canonical forge-runtime error into a different guard diagnostic.  Posture is
// a total function of the runtime identity: no environment is consulted here or
// in the guard, so the same leg yields the same verdict in every shell.
function composeRuntimePosture(runtime, unitType, delivery = {}) {
  if (!runtime || runtime.dispatch_allowed !== true) {
    const reasonCode = runtime && runtime.dispatch_reason_code
      ? runtime.dispatch_reason_code
      : 'invalid-runtime-contract';
    return {
      ...(runtime || {}),
      dispatch_allowed: false,
      dispatch_reason_code: reasonCode,
      dispatch_hint: `Corrija o contrato runtime antes do dispatch (${reasonCode}); nenhum worker alternativo foi selecionado.`,
      dispatch_posture: null,
      dispatch_decision: 'error',
    };
  }

  const guard = evaluateDispatchGuard({
    host_runtime: runtime.host_runtime,
    worker_engine: runtime.worker_engine,
    worker_mode: runtime.worker_mode,
    unit_type: unitType,
    scope: delivery.scope,
    phase: delivery.phase,
  });
  return {
    ...runtime,
    dispatch_allowed: guard.dispatch_allowed,
    dispatch_reason_code: guard.reason_code,
    dispatch_hint: guard.hint,
    dispatch_posture: guard.posture,
    dispatch_decision: guard.decision,
    ...(guard.artifact_admission ? { artifact_admission: guard.artifact_admission } : {}),
  };
}

function resolveDispatch(opts, environment) {
  const o = absoluteResolutionOptions(opts || {});
  const unitType = text(o.unitType);
  const cwd = o.cwd || process.cwd();
  const plan = unitType === 'execute-task' ? readPlanFrontmatter(o.planPath) : readPlanFrontmatter(null);
  const roadmapPath = o.roadmapPath || defaultRoadmapPath(o.milestoneId, cwd);

  let tier = TIER_DEFAULTS[unitType] || 'standard';
  let reason = `unit-type:${unitType}`;
  if (unitType === 'execute-task' && plan.tier) {
    tier = plan.tier;
    reason = `frontmatter-override:${plan.tier}`;
  } else if (unitType === 'execute-task' && plan.tag === 'docs') {
    tier = 'light';
    reason = 'frontmatter-tag:docs';
  }
  if (unitType === 'plan-slice' && hasHighRisk(roadmapPath, o.unitId)) {
    tier = 'max';
    reason = 'risk-escalation:high';
  }

  const domainKey = unitType === 'execute-task' ? plan.slice : o.unitId;
  // Explicit caller/CLI domain (opts.domain / --domain) sits BELOW the plan
  // frontmatter (canonical precedence, shared/forge-dispatch.md § Domain metadata)
  // and ABOVE the ROADMAP grep. Additive: no existing caller passes `domain`,
  // so the frontmatter → roadmap → 'default' chain is unchanged when omitted.
  // It exists so callers with no plan/roadmap on disk (e.g. forge-phases.js,
  // the live resolution table) can still project a specific domain.
  const requestedDomain = (unitType === 'execute-task' && plan.domain) ||
    text(o.domain) || roadmapDomain(roadmapPath, domainKey) || 'default';
  const route = resolveRoute({
    unitType,
    tier,
    domain: requestedDomain,
    frontmatterTier: plan.tier || null,
    frontmatterWorker: plan.worker || null,
    cwd,
  });
  // The routing result is authoritative. Delivery support is evaluated by the
  // runtime guard after selection; a missing contract must never rewrite GPT
  // to Claude (or the reverse).
  const chain = Array.isArray(route.chain) ? route.chain : [];
  const prefsResult = readPrefsCached(cwd);
  const prefs = prefsResult && prefsResult.prefs ? prefsResult.prefs : {};
  const workers = normalizeWorkers(prefs, unitType, tier);
  const workersExplicit = Boolean(prefs.workers && typeof prefs.workers === 'object'
    && Object.prototype.hasOwnProperty.call(prefs.workers, unitType));
  const routingBacked = route.source === 'routing' || /(?:^|; )routing-(?:hit|default)(?:;|$)/.test(route.reason || '');
  const model = chain[0] && chain[0].id ? chain[0].id : '';

  let engine;
  let engineReason;
  if (routingBacked || (route.source === 'frontmatter' && Boolean(plan.worker))) {
    engine = chain[0] && chain[0].engine ? chain[0].engine : 'claude';
    engineReason = `route:${route.source}:${engine}`;
  } else if (plan.worker) {
    engine = plan.worker;
    engineReason = `frontmatter-worker:${plan.worker}`;
  } else if (workers.workers_engine !== 'claude') {
    engine = workers.workers_engine;
    engineReason = `workers.${unitType}:${engine}`;
  } else if (workersExplicit) {
    engine = 'claude';
    engineReason = `workers.${unitType}:claude`;
  } else if (!workersExplicit && chain[0] && chain[0].engine && chain[0].engine !== 'claude') {
    // tier_models is also allowed to carry a cross-provider model.  Treating
    // every non-routable phase as Claude here made a GPT-only tier catalogue
    // lie in the live phase matrix and could hand a GPT model id to a Claude
    // dispatch.  The model-family classifier in forge-routing owns this value.
    engine = chain[0].engine;
    engineReason = `tier-model-family:${engine}`;
  } else {
    engine = 'claude';
    engineReason = 'default:claude';
  }

  // Merged, never either-or. The CLI ALWAYS supplies an effortMap object (parseArgs
  // seeds `{}` and only fills the keys `--effort-<unit>` named), and `{}` is truthy —
  // so a ternary here made prefs.effort unreachable from every CLI caller, which is
  // every real caller: forge-auto/forge-next/forge-task invoke the resolver with no
  // --effort-* flag at all. The `effort` block of a user's prefs was silently inert,
  // always falling through to EFFORT_DEFAULTS. Merging keeps the flag an override of
  // the pref (its documented role) while restoring the pref as the base.
  const effortMap = { ...(prefs.effort || {}), ...(o.effortMap && typeof o.effortMap === 'object' ? o.effortMap : {}) };
  const optionEffort = Boolean(o.effortMap && typeof o.effortMap === 'object'
    && Object.prototype.hasOwnProperty.call(o.effortMap, unitType));
  const prefsEffort = Boolean(prefs.effort && typeof prefs.effort === 'object'
    && Object.prototype.hasOwnProperty.call(prefs.effort, unitType));
  let effort = effortMap[unitType] !== undefined ? effortMap[unitType] : (EFFORT_DEFAULTS[unitType] || 'low');
  let effortReason = optionEffort
    ? `argument-effort:${unitType}`
    : prefsEffort ? `prefs.effort:${unitType}` : `unit-type:${unitType}`;
  if (!optionEffort && unitType === 'execute-task' && plan.effort) {
    effort = plan.effort;
    effortReason = `frontmatter-effort:${plan.effort}`;
  }
  if (!optionEffort && unitType === 'plan-slice' && reason === 'risk-escalation:high') {
    effort = 'max';
    effortReason = 'risk-escalation:high';
  }
  effort = text(effort);
  if (!Object.prototype.hasOwnProperty.call(EFFORT_RANK, effort)) {
    // Telemetry must not lie: without this annotation, effort_reason kept
    // saying `frontmatter-effort:<invalid>` while the value silently became
    // medium — a reader would believe the frontmatter was honoured.
    effortReason += `|invalid-effort-defaulted:${effort || '(empty)'}`;
    effort = 'medium';
  }
  // The per-model cap is owned by forge-model-policy.js (versioned entries plus
  // the literal legacy rule for ids without an entry). The model never changes.
  const effortRequested = effort;
  const effortPolicy = modelPolicy.applyEffortPolicy({ model, effort });
  if (effortPolicy.clamped) {
    effort = effortPolicy.effort;
    effortReason += '|clamped:model-cap';
  }
  const headerPolicy = modelPolicy.thinkingHeader({ model, effort });
  const thinkingRequested = requestedThinking(prefs, model);

  const alias = modelToAlias(model).alias;
  // modelFamily is the canonical family classifier; its invocation here keeps
  // this orchestration layer aligned with alias/routing model semantics.
  const family = modelFamily(model);
  if (family === null && route.source === 'routing' && !chain[0]) engine = 'claude';
  // Resolve this after routing/model-family work. The result is deliberately
  // additive: legacy engine/dispatch_engine/chain retain their 3.1.4 meaning.
  const dispatchEngine = dispatchEngineFor(engine);
  const runtime = composeRuntimePosture(runtimeFields(o, dispatchEngine), unitType, o);
  // A routing/frontmatter route outranks the legacy workers preference. Only
  // compare the model with an engine preference that actually won precedence.
  const configuredEngine = plan.worker || (!routingBacked && workersExplicit ? workers.workers_engine : '');
  const configConflicts = detectConfigConflicts({
    configuredEngine,
    model,
    source: plan.worker ? 'frontmatter.worker' : `workers.${unitType}`,
  });
  // An effort the documented entry does not list (Sonnet 4.6 + xhigh) is
  // refused before inference: neither clamped silently nor promised.
  const effortVerdict = effortPolicy.unsupported && runtime.dispatch_allowed === true && configConflicts.length === 0
    ? {
      code: 'effort-unsupported-by-model',
      diagnostics: [],
      hint: `Effort ${effortRequested} (${effortReason}) não é documentado para ${model} `
        + `(worker ${runtime.resolved_worker_engine}/${runtime.worker_mode}, host ${runtime.host_runtime}, camada model-policy). `
        + 'Ajuste o effort configurado; nenhum valor foi rebaixado e nenhum modelo foi substituído.',
    } : null;
  const thinkingVerdict = effortVerdict || (runtime.dispatch_allowed === true && configConflicts.length === 0
    ? thinkingRefusal(runtime, model, effort, thinkingRequested) : null);
  const policyDiagnostics = uniqueDiagnostics([
    ...effortPolicy.diagnostics, ...headerPolicy.diagnostics,
    ...(thinkingVerdict ? thinkingVerdict.diagnostics : []),
  ]);
  let resolvedRuntime = runtime;
  if (configConflicts.length !== 0) {
    resolvedRuntime = {
      ...runtime,
      dispatch_allowed: false,
      dispatch_reason_code: 'engine-model-config-conflict',
      dispatch_hint: 'Configured engine and resolved model family conflict; correct the configuration before dispatch. No model was substituted.',
      dispatch_posture: 'enforce',
      dispatch_decision: 'refuse',
    };
  } else if (thinkingVerdict) {
    resolvedRuntime = {
      ...runtime,
      dispatch_allowed: false,
      dispatch_reason_code: thinkingVerdict.code,
      dispatch_hint: thinkingVerdict.hint,
      dispatch_posture: 'enforce',
      dispatch_decision: 'refuse',
    };
  }
  if (resolvedRuntime.dispatch_reason_code === 'codex-readonly-context-unsupported') {
    const domain = route.domain_used || 'default';
    const cell = /^[A-Za-z0-9_-]{1,64}$/.test(domain)
      ? `routing.${domain}.${unitType}.${tier}` : 'a célula da unidade/tier no domínio efetivo';
    resolvedRuntime = { ...resolvedRuntime, dispatch_hint: `${resolvedRuntime.dispatch_hint} Célula efetiva: ${cell}; corrija essa escolha explicitamente antes de novo dispatch.` };
  }
  return {
    engine,
    model,
    alias,
    tier,
    domain: route.domain_used || 'default',
    route_source: route.source || 'tier_models',
    chain,
    chain_len: chain.length,
    reason,
    effort,
    effort_reason: effortReason,
    // Selection, invocation adaptation and provider readback are distinct
    // stages. The resolver knows only the first two values below; an alias is
    // not evidence that a provider applied a model.
    model_requested: model,
    model_resolved: model,
    model_argument: null,
    model_observed: null,
    model_observed_source: null,
    model_applied: null,
    config_ok: configConflicts.length === 0,
    config_conflicts: configConflicts,
    engine_reason: engineReason,
    workers_engine: workers.workers_engine,
    workers_timeout: workers.workers_timeout,
    codex_model: workers.codex_model,
    plan_worker: plan.worker,
    // Raw resolver INPUTS replayed by the failure-taxonomy retry paths so
    // --next-after / tier escalation rebuild the identical routing chain.
    // domain_input is the INPUT domain (frontmatter → roadmap → 'default'),
    // NOT the effective `domain`/domain_used above.
    domain_input: requestedDomain,
    frontmatter_tier: plan.tier,
    thinking_header: headerPolicy.header,
    // Additive: whether a parseable routing: block exists in the prefs cascade.
    // Consumed by the orchestrator's shadowing warning ("routing configured but
    // not applied") — previously a SECOND forge-routing.js --explain spawn per
    // dispatch, duplicating the resolution this call already performed.
    routing_present: routingPresent(cwd),
    // Additive dispatch trigger: normalized from the resolved top-level `engine`
    // (family). gpt→codex, gemini→agy, else→claude. Orchestrator branches gate
    // on this (`== "codex"`), NOT on `engine`/`chain[].engine` (kept family).
    dispatch_engine: dispatchEngine,
    // codex_model remains emitted separately as the legacy flat preference.
    sidecar_model: sidecarModelFor(dispatchEngine, chain, workers.codex_model),
    // Additive loud-stop surface (M008-CONTEXT #2): a malformed prefs layer must
    // not silently degrade to the claude/effort-default fallback. Callers inspect
    // prefs_ok; the CLI turns prefs_ok:false into a non-zero exit.
    prefs_ok: prefsResult ? prefsResult.ok !== false : true,
    prefs_errors: (prefsResult && prefsResult.errors) || [],
    // Additive model-policy surface. effort_requested is the value before the
    // per-model clamp; thinking_requested is the raw phase pref (null when
    // absent). Requested, effective and delivered values stay distinct: nothing
    // here claims what a provider applied.
    effort_argument: optionEffort ? o.effortMap[unitType] : null,
    effort_requested: effortRequested,
    policy_version: modelPolicy.POLICY_VERSION,
    policy_entry: effortPolicy.entry,
    policy_diagnostics: policyDiagnostics,
    thinking_requested: thinkingRequested,
    resolution_context: resolutionContext(o),
    resolution_options: resolutionOptions(o),
    resolution_sources: resolutionInputs(o),
    ...resolvedRuntime,
    // Additive, appended last so the established key order never shifts:
    // where the safety ceiling came from and any legacy/invalid-pref warning.
    workers_timeout_source: workers.workers_timeout_source,
    workers_timeout_warning: workers.workers_timeout_warning,
  };
}

function parseArgs(args) {
  const parsed = { unitType: '', planPath: null, unitId: '', milestoneId: '', roadmapPath: null, domain: '', cwd: process.cwd(), asJson: false, effortMap: {} };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === '--unit-type' && value !== undefined) { parsed.unitType = value; i += 1; }
    else if (flag === '--plan' && value !== undefined) { parsed.planPath = value; i += 1; }
    else if (flag === '--unit-id' && value !== undefined) { parsed.unitId = value; i += 1; }
    else if (flag === '--milestone' && value !== undefined) { parsed.milestoneId = value; i += 1; }
    else if (flag === '--roadmap' && value !== undefined) { parsed.roadmapPath = value; i += 1; }
    else if (flag === '--domain' && value !== undefined) { parsed.domain = value; i += 1; }
    else if (flag === '--cwd' && value !== undefined) { parsed.cwd = value; i += 1; }
    else if (flag === '--scope' && value !== undefined) { parsed.scope = value; i += 1; }
    else if (flag === '--phase' && value !== undefined) { parsed.phase = value; i += 1; }
    else if (flag === '--host-runtime' && value !== undefined) { parsed.hostRuntime = value; i += 1; }
    else if (flag === '--worker-engine' && value !== undefined) { parsed.workerEngine = value; i += 1; }
    else if (flag === '--worker-mode' && value !== undefined) { parsed.workerMode = value; i += 1; }
    else if (flag === '--sidecar-declared') parsed.sidecarDeclared = true;
    else if (flag === '--json') parsed.asJson = true;
    else if (flag.startsWith('--effort-') && value !== undefined) { parsed.effortMap[flag.slice('--effort-'.length)] = value; i += 1; }
  }
  return parsed;
}

function runCli(args, environment) {
  const parsed = parseArgs(args || []);
  const result = resolveDispatch(parsed, environment);
  process.stdout.write(JSON.stringify(result) + '\n');
  writeTimeoutWarning(result);
  return result;
}

// One human-readable stderr line when the safety ceiling carries a warning.
// Silent-fail: a stderr failure never changes stdout or the exit code.
function writeTimeoutWarning(result) {
  const warning = result && result.workers_timeout_warning;
  if (!warning) return;
  try {
    process.stderr.write(`[forge-dispatch-resolve] aviso: ${warning.code}: ${warning.message}\n`);
  } catch { /* advisory only */ }
}

function degradedContract(args, environment) {
  const parsed = parseArgs(args || []);
  const hostRuntime = text(parsed.hostRuntime).toLowerCase();
  const workerEngine = text(parsed.workerEngine).toLowerCase();
  const workerMode = text(parsed.workerMode).toLowerCase();
  return {
    engine: '', model: '', alias: null, tier: '', domain: '', route_source: 'degraded',
    chain: [], chain_len: 0, reason: 'routing-runtime-error',
    // effort_reason used to claim `unit-type:<x>` here — but the unit type did
    // not decide this effort, the crash did. Name the real cause and mark the
    // whole contract degraded so consumers can tell it from a healthy resolve.
    degraded: true,
    effort: '', effort_reason: 'degraded:routing-runtime-error',
    model_requested: null, model_resolved: null, model_argument: null,
    model_observed: null, model_observed_source: null, model_applied: null,
    config_ok: false,
    config_conflicts: [{ code: 'routing-runtime-error', source: 'resolver' }],
    engine_reason: 'degraded:routing-runtime-error', workers_engine: '',
    workers_timeout: 0, codex_model: '', plan_worker: '',
    domain_input: '', frontmatter_tier: '', thinking_header: '',
    dispatch_engine: '', sidecar_model: '',
    routing_present: false,
    prefs_ok: false,
    prefs_errors: [{ code: 'routing-runtime-error', message: 'Resolver failed before configuration could be established.' }],
    effort_argument: null,
    effort_requested: null,
    policy_version: modelPolicy.POLICY_VERSION,
    policy_entry: null,
    policy_diagnostics: [],
    thinking_requested: null,
    runtime_protocol_version: '',
    host_runtime: hostRuntime,
    worker_engine: workerEngine,
    worker_mode: workerMode,
    resolved_worker_engine: '',
    sidecar_declared: parsed.sidecarDeclared === true,
    worker_reason_code: 'routing-runtime-error',
    dispatch_allowed: false,
    dispatch_reason_code: 'routing-runtime-error',
    dispatch_hint: 'Repair the resolver error before dispatch. No model or worker was selected.',
    dispatch_posture: 'enforce',
    dispatch_decision: 'refuse',
    workers_timeout_source: null,
    workers_timeout_warning: null,
  };
}

// ── --shell-exports: single-parse emitter for the orchestrator skills ────────
//
// The dispatch skills used to burn 19 separate `node -e "JSON.parse(...)"`
// spawns extracting one field each from $ROUTE_JSON. This emits every shell
// variable the loop consumes in ONE pass, as eval-safe single-quoted
// assignments (embedded quotes escaped as '\''), so the skill runs:
//   eval "$(printf '%s' "$ROUTE_JSON" | node forge-dispatch-resolve.js --shell-exports)"
// The map is the contract: adding a consumer variable here is additive; the
// JSON output remains the canonical payload ($ROUTE_JSON.chain is still read
// directly by Branch C/D and the failure taxonomy).

const SHELL_EXPORT_MAP = [
  ['MODEL_ID', (r) => r.model],
  ['MODEL_ALIAS', (r) => r.alias || ''],
  ['TIER', (r) => r.tier],
  ['REASON', (r) => r.reason],
  ['DOMAIN_USED', (r) => r.domain],
  ['ROUTE_SOURCE', (r) => r.route_source],
  ['CHAIN_LEN', (r) => String(r.chain_len)],
  ['ENGINE', (r) => r.engine],
  ['DISPATCH_ENGINE', (r) => r.dispatch_engine || ''],
  ['ENGINE_REASON', (r) => r.engine_reason],
  ['EFFORT', (r) => r.effort],
  ['EFFORT_REASON', (r) => r.effort_reason],
  ['WORKERS_TIMEOUT', (r) => String(r.workers_timeout)],
  ['CODEX_MODEL', (r) => r.codex_model || ''],
  ['SIDECAR_MODEL', (r) => r.sidecar_model || ''],
  ['THINKING_HEADER', (r) => r.thinking_header || ''],
  ['DOMAIN', (r) => r.domain_input || ''],
  ['PLAN_TIER', (r) => r.frontmatter_tier || ''],
  ['PLAN_WORKER', (r) => r.plan_worker || ''],
  ['ROUTING_PRESENT', (r) => (r.routing_present ? 'true' : 'false')],
  // JSON-literal glue for the dispatch event line (string or null) — replaces
  // the bash `MODEL_APPLIED_JSON=$([ -n "$MODEL_ALIAS" ] && ...)` derivation.
  ['MODEL_APPLIED_JSON', (r) => (r.model_observed ? JSON.stringify(r.model_observed) : 'null')],
  ['unit_effort', (r) => r.effort],
  ['HOST_RUNTIME', (r) => r.host_runtime || ''],
  ['WORKER_ENGINE', (r) => r.worker_engine || ''],
  ['WORKER_MODE', (r) => r.worker_mode || ''],
  ['DISPATCH_ALLOWED', (r) => (r.dispatch_allowed === true ? 'true' : 'false')],
  ['DISPATCH_REASON_CODE', (r) => r.dispatch_reason_code || ''],
  ['DISPATCH_HINT', (r) => r.dispatch_hint || ''],
  ['DISPATCH_POSTURE', (r) => r.dispatch_posture || ''],
  ['DISPATCH_DECISION', (r) => r.dispatch_decision || ''],
  ['RESOLVED_WORKER_ENGINE', (r) => r.resolved_worker_engine || ''],
  ['SIDECAR_DECLARED', (r) => (r.sidecar_declared === true ? 'true' : 'false')],
  ['WORKERS_TIMEOUT_SOURCE', (r) => r.workers_timeout_source || ''],
  ['WORKERS_TIMEOUT_WARNING', (r) => (r.workers_timeout_warning && r.workers_timeout_warning.message) || ''],
];

function shellQuote(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "'\\''")}'`;
}

function shellExports(route) {
  return SHELL_EXPORT_MAP.map(([name, pick]) => `${name}=${shellQuote(pick(route))}`).join('\n');
}

module.exports = { resolveDispatch, resolutionInputs, resolutionContext, resolutionPolicy, assertMilestoneContext, parseArgs, runCli, degradedContract, dispatchEngineFor, sidecarModelFor, thinkingHeaderFor, runtimeFields, composeRuntimePosture, detectConfigConflicts, shellExports, TIER_DEFAULTS, EFFORT_DEFAULTS };

if (require.main === module) {
  // Exit 0 on success; exit 1 ONLY on a prefs loud-stop (M008-CONTEXT #2 — a
  // malformed prefs layer must halt the shell consumer rather than proceed on
  // a default route). The last-resort catch below emits a fail-closed ordered
  // contract and exits 2 for unexpected runtime errors.
  // --shell-exports: transform mode — reads a resolved contract JSON from
  // stdin and prints eval-safe shell assignments. No resolution happens here;
  // a malformed payload is a loud exit 2 (an eval of garbage must never run).
  if (process.argv.includes('--shell-exports')) {
    try {
      const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
      process.stdout.write(shellExports(payload) + '\n');
      process.exitCode = 0;
    } catch (error) {
      process.stderr.write(JSON.stringify({ error: `--shell-exports: unparseable stdin payload (${(error && error.message) || error})` }) + '\n');
      process.exitCode = 2;
    }
  } else {
    // Let pending stdout/stderr writes drain before Node exits naturally.
    try {
      const result = runCli(process.argv.slice(2), process.env);
      process.exitCode = result && result.prefs_ok === false ? 1 : 0;
    } catch (error) {
      // The contract on stdout stays parseable for the shell consumer, but the
      // degradation itself must be loud: a crash that silently re-routes every
      // unit to the cheapest effort is exactly the failure mode the diagnosis
      // caught. stderr is free — the orchestrator surfaces it next to the JSON.
      process.stderr.write(JSON.stringify({
        warning: 'forge-dispatch-resolve emitted a fail-closed degraded contract',
        error: (error && error.message) || String(error),
      }) + '\n');
      process.stdout.write(JSON.stringify(degradedContract(process.argv.slice(2), process.env)) + '\n');
      process.exitCode = 2;
    }
  }
}
