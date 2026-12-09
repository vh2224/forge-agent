'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const COMMITTED_ENV = Object.freeze(['PATH', 'HOME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ComSpec', 'PATHEXT', 'APPDATA', 'USERPROFILE',
  'FORGE_ACCOUNT', 'ANTHROPIC_AUTH_TOKEN', 'SystemRoot', 'SystemDrive', 'WINDIR', 'TMPDIR']);
const LAUNCHER_ENV = Object.freeze([...COMMITTED_ENV, 'LOCALAPPDATA', 'TEMP', 'TMP']);

function sha256(value) { return createHash('sha256').update(value).digest('hex'); }

function commitment(env, nonce) {
  return sha256(JSON.stringify([nonce, COMMITTED_ENV.map(name => env[name] ?? null)]));
}

function executableIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()) return null;
  return [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].join(':');
}

function samePath(left, right) { return typeof left === 'string' && left.toLowerCase() === right.toLowerCase(); }

function runtimeEnvironment(env, launcherHome, packagePath, localAppData) {
  const [bootstrap, bundled, ...pathEntries] = (env.PATH || '').split(path.delimiter);
  if (!bootstrap || !/^codex-arg0[a-z0-9]+$/i.test(path.basename(bootstrap)) ||
      !samePath(path.dirname(bootstrap), path.join(launcherHome, 'tmp', 'arg0-windows')) ||
      !samePath(bundled, packagePath)) return null;

  // MXC creates these distinct, virtualized paths on each launch. They cannot
  // be predicted byte-for-byte, while their shape and relationship are fixed.
  const isolated = env.LOCALAPPDATA;
  if (!isolated || path.basename(isolated) !== 'AC') return null;
  const packageDir = path.dirname(isolated);
  if (!/^sandbox\.\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/i.test(path.basename(packageDir)) ||
      !samePath(path.dirname(packageDir), path.join(localAppData, 'Packages')) ||
      !samePath(env.TEMP, path.join(isolated, 'Temp')) || !samePath(env.TMP, path.join(isolated, 'Temp'))) return null;
  return Object.assign({}, Object.fromEntries(COMMITTED_ENV.map(name => [name, env[name]])), {
    PATH: pathEntries.length ? pathEntries.join(path.delimiter) : undefined,
  });
}

function refuseCommitment() {
  process.stderr.write('claude-sandbox-launch-commitment-unverified\n');
  return 195;
}

function main() {
  const [nonce, expectedEnv, expectedImage, launcherHome, packagePath, localAppData, command, ...args] = process.argv.slice(2);
  const comparer = /^[a-f0-9]{64}$/;
  if (!/^[a-f0-9]{24}$/.test(nonce || '') || !comparer.test(expectedEnv || '') || !comparer.test(expectedImage || '') ||
      ![launcherHome, packagePath, localAppData, command].every(candidate => path.isAbsolute(candidate || '')) ||
      process.env.CODEX_HOME !== undefined || process.platform !== 'win32') return refuseCommitment();
  const observedEnv = runtimeEnvironment(process.env, launcherHome, packagePath, localAppData);
  if (!observedEnv || !timingSafeEqual(Buffer.from(expectedEnv, 'hex'), Buffer.from(commitment(observedEnv, nonce), 'hex'))) {
    return refuseCommitment();
  }
  try {
    const image = executableIdentity(command);
    if (!image || sha256(image) !== expectedImage) return refuseCommitment();
  } catch { return refuseCommitment(); }
  const child = spawnSync(command, args, { cwd: process.cwd(), env: process.env,
    stdio: 'inherit', shell: false, windowsHide: true });
  return Number.isSafeInteger(child.status) ? child.status : 196;
}

if (require.main === module) process.exitCode = main();

module.exports = { COMMITTED_ENV, LAUNCHER_ENV, commitment, executableIdentity };
