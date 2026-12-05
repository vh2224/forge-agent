#!/usr/bin/env node
// forge-runs.test.js — contract test suite for forge-runs.js
// Covers the ENOGSD guard added to close the fourth `.gsd/` manufacturer:
//   - ensureRunsDir (strict writer, exercised via add()) refuses to create
//     .gsd/ when it is absent.
//   - refreshLegacyAlias (best-effort writer) silently no-ops without .gsd/,
//     never throws, never manufactures .gsd/.
//   - CLI surfaces a readable one-line error (no stack trace) and exits 1.
//   - --migrate-legacy on an uninitialised dir still exits 0 with
//     {migrated:false} and creates nothing.
// Run: node scripts/forge-runs.test.js  (exits 0 = all pass, 1 = any fail)

'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const runs = require('./forge-runs.js');

if (process.argv.includes('--interrupted-claim-resume-fixture')) {
  runInterruptedClaimResumeCases();
  process.exit(0);
}

if (process.argv.includes('--unbound-adoption-fixture')) {
  runUnboundAdoptionCases();
  process.exit(0);
}

// ── Harness ───────────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function assertEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg || 'mismatch'}\n     expected: ${e}\n     actual:   ${a}`);
}

function withSandbox(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-runs-test-'));
  try { fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const CLI = path.join(__dirname, 'forge-runs.js');

console.log('\n=== forge-runs.js — contract test suite ===\n');

// ── ENOGSD: strict writer (ensureRunsDir via add()) ─────────────────────────

test('add() on clean tmpdir (no .gsd/) throws ENOGSD and manufactures nothing', () => {
  withSandbox(dir => {
    let threw = null;
    try {
      runs.add(dir, { id: 'M001', kind: 'milestone', session_id: 'sess-1' });
    } catch (e) {
      threw = e;
    }
    assert(threw, 'expected add() to throw');
    assertEq(threw.code, 'ENOGSD', 'error.code');
    assert(/forge-runs:.*has no \.gsd\//.test(threw.message), 'message mentions missing .gsd/');
    assert(!fs.existsSync(path.join(dir, '.gsd')), '.gsd/ must NOT be manufactured');
  });
});

test('add() against a tmpdir WITH .gsd/ succeeds and creates .gsd/forge/runs/', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const rec = runs.add(dir, { id: 'M002', kind: 'milestone', session_id: 'sess-2' });
    assertEq(rec.id, 'M002', 'record.id');
    assert(fs.existsSync(runs.runsDir(dir)), '.gsd/forge/runs/ created');
    assert(fs.existsSync(runs.runFile(dir, 'M002')), 'run record file written');
  });
});

// ── Best-effort writer (refreshLegacyAlias) ─────────────────────────────────

test('refreshLegacyAlias() without .gsd/ silently no-ops: no throw, no .gsd/ created', () => {
  withSandbox(dir => {
    let threw = null;
    try {
      runs.refreshLegacyAlias(dir);
    } catch (e) {
      threw = e;
    }
    assertEq(threw, null, 'refreshLegacyAlias must never throw');
    assert(!fs.existsSync(path.join(dir, '.gsd')), '.gsd/ must NOT be manufactured');
  });
});

test('refreshLegacyAlias() with .gsd/ present still writes auto-mode.json mirror', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    runs.refreshLegacyAlias(dir);
    const aliasPath = path.join(dir, '.gsd', 'forge', 'auto-mode.json');
    assert(fs.existsSync(aliasPath), 'alias file written when .gsd/ exists');
    const mirror = JSON.parse(fs.readFileSync(aliasPath, 'utf8'));
    assertEq(mirror.active, false, 'no active runs → active:false');
  });
});

// ── CLI ───────────────────────────────────────────────────────────────────────

test('CLI --add without .gsd/ prints readable error (no stack trace) and exits 1', () => {
  withSandbox(dir => {
    const res = spawnSync(process.execPath, [
      CLI, '--add', '--id', 'M003', '--kind', 'milestone', '--session', 'sess-3', '--cwd', dir,
    ], { encoding: 'utf8' });
    assertEq(res.status, 1, 'exit code');
    assert(/forge-runs error:.*\/forge-init/.test(res.stderr), `stderr mentions /forge-init: ${res.stderr}`);
    assert(!/at Object|at Module|\.js:\d+:\d+/.test(res.stderr), `stderr has no stack trace: ${res.stderr}`);
    assert(!fs.existsSync(path.join(dir, '.gsd')), '.gsd/ must NOT be manufactured');
  });
});

test('CLI --migrate-legacy on an uninitialised dir exits 0 with migrated:false, creates nothing', () => {
  withSandbox(dir => {
    const res = spawnSync(process.execPath, [
      CLI, '--migrate-legacy', '--cwd', dir,
    ], { encoding: 'utf8' });
    assertEq(res.status, 0, 'exit code');
    const parsed = JSON.parse(res.stdout);
    assertEq(parsed.migrated, false, 'migrated:false');
    assertEq(parsed.reason, 'no STATE.md', 'reason');
    assert(!fs.existsSync(path.join(dir, '.gsd')), '.gsd/ must NOT be manufactured');
  });
});

test('CLI --add succeeds against an initialised dir', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const res = spawnSync(process.execPath, [
      CLI, '--add', '--id', 'M004', '--kind', 'milestone', '--session', 'sess-4', '--cwd', dir,
    ], { encoding: 'utf8' });
    assertEq(res.status, 0, 'exit code');
    const parsed = JSON.parse(res.stdout);
    assertEq(parsed.id, 'M004', 'record.id');
  });
});

// ── Address fields: branch / root / project (S06/T03) ───────────────────────
//
// These three are ADDITIVE. The proof that matters is not that they can be
// written — it is that the records written before they existed still load.
// At the time of writing there were 7 such records live on disk, none of them
// carrying any of the three, and none of them is migrated.

/** A record in the exact pre-T03 shape: no branch, no root, no project. */
function writeLegacyRecord(dir, id) {
  const file = path.join(dir, '.gsd', 'forge', 'runs', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    kind: 'milestone',
    id,
    session_id: 'sess-legacy',
    active: true,
    started_at: 1785327373325,
    last_heartbeat: 1785338419005,
    worker: null,
    worker_started: null,
    isolation_mode: 'branch',
    milestone_dir: `.gsd/milestones/${id}/`,
    cwd: dir,
    account: 'lookchina',
    worktrees: [],
    attached_to: null,
  }, null, 2), 'utf8');
  return file;
}

test('legacy record (written before the address fields existed) loads — no migration, no throw', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const file = writeLegacyRecord(dir, 'M-legacy');
    const before = fs.readFileSync(file);
    // Guard the KEY, not the value: `"isolation_mode": "branch"` contains the
    // string `"branch"`, so a value-matching regex would pass vacuously here.
    assert(!/"branch"\s*:/.test(before.toString('utf8')), 'fixture is genuinely pre-T03');

    const rec = runs.get(dir, 'M-legacy');
    assert(rec, 'legacy record must load');
    assertEq(rec.id, 'M-legacy', 'id survives');
    assert(fs.readFileSync(file).equals(before), 'reading must NOT rewrite the record (no migration)');
  });
});

test('missing address fields read back as null — never undefined leaking through JSON', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    writeLegacyRecord(dir, 'M-legacy');
    const rec = runs.get(dir, 'M-legacy');

    assertEq(rec.branch, null, 'branch');
    assertEq(rec.root, null, 'root');
    assertEq(rec.project, null, 'project');

    // The distinction this makes: `undefined` vanishes through stringify, so a
    // consumer would see no key at all and could not tell "no value" from
    // "field does not exist".
    const json = JSON.stringify(rec);
    assert(/"branch":null/.test(json), `branch present as null: ${json}`);
    assert(/"root":null/.test(json), 'root present as null');
    assert(/"project":null/.test(json), 'project present as null');
  });
});

test('listAll() applies the same null defaults as get()', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    writeLegacyRecord(dir, 'M-legacy-a');
    writeLegacyRecord(dir, 'M-legacy-b');
    const all = runs.listAll(dir);
    assertEq(all.length, 2, 'both records listed');
    for (const r of all) {
      assertEq(r.branch, null, `${r.id} branch`);
      assertEq(r.root, null, `${r.id} root`);
      assertEq(r.project, null, `${r.id} project`);
    }
  });
});

test('round-trip: add() with branch/root/project → get() returns the same values', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    runs.add(dir, {
      id: 'M-addr', kind: 'milestone', session_id: 'sess-addr',
      branch: 'forge/M-addr', root: '~/Development', project: '/abs/project',
    });
    const rec = runs.get(dir, 'M-addr');
    assertEq(rec.branch, 'forge/M-addr', 'branch round-trips');
    assertEq(rec.root, '~/Development', 'root round-trips');
    assertEq(rec.project, '/abs/project', 'project round-trips');
  });
});

test('add() without address fields writes explicit nulls (default, not absence)', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const rec = runs.add(dir, { id: 'M-plain', kind: 'milestone', session_id: 'sess-plain' });
    assertEq(rec.branch, null, 'branch default');
    assertEq(rec.root, null, 'root default');
    assertEq(rec.project, null, 'project default');
    const onDisk = JSON.parse(fs.readFileSync(runs.runFile(dir, 'M-plain'), 'utf8'));
    assertEq(onDisk.branch, null, 'null is persisted, not omitted');
  });
});

test('two runs on the SAME project in different branches are distinguishable by address', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const a = runs.add(dir, { id: 'M-a', kind: 'milestone', session_id: 's-a', branch: 'forge/M-a', cwd: dir });
    const b = runs.add(dir, { id: 'M-b', kind: 'milestone', session_id: 's-b', branch: 'forge/M-b', cwd: dir });
    // The gap this closes: before `branch`, these two differed in NOTHING but
    // their filename — identical cwd, identical everything addressable.
    assertEq(a.cwd, b.cwd, 'same project: cwd is byte-identical (the original problem)');
    assert(a.branch !== b.branch, 'branch is what now tells them apart');
  });
});

test('update() with branch:"" (shared-mode resume interpolation) reads back as null, not ""', () => {
  // S06/T04 review R3. shared-mode resume in forge-auto/SKILL.md interpolates
  // `"branch":"$RUN_BRANCH"` directly into the --update JSON patch; when
  // $RUN_BRANCH is empty (shared isolation owns no branch) that writes the
  // literal string `""`, bypassing add()'s `|| null` normalization (update()
  // is a bare Object.assign with none of its own). Swift's `String?` decodes
  // `""` as `.some("")`, not `.none` — an `== nil` branch check downstream
  // would misclassify a shared-mode run as having a branch. The fix is on
  // READ (withAddressDefaults), so it must hold regardless of which write
  // path produced the empty string.
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    runs.add(dir, { id: 'M-empty-branch', kind: 'milestone', session_id: 's1', branch: 'forge/M-empty-branch', cwd: dir });
    runs.update(dir, 'M-empty-branch', { branch: '' });

    // Prove the empty string really does land on disk (the bug's precondition) —
    // if this assertion ever fails, the test above is vacuous.
    const onDiskRaw = JSON.parse(fs.readFileSync(path.join(dir, '.gsd', 'forge', 'runs', 'M-empty-branch.json'), 'utf8'));
    assertEq(onDiskRaw.branch, '', 'precondition: "" really is what update() persists verbatim');

    const rec = runs.get(dir, 'M-empty-branch');
    assertEq(rec.branch, null, 'get() must normalize "" to null, not echo it back');

    const listed = runs.listAll(dir).find(r => r.id === 'M-empty-branch');
    assertEq(listed.branch, null, 'listAll() must apply the same normalization as get()');
  });
});

test('unknown keys on a record survive a read (forward-compat)', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const file = writeLegacyRecord(dir, 'M-future');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.some_field_from_a_newer_forge = { nested: true };
    fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');

    const rec = runs.get(dir, 'M-future');
    assertEq(rec.some_field_from_a_newer_forge, { nested: true }, 'unknown key preserved');
    assertEq(rec.branch, null, 'and the defaults still applied');
  });
});

test('CLI --add accepts --branch/--root/--project and records them verbatim', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const res = spawnSync(process.execPath, [
      CLI, '--add', '--id', 'M-cli', '--kind', 'milestone', '--session', 'sess-cli',
      '--branch', 'forge/M-cli', '--root', '~/Development', '--project', '/abs/proj',
      '--cwd', dir,
    ], { encoding: 'utf8' });
    assertEq(res.status, 0, `exit code: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assertEq(parsed.branch, 'forge/M-cli', 'branch');
    assertEq(parsed.root, '~/Development', 'root');
    assertEq(parsed.project, '/abs/proj', 'project');
  });
});

test('CLI --add with a valueless --branch records null, not the boolean true', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const res = spawnSync(process.execPath, [
      CLI, '--add', '--id', 'M-bool', '--kind', 'milestone', '--session', 'sess-bool',
      '--branch', '--cwd', dir,
    ], { encoding: 'utf8' });
    assertEq(res.status, 0, `exit code: ${res.stderr}`);
    assertEq(JSON.parse(res.stdout).branch, null, 'a flag with no value is not a branch name');
  });
});

// ── updateWith (S05/review R1): the read happens inside the lock ──────────────
test('updateWith applies the mutator patch and reports updated: true', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    runs.add(dir, { id: 'M-uw1', kind: 'milestone', session_id: 's' });
    const r = runs.updateWith(dir, 'M-uw1', (cur) => {
      assertEq(cur.id, 'M-uw1', 'the mutator sees the CURRENT record, read inside the lock');
      return { branch: 'forge/M-uw1' };
    });
    assertEq(r.updated, true, 'a patch means a write');
    assertEq(r.record.branch, 'forge/M-uw1', 'the returned record carries the patch');
    assertEq(runs.get(dir, 'M-uw1').branch, 'forge/M-uw1', 'and it is persisted');
  });
});

test('updateWith ABORTS on null/undefined — nothing written, and it is not an error', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    runs.add(dir, { id: 'M-uw2', kind: 'milestone', session_id: 's', branch: 'antes' });
    const file = path.join(dir, '.gsd', 'forge', 'runs', 'M-uw2.json');
    const before = fs.readFileSync(file, 'utf8');
    const r = runs.updateWith(dir, 'M-uw2', () => null);
    assertEq(r.updated, false, 'abort is a first-class outcome, never a throw');
    assertEq(r.record.branch, 'antes', 'the current record comes back untouched');
    assertEq(fs.readFileSync(file, 'utf8'), before, 'an abort must not touch the file');
    assertEq(runs.updateWith(dir, 'M-uw2', () => undefined).updated, false, 'undefined aborts too');
  });
});

test('updateWith refuses a non-function mutator and a missing run, by name', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    let threw = null;
    try { runs.updateWith(dir, 'M-uw3', { branch: 'x' }); } catch (e) { threw = e.message; }
    assert(threw && /mutator must be a function/.test(threw), `mutator inválido deve ser nomeado: ${threw}`);
    threw = null;
    try { runs.updateWith(dir, 'M-nao-existe', () => ({})); } catch (e) { threw = e.message; }
    assert(threw && /not found/.test(threw), `run ausente deve ser nomeada: ${threw}`);
  });
});

// ── --heartbeat: one-spawn worker stamp (2026-08-24 turn consolidation) ───────
//
// The skills used to burn a `node -e Date.now()` spawn + an --update spawn
// (plus cat+echo on the legacy path) around every dispatch. Date.now and the
// legacy fallback live in the CLI now; these cases pin the three modes.

test('--heartbeat --run sets worker/slice/started and --clear nulls them (heartbeat kept)', () => {
  withSandbox((dir) => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    spawnSync(process.execPath, [CLI, '--add', '--id', 'M-hb', '--kind', 'milestone', '--session', 's1', '--cwd', dir], { encoding: 'utf8' });
    const set = spawnSync(process.execPath, [CLI, '--heartbeat', '--run', 'M-hb', '--worker', 'execute-task/T01', '--worker-slice', 'S01', '--cwd', dir], { encoding: 'utf8' });
    const afterSet = JSON.parse(set.stdout);
    if (set.status !== 0) throw new Error(`set exited ${set.status}: ${set.stderr}`);
    if (afterSet.worker !== 'execute-task/T01' || afterSet.worker_slice !== 'S01') throw new Error(`set wrote ${afterSet.worker}/${afterSet.worker_slice}`);
    if (typeof afterSet.worker_started !== 'number' || typeof afterSet.last_heartbeat !== 'number') throw new Error('timestamps are stamped by the CLI, not the shell');
    const clear = spawnSync(process.execPath, [CLI, '--heartbeat', '--run', 'M-hb', '--clear', '--cwd', dir], { encoding: 'utf8' });
    const afterClear = JSON.parse(clear.stdout);
    if (afterClear.worker !== null || afterClear.worker_slice !== null || afterClear.worker_started !== null) throw new Error('clear must null the worker axis');
    if (typeof afterClear.last_heartbeat !== 'number' || afterClear.active !== true) throw new Error('clear keeps the run alive and bumped');
  });
});

test('--heartbeat without --run takes the legacy auto-mode.json path (started_at preserved)', () => {
  withSandbox((dir) => {
    fs.mkdirSync(path.join(dir, '.gsd', 'forge'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gsd', 'forge', 'auto-mode-started.txt'), '1700000000000\n');
    const r = spawnSync(process.execPath, [CLI, '--heartbeat', '--worker', 'task/T-x', '--cwd', dir], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`legacy set exited ${r.status}: ${r.stderr}`);
    const legacy = JSON.parse(fs.readFileSync(path.join(dir, '.gsd', 'forge', 'auto-mode.json'), 'utf8'));
    if (legacy.worker !== 'task/T-x' || legacy.active !== true) throw new Error(`legacy wrote ${JSON.stringify(legacy)}`);
    if (legacy.started_at !== 1700000000000) throw new Error('started_at must come from auto-mode-started.txt, never re-minted');
  });
});

test('--heartbeat without --worker and without --clear is a loud error, never a silent stamp', () => {
  withSandbox((dir) => {
    fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true });
    const r = spawnSync(process.execPath, [CLI, '--heartbeat', '--cwd', dir], { encoding: 'utf8' });
    if (r.status === 0) throw new Error('expected non-zero exit');
    if (!/--worker|--clear/.test(r.stderr)) throw new Error(`stderr must name the missing flag: ${r.stderr}`);
  });
});

test('registry fence protects different run writers and permits only its live opaque scope', () => {
  withSandbox(dir => {
    fs.mkdirSync(path.join(dir, '.gsd'));
    runs.add(dir, { id: 'M001', kind: 'milestone', session_id: 'fence' });
    runs.add(dir, { id: 'M002', kind: 'milestone', session_id: 'other' });
    const before = fs.readFileSync(runs.runFile(dir, 'M002'));
    let expired;
    runs.withRegistryFence(dir, guard => {
      expired = guard;
      for (const write of [() => runs.add(dir, { id: 'M003', kind: 'milestone', session_id: 'new' }),
        () => runs.update(dir, 'M002', { active: false }), () => runs.updateWith(dir, 'M002', () => ({ active: false })),
        () => runs.remove(dir, 'M002'), () => runs.update(dir, 'M002', {}, {})]) {
        let error; try { write(); } catch (e) { error = e; }
        assertEq(error && error.code, 'EOWNERSHIPBUSY');
      }
      assert(fs.readFileSync(runs.runFile(dir, 'M002')).equals(before));
      const child = spawnSync(process.execPath, ['-e', 'try { require(process.argv[1]).update(process.argv[2], "M002", {active:false}); process.exitCode=9; } catch(e) { console.log(e.code); }', require.resolve('./forge-runs'), dir],
        { encoding: 'utf8', timeout: 10000, windowsHide: true });
      assertEq(child.status, 0, child.stderr); assert(/LOCK_BUSY/.test(child.stdout), child.stdout);
      assert(fs.readFileSync(runs.runFile(dir, 'M002')).equals(before));
      assertEq(runs.updateWith(dir, 'M001', () => ({ active: false }), guard).updated, true);
    });
    runs.withRegistryFence(dir, () => {
      let error; try { runs.update(dir, 'M002', {}, expired); } catch (e) { error = e; }
      assertEq(error && error.code, 'EOWNERSHIPBUSY', 'expired tokens do not enter a later fence');
    });
    assertEq(runs.update(dir, 'M002', { active: false }).active, false, 'writers resume after release');
  });
});

test('bounded ownership census rejects count size type and swaps before payload I/O', () => {
  withSandbox(dir => {
    const registry = runs.runsDir(dir); fs.mkdirSync(registry, { recursive: true });
    const first = path.join(registry, 'M001.json'), second = path.join(registry, 'M002.json');
    const good = JSON.stringify({ id: 'M001', worktrees: [] });
    fs.writeFileSync(first, good);
    assertEq(runs.boundedCensus(dir, { maxRuns: 1, maxBytes: 128 }).parsed.length, 1);
    const rejectWithoutPayload = mutate => {
      mutate(); let touched = 0;
      const read = fs.readFileSync, open = fs.openSync;
      const matches = p => typeof p === 'string' && path.dirname(path.resolve(p)) === path.resolve(registry);
      fs.readFileSync = function (p) { if (matches(p)) touched++; return read.apply(this, arguments); };
      fs.openSync = function (p) { if (matches(p)) touched++; return open.apply(this, arguments); };
      let result; try { result = runs.boundedCensus(dir, { maxRuns: 1, maxBytes: 128 }); }
      finally { fs.readFileSync = read; fs.openSync = open; }
      assertEq(result.parsed, []); assert(result.unparseable.length > 0); assertEq(touched, 0);
      if (fs.existsSync(second)) fs.rmSync(second, { recursive: true, force: true });
      if (fs.existsSync(first)) fs.rmSync(first, { recursive: true, force: true }); fs.writeFileSync(first, good);
    };
    rejectWithoutPayload(() => fs.writeFileSync(second, '{}'));
    rejectWithoutPayload(() => fs.writeFileSync(first, Buffer.alloc(129, 0x78)));
    rejectWithoutPayload(() => { fs.unlinkSync(first); fs.mkdirSync(first); });
    // Swap the real file to a directory after the metadata pass, before the stable reader opens it.
    const native = fs.realpathSync.native, open = fs.openSync; let swapped = 0, opens = 0;
    fs.realpathSync.native = function (p) { const result = native.apply(this, arguments); if (p === first && !swapped++) { fs.unlinkSync(first); fs.mkdirSync(first); } return result; };
    fs.openSync = function (p) { if (p === first) opens++; return open.apply(this, arguments); };
    let result;
    try { result = runs.boundedCensus(dir, { maxRuns: 1, maxBytes: 128 }); }
    finally { fs.realpathSync.native = native; fs.openSync = open; }
    assertEq(result.parsed, []); assert(result.unparseable.length > 0); assertEq(opens, 0); assertEq(swapped, 1);
    fs.rmdirSync(first); fs.writeFileSync(first, good);
    assertEq(runs.listAllDetailed(dir, { maxRuns: 1, maxBytes: 128 }).parsed[0].id, 'M001');
    console.log('ok - ownership registry census rejects unsafe input before reading payload');
  });
});

function runUnboundAdoptionCases() {
  const assert = require('assert/strict');
  const crypto = require('crypto');
  const controller = require('./forge-unit-controller');
  const state = require('./forge-state');
  const base = fs.realpathSync.native(os.tmpdir());
  const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'forge-unbound-adoption-')));
  const id = 'M-20260801000000-unbound-adoption', session = 'fixture-codex-thread-unbound';
  const savedEnv = { thread: process.env.CODEX_THREAD_ID, session: process.env.CODEX_SESSION_ID };
  const sha = value => crypto.createHash('sha256').update(value).digest('hex');
  const options = { prefsReader: () => ({ ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } }) };
  const request = (extra = {}) => ({ milestone: id, unit: 'execute-task/T01', host_runtime: 'codex', owner_token: 'unbound-owner',
    session: 'not-used-to-authorize-heartbeat', ...extra });
  let serial = 0;

  function identity(value = session) {
    delete process.env.CODEX_THREAD_ID; delete process.env.CODEX_SESSION_ID;
    if (value) process.env.CODEX_THREAD_ID = value;
  }
  // A milestone at a canonical completed boundary whose record then loses every
  // binding field, exactly the shape `--add` without --observed-owner writes.
  function unboundFixture(label, recordSession = 'prior-ended-' + label, extra = {}, complete = true) {
    const cwd = path.join(lab, 'owner-' + (++serial)); fs.mkdirSync(path.join(cwd, '.gsd', 'milestones', id), { recursive: true });
    state.write(cwd, { milestone: id, kind: 'milestone', phase: 'execute-task', active_slice: 'S01', active_task: 'T01', next_action: 'execute', auto_mode: 'on' });
    runs.add(cwd, { id, kind: 'milestone', session_id: session, host_runtime: 'codex', owner_session_source: 'CODEX_THREAD_ID', started_at: 1000, last_heartbeat: 1000 });
    const begin = controller.begin(cwd, request({ idempotency_key: label + '-begin' }), options);
    assert.equal(begin.ok, true, label + ' begin');
    if (complete) {
      const done = controller.complete(cwd, request({ owner_token: begin.owner_token, generation: begin.generation,
        idempotency_key: label + '-complete', result: { status: 'succeeded', output: { files: [] } } }), options);
      assert.equal(done.ok, true, label + ' complete');
    }
    const file = runs.runFile(cwd, id), row = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete row.host_runtime; delete row.owner_session_source;
    Object.assign(row, { session_id: recordSession, active: false, touched: ['src/kept.js'] }, extra);
    fs.writeFileSync(file, JSON.stringify(row, null, 2));
    return cwd;
  }
  const recordHash = cwd => sha(fs.readFileSync(runs.runFile(cwd, id)));
  const inspect = (cwd, extra = {}) => runs.inspectOwnerResume(cwd, id, { hostRuntime: 'codex', ...extra });
  function untouched(cwd, fn, reason) {
    const before = recordHash(cwd);
    assert.throws(fn, error => error.code === reason, reason);
    assert.equal(recordHash(cwd), before, reason + ' preserves the record byte for byte');
  }

  try {
    identity();
    // 1. Without the explicit flag nothing changes: the #367 refusal stands.
    const plain = unboundFixture('plain');
    assert.equal(runs.knownResumeBinding(runs.get(plain, id)), false);
    assert.equal(runs.unboundResumeRecord(runs.get(plain, id)), true);
    untouched(plain, () => inspect(plain), 'owner-resume-binding-unknown');
    untouched(plain, () => runs.resumeOwner(plain, id, { hostRuntime: 'codex', expectedRecordSha256: recordHash(plain),
      confirmOwnerStopped: true, confirmWorkspaceQuiescent: true }), 'owner-resume-binding-unknown');

    // 2. Inspection with the flag reports the adoption and its attestations, read-only.
    const before = recordHash(plain), seen = inspect(plain, { adoptUnboundBinding: true });
    assert.equal(seen.status, 'unbound-adoption');
    assert.equal(seen.previous_host, null);
    assert.equal(seen.record_sha256, before);
    assert.deepEqual(seen.required_attestations, ['owner-stopped', 'workspace-quiescent']);
    assert.equal(recordHash(plain), before, 'inspection never writes');

    // 3. Both attestations stay mandatory, even when the recorded session equals the observer.
    const adoptOptions = cwd => ({ hostRuntime: 'codex', expectedRecordSha256: recordHash(cwd), adoptUnboundBinding: true,
      confirmOwnerStopped: true, confirmWorkspaceQuiescent: true });
    untouched(plain, () => runs.resumeOwner(plain, id, { ...adoptOptions(plain), confirmOwnerStopped: false }), 'owner-resume-owner-stop-attestation-required');
    untouched(plain, () => runs.resumeOwner(plain, id, { ...adoptOptions(plain), confirmWorkspaceQuiescent: false }), 'owner-resume-workspace-quiescent-attestation-required');
    const sameSession = unboundFixture('same-session', session);
    untouched(sameSession, () => runs.resumeOwner(sameSession, id, { ...adoptOptions(sameSession), confirmOwnerStopped: false }),
      'owner-resume-owner-stop-attestation-required');

    // 4. A partially bound record is not "never bound": still refused with the flag.
    const partial = unboundFixture('partial', undefined, { owner_session_source: null });
    untouched(partial, () => inspect(partial, { adoptUnboundBinding: true }), 'owner-resume-binding-unknown');
    untouched(partial, () => runs.resumeOwner(partial, id, adoptOptions(partial)), 'owner-resume-binding-unknown');
    const historical = unboundFixture('historical', undefined, { owner_resume_history: [{ kind: 'stopped-owner-transfer' }] });
    untouched(historical, () => inspect(historical, { adoptUnboundBinding: true }), 'owner-resume-binding-unknown');
    untouched(historical, () => runs.resumeOwner(historical, id, adoptOptions(historical)), 'owner-resume-binding-unknown');
    for (const mode of ['deliveryRepair', 'attemptRecovery']) {
      untouched(plain, () => runs.resumeOwner(plain, id, { ...adoptOptions(plain), [mode]: {} }), 'owner-resume-unbound-recovery-conflict');
    }

    // 5. The usual quiescence rules still apply to an adoption.
    const locked = unboundFixture('file-lock');
    fs.mkdirSync(path.join(locked, '.gsd/forge/file-locks'), { recursive: true });
    fs.writeFileSync(path.join(locked, '.gsd/forge/file-locks/unknown.json'), '{}');
    untouched(locked, () => runs.resumeOwner(locked, id, adoptOptions(locked)), 'owner-resume-file-lock-present');
    const stale = unboundFixture('snapshot-race'), staleOptions = adoptOptions(stale);
    runs.update(stale, id, { last_heartbeat: Date.now() + 1 });
    untouched(stale, () => runs.resumeOwner(stale, id, staleOptions), 'owner-resume-snapshot-changed');

    // The reported failure happened after BEGIN but before dispatch. Legacy
    // adoption may only run at a reconciled boundary and cannot consume this lease.
    const open = unboundFixture('open-dispatch', undefined, { active: true }, false);
    const openBegin = controller.lookupRecord(open, 'transaction', 'open-dispatch-begin');
    const leaseFile = require('./forge-unit-lease').leaseFile(open, openBegin.unit.key);
    const leaseBytes = fs.readFileSync(leaseFile);
    assert.equal(openBegin.phase, 'committed');
    untouched(open, () => runs.resumeOwner(open, id, adoptOptions(open)), 'owner-resume-lease-present');
    assert.deepEqual(controller.lookupRecord(open, 'transaction', 'open-dispatch-begin'), openBegin);
    assert.deepEqual(fs.readFileSync(leaseFile), leaseBytes);

    // An older run can lack read-time defaults. The limit applies to exactly
    // what updateWith serializes, including those defaults.
    const legacy = { id, kind: 'milestone', session_id: 'original-fixture-session', active: false, touched: [] };
    const rawSize = row => Buffer.byteLength(JSON.stringify(row, null, 2));
    const small = unboundFixture('capacity');
    fs.writeFileSync(runs.runFile(small, id), JSON.stringify(legacy, null, 2));
    assert.equal(runs.resumeOwner(small, id, adoptOptions(small)).status, 'adopted');
    const adoptionBytes = fs.statSync(runs.runFile(small, id)).size - rawSize(legacy);
    const near = unboundFixture('capacity');
    const limit = 65536 - adoptionBytes + 4;
    const padded = { ...legacy, touched: [] };
    while (rawSize(padded) < limit - 100) padded.touched.push(`src/${padded.touched.length}-${'a'.repeat(55)}.js`);
    padded.touched[padded.touched.length - 1] += 'a'.repeat(limit - rawSize(padded));
    assert.equal(rawSize(padded), limit);
    fs.writeFileSync(runs.runFile(near, id), JSON.stringify(padded, null, 2));
    untouched(near, () => runs.resumeOwner(near, id, adoptOptions(near)), 'owner-resume-history-limit');
    assert.equal(inspect(near, { adoptUnboundBinding: true }).status, 'unbound-adoption');

    // 6. Explicit adoption binds the observed owner and keeps everything else.
    const priorRow = runs.get(plain, id), adopted = runs.resumeOwner(plain, id, adoptOptions(plain));
    assert.equal(adopted.status, 'adopted');
    const row = runs.get(plain, id);
    assert.equal(row.session_id, session);
    assert.equal(row.host_runtime, 'codex');
    assert.equal(row.owner_session_source, 'CODEX_THREAD_ID');
    assert.equal(row.active, true);
    assert.deepEqual(row.touched, priorRow.touched, 'unrelated metadata is preserved');
    assert.equal(runs.knownResumeBinding(row), true, 'the adopted record is a known binding from now on');
    const evidence = row.owner_resume_history.at(-1);
    assert.equal(evidence.kind, 'unbound-binding-adoption');
    assert.equal(evidence.previous_host_runtime, null);
    assert.equal(evidence.previous_owner_stopped_attested, true);
    assert.equal(evidence.workspace_quiescent_attested, true);
    assert.equal(evidence.os_process_death_proven, false);
    assert.equal(evidence.previous_record_sha256, before);
    assert.equal(inspect(plain).status, 'same-owner-active', 'after adoption the ordinary owner inspection applies');

    // 7. CLI: the flag is accepted only by inspect/resume and reaches the same code.
    const cli = path.join(__dirname, 'forge-runs.js'), cliCwd = unboundFixture('cli');
    const env = { ...process.env, CODEX_THREAD_ID: session };
    const run = args => spawnSync(process.execPath, [cli, ...args, '--cwd', cliCwd], { env, encoding: 'utf8', windowsHide: true, timeout: 20000 });
    const refused = run(['--inspect-owner-resume', id, '--observed-owner', '--host-runtime', 'codex']);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /owner-resume-binding-unknown/);
    const shown = run(['--inspect-owner-resume', id, '--observed-owner', '--host-runtime', 'codex', '--adopt-unbound-binding']);
    assert.equal(shown.status, 0, shown.stderr);
    const shownJson = JSON.parse(shown.stdout);
    assert.equal(shownJson.status, 'unbound-adoption');
    const resumed = run(['--resume-owner', id, '--observed-owner', '--host-runtime', 'codex', '--adopt-unbound-binding',
      '--expected-record-sha256', shownJson.record_sha256, '--confirm-owner-stopped', '--confirm-workspace-quiescent']);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).status, 'adopted');
    assert.equal(runs.get(cliCwd, id).host_runtime, 'codex');
    console.log('forge-runs unbound adoption: ok');
  } finally {
    if (savedEnv.thread === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = savedEnv.thread;
    if (savedEnv.session === undefined) delete process.env.CODEX_SESSION_ID; else process.env.CODEX_SESSION_ID = savedEnv.session;
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

test('unbound run record is adopted only with --adopt-unbound-binding and both attestations (#586)', () => {
  const r = spawnSync(process.execPath, [__filename, '--unbound-adoption-fixture'], { encoding: 'utf8', windowsHide: true });
  assert(r.status === 0, `adoption cases failed (exit ${r.status}):
${r.stdout}
${r.stderr}`);
  console.log('ok - unbound run adoption cases (#586)');
});

function runInterruptedClaimResumeCases() {
  // A recipient of an uninvoked-begin interruption may stop before opening its new
  // begin. The retained task claim then sits on the verified administrative
  // boundary. A later stopped-owner transfer must carry that exact claim, while any
  // other claim, a newer re-record or changed evidence still refuses.
  // Disposable fixtures only: no native Agent, provider or receipt is involved.
  const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const lab = require('./forge-code-roots.test'), roots = require('./forge-code-roots'), claims = require('./forge-write-claim');
  const controller = require('./forge-unit-controller'), runs = require('./forge-runs');

  const milestone = 'M001', slice = 'S01', host = 'codex', task = 'T01', unit = 'execute-task/' + task;
  const sort = value => Array.isArray(value) ? value.map(sort) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
  const digest = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(sort(value))).digest('hex');
  const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const prefsReader = () => ({ ok: true, prefs: { workflow: { skip_discuss: true, skip_research: true } } });

  function scenario() {
    const f = lab.fixture(), home = path.join(f.dir, 'home'); fs.mkdirSync(home);
    Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_THREAD_ID: 'claim-owner-a' }); delete process.env.FORGE_HOME;
    const contract = roots.validateContract({ ...f.contract, code_roots: [f.contract.code_roots[0]] });
    put(path.join(f.owner, '.gsd/forge-prefs.jsonc'), '{}');
    put(path.join(f.owner, `.gsd/milestones/${milestone}/slices/${slice}/tasks/${task}/${task}-PLAN.md`), lab.plan(contract).replace('id: T-roots', 'id: ' + task));
    require('./forge-state').write(f.owner, { milestone, phase: 'idle', active_slice: slice, active_task: '—', auto_mode: 'off' });
    runs.add(f.owner, { id: milestone, kind: 'milestone', session_id: process.env.CODEX_THREAD_ID, owner_session_source: 'CODEX_THREAD_ID',
      host_runtime: host, active: true, root: f.owner, cwd: f.owner });
    const claim = claims.normalizeClaim({ schema_version: 2, source: 'plan-writes', unit, execution_contract: contract,
      paths: [{ root_id: contract.primary_root_id, path: 'same.txt' }] });
    runs.update(f.owner, milestone, { write_claim: claim });
    const key = 'interrupted-claim:' + task;
    const begun = controller.begin(f.owner, { milestone, slice, unit, host_runtime: host, owner_token: 'claim-owner-a', idempotency_key: key,
      state_patch: { active_slice: slice } }, { prefsReader });
    assert.equal(begun.ok, true);
    // Session B settles the stopped owner A's never-invoked begin and becomes owner.
    process.env.CODEX_THREAD_ID = 'claim-owner-b';
    const before = runs.inspectOwnerResume(f.owner, milestone, { hostRuntime: host, expectedSession: process.env.CODEX_THREAD_ID });
    const begin = controller.lookupRecord(f.owner, 'transaction', key);
    const settled = runs.settleInterruptedOwner(f.owner, milestone, { hostRuntime: host, expectedSession: process.env.CODEX_THREAD_ID, prefsReader,
      expectedRecordSha256: before.record_sha256, lineage: { begin_key: key, begin_checksum: digest(begin), successors: [] },
      inspectInterruption: ({ begin: row }) => ({ begin_key: row.idempotency_key, begin_checksum: digest(row), invocation_status: 'not-invoked',
        receipt_path: null, saved_response: 'none-observed', roots: [{ root_id: 'owner', path: f.owner }, { root_id: contract.primary_root_id, path: f.a }], pending_questions: [],
        observation_reference: 'disposable fixture: dispatch refused before any native window, zero provider calls' }),
      processProbe: () => 'stopped',
      reconcileRoots: ({ root }) => ({ root_id: root.root_id, process_stopped: true, reconciled: true }),
      attestOwnerInterruption: challenge => ({ challenge_sha256: digest(challenge), previous_owner_stopped: true, workspace_quiescent: true,
        reference: 'disposable fixture trusted-host attestation, not imported consent' }) });
    assert.equal(settled.status, 'interrupted-and-transferred');
    assert.equal(JSON.stringify(runs.get(f.owner, milestone).write_claim), JSON.stringify(claim), 'settle preserves the claim');
    // B stops before its new begin. Session C now takes over.
    process.env.CODEX_THREAD_ID = 'claim-owner-c';
    return { f, claim, contract, terminal: settled.interruption.terminals[0].key };
  }
  const resume = f => {
    const observed = runs.inspectOwnerResume(f.owner, milestone, { hostRuntime: host, expectedSession: process.env.CODEX_THREAD_ID });
    assert.equal(observed.status, 'transfer-required');
    return runs.resumeOwner(f.owner, milestone, { hostRuntime: host, expectedSession: process.env.CODEX_THREAD_ID,
      expectedRecordSha256: observed.record_sha256, confirmOwnerStopped: true, confirmWorkspaceQuiescent: true });
  };

  const saved = { ...process.env };
  let checks = 0;
  try {
    {
      const s = scenario();
      try {
        const retained = JSON.stringify(runs.get(s.f.owner, milestone).write_claim);
        // Negatives first, on the same history; each refusal leaves the owner unchanged.
        for (const [label, change] of [
          ['claim of another task', claim => ({ ...claim, unit: 'execute-task/T02' })],
          ['same task, other paths, original timestamp', claim => ({ ...claim, paths: [{ ...claim.paths[0], path: 'other.txt' }] })],
          ['same task re-recorded with a new generation', claim => ({ ...claim, generation: crypto.randomUUID() })],
          ['legacy claim without the execution contract', claim => { const copy = { ...claim }; delete copy.execution_contract; copy.schema_version = 1; return copy; }],
        ]) {
          runs.update(s.f.owner, milestone, { write_claim: change(JSON.parse(retained)) });
          assert.throws(() => resume(s.f), { code: 'owner-resume-claim-held' }, label);
          assert.equal(runs.get(s.f.owner, milestone).session_id, 'claim-owner-b', label + ': owner unchanged'); checks++;
        }
        runs.update(s.f.owner, milestone, { write_claim: JSON.parse(retained) });
        const moved = resume(s.f);
        assert.equal(moved.status, 'transferred');
        assert.equal(moved.record.session_id, 'claim-owner-c');
        assert.equal(JSON.stringify(moved.record.write_claim), retained, 'retained claim bytes preserved');
        const evidence = moved.record.owner_resume_history.at(-1);
        assert.equal(evidence.kind, 'stopped-owner-transfer'); assert.equal(evidence.boundary.unit, unit); checks++;
        // The new owner opens an ordinary begin of the same task.
        const again = controller.begin(s.f.owner, { milestone, slice, unit, host_runtime: host, owner_token: 'claim-owner-c',
          idempotency_key: 'interrupted-claim:again', state_patch: { active_slice: slice } }, { prefsReader });
        assert.equal(again.ok, true); checks++;
      } finally { s.f.cleanup(); }
    }
    {
      // Changed interruption evidence is never transferable.
      const s = scenario();
      try {
        const tx = controller.lookupRecord(s.f.owner, 'transaction', s.terminal);
        const file = path.join(s.f.owner, tx.boundary.result_ref), bytes = fs.readFileSync(file);
        const changed = JSON.parse(bytes); changed.summary = 'tampered'; fs.writeFileSync(file, JSON.stringify(changed));
        assert.throws(() => resume(s.f), error => ['record-conflict', 'owner-resume-claim-held'].includes(error.code));
        assert.equal(runs.get(s.f.owner, milestone).session_id, 'claim-owner-b'); checks++;
      } finally { s.f.cleanup(); }
    }
    {
      // Without the run's witness of the interruption the boundary is unproven.
      const s = scenario();
      try {
        const record = runs.get(s.f.owner, milestone);
        runs.update(s.f.owner, milestone, { owner_resume_history: record.owner_resume_history.filter(row => row.kind !== 'interrupted-owner-transfer') });
        assert.throws(() => resume(s.f), error => typeof error.code === 'string' && error.code !== 'owner-resume-owner-stop-attestation-required');
        assert.equal(runs.get(s.f.owner, milestone).session_id, 'claim-owner-b'); checks++;
      } finally { s.f.cleanup(); }
    }
    console.log('PASS ' + checks + ' retained claim on an uninvoked interruption boundary: exact claim transfers, others refuse');
  } finally { process.env = saved; }
}

test('an exact claim transfers at a witnessed uninvoked interruption boundary (#602)', () => {
  const r = spawnSync(process.execPath, [__filename, '--interrupted-claim-resume-fixture'], { encoding: 'utf8', windowsHide: true });
  assert(r.status === 0, `interrupted claim fixtures failed (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  assert(r.stdout.includes('PASS 8 retained claim on an uninvoked interruption boundary'));
});

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n=== Result: ${passed} passed, ${failed} failed ===`);

if (failed > 0) {
  console.log('\nFailures:');
  for (const f of failures) {
    console.log(`  ✗ ${f.name}`);
    console.log(`      ${f.error}`);
  }
  process.exit(1);
}
process.exit(0);
