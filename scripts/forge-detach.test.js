'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LAUNCHER = path.join(__dirname, 'forge-detach.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-detach-test-'));
const run = args => {
  const r = spawnSync(process.execPath, [LAUNCHER, ...args], { encoding: 'utf8', timeout: 30000 });
  return { code: r.status, out: JSON.parse(r.stdout.trim().split('\n').pop()) };
};
const waitFor = async (file, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')); await new Promise(r => setTimeout(r, 50)); }
  throw new Error('exit file never written: ' + file);
};

(async () => {
  try {
    const script = path.join(root, 'child.js');
    fs.writeFileSync(script, "const ms=+process.argv[2];console.log('out',process.argv[3]);console.error('err');setTimeout(()=>process.exit(+process.argv[4]),ms);");

    // Returns before the child finishes, then records the exit status and output.
    const exitFile = path.join(root, 'a.exit.json'), log = path.join(root, 'a.log');
    const started = Date.now();
    const a = run(['--exit-file', exitFile, '--log', log, '--', script, '1500', 'hello world', '3']);
    assert.equal(a.code, 0); assert.equal(a.out.status, 'launched'); assert.ok(Number.isInteger(a.out.supervisor_pid));
    assert.ok(Date.now() - started < 1500 || !fs.existsSync(exitFile), 'the launcher returns without waiting for the script');
    const rec = await waitFor(exitFile);
    assert.equal(rec.status, 'exited'); assert.equal(rec.exit_code, 3); assert.equal(rec.schema_version, 1);
    const text = fs.readFileSync(log, 'utf8');
    assert.ok(text.includes('out hello world') && text.includes('err'), 'stdout and stderr are kept in the log');
    console.log('PASS detached launch returns at once and records exit status and output');

    // A stale exit file is never reused.
    assert.deepEqual(run(['--exit-file', exitFile, '--log', log, '--', script, '1', 'x', '0']).out, { status: 'refused', reason_code: 'detach-exit-file-exists' });
    // Argument validation.
    const cases = [
      [[], 'detach-argument-missing'],
      [['--exit-file', path.join(root, 'b'), '--', script], 'detach-argument-missing'],
      [['--exit-file', path.join(root, 'b'), '--log', path.join(root, 'b'), '--', script], 'detach-files-conflict'],
      [['--exit-file', path.join(root, 'b'), '--log', path.join(root, 'c')], 'detach-command-missing'],
      [['--exit-file', path.join(root, 'b'), '--log', path.join(root, 'c'), '--', path.join(root, 'nope.js')], 'detach-script-missing'],
      [['--exit-file', path.join(root, 'b'), '--log', path.join(root, 'c'), '--', 'bash'], 'detach-script-not-node'],
      [['--bogus'], 'detach-argument-unknown'],
      [['--log', 'x', '--log', 'y'], 'detach-argument-duplicate'],
    ];
    for (const [args, reason] of cases) {
      const r = run(args); assert.equal(r.code, 2, reason); assert.deepEqual(r.out, { status: 'refused', reason_code: reason });
    }
    assert.equal(fs.existsSync(path.join(root, 'b')), false, 'a refusal launches nothing');
    console.log('PASS refuses stale exit files, non-node commands and malformed arguments');

    // forge-xllm.js detaches itself for execute/plan only when background tasks are disabled.
    const XLLM = path.join(__dirname, 'forge-xllm.js');
    const xllm = (resultFile, env) => spawnSync(process.execPath, [XLLM, '--mode', 'plan', '--host-runtime', 'claude', '--sidecar-declared',
      '--plan-context', path.join(root, 'missing-plan-context.md'), '--result-file', resultFile, '--timeout', '30'],
      { cwd: root, encoding: 'utf8', timeout: 60000, env: { ...process.env, FORGE_XLLM_DETACHED: '', ...env } });
    const detachedResult = path.join(root, 'x.result.json');
    const t0 = Date.now(), on = xllm(detachedResult, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' });
    assert.equal(on.status, 0, on.stderr); assert.equal(on.stdout, '', 'the result-file stays the only protocol channel');
    assert.match(on.stderr, /forge-xllm: detached \(background tasks disabled\)/);
    const xrec = await waitFor(detachedResult + '.exit.json', 60000);
    assert.equal(xrec.status, 'exited'); assert.notEqual(xrec.exit_code, null);
    assert.ok(fs.existsSync(detachedResult + '.log'), 'the detached adapter output is kept');
    assert.ok(Date.now() - t0 < 60000);
    // The detached child does not detach again (it records its own exit), and without the variable nothing changes.
    for (const value of [undefined, '0', 'true']) {
      const plain = path.join(root, `plain-${value}.result.json`), off = xllm(plain, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: value });
      assert.doesNotMatch(off.stderr, /detached/, String(value)); assert.equal(fs.existsSync(plain + '.exit.json'), false, String(value));
    }
    const nested = path.join(root, 'nested.result.json'), inner = xllm(nested, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', FORGE_XLLM_DETACHED: '1' });
    assert.doesNotMatch(inner.stderr, /detached/); assert.equal(fs.existsSync(nested + '.exit.json'), false);
    console.log('PASS forge-xllm execute/plan detach only with background tasks disabled, once, keeping the result-file channel');
    console.log('forge-detach: ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
