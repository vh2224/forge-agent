#!/usr/bin/env node
'use strict';
// Foreground-compatible detached launch of a Forge node script.
//
// The Codex sidecar is dispatched with the Bash tool's run_in_background so
// that it outlives the 600 s foreground ceiling; its progress and terminal
// status are then read from the result-file heartbeat. A Claude Code session
// with CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 (the Native bridge's foreground
// proof) has no run_in_background. This launcher returns at once from a
// foreground Bash call, leaving a detached supervisor that runs the script,
// keeps its stdout/stderr in a log file and atomically records the exit status.
//
// forge-xllm.js uses launch() itself for --mode execute|plan when the variable
// is set, so the dispatch command in the procedures is the same in both modes.
//
// Usage:
//   node forge-detach.js --exit-file <new file> --log <file> -- <script.js> [args...]
// Prints one JSON line: {status:'launched', supervisor_pid, exit_file, log}.
// The exit file, written once when the script ends:
//   {schema_version:1, status:'exited'|'spawn-error', exit_code, signal, pid, ended_at}

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function usage(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function parse(argv) {
  const opts = { supervise: false };
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { i++; break; }
    if (arg === '--supervise') { opts.supervise = true; continue; }
    if (arg === '--exit-file' || arg === '--log') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) usage('detach-argument-missing');
      const key = arg === '--exit-file' ? 'exitFile' : 'log';
      if (opts[key] !== undefined) usage('detach-argument-duplicate');
      opts[key] = path.resolve(value);
      continue;
    }
    usage('detach-argument-unknown');
  }
  opts.command = argv.slice(i);
  if (!opts.exitFile || !opts.log) usage('detach-argument-missing');
  if (opts.exitFile === opts.log) usage('detach-files-conflict');
  if (!opts.command.length) usage('detach-command-missing');
  const script = path.resolve(opts.command[0]);
  if (!/\.(c|m)?js$/.test(script)) usage('detach-script-not-node');
  if (!fs.existsSync(script) || !fs.statSync(script).isFile()) usage('detach-script-missing');
  opts.command[0] = script;
  return opts;
}

function writeExit(file, record) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schema_version: 1, ...record, ended_at: new Date().toISOString() }) + '\n');
  fs.renameSync(tmp, file);
}

function supervise(opts) {
  const fd = fs.openSync(opts.log, 'a');
  let done = false;
  const finish = record => { if (done) return; done = true; writeExit(opts.exitFile, record); };
  const child = spawn(process.execPath, opts.command, {
    cwd: process.cwd(), env: process.env, stdio: ['ignore', fd, fd], windowsHide: true,
  });
  child.on('error', error => finish({ status: 'spawn-error', exit_code: null, signal: null, pid: child.pid ?? null, error: String(error.code || 'spawn-error') }));
  child.on('exit', (code, signal) => finish({ status: 'exited', exit_code: code, signal: signal || null, pid: child.pid }));
}

function launch(opts, { env = process.env } = {}) {
  if (fs.existsSync(opts.exitFile)) usage('detach-exit-file-exists');
  fs.mkdirSync(path.dirname(opts.exitFile), { recursive: true });
  fs.mkdirSync(path.dirname(opts.log), { recursive: true });
  fs.closeSync(fs.openSync(opts.log, 'a'));
  const supervisor = spawn(process.execPath,
    [__filename, '--supervise', '--exit-file', opts.exitFile, '--log', opts.log, '--', ...opts.command],
    { cwd: process.cwd(), env, detached: true, stdio: 'ignore', windowsHide: true });
  supervisor.unref();
  return { status: 'launched', supervisor_pid: supervisor.pid, exit_file: opts.exitFile, log: opts.log };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parse(argv);
    if (opts.supervise) return supervise(opts);
    process.stdout.write(JSON.stringify(launch(opts)) + '\n');
  } catch (error) {
    const code = typeof error.code === 'string' && /^[a-z0-9-]{1,80}$/.test(error.code) ? error.code : 'detach-failed';
    process.stdout.write(JSON.stringify({ status: 'refused', reason_code: code }) + '\n');
    process.exitCode = 2;
  }
}

if (require.main === module) main();
module.exports = { parse, launch };
