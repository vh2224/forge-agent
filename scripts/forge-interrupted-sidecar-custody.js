'use strict';

// The trusted Forge host and native supervisor share one enrollment. The owner
// and result directories carry diagnostics only. This is the same cooperative
// Windows account boundary as the native host bridge, with a current kernel
// peer check on every observation.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { trustedWindowsRuntime } = require('./forge-native-boot-recovery');

const KEY = /^[a-f0-9]{64}$/;
const DOMAIN = 'forge-interrupted-sidecar-custody-v1';
const STORE = String.raw`
$ErrorActionPreference='Stop'
[Console]::Error.WriteLine('forge-fixture-script-started')
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::Error.WriteLine('forge-fixture-encoding-set')
[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
[void][Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$json=[Web.Script.Serialization.JavaScriptSerializer]::new()
[Console]::Error.WriteLine('forge-fixture-reading-input')
$requestLine=[Console]::In.ReadToEnd()
[Console]::Error.WriteLine('forge-fixture-line-read')
$p=$json.DeserializeObject($requestLine)
[Console]::Error.WriteLine('forge-fixture-input-read')
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
function Physical([string]$name) {
  $current=[IO.Path]::GetFullPath($name)
  while($null-ne$current) {
    if(([int][IO.File]::GetAttributes($current)-band 0x400)-ne 0){throw 'reparse'}
    $parent=[IO.Directory]::GetParent($current)
    $current=if($null-eq$parent){$null}else{$parent.FullName}
  }
}
function PrivateAcl([string]$name,[bool]$requireProtection) {
  Physical $name
  $acl=if([IO.Directory]::Exists($name)){[IO.Directory]::GetAccessControl($name)}else{[IO.File]::GetAccessControl($name)}
  if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value-cne$sid.Value){throw 'owner'}
  if($requireProtection-and-not$acl.AreAccessRulesProtected){throw 'inheritance'}
  $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
  if($rules.Count-eq 0){throw 'empty-acl'}
  foreach($rule in $rules){
    if($rule.IdentityReference.Value-cne$sid.Value-or$rule.AccessControlType-cne[Security.AccessControl.AccessControlType]::Allow){throw 'acl'}
  }
}
if($p.op-cnotin @('create','read','remove','locate')-or$p.id-cnotmatch '^[0-9a-f]{64}$'){throw 'request'}
$base=if($p.fixtureRoot){$p.fixtureRoot}else{[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)}
Physical $base
$dir=[IO.Path]::Combine($base,'ForgeInterruptedSidecar-v1')
if($p.expectedDirectory-and-not[string]::Equals($dir,$p.expectedDirectory,[StringComparison]::OrdinalIgnoreCase)){throw 'vault-location'}
if($p.op-ceq 'locate'){
  if([IO.Directory]::Exists($dir)){PrivateAcl $dir $true}
  elseif([IO.File]::Exists($dir)){throw 'vault-type'}
  [Console]::Out.Write($json.Serialize(@{directory=$dir}))
  exit 0
}
if(-not[IO.Directory]::Exists($dir)){
  if($p.op-cne 'create'){throw 'missing'}
  $acl=[Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  [IO.Directory]::CreateDirectory($dir,$acl)|Out-Null
}
PrivateAcl $dir $true
$file=[IO.Path]::Combine($dir,$p.id+'.dpapi')
$entropy=[Text.Encoding]::UTF8.GetBytes('forge-interrupted-sidecar-custody-v1/'+$p.id)
if($p.op-ceq 'create'){
  $raw=[Text.Encoding]::UTF8.GetBytes([string]$p.enrollment)
  try{
    $blob=[Security.Cryptography.ProtectedData]::Protect($raw,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    $acl=[Security.AccessControl.FileSecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
    $stream=[IO.FileStream]::new($file,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::Write,
      [IO.FileShare]::None,4096,[IO.FileOptions]::None,$acl)
    try{$stream.Write($blob,0,$blob.Length);$stream.Flush($true)}finally{$stream.Dispose()}
    PrivateAcl $file $true
  }finally{[Array]::Clear($raw,0,$raw.Length)}
  [Console]::Out.Write('{}')
  exit 0
}
PrivateAcl $file $false
[Console]::Error.WriteLine('forge-fixture-reading-protected-record')
$info=[IO.FileInfo]::new($file)
if($info.Length-le 0-or$info.Length-gt 16384){throw 'size'}
$raw=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file),$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
try{
  $record=[Text.Encoding]::UTF8.GetString($raw)
  if($p.op-ceq 'remove'){
    if($record-cne$p.enrollment){throw 'changed'}
    [IO.File]::Delete($file)
    [Console]::Out.Write('{}')
  }else{[Console]::Out.Write($record)}
}finally{[Array]::Clear($raw,0,$raw.Length)}
`;

function fixtureDiagnostic(root, facts) {
  if (!root) return;
  try { fs.appendFileSync(path.join(root, 'custody-fixture-diagnostic.jsonl'), JSON.stringify(facts) + '\n'); } catch {}
}

function diagnosticStoreStages(stderr = '') {
  return [...new Set(stderr.match(/forge-fixture-(script-started|encoding-set|reading-input|line-read|input-read|reading-protected-record)/g) || [])];
}

function store(op, id, fixtureRoot, enrollment, expectedDirectory) {
  if (process.platform !== 'win32' || !KEY.test(id)) return null;
  try {
    const { exe, env } = trustedWindowsRuntime();
    const result = cp.spawnSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(STORE, 'utf16le').toString('base64')], {
      cwd: path.dirname(exe), env, input: JSON.stringify({ op, id, fixtureRoot, expectedDirectory,
        enrollment: enrollment && JSON.stringify(enrollment) }),
      encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], timeout: 7000, maxBuffer: 16384,
    });
    const stderr = result.stderr || '';
    const tags = [...stderr.matchAll(/(?:^|[>\r\n])(reparse|owner|inheritance|empty-acl|acl|request|vault-location|missing|size|changed)(?=[<\r\n]|_x|$)/g)];
    fixtureDiagnostic(fixtureRoot, { stage: 'store', op, status: result.status,
      powershell_stages: diagnosticStoreStages(stderr),
      code: ['ETIMEDOUT', 'ENOBUFS', 'ENOENT', 'EACCES', 'EPERM'].includes(result.error?.code) ? result.error.code : null,
      tags: [...new Set(tags.map(match => match[1]))],
      cryptographic: /CryptographicException|ProtectedData|Key not valid/i.test(stderr),
      permission: /UnauthorizedAccessException|Access is denied/i.test(stderr) });
    return result.error || result.status !== 0 ? null : JSON.parse(result.stdout);
  } catch (error) {
    const code = /^native-boot-(system-runtime-unmeasured|source-runtime-overridden|system-runtime-link)$/.test(error.code)
      ? error.code : 'unknown';
    fixtureDiagnostic(fixtureRoot, { stage: 'store-exception', op, code });
    return null;
  }
}

function storeFromRetainer(op, id, fixtureRoot, enrollment, expectedDirectory) {
  return new Promise(resolve => {
    try {
      const { exe, env } = trustedWindowsRuntime();
      const child = cp.spawn(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(STORE, 'utf16le').toString('base64')],
        { cwd: path.dirname(exe), env, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', reason = null;
      const timeout = setTimeout(() => { reason = 'timeout'; child.kill(); }, 7000);
      child.once('error', () => { reason = 'spawn'; });
      child.stdin.on('error', () => { reason ||= 'input'; });
      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout += chunk;
        if (stdout.length > 16384) { reason = 'overflow'; child.kill(); }
      });
      child.stderr.setEncoding('utf8').on('data', chunk => { if (stderr.length < 16384) stderr += chunk; });
      child.once('close', status => {
        clearTimeout(timeout);
        fixtureDiagnostic(fixtureRoot, { stage: 'async-store', op, status, reason, powershell_stages: diagnosticStoreStages(stderr) });
        let parsed = null;
        if (!reason && status === 0) try { parsed = JSON.parse(stdout); } catch {}
        resolve(parsed);
      });
      child.stdin.end(JSON.stringify({ op, id, fixtureRoot, expectedDirectory, enrollment: enrollment && JSON.stringify(enrollment) }));
    } catch {
      fixtureDiagnostic(fixtureRoot, { stage: 'async-store-exception', op });
      resolve(null);
    }
  });
}

function authenticate(key, challenge, payload, signature) {
  if (!KEY.test(key) || !KEY.test(challenge) || !KEY.test(signature)) return false;
  const expected = crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(`${DOMAIN}/${challenge}/${payload}`).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

function signRequest(key, challenge, scope, operation, purpose, value) {
  if (![key, challenge, scope, value].every(item => typeof item === 'string' && KEY.test(item))) return null;
  const mac = crypto.createHmac('sha256', Buffer.from(key, 'hex'))
    .update([DOMAIN, 'request', challenge, scope, operation, purpose, value].join('/')).digest('hex');
  return [challenge, operation, purpose, value, mac].join(' ');
}

function signProducerRequest(key, challenge, scope, fields) {
  if (![key, challenge, scope].every(item => typeof item === 'string' && KEY.test(item))) return null;
  const mac = crypto.createHmac('sha256', Buffer.from(key, 'hex'))
    .update([DOMAIN, 'producer-request', challenge, scope, ...fields].join('/')).digest('hex');
  return [challenge, ...fields, mac].join(' ');
}

function signEpochRequest(key, challenge, scope, fields) {
  if (![key, challenge, scope, fields[1], fields[2]].every(item => typeof item === 'string' && KEY.test(item))) return null;
  const epoch = fields.length === 5 && ['epoch-claim', 'epoch-assert'].includes(fields[0]);
  const directoryIdentity = value => /^(0|[1-9][0-9]{0,19})(:[1-9][0-9]{0,19}){2}$/.test(value);
  const [checksum, ...identity] = String(fields[6]).split(':');
  const mutexRole = ['controller', 'registry', 'lease-preflight', 'lease-terminal', 'lease-record'].includes(fields[5]) && KEY.test(checksum);
  const mutex = mutexRole && fields.length === 7 && (fields[0] === 'mutex-read' && !identity.length
    || fields[0] === 'mutex-pin' && (!identity.length || directoryIdentity(identity.join(':'))));
  const move = mutexRole && !identity.length && fields.length === 11 && fields[0] === 'mutex-move'
    && fields.slice(7, 9).every(item => /^[A-Za-z0-9_-]{1,1700}$/.test(item))
    && ['publish', 'release', 'archive', 'lease-stash'].includes(fields[9]) && directoryIdentity(fields[10]);
  if (!(epoch || mutex || move) || !/^[1-9][0-9]*$/.test(fields[3]) || !/^[1-9][0-9]*$/.test(fields[4])) return null;
  const mac = crypto.createHmac('sha256', Buffer.from(key, 'hex'))
    .update([DOMAIN, 'epoch-request', challenge, scope, ...fields].join('/')).digest('hex');
  return [challenge, ...fields, mac].join(' ');
}

function locateVault() {
  const value = store('locate', '0'.repeat(64));
  if (typeof value?.directory !== 'string' || !path.isAbsolute(value.directory)) return null;
  return path.resolve(value.directory);
}

const AUTHENTICODE = String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
$file=[Console]::In.ReadToEnd()|ConvertFrom-Json
$signature=Get-AuthenticodeSignature -LiteralPath $file
if($signature.Status-ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName',$false)-cne 'OpenAI OpCo, LLC'){exit 1}
[Console]::Out.Write('verified')
`;

function verifyCodexExecutable(candidate) {
  const { key } = require('./forge-code-roots');
  function identity(file) {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || key(fs.realpathSync.native(file)) !== key(file)) return null;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }
  try {
    if (typeof candidate !== 'string' || !/^[A-Z]:\\/i.test(candidate)) return null;
    const file = fs.realpathSync.native(candidate);
    if (!/^[A-Z]:\\/i.test(file) || path.basename(file).toLowerCase() !== 'codex.exe') return null;
    const before = identity(file);
    if (!before) return null;
    const { exe, env } = trustedWindowsRuntime();
    const result = cp.spawnSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(AUTHENTICODE, 'utf16le').toString('base64')], {
      cwd: path.dirname(exe), env, input: JSON.stringify(file), encoding: 'utf8', windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 4096,
    });
    const unchanged = () => { try { return identity(file) === before; } catch { return false; } };
    return result.status === 0 && result.stdout === 'verified' && unchanged() ? Object.freeze({ file, unchanged }) : null;
  } catch { return null; }
}

module.exports = { store, locateVault, verifyCodexExecutable, authenticate, signRequest, signProducerRequest, signEpochRequest };

function inheritedStdio(count) {
  return Array.from({ length: count }, (_, fd) => {
    try { fs.fstatSync(fd); return fd; }
    catch (error) { if (error.code !== 'EBADF') throw error; return 'ignore'; }
  });
}

function closeInheritedStdio(stdio) {
  for (const fd of stdio) if (typeof fd === 'number') fs.closeSync(fd);
}

function nativeProxy() {
  const { RESERVED_EXIT } = require('./forge-process-tree');
  // The coordinator observes a real ChildProcess exit. The detached native
  // owner waits separately and reports the transport's code on a private FD.
  try {
    const stdio = inheritedStdio(6);
    const keeper = cp.spawn(process.execPath, [__filename, '--native-retainer'], {
      cwd: process.cwd(), env: process.env, detached: true, windowsHide: true, stdio: [...stdio, 'pipe'],
    });
    process.exitCode = RESERVED_EXIT;
    keeper.once('error', () => {});
    keeper.unref();
    const status = keeper.stdio[6];
    if (!status) return;
    let code = Buffer.alloc(0);
    status.on('data', bytes => {
      if (code.length + bytes.length > 4) { code = Buffer.alloc(5); status.destroy(); return; }
      code = Buffer.concat([code, bytes]);
    });
    status.once('error', () => {});
    status.once('end', () => { if (code.length === 4) process.exitCode = code.readInt32LE(); });
    closeInheritedStdio(stdio);
  } catch { process.exitCode = RESERVED_EXIT; }
}

function nativeRetainer() {
    const { POWERSHELL, SUPERVISOR_ARGS, RESERVED_EXIT } = require('./forge-process-tree');
    // Detached Windows PowerShell does not reliably run its bootstrap. The
    // detached Node owner keeps the ordinary PowerShell job and forwards the
    // exact transport/control handles inherited from the dispatch coordinator.
    const id = process.env.FORGE_RETAINED_CUSTODY_ID;
    const nonce = process.env.FORGE_RETAINED_CUSTODY_NONCE;
    const fixtureRoot = process.env.FORGE_RETAINED_CUSTODY_FIXTURE || null;
    const expectedDirectory = process.env.FORGE_RETAINED_CUSTODY_VAULT || null;
    delete process.env.FORGE_RETAINED_CUSTODY_ID;
    delete process.env.FORGE_RETAINED_CUSTODY_NONCE;
    delete process.env.FORGE_RETAINED_CUSTODY_FIXTURE;
    delete process.env.FORGE_RETAINED_CUSTODY_VAULT;
    const removeEnrollment = () => {
    fixtureDiagnostic(fixtureRoot, { stage: 'retainer-cleanup', id_valid: KEY.test(id), nonce_valid: /^[a-f0-9]{32}$/.test(nonce) });
      if (!KEY.test(id) || !/^[a-f0-9]{32}$/.test(nonce)) return;
      const registered = store('read', id, fixtureRoot, undefined, expectedDirectory);
      if (registered?.scope_sha256 === id && registered.nonce === nonce) store('remove', id, fixtureRoot, registered, expectedDirectory);
    };
    try {
    fixtureDiagnostic(fixtureRoot, { stage: 'retainer-start' });
      const stdio = inheritedStdio(7);
      const native = cp.spawn(POWERSHELL, SUPERVISOR_ARGS, { cwd: path.dirname(POWERSHELL), windowsHide: true,
        shell: false, env: process.env, stdio });
      native.once('error', () => { process.exitCode = RESERVED_EXIT; });
      native.once('close', code => {
        process.exitCode = code ?? RESERVED_EXIT;
        removeEnrollment();
      });
      // The native child owns these now. Retainer copies would hide EOF on the
      // transport's stdout/stderr and could leave its pipe open to the caller.
      closeInheritedStdio(stdio);
      for (const name of Object.keys(process.env)) if (name.startsWith('FORGE_PROCESS_TREE_')) delete process.env[name];
    } catch {
      process.exitCode = RESERVED_EXIT;
      removeEnrollment();
    }
}

if (require.main === module) {
  if (process.platform !== 'win32' || process.argv.length !== 3) process.exitCode = 1;
  else if (process.argv[2] === '--native-proxy') nativeProxy();
  else if (process.argv[2] === '--native-retainer') nativeRetainer();
  else process.exitCode = 1;
}
