#!/usr/bin/env node
// forge-hook-native-live-stop.test.js — zero-dep regression for the native-live
// Stop/SubagentStop continuation escape and the foreign-session refusal name.
//
// Incident: an orphaned Native window refused every Stop of every new session in
// the owner project. The native-live branch is fail-closed and ignored
// stop_hook_active, so each refusal blocked the turn again until Claude Code's
// consecutive-block cap. A Stop refusal guards no tool call; on the continuation
// the turn must end while the refusal code stays visible on stderr.
'use strict';

const { spawnSync } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const SOURCE_HOOK = path.join(__dirname, 'forge-hook.js');
const BRIDGE = path.join(__dirname, 'forge-native-host-bridge.js');
const lab = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-native-live-stop-'));
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log('  ok  ' + name); };

// The installed projection lives outside a `scripts/` dir, so loadCoreModule
// resolves core modules through FORGE_HOME/scripts/forge-home.js. A fake home
// lets each case choose the relay behaviour without a real Native window.
function fakeHome(name, relayBody) {
  const home = path.join(lab, name), scripts = path.join(home, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  if (relayBody !== null) {
    fs.writeFileSync(path.join(scripts, 'forge-home.js'),
      'module.exports={resolveForgePaths:()=>({shared:{scripts:__dirname}})};\n');
    fs.writeFileSync(path.join(scripts, 'forge-owner-transport-window.js'), 'module.exports={observed:()=>null};\n');
    fs.writeFileSync(path.join(scripts, 'forge-native-host-bridge.js'),
      'module.exports={relayCurrentHostHook:async()=>{' + relayBody + '}};\n');
  }
  return home;
}
const hookDir = path.join(lab, 'claude');
fs.mkdirSync(hookDir);
const HOOK = path.join(hookDir, 'forge-hook.js');
fs.copyFileSync(SOURCE_HOOK, HOOK);

const homes = {
  missing: fakeHome('missing', null), // core modules absent -> refusal after routing
  refuse: fakeHome('refuse', "throw Object.assign(new Error('x'),{code:'native-host-live-hook-binding'});"),
  block: fakeHome('block', "return{exit_code:2,hook_output:{decision:'block',reason:'DATA'}};"),
  jsonBlock: fakeHome('json-block', "return{exit_code:0,hook_output:{decision:'block',reason:'DATA'}};"),
  allow: fakeHome('allow', "return{exit_code:0,hook_output:{DATA:true}};"),
};
const events = { stop: 'Stop', 'subagent-stop': 'SubagentStop', pre: 'PreToolUse' };

function fire(phase, home, extra = {}) {
  const input = JSON.stringify({ hook_event_name: events[phase], cwd: lab, session_id: 'fixture-session', ...extra });
  const env = { ...process.env, FORGE_HOME: home };
  delete env.NODE_OPTIONS;
  const r = spawnSync(process.execPath, [HOOK, 'native-live', phase], { input, env, encoding: 'utf8', windowsHide: true });
  return { status: r.status, stdout: r.stdout.trim(), codes: r.stderr.split(/\r?\n/).filter(Boolean) };
}

try {
  console.log('native-live Stop continuation escape');
  for (const phase of ['stop', 'subagent-stop']) {
    check(phase + ': first refusal still blocks (fail-closed)', () => {
      const r = fire(phase, homes.refuse);
      assert.equal(r.status, 2); assert.equal(r.stdout, '{}');
      assert.deepEqual(r.codes, ['native-host-live-hook-binding']);
    });
    check(phase + ': refusal on stop_hook_active continuation ends the turn, code kept', () => {
      const r = fire(phase, homes.refuse, { stop_hook_active: true });
      assert.equal(r.status, 0); assert.equal(r.stdout, '{}');
      assert.deepEqual(r.codes, ['native-host-live-hook-binding', 'native-host-live-stop-escape']);
    });
    check(phase + ': unavailable core on continuation also escapes', () => {
      const r = fire(phase, homes.missing, { stop_hook_active: true });
      assert.equal(r.status, 0);
      assert.deepEqual(r.codes, ['native-host-hook-window-unavailable', 'native-host-live-stop-escape']);
    });
    check(phase + ': relay exit-2 block on continuation emits no decision', () => {
      const first = fire(phase, homes.block);
      assert.equal(first.status, 2); assert.deepEqual(JSON.parse(first.stdout), { decision: 'block', reason: 'DATA' });
      const r = fire(phase, homes.block, { stop_hook_active: true });
      assert.equal(r.status, 0); assert.equal(r.stdout, '{}'); assert.deepEqual(r.codes, ['native-host-live-stop-escape']);
    });
    check(phase + ': JSON decision:block at exit 0 on continuation is dropped', () => {
      const r = fire(phase, homes.jsonBlock, { stop_hook_active: true });
      assert.equal(r.status, 0); assert.equal(r.stdout, '{}'); assert.deepEqual(r.codes, ['native-host-live-stop-escape']);
    });
    check(phase + ': allowed relay output passes through unchanged', () => {
      const r = fire(phase, homes.allow, { stop_hook_active: true });
      assert.equal(r.status, 0); assert.deepEqual(JSON.parse(r.stdout), { DATA: true }); assert.deepEqual(r.codes, []);
    });
  }
  check('stop_hook_active as a non-boolean does not escape', () => {
    const r = fire('stop', homes.refuse, { stop_hook_active: 'true' });
    assert.equal(r.status, 2);
  });
  check('PreToolUse never escapes, even with a forged stop_hook_active', () => {
    const r = fire('pre', homes.refuse, { stop_hook_active: true, tool_name: 'Read', tool_input: {} });
    assert.equal(r.status, 2); assert.deepEqual(r.codes, ['native-host-live-hook-binding']);
  });
  check('routing failure is refused before any escape can apply', () => {
    const r = fire('stop', homes.refuse, { stop_hook_active: true, hook_event_name: 'PreToolUse' });
    assert.equal(r.status, 2); assert.deepEqual(r.codes, ['native-host-hook-routing']);
  });

  console.log('relayCurrentHostHook foreign-session refusal');
  const source = fs.readFileSync(BRIDGE, 'utf8');
  const start = source.indexOf('async function relayCurrentHostHook(');
  assert(start >= 0, 'relayCurrentHostHook present');
  const end = source.indexOf('\n', source.indexOf('\n}', start) + 1);
  const relaySource = source.slice(start, end).replace(/^async function relayCurrentHostHook/, 'async function');
  const ref = { host_session_sha256: 'digest:owner-session', profile_id: 'fixture-profile', endpoint: 'DATA-pipe', directory: 'DATA-dir' };
  const relayFor = calls => vm.runInNewContext('(' + relaySource + ')', {
    Buffer, LIMIT: { body: 4096 }, LIVE_PHASES: ['pre', 'post', 'stop', 'subagent-stop'], AGENT_WIRE_PREFIX: 'forge-native-agent-input:v1:',
    api: () => ({ observed: () => ({ sha256: 'DATA-window', binding: { native_host_relay: ref } }) }),
    parse: b => JSON.parse(b.toString('utf8')), nativeDigest: v => 'digest:' + v,
    fail: code => { throw Object.assign(new Error(code), { code }); },
    originalHook: () => { calls.push('originalHook'); throw Object.assign(new Error('sentinel'), { code: 'fixture-authentication-reached' }); },
  });
  const capture = id => JSON.stringify({ hook_event_name: 'Stop', cwd: lab, session_id: id });
  const outcome = async (id) => {
    const calls = [];
    try { await relayFor(calls)({ owner: 'DATA-owner', phase: 'stop', capture: capture(id), hookSource: 'DATA-hook' }); return { code: null, calls }; }
    catch (error) { return { code: error.code, calls }; }
  };
  (async () => {
    const foreign = await outcome('other-session');
    check('another session in the owner project gets native-host-live-foreign-session', () => {
      assert.equal(foreign.code, 'native-host-live-foreign-session');
      assert.deepEqual(foreign.calls, [], 'refused before process authentication');
    });
    const own = await outcome('owner-session');
    check('the window owner session proceeds to authentication unchanged', () => {
      assert.equal(own.code, 'fixture-authentication-reached'); assert.deepEqual(own.calls, ['originalHook']);
    });
    console.log(`PASS ${passed} native-live stop/foreign-session checks`);
  })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => fs.rmSync(lab, { recursive: true, force: true }));
} catch (error) {
  console.error(error); process.exitCode = 1; fs.rmSync(lab, { recursive: true, force: true });
}
