#!/usr/bin/env node
'use strict';

// Host-specific argument adaptation for an already-resolved dispatch. This
// module does not choose a model and does not own a supported-model catalogue.
// The caller supplies the active tool capabilities observed for this session.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { modelToAlias } = require('./forge-model-alias.js');
const modelPolicy = require('./forge-model-policy.js');
const resumedPlanHandoffs = new WeakMap();

function text(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function stringSet(value) {
  return new Set(Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
}

function codexTaskName(value, fallback) {
  return text(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
}

const HUMAN_TASK_NAME_MAX = 64;
const HUMAN_UNIT_MAX = 24;

// Last `max` characters of a normalized name, starting at a `_` boundary so the
// useful end (t03, the tail of a long standalone id) survives.
function tailAtBoundary(value, max) {
  if (value.length <= max) return value;
  for (let index = value.length - max; index < value.length; index++) {
    if (value[index - 1] === '_') return value.slice(index);
  }
  return value.slice(-max).replace(/^_+/, '');
}

function headAtBoundary(value, max) {
  if (value.length <= max) return value;
  const cut = value.slice(0, max + 1).lastIndexOf('_');
  return (cut > 0 ? value.slice(0, cut) : value.slice(0, max)).replace(/_+$/, '');
}

// Readable per-dispatch Codex task_name from trusted plan data. The attempt
// suffix keeps names distinct; null tells the caller to keep its current name.
function humanTaskName({ unitId, title, attempt } = {}) {
  if (attempt === null || attempt === undefined || attempt === '') return null;
  const fold = value => codexTaskName(typeof value === 'string' ? value.normalize('NFD').replace(/\p{M}/gu, '') : '');
  const unit = tailAtBoundary(fold(unitId), HUMAN_UNIT_MAX);
  const suffix = crypto.createHash('sha256').update(String(attempt), 'utf8').digest('hex').slice(0, 8);
  const room = HUMAN_TASK_NAME_MAX - suffix.length - 1 - (unit ? unit.length + 1 : 0);
  const head = headAtBoundary(fold(title), room);
  if (!unit && !head) return null;
  return codexTaskName([unit, head, suffix].filter(Boolean).join('_'));
}

function refusal(hostRuntime, reasonCode, hint) {
  return {
    ok: false,
    host_runtime: hostRuntime,
    tool: null,
    args: null,
    telemetry: null,
    reason_code: reasonCode,
    hint,
  };
}

function validateActiveCapabilities(hostRuntime, activeCapabilities) {
  const host = text(hostRuntime).toLowerCase();
  const caps = activeCapabilities;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    return refusal(host, 'native-capabilities-missing',
      'Supply capabilities observed from the active native tool before invocation.');
  }
  if (caps.available !== true || text(caps.tool) === '') {
    return refusal(host, 'native-tool-unavailable',
      `No active native tool was supplied for ${host || '(missing host)'}.`);
  }
  if (host === 'codex') {
    if (!Array.isArray(caps.models) || !Array.isArray(caps.reasoning_efforts) ||
        !Array.isArray(caps.fork_turns)) {
      return refusal(host, 'native-capabilities-invalid',
        'Codex capabilities must list models, reasoning_efforts and fork_turns from the active tool.');
    }
  } else if (host === 'claude') {
    if (!Array.isArray(caps.model_aliases) || !Array.isArray(caps.effort_transports)
        || (caps.model_ids !== undefined && !Array.isArray(caps.model_ids))) {
      return refusal(host, 'native-capabilities-invalid',
        'Claude capabilities must list model_aliases and effort_transports (and, optionally, model_ids) accepted by the active tool.');
    }
  } else {
    return refusal(host, 'native-host-unsupported', `Unsupported native host: ${host || '(missing)'}.`);
  }
  return { ok: true, host_runtime: host, capabilities: caps };
}

function baseTelemetry(dispatch, argument, effortArgument, capabilities) {
  const hasRequestedModel = Object.prototype.hasOwnProperty.call(dispatch, 'model_requested');
  return {
    model_requested: hasRequestedModel ? dispatch.model_requested : null,
    model_resolved: dispatch.model_resolved || dispatch.model || null,
    model_argument: argument || null,
    model_observed: null,
    model_observed_source: null,
    // The resolver's additive pre-clamp value when present; routes without it
    // keep the historical value (the resolved effort).
    effort_requested: dispatch.effort_requested || dispatch.effort || null,
    effort_resolved: dispatch.effort || null,
    effort_argument: effortArgument || null,
    effort_transport: null,
    effort_transport_value: null,
    effort_transport_source: null,
    effort_binding_observed: null,
    effort_binding_observed_source: null,
    effort_binding_observed_fingerprint: null,
    effort_applied: null,
    effort_applied_source: null,
    capabilities_source: text(capabilities.source) || 'caller-supplied',
  };
}

function frontmatterScalar(frontmatter, key) {
  const match = frontmatter.match(new RegExp(`^${key}\\s*:\\s*(.+?)\\s*$`, 'm'));
  if (!match) return '';
  const value = match[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1);
  return value;
}

function observeClaudeAgentBinding(options) {
  const input = options || {};
  const agentType = text(input.agentType || input.agent_type);
  const agentPath = text(input.agentPath || input.agent_path);
  const suppliedFingerprint = text(input.sourceFingerprint || input.source_fingerprint)
    .replace(/^sha256:/i, '').toLowerCase();
  if (!agentType || !agentPath || !/^[0-9a-f]{64}$/.test(suppliedFingerprint)) {
    return refusal('claude', 'native-effort-binding-evidence-missing',
      'Claude frontmatter observation requires agentType, agentPath and its SHA-256 fingerprint.');
  }
  let realPath;
  let source;
  try {
    realPath = fs.realpathSync(agentPath);
    const io = Object.create(fs);
    io.openSync = file => fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const read = require('./forge-autonomy-sources').readBoundedStableFile(realPath, 1024 * 1024, { expectedReal: fs.realpathSync.native(realPath), io });
    if (read.error || fs.realpathSync(agentPath) !== realPath) throw new Error('source-unmeasured');
    source = read.buffer.toString('utf8');
  } catch (_) {
    return refusal('claude', 'native-effort-binding-source-unreadable',
      'The supplied Claude agent definition could not be read as a regular file.');
  }
  const observedFingerprint = crypto.createHash('sha256').update(source).digest('hex');
  if (observedFingerprint !== suppliedFingerprint) {
    return refusal('claude', 'native-effort-binding-fingerprint-mismatch',
      'The supplied Claude agent definition changed after its evidence fingerprint was captured.');
  }
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return refusal('claude', 'native-effort-binding-frontmatter-invalid',
      'The supplied Claude agent definition has no bounded YAML frontmatter.');
  }
  const observedAgentType = frontmatterScalar(match[1], 'name');
  const observedEffort = frontmatterScalar(match[1], 'effort');
  if (observedAgentType !== agentType || !observedEffort) {
    return refusal('claude', 'native-effort-binding-agent-mismatch',
      `The observed agent frontmatter does not bind ${agentType} to an effort.`);
  }
  return {
    ok: true,
    transport: 'agent-frontmatter',
    agent_type: observedAgentType,
    effort: observedEffort,
    // Read from the same fingerprinted bytes; null when the agent declares none.
    thinking: frontmatterScalar(match[1], 'thinking') || null,
    source: realPath,
    source_fingerprint: `sha256:${observedFingerprint}`,
    observed: true,
  };
}

// This branch constructs arguments from a genuine, current supported intent.
// It never fabricates active-tool capabilities or grants execution admission.
// Actual execution is admitted only by the original authenticated PreToolUse.
function buildNativeHostIntent(input, host, dispatch) {
  if (host !== 'claude') return refusal(host, 'native-host-intent-host', 'The native file-worker intent belongs to the Claude Agent transport.');
  if (!dispatch || typeof dispatch !== 'object' || Array.isArray(dispatch)
      || dispatch.config_ok !== true || dispatch.dispatch_allowed !== true
      || text(dispatch.host_runtime).toLowerCase() !== host
      || text(dispatch.resolved_worker_engine).toLowerCase() !== host
      || text(dispatch.worker_mode).toLowerCase() !== 'native'
      || text(dispatch.dispatch_engine).toLowerCase() && text(dispatch.dispatch_engine).toLowerCase() !== host) {
    return refusal(host, 'native-host-intent-route', 'A canonical allowed native route for this same host and worker is required.');
  }
  let facts;
  try {
    const profile = require('./forge-native-host-profile');
    facts = profile.assertInvocationIntent(input.nativeHostIntent, { request: input.nativeHostRequest });
    if (!facts || facts.profile_id !== profile.LIVE_PROFILE_ID || facts.tool !== 'Agent'
        || facts.agent_type !== 'forge-native-files' || facts.execution_admitted !== false
        || facts.effort_transport !== 'agent-argument'
        || !['host-background-disabled', 'sealed-argument'].includes(facts.foreground_transport)
        || typeof facts.source_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(facts.source_fingerprint)) {
      return refusal(host, 'native-host-intent-facts', 'The genuine profile did not return the closed file-worker intent.');
    }
  } catch (error) {
    const reason = typeof error.code === 'string' && /^[a-z0-9-]{1,160}$/.test(error.code)
      ? error.code : 'native-host-intent-unverified';
    return refusal(host, reason, 'A genuine current profile and its bound request are required; JSON does not authorize a native host.');
  }
  const model = text(dispatch.model_resolved || dispatch.model), effort = text(dispatch.effort);
  const promptValue = input.prompt !== undefined ? input.prompt : input.message;
  const prompt = typeof promptValue === 'string' ? promptValue : '';
  const agentType = text(input.agentType || input.agent_type || input.subagentType || input.subagent_type);
  if (model !== facts.model_resolved || effort !== facts.effort || !effort
      || agentType !== facts.agent_type || !prompt.trim()) {
    return refusal(host, 'native-host-intent-input', 'Explicit route model, effort, prompt and file-worker type must match the genuine intent.');
  }
  const canonicalAlias = modelToAlias(model), alias = text(canonicalAlias.alias);
  const transport = modelPolicy.transportSupport({ model, transport: 'claude-native' });
  if (!canonicalAlias.mapped || !alias || !stringSet(facts.model_aliases).has(alias)
      || text(dispatch.alias) && text(dispatch.alias) !== alias || transport.supported !== true) {
    return refusal(host, 'native-host-intent-model', 'The canonical model policy and genuine intent must support the same explicit Agent alias.');
  }
  const request = input.nativeHostRequest;
  const unitType = text(request && request.unitType), unitId = text(request && request.taskId);
  if (!unitType || !unitId || unitType.length > 64 || unitId.length > 64 || /[\r\n]/.test(unitType + unitId)) {
    return refusal(host, 'native-host-intent-unit', 'The genuine request must identify its canonical unit before argument construction.');
  }
  const args = { description: 'Forge ' + unitType + ': ' + unitId,
    subagent_type: agentType, prompt, model: alias, effort };
  // Foreground proof: either the host has background tasks disabled (proved by
  // the original authenticated Pre/Agent), or the Agent exposes
  // run_in_background and the explicit false is sealed with the arguments.
  if (facts.foreground_transport === 'sealed-argument') args.run_in_background = false;
  const telemetry = baseTelemetry(dispatch, alias, effort, { source: 'genuine-native-host-intent' });
  telemetry.effort_transport = 'native-argument';
  telemetry.effort_transport_value = effort;
  telemetry.effort_transport_source = 'profile:' + facts.source_fingerprint;
  if (transport.version_proof === 'alias-only') {
    telemetry.model_version_proof = 'alias-only';
    telemetry.policy_diagnostics = transport.diagnostics.filter(item => item.code === 'native-alias-not-version-proof');
  }
  return { ok: true, host_runtime: host, tool: 'Agent', args, telemetry,
    reason_code: 'native-invocation-ready', admission_phase: 'supported-intent',
    execution_admitted: false, intent_source_fingerprint: facts.source_fingerprint,
    hint: 'Expose these sealed arguments to the original host; authenticated PreToolUse must admit execution before Agent runs.' };
}

function isResumedNativePlan(options) {
  const request = options.request || options.telemetryIdentity;
  const selected = options.resumedPublication === undefined ? request?.resumedPublication : options.resumedPublication;
  const timedUnit = options.milestoneTimeContext?.unit;
  return selected !== undefined && request?.scope !== 'standalone-task'
    && (request?.unitType === 'plan-slice' || typeof timedUnit === 'string' && timedUnit.startsWith('plan-slice/'));
}

const RESUMED_PLAN_RESULT_CONTRACT = [
  '## Resumed native slice planning',
  'Read the current slice and task plans in the owner. This invocation returns artifacts to the owner for publication.',
  'Do not write, rename, or delete plan or draft files during this invocation. This overrides file-writing instructions for ordinary planning.',
  'Return the complete S-plan and every listed T-plan, even when the plan stays byte-for-byte unchanged.',
  'Use exactly this final result form:',
  '---GSD-WORKER-RESULT---',
  'status: done',
  'result_json: {"summary":"...","questions":[],"slice_plan":{"content":"..."},"task_plans":[{"id":"T01","content":"..."}]}',
  '---END-RESULT---',
  'If work is partial or blocked, use that status and return only summary and questions in result_json. Do not attach plan content.'
].join('\n');

function resumedPlanResult(value) {
  const raw = typeof value === 'string' ? value : value?.finalText || value?.output || value?.text;
  // One slice plus up to seven tasks from the ordinary plan transport.
  const maxBytes = 8 * require('./forge-plan-validation').MAX_PLAN_BYTES;
  if (typeof raw !== 'string' || raw.length > maxBytes || Buffer.byteLength(raw, 'utf8') > maxBytes) return null;
  const parsed = require('./forge-worker-result').parseJsonEnvelope(raw);
  const result = parsed.payload;
  const fields = parsed.status === 'done' ? ['questions', 'slice_plan', 'summary', 'task_plans'] : ['questions', 'summary'];
  if (!parsed.ok || !result || typeof result !== 'object' || Array.isArray(result)
      || Object.keys(result).sort().join(',') !== fields.join(',')
      || typeof result.summary !== 'string' || !result.summary.trim() || !Array.isArray(result.questions)) return null;
  if (parsed.status === 'done' && (!result.slice_plan || Object.keys(result.slice_plan).join(',') !== 'content'
      || typeof result.slice_plan.content !== 'string' || !Array.isArray(result.task_plans)
      || result.task_plans.length < 1 || result.task_plans.length > 7
      || result.task_plans.some(plan => !plan || Object.keys(plan).sort().join(',') !== 'content,id'
        || typeof plan.id !== 'string' || typeof plan.content !== 'string'))) return null;
  return { status: parsed.status, ...result };
}

function consumeResumedPlanHandoff(witness, request, stage) {
  const held = resumedPlanHandoffs.get(witness);
  if (!held || held.request !== request || held.stage !== stage) {
    throw Object.assign(new Error('Resumed native plan handoff is not live'), { code: 'plan-native-handoff-required' });
  }
  resumedPlanHandoffs.delete(witness);
  return held;
}

function buildNativeInvocation(options) {
  const input = options || {};
  const host = text(input.hostRuntime || input.host_runtime).toLowerCase();
  const dispatch = input.resolvedDispatch || input.resolved_dispatch;
  if (input.nativeHostIntent !== undefined) return buildNativeHostIntent(input, host, dispatch);
  const checked = validateActiveCapabilities(host, input.activeCapabilities || input.active_capabilities);
  if (!checked.ok) return checked;
  if (!dispatch || typeof dispatch !== 'object' || Array.isArray(dispatch)) {
    return refusal(host, 'invalid-resolved-dispatch', 'A resolved dispatch object is required.');
  }
  if (dispatch.config_ok !== true || dispatch.dispatch_allowed !== true) {
    return refusal(host, dispatch.dispatch_reason_code || 'resolved-dispatch-refused',
      dispatch.dispatch_hint || 'The authoritative resolver did not affirm this dispatch.');
  }
  const routeHost = text(dispatch.host_runtime).toLowerCase();
  const resolvedWorker = text(dispatch.resolved_worker_engine).toLowerCase();
  const workerMode = text(dispatch.worker_mode).toLowerCase();
  if (routeHost !== host || resolvedWorker !== host || workerMode !== 'native') {
    return refusal(host, 'native-route-identity-mismatch',
      'Native invocation requires an affirmatively allowed native route for the same host and resolved worker.');
  }
  const dispatchHost = text(dispatch.dispatch_engine).toLowerCase();
  if (dispatchHost && dispatchHost !== host) {
    return refusal(host, 'native-engine-mismatch',
      `Resolved engine ${dispatchHost} cannot use the ${host} native adapter.`);
  }

  const caps = checked.capabilities;
  const model = text(dispatch.model_resolved || dispatch.model);
  const effort = text(dispatch.effort);
  const promptValue = input.prompt !== undefined ? input.prompt : input.message;
  const rawPrompt = typeof promptValue === 'string' ? promptValue : '';
  const prompt = rawPrompt.trim() && isResumedNativePlan(input) ? `${rawPrompt}\n\n${RESUMED_PLAN_RESULT_CONTRACT}` : rawPrompt;
  const agentType = text(input.agentType || input.agent_type || input.subagentType || input.subagent_type);
  if (!model || prompt.trim() === '' || !agentType) {
    return refusal(host, 'invalid-native-invocation-input',
      'Resolved model, prompt and agent type are required.');
  }

  if (host === 'codex') {
    if (!stringSet(caps.models).has(model)) {
      return refusal(host, 'native-model-unsupported',
        `The active Codex tool did not report support for ${model}.`);
    }
    if (!stringSet(caps.reasoning_efforts).has(effort)) {
      return refusal(host, 'native-effort-unsupported',
        `The active Codex tool did not report support for reasoning effort ${effort}.`);
    }
    const forkTurns = text(input.forkTurns || input.fork_turns) || 'none';
    if (forkTurns === 'all' || (forkTurns !== 'none' && !/^[1-9][0-9]*$/.test(forkTurns))) {
      return refusal(host, 'native-fork-turns-invalid',
        'Codex model overrides require fork_turns none or a positive bounded history.');
    }
    if (!stringSet(caps.fork_turns).has(forkTurns)) {
      return refusal(host, 'native-fork-turns-unsupported',
        `The active Codex tool did not report support for fork_turns ${forkTurns}.`);
    }
    const taskName = codexTaskName(input.taskName || input.task_name, agentType);
    if (!taskName) {
      return refusal(host, 'native-task-name-invalid',
        'Codex task_name must contain at least one lowercase letter or digit after normalization.');
    }
    const args = {
      task_name: taskName,
      message: prompt,
      agent_type: agentType,
      model,
      reasoning_effort: effort,
      fork_turns: forkTurns,
    };
    const telemetry = baseTelemetry(dispatch, model, effort, caps);
    telemetry.effort_transport = 'native-argument';
    telemetry.effort_transport_value = effort;
    telemetry.effort_transport_source = text(caps.source) || 'caller-supplied';
    return {
      ok: true,
      host_runtime: host,
      tool: caps.tool,
      args,
      telemetry,
      reason_code: 'native-invocation-ready',
      hint: 'Invoke the active Codex tool with the structured arguments unchanged.',
    };
  }

  const canonicalAlias = modelToAlias(model);
  const alias = text(canonicalAlias.alias);
  // The Agent tool documents full model ids besides aliases, but availability
  // is a property of the ACTIVE tool: only an id listed in the caller-observed
  // `model_ids` is sent unchanged. Without that observation (alias-only
  // schemas, older callers) the alias path and its explicit limitation remain.
  // Nothing here is inferred from an installed CLI or a static default.
  const exactId = stringSet(caps.model_ids).has(model);
  const suppliedAlias = text(dispatch.alias);
  if (!exactId && (!canonicalAlias.mapped || !alias)) {
    return refusal(host, 'native-claude-alias-unmapped',
      `Resolved model ${model} has no Claude native-tool alias.`);
  }
  if (suppliedAlias && canonicalAlias.mapped && alias && suppliedAlias !== alias) {
    return refusal(host, 'native-claude-alias-mismatch',
      `Resolved model ${model} maps to Claude alias ${alias}, not ${suppliedAlias}.`);
  }
  if (!exactId && !stringSet(caps.model_aliases).has(alias)) {
    return refusal(host, 'native-model-unsupported',
      `The active Claude tool did not report support for alias ${alias}.`);
  }
  const modelArgument = exactId ? model : alias;
  const effortEvidence = input.effortBinding || input.effort_binding;
  // A per-call argument is available only when the embedding host observed it.
  // Prefer that capability; clients without it retain the strict file binding.
  const effortTransport = stringSet(caps.effort_transports).has('agent-argument')
    ? 'agent-argument' : effortEvidence && typeof effortEvidence === 'object'
      ? text(effortEvidence.transport) : '';
  if (!effortTransport) {
    return refusal(host, 'native-effort-binding-missing',
      'Claude invocation requires a read-only observation of its real agent definition.');
  }
  if (effortTransport === 'prompt-header') {
    return refusal(host, 'native-effort-prompt-header-not-api',
      'Prompt text is not a Claude native reasoning-effort API or observed agent binding.');
  }
  if (!['agent-frontmatter', 'agent-argument'].includes(effortTransport)) {
    return refusal(host, 'native-effort-transport-unimplemented',
      `Claude effort transport ${effortTransport} has no native adapter.`);
  }
  if (!stringSet(caps.effort_transports).has(effortTransport)) {
    return refusal(host, 'native-effort-transport-unsupported',
      `The active Claude tool did not report effort transport ${effortTransport}.`);
  }
  // This observation concerns the actual embedding Claude host, not the env
  // of a Node child. A missing observation cannot prove that no override exists.
  const environmentDiagnostics = [];
  const environment = caps.claude_effort_environment;
  if (environment !== undefined) {
    if (!environment || typeof environment !== 'object' || Array.isArray(environment)
        || Object.keys(environment).some(key => !['source','override'].includes(key))
        || typeof environment.source !== 'string' || !/^[a-z0-9_.:-]{1,120}$/i.test(environment.source)
        || !Object.prototype.hasOwnProperty.call(environment, 'override')
        || environment.override !== null && !modelPolicy.EFFORT_SCALE.includes(environment.override)) {
      return refusal(host, 'native-effort-environment-unverified',
        'Provide a bounded actual-host effort environment observation; never infer absence from a child process.');
    }
    if (environment.override !== null && environment.override !== effort) {
      return refusal(host, 'native-effort-environment-conflict',
        'The observed Claude host effort override conflicts with the resolved effort; no invocation was made.');
    }
    environmentDiagnostics.push({ code: 'native-effort-environment-observed', layer: 'native-binding',
      source: environment.source, override: environment.override });
  }
  let observedBinding = null;
  if (effortTransport === 'agent-argument') {
    if (!stringSet(caps.reasoning_efforts).has(effort)) {
      return refusal(host, 'native-effort-unsupported',
        `The active Claude tool did not report support for reasoning effort ${effort}.`);
    }
  } else {
    observedBinding = observeClaudeAgentBinding({
      agentType,
      agentPath: effortEvidence.agentPath || effortEvidence.agent_path || effortEvidence.source,
      sourceFingerprint: effortEvidence.sourceFingerprint || effortEvidence.source_fingerprint,
    });
    if (!observedBinding.ok) return observedBinding;
    if (observedBinding.effort !== effort) {
      return refusal(host, 'native-effort-binding-mismatch',
        `Observed ${agentType} frontmatter effort ${observedBinding.effort} does not match resolved effort ${effort}.`);
    }
  }
  // A `thinking:` line in the agent frontmatter is NOT a documented subagent
  // control: subagents inherit thinking from the session. It is therefore a
  // legacy declaration, never a delivered binding, and cannot refuse a launch.
  // When it contradicts the model policy (Sonnet 5.5 + disabled) the caller
  // gets a separate diagnostic; explicit operator intent (the thinking pref)
  // is refused earlier by the resolver through the same policy.
  const diagnostics = [...environmentDiagnostics];
  if (observedBinding?.thinking) {
    const thinking = modelPolicy.evaluateThinking({ model, effort, mode: observedBinding.thinking });
    if (!thinking.ok) {
      diagnostics.push({ code: 'native-thinking-declaration-inert', agent: agentType,
        declared: observedBinding.thinking, model, policy_code: thinking.reason_code, layer: 'native-binding' });
    }
  }
  const args = { subagent_type: agentType, prompt, model: modelArgument,
    ...(effortTransport === 'agent-argument' ? { effort } : {}) };
  const telemetry = baseTelemetry(dispatch, modelArgument, effortTransport === 'agent-argument' ? effort : null, caps);
  telemetry.effort_transport = effortTransport === 'agent-argument' ? 'native-argument' : effortTransport;
  telemetry.effort_transport_value = effortTransport === 'agent-argument' ? effort : observedBinding.effort;
  telemetry.effort_transport_source = effortTransport === 'agent-argument'
    ? text(caps.source) || 'caller-supplied' : observedBinding.source;
  telemetry.effort_binding_observed = observedBinding?.effort ?? null;
  telemetry.effort_binding_observed_source = observedBinding?.source ?? null;
  telemetry.effort_binding_observed_fingerprint = observedBinding?.source_fingerprint ?? null;
  // An alias is not evidence of the executed model version. Only entries that
  // declare it (Sonnet 5.5) gain these keys, and only on the alias path; every
  // other model keeps the exact pre-existing telemetry envelope. A full-id
  // argument is still an adapter argument, never a provider observation.
  const native = modelPolicy.transportSupport({ model, transport: 'claude-native' });
  if (!exactId && native.version_proof === 'alias-only') {
    telemetry.model_version_proof = 'alias-only';
    telemetry.policy_diagnostics = native.diagnostics.filter((item) => item.code === 'native-alias-not-version-proof');
  }
  return {
    ok: true,
    host_runtime: host,
    tool: caps.tool,
    args,
    telemetry,
    reason_code: 'native-invocation-ready',
    hint: 'Invoke the active Claude tool with the structured arguments unchanged.',
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

// Early diagnosis for callers that must refuse before any launch (review legs,
// the review-fix runtime gate). Same verdict as buildNativeInvocation; no
// callback exists here, so nothing can be invoked. A caller without the final
// prompt yet gets a placeholder that only satisfies the shape check.
function preflightNativeBinding(options) {
  const input = options || {};
  const supplied = input.prompt !== undefined ? input.prompt : input.message;
  const hasPrompt = typeof supplied === 'string' && supplied.trim() !== '';
  const verdict = buildNativeInvocation({ ...input, prompt: hasPrompt ? supplied : '(preflight)' });
  return { ...verdict, args: hasPrompt ? verdict.args : null, preflight: true };
}

// Process-local zero-call witnesses keyed by the exact outcome object. Only the
// supervised wrapper below mints one, when its own guard refused before the host
// callback ran. JSON clones, spread copies and imported provider_called:false
// flags carry none; a resumed journal never reaches this wrapper.
const notInvokedWitnesses = new WeakMap();
function notInvokedWitness(outcome) {
  return outcome && typeof outcome === 'object' ? notInvokedWitnesses.get(outcome) || null : null;
}
function witnessNotInvoked(outcome, invocation, options, layer) {
  const roots = require('./forge-code-roots');
  const identity = options.telemetryIdentity && typeof options.telemetryIdentity === 'object'
    ? (({ linkedEntryBinding: _ignored, ...wire }) => wire)(options.telemetryIdentity) : null;
  notInvokedWitnesses.set(outcome, Object.freeze({ schema_version: 1, kind: 'native-not-invoked', reason_code: outcome.reason_code,
    layer, provider_called: false, host_callbacks: 0, invocation_sha256: roots.digest(JSON.stringify(invocation)),
    request_sha256: identity ? roots.digest(identity) : null }));
  return outcome;
}

// Pre-provider review-leg guard (#341, D7) for forge-reviewer/forge-advocate, only with an
// explicit milestone milestoneTimeContext; the time admission runs first and prevails.
function assertNativeReviewLeg(options) {
  const policy = require('./forge-review-policy');
  // Same alias chain as buildNativeInvocation, so every supported key reaches the guard.
  const agentType = text(options.agentType || options.agent_type || options.subagentType || options.subagent_type);
  if (!policy.REVIEW_LEG_AGENTS.includes(agentType)) return;
  policy.assertReviewLeg({ context: options.milestoneTimeContext, agentType, now: options.now });
}
// Layer of a refusal: time codes keep theirs; only the guard's own refusal is review-policy.
function refusalLayer(code, refused, fallback) {
  if (require('./forge-milestone-time-admission').TRANSPORT_REFUSAL_CODES.includes(code)) return 'milestone-time-admission';
  return refused && refused.layer === 'review-policy' && refused.code === code ? 'review-policy' : fallback;
}

// Environment observations are fresh launch diagnostics, not stable arguments.
// Preserve the exact historical journal identity when no such diagnostic exists.
// Actual request/telemetry identity, arguments and every other diagnostic stay bound.
function journalInvocation(invocation) {
  if (!Array.isArray(invocation.diagnostics)) return invocation;
  const diagnostics = invocation.diagnostics.filter(item => item.code !== 'native-effort-environment-observed');
  if (diagnostics.length === invocation.diagnostics.length) return invocation;
  const stable = { ...invocation };
  if (diagnostics.length) stable.diagnostics = diagnostics;
  else delete stable.diagnostics;
  return stable;
}

async function invokeNative(options, invoke) {
  const started = Date.now();
  const telemetryApi = require('./forge-attempt-telemetry');
  const invocation = buildNativeInvocation(options);
  if (!invocation.ok) return { ...invocation, provider_called: false,
    final_evidence: telemetryApi.captureFinal({ identity: options, route: options.resolvedDispatch }) };
  if (typeof invoke !== 'function') {
    return { ...refusal(invocation.host_runtime, 'native-tool-callback-missing',
      'An injected native tool callback is required.'), provider_called: false,
      final_evidence: telemetryApi.captureFinal({ identity: options, route: options.resolvedDispatch }) };
  }
  let packagedCallback;
  const deliveredPrompt = invocation.args.prompt || invocation.args.message;
  const evidence = telemetryApi.observeFinal({ ...options, onPackagedContext: value => { packagedCallback = options.onPackagedContext?.(value); }, model: invocation.telemetry.model_argument,
    effort: invocation.telemetry.effort_resolved }, invocation.args,
    isResumedNativePlan(options) ? deliveredPrompt : options.promptContext ?? deliveredPrompt, 'native-tool');
  let invoked = false;
  let refused = null;
  let observedProvider;
  let supervised;
  let resumedPublication;
  let startedPlan, planRequest, planPublisher, planDeliveryAttempted;
  const planWitness = Object.freeze({});
  const handoffPlan = (stage, data = {}) => resumedPlanHandoffs.set(planWitness, { request: planRequest, stage, ...data });
  const savePlanFailure = async reason => {
    if (!startedPlan || planDeliveryAttempted) return;
    planDeliveryAttempted = true;
    handoffPlan('return', { start: startedPlan, refusal: reason, providerCalled: observedProvider ?? 'unknown' });
    try { await planPublisher.acceptResumedNativePlan(planRequest, planWitness); }
    catch { /* Keep the original invocation failure; receipts with unknown writes are preserved. */ }
  };
  // The host identity rides on the lifecycle only when the host adapter reported one.
  const hostIdentity = () => supervised?.lifecycle?.host_identity
    ? { host_identity: { ...supervised.lifecycle.host_identity } } : {};
  const initial = JSON.stringify(invocation);
  const assertBoundary = stage => {
    const current = buildNativeInvocation(options);
    if (!current.ok || JSON.stringify(current) !== initial || JSON.stringify(invocation) !== initial) {
      throw Object.assign(new Error('native-binding-changed'), { code: 'native-binding-changed' });
    }
    return current;
  };
  const assertGuard = async stage => {
    const current = assertBoundary(stage);
    await options.assertInvocation?.(stage, current);
  };
  try {
    await packagedCallback;
    await assertGuard('packaged');
    assertBoundary('packaged');
    if (options.beforeInvoke) await options.beforeInvoke(invocation);
    await assertGuard('before-invoke');
    assertBoundary('before-invoke');
    const supervision = require('./forge-native-supervision');
    const retained = options.request || options.telemetryIdentity;
    const selectedBegin = options.resumedPublication === undefined ? retained?.resumedPublication : options.resumedPublication;
    const identity = supervision.digest(JSON.stringify({ invocation: journalInvocation(invocation), identity: options.telemetryIdentity || null,
      ...(selectedBegin === undefined ? {} : { resumed_publication: selectedBegin }) }));
    const scope = options.milestoneTimeContext || (retained?.milestoneId && retained.scope !== 'standalone-task'
      ? { cwd: retained.contextRoot || retained.cwd, milestone: retained.milestoneId,
        unit: retained.unitType + '/' + (retained.taskId || retained.sliceId || retained.milestoneId) } : null);
    const publicationRequest = scope?.cwd && scope.milestone && scope.unit ? {
      unit: scope.unit, milestone: scope.milestone, workflow_id: retained?.workflowId,
      host_runtime: invocation.host_runtime, dispatch_id: options.telemetryIdentity?.dispatchId || retained?.dispatchId,
      fingerprint: identity, source: 'supervised-native', selected_begin: selectedBegin,
    } : null;
    if (selectedBegin !== undefined && !publicationRequest) {
      throw Object.assign(new Error('Missing resumed publication scope'), { code: 'execution-resume-delivery-required' });
    }
    if (isResumedNativePlan(options)) {
      const roots = require('./forge-code-roots');
      if (!retained || retained.scope !== 'milestone' || retained.phase !== 'plan' || retained.unitType !== 'plan-slice'
          || !retained.resultFile || retained.dispatchId !== publicationRequest.dispatch_id || !retained.workflowId
          || !retained.route || roots.digest(retained.route) !== roots.digest(options.resolvedDispatch)
          || retained.resumedPublication !== undefined && roots.digest(retained.resumedPublication) !== roots.digest(selectedBegin)) {
        throw Object.assign(new Error('Missing exact resumed native plan request'), { code: 'plan-native-request-invalid', provider_called: false });
      }
      require('./forge-milestone-time-admission').assertOwnerTransportEntry(options);
      planRequest = { ...retained, resumedPublication: selectedBegin };
      planPublisher = require('./forge-unit-sidecar');
      const retainedPlan = await planPublisher.replayResumedNativePlan(planRequest);
      if (retainedPlan) {
        const { status, ...payload } = retainedPlan;
        const result = require('./forge-worker-result').formatResultBlock({ status, result_json: JSON.stringify(payload) });
        return { ...invocation, result, provider_called: false, replayed: true, final_evidence: evidence };
      }
    } else if (publicationRequest) require('./forge-unit-controller').validateResumedPublisher(scope.cwd, publicationRequest);
    // The observer is a Forge capability for the host adapter, never a tool argument.
    supervised = await supervision.supervise({ ...options.lifecycle,
      identity,
      route: options.resolvedDispatch,
      ...(planRequest ? { terminal: value => resumedPlanResult(value) !== null } : { terminal: options.terminalResult }),
      dispatchId: options.telemetryIdentity?.dispatchId ?? null,
      ...(options.nativeHostAdmission === undefined ? {} : {
        nativeHostAdmission: options.nativeHostAdmission, nativeHostRequest: options.nativeHostRequest,
      }),
    }, observer => {
      try {
        require('./forge-milestone-time-admission').assertOwnerTransportEntry(options);
        assertNativeReviewLeg(options);
        if (planRequest || publicationRequest) {
          try {
            if (planRequest) {
              handoffPlan('launch');
              startedPlan = planPublisher.beginResumedNativePlan(planRequest, planWitness);
            }
            else resumedPublication = require('./forge-unit-controller').registerResumedPublisher(scope.cwd, publicationRequest);
          } catch (error) {
            error.provider_called = false;
            throw error;
          }
        }
      } catch (error) { refused = error; throw error; }
      invoked = true;
      return invoke(invocation.args, invocation, observer);
    });
    observedProvider = supervised.provider_called;
    if (!supervised.ok) {
      await savePlanFailure(supervised.reason_code);
      const layer = refusalLayer(supervised.reason_code, refused, 'native-lifecycle');
      const outcome = { ...invocation, ok: false, result: null,
        reason_code: supervised.reason_code === 'native-terminal-unobserved' && options.invalidTerminalReason
          ? options.invalidTerminalReason : supervised.reason_code,
        provider_called: supervised.provider_called, lifecycle: supervised.lifecycle, ...hostIdentity(),
        final_evidence: { ...evidence, stage: 'invoked', provider_called: supervised.provider_called,
          duration_ms: Date.now() - started, native_lifecycle: supervised.lifecycle },
        diagnostic: { reason_code: supervised.reason_code, layer, ...(supervised.os_diagnostic?{os_diagnostic:{...supervised.os_diagnostic}}:{}) } };
      return refused && !invoked && supervised.provider_called === false && supervised.reason_code === refused.code
        && !supervised.lifecycle?.host_identity ? witnessNotInvoked(outcome, invocation, options, layer) : outcome;
    }
    const result = supervised.result;
    await assertGuard('after-invoke');
    assertBoundary('after-invoke');
    const readback = typeof options.readback === 'function'
      ? await options.readback(result, invocation)
      : null;
    await assertGuard('after-readback');
    assertBoundary('after-readback');
    if (readback != null && (typeof readback !== 'object' || Array.isArray(readback)
        || readback.model !== undefined && typeof readback.model !== 'string'
        || readback.source !== undefined && typeof readback.source !== 'string')) {
      throw Object.assign(new Error('native-readback-invalid'), { code: 'native-readback-invalid' });
    }
    if (planRequest) {
      planDeliveryAttempted = true;
      handoffPlan('return', { start: startedPlan, result: resumedPlanResult(result),
        providerCalled: supervised.provider_called, telemetry: invocation.telemetry });
      await planPublisher.acceptResumedNativePlan(planRequest, planWitness);
    } else if (publicationRequest) {
      const returned = typeof result === 'string' ? result : result?.finalText || result?.output || result?.text;
      const terminal = require('./forge-worker-result').classifyReturn(returned);
      if (terminal.shape === 'complete' && terminal.status === 'done') {
        const controller = require('./forge-unit-controller');
        // A supervised journal continuation may deliver the terminal result
        // through its retained handle, without calling a fresh native tool.
        const binding = resumedPublication || controller.readResumedPublisher(scope.cwd, publicationRequest);
        if (binding) controller.sealResumedPublisher(binding.owner, binding, supervision.digest(returned));
      }
    }
    const observed = readback && typeof readback === 'object' ? text(readback.model) : '';
    const source = readback && typeof readback === 'object' ? text(readback.source) : '';
    return {
      ...invocation,
      provider_called: supervised.provider_called,
      result,
      lifecycle: supervised.lifecycle,
      ...hostIdentity(),
      final_evidence: { ...evidence, stage: 'returned', provider_called: supervised.provider_called, duration_ms: Date.now() - started,
        model_observed: observed && source ? telemetryApi.code(observed) : null },
      telemetry: {
        ...invocation.telemetry,
        model_observed: observed && source ? observed : null,
        model_observed_source: observed && source ? source : null,
      },
    };
  } catch (error) {
    error = error && typeof error === 'object' ? error : {};
    await savePlanFailure(error.code || 'native-invocation-failed');
    return {
      ...invocation,
      ok: false,
      result: null,
      reason_code: telemetryApi.code(error.code, 'native-invocation-failed'),
      final_evidence: { ...evidence, stage: 'invoked', duration_ms: Date.now() - started,
        provider_called: observedProvider ?? (invoked ? (typeof error.provider_called === 'boolean' ? error.provider_called : 'unknown') : false),
        ...(supervised?.lifecycle?.host_identity ? { native_lifecycle: supervised.lifecycle } : {}) },
      provider_called: observedProvider ?? (invoked ? (typeof error.provider_called === 'boolean' ? error.provider_called : 'unknown') : false),
      diagnostic: { reason_code: telemetryApi.code(error.code, 'native-tool-callback-failed'),
        layer: refusalLayer(error.code, refused, 'native-tool') },
      hint: 'The native tool callback failed; inspect the host diagnostic channel.',
      ...(supervised?.lifecycle?.host_identity ? { lifecycle: supervised.lifecycle } : {}),
      ...hostIdentity(),
    };
  }
}

module.exports = {
  validateActiveCapabilities,
  observeClaudeAgentBinding,
  buildNativeInvocation,
  preflightNativeBinding,
  resumedPlanResult,
  invokeNative,
  notInvokedWitness,
  codexTaskName,
  humanTaskName,
};

Object.defineProperty(module.exports, 'consumeResumedPlanHandoff', { value: consumeResumedPlanHandoff });
