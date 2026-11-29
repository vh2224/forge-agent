'use strict';

// This is an injected host-adapter seam, not a claim that any native host exposes
// observation, cancellation or reattachment APIs. A policy cutoff cannot kill a writer.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const liveness = require('./forge-sidecar-liveness');
const { ceilingFromRoute } = require('./forge-worker-timeout');
const { writeJsonAtomic } = require('./forge-surgical-reset');
const { key } = require('./forge-code-roots');
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
function fail(code) { throw Object.assign(new Error(code), { code }); }
// Closed diagnostic data only. No message, path, packet, token or raw stack.
function failureOSDiagnostic(error){
  try{const value=error&&Object.getOwnPropertyDescriptor(error,'os_diagnostic')?.value;if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))return null;
  const result={},field=key=>{const d=Object.getOwnPropertyDescriptor(value,key);return d&&Object.hasOwn(d,'value')?d.value:undefined;};
  for(const key of ['action','spawn_code','signal','typed_error','exception_type']){const v=field(key);if(v===null||typeof v==='string'&&/^[A-Za-z0-9_.-]{1,160}$/.test(v))result[key]=v;}
  for(const key of ['status','hresult','stderr_captured_bytes','stdout_captured_bytes']){const v=field(key);if(v===null||Number.isSafeInteger(v))result[key]=v;}
  for(const key of ['stderr_captured_sha256','stdout_captured_sha256']){const v=field(key);if(typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))result[key]=v;}
  const index=field('item_index');if(index===null||Number.isSafeInteger(index)&&index>=0&&index<=2)result.item_index=index;const truncated=field('stderr_may_be_truncated');if(typeof truncated==='boolean')result.stderr_may_be_truncated=truncated;
  return Object.keys(result).length?Object.freeze(result):null;}catch{return null;}
}
const systemClock = { wall: Date.now, monotonic: () => performance.now(), setTimeout, clearTimeout };

function hostAdmission(options) {
  if (options.nativeHostAdmission === undefined) return null;
  return require('./forge-native-host-bridge').assertNativeAdmission(options.nativeHostAdmission, options.nativeHostRequest);
}

function journalStore(journal, identity, options = {}) {
  const admission = hostAdmission(options);
  if (!journal) return null;
  const root = path.resolve(journal.root || ''), file = path.resolve(journal.file || '');
  if (typeof journal.authorize !== 'function' || journal.authorize({ root, file, identity }) !== true) fail('native-journal-authority-required');
  // A host explicitly selects an already validated external evidence directory.
  // Recheck physical containment on every operation; never create its parent.
  const validate = () => {
    if (!journal.root || !journal.file || key(path.dirname(file)) !== key(root)
        || key(fs.realpathSync.native(root)) !== key(root) || fs.lstatSync(root).isSymbolicLink()) fail('native-journal-path');
    if (fs.existsSync(file) && (fs.lstatSync(file).isSymbolicLink()
        || !fs.statSync(file).isFile() || key(fs.realpathSync.native(file)) !== key(file))) fail('native-journal-path');
  };
  validate();
  const admittedWrite = (state, staging, action) => {
    if (!admission) return action();
    const bytes = Buffer.byteLength(JSON.stringify(state));
    const reservation = admission.reserve('lifecycle-journal', bytes, file, staging);
    try { action(); admission.commit(reservation); }
    catch (error) { admission.reconcile(reservation); throw error; }
  };
  return {
    reference: digest(identity + '\0' + file),
    read() { validate(); if (!fs.existsSync(file)) return null;
      if (fs.statSync(file).size > 32768) fail('native-journal-size');
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail('native-journal-invalid'); } },
    create(state) { validate();
      admittedWrite(state, [], () => { try { fs.writeFileSync(file, JSON.stringify(state), { flag: 'wx', mode: 0o600 }); }
        catch { fail('native-journal-collision'); } }); },
    save(state) { validate();
      if (fs.existsSync(path.join(root, `.${path.basename(file)}.${process.pid}.tmp`))) fail('native-journal-temp-collision');
      admittedWrite(state, [path.join(root, `.${path.basename(file)}.${process.pid}.tmp`)], () => writeJsonAtomic(file, state)); },
  };
}

// Journals written before host identity existed have no key and resume as before.
function savedHostIdentity(previous, wall, dispatchId) {
  if (previous.host_identity === undefined || previous.host_identity === null) return true;
  const saved = require('./forge-agent-identity').normalizeHostIdentity(previous.host_identity);
  return saved !== null && saved.observed_ms <= wall - previous.start_wall_ms && saved.dispatch_id === dispatchId;
}

async function supervise(options, invoke) {
  const { identity, terminal, adapter = null } = options;
  if (!/^[a-f0-9]{64}$/.test(identity || '') || typeof terminal !== 'function') fail('native-lifecycle-contract-required');
  const clock = options.clock || systemClock, wall = clock.wall(), mono = clock.monotonic();
  if (!Number.isSafeInteger(wall) || wall < 0 || !Number.isFinite(mono) || mono < 0) fail('native-clock-inconsistent');
  const ceiling = ceilingFromRoute(options.route), policy = liveness.normalizePolicy(options.policy);
  // Trusted request binding for an observed host identity; unsafe values bind nothing.
  const dispatchId = require('./forge-attempt-telemetry').dispatchCode(options.dispatchId);
  // Native-host handles are validated before any lifecycle journal creation.
  const admission = hostAdmission(options);
  const store = journalStore(options.journal, identity, options), previous = store?.read();
  const caps = Object.fromEntries(['result', 'remote_events', 'open_tools', 'cancel', 'resume', 'stop_proof']
    .map(key => [key, adapter?.capabilities?.[key] === true ? 'available' : 'unknown']));
  let state = { schema_version: 1, identity, start_wall_ms: wall, last_wall_ms: wall,
    deadline_wall_ms: wall + ceiling.ms, ceiling_ms: ceiling.ms, tier: ceiling.tier,
    policy, capabilities: caps, phase: 'started', sequence: -1, first_remote_ms: null,
    last_remote_ms: null, open_tools: false, activity: 'unknown', possible_writer: true,
    stopped: 'unknown', cancel_requested: false, handle_sha256: null, late_terminal: false };
  if (previous) {
    if (previous.schema_version !== 1 || previous.identity !== identity || previous.phase === 'terminal'
        || !Number.isSafeInteger(previous.start_wall_ms) || !Number.isSafeInteger(previous.deadline_wall_ms)
        || !Number.isSafeInteger(previous.last_wall_ms) || wall < previous.last_wall_ms
        || previous.deadline_wall_ms - previous.start_wall_ms !== previous.ceiling_ms
        || !Number.isSafeInteger(previous.ceiling_ms) || previous.ceiling_ms <= 0 || previous.tier !== ceiling.tier
        || previous.ceiling_ms > ceiling.ms || previous.start_wall_ms > wall
        || !Number.isSafeInteger(previous.sequence) || previous.sequence < -1
        || typeof previous.open_tools !== 'boolean' || typeof previous.possible_writer !== 'boolean'
        || previous.stopped !== 'unknown' || typeof previous.cancel_requested !== 'boolean'
        || !['started', 'acknowledged', 'interrupted'].includes(previous.phase)
        || JSON.stringify(liveness.normalizePolicy(previous.policy)) !== JSON.stringify(previous.policy)
        || ![previous.first_remote_ms, previous.last_remote_ms].every(value => value === null
          || Number.isSafeInteger(value) && value >= 0 && value <= wall - previous.start_wall_ms)
        || previous.handle_sha256 !== null && !/^[a-f0-9]{64}$/.test(previous.handle_sha256 || '')
        || !savedHostIdentity(previous, wall, dispatchId)) fail('native-journal-identity-or-clock');
    // A saved record grants no right to reattach, and can never start a new writer.
    if (caps.resume !== 'available' || typeof adapter?.resume !== 'function') fail('native-journal-reattach-required');
    state = Object.fromEntries(Object.keys(state).map(key => [key, previous[key] ?? state[key]]));
    if (previous.host_identity) state.host_identity = { ...previous.host_identity };
    state.capabilities = caps;
  } else if (options.resume) fail('native-journal-required');
  else store?.create(state);
  const initialElapsed = Math.max(0, wall - state.start_wall_ms);
  let timer = null, dispose = null, handle = null, finished = false;
  let lastMonotonic = mono;
  let resolveOutcome;
  const outcome = new Promise(resolve => { resolveOutcome = resolve; });
  const elapsed = () => Math.floor(initialElapsed + Math.max(0, clock.monotonic() - mono));
  // Never lower the high-water mark; tick() rejects a rollback before any observation is saved.
  const save = () => { state.last_wall_ms = Math.max(state.last_wall_ms, clock.wall()); store?.save(state); };
  const snapshot = () => ({ ...state, ...(state.host_identity ? { host_identity: { ...state.host_identity } } : {}),
    journal_reference: store?.reference || null, persistence: store ? 'external-journal' : 'unavailable' });
  // Forge capability handed to the host adapter with the launch callback. The
  // first valid value returned by the host tool wins; it is opaque data only.
  const observer = Object.freeze({ hostIdentity(value) {
    if (finished) return { ok: false, reason_code: 'native-host-identity-after-terminal' };
    if (!require('./forge-agent-identity').validateAgentId(value).ok) return { ok: false, reason_code: 'native-host-identity-invalid' };
    const current = state.host_identity;
    if (current?.value === value) return { ok: true };
    if (current) {
      if (current.conflict) return { ok: false, reason_code: 'native-host-identity-conflict' };
      state.host_identity = { ...current, conflict: true };
    } else {
      state.host_identity = { value, source: 'host-tool-return', observed_ms: elapsed(), dispatch_id: dispatchId, conflict: false };
    }
    try { save(); } catch { finish(false, 'native-journal-write-failed'); return { ok: false, reason_code: 'native-journal-write-failed' }; }
    return state.host_identity.conflict ? { ok: false, reason_code: 'native-host-identity-conflict' } : { ok: true };
  } });
  const clean = () => { if (timer !== null) clock.clearTimeout(timer); timer = null;
    if (dispose) { try { dispose(); } catch { /* no host text in evidence */ } dispose = null; } };
  const finish = (ok, reason, result, osDiagnostic = null) => {
    if (finished) return;
    let provider = state.provider_called ?? 'unknown';
    if (ok) {
      try {
        provider = admission ? admission.providerObservation() : true;
        if (![true, false, 'unknown'].includes(provider)) fail('native-provider-observation-invalid');
      } catch (error) {
        ok = false; provider = 'unknown';
        reason = /^[a-z0-9-]{1,100}$/.test(error?.code || '') ? error.code : 'native-provider-observation-invalid';
      }
    }
    finished = true; clean(); state.phase = ok ? 'terminal' : 'interrupted';
    state.reason_code = reason; if (ok) { state.possible_writer = false; state.stopped = 'terminal'; }
    try { save(); } catch { ok = false; reason = 'native-journal-write-failed'; }
    resolveOutcome({ ok, reason_code: reason, provider_called: provider,
      ...(ok ? { result } : {}), ...(!ok&&osDiagnostic?{os_diagnostic:osDiagnostic}:{}), lifecycle: snapshot() });
  };
  const terminalResult = value => { try { return terminal(value) === true; } catch { return false; } };
  const receiveTerminal = value => {
    if (!terminalResult(value)) return false;
    if (admission) {
      try { if (admission.assertTerminalAdmission() !== true) fail('native-host-terminal-admission-required'); }
      catch (error) { if (!finished) finish(false, /^[a-z0-9-]{1,100}$/.test(error?.code || '') ? error.code : 'native-host-terminal-admission-required'); return true; }
    }
    // Validate clocks and startup/silence/ceiling limits against existing timestamps first.
    if (!finished) tick();
    if (!finished) finish(true, 'native-terminal', value);
    else {
      state.late_terminal = true;
      // Capture through the consumer's canonical writer, never publish here.
      if (typeof options.captureLateResult === 'function') {
        Promise.resolve().then(() => options.captureLateResult(value)).then(() => {
          state.late_capture = 'saved'; try { save(); } catch { /* original cutoff remains */ }
        }, () => { state.late_capture = 'failed'; try { save(); } catch {} });
      } else state.late_capture = 'unavailable';
      try { save(); } catch { /* preserve primary outcome */ }
    }
    return true;
  };
  const event = observation => {
    if (finished || !observation || observation.identity !== identity
        || !Number.isSafeInteger(observation.sequence) || observation.sequence <= state.sequence) return;
    if (observation.kind === 'terminal' && caps.result === 'available') {
      if (terminalResult(observation.result)) { state.sequence = observation.sequence; receiveTerminal(observation.result); }
      return;
    }
    const work = observation.kind === 'work' && caps.remote_events === 'available'
      && typeof observation.text === 'string' && observation.text.trim().length > 0;
    const tool = observation.kind === 'tool' && caps.open_tools === 'available' && typeof observation.open === 'boolean';
    if (!work && !tool) return; // Administrative heartbeat/wait/running is not work.
    tick(); // expired liveness or a clock rollback must win over this activity
    if (finished) return;
    state.sequence = observation.sequence;
    if (work || tool) { state.first_remote_ms ??= elapsed(); state.last_remote_ms = elapsed(); }
    if (tool) state.open_tools = observation.open;
    try { save(); } catch { finish(false, 'native-journal-write-failed'); }
  };
  const tick = () => {
    if (finished) return;
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    const age = elapsed();
    const nowWall = clock.wall(), nowMono = clock.monotonic();
    if (!Number.isSafeInteger(nowWall) || nowWall < state.last_wall_ms
        || !Number.isFinite(nowMono) || nowMono < lastMonotonic) { finish(false, 'native-clock-inconsistent'); return; }
    lastMonotonic = nowMono;
    const remainingWall = state.deadline_wall_ms - clock.wall();
    const observed = caps.remote_events === 'available';
    const decision = observed ? liveness.evaluate({ elapsed_ms: age, first_remote_ms: state.first_remote_ms,
      remote_silence_ms: state.last_remote_ms === null ? null : age - state.last_remote_ms,
      gap_suspended: caps.open_tools === 'available' && state.open_tools }, {}, state.policy, state.ceiling_ms) : null;
    state.activity = decision?.state || 'unknown';
    if (remainingWall <= 0 || age >= state.ceiling_ms || decision?.kill) {
      if (caps.cancel === 'available' && typeof adapter?.cancel === 'function') {
        state.cancel_requested = true;
        // Deliberately do not await cancellation or confuse its acknowledgment with stop proof.
        Promise.resolve().then(() => adapter.cancel(handle, { identity })).catch(() => {});
      }
      finish(false, decision?.termination || 'native-safety-ceiling'); return;
    }
    try { save(); } catch { finish(false, 'native-journal-write-failed'); return; }
    timer = clock.setTimeout(tick, Math.max(1, Math.min(1000, remainingWall, state.ceiling_ms - age,
      state.policy.startMs + 1, state.policy.deadMs + 1)));
  };
  const accept = value => {
    if (receiveTerminal(value)) return;
    if (finished) return;
    if (caps.result !== 'available' || typeof adapter?.acknowledge !== 'function'
        || typeof adapter?.subscribe !== 'function') { finish(false, 'native-terminal-unobserved'); return; }
    handle = adapter.acknowledge(value, { identity });
    if (typeof handle !== 'string' || !handle || handle.length > 1024) { finish(false, 'native-handle-invalid'); return; }
    if (previous?.handle_sha256 && digest(handle) !== previous.handle_sha256) { finish(false, 'native-handle-identity'); return; }
    state.handle_sha256 = digest(handle); state.phase = 'acknowledged'; save();
    const cleanup = adapter.subscribe(handle, event, { identity });
    if (typeof cleanup !== 'function') { finish(false, 'native-observer-cleanup-required'); return; }
    if (finished) cleanup(); else {
      dispose = cleanup;
      // Administrative publication boundary: observer cleanup is now installed.
      // This does not report work, Agent admission, join or terminal readiness.
      const ready = Object.getOwnPropertyDescriptor(adapter, 'subscriptionReady');
      if (ready) {
        if (!Object.hasOwn(ready, 'value') || typeof ready.value !== 'function') fail('native-subscription-ready-invalid');
        tick(); // Preserve clock/deadline/liveness checks before any publication.
        if (!finished) {
          const value = ready.value.call(adapter, handle, { identity });
          if (value !== undefined) {
            // Reject asynchronous/returned approval without reading a then getter.
            try { Promise.prototype.then.call(value, () => {}, () => {}); } catch {}
            fail('native-subscription-ready-sync-required');
          }
        }
      }
    }
  };
  tick();
  if (!finished) Promise.resolve().then(() => {
    // Scheduling is not launch authority: a timer or elapsed wall deadline can
    // win before this microtask runs. Recheck at the actual callback boundary.
    if (finished) return;
    if (elapsed() >= state.ceiling_ms || clock.wall() >= state.deadline_wall_ms) tick();
    if (finished) return;
    return previous ? adapter.resume(snapshot()) : invoke(observer);
  })
    .then(accept).catch(error => {
      state.provider_called = typeof error?.provider_called === 'boolean' ? error.provider_called : 'unknown';
      finish(false, /^[a-z0-9-]{1,100}$/.test(error?.code || '') ? error.code : 'native-invocation-failed', undefined, failureOSDiagnostic(error));
    });
  return outcome;
}

module.exports = { supervise, journalStore, digest };
