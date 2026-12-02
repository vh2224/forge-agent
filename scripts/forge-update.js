#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const maintenance = require('./forge-maintenance.js');
const installer = require('./forge-installer.js');
const { resolveForgeHome } = require('./forge-home.js');
const { resolveExecutable } = require('./forge-capabilities.js');
const remoteUpdater = require('./forge-update-remote.js');
const updateCheck = require('./forge-update-check.js');
const vscodePanel = require('./forge-vscode-install.js');

const SOURCE_MANIFEST = 'forge-source-manifest.json';
const declaredVersionCache = new Map();

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  // `repo` is deliberately NOT defaulted. Normal updates use the server; only
  // the explicit local/recovery mode resolves a source repository.
  const options = { apply: false, json: false, source: 'remote', channel: remoteUpdater.DEFAULT_CHANNEL, remote: remoteUpdater.DEFAULT_REMOTE };
  const panel = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--runtime') options.runtime = argv[++i] || '';
    else if (arg === '--source') options.source = argv[++i] || '';
    else if (arg === '--channel') options.channel = argv[++i] || '';
    else if (arg === '--remote') options.remote = argv[++i] || '';
    else if (arg === '--repo') options.repo = path.resolve(argv[++i] || '');
    else if (arg === '--forge-home') options.forgeHome = path.resolve(argv[++i] || '');
    else if (arg === '--claude-home') options.claudeHome = path.resolve(argv[++i] || '');
    else if (arg === '--codex-home') options.codexHome = path.resolve(argv[++i] || '');
    else if (arg === '--project-root') options.projectRoot = path.resolve(argv[++i] || '');
    else if (arg === '--global-only') options.globalOnly = true;
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--dry-run') options.apply = false;
    else if (arg === '--json') options.json = true;
    else if (arg === '--no-model-probe') options.noModelProbe = true;
    else if (arg === '--with-app') options.withApp = true;
    else if (arg === '--with-vscode-panel') panel.add('opt-in');
    else if (arg === '--without-vscode-panel') panel.add('opt-out');
    else if (arg === '--capability-timeout') options.capabilityTimeout = Number(argv[++i] || '');
    else if (arg === '--migrate-legacy') options.migrateLegacy = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`opção desconhecida: ${arg}`);
  }
  if (panel.size > 1) throw new Error('opções conflitantes: --with-vscode-panel e --without-vscode-panel');
  if (panel.size) options.vscodePanel = [...panel][0];
  if (options.runtime) maintenance.selectedRuntimes(options.runtime);
  if (!['remote', 'local'].includes(options.source)) throw new Error(`source inválido: ${JSON.stringify(options.source)} (use remote ou local)`);
  if (!['stable', 'master'].includes(options.channel)) throw new Error(`channel inválido: ${JSON.stringify(options.channel)} (use stable ou master)`);
  if (options.source === 'remote' && options.repo) throw new Error('`--repo` exige `--source local`; o update padrão ignora clones locais e usa o servidor');
  if (options.source === 'local' && (options.remote !== remoteUpdater.DEFAULT_REMOTE || options.channel !== remoteUpdater.DEFAULT_CHANNEL)) {
    throw new Error('`--remote`/`--channel` não podem ser combinados com `--source local`');
  }
  if (options.source === 'local' && env.FORGE_UPDATE_REMOTE_PROVENANCE) {
    try { options.remoteProvenance = JSON.parse(env.FORGE_UPDATE_REMOTE_PROVENANCE); }
    catch (_) { throw new Error('FORGE_UPDATE_REMOTE_PROVENANCE inválido'); }
  }
  return options;
}

function readJsonIfPresent(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function hasSourceManifest(directory) {
  try { return Boolean(directory) && fs.existsSync(path.join(directory, SOURCE_MANIFEST)); } catch (_) { return false; }
}

/**
 * Where explicit local-mode projections are rendered FROM.
 *
 * `scripts/` is managed core (forge-installer.js § MANAGED_CORE), so the
 * documented invocation `node scripts/forge-update.js --apply --json` is
 * routinely executed from the INSTALLED copy at `~/.forge-agent/scripts/`.
 * Resolving the repo as `__dirname/..` then points it at the Forge home, and
 * `forge-source-manifest.json` has never lived there — it is not managed core,
 * so no install ever copies it. The renderer died on a raw ENOENT naming a file
 * that should not exist at that path, and nothing in the message suggested
 * `--repo`: measured on a real 4.8.0 → 4.15.0 update, reproduced on both
 * versions, so the defect was at the tip of master and not a stale install.
 *
 * This compatibility resolver remains for `--source local`. Server updates do
 * not call it and never consult recorded clone provenance.
 */
function resolveSourceRepo(input = {}) {
  const candidates = [];
  if (input.repo) candidates.push({ path: path.resolve(input.repo), origin: 'flag', label: '--repo' });
  else {
    candidates.push({ path: path.resolve(input.entryRoot || path.join(__dirname, '..')), origin: 'entry', label: 'diretório deste script' });
    const forgeHome = resolveForgeHome(input);
    const manifest = readJsonIfPresent(path.join(forgeHome, 'manifest.json'));
    const recorded = manifest && typeof manifest.source_repo === 'string' ? manifest.source_repo.trim() : '';
    if (recorded) candidates.push({ path: path.resolve(recorded), origin: 'manifest', label: `manifest.json § source_repo (${forgeHome})` });
  }
  const considered = candidates.map((candidate) => ({ path: candidate.path, origin: candidate.origin, has_source_manifest: hasSourceManifest(candidate.path) }));
  const resolved = considered.find((candidate) => candidate.has_source_manifest);
  if (resolved) return { path: resolved.path, origin: resolved.origin, considered };
  // Name the flag. The operator following the documented command has no way to
  // deduce `--repo` from a path that should not have held the file anyway.
  throw new Error([
    `repo-fonte não encontrado: nenhum caminho avaliado contém ${SOURCE_MANIFEST}`,
    ...candidates.map((candidate) => `  - ${candidate.path} (${candidate.label})`),
    'informe `--repo <dir>` apontando para o clone do forge-agent',
  ].join('\n'));
}

function gitText(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', shell: false, maxBuffer: 8 * 1024 * 1024 });
  if (!result || result.status !== 0) return null;
  return typeof result.stdout === 'string' ? result.stdout : null;
}

/**
 * The version the CLONE declares, not the one the running code declares.
 *
 * When the update is resolved from recorded provenance, the code doing the reading
 * lives in the Forge home and can be several releases behind the clone — or ahead
 * of it. That difference is precisely the signal this reports.
 */
function declaredVersion(repo, runner = spawnSync, revision = null) {
  try {
    const file = path.join(repo, 'scripts', 'forge-version.js');
    const source = fs.readFileSync(file, 'utf8');
    const match = /const\s+VERSION\s*=\s*'([^']+)'/.exec(source);
    if (match) return match[1];
    const stat = fs.statSync(file);
    const cacheKey = `${path.resolve(repo)}\0${revision || `${stat.mtimeMs}:${stat.size}`}`;
    if (declaredVersionCache.has(cacheKey)) return declaredVersionCache.get(cacheKey);
    const probe = runner(process.execPath, ['-p', 'require(process.argv[1]).VERSION', file], {
      cwd: repo, encoding: 'utf8', shell: false, maxBuffer: 8 * 1024 * 1024,
    });
    const value = probe && probe.status === 0 ? String(probe.stdout || '').trim() : '';
    const version = /^\d+\.\d+\.\d+$/.test(value) ? value : null;
    declaredVersionCache.set(cacheKey, version);
    return version;
  } catch (_) { return null; }
}

/**
 * Provenance of the bytes about to be installed.
 *
 * Explicit local mode reinstalls WHATEVER IS IN THE CLONE and never fetches. Measured:
 * a clone 113 commits behind (4.8.0 against 4.15.0 at the tip) "updated"
 * successfully to the same version, with no signal of it anywhere in the JSON or
 * the summary — the operator had to run `git fetch` by hand to find out.
 *
 * `behind_tracking` is read from the LOCAL remote-tracking ref and nothing else:
 * this function never contacts a server. Calling it "commits behind the remote"
 * would be a confident, unmeasured claim — the ref is exactly as fresh as the last
 * `git fetch`. It is therefore named after the ref it reads, and the summary says
 * out loud that refreshing the clone is a separate step.
 */
function describeSourceRepo(repo) {
  const head = gitText(repo, ['rev-parse', '--short', 'HEAD']);
  if (head === null) return { vcs: 'none', version: declaredVersion(repo), sha: null, branch: null, dirty: null, tracking_ref: null, behind_tracking: null };
  const status = gitText(repo, ['status', '--porcelain']);
  const tracking = gitText(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const trackingRef = tracking ? tracking.trim() || null : null;
  const behind = trackingRef ? gitText(repo, ['rev-list', '--count', `HEAD..${trackingRef}`]) : null;
  const branch = gitText(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return {
    vcs: 'git',
    version: declaredVersion(repo, spawnSync, head.trim()),
    sha: head.trim() || null,
    branch: branch ? branch.trim() || null : null,
    dirty: status === null ? null : status.trim() !== '',
    tracking_ref: trackingRef,
    behind_tracking: behind === null ? null : Number(behind.trim()),
  };
}

/**
 * Borrow the operator's login-shell PATH when the selected runtime CLIs are
 * not visible on the inherited one.
 *
 * This script is now the direct entry point of the macOS app's update and
 * reinstall buttons (app/Sources/ForgeKit/UpdateCore.swift §
 * InstallerCommand), which run it under launchd's minimal PATH plus only the
 * directory of the resolved node. install.sh solves the same problem for its
 * own children by asking the login shell for its PATH (`forge_login_eval`);
 * routing the app straight here bypassed that borrowing, and the capability
 * gate then failed with `capability obrigatória ausente para claude` even
 * though the CLI was installed (measured 2026-09-07, app v4.32.0, `claude` in
 * ~/.local/bin). Same contract as install.sh: interactive login shell, because
 * zsh users export PATH from ~/.zshrc which a plain login shell never reads;
 * appended, never prepended, so whatever the caller already resolves keeps
 * winning; bounded, because a hung rc file must not hang the update. The
 * mutation lands on `env` (process.env in production) so every child — the
 * capability probes, both bootstraps, the app build — inherits it.
 */
function borrowLoginPath({ runtime, env = process.env, platform = process.platform, runner = spawnSync } = {}) {
  if (platform === 'win32') return null;
  const selected = runtime === 'both' ? ['claude', 'codex'] : [runtime || 'claude'];
  const missing = selected.filter((cli) => !resolveExecutable(cli, { env, platform }));
  if (!missing.length) return null;
  const shell = env.SHELL || '/bin/sh';
  const timeout = Math.max(1, Number(env.FORGE_LOGIN_TIMEOUT) || 8) * 1000;
  const probe = runner(shell, ['-lic', 'printf "%s\\n" "$PATH"'], { encoding: 'utf8', shell: false, timeout, maxBuffer: 1024 * 1024 });
  // The last line is the answer: an rc file is free to print its own noise
  // first (same reading install.sh applies to this probe's output).
  const lines = String((probe && probe.stdout) || '').trim().split('\n');
  const loginPath = lines[lines.length - 1] || '';
  if (!loginPath.includes('/')) return null;
  // ':' literal, not path.delimiter: this branch only runs for POSIX targets,
  // and the host running the code (tests included) must not leak its own
  // delimiter into a PATH that a POSIX shell will read.
  env.PATH = `${env.PATH || ''}:${loginPath}`;
  return { missing, appended: loginPath };
}

/**
 * Local recovery is often launched by the installed (older) updater after the
 * operator has refreshed the source clone.  Running the installed module in
 * process would make forge-installer keep its already-loaded VERSION while it
 * copies bytes from the newer clone.  Hand control to the clone's updater so
 * code, bytes and version provenance come from one revision, exactly as the
 * remote bootstrap does.
 */
function localBootstrapRepo(options, entryRoot = path.join(__dirname, '..')) {
  if (!options || options.source !== 'local' || options.remoteProvenance) return null;
  const repo = resolveSourceRepo({ ...options, entryRoot }).path;
  return path.resolve(entryRoot) !== repo ? repo : null;
}

function shouldBootstrapLocal(options, entryRoot = path.join(__dirname, '..')) {
  return Boolean(localBootstrapRepo(options, entryRoot));
}

function bootstrapLocal(options, dependencies = {}) {
  const runner = dependencies.runner || spawnSync;
  const repo = dependencies.repo || localBootstrapRepo(options);
  const script = path.join(repo, 'scripts', 'forge-update.js');
  if (!fs.existsSync(script)) throw new Error(`bootstrap local incompleto: ausente ${script}`);
  const args = [script, ...(dependencies.argv || [])];
  const result = runner(process.execPath, args, {
    cwd: repo, encoding: 'utf8', shell: false, maxBuffer: 64 * 1024 * 1024,
  });
  if (!result || result.status !== 0) {
    const detail = result && (result.stderr || result.stdout || (result.error && result.error.message));
    throw new Error(`bootstrap local falhou${detail ? `: ${String(detail).trim()}` : ''}`);
  }
  return String(result.stdout || '');
}

function update(input = {}, dependencies = {}) {
  const resolved = resolveSourceRepo(input);
  const sourceRepo = { ...describeSourceRepo(resolved.path), ...resolved };
  const plan = maintenance.planUpdate(input);
  const install = dependencies.install || installer.install;
  // A preview must stay side-effect free: the installer runs only to compute the
  // retire plan, so capability probing (which spawns `claude`/`codex --version`)
  // is suppressed here rather than left to a flag the CLI never sets.
  const preview = !input.apply;
  const installed = install({
    repo: sourceRepo.path,
    runtime: plan.runtime,
    update: true,
    forgeHome: input.forgeHome,
    userHome: input.userHome,
    claudeHome: input.claudeHome,
    codexHome: input.codexHome,
    projectRoot: input.projectRoot,
    globalOnly: input.globalOnly,
    platform: input.platform,
    env: input.env,
    binaries: input.binaries,
    capabilityTimeout: input.capabilityTimeout,
    noModelProbe: preview ? true : input.noModelProbe,
    skipCapabilityCheck: preview ? true : input.skipCapabilityCheck,
    migrateLegacy: input.migrateLegacy,
    withApp: input.withApp,
    vscodePanel: input.vscodePanel,
    // In JSON mode this process's stdout IS the report — the remote bootstrap
    // parses it. The installer needs to know so the app build's progress goes
    // to stderr instead of corrupting the JSON.
    jsonOutput: input.json,
    sourceProvenance: input.remoteProvenance,
    dryRun: preview,
  });
  // Retirement is reported on BOTH paths. It used to be summarized only in the
  // preview, so the run that actually moved files — the `--apply` an operator
  // reads once and never again — said nothing about what it retired or kept.
  const retirements = installed.plan.filter((entry) => entry.op === 'retire' || (entry.op === 'skip' && entry.reason === 'already-retired'));
  // Core and panel outcomes stay separate: a panel failure never alters ok.
  const components = { core: { status: preview ? 'planned' : 'applied', changed: installed.changed }, vscode_panel: installed.vscode_panel || null };
  if (preview) return { ...plan, source_repo: sourceRepo, remote_source: input.remoteProvenance || null, applied: false, installer: installed, retirements, components };
  // Invalidation is a post-commit effect: previews never mutate it, installer
  // failures never reach it, and its own failure cannot turn an applied update
  // into a false installer failure. The generation fence prevents an older
  // detached refresh from republishing the superseded verdict.
  let cache_invalidation;
  try {
    if (input.globalOnly) {
      cache_invalidation = { invalidated: false, reason: 'global-only-project-context-preserved' };
    } else {
    const invalidate = dependencies.invalidateUpdateCache
      || updateCheck.invalidateCache;
    const resolveContext = dependencies.resolveUpdateContext
      || updateCheck.resolveConsumerContext;
    const consumerContext = resolveContext(input.cwd || process.cwd(), {
      forgeHome: resolveForgeHome(input),
      userHome: input.userHome,
      env: input.env,
      platform: input.platform,
      readPrefs: dependencies.readPrefs,
    });
    cache_invalidation = invalidate(consumerContext);
    }
  } catch (_) {
    cache_invalidation = { invalidated: false, reason: 'invalidation-failed' };
  }
  return { ...plan, source_repo: sourceRepo, remote_source: input.remoteProvenance || null,
    applied: true, changed: installed.changed, backup: installed.backup, installer: installed,
    retirements, components, cache_invalidation };
}

// The clone's own state for explicit local/recovery mode. `behind_tracking` is
// labelled with the ref it came from, because a number derived from a local
// remote-tracking ref is only as fresh as the last fetch and must not be read as
// the distance to the server.
function sourceRepoLines(source) {
  if (!source) return [];
  const lines = [];
  const facts = [];
  if (source.version) facts.push(`version ${source.version}`);
  if (source.sha) facts.push(`sha ${source.sha}${source.branch ? ` (${source.branch})` : ''}`);
  if (source.dirty === true) facts.push('árvore suja');
  if (facts.length) lines.push(`  ${facts.join(' | ')}`);
  if (source.vcs === 'none') lines.push('  sem git no repo-fonte: não há sha nem distância a reportar');
  else if (source.tracking_ref === null) lines.push('  sem upstream configurado: distância desconhecida');
  else if (Number.isFinite(source.behind_tracking) && source.behind_tracking > 0) {
    lines.push(`  ${source.behind_tracking} commit(s) atrás de ${source.tracking_ref} — medido no ref local, do último \`git fetch\``);
  } else if (Number.isFinite(source.behind_tracking)) {
    lines.push(`  em dia com ${source.tracking_ref} — medido no ref local, do último \`git fetch\``);
  }
  lines.push('  este comando instala o que está no clone; atualizar o clone (`git fetch` + `git pull`) é passo separado');
  return lines;
}

function render(report) {
  const remote = report.remote_source;
  const sourceLines = remote
    ? [
      `remote source: ${remote.remote}`,
      `  channel ${remote.channel} | ${remote.ref} | sha ${remote.sha}`,
      `  declared version ${remote.declared_version || 'unknown'}${remote.version_matches_ref === false ? ' (⚠ difere da tag)' : ''}`,
      '  clone local ignorado; checkout remoto temporário removido após o update',
    ]
    : [
      `source repo: ${report.source_repo ? `${report.source_repo.path} (${report.source_repo.origin})` : 'não resolvido'}`,
      ...sourceRepoLines(report.source_repo),
    ];
  const lines = [
    `Forge update ${report.applied ? 'applied' : 'plan'}`,
    `runtime: ${report.runtime}`,
    `installation: ${report.installation_source}`,
    // Named, not implied: an update that reinstalls whatever the clone happens
    // to hold must say WHICH clone it read, and how it found it.
    ...sourceLines,
    `backup: ${report.backup_required ? 'required-before-write' : 'not-required'}`,
  ];
  if (report.legacy_migration) lines.push(`legacy migration: ${report.legacy_migration.release} (${report.legacy_migration.runtime})`);
  if (report.installer && report.installer.backup) lines.push(`backup created: ${report.installer.backup}`);
  // A compatibility bootstrap has no structured plan, so it must SAY so and hand
  // over the remote installer's own output. Printing nothing here would read as
  // "nothing to report", which is the one thing it does not mean.
  if (report.bootstrap && report.bootstrap.mode === 'installer-compat') {
    lines.push(`bootstrap: installer-compat — ${report.bootstrap.reason}`);
    lines.push(`runtime resolvido por: ${report.bootstrap.runtime_source}`);
    lines.push('saída do instalador remoto (plano e retirements vêm dela, não deste resumo):');
    for (const line of String(report.bootstrap.output || '').split(/\r?\n/)) lines.push(`  | ${line}`);
  }
  for (const retirement of report.retirements || []) {
    const state = retirement.op === 'skip' ? 'skipped' : 'retire';
    lines.push(`${state}: ${retirement.source} -> ${retirement.destination}`);
    // Retirement moves only what Forge can prove is its own. What stayed is
    // named, and a settings.json hook aimed inside the retired directory is
    // surfaced here — the operator who follows this output must not have to know
    // the hook existed to learn it was affected.
    if (Array.isArray(retirement.moved)) lines.push(`  moved: ${retirement.moved.length}; retained: ${(retirement.retained || []).length}`);
    for (const relative of retirement.retained || []) lines.push(`  [retained] ${relative}`);
    for (const reference of retirement.settings_references || []) {
      lines.push(`  ⚠ ${reference.settings} chama ${reference.script} (${reference.action === 'retired' ? 'APOSENTADO — ajuste o comando' : 'preservado no lugar'})`);
    }
  }
  const conflicts = report.installer && report.installer.manifest && report.installer.manifest.adapters
    ? Object.values(report.installer.manifest.adapters).reduce((total, adapter) => total + (Array.isArray(adapter.conflicts) ? adapter.conflicts.length : 0), 0)
    : 0;
  if (conflicts) lines.push(`conflicts preserved: ${conflicts}; use --migrate-legacy to replace unmarked legacy projections`);
  if (report.applied) lines.push(report.changed ? 'managed files updated' : 'no managed-file changes');
  else lines.push('no files written; pass --apply to update');
  lines.push(...vscodePanel.renderPanelLines(report.components && report.components.vscode_panel));
  // The file-by-file preview an operator had before `install.sh --update
  // --dry-run` was routed through this updater. Borrowed from the installer's own
  // formatter so the two previews cannot drift.
  if (!report.applied && report.installer && report.installer.dry_run && Array.isArray(report.installer.plan)) {
    lines.push(...installer.planLines(report.installer));
  }
  return `${lines.join('\n')}\n`;
}

function run(argv = process.argv.slice(2), write = process.stdout.write.bind(process.stdout), errorWrite = process.stderr.write.bind(process.stderr)) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      write('Usage: forge-update.js [--runtime claude|codex|both] [--apply|--dry-run] [--global-only] [--channel stable|master] [--remote HTTPS_URL] [--json] [--no-model-probe] [--capability-timeout MS] [--migrate-legacy] [--with-app] [--with-vscode-panel|--without-vscode-panel]\n       forge-update.js --source local --repo DIR [demais opções]\n');
      return 0;
    }
    borrowLoginPath({ runtime: options.runtime });
    const localRepo = localBootstrapRepo(options);
    if (localRepo) {
      write(bootstrapLocal(options, { argv, repo: localRepo }));
      return 0;
    }
    const report = options.source === 'remote' ? remoteUpdater.updateFromRemote(options) : update(options);
    write(options.json ? `${JSON.stringify(report, null, 2)}\n` : render(report));
    return report.ok ? 0 : 1;
  } catch (error) {
    errorWrite(`forge-update: ${error.message}\n`);
    return 1;
  }
}

module.exports = { SOURCE_MANIFEST, parseArgs, resolveSourceRepo, describeSourceRepo, borrowLoginPath, localBootstrapRepo, shouldBootstrapLocal, bootstrapLocal, update, render, run };
if (require.main === module) process.exitCode = run();
