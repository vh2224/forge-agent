'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { digest, key, within } = require('./forge-code-roots');
const { TOKEN_ENV } = require('./forge-accounts');
const { verifyCodexExecutable } = require('./forge-interrupted-sidecar-custody');
const { trustedWindowsRuntime } = require('./forge-native-boot-recovery');
const { LAUNCHER_ENV, commitment } = require('./forge-claude-sandbox-entry');

const PROVEN_LAUNCHER = 'codex-cli 0.175.0';
const prepared = new WeakMap();
const refusals = new WeakSet();
const DRIVE_PATH = /^[a-z]:\\[^\\]/i;
const CLAUDE_ENV = ['PATH', 'HOME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ComSpec', 'PATHEXT', 'APPDATA', 'USERPROFILE',
  'FORGE_ACCOUNT', TOKEN_ENV];

function fail(reason) {
  const code = `claude-sandbox-${reason}`;
  const error = Object.assign(new Error(code), { code, provider_called: false, layer: 'adapter' });
  refusals.add(error);
  throw error;
}

function measure(input, kind) {
  if (typeof input !== 'string' || !DRIVE_PATH.test(input) || /[^\x20-\x7e\u0080-\uFFFF]/u.test(input) ||
      input.slice(2).includes(':') || path.normalize(input) !== input) fail('physical-path-required');
  try {
    const physical = fs.realpathSync.native(input);
    const stat = fs.lstatSync(input, { bigint: true });
    const directory = stat.isDirectory();
    if (key(physical) !== key(input) || stat.isSymbolicLink() ||
        (!directory && (!stat.isFile() || stat.nlink !== 1n)) ||
        (kind === 'directory' && !directory) || (kind === 'file' && directory)) fail('physical-path-required');
    const identity = directory ? [stat.dev, stat.ino, stat.birthtimeNs]
      : [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs];
    return { physical, identity: identity.join(':'), kind: directory ? 'directory' : 'file' };
  } catch {
    fail('physical-path-required');
  }
}

function stillPhysical(entry) {
  return measure(entry.physical, entry.kind).identity === entry.identity;
}

function secureHome(entry, launcherInitialized = false) {
  try {
    if (stillPhysical(entry)) {
      const entries = fs.readdirSync(entry.physical);
      if (entries.length === 0) return;
      if (launcherInitialized && entries.length === 1 && entries[0] === 'tmp') {
        measure(path.join(entry.physical, 'tmp'), 'directory');
        return;
      }
    }
  } catch { /* A missing, replaced or unreadable launcher home is unusable. */ }
  fail('isolated-launcher-home-required');
}

function findClaude(cmd, env) {
  if (cmd === 'claude') {
    for (const dir of (env.PATH || '').split(path.delimiter)) {
      if (!DRIVE_PATH.test(dir)) continue;
      const file = path.join(dir, 'claude.exe');
      if (fs.existsSync(file)) return file;
    }
  }
  if (typeof cmd === 'string' && path.basename(cmd).toLowerCase() === 'claude.exe') return cmd;
  fail('claude-executable-unverified');
}

const EXECUTABLE_SIGNATURE = String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
$inputValue=[Console]::In.ReadToEnd()|ConvertFrom-Json
$signature=Get-AuthenticodeSignature -LiteralPath $inputValue.file
if($signature.Status-ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName',$false)-cne $inputValue.signer){exit 1}
[Console]::Out.Write('verified')
`;

function trustedPowerShell() {
  try { return trustedWindowsRuntime(); }
  catch { fail('system-runtime-unverified'); }
}

function verifyExecutable(file, signer, label, runtime) {
  const identity = measure(file, 'file');
  const result = spawnSync(runtime.exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(EXECUTABLE_SIGNATURE, 'utf16le').toString('base64')], {
    cwd: path.dirname(runtime.exe), env: runtime.env, input: JSON.stringify({ file: identity.physical, signer }),
    encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 4096,
  });
  if (result.status !== 0 || result.stdout !== 'verified' || !stillPhysical(identity)) fail(`${label}-executable-unverified`);
  return identity;
}

function verifiedExecutable(cmd, env) {
  const runtime = trustedPowerShell();
  const normalized = Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
  const image = verifyExecutable(findClaude(cmd, normalized), 'Anthropic, PBC', 'claude', runtime);
  return { file: image.physical, unchanged: () => stillPhysical(image) };
}

function selectEnvironment(env, runtime, scope) {
  if (!env || typeof env !== 'object') fail('environment-invalid');
  const source = new Map();
  for (const [name, value] of Object.entries(env)) {
    const normalized = name.toLowerCase();
    if (typeof value !== 'string' || value.includes('\0') ||
        (source.has(normalized) && source.get(normalized) !== value)) fail('environment-invalid');
    source.set(normalized, value);
  }
  const child = {};
  for (const name of CLAUDE_ENV) {
    const value = source.get(name.toLowerCase());
    if (value !== undefined) child[name] = value;
  }
  if (!child.FORGE_ACCOUNT?.trim() || !/^sk-ant-(?:oat|api)[0-9]{2}-[A-Za-z0-9_-]{1,4096}$/.test(child[TOKEN_ENV] || '')) {
    fail('account-token-invalid');
  }
  child.SystemRoot = runtime.env.SystemRoot;
  child.SystemDrive = path.parse(child.SystemRoot).root.slice(0, 2);
  child.WINDIR = child.SystemRoot;
  child.LOCALAPPDATA = scope.localAppData.physical;
  child.USERPROFILE ??= runtime.env.USERPROFILE;
  if (!child.PATH) delete child.PATH;
  child.PATHEXT ??= '.COM;.EXE;.BAT;.CMD';
  if (scope.scratch) child.TEMP = child.TMP = child.TMPDIR = scope.scratch.physical;
  return child;
}

function prepare({ cwd, denied, launcherHome, managedConfigHome, readOnly = false, networkEnabled = false,
  codexExecutable, readRoots = [], writeRoots = [], scratch } = {}) {
  if (process.platform !== 'win32') fail('platform-unsupported');
  if (typeof readOnly !== 'boolean' || typeof networkEnabled !== 'boolean' ||
      !Array.isArray(denied) || !denied.length || !Array.isArray(readRoots) || !Array.isArray(writeRoots) ||
      (readOnly && writeRoots.length)) fail('profile-invalid');
  const working = measure(cwd, 'directory');
  const isolatedHome = measure(launcherHome, 'directory');
  const home = managedConfigHome ? measure(managedConfigHome, 'directory') : isolatedHome;
  if (networkEnabled && home === isolatedHome) fail('managed-config-home-required');
  secureHome(isolatedHome);
  const runtime = trustedPowerShell();
  const localAppData = measure(runtime.env.LOCALAPPDATA, 'directory');
  const temporary = scratch ? measure(scratch, 'directory') : null;
  const deny = [home, isolatedHome, ...denied.map(input => measure(input))];
  const read = [...readRoots.map(input => measure(input)), ...(readOnly ? [working] : [])];
  const write = [...writeRoots.map(input => measure(input, 'directory')),
    ...(readOnly ? [] : [working]), ...(temporary ? [temporary] : [])];
  if (within(working.physical, home.physical) ||
      deny.some(root => within(root.physical, working.physical)) ||
      [...read, ...write].some(root => deny.some(protectedRoot => within(protectedRoot.physical, root.physical))) ||
      (temporary && readOnly && within(working.physical, temporary.physical))) fail('profile-overlap');

  const codex = codexExecutable || path.join(localAppData.physical, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  // The official installer publishes a location backed by a versioned physical
  // package. The existing signature guard resolves it and pins the package file.
  const launcher = verifyCodexExecutable(codex);
  if (!launcher) fail('codex-executable-unverified');
  const measuredLauncher = measure(launcher.file, 'file');
  const versionCheck = spawnSync(launcher.file, ['--version'], { cwd: isolatedHome.physical,
    env: { SystemRoot: runtime.env.SystemRoot, LOCALAPPDATA: localAppData.physical, CODEX_HOME: isolatedHome.physical },
    shell: false, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4096 });
  if (versionCheck.status !== 0 || versionCheck.stdout.trim() !== PROVEN_LAUNCHER || !launcher.unchanged()) {
    fail('codex-version-unqualified');
  }
  // The signed launcher creates its own arg0 working data under tmp even for --version.
  secureHome(isolatedHome, true);
  const node = verifyExecutable(process.execPath, 'OpenJS Foundation', 'node', runtime);
  const entry = measure(require.resolve('./forge-claude-sandbox-entry'), 'file');
  if ([...deny, ...write].some(root => within(root.physical, node.physical) ||
      within(root.physical, entry.physical))) fail('profile-overlap');
  const nonce = randomBytes(12).toString('hex');
  const scope = { working, home, isolatedHome, localAppData, read, write, deny, launcher, measuredLauncher, networkEnabled,
    scratch: temporary, node, entry, nonce, profileName: `forge_claude_mxc_${nonce}` };
  const handle = Object.freeze(Object.create(null));
  prepared.set(handle, scope);
  return handle;
}

function buildProfile(scope, executable) {
  const filesystem = new Map([[':root', 'deny'], [':minimal', 'read']]);
  const entries = new Map();
  for (const [access, roots] of [['read', [...scope.read, scope.node, scope.entry, executable]], ['write', scope.write], ['deny', scope.deny]]) {
    for (const root of roots) entries.set(key(root.physical), [root.physical, access]);
  }
  for (const [, entry] of Array.from(entries).sort(([left], [right]) => left.localeCompare(right, 'en'))) {
    filesystem.set(entry[0], entry[1]);
  }
  const rules = Array.from(filesystem, ([root, access]) => `${JSON.stringify(root)}=${JSON.stringify(access)}`);
  return `permissions.${scope.profileName}={filesystem={${rules.join(',')}},network={enabled=${scope.networkEnabled}}}`;
}

function wrap(handle, { cmd, args, options } = {}) {
  const scope = prepared.get(handle);
  if (!scope) fail('profile-handle-required');
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      typeof options?.cwd !== 'string' || key(options.cwd) !== key(scope.working.physical) ||
      options.shell !== false || options.detached === true || options.windowsVerbatimArguments === true ||
      options.argv0 !== undefined) fail('launch-options-invalid');

  const runtime = trustedPowerShell();
  const env = selectEnvironment(options.env, runtime, scope);
  const executable = verifyExecutable(findClaude(cmd, env), 'Anthropic, PBC', 'claude', runtime);
  if (scope.deny.some(root => within(root.physical, executable.physical)) ||
      scope.write.some(root => within(root.physical, executable.physical))) fail('profile-overlap');
  const profile = buildProfile(scope, executable);
  const cwd = scope.working.physical;
  const overrides = ['windows.sandbox=mxc', 'project_root_markers=[]',
    `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`, profile,
    // The entrypoint also verifies the observed values, including present/missing
    // fields. Configured substitutions fail closed without bypassing requirements.
    `shell_environment_policy.include_only=${JSON.stringify(LAUNCHER_ENV)}`];
  const policySha256 = digest({ version: 2, cwd, overrides, launcher: scope.measuredLauncher, worker: executable,
    node: scope.node, entry: scope.entry });
  const command = scope.launcher.file;
  const packagePath = path.join(path.dirname(path.dirname(command)), 'codex-path');
  const launchArgs = ['sandbox', ...overrides.flatMap(override => ['-c', override]), '--include-managed-config',
    '--permission-profile', scope.profileName, '--cd', cwd, '--', scope.node.physical, scope.entry.physical,
    scope.nonce, commitment(env, scope.nonce), digest(executable.identity), scope.home.physical, packagePath,
    scope.localAppData.physical, executable.physical, ...args];

  secureHome(scope.isolatedHome, true);
  if (![scope.working, scope.localAppData, scope.node, scope.entry, ...scope.read, ...scope.write, ...scope.deny, executable].every(stillPhysical) ||
      !scope.launcher.unchanged()) fail('launch-identity-changed');
  env.CODEX_HOME = scope.home.physical;
  return { command, args: launchArgs, options: { ...options, cwd, env, shell: false, detached: false }, policySha256 };
}

module.exports = { prepare, wrap, verifiedExecutable, isRefusal: error => refusals.has(error) };
