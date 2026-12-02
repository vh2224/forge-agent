#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const installer = require('./forge-installer.js');
const capabilities = require('./forge-capabilities.js');

let passed = 0;
function test(name, fn) { fn(); passed++; process.stdout.write(`  ✓ ${name}\n`); }
function fixture({ configurationOnly = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-installer space-Ω-'));
  const forgeHome = path.join(root, 'Forge Home');
  const claudeHome = path.join(root, 'Claude Home');
  const codexHome = path.join(root, 'Codex Home');
  const projectRoot = path.join(root, 'Project Root');
  let repo = path.resolve(__dirname, '..');
  if (configurationOnly) {
    // Configuration/ownership cases need real source bytes, not the entire runtime.
    const source = repo;
    repo = path.join(root, 'Source');
    for (const file of ['forge-source-manifest.json', 'forge-capabilities.json', 'forge-prefs.schema.json', 'shared/templates/claude/settings.jsonc']) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.copyFileSync(path.join(source, file), path.join(repo, file));
    }
    const manifestFile = path.join(repo, 'forge-source-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.sources = manifest.sources.filter(source => ['agents', 'commands', 'skills', 'dispatch-templates', 'claude-settings', 'configuration'].includes(source.source_id));
    for (const directory of ['agents', 'commands', 'skills', 'shared/templates/dispatch']) fs.mkdirSync(path.join(repo, directory), { recursive: true });
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  }
  const options = { repo, forgeHome, claudeHome, codexHome, projectRoot, userHome: root, skipCapabilityCheck: true, codexQuestionBinary: 'fixture-codex', questionSpawnSync: () => ({ status: 0, stdout: '' }) };
  return { root, forgeHome, claudeHome, codexHome, projectRoot, options, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
function files(root) { return fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).map((entry) => entry.name).sort() : []; }

test('runtime install omits tests and update backs up only known unchanged development copies', () => {
  const data = fixture();
  try {
    installer.install({ ...data.options, runtime: 'both' });
    const scripts = path.join(data.forgeHome, 'scripts');
    assert(!files(scripts).some(name => name.endsWith('.test.js') || name === 'forge-smoke.js'));
    assert(fs.existsSync(path.join(scripts, 'forge-doctor.js')));
    assert(fs.existsSync(path.join(scripts, 'forge-personal-context.js')));
    assert(fs.existsSync(path.join(data.forgeHome, 'shared', 'forge-personal-context.md')));
    assert(fs.existsSync(path.join(scripts, 'forge-entry-assessment.js')));
    const nativeInvocationPath = path.join(scripts, 'forge-native-invocation.js');
    assert(fs.existsSync(nativeInvocationPath));
    const taskPreparationPath = path.join(scripts, 'forge-task-preparation.js');
    assert(fs.existsSync(taskPreparationPath));
    const taskPreparation = require(taskPreparationPath);
    for (const name of ['prepareStandaloneTask', 'startStandaloneTaskPreparation',
      'acceptStandaloneTaskPreparation', 'PHASE_CONTRACTS']) assert(taskPreparation[name], name);
    assert(fs.existsSync(path.join(data.forgeHome, 'shared', 'forge-intent-entry.md')));
    assert(fs.existsSync(path.join(data.forgeHome, 'shared', 'forge-task-preparation.md')));
    for (const home of [data.claudeHome, data.codexHome]) {
      const entry = fs.readFileSync(path.join(home, 'commands', 'forge-init.md'), 'utf8');
      assert(entry.includes('forge-personal-context.js') && entry.includes('--snapshot'));
      // The entry contract is distributed, not hand-maintained inside each home.
      assert(entry.includes('shared/forge-intent-entry.md'));
      const boot = fs.readFileSync(path.join(home, 'commands', 'forge.md'), 'utf8');
      assert(boot.includes('shared/forge-intent-entry.md') && boot.includes('--assessment'));
      assert(boot.includes('forge-personal-context.js" --summary --cwd "$WORKING_DIR"'), 'installed boot does not run the bounded summary');
      const task = fs.readFileSync(path.join(home, 'skills', 'forge-task', 'SKILL.md'), 'utf8');
      assert(task.includes('forge-entry-assessment.js') && task.includes('REUSE_RESEARCH'));
      const runtime = home === data.claudeHome ? 'claude' : 'codex';
      const preparation = task.slice(task.indexOf('### Canonical preparation caller'), task.indexOf('### Step 4.5'));
      assert(preparation.includes('forge-task-preparation.js'));
      assert(new RegExp(`hostRuntime: ["']${runtime}["']`).test(preparation), `${runtime} preparation host drift`);
      for (const phase of ['brainstorm', 'discuss', 'research', 'plan']) assert(preparation.includes(`phase:\"${phase}\"`));
      assert(!/worker_mode:native|workerMode:\s*["']native["']/.test(preparation));
      assert(preparation.includes('nativeFailure:{reason_code,provider_called:false}'));
      assert(!/effort:\s*\{RESOLVED_EFFORT\}|thinking:\s*adaptive/.test(preparation));
    }
    for (const skill of ['forge-task', 'forge-auto', 'forge-next']) {
      const projected = fs.readFileSync(path.join(data.codexHome, 'skills', skill, 'SKILL.md'), 'utf8');
      assert.match(projected, /buildNativeInvocation/, `${skill} lacks the installed native adapter contract`);
      assert.match(projected, /observeClaudeAgentBinding/, `${skill} lacks real Claude agent binding observation`);
      assert.match(projected, /SHA-256/, `${skill} lacks stable Claude binding provenance`);
      assert.match(projected, /Prompt text is not an effort API|prompt header is descriptive text,\s*not an effort API/i,
        `${skill} incorrectly permits prompt text as Claude effort transport`);
      assert.match(projected, /`reasoning_effort`/, `${skill} lacks the installed effort argument`);
      assert.match(projected, /(?:forkTurns|fork_turns):?'none'/, `${skill} lacks the installed bounded fork`);
      assert.doesNotMatch(projected, /model:\s*\$MODEL_ALIAS|using frontmatter/i,
        `${skill} retained the legacy native alias/default path`);
    }
    const installedSidecar = require(path.join(scripts, 'forge-unit-sidecar.js'));
    const installedMemoryPrompt = installedSidecar.memoryPrompt({
      sourceUnitType: 'execute-task', summaryContent: 'installed sidecar fixture',
    }, 'T01');
    assert.match(installedMemoryPrompt, /Read-only memory extraction/);
    assert.match(installedMemoryPrompt, /installed sidecar fixture/);
    assert.match(installedMemoryPrompt, /project-specific, non-obvious, durable facts/);
    const { buildNativeInvocation } = require(nativeInvocationPath);
    const invocation = buildNativeInvocation({
      hostRuntime: 'codex',
      resolvedDispatch: {
        host_runtime: 'codex', resolved_worker_engine: 'codex', dispatch_engine: 'codex',
        worker_mode: 'native', dispatch_allowed: true, config_ok: true,
        model_requested: 'gpt-6-sol', model_resolved: 'gpt-6-sol',
        model: 'gpt-6-sol', effort: 'medium',
      },
      activeCapabilities: {
        available: true, tool: 'spawn_agent', source: 'installer-test-active-tool',
        models: ['gpt-6-sol'], reasoning_efforts: ['medium'], fork_turns: ['none'],
      },
      agentType: 'forge-executor', taskName: 'execute-task-T01',
      prompt: installedMemoryPrompt, forkTurns: 'none',
    });
    assert.strictEqual(invocation.ok, true, JSON.stringify(invocation));
    assert.strictEqual(invocation.tool, 'spawn_agent');
    assert.strictEqual(invocation.args.message, installedMemoryPrompt);
    assert.deepStrictEqual(
      {
        model: invocation.args.model,
        reasoning_effort: invocation.args.reasoning_effort,
        fork_turns: invocation.args.fork_turns,
      },
      { model: 'gpt-6-sol', reasoning_effort: 'medium', fork_turns: 'none' },
    );
    const projected = fs.readFileSync(path.join(data.projectRoot, 'AGENTS.md'), 'utf8');
    assert(require('./forge-instructions.js').readContext('personal').content.includes('--snapshot'));
    assert(projected.includes('`entry` antes'));
    const personalContract = require('./forge-instructions.js').renderPersonalContract();
    assert(personalContract.includes('--summary --cwd') && projected.includes('--summary --cwd'), 'AGENTS.md lacks the summary-first personal bootstrap');
    assert.strictEqual(require('./forge-instructions.js').readContext('personal').content, personalContract);
    // The installed copy answers by itself: another project, clean profile, no source tree.
    assert(fs.existsSync(path.join(scripts, 'forge-personal-summary.js')));
    const otherProject = path.join(data.root, 'Other Project Ω');
    fs.mkdirSync(path.join(otherProject, '.gsd', 'tasks'), { recursive: true });
    const cleanHome = path.join(data.root, 'Clean Home');
    const summary = spawnSync(process.execPath, [path.join(scripts, 'forge-personal-context.js'), '--summary', '--cwd', otherProject], {
      cwd: otherProject, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, HOME: cleanHome, USERPROFILE: cleanHome, FORGE_HOME: data.forgeHome },
    });
    assert.strictEqual(summary.status, 0, summary.stdout + summary.stderr);
    assert(Buffer.byteLength(summary.stdout, 'utf8') <= 4096 && summary.stdout.split('\n').length === 2, 'installed summary is not one bounded line');
    const parsedSummary = JSON.parse(summary.stdout);
    assert.deepStrictEqual([parsedSummary.status, parsedSummary.reason, parsedSummary.scope, parsedSummary.works], ['ok', 'no-bindings', 'summary', []]);
    assert(!fs.existsSync(cleanHome), 'installed summary created a personal profile');
    const installedContract = require(path.join(scripts, 'forge-instructions.js')).renderBlock();
    assert(installedContract.includes('provider_called:false'), 'installed source lacks provider-call diagnostic');
    assert(installedContract.includes('instalação efetivamente lida'), 'installed source lacks installation-source diagnostic');
    assert(fs.existsSync(path.join(scripts, 'fixtures', 'offline-ci', 'matrix.json')));
    const unchanged = path.join(scripts, 'forge-hook-stop.test.js');
    const customized = path.join(scripts, 'forge-installer.test.js');
    const unknown = path.join(scripts, 'operator.test.js');
    fs.copyFileSync(path.join(__dirname, 'forge-hook-stop.test.js'), unchanged);
    fs.writeFileSync(customized, 'operator edits\n');
    fs.writeFileSync(unknown, 'operator suite\n');
    const before = fs.readFileSync(unchanged);
    const options = { ...data.options, runtime: 'both', update: true };
    const preview = installer.install({ ...options, dryRun: true });
    assert(preview.plan.some(item => item.op === 'remove' && item.destination === unchanged));
    assert.deepStrictEqual(fs.readFileSync(unchanged), before, 'dry run preserves installed copies');
    const applied = installer.install(options);
    assert(!fs.existsSync(unchanged));
    assert.deepStrictEqual(fs.readFileSync(path.join(applied.backup, 'scripts', path.basename(unchanged))), before);
    assert.strictEqual(fs.readFileSync(customized, 'utf8'), 'operator edits\n');
    assert.strictEqual(fs.readFileSync(unknown, 'utf8'), 'operator suite\n');
    assert(applied.plan.some(item => item.reason === 'development-file-customized' && item.destination === customized));
  } finally { data.cleanup(); }
});

test('installed autonomy CLI runs from Forge home with owner-only project input', () => {
  const data = fixture();
  try {
    installer.install({ ...data.options, runtime: 'both' });
    const installedScripts = path.join(data.forgeHome, 'scripts');
    const runtimeFiles = [
      'forge-autonomy.js',
      'forge-autonomy-sources.js',
      'forge-delivery.js',
      'forge-evidence-path.js',
      'forge-git-process.js',
      'forge-home.js',
      'forge-ids.js',
      'forge-ignore.js',
      'forge-isolation.js',
      'forge-lock.js',
      'forge-model-alias.js',
      'forge-must-haves.js',
      'forge-prefs.js',
      'forge-repos.js',
      'forge-runs.js',
      'forge-runtime.js',
      'forge-vcs.js',
      'forge-workspace.js',
    ];
    for (const file of runtimeFiles) {
      assert(fs.existsSync(path.join(installedScripts, file)), `dependência da CLI de autonomia não instalada: ${file}`);
    }
    assert(fs.existsSync(path.join(data.forgeHome, 'shared', 'forge-autonomy.md')),
      'documentação da CLI de autonomia não instalada');

    const gsd = path.join(data.projectRoot, '.gsd');
    fs.mkdirSync(gsd, { recursive: true });
    fs.writeFileSync(path.join(gsd, 'PROJECT.md'), '# Projeto temporário\n');
    const inputFile = path.join(data.projectRoot, 'autonomy-input.json');
    fs.writeFileSync(inputFile, JSON.stringify({
      schema_version: 1,
      owner_root: '.',
      target: { type: 'task', id: 'TASK-014' },
      sources: { gates: [], events: [], results: [] },
    }));

    const run = spawnSync(process.execPath, [path.join(installedScripts, 'forge-autonomy.js'), '--input', inputFile, '--json'], {
      cwd: data.projectRoot,
      encoding: 'utf8',
    });
    assert.strictEqual(run.status, 0, `CLI instalada falhou:\n${run.stderr || run.stdout}`);
    const report = JSON.parse(run.stdout);
    assert.strictEqual(report.valid, true);
    assert.deepStrictEqual(report.target, { id: 'TASK-014', scope: 'legacy', type: 'task' });
    assert.deepStrictEqual(Object.keys(report.families), ['human_interventions', 'time', 'reviews', 'resumptions']);
  } finally { data.cleanup(); }
});

test('native question contract reaches installed consumers and safe feature defaults', () => {
  const data = fixture();
  try {
    const supported = { ...data.options, runtime: 'both', questionSpawnSync: () => ({ status: 0, stdout: 'default_mode_request_user_input under development false\n' }) };
    installer.install(supported);
    const read = file => fs.readFileSync(file, 'utf8');
    const config = path.join(data.codexHome, 'config.toml');
    assert(read(config).includes('default_mode_request_user_input = true'));
    for (const name of ['CLAUDE.md', 'AGENTS.md']) assert(read(path.join(data.projectRoot, name)).includes('--context interaction'));
    const contract = read(path.join(data.forgeHome, 'shared', 'forge-interaction.md'));
    assert(contract.includes('A required live decision remains pending'));
    assert(contract.includes('optional-only tool'));
    assert(read(path.join(data.claudeHome, 'agents', 'forge-discusser.md')).includes('Native questions:'));
    for (const file of [
      path.join(data.codexHome, 'agents', 'forge-discusser.toml'),
      path.join(data.codexHome, 'skills', 'forge-task', 'SKILL.md'),
      path.join(data.codexHome, 'commands', 'forge.md'),
      path.join(data.codexHome, 'templates', 'dispatch', 'execute-task.md'),
    ]) assert(read(file).includes('A required live decision remains pending'), file);
    const planGate = read(path.join(data.forgeHome, 'shared', 'forge-plan-gate.md'));
    assert(planGate.includes('JSON.parse(process.argv[1])'));
    assert(planGate.includes('Missing counts never authorize'));
    for (const home of [data.claudeHome, data.codexHome]) {
      const skill = read(path.join(home, 'skills', 'forge-task', 'SKILL.md'));
      const gate = skill.slice(skill.indexOf('### Step 4.5'), skill.indexOf('### Step 5 '));
      assert(gate.includes('read and execute') && gate.includes('shared/forge-plan-gate.md'), home);
      assert(gate.includes('MODE = interactive') && gate.includes('task/{TASK_ID}'), home);
    }
    const explicit = '# user bytes\r\n[features]\r\ndefault_mode_request_user_input = false # choice\r\n[tui]\r\nstatus_line = []\r\n';
    fs.writeFileSync(config, explicit);
    installer.install({ ...supported, update: true });
    assert.strictEqual(read(config), explicit);
    const agents = read(path.join(data.projectRoot, 'AGENTS.md'));
    installer.install({ ...supported, update: true });
    assert.strictEqual(read(config), explicit);
    assert.strictEqual(read(path.join(data.projectRoot, 'AGENTS.md')), agents);
    assert(!fs.existsSync(path.join(data.projectRoot, 'shared')), 'consumer fixture must not own shared/');
    const installedSync = require(path.join(data.forgeHome, 'scripts', 'forge-instructions.js'));
    assert.strictEqual(installedSync.syncInstructions(data.projectRoot).files.some(f => f.outcome === 'skipped' && f.reason.startsWith('unreadable')), false);
  } finally { data.cleanup(); }
});

test('question feature dry-run is offline and update adds only after supported probing', () => {
  const data = fixture({ configurationOnly: true });
  try {
    const config = path.join(data.codexHome, 'config.toml');
    fs.mkdirSync(data.codexHome, { recursive: true });
    const original = '[tui]\nstatus_line = []\n# operator\n';
    fs.writeFileSync(config, original);
    installer.install({ ...data.options, runtime: 'codex', dryRun: true, questionSpawnSync: () => { throw new Error('must not probe dry run'); } });
    assert.strictEqual(fs.readFileSync(config, 'utf8'), original);
    assert(!fs.existsSync(data.forgeHome));
    installer.install({ ...data.options, runtime: 'codex', questionSpawnSync: () => ({ status: 1 }) });
    assert.strictEqual(fs.readFileSync(config, 'utf8'), original);
    installer.install({ ...data.options, runtime: 'codex', update: true, questionSpawnSync: () => ({ status: 0, stdout: 'default_mode_request_user_input stable false\n' }) });
    assert(fs.readFileSync(config, 'utf8').includes('features.default_mode_request_user_input = true'));
  } finally { data.cleanup(); }
});

test('rejects an unknown runtime before writing', () => {
  const data = fixture();
  try { assert.throws(() => installer.install({ ...data.options, runtime: 'agy' }), /runtime inválido/); assert.strictEqual(fs.existsSync(data.forgeHome), false); } finally { data.cleanup(); }
});

test('dry-run plans Claude-only without touching Forge, Claude, or Codex homes', () => {
  const data = fixture();
  try {
    const report = installer.install({ ...data.options, runtime: 'claude', dryRun: true });
    assert.strictEqual(report.dry_run, true);
    assert(report.plan.some((entry) => entry.destination === path.join(data.forgeHome, 'scripts')) || report.plan.some((entry) => entry.destination.includes(`${path.sep}scripts`)));
    assert.strictEqual(fs.existsSync(data.forgeHome), false);
    assert.strictEqual(fs.existsSync(data.claudeHome), false);
    assert.strictEqual(fs.existsSync(data.codexHome), false);
  } finally { data.cleanup(); }
});

test('shared references and cross-platform launchers are installed by the Node core', () => {
  const data = fixture();
  try {
    const report = installer.install({ ...data.options, runtime: 'both' });
    assert.strictEqual(fs.existsSync(path.join(data.forgeHome, 'shared', 'forge-review.md')), true);
    assert.strictEqual(fs.existsSync(path.join(data.forgeHome, 'shared', 'forge-dispatch.md')), true);
    assert.strictEqual(fs.existsSync(path.join(data.forgeHome, 'schemas', 'challenge.schema.json')), true);
    assert.strictEqual(fs.existsSync(path.join(data.root, '.local', 'bin', 'forge-status.cmd')), true);
    assert(report.plan.some((entry) => entry.destination && entry.destination.endsWith(path.join('shared', 'forge-state.md'))));
  } finally { data.cleanup(); }
});

test('--with-app is planned on macOS, executed through bash, and skipped elsewhere', () => {
  const plan = [];
  const calls = [];
  const repo = path.resolve(__dirname, '..');
  const dry = installer.installApp(repo, plan, { withApp: true, dryRun: true }, 'darwin');
  assert.strictEqual(dry.status, 'planned');
  assert(plan.some((entry) => entry.op === 'app-build'));
  const built = installer.installApp(repo, [], {
    withApp: true,
    spawnSync: (command, args, options) => { calls.push({ command, args, options }); return { status: 0 }; },
  }, 'darwin');
  assert.strictEqual(built.status, 'installed');
  assert.deepStrictEqual(calls[0].args.slice(-1), ['--install']);
  assert.strictEqual(calls[0].options.shell, false);
  assert.strictEqual(calls[0].options.stdio, 'inherit');
  // In JSON mode this process's stdout is the report the remote bootstrap
  // parses; the swift build's progress corrupted it once (2026-09-07, "▸
  // Limpando…" inside the JSON) and a fully applied install read as a failure.
  const jsonCalls = [];
  const routed = installer.installApp(repo, [], {
    withApp: true,
    jsonOutput: true,
    spawnSync: (command, args, options) => { jsonCalls.push({ command, args, options }); return { status: 0 }; },
  }, 'darwin');
  assert.strictEqual(routed.status, 'installed');
  assert.deepStrictEqual(jsonCalls[0].options.stdio, ['inherit', 2, 'inherit'],
    'em modo JSON o stdout do build precisa desaguar no stderr, nunca no relatório');
  assert.strictEqual(installer.installApp(repo, [], { withApp: true }, 'linux').reason, 'macos-only');
  assert.strictEqual(installer.installApp(repo, [], { withApp: true }, 'win32').reason, 'macos-only');
});

test('Claude-only writes shared core once and only Claude projection', () => {
  const data = fixture();
  try {
    const report = installer.install({ ...data.options, runtime: 'claude' });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(fs.readFileSync(path.join(data.forgeHome, 'VERSION'), 'utf8'), `${installer.VERSION}\n`);
    assert.strictEqual(fs.existsSync(path.join(data.forgeHome, 'scripts', 'forge-home.js')), true);
    assert.strictEqual(fs.existsSync(path.join(data.forgeHome, 'forge-capabilities.json')), true);
    assert.strictEqual(fs.existsSync(path.join(data.forgeHome, 'manifest.json')), true);
    assert.strictEqual(fs.existsSync(path.join(data.claudeHome, 'agents')), true);
    assert.strictEqual(fs.existsSync(path.join(data.projectRoot, 'CLAUDE.md')), true);
    assert.strictEqual(fs.existsSync(data.codexHome), false);
    const manifest = JSON.parse(fs.readFileSync(path.join(data.forgeHome, 'manifest.json'), 'utf8'));
    assert.deepStrictEqual(Object.keys(manifest.adapters), ['claude']);
  } finally { data.cleanup(); }
});

test('Codex-only does not read or write Claude home and both keeps one core', () => {
  const data = fixture();
  try {
    const report = installer.install({ ...data.options, runtime: 'codex' });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(fs.existsSync(data.claudeHome), false);
    assert.strictEqual(fs.existsSync(path.join(data.projectRoot, 'AGENTS.md')), true);
    assert.strictEqual(fs.existsSync(path.join(data.codexHome, 'agents')), true);
    assert.match(fs.readFileSync(path.join(data.codexHome, 'config.toml'), 'utf8'), /context-used/);
    const both = installer.install({ ...data.options, runtime: 'both', update: true });
    assert.strictEqual(both.ok, true);
    assert.strictEqual(fs.existsSync(path.join(data.claudeHome, 'agents')), true);
    assert.strictEqual(fs.existsSync(path.join(data.codexHome, 'agents')), true);
    assert.strictEqual(files(data.forgeHome).filter((name) => name === 'scripts').length, 1);
  } finally { data.cleanup(); }
});

test('Codex install adds status line to user config; dry-run and updates preserve user choices', () => {
  const data = fixture({ configurationOnly: true });
  try {
    fs.mkdirSync(data.codexHome, { recursive: true });
    const configPath = path.join(data.codexHome, 'config.toml');
    const original = 'model = "operator-model"\r\n'
      + 'developer_instructions = "Explain status_line"\r\n'
      + '[tui]\r\nnotifications = false # configure status_line later\r\n'
      + '[mcp_servers.example.env]\r\nstatus_line = "verbose"\r\n';
    fs.writeFileSync(configPath, original);
    installer.install({ ...data.options, runtime: 'codex', dryRun: true });
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), original);
    installer.install({ ...data.options, runtime: 'codex' });
    const installed = fs.readFileSync(configPath, 'utf8');
    assert.match(installed, /context-used/);
    assert.match(installed, /model = "operator-model"/);
    assert.match(installed, /notifications = false/);
    assert.strictEqual(installed.replace(/status_line = \[[^\r\n]+\r\n/, ''), original);
    // An older installation without the option receives it on --update too.
    fs.writeFileSync(configPath, original);
    installer.install({ ...data.options, runtime: 'codex', update: true });
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), installed);
    const customized = installed.replace(/status_line = [^\r\n]+/, 'status_line = []');
    fs.writeFileSync(configPath, customized);
    installer.install({ ...data.options, runtime: 'codex', update: true });
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), customized);
  } finally { data.cleanup(); }
});

test('ambiguous Codex config is preserved with actionable status-line guidance', () => {
  const destination = path.join('Codex Home', 'config.toml');
  const output = installer.render({ runtime: 'codex', forge_home: 'Forge Home', plan: [], manifest: {
    adapters: { codex: { conflicts: [{ destination, reason: 'status-line-manual-merge' }] } },
  } });
  assert(output.includes(destination));
  assert(output.includes('/statusline'));
  assert(!output.includes('--migrate-legacy'));
});

test('presentation limits suggestion is read-only, selected-host local and absent from persisted manifests', () => {
  const data = fixture({ configurationOnly: true });
  try {
    fs.mkdirSync(data.codexHome, { recursive: true });
    const config = path.join(data.codexHome, 'config.toml');
    const selections = [null, require('./forge-codex-statusline').DEFAULT_STATUS_LINE, ['usage-limit', 'secondary-usage-limit'], ['context-used'], ['usage-limit']];
    for (const items of selections) {
      const text = 'personality = "pragmatic"\nmodel_verbosity = "low"\n' + (items ? `tui.status_line = ${JSON.stringify(items)}\n` : '');
      fs.writeFileSync(config, text);
      const mtime = fs.statSync(config).mtimeMs;
      const preview = installer.install({ ...data.options, runtime: 'codex', update: true, dryRun: true });
      assert.strictEqual(fs.readFileSync(config, 'utf8'), text);
      assert.strictEqual(fs.statSync(config).mtimeMs, mtime);
      const missing = items !== null && (!items.includes('usage-limit') || !items.includes('secondary-usage-limit'));
      assert.strictEqual(preview.presentation.suggestions.length, missing ? 1 : 0);
      assert.strictEqual(installer.render(preview).split('\n').filter(line => line.includes('Nada foi alterado.')).length, missing ? 1 : 0);
      const report = installer.install({ ...data.options, runtime: 'codex', update: true });
      assert.strictEqual(report.presentation.suggestions.length, missing ? 1 : 0);
      assert.strictEqual(report.presentation.writes, 0);
      assert.strictEqual(report.presentation.claude, undefined);
      assert(!fs.existsSync(data.claudeHome));
      const after = fs.readFileSync(config, 'utf8');
      if (items) {
        assert.strictEqual(after, text); assert.strictEqual(fs.statSync(config).mtimeMs, mtime);
      } else assert(after.includes('usage-limit'));
      assert(!Object.hasOwn(report.manifest, 'presentation'));
      for (const file of [path.join(data.forgeHome, 'manifest.json'), path.join(data.forgeHome, 'adapters', 'codex', 'manifest.json')]) {
        const persisted = fs.readFileSync(file, 'utf8');
        assert(!persisted.includes('codex-status-line-limits'));
        assert(!persisted.includes('missing_limit_indicators'));
        assert(!persisted.includes('"presentation"'));
      }
    }
    console.log('PASS installer presentation: explicit missing limits get one pt-BR suggestion without config bytes or mtime changes; absent default complete have none; diagnosis stays in memory outside manifests');
  } finally { data.cleanup(); }
});

test('update backs up managed files and preserves prefs and unmanaged files', () => {
  const data = fixture();
  try {
    installer.install({ ...data.options, runtime: 'claude' });
    const prefs = path.join(data.forgeHome, 'forge-agent-prefs.jsonc');
    const unmanaged = path.join(data.forgeHome, 'operator-note.txt');
    const managedAgent = path.join(data.claudeHome, 'agents', 'forge-executor.md');
    fs.writeFileSync(prefs, '{"operator":true}\n');
    fs.writeFileSync(unmanaged, 'keep\n');
    fs.writeFileSync(managedAgent, 'old managed agent\n');
    const report = installer.install({ ...data.options, runtime: 'claude', update: true });
    assert(report.backup && fs.existsSync(report.backup));
    assert.strictEqual(fs.readFileSync(prefs, 'utf8'), '{"operator":true}\n');
    assert.strictEqual(fs.readFileSync(unmanaged, 'utf8'), 'keep\n');
    assert(fs.readdirSync(path.join(data.forgeHome, 'backups')).length >= 1);
    assert.strictEqual(fs.readFileSync(path.join(report.backup, 'adapters', 'claude', 'agents', 'forge-executor.md'), 'utf8'), 'old managed agent\n');
  } finally { data.cleanup(); }
});

test('legacy Claude preference migrates without removing source', () => {
  const data = fixture();
  try {
    fs.mkdirSync(data.claudeHome, { recursive: true });
    const legacy = path.join(data.claudeHome, 'forge-agent-prefs.jsonc');
    fs.writeFileSync(legacy, '{"legacy":true}\n');
    installer.install({ ...data.options, runtime: 'claude' });
    assert.strictEqual(fs.readFileSync(legacy, 'utf8'), '{"legacy":true}\n');
    assert.strictEqual(fs.readFileSync(path.join(data.forgeHome, 'forge-agent-prefs.jsonc'), 'utf8'), '{"legacy":true}\n');
  } finally { data.cleanup(); }
});

test('legacy Claude projections are reported first and migrated only with explicit opt-in', () => {
  const data = fixture();
  try {
    fs.mkdirSync(path.join(data.claudeHome, 'agents'), { recursive: true });
    const legacyAgent = path.join(data.claudeHome, 'agents', 'forge-executor.md');
    fs.writeFileSync(legacyAgent, '---\nname: forge-executor\nlegacy: true\n---\n');
    const preserved = installer.install({ ...data.options, runtime: 'claude', update: true });
    const preservedManifest = preserved.manifest.adapters.claude;
    assert(preserved.backup && fs.existsSync(preserved.backup));
    assert(preservedManifest.conflicts.some((item) => item.destination === legacyAgent));
    assert.match(fs.readFileSync(legacyAgent, 'utf8'), /legacy: true/);
    const migrated = installer.install({ ...data.options, runtime: 'claude', update: true, migrateLegacy: true });
    assert.strictEqual(migrated.manifest.adapters.claude.conflicts.length, 0);
    assert.match(fs.readFileSync(legacyAgent, 'utf8'), /^<!-- forge-source:agents/m);
    assert(migrated.backup && fs.existsSync(migrated.backup));
  } finally { data.cleanup(); }
});

test('switching from Claude-only to both fills the missing Codex projection', () => {
  const data = fixture();
  try {
    installer.install({ ...data.options, runtime: 'claude' });
    assert.strictEqual(fs.existsSync(path.join(data.codexHome, 'agents')), false);
    const report = installer.install({ ...data.options, runtime: 'both' });
    assert.strictEqual(report.already_installed, undefined);
    assert.strictEqual(fs.existsSync(path.join(data.codexHome, 'agents')), true);
    const manifest = JSON.parse(fs.readFileSync(path.join(data.forgeHome, 'manifest.json'), 'utf8'));
    assert.deepStrictEqual(Object.keys(manifest.adapters).sort(), ['claude', 'codex']);
  } finally { data.cleanup(); }
});

test('user-owned project projection is reported as a conflict and never marked complete', () => {
  const data = fixture();
  try {
    fs.mkdirSync(data.projectRoot, { recursive: true });
    fs.writeFileSync(path.join(data.projectRoot, 'AGENTS.md'), '# operator-owned\n');
    const first = installer.install({ ...data.options, runtime: 'codex' });
    assert(first.manifest.adapters.codex.conflicts.length > 0);
    const second = installer.install({ ...data.options, runtime: 'codex' });
    assert.strictEqual(second.already_installed, undefined);
    assert.match(fs.readFileSync(path.join(data.projectRoot, 'AGENTS.md'), 'utf8'), /operator-owned/);
  } finally { data.cleanup(); }
});

test('sentinels prove the non-selected home remains byte-identical', () => {
  const data = fixture();
  try {
    fs.mkdirSync(data.codexHome, { recursive: true });
    fs.mkdirSync(data.claudeHome, { recursive: true });
    const codexSentinel = path.join(data.codexHome, 'operator-sentinel.txt');
    const claudeSentinel = path.join(data.claudeHome, 'operator-sentinel.txt');
    fs.writeFileSync(codexSentinel, 'codex untouched\r\n');
    installer.install({ ...data.options, runtime: 'claude' });
    assert.strictEqual(fs.readFileSync(codexSentinel, 'utf8'), 'codex untouched\r\n');
    fs.writeFileSync(claudeSentinel, 'claude untouched\r\n');
    installer.install({ ...data.options, runtime: 'claude' });
    assert.strictEqual(fs.readFileSync(claudeSentinel, 'utf8'), 'claude untouched\r\n');
  } finally { data.cleanup(); }
});

test('repeating a selected install is byte-idempotent', () => {
  const data = fixture();
  try {
    const first = installer.install({ ...data.options, runtime: 'both' });
    const snapshot = {};
    for (const file of [path.join(data.forgeHome, 'VERSION'), path.join(data.forgeHome, 'manifest.json'), path.join(data.claudeHome, 'agents', 'forge-executor.md'), path.join(data.codexHome, 'agents', 'forge-executor.toml')]) snapshot[file] = fs.readFileSync(file);
    const second = installer.install({ ...data.options, runtime: 'both' });
    assert.strictEqual(second.already_installed, true);
    for (const [file, bytes] of Object.entries(snapshot)) assert.deepStrictEqual(fs.readFileSync(file), bytes);
    assert.strictEqual(first.runtime, second.runtime);
  } finally { data.cleanup(); }
});

test('update dry-run keeps a deterministic non-colliding backup plan', () => {
  const data = fixture();
  try {
    installer.install({ ...data.options, runtime: 'claude' });
    const left = installer.install({ ...data.options, runtime: 'claude', update: true, dryRun: true });
    const right = installer.install({ ...data.options, runtime: 'claude', update: true, dryRun: true });
    assert.strictEqual(JSON.stringify(left.plan), JSON.stringify(right.plan));
    assert.match(left.backup || '', /dry-run/);
  } finally { data.cleanup(); }
});

test('update retires legacy Claude scripts only on apply and leaves a tombstone', () => {
  const data = fixture();
  try {
    const legacy = path.join(data.root, '.claude', 'scripts');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'forge-old.js'), 'legacy\n');
    const dry = installer.install({ ...data.options, runtime: 'claude', update: true, dryRun: true });
    assert(dry.plan.some((entry) => entry.op === 'retire' && entry.source === legacy));
    assert.strictEqual(fs.existsSync(path.join(legacy, 'forge-old.js')), true);
    const applied = installer.install({ ...data.options, runtime: 'claude', update: true });
    assert.strictEqual(fs.existsSync(path.join(legacy, 'README.md')), true);
    assert(applied.plan.some((entry) => entry.op === 'retire'));
    const second = installer.install({ ...data.options, runtime: 'claude', update: true });
    assert(second.plan.some((entry) => entry.op === 'skip' && entry.reason === 'already-retired'));
  } finally { data.cleanup(); }
});

// ── Retirement classifies before it moves ───────────────────────────────────
//
// Measured on a real 4.15.0 update: `retireLegacyScripts` renamed the whole
// `~/.claude/scripts` directory. 93 files moved, 91 of them `forge-*`. One of the
// other two was the operator's `svn-session-reconcile.py`, invoked by a
// `SessionStart` hook in `settings.json` — after the update that hook pointed at
// a file that no longer existed and failed silently at every session start. The
// `settings.json` is preserved as `user_owned`, so it stayed intact and aimed at
// nothing; only an operator who already knew the hook existed could notice.
test('retirement moves only what is ours — the operator script and its hook survive', () => {
  const data = fixture();
  try {
    const legacy = path.join(data.root, '.claude', 'scripts');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'forge-doctor.js'), 'fossil do forge\n');      // ours by name
    fs.writeFileSync(path.join(legacy, 'merge-settings.js'), 'fossil do forge\n');    // ours by inventory, no prefix
    fs.writeFileSync(path.join(legacy, 'svn-session-reconcile.py'), 'print(1)\n');    // the operator's own
    fs.writeFileSync(path.join(data.root, '.claude', 'settings.json'), `${JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'python ~/.claude/scripts/svn-session-reconcile.py', timeout: 45 }] }],
        PreToolUse: [{ matcher: 'Agent', hooks: [{ type: 'command', command: 'node ~/.claude/scripts/forge-doctor.js' }] }],
      },
    }, null, 2)}\n`);

    const report = installer.install({ ...data.options, runtime: 'claude', update: true });
    const retire = report.plan.find((entry) => entry.op === 'retire');
    assert(retire, 'nada foi aposentado — o cenário não é o que este teste mede');
    assert.deepStrictEqual(retire.moved, ['forge-doctor.js', 'merge-settings.js'],
      'aposentou algo que o Forge não pode provar ser seu, ou deixou um fóssil executável');
    assert.deepStrictEqual(retire.retained, ['svn-session-reconcile.py']);

    // The acceptance criterion, at the level that matters: the operator's file is
    // still exactly where their hook points, byte for byte.
    assert.strictEqual(fs.readFileSync(path.join(legacy, 'svn-session-reconcile.py'), 'utf8'), 'print(1)\n');
    // ...and ours really did leave, into the backup the tombstone names.
    assert.strictEqual(fs.existsSync(path.join(legacy, 'forge-doctor.js')), false);
    assert.strictEqual(fs.existsSync(path.join(retire.destination, 'forge-doctor.js')), true);
    assert.strictEqual(fs.existsSync(path.join(retire.destination, 'merge-settings.js')), true);

    // Both references are named, with the action that applies to each: the
    // operator's stays, ours went — and the one that went is the loud case.
    assert.deepStrictEqual(
      retire.settings_references.map((item) => [item.script, item.action]).sort(),
      [['forge-doctor.js', 'retired'], ['svn-session-reconcile.py', 'retained']],
    );

    const text = installer.render(report);
    const warned = text.split('\n').filter((line) => line.includes('⚠'));
    assert(text.includes('  [retained] svn-session-reconcile.py'), `o resumo não nomeou o que ficou:\n${text}`);
    assert(warned.some((line) => line.includes('svn-session-reconcile.py') && line.includes('preservado no lugar')),
      `o resumo não diz que o hook do operador continua válido:\n${text}`);
    assert(warned.some((line) => line.includes('forge-doctor.js') && line.includes('FOI aposentado')),
      `o resumo não avisa sobre o hook que aponta para um arquivo aposentado:\n${text}`);
    assert.strictEqual(warned.length, 2, `avisos esperados: 2, veio ${warned.length}:\n${text}`);

    // The tombstone tells the same truth as the plan.
    assert.match(fs.readFileSync(path.join(legacy, installer.TOMBSTONE), 'utf8'), /svn-session-reconcile\.py/);

    // Idempotence with an orphan present: `already-retired` is a statement about
    // OUR content, not about the folder. Without this the directory would be
    // retired again on every future update, forever.
    const second = installer.install({ ...data.options, runtime: 'claude', update: true });
    const skipped = second.plan.find((entry) => entry.op === 'skip' && entry.reason === 'already-retired');
    assert(skipped, 'com um órfão preservado, a segunda execução não reportou already-retired');
    assert.deepStrictEqual(skipped.moved, []);
    assert.deepStrictEqual(skipped.retained, ['svn-session-reconcile.py']);
    assert.strictEqual(fs.readFileSync(path.join(legacy, 'svn-session-reconcile.py'), 'utf8'), 'print(1)\n');
  } finally { data.cleanup(); }
});

// Regression for a real incident: a local-dev setup symlinks ~/.claude/scripts
// straight into the repo's own scripts/ (edit the repo, skip reinstalling to
// see it live). retireLegacyScripts walked through that link and renamed the
// repo's own files into the backup by real path — ~400 files gone from the
// source tree in one `--update` run. The guard must refuse to touch a legacy
// dir whose realpath resolves inside the repo being installed from.
test('retireLegacyScripts refuses a legacy dir symlinked into the source repo', () => {
  const data = fixture();
  try {
    const repo = path.join(data.root, 'Repo');
    const repoScripts = path.join(repo, 'scripts');
    fs.mkdirSync(repoScripts, { recursive: true });
    fs.writeFileSync(path.join(repoScripts, 'forge-example.js'), 'source of truth\n');

    const legacy = path.join(data.root, '.claude', 'scripts');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.symlinkSync(repoScripts, legacy, process.platform === 'win32' ? 'junction' : 'dir');

    const backupRoot = path.join(data.root, 'backup');
    const plan = [];
    installer.retireLegacyScripts(legacy, backupRoot, plan, {}, {
      inventory: new Set(['forge-example.js']),
      settingsFiles: [],
      repo,
    });

    const skipped = plan.find((entry) => entry.op === 'skip' && entry.reason === 'symlinked-to-source-repo');
    assert(skipped, 'esperava um skip explicando que o legado aponta pro repo-fonte');
    assert.strictEqual(
      fs.readFileSync(path.join(repoScripts, 'forge-example.js'), 'utf8'),
      'source of truth\n',
      'o arquivo do repo nunca pode ser movido através do symlink',
    );
    assert.strictEqual(fs.existsSync(path.join(backupRoot, 'legacy', 'claude-scripts', 'forge-example.js')), false);
  } finally { data.cleanup(); }
});

test('retireLegacyScripts refuses ANY symlinked legacy dir — the remote-checkout flow that bit twice', () => {
  // The first guard compared the link target against context.repo and was
  // inert in the flow that actually caused the damage: a remote --update runs
  // from a TEMPORARY release checkout, so context.repo is the tmpdir and the
  // dev repo the link points into reads as "outside". Measured live, twice:
  // v4.25.0 and v4.25.1 each retired 446 of the dev repo's own scripts/*
  // through the ~/.claude/scripts symlink. A symlink is never OUR legacy copy
  // — skip, whatever it points at.
  const data = fixture();
  try {
    const devRepoScripts = path.join(data.root, 'DevRepo', 'scripts');
    fs.mkdirSync(devRepoScripts, { recursive: true });
    fs.writeFileSync(path.join(devRepoScripts, 'forge-example.js'), 'source of truth\n');

    const remoteCheckout = path.join(data.root, 'tmp-remote-checkout');
    fs.mkdirSync(remoteCheckout, { recursive: true });

    const legacy = path.join(data.root, '.claude', 'scripts');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.symlinkSync(devRepoScripts, legacy, process.platform === 'win32' ? 'junction' : 'dir');

    const backupRoot = path.join(data.root, 'backup');
    const plan = [];
    installer.retireLegacyScripts(legacy, backupRoot, plan, {}, {
      inventory: new Set(['forge-example.js']),
      settingsFiles: [],
      repo: remoteCheckout, // the installing repo is NOT the link target
    });

    const skipped = plan.find((entry) => entry.op === 'skip' && entry.reason === 'symlinked-not-a-copy');
    assert(skipped, 'esperava um skip: symlink nunca é cópia legada, aponte para onde apontar');
    assert.strictEqual(skipped.link_target, fs.realpathSync(devRepoScripts), 'o plano registra o alvo real do link');
    assert.strictEqual(
      fs.readFileSync(path.join(devRepoScripts, 'forge-example.js'), 'utf8'),
      'source of truth\n',
      'os arquivos do repo de dev nunca podem ser movidos através do symlink',
    );
    assert.strictEqual(fs.existsSync(path.join(backupRoot, 'legacy', 'claude-scripts', 'forge-example.js')), false);

    // Sem context.repo nenhum (installs antigos): mesma recusa, mesma razão genérica.
    const planNoRepo = [];
    installer.retireLegacyScripts(legacy, backupRoot, planNoRepo, {}, {
      inventory: new Set(['forge-example.js']),
      settingsFiles: [],
    });
    assert(planNoRepo.find((e) => e.op === 'skip' && e.reason === 'symlinked-not-a-copy'),
      'sem context.repo a recusa continua — o guard não depende de saber quem instala');
  } finally { data.cleanup(); }
});

test('classification: name, inventory and orphan — every leg proven capable of the other verdict', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-classify-Ω-'));
  try {
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    for (const [relative, body] of [
      ['forge-hook.js', 'x'], ['merge-settings.js', 'x'], ['operator.py', 'x'],
      ['sub/forge-runs.js', 'x'], ['sub/notes.txt', 'x'], [installer.TOMBSTONE, 'tombstone'],
    ]) fs.writeFileSync(path.join(root, relative.split('/').join(path.sep)), body);

    const withInventory = installer.classifyLegacyScripts(root, new Set(['merge-settings.js']));
    assert.deepStrictEqual(withInventory.managed, ['forge-hook.js', 'merge-settings.js', 'sub/forge-runs.js']);
    assert.deepStrictEqual(withInventory.retained, ['operator.py', 'sub/notes.txt']);
    assert(!withInventory.managed.includes(installer.TOMBSTONE) && !withInventory.retained.includes(installer.TOMBSTONE),
      'o tombstone entrou na classificação — ele não é conteúdo, é a lápide');

    // Control: drop the inventory and `merge-settings.js` becomes a stranger. The
    // second leg is doing real work, not decorating the name rule.
    const nameOnly = installer.classifyLegacyScripts(root, new Set());
    assert(nameOnly.retained.includes('merge-settings.js'),
      'controle: sem inventário, um arquivo nosso sem prefixo deveria cair em retained');
    assert(nameOnly.managed.includes('forge-hook.js'), 'controle: a regra de nome parou de morder');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the settings scan sees every separator form and invents nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-refscan-Ω-'));
  try {
    const settings = path.join(root, 'settings.json');
    // A Windows absolute path as it really appears in JSON: separators escaped.
    fs.writeFileSync(settings, `${JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'python C:\\Users\\dev\\.claude\\scripts\\svn-session-reconcile.py' }] }] },
    }, null, 2)}\n`);
    const hits = installer.legacyScriptReferences([settings], ['svn-session-reconcile.py', 'nunca-referenciado.js']);
    assert.deepStrictEqual(hits.map((item) => item.script), ['svn-session-reconcile.py'],
      'a varredura não vê o separador escapado do Windows, ou inventou uma referência');
    assert.deepStrictEqual(installer.legacyScriptReferences([path.join(root, 'ausente.json')], ['x.js']), [],
      'um settings.json ausente precisa ser silêncio, não exceção');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Claude 3.1.4 fixture preserves JSONC, Markdown, hooks and project .gsd on update', () => {
  const data = fixture();
  try {
    fs.mkdirSync(path.join(data.claudeHome, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(data.claudeHome, 'legacy', '.gsd'), { recursive: true });
    fs.writeFileSync(path.join(data.claudeHome, 'forge-agent-prefs.jsonc'), '{\r\n  "legacy": true, // preserved\r\n}\r\n');
    fs.writeFileSync(path.join(data.claudeHome, 'forge-agent-prefs.md'), '# Legacy prefs\r\n');
    fs.writeFileSync(path.join(data.claudeHome, 'hooks', 'user-hook.js'), 'module.exports = true;\r\n');
    fs.writeFileSync(path.join(data.claudeHome, 'legacy', '.gsd', 'STATE.md'), 'project state\r\n');
    installer.install({ ...data.options, runtime: 'claude' });
    const before = {
      prefs: fs.readFileSync(path.join(data.forgeHome, 'forge-agent-prefs.jsonc')),
      md: fs.readFileSync(path.join(data.claudeHome, 'forge-agent-prefs.md')),
      hook: fs.readFileSync(path.join(data.claudeHome, 'hooks', 'user-hook.js')),
      state: fs.readFileSync(path.join(data.claudeHome, 'legacy', '.gsd', 'STATE.md')),
    };
    installer.install({ ...data.options, runtime: 'claude', update: true });
    assert.deepStrictEqual(fs.readFileSync(path.join(data.forgeHome, 'forge-agent-prefs.jsonc')), before.prefs);
    assert.deepStrictEqual(fs.readFileSync(path.join(data.claudeHome, 'forge-agent-prefs.md')), before.md);
    assert.deepStrictEqual(fs.readFileSync(path.join(data.claudeHome, 'hooks', 'user-hook.js')), before.hook);
    assert.deepStrictEqual(fs.readFileSync(path.join(data.claudeHome, 'legacy', '.gsd', 'STATE.md')), before.state);
  } finally { data.cleanup(); }
});

test('capability diagnostics remain selected-host local and offline', () => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-installer-cli-Ω-'));
  const fake = path.join(fakeRoot, 'fake.js');
  fs.writeFileSync(fake, "if (process.argv.includes('--version')) process.stdout.write('3.2.0\\n'); else if (process.argv.includes('--help')) process.stdout.write('ok\\n');");
  try {
    const report = capabilities.detect(path.resolve(__dirname, '..'), { runtime: 'codex', binaries: { codex: { command: process.execPath, args: [fake] }, claude: path.join(fakeRoot, 'absent') } });
    assert.strictEqual(report.probes.codex.status, 'available');
    assert.strictEqual(report.probes.claude.reason_code, 'not-selected');
  } finally { fs.rmSync(fakeRoot, { recursive: true, force: true }); }
});

test('selected runtime capability failure is fail-closed before writes', () => {
  const data = fixture();
  try {
    assert.throws(() => installer.install({ ...data.options, skipCapabilityCheck: false, runtime: 'codex', binaries: { codex: path.join(data.root, 'missing-codex') } }), /capability obrigatória/);
    assert.strictEqual(fs.existsSync(data.forgeHome), false);
  } finally { data.cleanup(); }
});

test('--no-model-probe bypasses the local capability gate explicitly', () => {
  const data = fixture();
  try {
    const report = installer.install({ ...data.options, skipCapabilityCheck: false, runtime: 'claude', noModelProbe: true, binaries: { claude: path.join(data.root, 'missing-claude') } });
    assert.strictEqual(report.capabilities, null);
    assert.strictEqual(report.ok, true);
  } finally { data.cleanup(); }
});

test('Claude 3.1.4 fixture is versioned with prefs, Markdown, hooks, templates and .gsd', () => {
  const fixtureRoot = path.join(__dirname, 'fixtures', 'installer', 'claude-3.1.4');
  for (const relative of ['forge-agent-prefs.jsonc', 'forge-agent-prefs.md', 'hooks/user-hook.js', 'templates/dispatch/execute-task.md', '.gsd/STATE.md']) {
    assert.strictEqual(fs.existsSync(path.join(fixtureRoot, relative)), true, `missing fixture ${relative}`);
  }
  assert.match(fs.readFileSync(path.join(fixtureRoot, 'forge-agent-prefs.jsonc'), 'utf8'), /fixture_version/);
});

// ── The summary names what it left behind ───────────────────────────────────
// A bare "Conflicts preserved: N" is why this drift stays invisible: the
// operator learns that N destinations were skipped but not WHICH, so a stale
// file on the hook execution path reads exactly like a stale file nobody loads.
// Measured: an `--update` that reported success left ~/.claude/forge-hook.js
// frozen several releases back, and finding it took a byte-compare against repo
// history instead of reading the summary.
test('preserved conflicts are named, not just counted', () => {
  const data = fixture({ configurationOnly: true });
  try {
    installer.install({ ...data.options, runtime: 'claude' });

    // Make two destinations conflict for the two DIFFERENT reasons the summary
    // distinguishes: an unmarked legacy projection, and the operator-owned file.
    const legacy = path.join(data.claudeHome, 'forge-prefs.schema.json');
    fs.writeFileSync(legacy, '{"editado":true}\n', 'utf8');
    const settings = path.join(data.claudeHome, 'settings.json');
    fs.writeFileSync(settings, '{"hooks":{}}\n', 'utf8');

    const report = installer.install({ ...data.options, runtime: 'claude', update: true });
    const text = installer.render(report);

    // Positive control first: the counts still exist, so the asserts below are
    // about naming and not about a summary that lost its conflict section.
    assert.match(text, /Conflicts preserved: \d+/, 'a linha de contagem sumiu do resumo');
    assert.match(text, /Operator-owned preserved: \d+/, 'a linha de operator-owned sumiu do resumo');

    assert.ok(text.includes(`  [preserved] ${legacy}`),
      `o resumo não nomeou a projeção legada preservada:\n${text}`);
    assert.ok(text.includes(`  [operator-owned] ${settings}`),
      `o resumo não nomeou o arquivo do operador preservado:\n${text}`);

    // Every named line must point at a real path — a label with no destination
    // would be the anonymous count wearing a different shape.
    for (const line of text.split('\n')) {
      const named = /^ {2}\[(?:preserved|operator-owned)\] (.+)$/.exec(line);
      if (named) assert.ok(path.isAbsolute(named[1]), `caminho não absoluto no resumo: ${line}`);
    }
  } finally { data.cleanup(); }
});

// The renderer owns the ownership BEHAVIOR; the installer owns its PERSISTENCE.
// A record that is not carried across runs is no record at all — every JSON
// projection would re-freeze on the next update, which is the defect this
// closes, reintroduced one layer up.
test('the ownership record is persisted in the manifest and survives a second run', () => {
  const data = fixture({ configurationOnly: true });
  try {
    installer.install({ ...data.options, runtime: 'claude' });
    const manifestPath = path.join(data.forgeHome, 'manifest.json');
    const first = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.ok(first.ownership && typeof first.ownership === 'object', 'manifesto não persistiu o registro de propriedade');
    const schemaDest = path.join(data.claudeHome, 'forge-prefs.schema.json');
    assert.ok(first.ownership[path.resolve(schemaDest)],
      'o destino JSON — o que não pode carregar marcador — ficou de fora do registro');
    for (const [file, sha] of Object.entries(first.ownership)) {
      assert.ok(path.isAbsolute(file), `chave do registro não é caminho absoluto: ${file}`);
      assert.match(sha, /^[0-9a-f]{64}$/, `digest malformado para ${file}`);
    }

    const second = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    installer.install({ ...data.options, runtime: 'claude', update: true });
    const third = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.ok(third.ownership[path.resolve(schemaDest)],
      'o registro do destino JSON sumiu no update — ele volta a congelar na execução seguinte');
    assert.strictEqual(third.ownership[path.resolve(schemaDest)], second.ownership[path.resolve(schemaDest)],
      'o digest mudou sem que o conteúdo mudasse');
  } finally { data.cleanup(); }
});

test('both-host updates retain fresh ownership and preserve user conflicts and history', () => {
  const data = fixture({ configurationOnly: true });
  const ownership = require('./forge-projection-ownership');
  try {
    const options = { ...data.options, runtime: 'both', provenance: null };
    installer.install(options);
    const manifestFile = path.join(data.forgeHome, 'manifest.json');
    const readManifest = () => JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const sourceFile = path.join(data.options.repo, 'forge-prefs.schema.json');
    const changeSource = description => {
      const source = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
      source.description = description;
      fs.writeFileSync(sourceFile, JSON.stringify(source));
    };
    const schemaDestination = path.join(data.claudeHome, 'forge-prefs.schema.json');
    const operatorFile = path.join(data.claudeHome, 'forge-capabilities.json');
    const before = readManifest();
    const operatorDigest = before.ownership[ownership.keyFor(operatorFile)];
    const historicalKey = ownership.keyFor(path.join(data.root, 'retired.json'));
    before.ownership[historicalKey] = 'a'.repeat(64);
    fs.writeFileSync(manifestFile, JSON.stringify(before));
    const operatorBytes = '{"operator":true}\n';
    fs.writeFileSync(operatorFile, operatorBytes);
    changeSource('first synthetic update');
    const manifestBytes = fs.readFileSync(manifestFile);
    const dry = installer.install({ ...options, update: true, dryRun: true });
    assert.deepStrictEqual(fs.readFileSync(manifestFile), manifestBytes);
    assert.deepStrictEqual(dry.manifest.ownership, before.ownership);
    for (const description of ['first synthetic update', 'second synthetic update']) {
      changeSource(description);
      const report = installer.install({ ...options, update: true });
      const after = readManifest();
      assert.strictEqual(after.ownership[ownership.keyFor(schemaDestination)],
        ownership.digest(fs.readFileSync(schemaDestination, 'utf8')), 'fresh Claude digest was overwritten');
      assert.strictEqual(JSON.parse(fs.readFileSync(schemaDestination, 'utf8')).description, description);
      assert(!report.manifest.adapters.claude.conflicts.some(row => row.destination === schemaDestination));
      assert(report.manifest.adapters.claude.conflicts.some(row => row.destination === operatorFile && row.reason === 'user_owned'));
      assert.strictEqual(fs.readFileSync(operatorFile, 'utf8'), operatorBytes);
      assert.strictEqual(after.ownership[ownership.keyFor(operatorFile)], operatorDigest);
      assert.strictEqual(after.ownership[historicalKey], before.ownership[historicalKey]);
      for (const [file, digest] of Object.entries(after.ownership)) {
        if (file !== ownership.keyFor(operatorFile) && fs.existsSync(file)) {
          assert.strictEqual(digest, ownership.digest(fs.readFileSync(file, 'utf8')), path.relative(data.root, file));
        }
      }
    }
  } finally { data.cleanup(); }
});

// Held by TWO independent mechanisms — the renderer spreads the record it was
// given into the one it returns, and the installer merges over the prior
// manifest. Removing either alone keeps this green; removing both turns it red
// (verified). Kept as a property test rather than split into two line-level
// asserts: what matters is that a Codex destination survives a Claude-only run,
// not which of the two layers happened to carry it.
test('a single-runtime run merges the record instead of replacing it', () => {
  const data = fixture({ configurationOnly: true });
  try {
    installer.install({ ...data.options, runtime: 'both' });
    const manifestPath = path.join(data.forgeHome, 'manifest.json');
    const both = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const codexEntries = Object.keys(both.ownership).filter((file) => file.startsWith(path.resolve(data.codexHome)));
    assert.ok(codexEntries.length > 0, 'controle: a instalação both não registrou nenhum destino do Codex');

    installer.install({ ...data.options, runtime: 'claude', update: true });
    const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const file of codexEntries) {
      assert.ok(after.ownership[file],
        `um run --runtime claude derrubou o registro do Codex (${file}) — a próxima instalação Codex trataria tudo como estranho`);
    }
  } finally { data.cleanup(); }
});

// ── The exit out of a freeze is visible in the manifest and in the summary ───
//
// Rung 4 (digest) is unreachable for a destination that was already divergent
// when it shipped: `recordOf` records what a run WROTE, and a `user_owned`
// destination is what a run does not write. Rung 5 reads the source repo's
// history instead. Here the resolver is INJECTED — this suite is about the
// installer's reporting and persistence, not about git; the history behavior has
// its own suite (forge-projection-provenance.test.js) with real repos.
test('an adopted destination is named in the summary and recorded in the manifest', () => {
  const data = fixture({ configurationOnly: true });
  try {
    installer.install({ ...data.options, runtime: 'claude' });
    const frozen = path.join(data.claudeHome, 'forge-prefs.schema.json');
    const edited = path.join(data.claudeHome, 'forge-capabilities.json');
    fs.writeFileSync(frozen, '{"release":"antiga"}\n', 'utf8');  // ours, at some past release
    fs.writeFileSync(edited, '{"meu":true}\n', 'utf8');          // genuinely the operator's

    // The resolver answers only for the frozen file; everything else degrades to a
    // named reason, exactly as a real run without history would.
    const provenance = {
      digestsFor: (source) => (source === 'forge-prefs.schema.json'
        ? new Set([require('./forge-projection-ownership.js').digest('{"release":"antiga"}\n')])
        : new Set()),
      verdictFor: (source, content) => (source === 'forge-prefs.schema.json'
        ? { matched: true, reason: 'release-match', revisions: 7, truncated: false }
        : { matched: false, reason: 'operator-edit', revisions: 4, truncated: false }),
    };

    const report = installer.install({ ...data.options, runtime: 'claude', update: true, provenance });
    const claude = report.manifest.adapters.claude;
    assert(claude.adopted.includes(frozen), `a adoção não foi registrada no manifesto: ${JSON.stringify(claude.adopted)}`);
    assert(!claude.conflicts.some((item) => item.destination === frozen), 'o adotado continuou listado como conflito');
    const conflict = claude.conflicts.find((item) => item.destination === edited);
    assert(conflict, 'a edição real do operador deixou de ser conflito');
    assert.strictEqual(conflict.provenance, 'operator-edit');
    assert.strictEqual(fs.readFileSync(edited, 'utf8'), '{"meu":true}\n', 'os bytes do operador foram sobrescritos');

    const text = installer.render(report);
    assert(text.includes(`  [adopted] ${frozen}`), `o resumo não nomeia o que foi adotado:\n${text}`);
    assert.match(text, /Adopted from release history: \d+/, 'a linha de adoção sumiu do resumo');
    assert(text.includes(`  [preserved] ${edited} (proveniência: operator-edit)`),
      `o preservado não diz em que base foi preservado:\n${text}`);
  } finally { data.cleanup(); }
});

test('a clean update names nothing — the section is absent, not empty', () => {
  const data = fixture({ configurationOnly: true });
  try {
    installer.install({ ...data.options, runtime: 'claude' });
    const text = installer.render(installer.install({ ...data.options, runtime: 'claude', update: true }));
    assert.ok(!/\[preserved\]/.test(text), 'resumo listou preservados num update sem conflito');
  } finally { data.cleanup(); }
});

test('procedure runtime: both temporary hosts deliver closure, real callers and coherent overrides', () => {
  const data = fixture();
  const originalForgeHome = process.env.FORGE_HOME;
  try {
    const report = installer.install({ ...data.options, runtime: 'both' });
    const source = data.options.repo;
    const sourceLoader = require('./forge-procedure-context');
    const installed = require(path.join(data.forgeHome, 'scripts/forge-procedure-context.js'));
    const manifest = JSON.parse(fs.readFileSync(path.join(data.forgeHome, 'shared/forge-procedures.json'), 'utf8'));
    assert(fs.existsSync(path.join(data.forgeHome, 'shared/schemas/procedures.schema.json')));
    assert(fs.existsSync(path.join(data.forgeHome, 'schemas/procedures.schema.json')));
    assert.equal(report.manifest.procedures.length, manifest.phases.length);
    for (const phase of manifest.phases) {
      const expected = sourceLoader.loadProcedureContext({ cwd: source, forgeHome: source, phase: phase.id });
      const actual = installed.loadProcedureContext({ cwd: data.projectRoot, forgeHome: data.forgeHome, phase: phase.id });
      assert.equal(actual.scope, 'installed');
      assert.equal(actual.content, expected.content, phase.id);
      assert.equal(actual.composition_sha256, expected.composition_sha256, phase.id);
      assert.deepEqual(actual.modules, expected.modules, phase.id);
      assert.equal(report.manifest.procedures.find(row => row.phase === phase.id).composition_sha256, actual.composition_sha256);
    }
    process.env.FORGE_HOME = data.forgeHome;
    // Run the loader argv extracted from each generated operational entry, with
    // known host variables expanded as data. No shell or consumer JS evaluation.
    for (const home of [data.codexHome, data.claudeHome]) {
      for (const name of ['auto', 'next']) {
        const skill = fs.readFileSync(path.join(home, 'skills', `forge-${name}`, 'SKILL.md'), 'utf8');
        for (const phase of ['boot', 'personal-selection', 'pause', 'restart', 'handoff', 'memory-selection', 'recovery']) {
          const line = new RegExp('^\\s*node (.+ --phase ' + phase + ' --cwd .+?) \\|\\|', 'm').exec(skill);
          assert(line, `${name}/${phase}`);
          const args = [...line[1].matchAll(/"([^"]*)"|'([^']*)'|([^\s]+)/g)].map(match => (match[1] ?? match[2] ?? match[3])
            .replace(/\$FORGE_SCRIPTS_DIR/g, path.join(data.forgeHome, 'scripts'))
            .replace(/\$\(pwd\)|\$WORKING_DIR/g, data.projectRoot));
          assert(!args.some(arg => arg.includes('$')), 'unexpected caller expansion');
          const run = spawnSync(process.execPath, args, { cwd: data.projectRoot, encoding: 'utf8', windowsHide: true });
          assert.equal(run.status, 0, run.stderr);
          assert(JSON.parse(run.stdout).content.includes('<!-- forge-procedure:core -->'));
        }
      }
      const entry = fs.readFileSync(path.join(data.projectRoot, home === data.codexHome ? 'AGENTS.md' : 'CLAUDE.md'), 'utf8');
      assert(entry.includes('forge-procedure-context.js') && entry.includes('shared/forge-procedure-core.md'));
    }
    const prompt = require(path.join(data.forgeHome, 'scripts/forge-prompt.js'));
    for (const unitType of ['discuss-milestone', 'discuss-slice', 'research-milestone', 'research-slice', 'plan-milestone', 'plan-slice', 'plan-check', 'execute-task', 'execute-loose-task', 'complete-slice', 'complete-milestone']) {
      const rendered = prompt.renderPrompt({ cwd: data.projectRoot, forgeHome: data.forgeHome,
        unitType, milestoneId: 'M001', sliceId: 'S01', taskId: 'T01', description: 'synthetic offline installed fixture',
        memoryMaxTokens: 0, standardsMaxTokens: 0, ledgerMaxTokens: 0, autoCommit: false });
      assert(rendered.prompt.includes('<!-- forge-procedure:core -->'), unitType);
      assert(rendered.procedure_context.modules.length >= 2, unitType);
      for (const module of rendered.procedure_context.modules) {
        const bytes = fs.readFileSync(path.join(data.forgeHome, module.path), 'utf8');
        const effective = sourceLoader.canonicalProcedureBytes(Buffer.from(bytes)).toString('utf8');
        assert(rendered.prompt.includes(effective), `${unitType}: missing effective ${module.id} bytes`);
      }
    }
    const prep = require(path.join(data.forgeHome, 'scripts/forge-task-preparation.js'));
    // The typed handoff lookup refuses non-canonical task IDs, so the synthetic
    // fixture uses the installed canonical ID helper instead of a literal.
    const fixtureTaskId = require(path.join(data.forgeHome, 'scripts/forge-ids.js')).makeTaskId('fixture');
    for (const phase of ['brainstorm', 'discuss', 'research', 'plan']) {
      const built = prep.buildPreparationPrompt({ phase, cwd: data.projectRoot, taskId: fixtureTaskId, inputs: { brief: 'synthetic' } });
      const context = installed.loadProcedureContext({ cwd: data.projectRoot, forgeHome: data.forgeHome, phase: `task-${phase}` });
      assert(built.includes(context.content), `${phase}: missing effective preparation content`);
    }
    // The installed review CLI crosses its real composition boundary while a
    // trusted fixture adapter captures the transport input without a provider.
    const reviewInput = path.join(data.root, 'review-input.txt');
    const reviewCapture = path.join(data.root, 'review-capture.json');
    const reviewPreload = path.join(data.root, 'review-adapter.cjs');
    fs.writeFileSync(reviewInput, 'Synthetic installed review objection');
    fs.writeFileSync(reviewPreload, `
      const fs = require('fs');
      require(${JSON.stringify(path.join(data.forgeHome, 'scripts/forge-claude-sidecar.js'))}).invokeClaudeSidecar = async options => {
        fs.writeFileSync(${JSON.stringify(reviewCapture)}, JSON.stringify({ prompt: options.prompt, readOnly: options.readOnly }));
        return { candidate: { status: 'done', output: { verdicts: [] } }, telemetry: {} };
      };
    `);
    const review = spawnSync(process.execPath, ['--require', reviewPreload, path.join(data.forgeHome, 'scripts/forge-xllm.js'),
      '--mode', 'defend', '--engine', 'claude', '--host-runtime', 'codex', '--sidecar-declared', '--model', 'claude-opus-5-5',
      '--effort', 'medium', '--cwd', data.projectRoot, '--input', reviewInput], { cwd: data.projectRoot, encoding: 'utf8',
      windowsHide: true, timeout: 20000, env: { ...process.env, HOME: data.root, USERPROFILE: data.root } });
    assert.equal(review.status, 0, review.stderr);
    const captured = JSON.parse(fs.readFileSync(reviewCapture, 'utf8'));
    const reviewContext = installed.loadProcedureContext({ cwd: data.projectRoot, forgeHome: data.forgeHome, phase: 'review-advocate' });
    assert(captured.prompt.includes(reviewContext.content), 'installed review omitted canonical content');
    assert.equal(captured.readOnly, true);
    // A project manifest selects that entire root. Missing or stale modules may
    // never be borrowed from a complete installation.
    for (const relative of ['shared/forge-procedures.json', 'shared/schemas/procedures.schema.json', ...manifest.modules.map(module => module.path)]) {
      const destination = path.join(data.projectRoot, relative);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(data.forgeHome, relative), destination);
    }
    const local = installed.loadProcedureContext({ cwd: data.projectRoot, forgeHome: data.forgeHome, phase: 'distribution' });
    assert.equal(local.scope, 'project');
    const moduleFile = path.join(data.projectRoot, 'shared/forge-procedure-distribution.md');
    const bytes = fs.readFileSync(moduleFile);
    fs.unlinkSync(moduleFile);
    assert.throws(() => installed.loadProcedureContext({ cwd: data.projectRoot, forgeHome: data.forgeHome, phase: 'distribution' }), /procedure-file-unreadable/);
    fs.writeFileSync(moduleFile, Buffer.concat([bytes, Buffer.from('tampered')]));
    assert.throws(() => installed.loadProcedureContext({ cwd: data.projectRoot, forgeHome: data.forgeHome, phase: 'distribution' }), /procedure-integrity-mismatch/);
    fs.writeFileSync(moduleFile, '\uFEFF' + bytes.toString().replace(/\n/g, '\r\n'));
    assert.equal(installed.loadProcedureContext({ cwd: data.projectRoot, forgeHome: data.forgeHome, phase: 'distribution' }).composition_sha256, local.composition_sha256);
    const protectedFile = path.join(data.codexHome, 'skills/operator/SKILL.md');
    fs.mkdirSync(path.dirname(protectedFile), { recursive: true });
    fs.writeFileSync(protectedFile, '# Operator\r\n');
    const before = fs.readFileSync(path.join(data.codexHome, 'skills/forge-auto/SKILL.md'));
    const repeated = installer.install({ ...data.options, runtime: 'both', update: true });
    assert.deepEqual(fs.readFileSync(path.join(data.codexHome, 'skills/forge-auto/SKILL.md')), before);
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), '# Operator\r\n');
    assert.deepEqual(repeated.manifest.procedures, report.manifest.procedures);
  } finally {
    if (originalForgeHome === undefined) delete process.env.FORGE_HOME; else process.env.FORGE_HOME = originalForgeHome;
    data.cleanup();
  }
});

test('invalid source phase closure stops installation before any destination write', () => {
  const data = fixture({ configurationOnly: true });
  try {
    const source = path.resolve(__dirname, '..');
    fs.copyFileSync(path.join(source, 'forge-source-manifest.json'), path.join(data.options.repo, 'forge-source-manifest.json'));
    fs.copyFileSync(path.join(source, 'shared/forge-procedures.json'), path.join(data.options.repo, 'shared/forge-procedures.json'));
    assert.throws(() => installer.install({ ...data.options, runtime: 'both' }), /procedure-file-unreadable/);
    for (const destination of [data.forgeHome, data.codexHome, data.claudeHome, data.projectRoot]) assert(!fs.existsSync(destination));
  } finally { data.cleanup(); }
});

test('current source cannot downgrade its inventory and partial project override stops before writes', () => {
  const legacy = fixture({ configurationOnly: true });
  const partial = fixture();
  try {
    fs.copyFileSync(path.join(__dirname, '../shared/forge-procedures.json'), path.join(legacy.options.repo, 'shared/forge-procedures.json'));
    assert.throws(() => installer.install({ ...legacy.options, runtime: 'both' }), /procedure-inventory-missing/);
    fs.mkdirSync(path.join(partial.projectRoot, 'shared'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '../shared/forge-procedures.json'), path.join(partial.projectRoot, 'shared/forge-procedures.json'));
    assert.throws(() => installer.install({ ...partial.options, runtime: 'both' }), /procedure-file-unreadable/);
    for (const data of [legacy, partial]) {
      for (const destination of [data.forgeHome, data.codexHome, data.claudeHome]) assert(!fs.existsSync(destination));
    }
  } finally { legacy.cleanup(); partial.cleanup(); }
});

test('effective project override validates every phase and hash before installer or renderer writes; BOM manifest agrees', () => {
  const data = fixture();
  try {
    const source = path.resolve(__dirname, '..');
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'shared/forge-procedures.json')));
    fs.mkdirSync(path.join(data.projectRoot, 'shared'), { recursive: true });
    const target = path.join(data.projectRoot, 'shared/forge-procedures.json');
    fs.writeFileSync(target, '\ufeff' + JSON.stringify(manifest));
    for (const module of manifest.modules.filter(row => ['core', 'distribution'].includes(row.id))) {
      fs.copyFileSync(path.join(source, module.path), path.join(data.projectRoot, module.path));
    }
    const checks = [() => installer.install({ ...data.options, runtime: 'both', dryRun: false }),
      ...['codex', 'claude'].map(host => () => require('./forge-' + host + '-renderer').render(data.options))];
    for (const check of checks) {
      assert.throws(check, /procedure-file-unreadable/);
      for (const destination of [data.forgeHome, data.codexHome, data.claudeHome]) assert(!fs.existsSync(destination));
    }
    for (const module of manifest.modules) fs.copyFileSync(path.join(source, module.path), path.join(data.projectRoot, module.path));
    fs.appendFileSync(path.join(data.projectRoot, manifest.modules.find(row => row.id === 'personal').path), 'tampered');
    for (const check of checks) assert.throws(check, /procedure-integrity-mismatch/);
    for (const module of manifest.modules) fs.copyFileSync(path.join(source, module.path), path.join(data.projectRoot, module.path));
    fs.writeFileSync(target, JSON.stringify({ ...manifest, phases: manifest.phases.filter(row => row.id === 'distribution') }));
    for (const check of checks) assert.throws(check, /procedure-phase-unmapped/);
    fs.writeFileSync(target, '\ufeff' + JSON.stringify(manifest));
    const report = installer.install({ ...data.options, runtime: 'both', dryRun: true });
    assert(report.ok);
    assert.strictEqual(report.manifest.procedures.length, manifest.phases.length);
    for (const destination of [data.forgeHome, data.codexHome, data.claudeHome]) assert(!fs.existsSync(destination));
  } finally { data.cleanup(); }
});

test('BOM-prefixed source manifest installs through the canonical byte loader', () => {
  const data = fixture({ configurationOnly: true });
  try {
    const source = path.resolve(__dirname, '..');
    const inventoryPath = path.join(data.options.repo, 'forge-source-manifest.json');
    const inventory = JSON.parse(fs.readFileSync(inventoryPath));
    const full = JSON.parse(fs.readFileSync(path.join(source, 'forge-source-manifest.json')));
    inventory.sources.push(full.sources.find(row => row.source_id === 'procedures'));
    fs.writeFileSync(inventoryPath, JSON.stringify(inventory));
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'shared/forge-procedures.json')));
    for (const file of [...manifest.modules.map(row => row.path), 'shared/schemas/procedures.schema.json']) {
      fs.mkdirSync(path.dirname(path.join(data.options.repo, file)), { recursive: true });
      fs.copyFileSync(path.join(source, file), path.join(data.options.repo, file));
    }
    fs.writeFileSync(path.join(data.options.repo, 'shared/forge-procedures.json'), '\ufeff' + JSON.stringify(manifest));
    const report = installer.install({ ...data.options, runtime: 'both', dryRun: true });
    assert(report.ok); assert.strictEqual(report.manifest.procedures.length, manifest.phases.length);
    for (const destination of [data.forgeHome, data.codexHome, data.claudeHome, data.projectRoot]) assert(!fs.existsSync(destination));
  } finally { data.cleanup(); }
});

test('instruction sync preserves operator ownership, historical digests and malformed markers', () => {
  const data = fixture();
  const ownership = require('./forge-projection-ownership');
  try {
    fs.mkdirSync(data.projectRoot, { recursive: true });
    const names = { codex: 'AGENTS.md', claude: 'CLAUDE.md' };
    const original = '# Operator instructions\r\nPreserve these bytes.\r\n';
    const personalContract = require('./forge-instructions.js').renderPersonalContract();
    assert(personalContract.includes('--summary --cwd'));
    for (const name of Object.values(names)) fs.writeFileSync(path.join(data.projectRoot, name), original);
    const options = { ...data.options, runtime: 'both', provenance: null };
    const first = installer.install(options);
    const manifestFile = path.join(data.forgeHome, 'manifest.json');
    const prior = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    for (const [host, name] of Object.entries(names)) {
      const file = path.join(data.projectRoot, name), key = ownership.keyFor(file);
      assert(first.manifest.adapters[host].conflicts.some(row => row.destination === file && row.reason === 'user_owned'));
      assert(fs.readFileSync(file, 'utf8').startsWith(original), 'prefixo do operador alterado');
      assert(fs.readFileSync(file, 'utf8').includes('<!-- forge:interaction:start -->'));
      assert.strictEqual(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split(personalContract).length - 1, 0, `${name}: personal contract is on demand`);
      assert(fs.readFileSync(file, 'utf8').includes('`personal`'));
      assert.strictEqual(require(path.join(data.forgeHome, 'scripts', 'forge-instructions.js')).readContext('personal').content, personalContract);
      assert(!Object.hasOwn(prior.ownership, key), 'span adotou arquivo inteiro');
      prior.ownership[key] = 'b'.repeat(64);
    }
    fs.writeFileSync(manifestFile, JSON.stringify(prior));
    const second = installer.install({ ...options, update: true });
    for (const [host, name] of Object.entries(names)) {
      const file = path.join(data.projectRoot, name);
      assert.strictEqual(second.manifest.ownership[ownership.keyFor(file)], 'b'.repeat(64));
      assert(second.manifest.adapters[host].conflicts.some(row => row.destination === file && row.reason === 'user_owned'));
      assert(fs.readFileSync(file, 'utf8').startsWith(original));
      assert.strictEqual(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split(personalContract).length - 1, 0, `${name}: no eager personal contract after update`);
      assert(fs.readFileSync(file, 'utf8').includes('`personal`'));
    }
    const malformed = '# Operator\n<!-- forge:interaction:start -->\nUnclosed\n';
    const agents = path.join(data.projectRoot, 'AGENTS.md');
    fs.writeFileSync(agents, malformed);
    const third = installer.install({ ...options, runtime: 'codex', update: true });
    assert(third.plan.some(row => row.destination === agents && row.op === 'skip' && row.reason === 'interaction-malformed-markers'));
    assert.strictEqual(fs.readFileSync(agents, 'utf8'), malformed);
    assert.strictEqual(third.manifest.ownership[ownership.keyFor(agents)], 'b'.repeat(64));
    const withoutKey = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    delete withoutKey.ownership[ownership.keyFor(agents)];
    fs.writeFileSync(manifestFile, JSON.stringify(withoutKey));
    const fourth = installer.install({ ...options, runtime: 'codex', update: true });
    assert(fourth.plan.some(row => row.destination === agents && row.op === 'skip' && row.reason === 'interaction-malformed-markers'));
    assert.strictEqual(fs.readFileSync(agents, 'utf8'), malformed);
    assert(!Object.hasOwn(fourth.manifest.ownership, ownership.keyFor(agents)), 'marcador malformado adotou arquivo inteiro');
  } finally { data.cleanup(); }
});

test('span-only and self-sourced instructions do not gain whole-file ownership', () => {
  const data = fixture({ configurationOnly: true });
  const ownership = require('./forge-projection-ownership');
  try {
    const report = installer.install({ ...data.options, runtime: 'claude', provenance: null });
    const instruction = path.join(data.projectRoot, 'CLAUDE.md');
    assert(fs.existsSync(instruction));
    assert(!Object.hasOwn(report.manifest.ownership, ownership.keyFor(instruction)));
    const inventoryFile = path.join(data.options.repo, 'forge-source-manifest.json');
    const inventory = JSON.parse(fs.readFileSync(inventoryFile, 'utf8'));
    const source = JSON.parse(fs.readFileSync(path.join(__dirname, '../forge-source-manifest.json'), 'utf8'));
    const instructionSource = source.sources.find(row => row.source_id === 'claude-instructions');
    inventory.sources.push(instructionSource);
    const sourceRoot = path.resolve(__dirname, '..');
    for (const input of instructionSource.inputs.filter(input => input !== 'CLAUDE.md')) {
      for (const file of installer.walk(path.join(sourceRoot, input))) {
        const destination = path.join(data.options.repo, path.relative(sourceRoot, file));
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(file, destination);
        assert(fs.readFileSync(destination).equals(fs.readFileSync(file)), 'fixture instruction input copy');
      }
    }
    fs.writeFileSync(inventoryFile, JSON.stringify(inventory));
    const self = path.join(data.options.repo, 'CLAUDE.md');
    const original = '# Canonical instructions\nPreserve source.\n';
    fs.writeFileSync(self, original);
    const result = installer.install({ ...data.options, runtime: 'claude', update: true, projectRoot: data.options.repo, provenance: null });
    assert.strictEqual(fs.readFileSync(self, 'utf8'), original);
    assert(result.manifest.adapters.claude.self_sourced.includes(self));
    assert(!Object.hasOwn(result.manifest.ownership, ownership.keyFor(self)));
  } finally { data.cleanup(); }
});

test('Codex instruction ownership records final synchronized bytes across updates and dry runs', () => {
  const data = fixture();
  const ownership = require('./forge-projection-ownership');
  const renderer = require('./forge-codex-renderer');
  const instructions = require('./forge-instructions');
  try {
    const options = { ...data.options, runtime: 'codex', provenance: null };
    installer.install({ ...options, dryRun: true });
    for (const directory of [data.forgeHome, data.codexHome, data.projectRoot]) assert(!fs.existsSync(directory));
    const originalWrite = renderer.write;
    let first, generatedInstruction;
    try {
      // Observe the production renderer's actual write, not an intermediate sync
      // that is redundant once the renderer supplies the complete managed block.
      renderer.write = function (input) {
        const report = originalWrite(input);
        generatedInstruction = report.written.find(item => item.kind === 'instructions');
        return report;
      };
      first = installer.install(options);
    } finally { renderer.write = originalWrite; }
    const file = path.join(data.projectRoot, 'AGENTS.md'), key = ownership.keyFor(file);
    const manifestFile = path.join(data.forgeHome, 'manifest.json');
    assert(generatedInstruction && !generatedInstruction.dry_run, 'renderer não gravou as instruções iniciais');
    assert.strictEqual(generatedInstruction.destination, file);
    const content = fs.readFileSync(file, 'utf8');
    assert.strictEqual(content, generatedInstruction.content, 'sync alterou a gravação completa do renderer');
    assert.strictEqual(content.split(instructions.MARKER_START).length - 1, 1);
    assert.strictEqual(content.split(instructions.MARKER_END).length - 1, 1);
    assert.strictEqual(content.split(instructions.renderCommunicationContract()).length - 1, 0);
    assert(content.includes('`communication` no boot'));
    assert.strictEqual(instructions.readContext('communication').content, instructions.renderCommunicationContract());
    const instructionWrites = first.plan.filter(row => row.op === 'write' && row.destination === file);
    assert.strictEqual(instructionWrites.length, 1, 'expected exactly one renderer write and no redundant sync');
    assert.strictEqual(instructionWrites[0].stage, 'renderer', 'sync gerou escrita redundante');
    assert.strictEqual(instructionWrites[0].runtime, 'codex');
    assert.strictEqual(instructionWrites[0].source, generatedInstruction.source);
    assert.strictEqual(instructionWrites[0].source_id, generatedInstruction.source_id);
    assert.strictEqual(instructions.syncFile(file, { host: 'codex' }).outcome, 'unchanged');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), content);
    assert.strictEqual(first.manifest.ownership[key], ownership.digest(fs.readFileSync(file, 'utf8')), 'digest anterior ao sync não representa os bytes finais');
    const manifestBytes = fs.readFileSync(manifestFile), instructionBytes = fs.readFileSync(file);
    const dry = installer.install({ ...options, update: true, dryRun: true });
    assert.deepStrictEqual(fs.readFileSync(manifestFile), manifestBytes);
    assert.deepStrictEqual(fs.readFileSync(file), instructionBytes);
    assert.deepStrictEqual(dry.manifest.ownership, first.manifest.ownership);
    const digests = [];
    for (let iteration = 0; iteration < 2; iteration++) {
      const result = installer.install({ ...options, update: true });
      const recorded = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).ownership[key];
      assert.strictEqual(recorded, ownership.digest(fs.readFileSync(file, 'utf8')));
      assert(!result.manifest.adapters.codex.conflicts.some(row => row.destination === file));
      assert.deepStrictEqual(fs.readFileSync(file), instructionBytes, 'update mudou instruções já atuais');
      digests.push(recorded);
    }
    assert.strictEqual(digests[0], digests[1]);
    console.log('PASS communication installer: actual generated first write has one managed contract, sync unchanged, final ownership, dry-run no writes and byte-idempotent updates');
  } finally { data.cleanup(); }
});

test('both-host instruction digests remain final and single-host updates preserve the other host', () => {
  const data = fixture();
  const ownership = require('./forge-projection-ownership');
  try {
    const options = { ...data.options, runtime: 'both', provenance: null };
    const files = ['AGENTS.md', 'CLAUDE.md'].map(name => path.join(data.projectRoot, name));
    const dry = installer.install({ ...options, dryRun: true });
    for (const file of files) {
      assert(!fs.existsSync(file));
      assert(!Object.hasOwn(dry.manifest.ownership, ownership.keyFor(file)));
    }
    const installed = installer.install(options);
    for (const file of files) assert.strictEqual(installed.manifest.ownership[ownership.keyFor(file)], ownership.digest(fs.readFileSync(file, 'utf8')));
    assert(installed.manifest.adapters.codex.project_files.includes('AGENTS.md'));
    assert(installed.manifest.adapters.claude.project_files.includes('CLAUDE.md'));
    const manifestFile = path.join(data.forgeHome, 'manifest.json');
    const beforeDry = [manifestFile, ...files].map(file => fs.readFileSync(file));
    const preview = installer.install({ ...options, update: true, dryRun: true });
    [manifestFile, ...files].forEach((file, index) => assert.deepStrictEqual(fs.readFileSync(file), beforeDry[index]));
    assert.deepStrictEqual(preview.manifest.ownership, installed.manifest.ownership);
    const updated = installer.install({ ...options, runtime: 'claude', update: true });
    for (const [key, digest] of Object.entries(installed.manifest.ownership)) {
      if (key === ownership.keyFor(files[0]) || key.startsWith(path.resolve(data.codexHome) + path.sep)) assert.strictEqual(updated.manifest.ownership[key], digest);
    }
    assert.strictEqual(updated.manifest.ownership[ownership.keyFor(files[1])], ownership.digest(fs.readFileSync(files[1], 'utf8')));
  } finally { data.cleanup(); }
});

// ── Codex capabilities report frozen at 4.8.0 (issue 280) ─────────────────────
// Measured installation: legacy report shape at 4.8.0, `user_owned` in the Codex
// adapter manifest and no key in the core ownership map. The real installer must
// adopt exactly that recognized generated report and nothing else.
function codexReportFixture() {
  const data = fixture({ configurationOnly: true });
  installer.install({ ...data.options, runtime: 'codex' });
  const report = path.join(data.forgeHome, 'adapters', 'codex', 'capabilities.json');
  const manifestFile = path.join(data.forgeHome, 'manifest.json');
  const dropRecord = () => {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    delete manifest.ownership[require('./forge-projection-ownership').keyFor(report)];
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  };
  const legacy = `${JSON.stringify({ version: '4.8.0', runtime: 'codex', generated: true,
    surfaces: [{ source_id: 'agents', status: 'planned' }, { source_id: 'hooks', status: 'planned' }] }, null, 2)}\n`;
  return { data, report, manifestFile, dropRecord, legacy };
}

test('update over a legacy 4.8.0 Codex report ends current and without conflict', () => {
  const { data, report, manifestFile, dropRecord, legacy } = codexReportFixture();
  const renderer = require('./forge-codex-renderer.js');
  try {
    fs.writeFileSync(report, legacy);
    dropRecord();
    assert.strictEqual(renderer.inspectCapabilitiesReport({ forgeHome: data.forgeHome }).state, 'stale');
    const manifestBytes = fs.readFileSync(manifestFile);
    installer.install({ ...data.options, runtime: 'codex', update: true, dryRun: true });
    assert.strictEqual(fs.readFileSync(report, 'utf8'), legacy, 'dry-run reescreveu o relatório legado');
    assert.deepStrictEqual(fs.readFileSync(manifestFile), manifestBytes, 'dry-run alterou o manifesto');
    const result = installer.install({ ...data.options, runtime: 'codex', update: true });
    assert(!result.manifest.adapters.codex.conflicts.some(row => row.destination === report), 'relatório gerado continuou conflito');
    const adapterManifest = JSON.parse(fs.readFileSync(path.join(data.forgeHome, 'adapters', 'codex', 'manifest.json'), 'utf8'));
    assert(!adapterManifest.conflicts.some(row => row.destination === report), 'manifest do adapter manteve user_owned');
    assert(adapterManifest.files.length > 0);
    const inspection = renderer.inspectCapabilitiesReport({ forgeHome: data.forgeHome });
    assert.deepStrictEqual({ state: inspection.state, reasons: inspection.reasons }, { state: 'current', reasons: [] }, JSON.stringify(inspection));
    const ownership = require('./forge-projection-ownership');
    assert.strictEqual(result.manifest.ownership[ownership.keyFor(report)], ownership.digest(fs.readFileSync(report, 'utf8')), 'digest do relatório adotado não persistiu');
    const bytes = fs.readFileSync(report);
    installer.install({ ...data.options, runtime: 'codex', update: true });
    assert.deepStrictEqual(fs.readFileSync(report), bytes, 'segunda atualização mudou o relatório');
  } finally { data.cleanup(); }
});

test('non-generated content at the Codex report path stays preserved with a user_owned conflict', () => {
  const { data, report, dropRecord, legacy } = codexReportFixture();
  const renderer = require('./forge-codex-renderer.js');
  try {
    const schema2 = JSON.parse(fs.readFileSync(report, 'utf8'));
    const incomplete = structuredClone(schema2); delete incomplete.permissions;
    const cases = [
      ['operator json', '{"operator":true}\n', 'wrong-runtime'],
      ['operator text', 'anotações do operador\n', 'unreadable-json'],
      ['claude report', legacy.replace('"runtime": "codex"', '"runtime": "claude"'), 'wrong-runtime'],
      ['operator notes', `${JSON.stringify({ ...JSON.parse(legacy), operator_note: 'keep' }, null, 2)}\n`, 'unrecognized-shape'],
      ['operator schema2 notes', `${JSON.stringify({ ...schema2, operator_note: 'keep' }, null, 2)}\n`, 'unrecognized-shape'],
      ['future schema', `${JSON.stringify({ ...schema2, report_schema_version: 99 }, null, 2)}\n`, 'unrecognized-shape'],
      ['incomplete schema', `${JSON.stringify(incomplete, null, 2)}\n`, 'unrecognized-shape'],
    ];
    for (const [label, bytes, reason] of cases) {
      fs.writeFileSync(report, bytes);
      dropRecord();
      const result = installer.install({ ...data.options, runtime: 'codex', update: true });
      const conflict = result.manifest.adapters.codex.conflicts.find(row => row.destination === report);
      assert(conflict && conflict.reason === 'user_owned', `${label}: conflito user_owned ausente`);
      assert.strictEqual(fs.readFileSync(report, 'utf8'), bytes, `${label}: bytes do operador sobrescritos`);
      const inspection = renderer.inspectCapabilitiesReport({ forgeHome: data.forgeHome });
      assert.deepStrictEqual({ state: inspection.state, reasons: inspection.reasons }, { state: 'invalid', reasons: [reason] }, label);
    }
  } finally { data.cleanup(); }
});

test('Claude update migrates only the recognized legacy statusline command with backup and dry-run', () => {
  const data = fixture();
  try {
    const initial = installer.install({ ...data.options, runtime: 'claude' });
    const ownership = require('./forge-projection-ownership');
    const initialOwnership = JSON.parse(JSON.stringify(initial.manifest.ownership));
    const file = path.join(data.claudeHome, 'settings.json');
    const original = '{\r\n "statusLine":{"type":"command","command":"node ~/.claude/forge-statusline.js","refreshInterval":1,"custom":true},\r\n "permissions":{"defaultMode":"default"},"hooks":{"Keep":[{"command":"custom"}]},"other":[1,2]\r\n}\r\n';
    fs.writeFileSync(file, original);
    const preview = installer.install({ ...data.options, runtime: 'claude', update: true, dryRun: true, env: { FORGE_HOME: path.join(data.root, 'wrong ambient home') } });
    assert(preview.statusline_migration.changed && preview.statusline_migration.dry_run);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), original);
    assert(!fs.existsSync(preview.statusline_migration.backup));
    const applied = installer.install({ ...data.options, runtime: 'claude', update: true, env: { FORGE_HOME: path.join(data.root, 'wrong ambient home') } });
    const command = `node "${path.join(data.forgeHome, 'scripts', 'forge-statusline.js').split(path.sep).join('/')}"`;
    assert.strictEqual(fs.readFileSync(file, 'utf8'), original.replace(JSON.stringify('node ~/.claude/forge-statusline.js'), JSON.stringify(command)));
    assert.strictEqual(fs.readFileSync(applied.statusline_migration.backup, 'utf8'), original);
    assert.strictEqual(applied.statusline_migration.command, command);
    assert(applied.statusline_migration.active_entrypoint_sha256);
    assert.strictEqual(applied.manifest.ownership[ownership.keyFor(file)], initialOwnership[ownership.keyFor(file)], 'migration must preserve prior ownership history without adopting new operator bytes');
    assert.notStrictEqual(applied.manifest.ownership[ownership.keyFor(file)], ownership.digest(fs.readFileSync(file, 'utf8')));
    assert(applied.manifest.adapters.claude.conflicts.some(row => row.destination === file && row.reason === 'user_owned'));
    const second = installer.install({ ...data.options, runtime: 'claude', update: true });
    assert.strictEqual(second.statusline_migration.changed, false);
    const current = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, current.replace(JSON.stringify(command), JSON.stringify('node my-own-statusline.js')));
    const custom = fs.readFileSync(file, 'utf8'), preserved = installer.install({ ...data.options, runtime: 'claude', update: true });
    assert.strictEqual(preserved.statusline_migration.changed, false); assert.strictEqual(fs.readFileSync(file, 'utf8'), custom);
    const hard = path.join(data.root, 'linked-settings.json'); fs.linkSync(file, hard);
    const linked = installer.install({ ...data.options, runtime: 'claude', update: true });
    assert.strictEqual(linked.statusline_migration.reason, 'settings-untrusted-preserved');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), custom);
  } finally { data.cleanup(); }
});


test('global-only preserves both project bindings and inventories real renderer operations', () => {
  const data = fixture();
  try {
    const options = { ...data.options, runtime: 'both', provenance: null, deferVscodePanel: true };
    assert.strictEqual(installer.parseArgs(['--global-only']).globalOnly, true);
    const first = installer.install(options);
    const other = path.join(data.root, 'Other Bound Project'), ignored = path.join(data.root, 'Ignored Cwd');
    fs.mkdirSync(other); fs.mkdirSync(ignored);
    fs.copyFileSync(path.join(data.projectRoot, 'AGENTS.md'), path.join(other, 'AGENTS.md'));
    const manifestFile = path.join(data.forgeHome, 'manifest.json');
    const prior = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    prior.adapters.codex.project_root = other;
    prior.ownership[require('./forge-projection-ownership').keyFor(path.join(other, 'AGENTS.md'))] = 'a'.repeat(64);
    fs.writeFileSync(manifestFile, JSON.stringify(prior, null, 2) + '\n');
    const inventory = dir => {
      const rows = {};
      const visit = at => { for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
        const file = path.join(at, entry.name);
        if (entry.isDirectory()) visit(file);
        else rows[path.relative(dir, file)] = [fs.readFileSync(file).toString('hex'), fs.statSync(file).mtimeMs];
      } }; visit(dir); return rows;
    };
    const before = [inventory(data.projectRoot), inventory(other)];
    const projectKeys = Object.keys(prior.ownership).filter(file => [data.projectRoot, other].some(dir => { const relative = path.relative(dir, file); return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); }));
    const core = path.join(data.forgeHome, 'scripts', 'forge-update.js'); fs.writeFileSync(core, 'obsolete core\n');
    const saved = new Map(), forbidden = file => typeof file === 'string' && [data.projectRoot, other, ignored].some(dir => path.resolve(file) === path.resolve(dir) || path.resolve(file).startsWith(path.resolve(dir) + path.sep));
    for (const name of ['readFileSync', 'openSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync']) {
      const original = fs[name]; saved.set(name, original);
      fs[name] = function (file, ...args) { assert(!forbidden(file), 'global-only must not inspect project: ' + name); return original.call(this, file, ...args); };
    }
    let preview, applied;
    try {
      preview = installer.install({ ...options, update: true, globalOnly: true, projectRoot: ignored, cwd: ignored, dryRun: true });
      applied = installer.install({ ...options, update: true, globalOnly: true, projectRoot: ignored, cwd: ignored });
    } finally { for (const [name, fn] of saved) fs[name] = fn; }
    for (const report of [preview, applied]) {
      assert.strictEqual(report.scope, 'global-only');
      for (const host of ['claude', 'codex']) {
        assert.strictEqual(report.manifest.adapters[host].project_root, prior.adapters[host].project_root);
        assert.deepStrictEqual(report.manifest.adapters[host].project_files, prior.adapters[host].project_files);
      }
      assert.strictEqual(report.manifest.project_root, prior.project_root);
      for (const key of projectKeys) assert.strictEqual(report.manifest.ownership[key], prior.ownership[key]);
      assert(report.projections.length > 0 && report.projections.every(row => row.stage === 'renderer'));
      assert(report.projections.every(row => !Object.hasOwn(row, 'content') && !forbidden(row.destination)));
      assert(!report.plan.some(row => row.destination && row.destination.startsWith(path.join(report.backup || '', 'project') + path.sep)));
    }
    assert.deepStrictEqual([inventory(data.projectRoot), inventory(other)], before, 'all project bytes and mtimes are retained');
    assert.strictEqual(fs.readdirSync(ignored).length, 0, 'cwd must not create a replacement binding');
    assert.strictEqual(fs.readFileSync(core, 'utf8'), fs.readFileSync(path.join(data.options.repo, 'scripts/forge-update.js'), 'utf8'));
    assert.strictEqual(projectKeys.length > 0, true);
    const freshProject = path.join(data.root, 'Default Project'); fs.mkdirSync(freshProject);
    const normal = { ...options, update: true, projectRoot: freshProject };
    const planned = installer.install({ ...normal, dryRun: true });
    for (const filename of ['CLAUDE.md', 'AGENTS.md']) {
      assert(planned.projections.some(row => row.op === 'write' && row.destination === path.join(freshProject, filename)));
      assert(planned.plan.some(row => row.op === 'write' && row.stage === 'renderer' && row.destination === path.join(freshProject, filename)));
    }
    const installed = installer.install(normal); assert.strictEqual(installed.scope, 'project-and-global');
    const destinations = new Set(planned.plan.filter(row => ['write', 'copy'].includes(row.op)).map(row => row.destination));
    for (const relative of Object.keys(inventory(freshProject))) assert(destinations.has(path.join(freshProject, relative)), 'applied project file missing from preview');
    const missingHome = path.join(data.root, 'Missing Binding');
    assert.throws(() => installer.install({ ...options, forgeHome: missingHome, update: true, globalOnly: true }), error => error.code === 'installer-global-only-binding-required');
    assert(!fs.existsSync(missingHome), 'binding refusal precedes core writes');
    assert(first.manifest.adapters.claude.project_root === data.projectRoot);
  } finally { data.cleanup(); }
});

process.stdout.write(`\n${passed} passed, 0 failed\n`);
