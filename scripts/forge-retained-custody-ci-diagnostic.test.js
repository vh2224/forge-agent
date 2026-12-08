'use strict';

const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { store } = require('./forge-interrupted-sidecar-custody');
const { trustedWindowsRuntime } = require('./forge-native-boot-recovery');

const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-custody-vault-ci-')));
const id = crypto.randomBytes(32).toString('hex');
const directory = path.join(lab, 'ForgeInterruptedSidecar-v1');
const file = path.join(directory, id + '.dpapi');
let trusted;
try { trusted = trustedWindowsRuntime(); }
catch (error) {
  const code = /^native-boot-(system-runtime-unmeasured|source-runtime-overridden|system-runtime-link)$/.test(error.code)
    ? error.code : 'unknown';
  console.log(JSON.stringify({ stage: 'trusted-runtime', code, node: process.version,
    node_options_present: !!process.env.NODE_OPTIONS, node_path_present: !!process.env.NODE_PATH,
    exec_flags: process.execArgv.length }));
  process.exitCode = 1;
  return;
}
const rawSpawn = cp.spawnSync;
const observations = [];
cp.spawnSync = (command, args, options) => {
  const result = rawSpawn(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  const stderr = result.stderr || '';
  const stages = [...stderr.matchAll(/(?:^|[>\r\n])(reparse|owner|inheritance|empty-acl|acl|request|vault-location|missing|size|changed)(?=[<\r\n]|_x|$)/g)];
  const errorCode = ['ETIMEDOUT', 'ENOBUFS', 'ENOENT', 'EACCES', 'EPERM'].includes(result.error?.code) ? result.error.code : null;
  observations.push({ status: result.status, error: errorCode, stages: [...new Set(stages.map(match => match[1]))],
    cryptographic: /CryptographicException|ProtectedData|Key not valid/i.test(stderr),
    permission: /UnauthorizedAccessException|Access is denied/i.test(stderr),
    stderr_present: stderr.length > 0, stdout_bytes: Buffer.byteLength(result.stdout || '') });
  return result;
};
const marker = { scope_sha256: id, diagnostic: true };
let created, readback, retired;
try {
  created = store('create', id, lab, marker);
  if (created) readback = store('read', id, lab);
} finally {
  cp.spawnSync = rawSpawn;
}
const checks = [
  "$ErrorActionPreference='Stop'",
  '$p=[Console]::In.ReadToEnd()|ConvertFrom-Json',
  '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  'function State($target) {',
  '  if(-not(Test-Path -LiteralPath $target)){return @{present=$false}}',
  '  $acl=Get-Acl -LiteralPath $target',
  '  $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value',
  '  $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))',
  "  return @{present=$true;own=$owner-eq$sid;administrators_owner=$owner-eq'S-1-5-32-544';protected=$acl.AreAccessRulesProtected;",
  "    rule_count=$rules.Count;only_current_user_allow=@($rules|Where-Object {$_.IdentityReference.Value-ne$sid-or$_.AccessControlType-ne'Allow'}).Count-eq 0}",
  '}',
  '[Console]::Out.Write((@{directory=State $p.directory;file=State $p.file}|ConvertTo-Json -Compress))',
].join('\n');
const inventory = rawSpawn(trusted.exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(checks, 'utf16le').toString('base64')], {
  cwd: path.dirname(trusted.exe), env: trusted.env, input: JSON.stringify({ directory, file }),
  timeout: 7000, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
});
let metadata = null;
if (inventory.status === 0) {
  try { metadata = JSON.parse(inventory.stdout); } catch { /* invalid diagnostic output */ }
}
if (readback?.diagnostic === true) retired = store('remove', id, lab, marker);
console.log(JSON.stringify({ stage: 'current-user-vault', node: process.version, created: !!created,
  read: !!readback, retired: !!retired, observations, metadata }));
if (!created || !readback || !retired || !metadata?.file?.own || !metadata?.file?.protected
    || !metadata?.file?.only_current_user_allow) process.exitCode = 1;
else {
  fs.unlinkSync(path.join(lab, 'custody-fixture-diagnostic.jsonl'));
  fs.rmdirSync(directory);
  fs.rmdirSync(lab);
}
