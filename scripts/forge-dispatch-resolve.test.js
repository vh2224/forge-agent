#!/usr/bin/env node
'use strict';

// Standalone parity matrix for forge-dispatch-resolve.  This deliberately has
// no test-framework dependency: it is useful before the installer runs too.

const nodeAssert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  resolveDispatch,
  degradedContract,
  runtimeFields,
  composeRuntimePosture,
  TIER_DEFAULTS,
  EFFORT_DEFAULTS,
} = require('./forge-dispatch-resolve.js');
if (TIER_DEFAULTS['review-fix'] !== 'standard' || 'review-advocate' in TIER_DEFAULTS || 'review-challenger' in TIER_DEFAULTS) throw new Error('review-fix routing defaults invalid');
if (resolveDispatch({ unitType: 'review-fix', cwd: process.cwd() }).effort !== 'medium') throw new Error('review-fix effort invalid');
const { readTierChain } = require('./forge-tier-chain.js');

const SCRIPT = path.join(__dirname, 'forge-dispatch-resolve.js');
const KEEP = process.argv.includes('--keep');
let passes = 0;
let fails = 0;
const fixtures = [];

function pass(name) {
  passes += 1;
  process.stdout.write(`  ✓ ${name}\n`);
}

function fail(name, detail) {
  fails += 1;
  process.stdout.write(`  ✗ ${name}\n    ${detail || 'assertion failed'}\n`);
}

function assert(condition, name, detail) {
  if (condition) pass(name);
  else fail(name, detail);
}

function assertEqual(actual, expected, name) {
  assert(actual === expected, name, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function mkFixture(input) {
  const spec = input || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-dispatch-resolve-'));
  fs.mkdirSync(path.join(dir, '.gsd', 'forge'), { recursive: true });
  if (spec.prefs) fs.writeFileSync(path.join(dir, '.gsd', 'claude-agent-prefs.md'), spec.prefs, 'utf8');
  if (spec.prefsJsonc !== undefined) fs.writeFileSync(path.join(dir, '.gsd', 'forge-prefs.jsonc'), spec.prefsJsonc, 'utf8');
  let planPath = null;
  if (spec.plan) {
    planPath = path.join(dir, 'T01-PLAN.md');
    fs.writeFileSync(planPath, spec.plan, 'utf8');
  }
  let roadmapPath = null;
  if (spec.roadmap) {
    roadmapPath = path.join(dir, 'M001-ROADMAP.md');
    fs.writeFileSync(roadmapPath, spec.roadmap, 'utf8');
  }
  const fixture = { dir, planPath, roadmapPath };
  fixtures.push(fixture);
  return fixture;
}

function cleanup(fixture) {
  if (KEEP) {
    process.stdout.write(`  (kept ${fixture.dir})\n`);
    return;
  }
  try { fs.rmSync(fixture.dir, { recursive: true, force: true }); } catch {}
}

// Avoid a developer's real global preferences changing the legacy fixtures.
function withHermeticHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-dispatch-home-'));
  const oldHome = process.env.HOME;
  const oldUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn({ ...process.env, HOME: home, USERPROFILE: home });
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldUserProfile;
    if (!KEEP) fs.rmSync(home, { recursive: true, force: true });
  }
}

function dispatch(fixture, options) {
  return resolveDispatch({ cwd: fixture.dir, planPath: fixture.planPath, roadmapPath: fixture.roadmapPath, ...options });
}

function runCase(name, fn) {
  process.stdout.write(`\n[case] ${name}\n`);
  try { fn(); } catch (error) { fail(`${name} did not throw`, error.stack || error.message); }
}

withHermeticHome((cliEnv) => {
  runCase('explicit effort wins over task plan through API, CLI and replay', () => {
    const f = mkFixture({ plan: '---\ntier: heavy\neffort: xhigh\n---\n# task\n' });
    try {
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
        const r = dispatch(f, { unitType: 'execute-task', effortMap: { 'execute-task': effort } });
        assertEqual(r.effort, effort, `explicit ${effort} wins over plan`);
        assertEqual(r.effort_requested, effort, `pre-policy value retains ${effort}`);
        assertEqual(r.effort_argument, effort, `original argument retains ${effort}`);
        assertEqual(r.effort_reason, 'argument-effort:execute-task', 'argument provenance');
        assertEqual(resolveDispatch(r.resolution_options).effort, effort, 'replay retains explicit effort');
      }
      for (const effortMap of [undefined, {}, { 'plan-slice': 'low' }]) {
        const r = dispatch(f, { unitType: 'execute-task', effortMap });
        assertEqual(r.effort, 'xhigh', 'no matching argument preserves per-task effort');
        assertEqual(r.effort_argument, null, 'absent argument is explicit null');
      }
      const cli = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--plan', f.planPath,
        '--effort-execute-task', 'low', '--cwd', f.dir], { encoding: 'utf8', env: cliEnv });
      assertEqual(cli.status, 0, 'conflicting plan CLI succeeds');
      assertEqual(JSON.parse(cli.stdout).effort, 'low', 'CLI preserves explicit low over xhigh plan');
    } finally { cleanup(f); }
  });
  runCase('explicit effort survives risk escalation without changing the model tier', () => {
    const f = mkFixture({ roadmap: '# Roadmap\n- S01 risk: high\n' });
    try {
      const options = { unitType: 'plan-slice', milestoneId: 'M001', unitId: 'S01' };
      const baseline = dispatch(f, options);
      const explicit = dispatch(f, { ...options, effortMap: { 'plan-slice': 'low' } });
      assertEqual(baseline.effort, 'max', 'automatic risk effort remains without override');
      assertEqual(explicit.effort, 'low', 'explicit low survives risk effort escalation');
      assertEqual(explicit.tier, baseline.tier, 'effort override does not change tier');
      assertEqual(explicit.model, baseline.model, 'effort override does not change model');
      assertEqual(explicit.effort_reason, 'argument-effort:plan-slice', 'risk override provenance');
    } finally { cleanup(f); }
  });
  runCase('explicit effort preserves model capability clamps and refusals', () => {
    for (const model of ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6']) {
      const f = mkFixture({ plan: '---\neffort: low\n---\n# task\n',
        prefsJsonc: JSON.stringify({ tier_models: { standard: model } }) });
      try {
        const r = dispatch(f, { unitType: 'execute-task', effortMap: { 'execute-task': 'xhigh' } });
        assertEqual(r.model, model, 'explicit effort never changes the model');
        assertEqual(r.effort_argument, 'xhigh', 'raw argument survives policy');
        assertEqual(r.effort_requested, 'xhigh', 'pre-policy request survives policy');
        if (model.startsWith('claude-haiku')) {
          assertEqual(r.effort, 'medium', 'legacy model ceiling still applies');
          assertEqual(r.effort_reason, 'argument-effort:execute-task|clamped:model-cap', 'argument and clamp provenance');
        } else {
          assertEqual(r.dispatch_allowed, false, 'unsupported explicit effort is refused');
          assertEqual(r.dispatch_reason_code, 'effort-unsupported-by-model', 'model capability refusal preserved');
        }
      } finally { cleanup(f); }
    }
  });
  runCase('milestone context is explicit, source-bound and checked before dispatch', () => {
    const strict = require('node:assert/strict');
    const api = require('./forge-dispatch-resolve');
    const f = mkFixture({ roadmap: '# Roadmap\n- S01 risk: high\n', prefsJsonc: JSON.stringify({ effort: { 'plan-slice': 'high' } }) });
    try {
      const omitted = resolveDispatch({ cwd: f.dir, unitType: 'plan-slice', hostRuntime: 'codex' });
      const request = { cwd: f.dir, contextRoot: f.dir, unitType: 'plan-slice', scope: 'milestone',
        milestoneId: 'M001', sliceId: 'S01', roadmapFile: f.roadmapPath, route: omitted };
      strict.throws(() => api.assertMilestoneContext(request), /milestone-resolver-context-required/);
      const full = dispatch(f, { unitType: 'plan-slice', hostRuntime: 'codex', milestoneId: 'M001', unitId: 'S01',
        platform: 'test-only', privatePayload: 'SECRET-SENTINEL' });
      api.assertMilestoneContext({ ...request, route: full });
      assertEqual(omitted.tier, 'heavy', 'omitted context retains observed heavy');
      assertEqual(omitted.effort, 'high', 'omitted context retains observed high');
      assertEqual(full.tier, 'max', 'complete context derives risk tier max');
      assertEqual(full.effort, 'max', 'complete context derives risk effort max');
      assert(!JSON.stringify(full.resolution_options).includes('SECRET-SENTINEL'), 'only consumed resolver options enter evidence');
      assert(full.resolution_sources.some(row => row.sha256 === null), 'absent preference layers remain explicit sources');
      const original = fs.readFileSync(f.roadmapPath); fs.appendFileSync(f.roadmapPath, '\nchanged source\n');
      strict.throws(() => api.assertMilestoneContext({ ...request, route: full }), /milestone-resolver-context-required/);
      fs.writeFileSync(f.roadmapPath, original);
      api.assertMilestoneContext({ ...request, scope: 'standalone-task', milestoneId: undefined, route: omitted });
      assertEqual(omitted.resolution_context.milestone_id, null, 'standalone never invents milestone context');
    } finally { cleanup(f); }
  });
  runCase('relative milestone paths stay owner-bound when the caller CWD changes', () => {
    const strict = require('node:assert/strict'), api = require('./forge-dispatch-resolve');
    const f = mkFixture({ plan: '---\ntier: max\n---\n# Plan\n', roadmap: '# Roadmap\n' });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-resolver-caller-')), originalCwd = process.cwd();
    const options = { cwd: f.dir, unitType: 'execute-task', hostRuntime: 'codex', milestoneId: 'M001', unitId: 'T01',
      planPath: path.relative(f.dir, f.planPath), roadmapPath: path.relative(f.dir, f.roadmapPath) };
    const originalOptions = JSON.parse(JSON.stringify(options));
    try {
      process.chdir(f.dir); const ownerRoute = resolveDispatch(options);
      const request = { cwd: f.dir, contextRoot: f.dir, unitType: 'execute-task', scope: 'milestone',
        milestoneId: 'M001', taskId: 'T01', planFile: f.planPath, roadmapFile: f.roadmapPath, route: ownerRoute };
      process.chdir(outside); const awayRoute = resolveDispatch(options);
      strict.deepEqual(options, originalOptions, 'caller options are never mutated');
      strict.deepEqual(awayRoute.resolution_context, ownerRoute.resolution_context);
      strict.deepEqual(awayRoute.resolution_sources, ownerRoute.resolution_sources);
      strict.equal(awayRoute.tier, 'max'); strict.equal(awayRoute.resolution_options.planPath, f.planPath);
      strict.equal(awayRoute.resolution_options.roadmapPath, f.roadmapPath);
      strict.deepEqual(awayRoute.chain, ownerRoute.chain); strict.equal(awayRoute.effort, ownerRoute.effort);
      api.assertMilestoneContext(request);
      const absolute = resolveDispatch({ ...options, planPath: f.planPath, roadmapPath: f.roadmapPath });
      strict.deepEqual(absolute.resolution_context, ownerRoute.resolution_context);
      strict.deepEqual(absolute.resolution_sources, ownerRoute.resolution_sources);
      fs.appendFileSync(f.planPath, '\nchanged plan source\n');
      strict.throws(() => api.assertMilestoneContext(request), /milestone-resolver-context-required/);
    } finally { process.chdir(originalCwd); cleanup(f); fs.rmSync(outside, { recursive: true, force: true }); }
  });
  runCase('sidecar ceiling follows the tier unless explicitly configured', () => {
    // workers_timeout is the per-attempt safety ceiling: the tier ceiling by
    // default, an explicit valid value verbatim, and the inherited 300 ignored.
    const tierSeconds = { light: 900, standard: 1800, heavy: 3600, max: 5400 };
    const cases = [
      [undefined, 'tier', 'tier-default', null],
      [null, 'tier', 'tier-default', null],
      [0, 'tier', 'tier-default', 'workers-timeout-invalid'],
      [-1, 'tier', 'tier-default', 'workers-timeout-invalid'],
      ['invalid', 'tier', 'tier-default', 'workers-timeout-invalid'],
      [120, 120, 'explicit', null],
      [1800, 1800, 'explicit', null],
      [300, 'tier', 'legacy-300-ignored', 'legacy-300-ignored'],
    ];
    for (const [timeout, expected, source, warningCode] of cases) {
      const f = mkFixture({ prefsJsonc: JSON.stringify({ workers: { timeout } }) });
      for (const unitType of ['execute-task', 'plan-milestone', 'review-fix']) {
        const route = dispatch(f, { unitType, hostRuntime: 'codex' });
        const want = expected === 'tier' ? tierSeconds[route.tier] : expected;
        const label = `${unitType} timeout ${String(timeout)}`;
        assertEqual(route.workers_timeout, want, `${label} ceiling`);
        assertEqual(route.workers_timeout_source, source, `${label} source`);
        assertEqual(route.workers_timeout_warning ? route.workers_timeout_warning.code : null, warningCode, `${label} warning`);
        if (route.workers_timeout_warning) {
          assertEqual(Object.keys(route.workers_timeout_warning).join(','), 'code,message', `${label} warning shape`);
          assert(typeof route.workers_timeout_warning.message === 'string' && route.workers_timeout_warning.message.length > 0,
            `${label} warning message`);
        }
      }
      cleanup(f);
    }
  });

  runCase('sidecar ceiling defaults per tier without prefs (standard, plan-slice high risk, light)', () => {
    const f = mkFixture({ roadmap: '# Roadmap\n- S01 risk: high\n' });
    const execute = dispatch(f, { unitType: 'execute-task' });
    assertEqual([execute.tier, execute.workers_timeout].join(':'), 'standard:1800', 'execute-task ceiling is standard');
    const plan = dispatch(f, { unitType: 'plan-slice', unitId: 'S01' });
    assertEqual([plan.tier, plan.workers_timeout].join(':'), 'max:5400', 'plan-slice risk:high ceiling is max');
    const complete = dispatch(f, { unitType: 'complete-slice' });
    assertEqual([complete.tier, complete.workers_timeout].join(':'), 'light:900', 'complete-slice ceiling is light');
    for (const route of [execute, plan, complete]) {
      assertEqual(route.workers_timeout_source, 'tier-default', `${route.tier} source tier-default`);
      assertEqual(route.workers_timeout_warning, null, `${route.tier} carries no warning`);
    }
    cleanup(f);
  });

  runCase('explicit workers.timeout 1234 is kept; legacy 300 resolves to the tier ceiling with a warning', () => {
    const explicit = mkFixture({ prefsJsonc: JSON.stringify({ workers: { timeout: 1234 } }) });
    const kept = dispatch(explicit, { unitType: 'execute-task' });
    assertEqual(kept.workers_timeout, 1234, 'explicit 1234 kept');
    assertEqual(kept.workers_timeout_source, 'explicit', 'explicit source');
    assertEqual(kept.workers_timeout_warning, null, 'explicit carries no warning');
    cleanup(explicit);
    const legacy = mkFixture({ prefsJsonc: JSON.stringify({ workers: { timeout: 300 } }) });
    const ignored = dispatch(legacy, { unitType: 'execute-task' });
    assertEqual(ignored.workers_timeout, 1800, 'legacy 300 resolves to the standard ceiling');
    assertEqual(ignored.workers_timeout_source, 'legacy-300-ignored', 'legacy source');
    assertEqual(ignored.workers_timeout_warning && ignored.workers_timeout_warning.code, 'legacy-300-ignored', 'legacy warning code');
    cleanup(legacy);
  });

  runCase('workers.timeout changes only the workers_timeout fields for every unit type', () => {
    const strip = (route, fixture) => {
      const copy = { ...route };
      delete copy.workers_timeout; delete copy.workers_timeout_source; delete copy.workers_timeout_warning;
      // resolution_sources fingerprints the prefs file bytes themselves, which
      // necessarily differ between the two fixtures; the fixture directory is
      // normalized so owner/cwd echoes compare equal. Everything else must match.
      delete copy.resolution_sources;
      return JSON.stringify(copy).split(JSON.stringify(fixture.dir).slice(1, -1)).join('<fixture>');
    };
    const unitTypes = [...new Set([...Object.keys(TIER_DEFAULTS), 'execute-task', 'plan-slice'])];
    const bare = mkFixture({ prefsJsonc: '{}' });
    const explicit = mkFixture({ prefsJsonc: JSON.stringify({ workers: { timeout: 1234 } }) });
    for (const unitType of unitTypes) {
      const a = dispatch(bare, { unitType });
      const b = dispatch(explicit, { unitType });
      assertEqual(strip(b, explicit), strip(a, bare), `${unitType} contract invariant apart from workers_timeout*`);
      assertEqual(b.workers_timeout, 1234, `${unitType} explicit ceiling`);
    }
    cleanup(bare); cleanup(explicit);
  });

  runCase('CLI writes one stderr warning line only when the ceiling carries a warning', () => {
    const legacy = mkFixture({ prefsJsonc: JSON.stringify({ workers: { timeout: 300 } }) });
    const warned = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--cwd', legacy.dir], { encoding: 'utf8', env: cliEnv });
    assertEqual(warned.status, 0, 'legacy 300 does not change the exit code');
    const stderrLines = warned.stderr.split('\n').filter(Boolean);
    assertEqual(stderrLines.length, 1, 'exactly one stderr line');
    assert(/^\[forge-dispatch-resolve\] aviso: legacy-300-ignored: /.test(stderrLines[0] || ''), 'stderr line names the legacy warning', warned.stderr);
    const stdoutLines = warned.stdout.split('\n').filter(Boolean);
    assertEqual(stdoutLines.length, 1, 'stdout stays one JSON line');
    let parsed = null;
    try { parsed = JSON.parse(stdoutLines[0]); } catch (error) { fail('warned CLI stdout is valid JSON', error.message); }
    assertEqual(parsed && parsed.workers_timeout, 1800, 'CLI contract carries the tier ceiling');
    cleanup(legacy);
    const clean = mkFixture({});
    const quiet = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--cwd', clean.dir], { encoding: 'utf8', env: cliEnv });
    assertEqual(quiet.status, 0, 'no-pref CLI exits zero');
    assertEqual(quiet.stderr, '', 'no warning leaves stderr empty');
    cleanup(clean);
  });

  runCase('--shell-exports carries the ceiling source and warning message', () => {
    const legacy = mkFixture({ prefsJsonc: JSON.stringify({ workers: { timeout: 300 } }) });
    const contract = dispatch(legacy, { unitType: 'execute-task' });
    const cli = spawnSync('node', [SCRIPT, '--shell-exports'], { encoding: 'utf8', env: cliEnv, input: JSON.stringify(contract) });
    assertEqual(cli.status, 0, 'shell exports exit 0');
    const bash = process.platform === 'win32'
      ? path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin', 'bash.exe')
      : 'bash';
    const probe = spawnSync(bash, ['-c', 'eval "$(cat)"; printf \'%s\n%s\n%s\' "$WORKERS_TIMEOUT" "$WORKERS_TIMEOUT_SOURCE" "$WORKERS_TIMEOUT_WARNING"'],
      { encoding: 'utf8', input: cli.stdout });
    nodeAssert.ifError(probe.error);
    nodeAssert.strictEqual(probe.status, 0, 'shell export probe must exit zero before parsing stdout');
    const [timeout, source, message] = probe.stdout.split('\n');
    assertEqual(timeout, '1800', 'WORKERS_TIMEOUT is the ceiling');
    assertEqual(source, 'legacy-300-ignored', 'WORKERS_TIMEOUT_SOURCE evals');
    assertEqual(message, contract.workers_timeout_warning.message, 'WORKERS_TIMEOUT_WARNING evals to the message');
    cleanup(legacy);
    const clean = mkFixture({});
    const plain = spawnSync('node', [SCRIPT, '--shell-exports'], { encoding: 'utf8', env: cliEnv, input: JSON.stringify(dispatch(clean, { unitType: 'execute-task' })) });
    const tail = plain.stdout.trim().split('\n').slice(-2).join('\n');
    assertEqual(tail, "WORKERS_TIMEOUT_SOURCE='tier-default'\nWORKERS_TIMEOUT_WARNING=''", 'no warning exports an empty string');
    cleanup(clean);
  });

  runCase('execute-task defaults: standard chain and observed executor effort', () => {
    const f = mkFixture({});
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.tier, 'standard', 'defaults tier standard');
    assertEqual(r.route_source, 'tier_models', 'defaults use legacy tier_models');
    assertEqual(r.model, 'claude-sonnet-5', 'defaults primary is canonical sonnet');
    assertEqual(r.effort, 'medium', 'defaults effort matches forge-executor frontmatter');
    assertEqual(r.effort_reason, 'unit-type:execute-task', 'defaults effort reason');
    const executorSource = fs.readFileSync(path.join(__dirname, '..', 'agents', 'forge-executor.md'), 'utf8');
    const executorEffort = (executorSource.match(/^effort:\s*(\S+)/m) || [])[1];
    assertEqual(EFFORT_DEFAULTS['execute-task'], executorEffort,
      'execute-task implicit effort matches the real native Claude agent binding');
    assertEqual(r.engine, 'claude', 'defaults engine claude');
    assertEqual(r.sidecar_model, '', 'claude route has empty sidecar model');
    assertEqual(r.host_runtime, 'claude', 'legacy omission keeps Claude host compatibility');
    assertEqual(r.worker_engine, 'claude', 'omitted worker target projects the effective Claude route');
    assertEqual(r.worker_mode, 'native', 'legacy omission keeps native worker mode');
    assertEqual(r.resolved_worker_engine, 'claude', 'legacy native worker resolves to Claude host');
    assertEqual(r.dispatch_allowed, true, 'legacy contract remains dispatchable');
    assertEqual(r.dispatch_reason_code, 'runtime-posture-observed', 'default leg reports the guard diagnostic');
    assertEqual(r.dispatch_posture, 'observe', 'default leg uses the observed posture');
    assertEqual(r.dispatch_decision, 'advisory', 'default leg is an advisory decision');
    assert(typeof r.dispatch_hint === 'string' && r.dispatch_hint.trim() !== '', 'default leg includes the guard hint', r.dispatch_hint);
    cleanup(f);
  });

  runCase('execute-task frontmatter tier heavy and effort high', () => {
    const f = mkFixture({ plan: '---\ntier: heavy\neffort: high\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.tier, 'heavy', 'frontmatter tier override');
    assertEqual(r.reason, 'frontmatter-override:heavy', 'frontmatter tier reason');
    assertEqual(r.effort, 'high', 'opus allows high effort');
    assertEqual(r.effort_reason, 'frontmatter-effort:high', 'frontmatter effort reason');
    cleanup(f);
  });

  runCase('execute-task xhigh effort reaches documented sonnet 5 without the legacy clamp', () => {
    // Policy 2026-09-30.1: Sonnet 5 documents the full effort scale; the old
    // family regex clamp to medium no longer applies to it.
    const f = mkFixture({ plan: '---\neffort: xhigh\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.model, 'claude-sonnet-5', 'fixture resolves sonnet');
    assertEqual(r.effort, 'xhigh', 'xhigh is delivered as requested');
    assertEqual(r.effort_reason, 'frontmatter-effort:xhigh', 'no clamp suffix');
    assertEqual(r.effort_requested, 'xhigh', 'requested value recorded');
    assertEqual(r.policy_entry, 'claude-sonnet-5', 'documented entry matched');
    cleanup(f);
  });

  runCase('haiku without a documented effort entry keeps the legacy medium clamp', () => {
    const f = mkFixture({ plan: '---\neffort: high\n---\n# task\n',
      prefsJsonc: '{"tier_models":{"standard":"claude-haiku-4-5-20251001"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.model, 'claude-haiku-4-5-20251001', 'model never changes');
    assertEqual(r.effort, 'medium', 'legacy cap preserved for haiku');
    assert(/\|clamped:model-cap$/.test(r.effort_reason), 'clamp suffix recorded', r.effort_reason);
    assert(r.policy_diagnostics.some(d => d.code === 'effort-clamped-by-policy'), 'clamp diagnostic', JSON.stringify(r.policy_diagnostics));
    cleanup(f);
  });

  runCase('standalone Sonnet 5.6 retains high effort in both hosts', () => {
    const model = 'claude-sonnet-5-6';
    const f = mkFixture({ plan: '---\ntier: standard\neffort: high\n---\n# task\n',
      prefsJsonc: JSON.stringify({ routing: { default: { executor: { standard: [model] } } } }) });
    try {
      for (const hostRuntime of ['codex', 'claude']) {
        const r = dispatch(f, { unitType: 'execute-task', scope: 'standalone-task', phase: 'execute', hostRuntime });
        assertEqual(r.dispatch_allowed, true, `${hostRuntime} admits the route`);
        assertEqual(r.model, model, `${hostRuntime} keeps the model`);
        assertEqual(r.policy_entry, model, `${hostRuntime} resolves the documented policy`);
        assertEqual(r.effort, 'high', `${hostRuntime} keeps explicit high`);
        assertEqual(r.effort_reason, 'frontmatter-effort:high', `${hostRuntime} preserves the effort source`);
      }
    } finally { cleanup(f); }
  });

  for (const effort of ['high', 'xhigh', 'max']) {
    runCase(`sonnet 5.5 receives ${effort} unclamped with an adaptive header`, () => {
      const f = mkFixture({ plan: `---\neffort: ${effort}\n---\n# task\n`,
        prefsJsonc: '{"tier_models":{"standard":"claude-sonnet-5-5"}}' });
      const r = dispatch(f, { unitType: 'execute-task' });
      assertEqual(r.model, 'claude-sonnet-5-5', 'configured model preserved');
      assertEqual(r.effort, effort, 'requested effort preserved');
      assertEqual(r.effort_reason, `frontmatter-effort:${effort}`, 'no clamp suffix');
      assertEqual(r.thinking_header, 'adaptive', 'documented default header');
      assertEqual(r.policy_entry, 'claude-sonnet-5-5', 'own entry, never claude-sonnet-5');
      assertEqual(r.thinking_requested, null, 'absent thinking pref stays null');
      cleanup(f);
    });
  }

  runCase('sonnet 5.5 with explicit thinking disabled refuses before dispatch', () => {
    const f = mkFixture({ plan: '---\nworker: claude\n---\n# task\n',
      prefsJsonc: '{"tier_models":{"standard":"claude-sonnet-5-5"},"thinking":{"sonnet_phases":"disabled"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.model, 'claude-sonnet-5-5', 'model never changes');
    assertEqual(r.thinking_requested, 'disabled', 'requested thinking recorded');
    assertEqual(r.dispatch_allowed, false, 'explicit incompatible thinking refuses');
    assertEqual(r.dispatch_reason_code, 'thinking-disabled-incompatible', 'named refusal');
    assert(r.policy_diagnostics.some(d => d.code === 'thinking-disabled-incompatible'), 'diagnostic', JSON.stringify(r.policy_diagnostics));
    cleanup(f);
  });

  runCase('between_tools on a Claude transport refuses with thinking-transport-unsupported', () => {
    const f = mkFixture({ plan: '---\nworker: claude\neffort: low\n---\n# task\n',
      prefsJsonc: '{"tier_models":{"standard":"claude-sonnet-5-5"},"thinking":{"sonnet_phases":"between_tools"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.model, 'claude-sonnet-5-5', 'model never changes');
    assertEqual(r.dispatch_allowed, false, 'no parameter is promised');
    assertEqual(r.dispatch_reason_code, 'thinking-transport-unsupported', 'transport refusal');
    assert(/model-policy/.test(r.dispatch_hint) && /claude-sonnet-5-5/.test(r.dispatch_hint), 'hint names layer and model', r.dispatch_hint);
    cleanup(f);
  });

  runCase('sonnet 4.6 refuses an undocumented xhigh instead of clamping', () => {
    const f = mkFixture({ plan: '---\nworker: claude\neffort: xhigh\n---\n# task\n',
      prefsJsonc: '{"tier_models":{"standard":"claude-sonnet-4-6"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.model, 'claude-sonnet-4-6', 'model never changes');
    assertEqual(r.effort, 'xhigh', 'requested value preserved, not rebaixado');
    assertEqual(r.dispatch_allowed, false, 'undocumented effort refuses');
    assertEqual(r.dispatch_reason_code, 'effort-unsupported-by-model', 'named refusal');
    cleanup(f);
  });

  runCase('review-fix effort pref is read; absence keeps the unit default', () => {
    const present = mkFixture({ prefsJsonc: '{"effort":{"review-fix":"high"}}' });
    const withPref = dispatch(present, { unitType: 'review-fix' });
    assertEqual(withPref.effort, 'high', 'effort.review-fix honored');
    assertEqual(withPref.effort_reason, 'prefs.effort:review-fix', 'pref reason');
    cleanup(present);
    const absent = mkFixture({});
    const withoutPref = dispatch(absent, { unitType: 'review-fix' });
    assertEqual(withoutPref.effort, 'medium', 'unit default medium');
    assertEqual(withoutPref.effort_reason, 'unit-type:review-fix', 'default reason');
    cleanup(absent);
  });

  runCase('inline YAML comments on tier/effort/tag do not defeat the override', () => {
    // Regression: `tier: heavy  # refactor` used to resolve to an unknown tier,
    // empty the model chain, and silently fall back to the agent frontmatter
    // model. The comment must be stripped before enum comparison.
    const clean = mkFixture({ plan: '---\ntier: heavy\neffort: high\n---\n# task\n' });
    const expected = dispatch(clean, { unitType: 'execute-task' });
    cleanup(clean);
    const commented = mkFixture({ plan: '---\ntier: heavy  # cross-cutting refactor\neffort: high # deep pass\n---\n# task\n' });
    const r = dispatch(commented, { unitType: 'execute-task' });
    assertEqual(r.tier, 'heavy', 'commented tier still resolves heavy');
    assertEqual(r.reason, 'frontmatter-override:heavy', 'commented tier keeps override reason');
    assertEqual(r.effort, 'high', 'commented effort still resolves high');
    assertEqual(r.model, expected.model, 'commented plan resolves the same model as the clean plan');
    assert(r.model !== '', 'commented tier never empties the model chain', r.model);
    cleanup(commented);
    const taggedClean = mkFixture({ plan: '---\ntag: docs\n---\n# task\n' });
    const expectedTag = dispatch(taggedClean, { unitType: 'execute-task' });
    cleanup(taggedClean);
    const tagged = mkFixture({ plan: '---\ntag: docs  # prose only\n---\n# task\n' });
    const rt = dispatch(tagged, { unitType: 'execute-task' });
    assertEqual(rt.tier, 'light', 'commented docs tag still selects light tier');
    assertEqual(rt.model, expectedTag.model, 'commented tag resolves the same model as the clean tag');
    cleanup(tagged);
  });

  runCase('execute-task docs tag selects light tier', () => {
    const f = mkFixture({ plan: '---\ntag: docs\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.tier, 'light', 'docs tier light');
    assertEqual(r.reason, 'frontmatter-tag:docs', 'docs reason');
    cleanup(f);
  });

  runCase('plan-slice high-risk roadmap escalates to max', () => {
    const f = mkFixture({ roadmap: '- id: S01 risk: high domain:backend\n' });
    const r = dispatch(f, { unitType: 'plan-slice', unitId: 'S01' });
    assertEqual(r.tier, 'max', 'risk high tier max');
    assertEqual(r.reason, 'risk-escalation:high', 'risk escalation reason');
    assertEqual(r.effort, 'max', 'risk escalation effort max');
    assertEqual(r.effort_reason, 'risk-escalation:high', 'risk escalation effort reason');
    cleanup(f);
  });

  runCase('plan-slice without high risk retains heavy default', () => {
    const f = mkFixture({ roadmap: '- id: S01 risk: medium domain:backend\n' });
    const r = dispatch(f, { unitType: 'plan-slice', unitId: 'S01' });
    assertEqual(r.tier, 'heavy', 'normal plan-slice tier heavy');
    assert(r.reason !== 'risk-escalation:high', 'normal plan-slice has no escalation', r.reason);
    cleanup(f);
  });

  runCase('exposes raw resolver inputs (domain_input, frontmatter_tier) for retry re-resolution', () => {
    // execute-task with frontmatter domain + tier → raw inputs replayed verbatim.
    const withInputs = mkFixture({ plan: '---\ntier: heavy\ndomain: backend\n---\n# task\n' });
    const r1 = dispatch(withInputs, { unitType: 'execute-task', planPath: withInputs.planPath });
    assertEqual(r1.domain_input, 'backend', 'domain_input reflects raw frontmatter domain');
    assertEqual(r1.frontmatter_tier, 'heavy', 'frontmatter_tier reflects raw frontmatter tier');
    cleanup(withInputs);
    // Absent frontmatter → domain_input falls back to default, frontmatter_tier empty.
    const bare = mkFixture({ plan: '---\n---\n# task\n' });
    const r2 = dispatch(bare, { unitType: 'execute-task', planPath: bare.planPath });
    assertEqual(r2.domain_input, 'default', 'domain_input default when absent');
    assertEqual(r2.frontmatter_tier, '', 'frontmatter_tier empty when absent');
    cleanup(bare);
  });

  runCase('plan-milestone is non-routable max and uses tier_models', () => {
    const f = mkFixture({ prefsJsonc: '{"routing":{"default":{"planner":{"max":"gpt-5-codex"}}}}' });
    const r = dispatch(f, { unitType: 'plan-milestone' });
    assertEqual(r.tier, 'max', 'plan-milestone tier max');
    assertEqual(r.route_source, 'tier_models', 'plan-milestone is never captured by routing');
    cleanup(f);
  });

  runCase('estimate-milestone keeps non-routable planning defaults and explicit effort overrides', () => {
    const f = mkFixture({ prefsJsonc: JSON.stringify({
      tier_models: { max: ['gpt-6.1-sol', 'claude-opus-5'] },
      routing: { default: { planner: { max: ['claude-fable-5'] } } },
    }) });
    const estimate = dispatch(f, { unitType: 'estimate-milestone' });
    const planning = dispatch(f, { unitType: 'plan-milestone' });
    assertEqual(TIER_DEFAULTS['estimate-milestone'], 'max', 'estimate-milestone default tier max');
    assertEqual(EFFORT_DEFAULTS['estimate-milestone'], 'medium', 'estimate-milestone default effort medium');
    assertEqual(estimate.tier, 'max', 'estimate-milestone resolved tier max');
    assertEqual(estimate.effort, 'medium', 'estimate-milestone resolved effort medium');
    assertEqual(estimate.route_source, 'tier_models', 'estimate-milestone routing uses tier_models');
    assertEqual(require('./forge-routing').mapPhase('estimate-milestone'), 'estimate-milestone', 'estimate-milestone has its own explicit artifact cell');
    const routing = require('./forge-routing');
    const route = routing.resolveRoute({ unitType: 'estimate-milestone', tier: 'max', cwd: f.dir });
    assert(route.reason.includes('tier_models'), 'missing estimate-milestone cell preserves the tier_models chain', route.reason);
    for (const key of ['model', 'chain', 'chain_len', 'workers_timeout', 'workers_timeout_source']) {
      nodeAssert.deepStrictEqual(estimate[key], planning[key], key);
    }
    pass('estimate-milestone retains plan-milestone model chain and tier worker ceiling');
    fs.writeFileSync(path.join(f.dir, '.gsd', 'forge-prefs.jsonc'), JSON.stringify({ effort: { 'estimate-milestone': 'high' } }));
    assertEqual(dispatch(f, { unitType: 'estimate-milestone' }).effort, 'high', 'estimate-milestone prefs effort override applied');
    assertEqual(dispatch(f, { unitType: 'plan-milestone' }).effort, 'medium', 'existing plan-milestone effort unchanged');
    cleanup(f);
  });

  runCase('artifact tier preserves the configured GPT model', () => {
    const f = mkFixture({ prefsJsonc: '{"tier_models":{"max":"gpt-5.6-sol"}}' });
    const r = dispatch(f, { unitType: 'plan-milestone' });
    assertEqual(r.model, 'gpt-5.6-sol', 'artifact phase keeps its configured model');
    assertEqual(r.alias, null, 'external model has no native Claude alias');
    assertEqual(r.engine, 'gpt', 'engine names the runtime that actually executes');
    assertEqual(r.dispatch_engine, 'codex', 'artifact phase uses its Codex transport');
    assertEqual(r.engine_reason, 'tier-model-family:gpt', 'reason names the substitution');
    cleanup(f);
  });

  runCase('artifact tier preserves the complete cross-engine chain', () => {
    const f = mkFixture({ prefsJsonc: '{"tier_models":{"max":["gpt-5.6-sol","claude-opus-5"]}}' });
    const r = dispatch(f, { unitType: 'plan-milestone' });
    assertEqual(r.model, 'gpt-5.6-sol', 'configured primary remains first');
    assertEqual(r.chain_len, 2, 'both configured members remain in the chain');
    assertEqual(r.dispatch_engine, 'codex', 'mixed tier selects the first configured engine');
    cleanup(f);
  });

  runCase('memory-extract preserves Luna plus medium effort on native and remote directions', () => {
    const f = mkFixture({ prefsJsonc: '{"tier_models":{"light":"gpt-6-luna"},"effort":{"memory-extract":"medium"}}' });
    const native = dispatch(f, { unitType: 'memory-extract', hostRuntime: 'codex' });
    assertEqual(native.model, 'gpt-6-luna', 'native memory keeps the configured full model id');
    assertEqual(native.effort, 'medium', 'native memory keeps configured medium effort');
    assertEqual(native.effort_reason, 'prefs.effort:memory-extract', 'configured effort source is explicit');
    assertEqual(native.worker_mode, 'native', 'Codex host uses its native memory worker');
    assertEqual(native.dispatch_allowed, true, 'native memory capability is supported');
    assertEqual(native.model_requested, 'gpt-6-luna', 'requested model is explicit');
    assertEqual(native.model_resolved, 'gpt-6-luna', 'resolved model is explicit');
    assertEqual(native.model_argument, null, 'resolver does not fabricate invocation arguments');
    assertEqual(native.model_observed, null, 'resolver has no provider readback');

    const remote = dispatch(f, { unitType: 'memory-extract', hostRuntime: 'claude' });
    assertEqual(remote.model, 'gpt-6-luna', 'remote memory preserves the same configured model');
    assertEqual(remote.effort, 'medium', 'remote memory preserves the same configured effort');
    assertEqual(remote.worker_mode, 'sidecar', 'Claude host uses the declared Codex transport');
    assertEqual(remote.dispatch_allowed, true, 'remote memory capability is supported');
    cleanup(f);
  });

  runCase('GPT medium matrix preserves model and effort across three units and two hosts', () => {
    const units = [
      { unitType: 'memory-extract', tier: 'light' },
      { unitType: 'complete-slice', tier: 'light' },
      { unitType: 'complete-milestone', tier: 'light' },
    ];
    for (const model of ['gpt-6-luna', 'gpt-5.6-sol']) {
      const prefsJsonc = JSON.stringify({
        tier_models: { light: model },
        effort: { 'memory-extract': 'medium', 'complete-slice': 'medium', 'complete-milestone': 'medium' },
      });
      const f = mkFixture({ prefsJsonc });
      for (const unit of units) {
        for (const hostRuntime of ['codex', 'claude']) {
          const r = dispatch(f, { unitType: unit.unitType, hostRuntime });
          assertEqual(r.tier, unit.tier, `${unit.unitType}/${hostRuntime} keeps its tier`);
          assertEqual(r.model, model, `${unit.unitType}/${hostRuntime} keeps full GPT model`);
          assertEqual(r.model_requested, model, `${unit.unitType}/${hostRuntime} requested model is explicit`);
          assertEqual(r.model_resolved, model, `${unit.unitType}/${hostRuntime} resolved model is explicit`);
          assertEqual(r.effort, 'medium', `${unit.unitType}/${hostRuntime} keeps medium effort`);
          assertEqual(r.dispatch_engine, 'codex', `${unit.unitType}/${hostRuntime} keeps Codex transport`);
          assertEqual(r.resolved_worker_engine, 'codex', `${unit.unitType}/${hostRuntime} keeps GPT worker family`);
          assertEqual(r.worker_mode, hostRuntime === 'codex' ? 'native' : 'sidecar',
            `${unit.unitType}/${hostRuntime} derives the correct host transport`);
          const readonlyRefused = hostRuntime === 'claude' && unit.unitType !== 'memory-extract';
          assertEqual(r.dispatch_allowed, !readonlyRefused, `${unit.unitType}/${hostRuntime} respects the actual delivery profile`);
          if (readonlyRefused) assertEqual(r.dispatch_reason_code, 'codex-readonly-context-unsupported', 'unsupported artifacts retain the exact pre-provider cause');
        }
      }
      cleanup(f);
    }
  });

  runCase('unsupported sidecar unit is refused without changing model family', () => {
    const f = mkFixture({ prefsJsonc: '{"tier_models":{"standard":"gpt-6-sol"}}' });
    const r = dispatch(f, { unitType: 'unknown-preparation', hostRuntime: 'claude' });
    assertEqual(r.model, 'gpt-6-sol', 'unsupported unit still preserves the configured GPT model');
    assertEqual(r.dispatch_engine, 'codex', 'resolved family remains Codex');
    assertEqual(r.dispatch_allowed, false, 'missing delivery capability refuses dispatch');
    assertEqual(r.dispatch_reason_code, 'unsupported-sidecar-unit', 'refusal names the missing capability');
    cleanup(f);
  });

  runCase('explicit worker/model family conflict preserves both inputs and refuses dispatch', () => {
    const f = mkFixture({ prefsJsonc: '{"workers":{"execute-task":"claude"},"tier_models":{"standard":"gpt-5.6-sol"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.engine, 'claude', 'explicit worker engine wins');
    assertEqual(r.dispatch_engine, 'claude', 'explicit Claude worker never enters the sidecar');
    assertEqual(r.model, 'gpt-5.6-sol', 'configured model is preserved without family substitution');
    assertEqual(r.alias, null, 'no Claude alias is fabricated for the GPT model');
    assertEqual(r.config_ok, false, 'contradictory explicit configuration is diagnosed');
    assertEqual(r.config_conflicts[0].code, 'configured-engine-model-family-conflict', 'conflict has a stable code');
    assertEqual(r.dispatch_allowed, false, 'contradictory configuration is refused before invocation');
    assertEqual(r.dispatch_reason_code, 'engine-model-config-conflict', 'refusal has a stable reason');
    cleanup(f);
  });

  runCase('explicit Codex worker with a GPT tier model resolves a native Codex dispatch', () => {
    const f = mkFixture({ prefsJsonc: '{"workers":{"execute-task":"codex"},"tier_models":{"standard":"gpt-6-sol"}}' });
    const r = dispatch(f, { unitType: 'execute-task', hostRuntime: 'codex' });
    assertEqual(r.engine, 'codex', 'explicit Codex worker remains the selected engine');
    assertEqual(r.model, 'gpt-6-sol', 'the configured GPT model is preserved');
    assertEqual(r.dispatch_engine, 'codex', 'Codex worker token normalizes to Codex dispatch');
    assertEqual(r.resolved_worker_engine, 'codex', 'runtime posture targets the Codex worker');
    assertEqual(r.worker_mode, 'native', 'same-host Codex dispatch is native');
    assertEqual(r.config_ok, true, 'matching worker and model have no configuration conflict');
    assertEqual(r.dispatch_allowed, true, 'matching native Codex dispatch is allowed');
    cleanup(f);
  });

  runCase('tier-only frontmatter does not bypass explicit workers.execute-task claude', () => {
    const f = mkFixture({
      prefsJsonc: '{"workers":{"execute-task":"claude"},"tier_models":{"standard":"gpt-5.6-sol"}}',
      plan: '---\ntier: standard\n---\n# task\n',
    });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.route_source, 'frontmatter', 'tier remains a frontmatter selection for reporting');
    assertEqual(r.model, 'gpt-5.6-sol', 'tier model is preserved without provider substitution');
    assertEqual(r.engine, 'claude', 'explicit worker engine still wins');
    assertEqual(r.dispatch_engine, 'claude', 'no external writer is activated behind the isolation pin');
    assertEqual(r.dispatch_allowed, false, 'the explicit contradiction is refused');
    cleanup(f);
  });

  runCase('routing precedence supersedes an opposite legacy workers preference without conflict', () => {
    const f = mkFixture({ prefsJsonc: '{"workers":{"execute-task":"claude"},"routing":{"default":{"executor":{"standard":["gpt-6-luna"]}}}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.route_source, 'routing', 'routing is the effective higher-precedence source');
    assertEqual(r.model, 'gpt-6-luna', 'the routed model is preserved');
    assertEqual(r.dispatch_engine, 'codex', 'effective engine follows the routed model');
    assertEqual(r.config_ok, true, 'shadowed legacy worker preference is not an effective conflict');
    assertEqual(r.config_conflicts.length, 0, 'no false conflict is reported');
    assertEqual(r.dispatch_allowed, true, 'supported routed sidecar remains dispatchable');
    cleanup(f);
  });

  runCase('frontmatter Codex overrides an explicit Claude worker pin', () => {
    const f = mkFixture({
      prefsJsonc: '{"workers":{"execute-task":"claude"},"tier_models":{"standard":"gpt-5.6-sol"}}',
      plan: '---\nworker: codex\ntier: standard\n---\n# task\n',
    });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.route_source, 'frontmatter', 'frontmatter remains the highest-precedence source');
    assertEqual(r.engine, 'gpt', 'frontmatter selects the external model family');
    assertEqual(r.dispatch_engine, 'codex', 'the write-capable sidecar is activated');
    cleanup(f);
  });

  runCase('Codex route on the default Claude host derives a declared sidecar', () => {
    const f = mkFixture({ prefsJsonc: '{"tier_models":{"standard":"gpt-5.6-sol"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.engine, 'gpt', 'routable tier derives GPT family');
    assertEqual(r.dispatch_engine, 'codex', 'execute-task has a Codex adapter');
    assertEqual(r.host_runtime, 'claude', 'omitted host keeps the Claude default');
    assertEqual(r.worker_engine, 'codex', 'omitted worker target projects the Codex route');
    assertEqual(r.worker_mode, 'sidecar', 'cross-host identity derives sidecar mode');
    assertEqual(r.resolved_worker_engine, 'codex', 'resolved worker is the effective Codex route');
    assertEqual(r.sidecar_declared, true, 'the resolved route is declared by the adapter');
    assertEqual(r.dispatch_allowed, true, 'the derived sidecar is dispatchable');
    cleanup(f);
  });

  runCase('routing backend executor selects capped routing chain', () => {
    const f = mkFixture({
      prefsJsonc: '{"routing":{"backend":{"executor":{"standard":["gpt-5-codex","claude-sonnet-5","claude-opus-4-8","claude-haiku-4-5-20251001"]}}}}',
      plan: '---\ndomain: backend\n---\n# task\n',
    });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.route_source, 'routing', 'routing block is selected');
    assertEqual(r.domain, 'backend', 'routing domain backend');
    assertEqual(r.engine, r.chain[0].engine, 'routing engine comes from primary chain member');
    assertEqual(r.chain_len, 3, 'routing chain respects cap three');
    assertEqual(r.sidecar_model, r.chain[0].id, 'codex routing chain leads sidecar model');
    cleanup(f);
  });

  runCase('--shell-exports emits every loop variable as one eval-safe pass', () => {
    const f = mkFixture({ plan: '---\ntier: heavy\n---\n# task\n' });
    const contract = dispatch(f, { unitType: 'execute-task' });
    const cli = spawnSync('node', [SCRIPT, '--shell-exports'], {
      encoding: 'utf8', env: cliEnv, input: JSON.stringify(contract),
    });
    assertEqual(cli.status, 0, '--shell-exports exits 0 on a valid payload');
    const lines = cli.stdout.trim().split('\n');
    const byName = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    const preexistingLines = [
      `MODEL_ID='${contract.model}'`,
      `MODEL_ALIAS='${contract.alias || ''}'`,
      `TIER='${contract.tier}'`,
      `REASON='${contract.reason}'`,
      `DOMAIN_USED='${contract.domain}'`,
      `ROUTE_SOURCE='${contract.route_source}'`,
      `CHAIN_LEN='${contract.chain_len}'`,
      `ENGINE='${contract.engine}'`,
      `DISPATCH_ENGINE='${contract.dispatch_engine || ''}'`,
      `ENGINE_REASON='${contract.engine_reason}'`,
      `EFFORT='${contract.effort}'`,
      `EFFORT_REASON='${contract.effort_reason}'`,
      `WORKERS_TIMEOUT='${contract.workers_timeout}'`,
      `CODEX_MODEL='${contract.codex_model || ''}'`,
      `SIDECAR_MODEL='${contract.sidecar_model || ''}'`,
      `THINKING_HEADER='${contract.thinking_header || ''}'`,
      `DOMAIN='${contract.domain_input || ''}'`,
      `PLAN_TIER='${contract.frontmatter_tier || ''}'`,
      `PLAN_WORKER='${contract.plan_worker || ''}'`,
      `ROUTING_PRESENT='${contract.routing_present ? 'true' : 'false'}'`,
      `MODEL_APPLIED_JSON='null'`,
      `unit_effort='${contract.effort}'`,
    ];
    assertEqual(lines.slice(0, preexistingLines.length).join('\n'), preexistingLines.join('\n'),
      'preexisting export lines remain byte-identical for the same contract');
    assertEqual(lines.slice(-12, -2).map((line) => line.slice(0, line.indexOf('='))).join(','),
      'HOST_RUNTIME,WORKER_ENGINE,WORKER_MODE,DISPATCH_ALLOWED,DISPATCH_REASON_CODE,DISPATCH_HINT,DISPATCH_POSTURE,DISPATCH_DECISION,RESOLVED_WORKER_ENGINE,SIDECAR_DECLARED',
      'runtime exports are appended without disturbing the legacy prefix');
    assertEqual(byName.MODEL_ID, `'${contract.model}'`, 'MODEL_ID mirrors the contract');
    assertEqual(byName.TIER, "'heavy'", 'TIER mirrors the frontmatter override');
    assertEqual(byName.unit_effort, `'${contract.effort}'`, 'unit_effort rides along');
    assertEqual(byName.ROUTING_PRESENT, "'false'", 'no routing block in the fixture');
    assertEqual(byName.HOST_RUNTIME, `'${contract.host_runtime}'`, 'HOST_RUNTIME mirrors the contract');
    assertEqual(byName.WORKER_ENGINE, `'${contract.worker_engine}'`, 'WORKER_ENGINE mirrors the contract');
    assertEqual(byName.WORKER_MODE, `'${contract.worker_mode}'`, 'WORKER_MODE mirrors the contract');
    assertEqual(byName.DISPATCH_ALLOWED, `'${String(contract.dispatch_allowed)}'`, 'DISPATCH_ALLOWED is textual boolean');
    assertEqual(byName.DISPATCH_REASON_CODE, `'${contract.dispatch_reason_code}'`, 'DISPATCH_REASON_CODE mirrors the contract');
    assertEqual(byName.DISPATCH_HINT, `'${contract.dispatch_hint}'`, 'DISPATCH_HINT mirrors the contract');
    assertEqual(byName.DISPATCH_POSTURE, `'${contract.dispatch_posture}'`, 'DISPATCH_POSTURE mirrors the contract');
    assertEqual(byName.DISPATCH_DECISION, `'${contract.dispatch_decision}'`, 'DISPATCH_DECISION mirrors the contract');
    assertEqual(byName.RESOLVED_WORKER_ENGINE, `'${contract.resolved_worker_engine}'`, 'RESOLVED_WORKER_ENGINE mirrors the contract');
    assertEqual(byName.SIDECAR_DECLARED, `'${String(contract.sidecar_declared)}'`, 'SIDECAR_DECLARED is a textual boolean');
    assert(byName.MODEL_APPLIED_JSON === `'${JSON.stringify(contract.alias)}'` || byName.MODEL_APPLIED_JSON === "'null'",
      'MODEL_APPLIED_JSON is a JSON literal (string or null)', byName.MODEL_APPLIED_JSON);
    // Every assignment must survive a real shell eval — including quotes.
    const evil = {
      ...contract,
      reason: "o'reilly | x:y",
      dispatch_hint: "Use Codex now; don't launch Claude (host: codex)!",
    };
    const evilOut = spawnSync('node', [SCRIPT, '--shell-exports'], { encoding: 'utf8', env: cliEnv, input: JSON.stringify(evil) });
    const probe = spawnSync('bash', ['-c', `eval "$(cat)"; printf '%s\n%s' "$REASON" "$DISPATCH_HINT"`], { encoding: 'utf8', input: evilOut.stdout });
    if (probe.error) { /* bash unavailable (Windows CI) — quoting already asserted above */ }
    else assertEqual(probe.stdout, "o'reilly | x:y\nUse Codex now; don't launch Claude (host: codex)!",
      'eval round-trips quotes, spaces, and punctuation in diagnostic exports');
    const garbage = spawnSync('node', [SCRIPT, '--shell-exports'], { encoding: 'utf8', env: cliEnv, input: '{nope' });
    assertEqual(garbage.status, 2, 'unparseable stdin is a loud exit 2 — never an eval of garbage');
    cleanup(f);
  });

  runCase('contract exposes routing_present so the shadowing warning needs no second spawn', () => {
    const absent = mkFixture({});
    assertEqual(dispatch(absent, { unitType: 'execute-task' }).routing_present, false, 'no routing block → false');
    cleanup(absent);
    const present = mkFixture({ prefsJsonc: '{"routing":{"default":{"executor":{"standard":["claude-sonnet-5"]}}}}' });
    assertEqual(dispatch(present, { unitType: 'execute-task' }).routing_present, true, 'parseable routing block → true');
    cleanup(present);
  });

  runCase('degraded contract keeps the additive sidecar_model key', () => {
    const r = degradedContract(['--unit-type', 'execute-task']);
    assert('sidecar_model' in r, 'degraded contract exposes sidecar_model');
    assertEqual(r.sidecar_model, '', 'degraded contract sidecar model is empty');
  });

  runCase('degraded contract names its own cause instead of blaming the unit type', () => {
    const r = degradedContract(['--unit-type', 'execute-task']);
    assertEqual(r.degraded, true, 'degraded contracts are marked as such');
    assertEqual(r.effort_reason, 'degraded:routing-runtime-error',
      'effort_reason names the crash, not unit-type:<x> — the unit type did not decide this effort');
    assertEqual(r.effort, '', 'degraded resolver does not invent an effort');
    assertEqual(r.model_requested, null, 'degraded resolver does not invent a requested model');
    assertEqual(r.model_resolved, null, 'degraded resolver does not invent a resolved model');
    assertEqual(r.model, '', 'legacy model slot remains explicitly unknown');
    assertEqual(r.engine, '', 'degraded resolver does not choose a fallback engine');
    assertEqual(r.config_ok, false, 'unknown configuration is fail-closed');
    assertEqual(r.prefs_ok, false, 'preference state is not claimed healthy after resolver failure');
  });

  runCase('degraded contracts remain parseable and refuse delivery without fallback', () => {
    const degraded = degradedContract([
      '--unit-type', 'execute-task',
      '--host-runtime', 'codex',
    ], {});
    const roundTrip = JSON.parse(JSON.stringify(degraded));
    assertEqual(roundTrip.degraded, true, 'degraded verdict survives a JSON round trip');
    assertEqual(roundTrip.host_runtime, 'codex', 'degraded verdict keeps the requested Codex host');
    assertEqual(roundTrip.resolved_worker_engine, '', 'degraded route selects no worker');
    assertEqual(roundTrip.dispatch_engine, '', 'degraded route selects no dispatch engine');
    assertEqual(roundTrip.dispatch_allowed, false, 'degradation does not fail open over the enforcing leg');
    assertEqual(roundTrip.dispatch_reason_code, 'routing-runtime-error', 'degradation uses the guard reason');
    assertEqual(roundTrip.dispatch_posture, 'enforce', 'degradation keeps the frozen enforcing posture');
    assertEqual(roundTrip.dispatch_decision, 'refuse', 'degradation exposes the refusal decision');
    assert(typeof roundTrip.dispatch_hint === 'string' && roundTrip.dispatch_hint.trim() !== '',
      'degradation includes an actionable refusal hint', roundTrip.dispatch_hint);
  });

  runCase('all degraded contracts publish fail-closed runtime exports', () => {
    const omittedHost = degradedContract(['--unit-type', 'execute-task']);
    const namedHost = degradedContract(['--unit-type', 'execute-task', '--host-runtime', 'codex']);
    for (const [label, contract] of [['omitted-host', omittedHost], ['named-host', namedHost]]) {
      const cli = spawnSync('node', [SCRIPT, '--shell-exports'], {
        encoding: 'utf8', env: cliEnv, input: JSON.stringify(contract),
      });
      assertEqual(cli.status, 0, `${label} degraded payload emits shell exports`);
      const values = Object.fromEntries(cli.stdout.trim().split('\n').map((line) => {
        const split = line.indexOf('=');
        return [line.slice(0, split), line.slice(split + 1)];
      }));
      assertEqual(values.HOST_RUNTIME, `'${contract.host_runtime}'`, `${label} export carries host runtime`);
      assertEqual(values.WORKER_ENGINE, `'${contract.worker_engine}'`, `${label} export carries worker engine`);
      assertEqual(values.WORKER_MODE, `'${contract.worker_mode}'`, `${label} export carries worker mode`);
      assertEqual(values.DISPATCH_ALLOWED, `'${String(contract.dispatch_allowed)}'`, `${label} export carries textual allowance`);
      assertEqual(values.DISPATCH_REASON_CODE, `'${contract.dispatch_reason_code}'`, `${label} export carries refusal code`);
      assertEqual(values.DISPATCH_HINT, `'${contract.dispatch_hint}'`, `${label} export carries the diagnostic hint`);
      assertEqual(values.DISPATCH_POSTURE, `'${contract.dispatch_posture || ''}'`, `${label} export carries posture`);
      assertEqual(values.DISPATCH_DECISION, `'${contract.dispatch_decision}'`, `${label} export carries the decision`);
      assertEqual(values.RESOLVED_WORKER_ENGINE, `'${contract.resolved_worker_engine}'`, `${label} export carries resolved worker`);
      assertEqual(values.SIDECAR_DECLARED, `'${String(contract.sidecar_declared)}'`, `${label} export carries sidecar declaration`);
      assertEqual(contract.dispatch_allowed, false, `${label} can never authorize dispatch`);
    }
  });

  runCase('invalid frontmatter effort is annotated, not silently defaulted', () => {
    const f = mkFixture({ plan: '---\neffort: turbo\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.effort, 'medium', 'invalid effort still defaults to medium');
    assert(/invalid-effort-defaulted:turbo/.test(r.effort_reason),
      'effort_reason records that the frontmatter value was rejected', r.effort_reason);
    cleanup(f);
  });

  runCase('routing falls back to default domain for absent domain cell', () => {
    const f = mkFixture({
      prefsJsonc: '{"routing":{"default":{"executor":{"standard":["claude-opus-4-8"]}}}}',
      plan: '---\ndomain: nonexistent\n---\n# task\n',
    });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.route_source, 'routing', 'default routing remains routing source');
    assertEqual(r.domain, 'default', 'missing domain uses routing.default');
    assertEqual(r.model, 'claude-opus-4-8', 'default cell model selected');
    cleanup(f);
  });

  runCase('legacy workers compatibility retains tier_models model', () => {
    const f = mkFixture({ prefsJsonc: '{"workers":{"execute-task":"codex","codex_model":"gpt-fixture"},"tier_models":{"standard":"claude-opus-4-8"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    const canonical = readTierChain('standard', f.dir)[0];
    assertEqual(r.route_source, 'tier_models', 'legacy compatibility source');
    assertEqual(r.engine, 'codex', 'workers execute-task controls legacy engine');
    assertEqual(r.engine_reason, 'workers.execute-task:codex', 'legacy worker reason');
    assertEqual(r.codex_model, 'gpt-fixture', 'legacy codex model is included');
    assertEqual(r.model, canonical.id, 'legacy resolver model equals canonical tier chain');
    assertEqual(r.alias, canonical.alias, 'legacy resolver alias equals canonical tier chain');
    assertEqual(r.effort, 'medium', 'legacy resolver effort is expected default');
    cleanup(f);
  });

  runCase('frontmatter worker pins model family over routing (source=frontmatter)', () => {
    // Canonical semantics (skills/forge-auto/SKILL.md § "Engine decision by route_source"
    // + forge-routing.js Precedence 1a): a frontmatter `worker:` PINS a model and wins the
    // SOURCE label (frontmatter > routing), but the ENGINE is the pinned model's FAMILY —
    // engine = chain[0].engine — NOT a literal "codex". `codex` is a gpt-family model, so the
    // canonical engine here is `gpt`. The literal `engine == codex` only arises on the
    // tier_models legacy path via the prefs `workers:` block (covered by the case above).
    const f = mkFixture({
      prefsJsonc: '{"routing":{"backend":{"executor":{"standard":"claude-opus-4-8"}}}}',
      plan: '---\nworker: codex\ndomain: backend\n---\n# task\n',
    });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.route_source, 'frontmatter', 'frontmatter worker wins source over routing');
    assertEqual(r.engine, r.chain[0].engine, 'engine is the pinned model family (chain[0].engine)');
    assertEqual(r.engine, 'gpt', 'codex pin resolves to gpt family, not literal codex');
    assert(/frontmatter-worker|route:frontmatter/.test(r.engine_reason), 'frontmatter worker reason is coherent', r.engine_reason);
    cleanup(f);
  });

  runCase('unknown alias is safely omitted from applied model', () => {
    const f = mkFixture({ prefsJsonc: '{"tier_models":{"standard":"gpt-5-codex"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.alias, null, 'unknown model alias is null');
    assertEqual(r.model_applied, null, 'unknown model has no applied alias');
    cleanup(f);
  });

  runCase('fable model enables adaptive thinking header', () => {
    const f = mkFixture({ prefsJsonc: '{"tier_models":{"standard":"claude-fable-5"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.thinking_header, 'adaptive', 'fable thinking header adaptive');
    cleanup(f);
  });

  runCase('opus-5 at xhigh/max effort forces adaptive thinking header', () => {
    // claude-opus-5 rejects thinking: disabled when effort is xhigh/max (HTTP
    // 400); at high or below the pref is honored (empty header, no override).
    const f = mkFixture({ plan: '---\ntier: heavy\neffort: xhigh\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.model, 'claude-opus-5', 'heavy tier default is opus-5');
    assertEqual(r.effort, 'xhigh', 'opus-5 allows xhigh effort');
    assertEqual(r.thinking_header, 'adaptive', 'opus-5 xhigh thinking header adaptive');
    cleanup(f);
  });

  runCase('opus-5 at high effort or below honors the thinking pref', () => {
    const f = mkFixture({ plan: '---\ntier: heavy\neffort: high\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.model, 'claude-opus-5', 'heavy tier default is opus-5');
    assertEqual(r.thinking_header, '', 'opus-5 high effort emits no override');
    cleanup(f);
  });

  runCase('worker: Codex (capitalized) normalizes identically to lowercase codex', () => {
    // Fix 2 (M012 S01 review-fix): canonical lowercases the frontmatter worker
    // value. Capitalized `Codex` must resolve identically to lowercase `codex`.
    const prefsJsonc = '{"routing":{"backend":{"executor":{"standard":"claude-opus-4-8"}}}}';
    const domain = 'domain: backend\n';
    const lower = mkFixture({ prefsJsonc, plan: `---\nworker: codex\n${domain}---\n# task\n` });
    const upper = mkFixture({ prefsJsonc, plan: `---\nworker: Codex\n${domain}---\n# task\n` });
    const rl = dispatch(lower, { unitType: 'execute-task' });
    const ru = dispatch(upper, { unitType: 'execute-task' });
    assertEqual(ru.plan_worker, 'codex', 'capitalized worker is lowercased');
    assertEqual(ru.route_source, rl.route_source, 'capitalized worker keeps same route source');
    assertEqual(ru.engine, rl.engine, 'capitalized worker resolves same engine as lowercase');
    assertEqual(ru.engine, 'gpt', 'codex pin resolves to gpt family');
    cleanup(lower);
    cleanup(upper);
  });

  runCase('workers: {execute-task: Codex} (capitalized) normalizes to codex engine', () => {
    const f = mkFixture({ prefsJsonc: '{"workers":{"execute-task":"Codex","codex_model":"gpt-fixture"},"tier_models":{"standard":"claude-opus-4-8"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.route_source, 'tier_models', 'capitalized workers pref stays legacy source');
    assertEqual(r.engine, 'codex', 'capitalized workers pref lowercases to codex engine');
    assertEqual(r.engine_reason, 'workers.execute-task:codex', 'capitalized workers reason is lowercased');
    cleanup(f);
  });

  runCase('malformed prefs jsonc surfaces loud-stop (prefs_ok false, CLI exit 1)', () => {
    // Fix 1 (M012 S01 review-fix): a broken prefs layer must not silently
    // degrade — prefs_ok:false and the CLI exits non-zero (M008-CONTEXT #2).
    const f = mkFixture({ prefsJsonc: '{ "workers": { "execute-task": "codex" ' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.prefs_ok, false, 'malformed prefs sets prefs_ok false');
    assert(Array.isArray(r.prefs_errors) && r.prefs_errors.length > 0, 'malformed prefs records errors', JSON.stringify(r.prefs_errors));
    const cli = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--cwd', f.dir], { encoding: 'utf8', env: cliEnv });
    let parsed = null;
    try { parsed = JSON.parse(cli.stdout); } catch (error) { fail('loud-stop CLI stdout is valid JSON', error.message); }
    assertEqual(cli.status, 1, 'CLI exits 1 on prefs loud-stop');
    assert(parsed && parsed.prefs_ok === false, 'CLI still prints the contract with prefs_ok false', cli.stdout);
    cleanup(f);
  });

  runCase('valid prefs keep prefs_ok true and CLI exit 0', () => {
    const f = mkFixture({ prefsJsonc: '{"workers":{"execute-task":"codex"}}' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.prefs_ok, true, 'valid prefs keep prefs_ok true');
    assertEqual(r.prefs_errors.length, 0, 'valid prefs have no errors');
    const cli = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--cwd', f.dir], { encoding: 'utf8', env: cliEnv });
    assertEqual(cli.status, 0, 'CLI exits 0 on valid prefs');
    cleanup(f);
  });

  // Regression: parseArgs always seeds effortMap `{}`, and `{}` is truthy — a
  // ternary made prefs.effort unreachable from the CLI, which is the only path
  // forge-auto/forge-next/forge-task use. The whole `effort` prefs block was inert.
  runCase('prefs.effort is honoured through the CLI, and --effort- overrides it', () => {
    const f = mkFixture({ prefsJsonc: '{"effort":{"execute-task":"low","plan-slice":"high"}}' });

    // In-process, no effortMap at all: the pref wins over EFFORT_DEFAULTS ('medium').
    assertEqual(dispatch(f, { unitType: 'execute-task' }).effort, 'low', 'pref beats EFFORT_DEFAULTS in-process');

    // The CLI seeds effortMap {} with no --effort- flag; the pref must still win.
    const bare = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--cwd', f.dir], { encoding: 'utf8', env: cliEnv });
    let parsed = null;
    try { parsed = JSON.parse(bare.stdout); } catch (error) { fail('bare CLI stdout is valid JSON', error.message); }
    assertEqual(bare.status, 0, 'bare CLI exits 0');
    assert(parsed && parsed.effort === 'low', 'bare CLI honours prefs.effort', bare.stdout);

    // An explicit flag still overrides the pref (its documented role).
    const flagged = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--effort-execute-task', 'medium', '--cwd', f.dir], { encoding: 'utf8', env: cliEnv });
    let over = null;
    try { over = JSON.parse(flagged.stdout); } catch (error) { fail('flagged CLI stdout is valid JSON', error.message); }
    assert(over && over.effort === 'medium', '--effort- flag overrides prefs.effort', flagged.stdout);

    // Merge, not replace: a flag for one unit must not erase the pref for another.
    assertEqual(dispatch(f, { unitType: 'plan-slice', effortMap: { 'execute-task': 'low' } }).effort, 'high', 'unrelated flag leaves other prefs intact');

    // A unit absent from both prefs and flags still falls back to EFFORT_DEFAULTS.
    assertEqual(dispatch(f, { unitType: 'complete-slice' }).effort, 'low', 'unset unit still uses EFFORT_DEFAULTS');
    cleanup(f);
  });

  // ── Family-only `worker:` must NOT leak into the model slot ───────────────
  // Measured (M018/S02/T01): `worker: claude` produced model 'claude' /
  // alias null, so the orchestrator omitted `model:` from Agent() and the
  // worker silently ran on its agent-frontmatter default instead of the
  // tier's model — and the effort clamp (keyed on `claude-(haiku|sonnet)`)
  // never matched the bare token, so a `standard` task could be dispatched
  // at `high` effort (HTTP 400 on Sonnet). A family token pins the ENGINE;
  // the MODEL still comes from the tier.
  runCase('family-only worker: claude keeps tier resolution (heavy → opus)', () => {
    const f = mkFixture({ plan: '---\nworker: claude\ntier: heavy\neffort: high\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.engine, 'claude', 'engine still pinned to claude by the frontmatter worker');
    assertEqual(r.route_source, 'frontmatter', 'frontmatter still wins the source label');
    assertEqual(r.model, 'claude-opus-5', 'model comes from tier heavy, not from the token');
    assertEqual(r.alias, 'opus', 'alias is mapped — Agent() gets a real model:');
    assertEqual(r.model_applied, null, 'alias mapping is not provider readback');
    assertEqual(r.model_observed, null, 'provider-applied model stays unknown before invocation');
    assertEqual(r.effort, 'high', 'heavy tier keeps high effort');
    assert(r.chain.length === 1 && r.chain[0].id === 'claude-opus-5',
      'chain carries the tier model, not the family token', JSON.stringify(r.chain));
    cleanup(f);
  });

  runCase('family-only worker: claude on a standard task keeps the documented sonnet 5 effort', () => {
    const f = mkFixture({ plan: '---\nworker: claude\neffort: high\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.model, 'claude-sonnet-5', 'standard tier model, not the token');
    assertEqual(r.alias, 'sonnet', 'alias mapped');
    assertEqual(r.effort, 'high', 'documented effort is not clamped');
    assertEqual(r.effort_reason, 'frontmatter-effort:high', 'no clamp suffix');
    cleanup(f);
  });

  runCase('family worker: codex filters the routed chain to the gpt member', () => {
    const f = mkFixture({
      plan: '---\nworker: codex\nslice: S01\n---\n# task\n',
      prefsJsonc: '{"routing":{"default":{"executor":{"standard":["claude-sonnet-5","gpt-5.6-luna"]}}}}',
    });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.engine, 'gpt', 'engine pinned to the gpt family');
    assertEqual(r.dispatch_engine, 'codex', 'dispatch trigger normalizes to codex');
    assertEqual(r.model, 'gpt-5.6-luna', 'chain filtered to the routed gpt member, not the token');
    assertEqual(r.sidecar_model, 'gpt-5.6-luna', 'sidecar gets the real routed model');
    cleanup(f);
  });

  runCase('family worker: claude filters a mixed routed chain to the claude member', () => {
    const f = mkFixture({
      plan: '---\nworker: claude\nslice: S01\n---\n# task\n',
      prefsJsonc: '{"routing":{"default":{"executor":{"standard":["gpt-5.6-luna","claude-sonnet-5"]}}}}',
    });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.engine, 'claude', 'engine claude');
    assertEqual(r.dispatch_engine, 'claude', 'no sidecar dispatch');
    assertEqual(r.model, 'claude-sonnet-5', 'gpt head skipped, claude member selected');
    assertEqual(r.alias, 'sonnet', 'alias mapped');
    cleanup(f);
  });

  runCase('unmatchable family pin degrades to the literal token, never to an empty chain', () => {
    // No routing block → the legacy tier chain is all-claude, so a codex pin
    // has nothing to select. Behavior is byte-identical to the pre-fix path
    // (literal token chain) and the degradation is named in `reason`.
    const f = mkFixture({ plan: '---\nworker: codex\n---\n# task\n' });
    const r = dispatch(f, { unitType: 'execute-task' });
    assertEqual(r.engine, 'gpt', 'engine still gpt');
    assertEqual(r.dispatch_engine, 'codex', 'still routes to the sidecar');
    assertEqual(r.chain_len, 1, 'exactly one member — never an empty chain');
    assertEqual(r.model, 'codex', 'degrades to the literal token as before the fix');
    cleanup(f);
  });

  runCase('a CONCRETE worker id still short-circuits tier resolution (precedence unchanged)', () => {
    const { resolveRoute } = require('./forge-routing.js');
    const f = mkFixture({});
    const r = resolveRoute({ unitType: 'execute-task', tier: 'standard', domain: 'default', frontmatterWorker: 'gpt-5.6-terra', cwd: f.dir });
    assertEqual(r.source, 'frontmatter', 'source frontmatter');
    assertEqual(r.chain.length, 1, 'single pinned member');
    assertEqual(r.chain[0].id, 'gpt-5.6-terra', 'the concrete id IS the chain — tier never consulted');
    assert(/\bfrontmatter-worker\b/.test(r.reason) && !/frontmatter-worker-family/.test(r.reason),
      'concrete id keeps the frontmatter-worker discriminator, not the family one', r.reason);
    cleanup(f);
  });

  // Two modules parse `domain:` out of the same frontmatter: this resolver and
  // scripts/forge-must-haves.js. Neither stripped a YAML inline comment, so they
  // agreed on a value no routing cell can match (`payments  # cross-repo`), and
  // the unit silently fell to `default`. The bite has to be two-sided: the value
  // must be stripped (behaviour), AND the two readers must return the same thing
  // (parity) — fixing one reader alone turns a shared wrong answer into a
  // divergence, which is the failure this pair exists to prevent.
  runCase('domain strips an inline comment, and both readers agree', () => {
    const { parseMustHaves } = require('./forge-must-haves.js');
    const plan = [
      '---',
      'id: T01',
      'domain: payments  # cross-repo, see CONTEXT',
      'must_haves:',
      '  truths:',
      '    - it routes',
      '  artifacts: []',
      '  key_links: []',
      'expected_output: [a.js]',
      '---',
      '',
      '# T01',
      '',
    ].join('\n');
    const f = mkFixture({ plan });
    const resolved = dispatch(f, { unitType: 'execute-task' }).domain_input;
    const gate = parseMustHaves(fs.readFileSync(f.planPath, 'utf8')).domain;
    assertEqual(resolved, 'payments', 'resolver strips the inline comment from domain');
    assertEqual(gate, 'payments', 'the must-haves gate strips the inline comment from domain');
    assertEqual(resolved, gate, 'both readers of `domain:` return the identical value');

    // A `#` with no whitespace before it is part of the value, not a comment —
    // the discriminator the shared helper is built on. Asserted so a future
    // "simplification" to /#.*$/ cannot pass.
    const hashPlan = plan.replace('domain: payments  # cross-repo, see CONTEXT', 'domain: pay#1');
    const g = mkFixture({ plan: hashPlan });
    assertEqual(dispatch(g, { unitType: 'execute-task' }).domain_input, 'pay#1', 'a `#` inside the value survives in the resolver');
    assertEqual(parseMustHaves(fs.readFileSync(g.planPath, 'utf8')).domain, 'pay#1', 'a `#` inside the value survives at the gate');
    cleanup(g);
    cleanup(f);
  });

  runCase('CLI matches in-process resolver and degrades on missing plan', () => {
    const f = mkFixture({});
    const expected = dispatch(f, { unitType: 'execute-task', planPath: path.join(f.dir, 'missing-PLAN.md') });
    const cli = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--plan', path.join(f.dir, 'missing-PLAN.md'), '--cwd', f.dir], { encoding: 'utf8', env: cliEnv });
    let parsed = null;
    try { parsed = JSON.parse(cli.stdout); } catch (error) { fail('CLI stdout is valid JSON', error.message); }
    assertEqual(cli.status, 0, 'CLI exits zero for missing plan');
    assert(parsed !== null, 'CLI emits a JSON contract', cli.stdout);
    if (parsed) {
      assertEqual(parsed.tier, expected.tier, 'CLI and library tier agree');
      assertEqual(parsed.model, expected.model, 'CLI and library model agree');
      assertEqual(parsed.effort, expected.effort, 'CLI and library effort agree');
      assertEqual(parsed.route_source, expected.route_source, 'CLI and library route source agree');
      assertEqual(Object.keys(parsed).slice(0, 11).join(','), 'engine,model,alias,tier,domain,route_source,chain,chain_len,reason,effort,effort_reason', 'CLI contract keys are ordered');
    }
    cleanup(f);
  });

  runCase('legacy loop projection stays frozen when the host axis is omitted', () => {
    const f = mkFixture({});
    const contract = dispatch(f, { unitType: 'execute-task' });
    const legacyKeys = [
      'engine', 'model', 'alias', 'tier', 'domain', 'route_source', 'chain', 'chain_len', 'reason', 'effort', 'effort_reason',
      'model_applied', 'engine_reason', 'workers_engine', 'workers_timeout', 'codex_model', 'plan_worker', 'domain_input',
      'frontmatter_tier', 'thinking_header', 'routing_present', 'dispatch_engine', 'sidecar_model', 'prefs_ok', 'prefs_errors',
    ];
    const projection = Object.fromEntries(legacyKeys.map((key) => [key, contract[key]]));
    const frozen = {
      engine: 'claude', model: 'claude-sonnet-5', alias: 'sonnet', tier: 'standard', domain: 'default',
      route_source: 'tier_models',
      chain: [{ id: 'claude-sonnet-5', alias: 'sonnet', mapped: true, engine: 'claude' }],
      chain_len: 1, reason: 'unit-type:execute-task', effort: 'medium', effort_reason: 'unit-type:execute-task',
      model_applied: null, engine_reason: 'default:claude', workers_engine: 'claude', workers_timeout: 1800,
      codex_model: '', plan_worker: '', domain_input: 'default', frontmatter_tier: '', thinking_header: '',
      routing_present: false, dispatch_engine: 'claude', sidecar_model: '', prefs_ok: true, prefs_errors: [],
    };
    assertEqual(JSON.stringify(projection), JSON.stringify(frozen),
      'all preexisting loop fields retain their deterministic serialization');
    // workers_timeout is now the tier safety ceiling (standard -> 1800); its
    // provenance rides in two fields appended after every preexisting key.
    assertEqual(Object.keys(contract).slice(-2).join(','), 'workers_timeout_source,workers_timeout_warning',
      'ceiling provenance fields are the last keys');
    assertEqual(contract.workers_timeout_source, 'tier-default', 'frozen fixture ceiling comes from the tier');
    assertEqual(contract.workers_timeout_warning, null, 'frozen fixture carries no ceiling warning');
    cleanup(f);
  });

  runCase('library composition applies the frozen guard posture to all four Claude/Codex quadrants', () => {
    const quadrants = [
      { host: 'claude', dispatch: 'claude', mode: 'native', posture: 'observe', allowed: true, reason: 'runtime-posture-observed', decision: 'advisory' },
      { host: 'claude', dispatch: 'codex', mode: 'sidecar', posture: 'observe', allowed: true, reason: 'runtime-posture-observed', decision: 'advisory' },
      { host: 'codex', dispatch: 'claude', mode: 'sidecar', posture: 'observe', allowed: true, reason: 'runtime-posture-observed', decision: 'advisory' },
      { host: 'codex', dispatch: 'codex', mode: 'native', posture: 'observe', allowed: true, reason: 'runtime-posture-observed', decision: 'advisory' },
    ];
    for (const quadrant of quadrants) {
      const validated = runtimeFields({ hostRuntime: quadrant.host }, quadrant.dispatch);
      const r = composeRuntimePosture(validated, 'execute-task');
      const label = `${quadrant.host}->${quadrant.dispatch}`;
      assertEqual(r.host_runtime, quadrant.host, `${label} keeps the concrete host`);
      assertEqual(r.worker_engine, quadrant.dispatch, `${label} projects the effective route`);
      assertEqual(r.resolved_worker_engine, quadrant.dispatch, `${label} resolves the projected worker`);
      assertEqual(r.worker_mode, quadrant.mode, `${label} derives ${quadrant.mode}`);
      assertEqual(r.sidecar_declared, quadrant.mode === 'sidecar', `${label} declares only adapter-derived sidecars`);
      assertEqual(r.dispatch_posture, quadrant.posture, `${label} projects the frozen posture`);
      assertEqual(r.dispatch_allowed, quadrant.allowed, `${label} projects the allowance`);
      assertEqual(r.dispatch_reason_code, quadrant.reason, `${label} projects the stable guard reason`);
      assertEqual(r.dispatch_decision, quadrant.decision, `${label} projects the guard decision`);
      assert(typeof r.dispatch_hint === 'string' && r.dispatch_hint.trim() !== '', `${label} projects a non-empty hint`, r.dispatch_hint);
    }
  });

  runCase('host_runtime is an additive input and does not reinterpret legacy routing fields', () => {
    const f = mkFixture({ prefsJsonc: '{"tier_models":{"standard":"claude-opus-4-8"}}' });
    const legacy = dispatch(f, { unitType: 'execute-task' });
    const codexHost = dispatch(f, { unitType: 'execute-task', host_runtime: 'codex' });
    for (const key of ['engine', 'model', 'alias', 'tier', 'domain', 'route_source', 'chain', 'chain_len', 'reason', 'effort', 'effort_reason', 'dispatch_engine']) {
      assertEqual(JSON.stringify(codexHost[key]), JSON.stringify(legacy[key]), `host input preserves legacy ${key}`);
    }
    assertEqual(codexHost.host_runtime, 'codex', 'explicit snake_case host is emitted');
    assertEqual(codexHost.worker_engine, 'claude', 'omitted worker engine projects the effective Claude route');
    assertEqual(codexHost.worker_mode, 'sidecar', 'different host and route derive sidecar mode');
    assertEqual(codexHost.resolved_worker_engine, 'claude', 'projected route resolves to Claude');
    assertEqual(codexHost.sidecar_declared, true, 'adapter declares the projected cross-host route');
    cleanup(f);
  });

  runCase('CLI accepts --host-runtime and retains the ordered legacy prefix', () => {
    const f = mkFixture({});
    const environment = { ...cliEnv };
    delete environment.FORGE_RUNTIME_ENFORCE;
    const cli = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--host-runtime', 'codex', '--cwd', f.dir], { encoding: 'utf8', env: environment });
    let parsed = null;
    try { parsed = JSON.parse(cli.stdout); } catch (error) { fail('host-runtime CLI stdout is valid JSON', error.message); }
    assertEqual(cli.status, 0, 'host-runtime CLI exits zero');
    assert(parsed && parsed.host_runtime === 'codex', 'host-runtime CLI exposes Codex host', cli.stdout);
    assert(parsed && parsed.worker_engine === 'claude', 'host-runtime CLI projects the Claude route', cli.stdout);
    assert(parsed && parsed.worker_mode === 'sidecar', 'host-runtime CLI derives cross-host sidecar mode', cli.stdout);
    assert(parsed && parsed.resolved_worker_engine === 'claude', 'host-runtime CLI resolves the projected route', cli.stdout);
    assert(parsed && parsed.dispatch_allowed === true, 'host-runtime CLI allows supported Codex-to-Claude delivery', cli.stdout);
    assert(parsed && parsed.dispatch_reason_code === 'runtime-posture-observed', 'host-runtime CLI carries the stable guard reason', cli.stdout);
    assertEqual(Object.keys(parsed || {}).slice(0, 11).join(','), 'engine,model,alias,tier,domain,route_source,chain,chain_len,reason,effort,effort_reason', 'host-runtime preserves ordered legacy prefix');
    cleanup(f);
  });

  runCase('environment variables cannot change supported cross-host delivery', () => {
    const f = mkFixture({});
    const args = ['--json', '--unit-type', 'execute-task', '--host-runtime', 'codex', '--cwd', f.dir];
    const enforcingEnv = { ...cliEnv };
    delete enforcingEnv.FORGE_RUNTIME_ENFORCE;
    const refusedChild = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: enforcingEnv });
    const refused = JSON.parse(refusedChild.stdout);
    assertEqual(refusedChild.status, 0, 'dispatch refusal remains a parseable resolver verdict, not a resolver crash');
    assertEqual(refused.dispatch_allowed, true, 'the supported Codex-to-Claude unit is allowed');
    assertEqual(refused.dispatch_reason_code, 'runtime-posture-observed', 'refusal uses the exact stable reason');
    assertEqual(refused.dispatch_posture, 'observe', 'the verdict exposes enforcing posture');
    assertEqual(refused.dispatch_decision, 'advisory', 'the verdict exposes the refusal decision');
    assert(typeof refused.dispatch_hint === 'string' && refused.dispatch_hint.trim() !== '',
      'the refusal includes an actionable hint', refused.dispatch_hint);
    assert(!('dispatch_suppressed_action' in refused),
      'the removed suppression marker is gone from the public contract',
      JSON.stringify(Object.keys(refused)));

    // The escape hatch (FORGE_RUNTIME_ENFORCE=0) was removed: its only reachable
    // effect was flipping this leg to allowed, and nothing downstream can deliver
    // a Claude worker from a Codex host. The contract must now be byte-identical
    // with and without the variable.
    for (const value of ['0', '00', 'false', '', 'off']) {
      const attempt = spawnSync(process.execPath, [SCRIPT, ...args], {
        encoding: 'utf8',
        env: { ...enforcingEnv, FORGE_RUNTIME_ENFORCE: value },
      });
      assertEqual(attempt.status, 0, `resolver still exits normally with FORGE_RUNTIME_ENFORCE=${value}`);
      assertEqual(attempt.stdout, refusedChild.stdout,
        `FORGE_RUNTIME_ENFORCE=${value} changed the resolver contract`);
    }
    cleanup(f);
  });

  // Regression (PR #164 review): the escape used to make an enforced refusal and a
  // routine advisory both `dispatch_decision: advisory`, distinguishable only by a
  // marker field. There is now no suppressed state at all — the refusal is a
  // refusal, and the only advisory is a genuinely observed leg.
  runCase('supported cross-host and native routes both export an allowance', () => {
    const f = mkFixture({});
    const enforcingEnv = { ...cliEnv };
    delete enforcingEnv.FORGE_RUNTIME_ENFORCE;
    const run = (env, extraArgs) => {
      const child = spawnSync(process.execPath, [SCRIPT,
        '--json', '--unit-type', 'execute-task', '--host-runtime', 'codex',
        ...extraArgs, '--cwd', f.dir], { encoding: 'utf8', env });
      assertEqual(child.status, 0, 'resolver verdict is parseable', child.stderr);
      return JSON.parse(child.stdout);
    };

    // (a) the enforced leg, with the removed escape explicitly requested.
    const enforced = run({ ...enforcingEnv, FORGE_RUNTIME_ENFORCE: '0' }, []);
    // (b) routine advisory: an observed leg, no enforcement involved at all.
    const routine = run(enforcingEnv, ['--worker-engine', 'native']);

    assertEqual(enforced.dispatch_decision, 'advisory', 'supported cross-host delivery is advisory');
    assertEqual(enforced.dispatch_allowed, true, 'supported cross-host delivery is allowed');
    assertEqual(enforced.dispatch_posture, 'observe', 'cross-host delivery is observed');
    assertEqual(routine.dispatch_decision, 'advisory', 'routine observation surfaces as advisory');
    assertEqual(routine.dispatch_allowed, true, 'the observed leg dispatches');
    assertEqual(routine.dispatch_posture, 'observe', 'the routine leg is an observed one');

    // The shell surface must carry the same distinction, since the skills read exports.
    const exportsFor = (contract) => {
      const child = spawnSync(process.execPath, [SCRIPT, '--shell-exports'],
        { encoding: 'utf8', env: cliEnv, input: JSON.stringify(contract) });
      assertEqual(child.status, 0, 'shell exports emit for the contract', child.stderr);
      return Object.fromEntries(child.stdout.trim().split('\n').map((line) => {
        const split = line.indexOf('=');
        return [line.slice(0, split), line.slice(split + 1)];
      }));
    };
    assertEqual(exportsFor(enforced).DISPATCH_ALLOWED, "'true'",
      'supported cross-host delivery exports a true allowance');
    assertEqual(exportsFor(routine).DISPATCH_ALLOWED, "'true'",
      'the observed leg exports a true allowance');
    assert(!('DISPATCH_SUPPRESSED_ACTION' in exportsFor(routine)),
      'the removed suppression export is gone from the shell surface');
    cleanup(f);
  });

  runCase('native target never falls back to a routed model family', () => {
    const f = mkFixture({ prefsJsonc: '{"routing":{"default":{"executor":{"standard":"claude-opus-4-8"}}}}' });
    const r = dispatch(f, { unitType: 'execute-task', hostRuntime: 'codex', workerEngine: 'native' });
    assertEqual(r.engine, 'claude', 'route still classifies the Claude model family');
    assertEqual(r.resolved_worker_engine, 'codex', 'native target remains the Codex host');
    assertEqual(r.dispatch_allowed, true, 'native host target is allowed');
    assertEqual(r.dispatch_posture, 'observe', 'native Codex target uses observe posture');
    assertEqual(r.dispatch_decision, 'advisory', 'native Codex target remains advisory');
    cleanup(f);
  });

  runCase('host Codex plus dispatch Codex with both worker axes omitted is native and allowed', () => {
    const f = mkFixture({ prefsJsonc: '{"routing":{"default":{"executor":{"standard":["gpt-5-codex"]}}}}' });
    const options = { unitType: 'execute-task', hostRuntime: 'codex' };
    assert(!Object.prototype.hasOwnProperty.call(options, 'workerEngine') && !Object.prototype.hasOwnProperty.call(options, 'workerMode'),
      'fixture genuinely omits both worker axes');
    const r = dispatch(f, options);
    assertEqual(r.dispatch_engine, 'codex', 'routing exposes the Codex dispatch trigger');
    assertEqual(r.worker_engine, 'codex', 'omitted worker target projects Codex');
    assertEqual(r.worker_mode, 'native', 'equal concrete identities derive native');
    assertEqual(r.dispatch_allowed, true, 'same-host native dispatch is allowed');
    assert(r.dispatch_reason_code !== 'implicit-recursion-refused', 'omitted axes never enter recursion refusal', r.dispatch_reason_code);
    assertEqual(r.dispatch_reason_code, 'runtime-posture-observed', 'Codex-native reports the posture observation');
    assertEqual(r.dispatch_posture, 'observe', 'Codex-native is observed');
    assertEqual(r.dispatch_decision, 'advisory', 'Codex-native stays advisory');

    const cli = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--host-runtime', 'codex', '--cwd', f.dir], {
      encoding: 'utf8', env: cliEnv,
    });
    let parsed = null;
    try { parsed = JSON.parse(cli.stdout); } catch (error) { fail('omitted-axes CLI stdout is valid JSON', error.message); }
    assertEqual(cli.status, 0, 'omitted-axes CLI exits zero');
    assert(parsed && parsed.worker_engine === 'codex' && parsed.worker_mode === 'native',
      'CLI derives the same Codex-native decision', cli.stdout);
    assert(parsed && parsed.dispatch_allowed === true && parsed.dispatch_reason_code !== 'implicit-recursion-refused',
      'CLI allows Codex-native without recursion refusal', cli.stdout);
    cleanup(f);
  });

  runCase('explicit worker axes are never rewritten by the routed model family', () => {
    const f = mkFixture({ prefsJsonc: '{"routing":{"default":{"executor":{"standard":["gpt-5-codex"]}}}}' });
    const crossHost = dispatch(f, {
      unitType: 'execute-task', hostRuntime: 'codex', workerEngine: 'claude', workerMode: 'sidecar', sidecarDeclared: true,
    });
    assertEqual(crossHost.worker_engine, 'claude', 'explicit Claude worker survives Codex routing');
    assertEqual(crossHost.worker_mode, 'sidecar', 'explicit sidecar mode survives Codex routing');
    assertEqual(crossHost.resolved_worker_engine, 'claude', 'explicit worker target is resolved without family fallback');
    assertEqual(crossHost.worker_reason_code, 'sidecar-declared', 'runtime validation accepts the declared sidecar');
    assertEqual(crossHost.dispatch_allowed, true, 'guard allows the supported Codex-to-Claude unit');
    assertEqual(crossHost.dispatch_reason_code, 'runtime-posture-observed', 'guard observation owns the public dispatch reason');
    assertEqual(crossHost.dispatch_posture, 'observe', 'supported cross-host unit carries observed posture');
    assertEqual(crossHost.dispatch_decision, 'advisory', 'supported cross-host unit carries advisory decision');

    const modeOnly = dispatch(f, {
      unitType: 'execute-task', hostRuntime: 'codex', workerMode: 'native',
    });
    assertEqual(modeOnly.worker_engine, 'native', 'explicit mode prevents route projection of an omitted worker engine');
    assertEqual(modeOnly.worker_mode, 'native', 'explicit native mode is never rewritten');
    assertEqual(modeOnly.resolved_worker_engine, 'codex', 'explicit native worker resolves only through the host seam');
    assertEqual(modeOnly.dispatch_allowed, true, 'explicit native host worker remains allowed');

    const mismatch = dispatch(f, {
      unitType: 'execute-task', hostRuntime: 'codex', workerEngine: 'claude', workerMode: 'native',
    });
    assertEqual(mismatch.worker_engine, 'claude', 'native mismatch preserves requested worker');
    assertEqual(mismatch.dispatch_allowed, false, 'native cross-host mismatch is refused');
    assertEqual(mismatch.dispatch_reason_code, 'native-engine-host-mismatch', 'native mismatch reason is stable');
    assertEqual(mismatch.dispatch_posture, null, 'native mismatch never reaches posture selection');
    assertEqual(mismatch.dispatch_decision, 'error', 'native mismatch remains a validation error');
    assert(typeof mismatch.dispatch_hint === 'string' && mismatch.dispatch_hint.includes('native-engine-host-mismatch'),
      'native mismatch receives an actionable canonical-code hint', mismatch.dispatch_hint);

    const invalidMode = dispatch(f, {
      unitType: 'execute-task', hostRuntime: 'codex', workerMode: 'turbo',
    });
    assertEqual(invalidMode.dispatch_allowed, false, 'explicit invalid mode is validated instead of derived');
    assertEqual(invalidMode.dispatch_reason_code, 'invalid-worker-mode', 'explicit invalid mode keeps the canonical reason code');
    assertEqual(invalidMode.worker_reason_code, 'invalid-worker-mode', 'worker and dispatch diagnostics retain the runtime code');
    assertEqual(invalidMode.dispatch_posture, null, 'invalid mode cannot be hidden by posture composition');
    assertEqual(invalidMode.dispatch_decision, 'error', 'invalid mode remains a validation error');
    assert(typeof invalidMode.dispatch_hint === 'string' && invalidMode.dispatch_hint.includes('invalid-worker-mode'),
      'invalid mode receives an actionable canonical-code hint', invalidMode.dispatch_hint);
    cleanup(f);
  });

  runCase('runtime decision is stable for CRLF and Unicode/space paths on each supported platform', () => {
    const f = mkFixture({});
    const portableDir = path.join(f.dir, 'unicode espaço – runtime');
    fs.mkdirSync(portableDir, { recursive: true });
    const planPath = path.join(portableDir, 'T01 – PLAN.md');
    fs.writeFileSync(planPath, '---\r\ntier: standard\r\nworker: Codex\r\n---\r\n# task\r\n', 'utf8');
    const results = ['win32', 'darwin', 'linux'].map((platform) => resolveDispatch({
      cwd: portableDir,
      planPath,
      unitType: 'execute-task',
      hostRuntime: 'codex',
      workerEngine: 'native',
      platform,
    }));
    for (const [index, result] of results.entries()) {
      assertEqual(result.host_runtime, 'codex', `platform ${['win32', 'darwin', 'linux'][index]} keeps host`);
      assertEqual(result.resolved_worker_engine, 'codex', `platform ${['win32', 'darwin', 'linux'][index]} resolves native`);
      assertEqual(result.dispatch_allowed, true, `platform ${['win32', 'darwin', 'linux'][index]} allows dispatch`);
    }
    assertEqual(JSON.stringify(results[0]), JSON.stringify(results[1]), 'Windows/macOS decisions are identical');
    assertEqual(JSON.stringify(results[1]), JSON.stringify(results[2]), 'macOS/Linux decisions are identical');
    cleanup(f);
  });

  runCase('implicit Codex-to-Codex sidecar is refused before dispatch', () => {
    const f = mkFixture({});
    const r = dispatch(f, {
      unitType: 'execute-task', hostRuntime: 'codex', workerEngine: 'codex', workerMode: 'sidecar',
    });
    assertEqual(r.dispatch_allowed, false, 'implicit same-host sidecar is refused');
    assertEqual(r.dispatch_reason_code, 'implicit-recursion-refused', 'recursion refusal uses stable reason code');
    assertEqual(r.worker_reason_code, 'implicit-recursion-refused', 'worker diagnostic matches dispatch refusal');
    cleanup(f);
  });

  runCase('explicitly declared same-host sidecar remains representable', () => {
    const f = mkFixture({});
    const r = dispatch(f, {
      unitType: 'execute-task', hostRuntime: 'codex', workerEngine: 'codex', workerMode: 'sidecar', sidecarDeclared: true,
    });
    assertEqual(r.dispatch_allowed, true, 'declared same-host sidecar is allowed by the contract');
    assertEqual(r.sidecar_declared, true, 'declaration is emitted');
    assertEqual(r.resolved_worker_engine, 'codex', 'declared sidecar keeps its Codex target');
    assertEqual(r.worker_reason_code, 'sidecar-declared', 'declared sidecar reason is stable');
    cleanup(f);
  });

  runCase('cross-host sidecar requires an explicit declaration without fallback', () => {
    const f = mkFixture({});
    const r = dispatch(f, {
      unitType: 'execute-task', hostRuntime: 'claude', workerEngine: 'codex', workerMode: 'sidecar',
    });
    assertEqual(r.dispatch_allowed, false, 'undeclared cross-host sidecar is refused');
    assertEqual(r.dispatch_reason_code, 'sidecar-declaration-required', 'cross-host refusal is stable');
    assertEqual(r.resolved_worker_engine, '', 'refusal does not choose a fallback worker');
    assertEqual(r.dispatch_posture, null, 'undeclared sidecar is refused before posture selection');
    assertEqual(r.dispatch_decision, 'error', 'undeclared sidecar remains a runtime validation error');
    assert(typeof r.dispatch_hint === 'string' && r.dispatch_hint.includes('sidecar-declaration-required'),
      'undeclared sidecar gets an actionable canonical-code hint', r.dispatch_hint);
    cleanup(f);
  });

  runCase('unknown host is a deterministic resolver refusal, never a Claude fallback', () => {
    const f = mkFixture({});
    const r = dispatch(f, { unitType: 'execute-task', hostRuntime: 'unknown-host' });
    assertEqual(r.dispatch_allowed, false, 'unknown host is refused');
    assertEqual(r.dispatch_reason_code, 'invalid-host-runtime', 'unknown host reason is stable');
    assertEqual(r.host_runtime, 'unknown-host', 'refusal echoes the requested host for diagnosis');
    assertEqual(r.resolved_worker_engine, '', 'unknown host does not fall back to Claude');
    assertEqual(r.dispatch_posture, null, 'unknown host cannot select posture');
    assertEqual(r.dispatch_decision, 'error', 'unknown host remains a runtime validation error');
    assert(typeof r.dispatch_hint === 'string' && r.dispatch_hint.includes('invalid-host-runtime'),
      'unknown host gets an actionable canonical-code hint', r.dispatch_hint);
    cleanup(f);
  });

  runCase('CLI represents an explicitly declared sidecar', () => {
    const f = mkFixture({});
    const cli = spawnSync('node', [SCRIPT, '--json', '--unit-type', 'execute-task', '--host-runtime', 'codex', '--worker-engine', 'codex', '--worker-mode', 'sidecar', '--sidecar-declared', '--cwd', f.dir], { encoding: 'utf8', env: cliEnv });
    let parsed = null;
    try { parsed = JSON.parse(cli.stdout); } catch (error) { fail('sidecar CLI stdout is valid JSON', error.message); }
    assertEqual(cli.status, 0, 'declared sidecar CLI exits zero');
    assert(parsed && parsed.dispatch_allowed === true, 'declared sidecar CLI permits dispatch', cli.stdout);
    assert(parsed && parsed.worker_reason_code === 'sidecar-declared', 'declared sidecar CLI reports its reason', cli.stdout);
    cleanup(f);
  });
});

process.stdout.write(`\nResults: ${passes} passed, ${fails} failed\n`);
process.exit(fails > 0 ? 1 : 0);
