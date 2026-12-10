#!/usr/bin/env node
'use strict';

/**
 * Minimal stdio client for `codex app-server`.
 *
 * Exports: startAppServerTurn, encodeMessage, decodeLine.
 * CLI: prints usage only; the real probe is deliberately owned by T04.
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const liveness = require('./forge-sidecar-liveness');
const { createNotificationReducer } = require('./forge-appserver-liveness');
const { createLocalProof } = require('./forge-sidecar-local-proof');
const { diagnostic, observation } = require('./forge-sidecar-diagnostic');
const { code: closedCode } = require('./forge-attempt-telemetry');

const STDERR_TAIL_BYTES = 4096;
const DISCARDED_SAMPLE_LIMIT = 5;

// The ONLY TurnStatus that means the turn did what we asked. Measured, not assumed:
// `codex app-server generate-json-schema` (codex-cli 0.144.4) defines
// `v2/TurnStatus = ["completed","interrupted","failed","inProgress"]`, and
// `TurnCompletedNotification = {threadId, turn}` with `turn.id` and `turn.status`
// both REQUIRED. So three of the four statuses can legitimately ride a
// `turn/completed`, and treating the notification's arrival as success reports an
// interrupted or failed turn as `done` (S02 R15).
const TURN_STATUS_SUCCESS = 'completed';

// Retention caps (S02 R16). Everything the session accumulates for the caller grew
// without bound until the turn ended, so a long or hostile turn could grow memory
// without limit. Each cap is paired with a counter in the `retention` census below:
// a cap that truncates silently would replace an unbounded buffer with an unbounded
// LIE, which is the defect class this milestone exists to remove.
const RETENTION_LIMITS = Object.freeze({
  notifications: 5000,
  items: 5000,
  inboundRequests: 500,
  // A turn emits one of these. Anything past 50 is a flood, and the first ones are
  // the ones worth keeping (a match, if it exists, is among them).
  turnCompletions: 50,
  // One JSONL line. Codex items legitimately carry diffs and file contents, so this
  // is generous on purpose; it exists to stop an endless newline-free stream, not to
  // second-guess payload size.
  stdoutLineChars: 4 * 1024 * 1024,
});

// How long a timed-out session waits for the server to answer `turn/interrupt`
// before falling back to SIGKILL. Overridable only via `interruptGraceMs` in
// options, which is test-only in the same sense as forge-xllm's
// `heartbeatIntervalMs`: production never passes it. Deliberately NOT a pref —
// a pref is a contract someone has to maintain, and nobody would ever tune this.
const INTERRUPT_GRACE_MS = 2000;

// The outcome of the interrupt attempt is the ONLY thing that distinguishes
// "we asked the server to stop and it did" from "we killed it without warning".
// If this were absent, undefined, or a free-form sentence, those two would be
// indistinguishable in the reported error — which is the exact silent-failure
// shape this milestone exists to remove. Every value below is followed by the
// SIGKILL fallback: naming the outcome changes the record, never the fate.
const INTERRUPT_OUTCOMES = Object.freeze({
  ACKNOWLEDGED: 'acknowledged',
  ERROR: 'error',
  GRACE_EXPIRED: 'grace-expired',
  UNSENT: 'unsent',
  SKIPPED_NO_TURN_ID: 'skipped:no-turn-id',
});

// Liveness (S07): the neutral tracker of forge-sidecar-liveness is the PRIMARY kill
// authority of a turn (start 60s, silence 120/240s); `timeoutMs` is only the ceiling.
// String codes exist only on these two errors, which never carry `rpcError`, so they
// cannot be confused with the numeric JSON-RPC `code` of the RPC error path. Neither
// message may contain `terminated`/`timeout`/`network`: forge-classify-error reads
// those as transient and would retry a dead turn in place. A ceiling reached while
// still `starting` keeps the load-bearing `timeout after Ns` with no code at all.
const APPSERVER_LIVENESS_CODES = Object.freeze({
  SILENCE: 'appserver-anomalous-silence',
  BUDGET_EXCEEDED: 'budget-exceeded-while-active',
});
// Terminal failures of the requested route (S01/T04, issue 279), recognised from the
// pinned modelNotFound enum of the completion matched to THIS turn, or the
// explicit client-upgrade sentence in its error fields. Other values keep the
// generic failure. Like liveness codes these are closed strings and fixed messages;
// raw TurnError.message/additionalDetails never reach the error or the census.
const APPSERVER_TERMINAL_CODES = Object.freeze({
  MODEL_NOT_FOUND: 'model-not-found',
  CLIENT_UPGRADE_REQUIRED: 'codex-client-upgrade-required',
});
// Typed verdict for the app-server child closing with a NONZERO exit code while its
// turn was still unsettled (issue 440 R3). Narrow on purpose: signals, a zero exit,
// timeouts and cancellations keep their own untyped/typed paths. Unlike the liveness
// and terminal codes this is NOT a "fixed verdict" in forge-xllm: the message and the
// spliced stderr tail stay exactly as before, so transient classification is intact.
const APPSERVER_EXIT_CODES = Object.freeze({
  NONZERO_EXIT: 'appserver-exit-nonzero',
});
const APPSERVER_TERMINAL_MESSAGES = Object.freeze({
  MODEL_NOT_FOUND: 'forge-appserver-client: turn ended with status failed (modelNotFound)',
  CLIENT_UPGRADE_REQUIRED: 'forge-appserver-client: requested model requires a newer version of Codex; upgrade the app or CLI',
});
const CODEX_TERMINAL_ERROR_INFO = Object.freeze({
  modelNotFound: APPSERVER_TERMINAL_CODES.MODEL_NOT_FOUND,
});
// Only the explicit error sentence is evidence of this compatibility failure.
// Catalog absence, error-info enums and arbitrary object coercion are not.
function explicitCodexUpgrade(error) {
  if (!error || typeof error !== 'object') return false;
  return ['message', 'additionalDetails'].some(key => {
    const field = Object.getOwnPropertyDescriptor(error, key);
    if (!field || !Object.hasOwn(field, 'value') || typeof field.value !== 'string'
      || field.value.length > 8192) return false;
    const matches = value => typeof value === 'string' && value.length <= 8192
      && /^The '[^'\r\n]{1,200}' model requires a newer version of Codex\.(?:\s|$)/.test(value);
    if (matches(field.value)) return true;
    if (!field.value.trimStart().startsWith('{')) return false;
    try {
      const envelope = JSON.parse(field.value);
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return false;
      const inner = Object.getOwnPropertyDescriptor(envelope, 'error');
      if (!inner || !Object.hasOwn(inner, 'value') || !inner.value
        || typeof inner.value !== 'object' || Array.isArray(inner.value)) return false;
      const message = Object.getOwnPropertyDescriptor(inner.value, 'message');
      return !!message && Object.hasOwn(message, 'value') && matches(message.value);
    } catch (_) { return false; }
  });
}
// Only a `failed` turn can carry a terminal route failure; `interrupted` keeps its
// own generic message even if the server attached the marker.
const TURN_STATUS_FAILED = 'failed';
// Inbound server requests (S04/T02), classified by the inventory of
// docs/codex-schema-0.165.0.md (ServerRequest.json, codex-cli 0.165.0). Closed map:
// any other method is `unknown`. Every class is still refused with -32601; only
// `input` (a request for a human answer) also stops the turn, because a sidecar that
// keeps working after asking would decide by silence. Approvals keep following
// approvalPolicy and the gates, and never become functional questions.
const INBOUND_REQUEST_CLASSES = Object.freeze({
  'item/tool/requestUserInput': 'input',
  'mcpServer/elicitation/request': 'input',
  'item/commandExecution/requestApproval': 'approval',
  'item/fileChange/requestApproval': 'approval',
  'item/permissions/requestApproval': 'approval',
  applyPatchApproval: 'approval',
  execCommandApproval: 'approval',
  'item/tool/call': 'other',
  'account/chatgptAuthTokens/refresh': 'other',
  'attestation/generate': 'other',
});
const INBOUND_REQUEST_UNKNOWN = 'unknown';
// The input stop is the client's own fixed verdict, in the mould of the terminal
// codes: a string code, never `rpcError`, a fixed message free of
// `terminated`/`timeout`/`network`, and nothing the provider sent (params are never
// read, so they cannot reach the error, the diagnostic or the census).
const APPSERVER_INPUT_CODES = Object.freeze({
  INPUT_REQUIRED: 'appserver-input-required',
});
const APPSERVER_INPUT_MESSAGES = Object.freeze({
  INPUT_REQUIRED: 'forge-appserver-client: inbound input request refused; owner decision required',
});
const WINDOWS_CUSTODY_PROFILE = /^forge-custody-[a-f0-9]{32}$/;
const WINDOWS_CUSTODY_REFUSAL = 'appserver-windows-custody-profile-unproved';
const WINDOWS_CUSTODY_DISABLED_FEATURES = Object.freeze(['apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2']);

function custodyConfigMatches(config) {
  const servers = config?.mcp_servers;
  return config?.windows?.sandbox === 'mxc' && config.web_search === 'disabled' && config.agents?.enabled === false
    && WINDOWS_CUSTODY_DISABLED_FEATURES.every(name => config.features?.[name] === false)
    && (servers == null || typeof servers === 'object' && !Array.isArray(servers)
      && Object.values(servers).every(server => server?.enabled === false));
}

function custodyRuleLayersAreEmpty(layers) {
  if (!Array.isArray(layers) || !layers.length || layers.length > 64) return false;
  const folders = new Set();
  let hasUser = false, hasSession = false;
  for (const layer of layers) {
    const name = layer?.name;
    if (['user', 'system'].includes(name?.type)) {
      if (typeof name.file !== 'string' || !path.isAbsolute(name.file)) return false;
      if (name.type === 'user') hasUser = true;
      if (!layer.disabledReason) folders.add(path.dirname(name.file));
    } else if (name?.type === 'project') {
      if (typeof name.dotCodexFolder !== 'string' || !path.isAbsolute(name.dotCodexFolder)) return false;
      if (!layer.disabledReason) folders.add(name.dotCodexFolder);
    } else if (name?.type === 'sessionFlags') hasSession = true;
    else if (!['packagedDefaults', 'mdm', 'enterpriseManaged', 'legacyManagedConfigTomlFromFile',
      'legacyManagedConfigTomlFromMdm'].includes(name?.type)) return false;
  }
  if (!hasUser || !hasSession) return false;
  for (const folder of folders) {
    const ruleDir = path.join(folder, 'rules');
    let directory;
    try {
      const stat = fs.lstatSync(ruleDir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(ruleDir, fs.realpathSync.native(ruleDir)) !== '') return false;
      directory = fs.opendirSync(ruleDir);
      let count = 0, entry;
      while ((entry = directory.readSync()) !== null) {
        if (++count > 512 || entry.name.toLowerCase().endsWith('.rules')) return false;
      }
    } catch (error) {
      if (error.code !== 'ENOENT' || directory !== undefined) return false;
    } finally { directory?.closeSync(); }
  }
  return true;
}

async function custodyThreadFeaturesMatch(request, threadId) {
  const enabled = new Map();
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const result = await request('experimentalFeature/list', { threadId, limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(result?.data) || result.data.length > 100) return false;
    for (const row of result.data) {
      if (!WINDOWS_CUSTODY_DISABLED_FEATURES.includes(row?.name)) continue;
      if (enabled.has(row.name) || typeof row.enabled !== 'boolean') return false;
      enabled.set(row.name, row.enabled);
    }
    cursor = result.nextCursor;
    if (cursor == null) return WINDOWS_CUSTODY_DISABLED_FEATURES.every(name => enabled.get(name) === false);
    if (typeof cursor !== 'string' || !cursor || cursor.length > 8192) return false;
  }
  return false;
}
// Watchdog cadence. Overridable via `livenessIntervalMs` (test seam, like
// interruptGraceMs); production never passes it.
const LIVENESS_INTERVAL_MS = 1000;
// Local proof cadence (S07/T03): same default as runOwnedChild. The proof samples
// asynchronously into a cache; the watchdog tick only reads `current()`.
const LOCAL_PROOF_INTERVAL_MS = 15000;
// Host heartbeat (S07/T04): same cadence as forge-claude-sidecar's DEFAULT_PROGRESS_INTERVAL_MS
// (a local constant avoids loading the Claude adapter here; the test compares both).
// Distinct from forge-xllm's 15000 ms pid/orphan heartbeat, which is another channel.
const DEFAULT_PROGRESS_INTERVAL_MS = 30000;
// No pid, or a provider that cannot start: never a fabricated proof (S02 rule:
// unavailable/none allows the bounded tool extension up to 660000 ms).
const UNAVAILABLE_LOCAL_PROOF = Object.freeze({ capability: 'unavailable', proof: 'none' });

/** Only {capability, proof}, plus the opaque sample identity the tracker needs;
 * an invalid provider answer reads as unavailable instead of throwing inside the
 * watchdog tick (same shape as the Claude adapter). */
function currentLocalProof(provider) {
  try {
    const current = provider.current();
    const normalized = liveness.normalizeLocalProof(current);
    return Number.isFinite(current?.sampled_at_ms) ? { ...normalized, sampled_at_ms: current.sampled_at_ms } : normalized;
  } catch {
    return { ...UNAVAILABLE_LOCAL_PROOF };
  }
}

const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item);

// Pitfall 7: the app-server wire dialect is JSONL but does not use a jsonrpc
// member. Removing it here is intentional, rather than relying on callers to
// remember an easy-to-miss protocol difference.
function encodeMessage(message) {
  const wireMessage = { ...message };
  delete wireMessage.jsonrpc;
  return `${JSON.stringify(wireMessage)}\n`;
}

// stdout is the protocol channel (codex#7852), so an old banner or diagnostic
// must be observable instead of crashing the stream parser or disappearing.
function decodeLine(line) {
  const text = String(line);
  if (!text.trim()) return { discard: text };
  try {
    return { msg: JSON.parse(text) };
  } catch {
    return { discard: text };
  }
}

// Formal Codex context signals only. Keeping the original notification unchanged is
// intentional: the adapter, not this transport, owns interpretation and validation.
function isContextNotification(message) {
  if (!message || typeof message !== 'object'
      || (message.method !== 'item/started' && message.method !== 'item/completed')) return false;
  const item = message.params && message.params.item;
  return !!item && item.type === 'contextCompaction' && typeof item.id === 'string' && item.id.length > 0;
}

/**
 * `turn/start` requires `threadId`, and the id only exists AFTER `thread/start`
 * replies — S01 measured the refusal verbatim against the live 0.144.4 server:
 * `Invalid request: missing field \`threadId\``. A caller that must build its turn
 * params before calling us therefore cannot name the thread it is about to talk to.
 *
 * So `turnParams` is resolved late, in two accepted shapes (S02-PLAN decision 3):
 *  - a function `(threadId) => params` — the shape real consumers use (S02 runExecute,
 *    S05 runPlan), because they need the id inside nested fields we must not guess at;
 *  - a plain object — kept for retrocompat, with `threadId` injected when absent. An
 *    explicit `threadId` in the object is NEVER overwritten: a caller resuming a thread
 *    it started elsewhere is stating a fact we have no standing to correct.
 */
function resolveTurnParams(turnParams, threadId) {
  if (typeof turnParams === 'function') return turnParams(threadId);
  const params = { ...(turnParams || {}) };
  if (params.threadId === undefined && threadId !== undefined) params.threadId = threadId;
  return params;
}

/**
 * Keep the last `maxBytes` BYTES of `text` (S07 R3).
 *
 * `String.prototype.slice(-n)` counts UTF-16 code units, so `stderrTail.slice(-4096)`
 * under a constant named `..._BYTES` kept up to 4096 CODE UNITS — which for pt-BR
 * stderr (accented Latin-1 range: 2 bytes each) is up to ~8 KiB, and for emoji or CJK
 * diagnostics up to ~12–16 KiB. Renaming the constant to `_CHARS` was the other option
 * and was rejected: the cap exists to bound what we hold and report in memory, and
 * memory is measured in bytes. So the code is made to match the name, not the reverse.
 *
 * Cutting at an arbitrary byte offset can land mid-character, which would decode to
 * U+FFFD — the exact corruption S02 R14 fixed on stdout. The leading continuation
 * bytes (0b10xxxxxx) are therefore dropped, losing at most one partial character.
 */
function tailBytes(text, maxBytes) {
  const value = String(text);
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xC0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

function sessionError(message, details) {
  const error = new Error(`forge-appserver-client: ${message}`);
  if (details) Object.assign(error, details);
  return error;
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  // A detached POSIX child owns a process group. Killing only app-server leaks
  // tools it spawned; Windows has no negative-pid groups (codex#7852).
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false }); } catch { /* best effort */ }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
  }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

/**
 * Run one initialize/thread/turn conversation. All execution dependencies are
 * injected: this module intentionally neither imports forge-xllm nor reads prefs.
 */
function startAppServerTurn(options) {
  const opts = options || {};
  if (opts.signal && opts.signal.aborted) return Promise.reject(sessionError('app-server cancelled'));
  const {
    cmd,
    args = [],
    env = process.env,
    cwd,
    timeoutMs = 30000,
    interruptGraceMs,
    threadParams = {},
    turnParams = {},
    windowsCustodyProfile, windowsCustodyNetworkAccess = false,
    retentionLimits,
    onEvent,
    onSpawn,
    clock,
    livenessIntervalMs,
    livenessPolicy,
    onLiveness,
    // Local proof and loop detector (S07/T03), named exactly like runOwnedChild.
    proofRoots = [],
    localProofIgnore = [],
    localProofFactory,
    localProofIntervalMs,
    // Progress channel (S07/T04): snapshots carrying the versioned `liveness` block.
    onProgress,
    progressIntervalMs,
  } = opts;
  const custodyRequested = windowsCustodyProfile !== undefined;
  const custodyRefusalDetails = { code: WINDOWS_CUSTODY_REFUSAL, provider_called: false };
  if (custodyRequested && (process.platform !== 'win32' || typeof windowsCustodyProfile !== 'string'
    || typeof windowsCustodyNetworkAccess !== 'boolean'
    || !WINDOWS_CUSTODY_PROFILE.test(windowsCustodyProfile) || typeof cwd !== 'string' || !path.isAbsolute(cwd))) {
    return Promise.reject(sessionError(WINDOWS_CUSTODY_REFUSAL, custodyRefusalDetails));
  }
  if (!cmd || typeof cmd !== 'string') {
    return Promise.reject(sessionError('cmd is required'));
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(sessionError('timeoutMs must be a positive number'));
  }
  // Validated exactly like timeoutMs, but only WHEN SUPPLIED: absent means the
  // module default, and rejecting `undefined` would break every real caller.
  if (interruptGraceMs !== undefined && (!Number.isFinite(interruptGraceMs) || interruptGraceMs <= 0)) {
    return Promise.reject(sessionError('interruptGraceMs must be a positive number'));
  }
  const graceMs = interruptGraceMs === undefined ? INTERRUPT_GRACE_MS : interruptGraceMs;
  // Overridable for the same reason and in the same sense as interruptGraceMs: driving
  // a 5000-notification flood through a mock to prove the cap bites would trade a real
  // assertion for a slow one. Production never passes it; each supplied key is
  // validated exactly like timeoutMs, and an unknown key is a caller error rather than
  // a silently ignored setting.
  const limits = { ...RETENTION_LIMITS };
  if (retentionLimits !== undefined) {
    if (!retentionLimits || typeof retentionLimits !== 'object' || Array.isArray(retentionLimits)) {
      return Promise.reject(sessionError('retentionLimits must be an object'));
    }
    for (const [key, value] of Object.entries(retentionLimits)) {
      if (!Object.prototype.hasOwnProperty.call(RETENTION_LIMITS, key)) {
        return Promise.reject(sessionError(`unknown retentionLimits key: ${key}`));
      }
      if (!Number.isInteger(value) || value <= 0) {
        return Promise.reject(sessionError(`retentionLimits.${key} must be a positive integer`));
      }
      limits[key] = value;
    }
  }
  // Liveness seams, validated like interruptGraceMs: only WHEN SUPPLIED, before any
  // spawn. `livenessPolicy` can only tighten the locked defaults (normalizePolicy
  // ignores anything above them); a malformed one is a caller error, not a no-op.
  if (clock !== undefined && typeof clock !== 'function') {
    return Promise.reject(sessionError('clock must be a function'));
  }
  if (livenessIntervalMs !== undefined && (!Number.isFinite(livenessIntervalMs) || livenessIntervalMs <= 0)) {
    return Promise.reject(sessionError('livenessIntervalMs must be a positive number'));
  }
  if (onLiveness !== undefined && typeof onLiveness !== 'function') {
    return Promise.reject(sessionError('onLiveness must be a function'));
  }
  if (livenessPolicy !== undefined) {
    if (!livenessPolicy || typeof livenessPolicy !== 'object' || Array.isArray(livenessPolicy)) {
      return Promise.reject(sessionError('livenessPolicy must be an object'));
    }
    for (const [key, value] of Object.entries(livenessPolicy)) {
      if (!Object.prototype.hasOwnProperty.call(liveness.DEFAULTS, key)) {
        return Promise.reject(sessionError(`unknown livenessPolicy key: ${key}`));
      }
      if (!Number.isSafeInteger(value) || value <= 0) {
        return Promise.reject(sessionError(`livenessPolicy.${key} must be a positive integer`));
      }
    }
  }
  if (!isStringArray(proofRoots)) {
    return Promise.reject(sessionError('proofRoots must be an array of non-empty strings'));
  }
  if (!isStringArray(localProofIgnore)) {
    return Promise.reject(sessionError('localProofIgnore must be an array of non-empty strings'));
  }
  if (localProofFactory !== undefined && localProofFactory !== null && typeof localProofFactory !== 'function') {
    return Promise.reject(sessionError('localProofFactory must be a function'));
  }
  if (localProofIntervalMs !== undefined && (!Number.isFinite(localProofIntervalMs) || localProofIntervalMs <= 0)) {
    return Promise.reject(sessionError('localProofIntervalMs must be a positive number'));
  }
  if (onProgress !== undefined && typeof onProgress !== 'function') {
    return Promise.reject(sessionError('onProgress must be a function'));
  }
  if (progressIntervalMs !== undefined && (!Number.isFinite(progressIntervalMs) || progressIntervalMs <= 0)) {
    return Promise.reject(sessionError('progressIntervalMs must be a positive number'));
  }
  const progressMs = progressIntervalMs === undefined ? DEFAULT_PROGRESS_INTERVAL_MS : progressIntervalMs;
  const proofIntervalMs = localProofIntervalMs === undefined ? LOCAL_PROOF_INTERVAL_MS : localProofIntervalMs;
  const policy = liveness.normalizePolicy(livenessPolicy);
  const watchdogMs = livenessIntervalMs === undefined ? LIVENESS_INTERVAL_MS : livenessIntervalMs;
  // The tracker only enforces an integer ceiling; rounding up never kills earlier
  // than the backstop setTimeout below.
  const ceilingMs = Math.ceil(timeoutMs);

  return new Promise((resolve, reject) => {
    let child, retainedOwner;
    let settled = false;
    let timer = null;
    let watchdog = null;
    let proofTimer = null;
    let progressTimer = null;
    let failedTerminal = false;
    let stdoutBuffer = '';
    let stderrTail = '';
    let nextId = 1;
    // True once a line has overflowed `limits.stdoutLineChars`: the rest of that line,
    // up to and including its newline, is dropped rather than re-parsed as a fresh
    // (and guaranteed-unparseable) line.
    let skippingOversizedLine = false;
    // Once the timeout fires the session is TERMINAL. This latch is what makes that
    // true, and removing it is not cosmetic. It is now the SECOND guard against the
    // same pathology — the status check in the completion path is the first — and it
    // stays deliberately: belt and suspenders is the arbitrated posture here, and T01
    // measured that the two existing latch guards (the watcher and the explicit
    // pre-settle check) are already redundant with each other. What the latch alone
    // still owns is the MESSAGE: during the interrupt grace the session is doomed but
    // not settled, so without it the interrupted completion would settle first and
    // replace the load-bearing `timeout after Ns` with something classifyError reads
    // differently.
    let timedOut = false;
    // `turn/interrupt` params are {threadId, turnId} and BOTH are required, so both
    // must be visible to the timeout handler. They used to live inside the async IIFE,
    // where the timer could not see them at all.
    let threadId;
    let turnId;
    let turnIdSource;
    const pending = new Map();
    const items = [];
    const notifications = [];
    const inboundRequests = [];
    // The input-class records only, for the rejection of THIS turn. Separate from
    // `inboundRequests` so a retention already at its cap (an approval flood) can
    // never hide the request that stopped the turn: the cap is the same, and it is
    // always >= 1, so the first input record is always kept.
    const inputRequests = [];
    // A census, not a line counter. `count` used to cover only unparseable lines, so
    // the two shapes that actually indicate a protocol violation — valid JSON carrying
    // neither id nor method, and a response to an id nobody is waiting on — vanished
    // with no record at all. Those are precisely the class this counter exists to make
    // observable, so each drop now lands in a named bucket (D8: no silent discard).
    const discarded = {
      count: 0,
      kinds: {
        unparseable: 0, 'non-object': 0, 'no-id-no-method': 0, 'unmatched-response': 0,
        // A line that never ends. The bytes are dropped and the drop is named, in the
        // same census as every other stream-level discard (R16).
        'oversized-line': 0,
      },
      sample: [],
    };
    const discard = (kind, text) => {
      discarded.count += 1;
      discarded.kinds[kind] += 1;
      if (discarded.sample.length < DISCARDED_SAMPLE_LIMIT) discarded.sample.push(text);
    };
    // Same idiom one level up: `discarded` records what never made it out of the
    // stream, `retention` records what was HANDLED in full but not kept. The two are
    // separate because conflating them would report a delivered notification as a
    // protocol violation. Both are always present, including at zero — a census that
    // appears only when non-empty is indistinguishable from a broken counter.
    const retention = { limits: { ...limits }, dropped: { notifications: 0, items: 0, inboundRequests: 0, turnCompletions: 0 } };
    const keep = (list, value, bucket) => {
      if (list.length >= limits[bucket]) { retention.dropped[bucket] += 1; return false; }
      list.push(value);
      return true;
    };
    // Every turn/completed observed, recorded rather than collapsed into a boolean.
    // Deferring the match is not a stylistic choice: real servers (and every mock in
    // this repo) send the turn/start REPLY and the turn/completed notification in the
    // same stdout chunk, and the reply's continuation — the code that assigns turnId —
    // runs in a microtask AFTER the synchronous consumeStdout loop that handled both.
    // Matching at arrival time would therefore see turnId === undefined and reject a
    // perfectly legitimate completion. Matching at CHECK time sees the resolved id.
    const completions = [];
    const recordCompletion = (message) => {
      const params = message.params || {};
      const turn = params.turn || {};
      // Accessor order mirrors readTurnStatus in forge-xllm.js rather than inventing a
      // second convention: the schema requires params.turn, the flat fallback tolerates
      // an older/looser emitter without letting it fabricate a match.
      const id = typeof turn.id === 'string' ? turn.id
        : (typeof params.turnId === 'string' ? params.turnId : null);
      const status = typeof turn.status === 'string' ? turn.status
        : (typeof params.status === 'string' ? params.status : null);
      // Keep closed markers only. Error text is inspected for one explicit compatibility sentence, never retained.
      const info = turn.error && typeof turn.error === 'object' ? turn.error.codexErrorInfo : undefined;
      const marker = typeof info === 'string' && Object.hasOwn(CODEX_TERMINAL_ERROR_INFO, info) ? info : null;
      const terminalCode = explicitCodexUpgrade(turn.error) ? APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED : null;
      keep(completions, { id, status, ...(marker ? { codexErrorInfo: marker } : {}), ...(terminalCode ? { terminalCode } : {}) }, 'turnCompletions');
    };
    // The latch, derived. `null` means "no completion for THIS turn yet"; a record with
    // a non-success status is still a match — it ends the wait, it just does not end it
    // as a success. An absent id (null) can never equal a turnId string, so a
    // completion that does not name its turn never resolves this session.
    const matchedCompletion = () => {
      if (!turnId) return null;
      for (let i = completions.length - 1; i >= 0; i -= 1) {
        if (completions[i].id === turnId) return completions[i];
      }
      return null;
    };
    const completionCensus = () => {
      const matched = completions.filter(entry => turnId && entry.id === turnId).length;
      return {
        observed: completions.length,
        matched,
        ignored: completions.length - matched,
        dropped: retention.dropped.turnCompletions,
        records: completions.slice(),
      };
    };

    // Liveness state. The reducer is created here, at spawn, so `elapsed_ms` counts
    // from the spawn exactly like the backstop timer does. The clock is floored to
    // integer ms: observation() only accepts safe integers, and a fractional
    // performance.now() would null every counter and drop the `silence` block.
    const baseClock = typeof clock === 'function' ? clock : () => performance.now();
    const reducerClock = () => Math.floor(baseClock());
    // Loop detector: tool-item fingerprints (hashes only) since the last local write.
    // Only the proof's onWrite resets it: an item/completed (fileChange included) is
    // the provider's report, not a local filesystem delta, so it never counts.
    const progress = liveness.createProgressTracker();
    const reducer = createNotificationReducer({ clock: reducerClock, onToolCall: ({ fingerprint }) => {
      try { progress.toolCall(fingerprint); } catch { /* observer only */ }
    } });
    const tracker = liveness.createTracker(policy, ceilingMs);
    // Local proof of life over the app-server pid (decision 5). Replaced after the
    // spawn when a pid exists; sampled asynchronously, read synchronously.
    let proof = { current: () => UNAVAILABLE_LOCAL_PROOF, sample: () => Promise.resolve(), stop() {} };
    const sampleProof = () => {
      try { Promise.resolve(proof.sample()).catch(() => {}); } catch { /* best-effort sampling */ }
    };
    const livenessInputs = () => {
      const current = currentLocalProof(proof);
      let state;
      try { state = progress.state(); } catch { state = undefined; }
      // sampled_at_ms only reaches the tracker; decisions never carry it.
      return { localProof: { capability: current.capability, proof: current.proof,
        ...(current.sampled_at_ms === undefined ? {} : { sampled_at_ms: current.sampled_at_ms }) }, progress: state };
    };
    // Last published state (same shape as the S06 `liveness` block).
    let livenessView = { version: 1, state: 'starting', since_ms: 0, reason: null };
    const observe = (extra) => ({ ...reducer.snapshot(), ...extra });
    // Set only when the turn is finally settled, so a termination never shows in a
    // periodic snapshot taken while the interrupt grace is still running.
    let livenessTermination = null;
    // Every progress snapshot is observation() with the S06 `liveness` block: the
    // closed state/reason vocabulary and counters only, never fingerprints or text.
    const snapshot = () => {
      const current = reducer.snapshot();
      return observation({ ...current, phase: failedTerminal ? 'failed' : current.phase,
        liveness: livenessTermination ? { ...livenessView, termination: livenessTermination } : livenessView });
    };
    const emit = () => {
      if (!onProgress) return;
      try { Promise.resolve(onProgress(snapshot())).catch(() => {}); } catch { /* observer only */ }
    };
    // Evaluates current evidence, notifies onLiveness and republishes the view.
    // Shared by the watchdog tick and the success path so the final snapshot never
    // lags behind the last remote event (S06 R1).
    const refreshLiveness = () => {
      const inputs = livenessInputs();
      const decision = tracker.evaluate(reducer.snapshot(), inputs);
      const { transition } = decision;
      let published = false;
      if (transition) {
        if (!(transition.from === null && transition.to === 'starting')) {
          livenessView = { version: 1, state: transition.to, since_ms: transition.at_ms ?? null,
            reason: transition.reason ?? null };
          published = true;
        }
        // A loop carries only the repeat count and a 16-hex fingerprint prefix, as in
        // runOwnedChild: never the command, arguments or any item text.
        const loop = transition.to === 'slow-suspect' && transition.reason === 'no-progress'
          && typeof inputs.progress?.fingerprint === 'string';
        const event = loop ? { ...transition, progress: { repeats: inputs.progress.repeats,
          fingerprint_sha256: inputs.progress.fingerprint.slice(0, 16) } } : transition;
        // Best-effort observer: it never controls the session.
        try { Promise.resolve(onLiveness && onLiveness(event)).catch(() => {}); } catch { /* observer only */ }
      }
      return { result: decision.result, published };
    };

    const cleanup = () => {
      if (opts.signal) opts.signal.removeEventListener('abort', cancel);
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
      if (timer) clearTimeout(timer);
      timer = null;
      if (watchdog) clearInterval(watchdog);
      watchdog = null;
      if (proofTimer) clearInterval(proofTimer);
      proofTimer = null;
      if (progressTimer) clearInterval(progressTimer);
      progressTimer = null;
      try { if (typeof proof.stop === 'function') proof.stop(); } catch { /* best-effort */ }
      if (child && child.stdin) {
        try { child.stdin.end(); } catch { /* stream closed concurrently */ }
      }
    };
    const settle = (fn, value, stopChild) => {
      if (settled) return;
      settled = true;
      if (fn === reject) failedTerminal = true;
      emit();
      cleanup();
      if (stopChild && child) {
        if (!retainedOwner) killProcessTree(child);
        else if (fn === reject) {
          // The ChildProcess is the native keeper's proxy. A normal result
          // closes App Server stdin, and an abort stops only its owned Job.
          try { retainedOwner.stopRetainedTransport(child); }
          catch (error) { value.cleanup_reason_code = error.code || 'protected-owner-writer-unproven'; }
        }
      }
      fn(value);
    };
    const fail = (message, details, stopChild) => {
      const tail = tailBytes(stderrTail, STDERR_TAIL_BYTES);
      settle(reject, sessionError(message, { ...details, stderrTail: tail }), stopChild);
    };
    const cancel = () => fail('app-server cancelled', null, true);
    if (opts.signal) opts.signal.addEventListener('abort', cancel, { once: true });
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    const send = (message) => {
      if (settled || !child || !child.stdin || child.stdin.destroyed) return false;
      try {
        child.stdin.write(encodeMessage(message));
        return true;
      } catch (error) {
        fail(`write failed: ${error.message}`, null, true);
        return false;
      }
    };
    const request = (method, params) => new Promise((requestResolve, requestReject) => {
      const id = nextId++;
      pending.set(id, { resolve: requestResolve, reject: requestReject, method });
      if (!send({ id, method, params })) {
        pending.delete(id);
        // Named so the timeout handler can tell "the stream was already gone"
        // (UNSENT) from "the server answered with an RPC error" (ERROR). Additive
        // field only; no existing caller reads it.
        requestReject(sessionError(`could not send ${method}`, { unsent: true }));
      }
    });
    const rejectInboundRequest = (message) => {
      // Pitfall 6/#21982: id + method is a server request, never a response.
      // Closed record only (S04/T02): `params` is provider data and is never kept,
      // echoed or reported. The id survives only as a closed code or a safe integer,
      // the method only when it is in the inventory, and thread/turn come from this
      // session's own thread/start and turn, never from the request.
      const known = typeof message.method === 'string' && Object.hasOwn(INBOUND_REQUEST_CLASSES, message.method);
      const record = {
        id: Number.isSafeInteger(message.id) ? message.id : closedCode(message.id, null),
        method: known ? message.method : INBOUND_REQUEST_UNKNOWN,
        class: known ? INBOUND_REQUEST_CLASSES[message.method] : INBOUND_REQUEST_UNKNOWN,
        thread_id: closedCode(threadId, null),
        turn_id: closedCode(turnId, null),
      };
      // Retention is capped; the REPLY below is not. Refusing to answer a request we
      // chose not to remember would leave the server waiting forever.
      keep(inboundRequests, record, 'inboundRequests');
      send({ id: message.id, error: {
        code: -32601,
        message: `forge-appserver-client: inbound request refused: ${record.method}`,
      } });
      if (record.class !== 'input') return;
      if (inputRequests.length < limits.inboundRequests) inputRequests.push(record);
      // Refused first, then stopped through the one kill path. A completion that is
      // already matched but not yet settled loses to the latch set here.
      terminateTurn(() => inputError());
    };
    const handleMessage = (message) => {
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        discard('non-object', JSON.stringify(message));
        return;
      }
      if (Object.prototype.hasOwnProperty.call(message, 'id') && message.method) {
        rejectInboundRequest(message);
        return;
      }
      if (Object.prototype.hasOwnProperty.call(message, 'id')) {
        const waiter = pending.get(message.id);
        // A reply to an id we never sent (or already settled) is a protocol violation,
        // not noise: record it instead of returning into silence.
        if (!waiter) { discard('unmatched-response', JSON.stringify(message)); return; }
        pending.delete(message.id);
        if (message.error) {
          const upgrade = explicitCodexUpgrade(message.error);
          const rpcError = upgrade
            ? sessionError(APPSERVER_TERMINAL_MESSAGES.CLIENT_UPGRADE_REQUIRED.replace(/^forge-appserver-client: /, ''), {
              code: APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED,
              diagnostic: diagnostic(APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED),
            })
            : sessionError(message.error.message || `JSON-RPC error ${message.error.code}`, {
              code: message.error.code, rpcError: message.error,
            });
          waiter.reject(rpcError);
        } else {
          waiter.resolve(message.result);
        }
        return;
      }
      if (message.method) {
        // Liveness first: the reducer decides what is remote; it never throws.
        reducer.push(message);
        keep(notifications, message, 'notifications');
        if (message.method === 'item/completed') keep(items, message.params == null ? message : message.params, 'items');
        // First non-empty source wins, and which one won is recorded rather than
        // inferred: turn/started can arrive BEFORE the turn/start reply, so silently
        // preferring one would make the captured id depend on server timing.
        if (message.method === 'turn/started' && !turnId) {
          const startedId = message.params && message.params.turn ? message.params.turn.id : undefined;
          if (startedId) { turnId = startedId; turnIdSource = 'turn/started'; }
        }
        try { if (typeof onEvent === 'function') onEvent(message); } catch { /* observer cannot control session */ }
        if (message.method === 'turn/completed') recordCompletion(message);
        return;
      }
      // Valid JSON object with neither id nor method: routable by nothing, and until
      // now dropped off the end of this function without a trace.
      discard('no-id-no-method', JSON.stringify(message));
    };
    const consumeStdout = (flush) => {
      let index;
      if (skippingOversizedLine) {
        const end = stdoutBuffer.indexOf('\n');
        if (end === -1) { stdoutBuffer = ''; return; }
        stdoutBuffer = stdoutBuffer.slice(end + 1);
        skippingOversizedLine = false;
      }
      while ((index = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, index);
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        const decoded = decodeLine(line);
        if (decoded.discard !== undefined) discard('unparseable', decoded.discard);
        else handleMessage(decoded.msg);
      }
      if (flush && stdoutBuffer) {
        const decoded = decodeLine(stdoutBuffer);
        stdoutBuffer = '';
        if (decoded.discard !== undefined) discard('unparseable', decoded.discard);
        else handleMessage(decoded.msg);
      }
      // Whatever is left is an INCOMPLETE line. Held forever it is an unbounded
      // buffer, so past the cap it is dropped — with a named record and a readable
      // prefix, because a stream that grows past 4 MiB with no newline is a symptom
      // somebody will have to diagnose from this error alone.
      if (!skippingOversizedLine && stdoutBuffer.length > limits.stdoutLineChars) {
        discard('oversized-line', stdoutBuffer.slice(0, 200));
        stdoutBuffer = '';
        skippingOversizedLine = true;
      }
    };

    try {
      const memberScope = require('./forge-execution-batch').currentMemberProcessScope();
      const ownerScope = require('./forge-protected-owner-activity').currentScope();
      const spawnProvider = memberScope ? memberScope.spawn : ownerScope ? ownerScope.spawn : spawn;
      if (!memberScope && ownerScope?.retainsInterruptedProducer) retainedOwner = ownerScope;
      child = spawnProvider(cmd, [...args, 'app-server'], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      if (String(error.code || '').startsWith('batch-')) { reject(error); return; }
      const executableRefusal = retainedOwner && error.code === 'interrupted-sidecar-executable-unproved'
        && error.provider_called === false;
      fail(`spawn failed: ${error.message}`, executableRefusal
        ? { code: error.code, provider_called: false } : null, false);
      return;
    }
    // The pid must escape this module the moment it exists: the adapter's heartbeat
    // (S02 decision 9, timer-driven) and the orphan reaper both key on it, and today
    // the pid is only visible here. Called exactly once, wrapped like onEvent — an
    // observer that throws does not get to take the session down with it.
    try { if (typeof onSpawn === 'function') onSpawn(child.pid); } catch { /* observer cannot control session */ }
    // The tools the app-server runs are its descendants or write into the writable
    // roots, so the S02 provider measures them through this pid. Without a pid, or
    // with a provider that throws or answers malformed, the proof stays unavailable.
    if (Number.isSafeInteger(child.pid)) {
      try {
        const provider = (localProofFactory || createLocalProof)({ pid: child.pid, roots: proofRoots.slice(),
          ignore: { prefixes: localProofIgnore.slice() }, clock: reducerClock, intervalMs: proofIntervalMs,
          onWrite: () => { try { progress.write(); } catch { /* observer only */ } } });
        if (provider && typeof provider.current === 'function' && typeof provider.sample === 'function') {
          proof = provider;
        }
      } catch { /* a provider that cannot start leaves the proof unavailable */ }
      proofTimer = setInterval(sampleProof, proofIntervalMs);
      if (typeof proofTimer.unref === 'function') proofTimer.unref();
      sampleProof();
    }
    // Initial snapshot (starting/0), then the periodic heartbeat. Transitions are
    // published immediately by the watchdog, the final one by settle().
    emit();
    if (onProgress) {
      progressTimer = setInterval(emit, progressMs);
      if (typeof progressTimer.unref === 'function') progressTimer.unref();
    }
    child.on('error', error => fail(`spawn failed: ${error.code || error.message}`, null, true));
    child.stdin.on('error', () => { /* close/error is diagnosed by request or child exit */ });
    // Decode across chunk boundaries: a multibyte character split between two reads
    // decodes to U+FFFD if each chunk is toString()'d on its own. JSON's structural
    // characters are ASCII so parsing survives, which is exactly why the corruption is
    // silent — it lands inside string CONTENT (agentMessage text, pt-BR summaries).
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    child.stdout.on('data', chunk => { stdoutBuffer += stdoutDecoder.write(chunk); consumeStdout(false); });
    child.stdout.on('end', () => { stdoutBuffer += stdoutDecoder.end(); consumeStdout(true); });
    child.stderr.on('data', chunk => {
      stderrTail += stderrDecoder.write(chunk);
      // Byte-counted like the constant says (R3): the old code trimmed at 2x the cap in
      // UTF-16 code units, so accented stderr was held at roughly twice the intended
      // size before the report-time slice trimmed it again, also in code units.
      if (Buffer.byteLength(stderrTail, 'utf8') > STDERR_TAIL_BYTES * 2) {
        stderrTail = tailBytes(stderrTail, STDERR_TAIL_BYTES * 2);
      }
    });
    child.on('close', (code, signal) => {
      // `timedOut` and not merely `settled`: during the interrupt grace the session is
      // already doomed but NOT yet settled, so a child that dies in that window would
      // win the race and replace "timeout after Ns" with an exit message. That would
      // lose the terminal classification measured in forge-xllm's classifyErrorClass.
      //
      // The third clause closes S07 R1, and the window it closes is REAL, not
      // theoretical: settlement is not synchronous with the arrival of turn/completed.
      // The notification is recorded in handleMessage, but the code that settles waits
      // on a 5ms polling interval, so between "the turn finished successfully" and
      // "the promise resolved" there are up to ~5ms in which this handler would fire
      // and reject a SUCCESSFUL turn with an exit message. Every mock in this repo
      // hides it by sleeping 50ms before exiting; a server that exits promptly does
      // not. `pending.size === 0` keeps the guard honest — with a request still
      // outstanding the child's exit means that request will never be answered, and
      // staying silent there would trade a wrong error for a hang until the timeout.
      if (!settled && !timedOut && !(matchedCompletion() && pending.size === 0)) {
        const nonzeroExit = !signal && Number.isInteger(code) && code !== 0;
        fail(`app-server exited ${signal ? `by signal ${signal}` : `with code ${code}`}`,
          nonzeroExit ? { code: APPSERVER_EXIT_CODES.NONZERO_EXIT } : null, false);
      }
    });
    const secondsOf = ms => Number((ms / 1000).toFixed(3));
    /**
     * The ONE kill path of a turn: backstop timer, liveness kill and the tracker's
     * ceiling all go through here. `buildError()` returns {message, details} and is
     * evaluated synchronously at the kill moment; the standard interrupt/census
     * fields are added once the interrupt outcome is known.
     */
    const terminateTurn = (buildError) => {
      if (settled || timedOut) return;
      // Set FIRST, before anything that can await: every guard below reads it, and a
      // notification processed while this handler is suspended must already see it.
      timedOut = true;
      if (watchdog) { clearInterval(watchdog); watchdog = null; }
      // Only the final snapshot may carry the termination; stop the periodic ones.
      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
      const built = buildError();
      const finish = (outcome) => {
        if (liveness.TERMINATIONS.includes(built.termination)) livenessTermination = built.termination;
        fail(built.message, {
          ...built.details,
          timeoutMs,
          interrupt: outcome,
          turnId: turnId || null,
          turnIdSource: turnIdSource || null,
          turnCompletions: completionCensus(),
          retention,
          discarded,
        }, true);
      };

      // Both params are required by TurnInterruptParams, so with no turn observed there
      // is nothing well-formed to send. The kill still happens — the skip is recorded,
      // not converted into an excuse for doing nothing.
      if (!threadId || !turnId) { finish(INTERRUPT_OUTCOMES.SKIPPED_NO_TURN_ID); return; }

      let graceTimer = null;
      const attempt = request('turn/interrupt', { threadId, turnId });
      // If the grace timer wins the race, this rejection arrives with nobody listening
      // and modern Node terminates the process on unhandledRejection. The race below
      // does not count as a listener once it has already resolved.
      attempt.catch(() => { /* outcome is decided by the race; see GRACE_EXPIRED */ });
      const classified = attempt.then(
        () => INTERRUPT_OUTCOMES.ACKNOWLEDGED,
        (error) => (error && error.unsent ? INTERRUPT_OUTCOMES.UNSENT : INTERRUPT_OUTCOMES.ERROR),
      );
      const graced = new Promise((graceResolve) => {
        graceTimer = setTimeout(() => graceResolve(INTERRUPT_OUTCOMES.GRACE_EXPIRED), graceMs);
      });
      Promise.race([classified, graced]).then((outcome) => {
        if (graceTimer) clearTimeout(graceTimer);
        finish(outcome);
      });
    };
    // Ceiling. The watchdog passes the decision that already won; the backstop
    // classifies with the state that held WITHOUT the ceiling through the same
    // tracker derivation as the watchdog, earned extension included (same as the
    // Claude adapter). A live stream at the ceiling is `budget-exceeded-while-active`;
    // a ceiling reached while still `starting` keeps the load-bearing message, no code.
    const ceilingError = (decision) => {
      const view = decision || tracker.assess(reducer.snapshot(), livenessInputs());
      const kind = decision ? decision.termination
        : liveness.classifyTermination({ cause: 'ceiling', state: view.state });
      const active = kind === APPSERVER_LIVENESS_CODES.BUDGET_EXCEEDED;
      if (livenessView.state !== view.state) {
        livenessView = { version: 1, state: view.state, since_ms: livenessView.since_ms, reason: view.reason ?? null };
      }
      const seconds = secondsOf(timeoutMs);
      return {
        termination: kind || null,
        // `timeout after Ns` is load-bearing. classifyErrorClass forces `terminal` only
        // for the agy message; this one reaches classifyError, which returns
        // {kind:'unknown', retry:false} => terminal. A different string can be read as
        // `transient` and get a hung turn retried in place. Do not reword it.
        message: active ? `budget exceeded while active after ${seconds}s` : `timeout after ${seconds}s`,
        details: {
          ...(active ? { code: APPSERVER_LIVENESS_CODES.BUDGET_EXCEEDED } : {}),
          liveness: { version: 1, termination: kind || null, state: view.state, reason: view.reason ?? null },
          diagnostic: diagnostic(active ? 'budget-exceeded-while-active' : 'provider-timeout', {
            observation: observe({ liveness: kind ? { ...livenessView, termination: kind } : livenessView }),
          }),
        },
      };
    };
    // Liveness kill (dead-start / dead-silence). The `silence` block follows the
    // Claude adapter so observation() keeps it and recovery can read
    // `cause: 'indeterminate'` (every tool kill carries threshold_ms = deadMs).
    const silenceError = (result) => {
      const silence = { dimension: result.dimension, window_ms: result.window_ms, threshold_ms: result.threshold_ms,
        policy: liveness.POLICY, source: policy.source, cause: 'indeterminate' };
      if (livenessView.state !== 'dead') {
        livenessView = { version: 1, state: 'dead', since_ms: reducer.snapshot().elapsed_ms, reason: result.reason ?? null };
      }
      return {
        termination: result.termination,
        message: `anomalous silence (${result.termination}) after ${secondsOf(result.window_ms)}s`,
        details: {
          code: APPSERVER_LIVENESS_CODES.SILENCE,
          liveness: { version: 1, termination: result.termination, state: 'dead', reason: result.reason ?? null,
            extension_ms: result.extension_ms ?? null,
            proof: result.proof_capability === undefined ? null
              : { capability: result.proof_capability, proof: result.proof } },
          diagnostic: diagnostic('anomalous-silence', {
            observation: observe({ silence, liveness: { ...livenessView, termination: result.termination } }),
          }),
        },
      };
    };
    // Input stop (S04/T02): the turn asked for a human answer that this client never
    // gives. Fixed message and closed code, the input-class records only, and a
    // closed diagnostic with counters. No liveness termination: the stream was alive.
    const inputError = () => ({
      termination: null,
      message: APPSERVER_INPUT_MESSAGES.INPUT_REQUIRED.replace(/^forge-appserver-client: /, ''),
      details: {
        code: APPSERVER_INPUT_CODES.INPUT_REQUIRED,
        inboundRequests: inputRequests.map(record => ({ ...record })),
        diagnostic: diagnostic(APPSERVER_INPUT_CODES.INPUT_REQUIRED, { observation: observe({ phase: 'failed' }) }),
      },
    });
    // Backstop: the real-time ceiling, independent of the injected clock.
    timer = setTimeout(() => terminateTurn(() => ceilingError()), timeoutMs);
    // Primary authority: the neutral tracker over the reducer snapshot plus the
    // cached local proof and the loop detector state (synchronous, no I/O).
    watchdog = setInterval(() => {
      // A matched completion is about to settle on the 5ms poll; never kill it. Only once
      // the startup RPCs have resolved: with turn/start still unanswered settlement is
      // not imminent, and skipping here would disable the silence deadline.
      if (settled || timedOut || (matchedCompletion() && pending.size === 0)) return;
      let refreshed;
      try { refreshed = refreshLiveness(); } catch { return; }
      const { result, published } = refreshed;
      if (published) emit();
      if (!result.kill) return;
      if (result.cause === 'liveness') terminateTurn(() => silenceError(result));
      else if (result.cause === 'ceiling') terminateTurn(() => ceilingError(result));
    }, watchdogMs);
    if (typeof watchdog.unref === 'function') watchdog.unref();

    (async () => {
      try {
        const initializeResult = await request('initialize', { clientInfo: { name: 'forge-appserver-client', version: '1' },
          ...(custodyRequested ? { capabilities: { experimentalApi: true } } : {}) });
        if (!send({ method: 'initialized', params: {} })) throw sessionError('could not send initialized');
        if (custodyRequested) {
          const effective = await request('config/read', { cwd, includeLayers: true }).catch(() => null);
          const managed = await request('configRequirements/read', null).catch(() => null);
          // The App Server does not expose the effective ExecPolicy entries.
          // Enroll only when the selected trusted layers carry no rule files
          // and configuration reports no managed requirements.
          if (!custodyConfigMatches(effective?.config) || managed?.requirements !== null
            || !custodyRuleLayersAreEmpty(effective?.layers)) {
            fail(WINDOWS_CUSTODY_REFUSAL, custodyRefusalDetails, true);
            return;
          }
        }
        const threadStartResult = await request('thread/start', threadParams);
        threadId = threadStartResult && threadStartResult.thread ? threadStartResult.thread.id : undefined;
        const resolvedTurnParams = resolveTurnParams(turnParams, threadId);
        if (custodyRequested) {
          const profile = threadStartResult?.activePermissionProfile;
          const ready = await request('windowsSandbox/readiness', null).catch(() => null);
          const actualCwd = threadStartResult?.cwd;
          if (profile?.id !== windowsCustodyProfile || profile.extends !== ':workspace'
            || threadStartResult?.sandbox?.type !== 'workspaceWrite'
            || threadStartResult.sandbox.networkAccess !== windowsCustodyNetworkAccess || ready?.status !== 'ready'
            || typeof actualCwd !== 'string' || !path.isAbsolute(actualCwd) || path.relative(cwd, actualCwd) !== ''
            || !threadId || resolvedTurnParams.threadId !== threadId
            || Object.hasOwn(resolvedTurnParams, 'sandboxPolicy') || Object.hasOwn(resolvedTurnParams, 'cwd')) {
            fail(WINDOWS_CUSTODY_REFUSAL, custodyRefusalDetails, true);
            return;
          }
          if (!await custodyThreadFeaturesMatch(request, threadId).catch(() => false)) {
            fail(WINDOWS_CUSTODY_REFUSAL, custodyRefusalDetails, true);
            return;
          }
        }
        // From here on, non-lifecycle notifications are remote evidence (decision 2).
        reducer.turnSent();
        const turnResult = await request('turn/start', resolvedTurnParams);
        // Second source. Only fills the gap left by turn/started, so a server that
        // notified first keeps its attribution instead of having it overwritten.
        if (!turnId && turnResult && turnResult.turn && turnResult.turn.id) {
          turnId = turnResult.turn.id;
          turnIdSource = 'turn/start';
        }
        let completion = matchedCompletion();
        if (!completion) {
          completion = await new Promise((done, failWait) => {
            const watch = setInterval(() => {
              // `timedOut` is checked alongside `settled` because the interrupt grace is
              // a window where the session is doomed but not yet settled. A
              // turn/completed arriving there would otherwise reach done() and resolve.
              if (settled || timedOut) { clearInterval(watch); failWait(sessionError('session ended before turn completed')); }
              else {
                const found = matchedCompletion();
                if (found) { clearInterval(watch); done(found); }
              }
            }, 5);
          });
        }
        // Explicit, not a consequence of the ordering above: ordering does not survive
        // the next refactor, and the cost of it not surviving is a timeout reported as
        // a success.
        // Explicit, not a consequence of the ordering above: ordering does not survive
        // the next refactor, and the cost of it not surviving is a timeout reported as a
        // success. Measured during T01: with BOTH this guard and the watcher guard
        // removed, the interrupt-then-completed scenario resolves instead of rejecting.
        if (timedOut) return;
        // Republish the view before the terminal snapshot (S06 R1).
        try { refreshLiveness(); } catch { /* observer only */ }
        // The turn ENDED — that is all the notification proves. Whether it ended the
        // way we asked is `status`, and only `completed` is success (S02 R15): the
        // schema admits `interrupted`, `failed` and `inProgress` on this same
        // notification, and resolving on any of them reports a turn that was killed or
        // that errored as a `done` unit. `null` is here too: a completion with no
        // readable status is not evidence of success, and calling it one would be the
        // same optimism readTurnStatus refuses.
        // A terminal failure of the requested route is recognised here, BEFORE
        // forge-xllm sees the error: the fixed message and closed code keep the
        // stderr tail out of the message and the keyword heuristic out of the class.
        if (completion.status === TURN_STATUS_FAILED && (completion.terminalCode || completion.codexErrorInfo)) {
          const code = completion.terminalCode || CODEX_TERMINAL_ERROR_INFO[completion.codexErrorInfo];
          const fixed = code === APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED
            ? APPSERVER_TERMINAL_MESSAGES.CLIENT_UPGRADE_REQUIRED : APPSERVER_TERMINAL_MESSAGES.MODEL_NOT_FOUND;
          fail(fixed.replace(/^forge-appserver-client: /, ''), {
            code,
            ...(completion.codexErrorInfo ? { codexErrorInfo: completion.codexErrorInfo } : {}),
            turnStatus: completion.status,
            turnId: turnId || null,
            turnCompletions: completionCensus(),
            // Counters only, with the same terminal phase the final snapshot reports.
            diagnostic: diagnostic(code, { observation: observe({ phase: 'failed' }) }),
          }, true);
          return;
        }
        if (completion.status !== TURN_STATUS_SUCCESS) {
          fail(`turn ended with status ${completion.status === null ? 'unknown' : completion.status}`, {
            turnStatus: completion.status,
            turnId: turnId || null,
            turnCompletions: completionCensus(),
          }, true);
          return;
        }
        settle(resolve, {
          initializeResult,
          threadStartResult,
          turnResult,
          items,
          notifications,
          contextNotifications: notifications.filter(isContextNotification),
          inboundRequests,
          discarded,
          // Additive, and never omitted when empty: a caller must be able to tell "kept
          // everything" from "this field is not reported".
          retention,
          turnStatus: completion.status,
          turnCompletions: completionCensus(),
          stderrTail: tailBytes(stderrTail, STDERR_TAIL_BYTES),
        }, true);
      } catch (error) {
        // `timedOut` as well as `settled`, for the same reason as child.on('close'):
        // the watcher above rejects as soon as the latch trips, and during the grace the
        // session is not settled yet — so this handler would win the race and report
        // "session ended before turn completed" INSTEAD of the timeout, losing both the
        // interrupt outcome and the terminal classification. Measured: without this
        // guard the anchored timeout assertion fails with exactly that message.
        if (!settled && !timedOut) {
          const message = error && error.message ? error.message.replace(/^forge-appserver-client: /, '') : String(error);
          const upgrade = error?.code === APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED
            && error.diagnostic?.reason === APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED;
          fail(message, upgrade ? { code: APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED,
            diagnostic: diagnostic(APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED) }
            : error && error.code !== undefined ? { code: error.code, rpcError: error.rpcError } : null, true);
        }
      }
    })();
  });
}

module.exports = {
  startAppServerTurn,
  WINDOWS_CUSTODY_DISABLED_FEATURES,
  encodeMessage,
  decodeLine,
  isContextNotification,
  resolveTurnParams,
  // Exported so tests and smoke Section 98 bind to the CONSTANT, never to the literal
  // string. Bound to a literal, a rename would pass silently and the enum would be
  // decoration.
  INTERRUPT_OUTCOMES,
  INTERRUPT_GRACE_MS,
  APPSERVER_LIVENESS_CODES,
  APPSERVER_TERMINAL_CODES,
  explicitCodexUpgrade,
  APPSERVER_EXIT_CODES,
  APPSERVER_TERMINAL_MESSAGES,
  CODEX_TERMINAL_ERROR_INFO,
  INBOUND_REQUEST_CLASSES,
  APPSERVER_INPUT_CODES,
  APPSERVER_INPUT_MESSAGES,
  LIVENESS_INTERVAL_MS,
  LOCAL_PROOF_INTERVAL_MS,
  DEFAULT_PROGRESS_INTERVAL_MS,
  // Same reason as INTERRUPT_OUTCOMES: tests bind to the constant, never the literal.
  RETENTION_LIMITS,
  TURN_STATUS_SUCCESS,
  STDERR_TAIL_BYTES,
  tailBytes,
};

if (require.main === module) {
  process.stderr.write('Usage: require(\'./forge-appserver-client\').startAppServerTurn(options)\n');
  process.exitCode = 2;
}
