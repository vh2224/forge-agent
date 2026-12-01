#!/usr/bin/env node
// forge-hook-stop.test.js — standalone zero-dep test for the Stop hook branch
// Pattern: same as forge-ids.test.js — spawnSync, assert, process.exit(1) on fail
//
// Covers all 7 cases from S01-RISK Executor notes:
//  1. Block with fresh active run (same session)
//  2. Allow with stop_hook_active: true
//  3. Allow with no .gsd/forge/ dir (cwd no-op)
//  4. Allow with stale heartbeat (>= ACTIVE_THRESHOLD_MS ago)
//  5. Allow with pause file present
//  6. 3 consecutive blocks → 4th is allow (counter exhaust + reset) → 5th blocks again
//  7. Never-steal: unknown session_id + 1 active run of another session → allow, run untouched

'use strict';

const { spawnSync } = require('child_process');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

const HOOK_PATH = path.join(__dirname, 'forge-hook.js');
const ACTIVE_THRESHOLD_MS = 15 * 60 * 1000; // 15 min — mirrors forge-runs.js

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (!condition) {
    console.error(`  FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  pass: ${msg}`);
    passed++;
  }
}

// Run the stop hook with a given stdin JSON object and a custom cwd.
// Returns { status, stdout, stderr }.
function runStop(stdinObj, cwdOverride) {
  const result = spawnSync(process.execPath, [HOOK_PATH, 'stop'], {
    input: JSON.stringify(stdinObj),
    encoding: 'utf8',
    cwd: cwdOverride || os.tmpdir(),
  });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

// Create a tmp workspace with .gsd/forge/ and optionally a runs/ dir with a run file.
// Returns the workspace path.
function makeTmpWorkspace({ withRunsDir = false, runRecord = null, withPause = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fhstop-'));
  const forgeDir = path.join(dir, '.gsd', 'forge');
  fs.mkdirSync(forgeDir, { recursive: true });
  if (withPause) {
    fs.writeFileSync(path.join(forgeDir, 'pause'), '', 'utf8');
  }
  if (withRunsDir && runRecord) {
    const runsDir = path.join(forgeDir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, `${runRecord.id}.json`),
      JSON.stringify(runRecord, null, 2),
      'utf8'
    );
  }
  return dir;
}

// Build a fresh run record (active, fresh heartbeat) for a given session.
// last_heartbeat is a NUMERIC EPOCH — the production format (forge-runs.js
// writes Date.now()). Regression guard: ISO-string fixtures masked a bug where
// Date.parse(numeric-epoch-as-string) → NaN made every real run look stale.
function freshRun(sessionId, id) {
  return {
    id,
    kind: 'milestone',
    session_id: sessionId,
    active: true,
    started_at: Date.now() - 60000,
    last_heartbeat: Date.now(),
    // null, not a unit string: Guard 5.5 (2026-08-24) ALLOWS the stop when a
    // worker is in flight (the orchestrator is legitimately waiting on the
    // async Agent() result). The block scenarios in this suite model an IDLE
    // orchestrator abandoning an active run — worker must be null for that.
    worker: null,
  };
}

// Unique session ID per test case (counter lives in os.tmpdir() shared space).
let _sessionCounter = Date.now();
function uniqueSession() {
  return `test-sess-${_sessionCounter++}`;
}

// Clean up any leftover counter file for a session ID.
function cleanCounter(sessionId) {
  try { fs.unlinkSync(path.join(os.tmpdir(), `forge-stop-blocks-${sessionId}.json`)); } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Case 1: Block with fresh active run (same session)
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nCase 1: block with fresh active run (same session)');
{
  const sessId = uniqueSession();
  cleanCounter(sessId);
  const ws = makeTmpWorkspace({
    withRunsDir: true,
    runRecord: freshRun(sessId, 'M001'),
  });

  const res = runStop({ session_id: sessId, cwd: ws });
  assert(res.status === 0, 'exit 0');
  let parsed = null;
  try { parsed = JSON.parse(res.stdout); } catch {}
  assert(parsed !== null, 'stdout is valid JSON');
  assert(parsed && parsed.decision === 'block', "decision === 'block'");
  assert(parsed && typeof parsed.reason === 'string' && parsed.reason.length > 0, 'reason is non-empty string');
  assert(
    parsed && parsed.hookSpecificOutput && parsed.hookSpecificOutput.hookEventName === 'Stop',
    "hookSpecificOutput.hookEventName === 'Stop'"
  );
  assert(
    parsed && parsed.hookSpecificOutput && typeof parsed.hookSpecificOutput.additionalContext === 'string' &&
    parsed.hookSpecificOutput.additionalContext.includes('.gsd/STATE.md'),
    'additionalContext mentions .gsd/STATE.md'
  );
  cleanCounter(sessId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Case 2: Allow with stop_hook_active: true (same scenario as case 1 + flag)
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nCase 2: allow with stop_hook_active: true');
{
  const sessId = uniqueSession();
  cleanCounter(sessId);
  const ws = makeTmpWorkspace({
    withRunsDir: true,
    runRecord: freshRun(sessId, 'M001'),
  });

  const res = runStop({ session_id: sessId, cwd: ws, stop_hook_active: true });
  assert(res.status === 0, 'exit 0');
  assert(res.stdout === '' || (() => {
    try { const p = JSON.parse(res.stdout); return p.decision !== 'block'; } catch { return true; }
  })(), 'no block output');
  cleanCounter(sessId);
}

// Case 2b: stop_hook_active with no stdin field (absent) — counter is primary protection
// Covered implicitly by Case 1 (no field → block). Verify stdin without stop_hook_active key.
console.log('\nCase 2b: stop_hook_active absent → normal block path (already covered by case 1)');
{
  const sessId = uniqueSession();
  cleanCounter(sessId);
  const ws = makeTmpWorkspace({
    withRunsDir: true,
    runRecord: freshRun(sessId, 'M001'),
  });
  const stdinObj = { session_id: sessId, cwd: ws }; // no stop_hook_active key at all
  const res = runStop(stdinObj, ws);
  assert(res.status === 0, 'exit 0 (no field → block)');
  let parsed = null;
  try { parsed = JSON.parse(res.stdout); } catch {}
  assert(parsed && parsed.decision === 'block', "decision === 'block' when field absent");
  cleanCounter(sessId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Case 2c: ISO-string heartbeat tolerance (hand-edited/legacy records)
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nCase 2c: block with ISO-string heartbeat (legacy tolerance)');
{
  const sessId = uniqueSession();
  cleanCounter(sessId);
  const isoRun = Object.assign(freshRun(sessId, 'M001'), {
    last_heartbeat: new Date().toISOString(),
  });
  const ws = makeTmpWorkspace({ withRunsDir: true, runRecord: isoRun });
  const res = runStop({ session_id: sessId, cwd: ws });
  assert(res.status === 0, 'exit 0');
  let parsed = null;
  try { parsed = JSON.parse(res.stdout); } catch {}
  assert(parsed && parsed.decision === 'block', "decision === 'block' with ISO heartbeat");
  cleanCounter(sessId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Case 3: Allow with no .gsd/forge/ (empty cwd — no-op)
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nCase 3: allow — no .gsd/forge/ in cwd');
{
  const sessId = uniqueSession();
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fhstop-empty-'));
  const res = runStop({ session_id: sessId, cwd: emptyDir });
  assert(res.status === 0, 'exit 0');
  assert(res.stdout === '', 'empty stdout (allow)');
}

// ─────────────────────────────────────────────────────────────────────────────
// Case 4: Allow with stale heartbeat (last_heartbeat = now - 16 min)
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nCase 4: allow — stale heartbeat (>= 15 min)');
{
  const sessId = uniqueSession();
  cleanCounter(sessId);
  const staleRun = {
    id: 'M001',
    kind: 'milestone',
    session_id: sessId,
    active: true,
    started_at: Date.now() - 20 * 60 * 1000,
    last_heartbeat: Date.now() - (ACTIVE_THRESHOLD_MS + 60000), // 16 min ago (numeric epoch — production format)
    worker: 'execute-task/T01',
  };
  const ws = makeTmpWorkspace({ withRunsDir: true, runRecord: staleRun });

  const res = runStop({ session_id: sessId, cwd: ws });
  assert(res.status === 0, 'exit 0');
  assert(res.stdout === '', 'empty stdout (allow — stale heartbeat)');
  cleanCounter(sessId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Case 5: Allow with pause file present
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nCase 5: allow — pause file present');
{
  const sessId = uniqueSession();
  cleanCounter(sessId);
  const ws = makeTmpWorkspace({
    withRunsDir: true,
    runRecord: freshRun(sessId, 'M001'),
    withPause: true,
  });

  const res = runStop({ session_id: sessId, cwd: ws });
  assert(res.status === 0, 'exit 0');
  assert(res.stdout === '', 'empty stdout (allow — pause file)');
  cleanCounter(sessId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Case 6: 3 consecutive blocks → 4th is allow + reset → 5th blocks again
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nCase 6: counter exhaustion — 3 blocks → allow → blocks again');
{
  const sessId = uniqueSession();
  cleanCounter(sessId);
  const ws = makeTmpWorkspace({
    withRunsDir: true,
    runRecord: freshRun(sessId, 'M001'),
  });
  const stdin = { session_id: sessId, cwd: ws };

  // Calls 1-3: should block
  for (let i = 1; i <= 3; i++) {
    const res = runStop(stdin);
    let parsed = null;
    try { parsed = JSON.parse(res.stdout); } catch {}
    assert(res.status === 0 && parsed && parsed.decision === 'block', `call ${i}: block`);
  }

  // Call 4: counter = 3 → allow + reset
  {
    const res = runStop(stdin);
    assert(res.status === 0, 'call 4: exit 0');
    assert(res.stdout === '', 'call 4: allow (counter exhausted)');
  }

  // Call 5: counter reset → block again
  {
    const res = runStop(stdin);
    let parsed = null;
    try { parsed = JSON.parse(res.stdout); } catch {}
    assert(res.status === 0 && parsed && parsed.decision === 'block', 'call 5: block again after reset');
  }

  cleanCounter(sessId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Case 7: Never-steal — unknown session_id + 1 active run of ANOTHER session → allow, run untouched
// ─────────────────────────────────────────────────────────────────────────────
console.log('\nCase 7: never-steal — unknown session, run of other session stays byte-identical');
{
  const otherSess = uniqueSession();
  const mySess    = uniqueSession();
  cleanCounter(mySess);

  const runRecord = freshRun(otherSess, 'M-other');
  const ws = makeTmpWorkspace({ withRunsDir: true, runRecord });

  // Capture original file bytes
  const runFile = path.join(ws, '.gsd', 'forge', 'runs', 'M-other.json');
  const before = fs.readFileSync(runFile, 'utf8');

  // Run hook as an unknown session (mySess has no matching run)
  const res = runStop({ session_id: mySess, cwd: ws });
  assert(res.status === 0, 'exit 0');
  assert(res.stdout === '', 'allow — no matching run for this session');

  // Verify run file is byte-identical (not claimed or modified)
  const after = fs.readFileSync(runFile, 'utf8');
  assert(before === after, 'runs/M-other.json byte-identical (never touched)');
  cleanCounter(mySess);
}

// ── Guard 5.5: worker in flight → allow + reset (2026-08-24) ─────────────────
// A non-null run.worker means the orchestrator dispatched a unit and is waiting
// on the async Agent() result — ending the turn IS the loop's correct state
// there. Measured before the guard: every wait boundary cost 1 block + 1 filler
// tool call. The stale-heartbeat case above already proves Guard 5 wins first.
{
  const sessId = uniqueSession();
  const inFlight = {
    id: 'M-guard55',
    kind: 'milestone',
    session_id: sessId,
    active: true,
    started_at: Date.now() - 60000,
    last_heartbeat: Date.now(),
    worker: 'execute-task/T07',
  };
  const ws = makeTmpWorkspace({ withRunsDir: true, runRecord: inFlight });
  const res = runStop({ session_id: sessId, cwd: ws });
  assert(res.status === 0, 'guard 5.5: exit 0');
  assert(res.stdout === '', 'guard 5.5: empty stdout (allow — worker in flight)');
  // Counter was reset: a subsequent idle stop (worker null) still blocks fresh.
  const idle = { ...inFlight, worker: null, last_heartbeat: Date.now() };
  const fs2 = require('fs'); const path2 = require('path');
  fs2.writeFileSync(path2.join(ws, '.gsd', 'forge', 'runs', 'M-guard55.json'), JSON.stringify(idle));
  const res2 = runStop({ session_id: sessId, cwd: ws });
  assert(res2.stdout.includes('"decision":"block"'), 'guard 5.5: reset counter — idle stop right after still blocks');
  cleanCounter(sessId);
}

// ─────────────────────────────────────────────────────────────────────────────
// native-live Stop continuation escape + foreign-session refusal name.
// Incident: an orphaned Native window refused every Stop of every new session in
// the owner project. The native-live branch is fail-closed and ignored
// stop_hook_active, so each refusal blocked the turn again until Claude Code's
// consecutive-block cap. A Stop refusal guards no tool call; on the continuation
// the turn must end while the refusal code stays visible on stderr.
async function nativeLiveStopSection() {
  console.log('\nnative-live Stop continuation escape');
  const vm = require('vm');
  const lab = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-native-live-stop-'));
  try {
    // The installed projection lives outside a `scripts/` dir, so loadCoreModule
    // resolves core modules through FORGE_HOME/scripts/forge-home.js. A fake home
    // lets each case choose the relay behaviour without a real Native window.
    const fakeHome = (name, relayBody) => {
      const home = path.join(lab, name), scripts = path.join(home, 'scripts');
      fs.mkdirSync(scripts, { recursive: true });
      if (relayBody !== null) {
        fs.writeFileSync(path.join(scripts, 'forge-home.js'), 'module.exports={resolveForgePaths:()=>({shared:{scripts:__dirname}})};\n');
        fs.writeFileSync(path.join(scripts, 'forge-owner-transport-window.js'), 'module.exports={observed:()=>null};\n');
        fs.writeFileSync(path.join(scripts, 'forge-native-host-bridge.js'), 'module.exports={relayCurrentHostHook:async()=>{' + relayBody + '}};\n');
      }
      return home;
    };
    const hookDir = path.join(lab, 'claude'); fs.mkdirSync(hookDir);
    const hook = path.join(hookDir, 'forge-hook.js'); fs.copyFileSync(HOOK_PATH, hook);
    const homes = {
      missing: fakeHome('missing', null),
      refuse: fakeHome('refuse', "throw Object.assign(new Error('x'),{code:'native-host-live-hook-binding'});"),
      block: fakeHome('block', "return{exit_code:2,hook_output:{decision:'block',reason:'DATA'}};"),
      jsonBlock: fakeHome('json-block', "return{exit_code:0,hook_output:{decision:'block',reason:'DATA'}};"),
      allow: fakeHome('allow', "return{exit_code:0,hook_output:{DATA:true}};"),
      foreign: fakeHome('foreign', "throw Object.assign(new Error('secret-marker'),{code:'native-host-live-foreign-session'});"),
    };
    const events = { stop: 'Stop', 'subagent-stop': 'SubagentStop', pre: 'PreToolUse' };
    const fire = (phase, home, extra = {}) => {
      const input = JSON.stringify({ hook_event_name: events[phase], cwd: lab, session_id: 'fixture-session', ...extra });
      const env = { ...process.env, FORGE_HOME: home }; delete env.NODE_OPTIONS;
      const r = spawnSync(process.execPath, [hook, 'native-live', phase], { input, env, encoding: 'utf8', windowsHide: true });
      return { status: r.status, stdout: (r.stdout || '').trim(), codes: (r.stderr || '').split(/\r?\n/).filter(Boolean) };
    };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const parsed = t => { try { return JSON.parse(t); } catch { return null; } };
    for (const phase of ['stop', 'subagent-stop']) {
      let r = fire(phase, homes.refuse);
      assert(r.status === 2 && r.stdout === '{}' && same(r.codes, ['native-host-live-hook-binding']), phase + ': first refusal still blocks (fail-closed)');
      r = fire(phase, homes.refuse, { stop_hook_active: true });
      assert(r.status === 0 && r.stdout === '{}' && same(r.codes, ['native-host-live-hook-binding', 'native-host-live-stop-escape']), phase + ': refusal on continuation ends the turn, code kept');
      r = fire(phase, homes.missing, { stop_hook_active: true });
      assert(r.status === 0 && same(r.codes, ['native-host-hook-window-unavailable', 'native-host-live-stop-escape']), phase + ': unavailable core on continuation also escapes');
      r = fire(phase, homes.block);
      assert(r.status === 2 && same(parsed(r.stdout), { decision: 'block', reason: 'DATA' }), phase + ': relay exit-2 block passes through first');
      r = fire(phase, homes.block, { stop_hook_active: true });
      assert(r.status === 0 && r.stdout === '{}' && same(r.codes, ['native-host-live-stop-escape']), phase + ': relay exit-2 block on continuation emits no decision');
      r = fire(phase, homes.jsonBlock, { stop_hook_active: true });
      assert(r.status === 0 && r.stdout === '{}' && same(r.codes, ['native-host-live-stop-escape']), phase + ': JSON decision:block at exit 0 on continuation is dropped');
      r = fire(phase, homes.allow, { stop_hook_active: true });
      assert(r.status === 0 && same(parsed(r.stdout), { DATA: true }) && r.codes.length === 0, phase + ': allowed relay output passes through unchanged');
    }
    let r = fire('stop', homes.refuse, { stop_hook_active: 'true' });
    assert(r.status === 2, 'native-live: non-boolean stop_hook_active does not escape');
    r = fire('pre', homes.refuse, { stop_hook_active: true, tool_name: 'Read', tool_input: {} });
    assert(r.status === 2 && same(r.codes, ['native-host-live-hook-binding']), 'native-live: PreToolUse never escapes, even with a forged stop_hook_active');
    r = fire('stop', homes.refuse, { stop_hook_active: true, hook_event_name: 'PreToolUse' });
    assert(r.status === 2 && same(r.codes, ['native-host-hook-routing']), 'native-live: routing failure is refused before any escape can apply');

    {const guided=fire('pre',homes.foreign,{tool_name:'Bash',tool_input:{command:'secret-marker'}});assert(guided.status===2&&guided.stdout==='{}','foreign guidance never changes denial');const note=guided.codes.map(x=>{try{return JSON.parse(x);}catch{return null;}}).find(x=>x?.kind==='forge-native-boot-recovery-guidance');assert(note?.message.includes('forge-doctor.js --owner-window')&&note.message.includes('--apply --json'),'foreign refusal names actual external-terminal recovery command');assert(!guided.codes.join(' ').includes('secret-marker'),'foreign guidance is fixed and sanitized');}
    console.log('relayCurrentHostHook foreign-session refusal');
    const source = fs.readFileSync(path.join(__dirname, 'forge-native-host-bridge.js'), 'utf8');
    const start = source.indexOf('async function relayCurrentHostHook(');
    assert(start >= 0, 'bridge: relayCurrentHostHook present');
    const end = source.indexOf('\n', source.indexOf('\n}', start) + 1);
    const relaySource = source.slice(start, end).replace(/^async function relayCurrentHostHook/, 'async function');
    const ref = { host_session_sha256: 'digest:owner-session', profile_id: 'fixture-profile', endpoint: 'DATA-pipe', directory: 'DATA-dir' };
    const outcome = async id => {
      const calls = [];
      const relay = vm.runInNewContext('(' + relaySource + ')', {
        Buffer, LIMIT: { body: 4096 }, LIVE_PHASES: ['pre', 'post', 'stop', 'subagent-stop'], AGENT_WIRE_PREFIX: 'forge-native-agent-input:v1:',
        api: () => ({ observed: () => ({ sha256: 'DATA-window', binding: { native_host_relay: ref } }) }),
        parse: b => JSON.parse(b.toString('utf8')), nativeDigest: v => 'digest:' + v,
        fail: code => { throw Object.assign(new Error(code), { code }); },
        originalHook: () => { calls.push('originalHook'); throw Object.assign(new Error('sentinel'), { code: 'fixture-authentication-reached' }); },
      });
      const capture = JSON.stringify({ hook_event_name: 'Stop', cwd: lab, session_id: id });
      try { await relay({ owner: 'DATA-owner', phase: 'stop', capture, hookSource: 'DATA-hook' }); return { code: null, calls }; }
      catch (error) { return { code: error.code, calls }; }
    };
    const foreign = await outcome('other-session');
    assert(foreign.code === 'native-host-live-foreign-session' && foreign.calls.length === 0, 'bridge: another session gets native-host-live-foreign-session before process authentication');
    const own = await outcome('owner-session');
    assert(own.code === 'fixture-authentication-reached' && same(own.calls, ['originalHook']), 'bridge: the window owner session proceeds to authentication unchanged');
  } finally {
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
nativeLiveStopSection().catch(error => { console.error('  FAIL: native-live section threw: ' + (error && error.stack || error)); failed++; }).then(() => {
  console.log(`\n${passed + failed} assertions: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error('FAIL');
    process.exit(1);
  } else {
    console.log('OK');
  }
});
