#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const delivery = require('./forge-delivery.js');

const roots = [];
let passed = 0;
let skipped = 0;
function test(name, fn) {
  try { fn(); passed++; process.stdout.write(`ok - ${name}\n`); }
  catch (error) {
    if (error && error.testSkip) { skipped++; process.stdout.write(`ok - ${name} # SKIP ${error.message}\n`); return; }
    process.stderr.write(`not ok - ${name}\n${error.stack}\n`); process.exitCode = 1;
  }
}
function skip(reason) { const error = new Error(reason); error.testSkip = true; throw error; }
function tempRoot(label) { const root = fs.mkdtempSync(path.join(os.tmpdir(), `forge-delivery-${label}-`)); roots.push(root); return root; }
function write(file, content) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; }
function writeJson(file, value) { return write(file, `${JSON.stringify(value, null, 2)}\n`); }
function plan(truth = 'observable behavior') {
  return `---
id: T01
must_haves:
  truths:
    - "${truth}"
  artifacts:
    - path: scripts/result.js
      provides: "result module"
      min_lines: 1
  key_links:
    - from: scripts/result.js
      to: scripts/dependency.js
      via: "require"
expected_output:
  - scripts/result.js
---
# Plan
`;
}
function fixture(label = 'base', unit = { type: 'task', id: 'T01' }, planText = plan()) {
  const root = tempRoot(label);
  const owner = path.join(root, 'owner');
  const code = path.join(root, 'code');
  fs.mkdirSync(owner, { recursive: true }); fs.mkdirSync(code, { recursive: true });
  write(path.join(owner, 'task', 'PLAN.md'), planText);
  const planFingerprint = delivery.sha256(planText);
  const input = { schema_version: 1, unit, plan: 'task/PLAN.md', plan_fingerprint: planFingerprint, bindings: [] };
  return { root, owner, code, unit, planText, planFingerprint, input };
}
function criterionId(unit, kind, index) { return `${delivery.unitKey(unit)}:${kind}:${index}`; }
function verificationEnvelope(fx, checks, extra = {}) {
  const named = checks.map((check, index) => ({ command: `fixture-check-${index}`, ...check }));
  return {
    schema_version: 1, kind: 'verification', unit: fx.unit, plan_fingerprint: fx.planFingerprint,
    code_dir: fx.code, revision: 'abc123', environment: 'node-test', captured_at: '2026-09-24T12:00:00Z',
    result: { passed: named.every((check) => (check.exitCode ?? check.exit_code) === 0), checks: named }, ...extra,
  };
}
function artifactEnvelope(fx, rows, extra = {}) {
  return {
    schema_version: 1, kind: 'artifact', unit: fx.unit, plan_fingerprint: fx.planFingerprint,
    code_dir: fx.code, revision: 'abc123', environment: 'filesystem', captured_at: '2026-09-24T12:00:00Z',
    result: { legacy: false, rows }, ...extra,
  };
}
function bind(kind, pathRef, criterion, selector, coverage, aspect) {
  return { criterion_id: criterion, aspect, coverage, source: { kind, path: pathRef, ...selector } };
}
function build(fx, input = fx.input) { return delivery.buildDelivery(input, { ownerRoot: fx.owner, codeDir: fx.code }); }
function byId(output, id) { return output.criteria.find((criterion) => criterion.id === id); }

test('inventories every structured plan criterion with qualified stable IDs', () => {
  const fx = fixture('inventory');
  const output = build(fx);
  assert.deepStrictEqual(output.criteria.map((item) => item.id), [
    criterionId(fx.unit, 'truth', 0), criterionId(fx.unit, 'artifact', 0), criterionId(fx.unit, 'key_link', 0),
  ]);
  assert(output.criteria.every((item) => item.status === 'não verificado'));
});

test('legacy, empty, malformed, missing and fingerprint-mismatched plans stay diagnostic', () => {
  const legacy = fixture('legacy', { type: 'task', id: 'TL' }, '# legacy\n## Must-Haves\n- old\n');
  assert(build(legacy).diagnostics.includes('plan_legacy'));
  const empty = fixture('empty', { type: 'task', id: 'TE' }, '');
  assert(build(empty).diagnostics.includes('plan_empty'));
  const malformed = fixture('malformed', { type: 'task', id: 'TM' }, '---\nmust_haves:\n  truths: []\n---\n');
  assert(build(malformed).diagnostics.includes('plan_malformed'));
  const missing = fixture('missing'); missing.input.plan = 'absent.md';
  assert(build(missing).diagnostics.includes('plan_source_missing'));
  const mismatch = fixture('mismatch'); mismatch.input.plan_fingerprint = 'wrong';
  writeJson(path.join(mismatch.owner, 'verify.json'), verificationEnvelope(mismatch, [{ exitCode: 0 }]));
  mismatch.input.bindings = [bind('verification', 'verify.json', criterionId(mismatch.unit, 'truth', 0), { check_index: 0 }, 'behavioral')];
  const mismatchOutput = build(mismatch);
  assert(mismatchOutput.diagnostics.includes('plan_fingerprint_mismatch'));
  assert.strictEqual(byId(mismatchOutput, criterionId(mismatch.unit, 'truth', 0)).status, 'não verificado');
});

test('bindings cannot erase inventory and invalid additional selectors are diagnosed', () => {
  const fx = fixture('selectors');
  const input = { ...fx.input, additional_criteria: [
    { id: 'qa', text: 'QA accepted', reference: 'ticket#qa', type: 'functional' },
    { id: 'qa', text: 'duplicate', reference: 'ticket#qa2', type: 'functional' },
  ], bindings: [{ criterion_id: 'missing', coverage: 'behavioral', source: { kind: 'verification', path: 'none', check_index: 0 } }] };
  const output = build(fx, input);
  assert.strictEqual(output.criteria.length, 4);
  assert(output.diagnostics.includes('additional_criterion_duplicate:qa'));
  assert(output.diagnostics.includes('binding_unknown_criterion:0'));
});

test('complete explicit behavioral and exact structural coverage verifies every criterion', () => {
  const fx = fixture('complete');
  writeJson(path.join(fx.owner, 'evidence', 'verify.json'), verificationEnvelope(fx, [{ command: 'test one', exitCode: 0 }]));
  writeJson(path.join(fx.owner, 'evidence', 'artifact.json'), artifactEnvelope(fx, [{ path: 'scripts/result.js', exists: true, substantive: true, wired: true, flags: [] }]));
  const input = { ...fx.input, bindings: [
    bind('verification', 'evidence/verify.json', criterionId(fx.unit, 'truth', 0), { check_index: 0 }, 'behavioral'),
    bind('artifact', 'evidence/artifact.json', criterionId(fx.unit, 'artifact', 0), { row_index: 0, property: 'substantive' }, 'structural'),
    bind('verification', 'evidence/verify.json', criterionId(fx.unit, 'key_link', 0), { check_index: 0 }, 'behavioral'),
  ] };
  const output = build(fx, input);
  assert(output.criteria.every((item) => item.status === 'verificado'));
  assert(output.criteria.every((item) => item.evidence[0].environment));
});

test('required aspects produce partial status when only one has positive coverage', () => {
  const fx = fixture('aspects');
  writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, [{ exitCode: 0 }]));
  const input = { ...fx.input, additional_criteria: [{ id: 'two', text: 'two aspects', reference: 'acceptance#two', type: 'functional', aspects: ['api', 'ui'] }], bindings: [
    bind('verification', 'verify.json', criterionId(fx.unit, 'additional', 'two'), { check_index: 0 }, 'behavioral', 'api'),
  ] };
  const criterion = byId(build(fx, input), criterionId(fx.unit, 'additional', 'two'));
  assert.strictEqual(criterion.status, 'parcialmente verificado');
  assert(criterion.pending.includes('aspect_unverified:ui'));
});

test('revision compatibility is criterion-scoped, stable and recomputed for children', () => {
  const childUnit = { type: 'task', id: 'T01', milestone: 'M001', slice: 'S01' };
  const fx = fixture('revision-compatibility', childUnit);
  const revA = verificationEnvelope(fx, [{ exitCode: 0 }, { exitCode: 0 }, { exitCode: 0 }]);
  const revB = verificationEnvelope(fx, [{ exitCode: 0 }, { exitCode: 0 }]); revB.revision = 'rev-B';
  revA.revision = 'rev-A';
  writeJson(path.join(fx.owner, 'a.json'), revA); writeJson(path.join(fx.owner, 'b.json'), revB);
  const ids = Object.fromEntries(['split', 'same', 'left', 'right'].map((id) => [id, criterionId(childUnit, 'additional', id)]));
  const additional = [
    { id: 'split', text: 'split revisions', reference: 'acceptance#split', type: 'functional', aspects: ['api', 'ui'] },
    { id: 'same', text: 'same revision', reference: 'acceptance#same', type: 'functional', aspects: ['api', 'ui'] },
    { id: 'left', text: 'left criterion', reference: 'acceptance#left', type: 'functional' },
    { id: 'right', text: 'right criterion', reference: 'acceptance#right', type: 'functional' },
  ];
  const bindings = [
    bind('verification', 'a.json', ids.split, { check_index: 0 }, 'behavioral', 'api'),
    bind('verification', 'b.json', ids.split, { check_index: 0 }, 'behavioral', 'ui'),
    bind('verification', 'a.json', ids.same, { check_index: 0 }, 'behavioral', 'api'),
    bind('verification', 'a.json', ids.same, { check_index: 1 }, 'behavioral', 'ui'),
    bind('verification', 'a.json', ids.left, { check_index: 2 }, 'behavioral'),
    bind('verification', 'b.json', ids.right, { check_index: 1 }, 'behavioral'),
  ];
  const child = build(fx, { ...fx.input, additional_criteria: additional, bindings });
  const split = byId(child, ids.split);
  assert.strictEqual(split.status, 'parcialmente verificado');
  assert(split.pending.includes('revision_mismatch:rev-A,rev-B'));
  assert.strictEqual(byId(child, ids.same).status, 'verificado');
  assert.strictEqual(byId(child, ids.left).status, 'verificado');
  assert.strictEqual(byId(child, ids.right).status, 'verificado');
  const reordered = build(fx, { ...fx.input, additional_criteria: additional, bindings: [...bindings].reverse() });
  assert.deepStrictEqual(byId(reordered, ids.split).pending, split.pending);
  assert.strictEqual(byId(reordered, ids.split).status, split.status);

  writeJson(path.join(fx.owner, 'child.json'), child);
  const parentUnit = { type: 'slice', id: 'S01', milestone: 'M001' };
  write(path.join(fx.owner, 'parent.md'), plan('parent behavior'));
  const parent = delivery.buildDelivery({ schema_version: 1, unit: parentUnit, plan: 'parent.md',
    plan_fingerprint: delivery.sha256(plan('parent behavior')), bindings: [],
    expected_children: [{ unit: childUnit, delivery: 'child.json' }] }, { ownerRoot: fx.owner, codeDir: fx.code });
  assert.strictEqual(byId(parent, ids.split).status, 'parcialmente verificado');
  assert(byId(parent, ids.split).pending.includes('revision_mismatch:rev-A,rev-B'));
});

test('negative-only, timeout and absent check never become success', () => {
  for (const [label, checks, index, reason] of [
    ['failure', [{ exitCode: 2 }], 0, 'negative_evidence:default'],
    ['timeout', [{ exitCode: 124 }], 0, 'negative_evidence:default'],
    ['missing-check', [{ exitCode: 0 }], 3, 'default:verification_check_missing'],
  ]) {
    const fx = fixture(label);
    writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, checks));
    const output = build(fx, { ...fx.input, bindings: [bind('verification', 'verify.json', criterionId(fx.unit, 'truth', 0), { check_index: index }, 'behavioral')] });
    const criterion = byId(output, criterionId(fx.unit, 'truth', 0));
    assert.strictEqual(criterion.status, 'não verificado');
    assert(criterion.pending.includes(reason), `${label}: ${criterion.pending.join(',')}`);
  }
});

test('pass plus failure on one aspect is explicit conflict and partial', () => {
  const fx = fixture('conflict');
  writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, [{ exitCode: 0 }, { exitCode: 1 }]));
  const id = criterionId(fx.unit, 'truth', 0);
  const output = build(fx, { ...fx.input, bindings: [
    bind('verification', 'verify.json', id, { check_index: 0 }, 'behavioral'),
    bind('verification', 'verify.json', id, { check_index: 1 }, 'behavioral'),
  ] });
  assert.strictEqual(byId(output, id).status, 'parcialmente verificado');
  assert(byId(output, id).pending.includes('evidence_conflict:default'));
});

test('named checks and whole-result consistency gate behavioral evidence', () => {
  for (const [label, mutate, reason] of [
    ['nameless', (source) => { delete source.result.checks[0].command; }, 'verification_checks_schema_invalid'],
    ['aggregate-missing', (source) => { delete source.result.passed; }, 'verification_aggregate_missing'],
    ['aggregate-nonboolean', (source) => { source.result.passed = 'yes'; }, 'verification_aggregate_missing'],
    ['aggregate-contradictory', (source) => { source.result.passed = false; }, 'verification_aggregate_inconsistent'],
  ]) {
    const fx = fixture(`check-schema-${label}`); const source = verificationEnvelope(fx, [{ exitCode: 0 }]); mutate(source);
    writeJson(path.join(fx.owner, 'verify.json'), source);
    const id = criterionId(fx.unit, 'truth', 0);
    const criterion = byId(build(fx, { ...fx.input, bindings: [bind('verification', 'verify.json', id, { check_index: 0 }, 'behavioral')] }), id);
    assert.strictEqual(criterion.status, 'não verificado');
    assert(criterion.pending.some((item) => item.includes(reason)), `${label}: ${criterion.pending.join(',')}`);
  }
});

test('consistent mixed suite preserves explicitly selected named pass and fail', () => {
  const fx = fixture('mixed-suite');
  writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, [{ exitCode: 0 }, { exitCode: 3 }]));
  const passId = criterionId(fx.unit, 'truth', 0); const failId = criterionId(fx.unit, 'additional', 'failure');
  const output = build(fx, { ...fx.input,
    additional_criteria: [{ id: 'failure', text: 'failing scenario', reference: 'acceptance#failure', type: 'functional' }],
    bindings: [
      bind('verification', 'verify.json', passId, { check_index: 0 }, 'behavioral'),
      bind('verification', 'verify.json', failId, { check_index: 1 }, 'behavioral'),
    ] });
  assert.strictEqual(byId(output, passId).status, 'verificado');
  assert.strictEqual(byId(output, failId).status, 'não verificado');
  assert(byId(output, failId).pending.includes('negative_evidence:default'));
});

test('no-stack and disabled-by-pref with no checks are not verified', () => {
  for (const skippedReason of ['no-stack', 'disabled-by-pref']) {
    const fx = fixture(`skip-${skippedReason}`);
    const envelope = verificationEnvelope(fx, []); envelope.result = { passed: true, skipped: skippedReason, checks: [] };
    writeJson(path.join(fx.owner, 'verify.json'), envelope);
    const output = build(fx, { ...fx.input, bindings: [bind('verification', 'verify.json', criterionId(fx.unit, 'truth', 0), { check_index: 0 }, 'behavioral')] });
    const criterion = byId(output, criterionId(fx.unit, 'truth', 0));
    assert.strictEqual(criterion.status, 'não verificado');
    assert(criterion.pending.some((item) => item.includes(`verification_skipped:${skippedReason}`)));
  }
});

test('unreadable, malformed and context-incompatible sources stay limited', () => {
  const fx = fixture('bad-sources');
  write(path.join(fx.owner, 'bad.json'), '{bad');
  writeJson(path.join(fx.owner, 'array.json'), []);
  const mismatch = verificationEnvelope(fx, [{ exitCode: 0 }]);
  mismatch.unit = { type: 'task', id: 'OTHER' }; mismatch.plan_fingerprint = 'wrong'; delete mismatch.environment;
  writeJson(path.join(fx.owner, 'mismatch.json'), mismatch);
  const id = criterionId(fx.unit, 'truth', 0);
  const output = build(fx, { ...fx.input, bindings: [
    bind('verification', 'missing.json', id, { check_index: 0 }, 'behavioral'),
    bind('verification', 'bad.json', id, { check_index: 0 }, 'behavioral'),
    bind('verification', 'array.json', id, { check_index: 0 }, 'behavioral'),
    bind('verification', 'mismatch.json', id, { check_index: 0 }, 'behavioral'),
  ] });
  const pending = byId(output, id).pending.join('|');
  assert.match(pending, /source_missing/); assert.match(pending, /source_malformed_json/);
  assert.match(pending, /source_schema_invalid/);
  assert.match(pending, /source_unit_mismatch/); assert.match(pending, /source_plan_fingerprint_mismatch/);
  assert.match(pending, /source_context_missing:environment/);
});

test('global test without binding and advisory substring pointer are not proof', () => {
  const fx = fixture('advisory');
  fs.mkdirSync(path.join(fx.owner, '.gsd', 'forge'), { recursive: true });
  write(path.join(fx.owner, '.gsd', 'forge', 'evidence~none~none~T01.jsonl'), '{"cmd":"global test","exit_code":0}\n');
  const id = criterionId(fx.unit, 'truth', 0);
  const noBinding = build(fx);
  assert.strictEqual(byId(noBinding, id).status, 'não verificado');
  const advisory = build(fx, { ...fx.input, bindings: [{ criterion_id: id, coverage: 'behavioral', source: { kind: 'advisory', path: 'evidence pointer', axes: { unit: 'T01' } } }] });
  assert.strictEqual(byId(advisory, id).status, 'não verificado');
  assert(byId(advisory, id).pending.some((item) => item.includes('advisory_evidence_not_proof')));
});

test('artifact evidence is structural-only and approximate rows remain unverified', () => {
  const fx = fixture('artifact-limits');
  writeJson(path.join(fx.owner, 'artifact.json'), artifactEnvelope(fx, [{ path: 'scripts/result.js', exists: true, substantive: true, wired: true, approximate: true, flags: [] }]));
  const truthId = criterionId(fx.unit, 'truth', 0);
  const artifactId = criterionId(fx.unit, 'artifact', 0);
  const output = build(fx, { ...fx.input, bindings: [
    bind('artifact', 'artifact.json', truthId, { row_index: 0, property: 'substantive' }, 'structural'),
    bind('artifact', 'artifact.json', artifactId, { row_index: 0, property: 'substantive' }, 'structural'),
  ] });
  assert.strictEqual(byId(output, truthId).status, 'não verificado');
  assert.strictEqual(byId(output, artifactId).status, 'não verificado');
  assert(byId(output, artifactId).pending.some((item) => item.includes('artifact_result_approximate')));
});

test('artifact evidence requires exact normalized artifact identity', () => {
  const fx = fixture('artifact-identity'); const id = criterionId(fx.unit, 'artifact', 0);
  writeJson(path.join(fx.owner, 'matched.json'), artifactEnvelope(fx, [{ path: './scripts/result.js', exists: true, substantive: true, wired: true, flags: [] }]));
  writeJson(path.join(fx.owner, 'other.json'), artifactEnvelope(fx, [{ path: 'scripts/other.js', exists: true, substantive: true, wired: true, flags: [] }]));
  const matched = byId(build(fx, { ...fx.input, bindings: [bind('artifact', 'matched.json', id, { row_index: 0, property: 'substantive' }, 'structural')] }), id);
  assert.strictEqual(matched.status, 'verificado');
  const other = byId(build(fx, { ...fx.input, bindings: [bind('artifact', 'other.json', id, { row_index: 0, property: 'substantive' }, 'structural')] }), id);
  assert.strictEqual(other.status, 'não verificado');
  assert(other.pending.some((item) => item.includes('artifact_path_mismatch')));
});

test('generic wired artifact row cannot prove a declared directed key link', () => {
  const fx = fixture('directed-link'); const id = criterionId(fx.unit, 'key_link', 0);
  writeJson(path.join(fx.owner, 'artifact.json'), artifactEnvelope(fx, [{ path: 'scripts/dependency.js', exists: true, substantive: true, wired: true, flags: [] }]));
  writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, [{ command: 'assert result requires dependency', exitCode: 0 }]));
  const generic = byId(build(fx, { ...fx.input, bindings: [bind('artifact', 'artifact.json', id, { row_index: 0, property: 'wired' }, 'structural')] }), id);
  assert.strictEqual(generic.status, 'não verificado');
  assert(generic.pending.some((item) => item.includes('key_link_requires_behavioral_evidence')));
  const explicit = byId(build(fx, { ...fx.input, bindings: [bind('verification', 'verify.json', id, { check_index: 0 }, 'behavioral')] }), id);
  assert.strictEqual(explicit.status, 'verificado');
});

test('malformed artifact rows and flags become stable invalid observations', () => {
  const cases = [
    ['flags-object', [{ path: 'scripts/result.js', substantive: true, flags: {} }], 'artifact_flags_invalid'],
    ['flags-string', [{ path: 'scripts/result.js', substantive: true, flags: 'bad' }], 'artifact_flags_invalid'],
    ['flags-null-entry', [{ path: 'scripts/result.js', substantive: true, flags: [null] }], 'artifact_flags_invalid'],
    ['property-type', [{ path: 'scripts/result.js', substantive: 'yes', flags: [] }], 'artifact_row_property_invalid'],
    ['row-path-type', [{ path: 42, substantive: true, flags: [] }], 'artifact_row_path_invalid'],
    ['rows-object', { path: 'scripts/result.js' }, 'artifact_rows_invalid'],
  ];
  for (const [label, rows, reason] of cases) {
    const fx = fixture(`malformed-artifact-${label}`); const id = criterionId(fx.unit, 'artifact', 0);
    writeJson(path.join(fx.owner, 'artifact.json'), artifactEnvelope(fx, [], { result: { legacy: false, rows } }));
    const criterion = byId(build(fx, { ...fx.input, bindings: [bind('artifact', 'artifact.json', id, { row_index: 0, property: 'substantive' }, 'structural')] }), id);
    assert.strictEqual(criterion.status, 'não verificado');
    assert(criterion.pending.some((item) => item.includes(reason)), `${label}: ${criterion.pending.join(',')}`);
  }
});

test('observation truncation is criterion-level and cannot leave failures green', () => {
  for (const order of ['failure-last', 'failure-first']) {
    const fx = fixture(`truncation-${order}`); const id = criterionId(fx.unit, 'truth', 0);
    const checks = Array.from({ length: delivery.MAX_OBSERVATIONS + 1 }, (_, index) => ({ exitCode: order === 'failure-last' ? (index === delivery.MAX_OBSERVATIONS ? 1 : 0) : (index === 0 ? 1 : 0) }));
    writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, checks));
    const bindings = checks.map((_, index) => bind('verification', 'verify.json', id, { check_index: index }, 'behavioral'));
    const criterion = byId(build(fx, { ...fx.input, bindings }), id);
    assert.notStrictEqual(criterion.status, 'verificado');
    assert(criterion.pending.some((item) => item.includes('evidence_truncated')));
  }
  const fx = fixture('truncation-aspects'); const id = criterionId(fx.unit, 'additional', 'many');
  const checks = Array.from({ length: delivery.MAX_OBSERVATIONS + 1 }, () => ({ exitCode: 0 }));
  writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, checks));
  const bindings = checks.map((_, index) => bind('verification', 'verify.json', id, { check_index: index }, 'behavioral', index < delivery.MAX_OBSERVATIONS ? 'a' : 'b'));
  const criterion = byId(build(fx, { ...fx.input, additional_criteria: [{ id: 'many', text: 'many observations', reference: 'acceptance#many', type: 'functional', aspects: ['a', 'b'] }], bindings }), id);
  assert.notStrictEqual(criterion.status, 'verificado');
  assert(criterion.pending.some((item) => item === 'b:evidence_truncated'));
});

test('current environment is not substituted for missing historical context', () => {
  const fx = fixture('historic-context');
  const envelope = verificationEnvelope(fx, [{ exitCode: 0 }]); delete envelope.environment;
  writeJson(path.join(fx.owner, 'verify.json'), envelope);
  const id = criterionId(fx.unit, 'truth', 0);
  const criterion = byId(build(fx, { ...fx.input, bindings: [bind('verification', 'verify.json', id, { check_index: 0 }, 'behavioral')] }), id);
  assert.strictEqual(criterion.status, 'não verificado');
  assert.strictEqual(criterion.evidence[0].environment, null);
});

test('external and traversal references cannot read beyond explicit roots', () => {
  const fx = fixture('external');
  const outside = writeJson(path.join(fx.root, 'outside.json'), verificationEnvelope(fx, [{ exitCode: 0 }]));
  const id = criterionId(fx.unit, 'truth', 0);
  const output = build(fx, { ...fx.input, bindings: [bind('verification', outside, id, { check_index: 0 }, 'behavioral'), bind('verification', '../outside.json', id, { check_index: 0 }, 'behavioral')] });
  assert(output.criteria[0].pending.filter((item) => item.includes('source_outside_roots')).length >= 1);
  assert.strictEqual(output.criteria[0].status, 'não verificado');
});

test('oversized evidence is rejected before JSON parsing', () => {
  const fx = fixture('oversized');
  write(path.join(fx.owner, 'large.json'), ' '.repeat(delivery.MAX_FILE_BYTES + 1));
  const id = criterionId(fx.unit, 'truth', 0);
  const output = build(fx, { ...fx.input, bindings: [bind('verification', 'large.json', id, { check_index: 0 }, 'behavioral')] });
  assert(byId(output, id).pending.some((item) => item.includes('source_too_large')));
});

test('symlink escaping roots is refused when symlink fixtures are available', () => {
  const fx = fixture('symlink');
  const outside = writeJson(path.join(fx.root, 'outside.json'), verificationEnvelope(fx, [{ exitCode: 0 }]));
  const link = path.join(fx.owner, 'link.json');
  try { fs.symlinkSync(outside, link, 'file'); }
  catch (error) { skip(error.code || 'symlink unavailable'); }
  const id = criterionId(fx.unit, 'truth', 0);
  const output = build(fx, { ...fx.input, bindings: [bind('verification', 'link.json', id, { check_index: 0 }, 'behavioral')] });
  assert(byId(output, id).pending.some((item) => item.includes('source_outside_roots')));
});

test('commands inside evidence remain inert data', () => {
  const fx = fixture('inert-command');
  const marker = path.join(fx.root, 'must-not-exist');
  writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, [{ command: `New-Item ${marker}`, exitCode: 0 }]));
  const id = criterionId(fx.unit, 'truth', 0);
  build(fx, { ...fx.input, bindings: [bind('verification', 'verify.json', id, { check_index: 0 }, 'behavioral')] });
  assert.strictEqual(fs.existsSync(marker), false);
});

test('staged and disk evidence produce identical whole deliveries and child fingerprints', () => {
  const unit = { type: 'task', id: 'T01', milestone: 'M001', slice: 'S01' };
  const fx = fixture('staged-parity', unit);
  const verification = verificationEnvelope(fx, [{ exitCode: 0 }]);
  const artifact = artifactEnvelope(fx, [{ path: 'scripts/result.js', exists: true, substantive: true, wired: true, flags: [] }]);
  const sources = { 'unpublished/nested/verify.json': verification, 'unpublished/nested/artifact.json': artifact };
  fx.input.bindings = [
    bind('verification', Object.keys(sources)[0], criterionId(unit, 'truth', 0), { check_index: 0 }, 'behavioral'),
    bind('artifact', Object.keys(sources)[1], criterionId(unit, 'artifact', 0), { row_index: 0, property: 'exists' }, 'structural'),
  ];
  const options = { ownerRoot: fx.owner, codeDir: fx.code };
  const staged = delivery.buildDelivery(fx.input, { ...options, sourceEnvelopes: sources });
  assert.strictEqual(byId(staged, criterionId(unit, 'artifact', 0)).status, 'verificado');
  for (const [ref, envelope] of Object.entries(sources)) writeJson(path.join(fx.owner, ref), envelope);
  const disk = delivery.buildDelivery(fx.input, options);
  assert.deepStrictEqual(staged, disk);
  assert.deepStrictEqual(delivery.buildDelivery(fx.input, { ...options, sourceEnvelopes: sources }), disk);
  const absoluteInput = structuredClone(fx.input), absoluteSources = {};
  for (const binding of absoluteInput.bindings) {
    const relative = binding.source.path;
    binding.source.path = path.join(fx.owner, relative);
    absoluteSources[binding.source.path] = sources[relative];
  }
  assert.deepStrictEqual(delivery.buildDelivery(absoluteInput, options), disk);
  assert.deepStrictEqual(delivery.buildDelivery(absoluteInput, { ...options, sourceEnvelopes: absoluteSources }), disk);
  const parent = { ...fx.input, unit: { type: 'slice', id: 'S01', milestone: 'M001' }, bindings: [],
    expected_children: [{ unit, delivery: 'child.json' }] };
  writeJson(path.join(fx.owner, 'child.json'), staged);
  const stagedParent = delivery.buildDelivery(parent, options);
  assert.strictEqual(byId(stagedParent, criterionId(unit, 'artifact', 0)).status, 'verificado');
  writeJson(path.join(fx.owner, 'child.json'), disk);
  assert.deepStrictEqual(delivery.buildDelivery(parent, options), stagedParent);
  assert(stagedParent.criteria.some(row => row.id === criterionId(unit, 'truth', 0) && row.status === 'verificado'));
});

test('staged references retain physical root containment before publication', () => {
  const fx = fixture('staged-containment'), id = criterionId(fx.unit, 'truth', 0);
  const envelope = verificationEnvelope(fx, [{ exitCode: 0 }]);
  const outside = path.join(fx.root, 'outside/verify.json');
  const input = { ...fx.input, bindings: [bind('verification', outside, id, { check_index: 0 }, 'behavioral')] };
  const output = delivery.buildDelivery(input, { ownerRoot: fx.owner, codeDir: fx.code, sourceEnvelopes: { [outside]: envelope } });
  assert.notEqual(byId(output, id).status, 'verificado');
  assert(byId(output, id).evidence.some(row => row.reasons.includes('source_outside_roots')));
});

test('staged missing descendants cannot escape through a linked or dangling ancestor', () => {
  const fx = fixture('staged-links'), id = criterionId(fx.unit, 'truth', 0);
  const target = path.join(fx.root, 'outside'); fs.mkdirSync(target);
  const link = path.join(fx.owner, 'linked');
  try { fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM') skip('symlink creation unavailable: EPERM'); throw error; }
  const ref = 'linked/not-published.json', envelope = verificationEnvelope(fx, [{ exitCode: 0 }]);
  const input = { ...fx.input, bindings: [bind('verification', ref, id, { check_index: 0 }, 'behavioral')] };
  const staged = () => byId(delivery.buildDelivery(input, { ownerRoot: fx.owner, codeDir: fx.code, sourceEnvelopes: { [ref]: envelope } }), id);
  assert(staged().evidence.some(row => row.reasons.includes('source_outside_roots')));
  fs.rmdirSync(target);
  assert(staged().evidence.some(row => row.reasons.includes('source_unreadable')));
});

test('Markdown rendering escapes pipes, line breaks, markup and backticks', () => {
  const fx = fixture('markdown', { type: 'task', id: 'TMD' }, plan('pipe | line <tag> `code` ![x](url) **bold**'));
  const markdown = delivery.renderDeliveryMarkdown(build(fx));
  assert.match(markdown, /&#124;/); assert.match(markdown, /&lt;tag&gt;/); assert.match(markdown, /&#96;code&#96;/);
  assert.match(markdown, /&#33;&#91;x&#93;\(url\)/); assert.match(markdown, /&#42;&#42;bold&#42;&#42;/);
  assert(!markdown.includes('pipe | line <tag>'));
});

test('child aggregation preserves missing children, same text and parent criteria', () => {
  const root = tempRoot('aggregate'); const owner = path.join(root, 'owner'); const code = path.join(root, 'code'); fs.mkdirSync(owner, { recursive: true }); fs.mkdirSync(code, { recursive: true });
  const parentUnit = { type: 'slice', id: 'S01', milestone: 'M001' }; const childUnit = { type: 'task', id: 'T01', milestone: 'M001', slice: 'S01' };
  write(path.join(owner, 'parent.md'), plan('same text')); write(path.join(owner, 'child.md'), plan('same text'));
  const childInput = { schema_version: 1, unit: childUnit, plan: 'child.md', plan_fingerprint: delivery.sha256(plan('same text')), bindings: [] };
  const childOutput = delivery.buildDelivery(childInput, { ownerRoot: owner, codeDir: code });
  writeJson(path.join(owner, 'child-delivery.json'), childOutput);
  const parentInput = { schema_version: 1, unit: parentUnit, plan: 'parent.md', plan_fingerprint: delivery.sha256(plan('same text')), bindings: [], expected_children: [
    { unit: childUnit, delivery: 'child-delivery.json' },
    { unit: { type: 'task', id: 'T02', milestone: 'M001', slice: 'S01' }, delivery: 'missing.json' },
  ] };
  const output = delivery.buildDelivery(parentInput, { ownerRoot: owner, codeDir: code });
  assert.strictEqual(output.criteria.filter((item) => item.text === 'same text').length, 2);
  assert(output.criteria.some((item) => item.id.startsWith(`${delivery.unitKey(parentUnit)}:`)));
  assert(output.criteria.some((item) => item.id.startsWith(`${delivery.unitKey(childUnit)}:`)));
  assert(output.diagnostics.some((item) => item.startsWith('child_source_missing:')));
});

test('nested task to slice to milestone preserves identity, evidence and recomputed statuses', () => {
  const taskUnit = { type: 'task', id: 'T01', milestone: 'M001', slice: 'S01' };
  const sliceUnit = { type: 'slice', id: 'S01', milestone: 'M001' };
  const milestoneUnit = { type: 'milestone', id: 'M001' };
  const fx = fixture('nested-closure', taskUnit);
  writeJson(path.join(fx.owner, 'verify.json'), verificationEnvelope(fx, [{ exitCode: 0 }]));
  const partialId = criterionId(taskUnit, 'additional', 'partial');
  const task = build(fx, { ...fx.input,
    additional_criteria: [{ id: 'partial', text: 'two aspects', reference: 'acceptance#partial', type: 'functional', aspects: ['api', 'ui'] }],
    bindings: [bind('verification', 'verify.json', criterionId(taskUnit, 'truth', 0), { check_index: 0 }, 'behavioral'),
      bind('verification', 'verify.json', partialId, { check_index: 0 }, 'behavioral', 'api')],
  });
  writeJson(path.join(fx.owner, 'task.json'), task);
  const aggregate = (unit, childUnit, file) => build(fx, { ...fx.input, unit,
    expected_children: [{ unit: childUnit, delivery: file }] });
  const slice = aggregate(sliceUnit, taskUnit, 'task.json');
  assert.strictEqual(slice.criteria.length, 7);
  // Supplied statuses/pending are never evidence, including at the second level.
  const altered = JSON.parse(JSON.stringify(slice));
  altered.criteria.forEach(item => { item.status = 'verificado'; item.pending = []; });
  writeJson(path.join(fx.owner, 'slice.json'), delivery.finalizeOutput(altered));
  const milestone = aggregate(milestoneUnit, sliceUnit, 'slice.json');
  assert.strictEqual(milestone.criteria.length, 10, JSON.stringify(milestone.diagnostics));
  assert.deepStrictEqual(milestone.diagnostics, []);
  assert.strictEqual(milestone.depth, 2);
  assert.deepStrictEqual(milestone.lineage, [taskUnit, sliceUnit, milestoneUnit].map(delivery.unitKey).sort());
  for (const original of task.criteria) {
    const inherited = byId(milestone, original.id);
    assert.deepStrictEqual(inherited.unit, original.unit);
    assert.deepStrictEqual(inherited.evidence, original.evidence);
    assert.deepStrictEqual(inherited.pending, original.pending);
    assert.strictEqual(inherited.status, original.status);
  }
  assert.strictEqual(byId(milestone, criterionId(taskUnit, 'truth', 0)).status, 'verificado');
  assert.strictEqual(byId(milestone, partialId).status, 'parcialmente verificado');
  assert.strictEqual(byId(milestone, criterionId(taskUnit, 'artifact', 0)).status, 'n\u00e3o verificado');
});

test('child hierarchy and criterion identity reject foreign ownership even with forged lineage', () => {
  const taskUnit = { type: 'task', id: 'T01', milestone: 'M001', slice: 'S01' };
  const sliceUnit = { type: 'slice', id: 'S01', milestone: 'M001' };
  const milestoneUnit = { type: 'milestone', id: 'M001' };
  const fx = fixture('nested-ownership', taskUnit);
  const task = build(fx);
  writeJson(path.join(fx.owner, 'task.json'), task);
  const slice = build(fx, { ...fx.input, unit: sliceUnit, expected_children: [{ unit: taskUnit, delivery: 'task.json' }] });
  const cases = [
    ['foreign milestone criterion', child => { child.criteria[3].unit.milestone = 'M999'; }],
    ['foreign slice criterion', child => { child.criteria[3].unit.slice = 'S99'; }],
    ['foreign task identity', child => { child.criteria[3].unit.id = 'T99'; }],
    ['mismatched criterion ID', child => { child.criteria[3].id = criterionId(taskUnit, 'truth', 99); }],
    ['missing criterion unit', child => { delete child.criteria[3].unit; }],
    ['missing task lineage', child => { child.lineage = [delivery.unitKey(sliceUnit)]; }],
    ['missing child lineage', child => { child.lineage = [delivery.unitKey(taskUnit)]; }],
    ['foreign milestone with matching ID and lineage', child => {
      const item = child.criteria[3]; item.unit.milestone = 'M999';
      item.id = criterionId(item.unit, item.origin, item.index); child.lineage.push(delivery.unitKey(item.unit));
    }],
    ['foreign slice with matching ID and lineage', child => {
      const item = child.criteria[3]; item.unit.slice = 'S99';
      item.id = criterionId(item.unit, item.origin, item.index); child.lineage.push(delivery.unitKey(item.unit));
    }],
  ];
  for (const [label, mutate] of cases) {
    const child = JSON.parse(JSON.stringify(slice)); mutate(child);
    writeJson(path.join(fx.owner, 'slice.json'), delivery.finalizeOutput(child));
    const output = build(fx, { ...fx.input, unit: milestoneUnit,
      expected_children: [{ unit: sliceUnit, delivery: 'slice.json' }] });
    assert.strictEqual(output.criteria.length, 3, label);
    assert(output.diagnostics.some(item => item.startsWith('child_')), label);
  }
  for (const foreign of [{ ...taskUnit, milestone: 'M999' }, { ...taskUnit, slice: 'S99' }, { ...sliceUnit, milestone: 'M999' }]) {
    const child = build(fx, { ...fx.input, unit: foreign });
    writeJson(path.join(fx.owner, 'foreign.json'), child);
    const parentUnit = foreign.type === 'slice' ? milestoneUnit : sliceUnit;
    const output = build(fx, { ...fx.input, unit: parentUnit, expected_children: [{ unit: foreign, delivery: 'foreign.json' }] });
    assert.strictEqual(output.criteria.length, 3, JSON.stringify(foreign));
    assert(output.diagnostics.some(item => item.startsWith('child_unit_hierarchy_invalid:')));
  }
  for (const [label, mutate] of [
    ['foreign task with matching ID and lineage', child => {
      const item = child.criteria[0]; item.unit.id = 'T99';
      item.id = criterionId(item.unit, item.origin, item.index); child.lineage.push(delivery.unitKey(item.unit));
    }],
    ['direct criterion unit mismatch', child => { child.criteria[0].unit.id = 'T99'; }],
    ['direct criterion origin mismatch', child => { child.criteria[0].origin = 'artifact'; }],
    ['direct criterion index mismatch', child => { child.criteria[0].index = 99; }],
    ['direct criterion unit missing', child => { delete child.criteria[0].unit; }],
    ['direct child lineage missing', child => { child.lineage = []; }],
  ]) {
    const child = JSON.parse(JSON.stringify(task)); mutate(child);
    writeJson(path.join(fx.owner, 'direct.json'), delivery.finalizeOutput(child));
    const output = build(fx, { ...fx.input, unit: sliceUnit,
      expected_children: [{ unit: taskUnit, delivery: 'direct.json' }] });
    assert.strictEqual(output.criteria.length, 3, label);
    assert(output.diagnostics.some(item => item.startsWith('child_')), label);
  }
  const tampered = JSON.parse(JSON.stringify(slice)); tampered.criteria[3].text = 'tampered';
  writeJson(path.join(fx.owner, 'slice.json'), tampered);
  const output = build(fx, { ...fx.input, unit: milestoneUnit, expected_children: [{ unit: sliceUnit, delivery: 'slice.json' }] });
  assert(output.diagnostics.some(item => item.startsWith('child_fingerprint_invalid:')));
});

test('parent recomputes child status instead of trusting supplied JSON status', () => {
  const root = tempRoot('child-status'); const owner = path.join(root, 'owner'); const code = path.join(root, 'code'); fs.mkdirSync(owner, { recursive: true }); fs.mkdirSync(code, { recursive: true });
  const parentUnit = { type: 'slice', id: 'S01' }; const childUnit = { type: 'task', id: 'T01', slice: 'S01' };
  write(path.join(owner, 'parent.md'), plan()); write(path.join(owner, 'child.md'), plan());
  let child = delivery.buildDelivery({ schema_version: 1, unit: childUnit, plan: 'child.md', plan_fingerprint: delivery.sha256(plan()), bindings: [] }, { ownerRoot: owner, codeDir: code });
  child.criteria[0].status = 'verificado'; child = delivery.finalizeOutput(child);
  writeJson(path.join(owner, 'child.json'), child);
  const parent = delivery.buildDelivery({ schema_version: 1, unit: parentUnit, plan: 'parent.md', plan_fingerprint: delivery.sha256(plan()), bindings: [], expected_children: [{ unit: childUnit, delivery: 'child.json' }] }, { ownerRoot: owner, codeDir: code });
  assert.strictEqual(byId(parent, criterionId(childUnit, 'truth', 0)).status, 'não verificado');
});

test('legacy child remains an explicit aggregate gap', () => {
  const root = tempRoot('legacy-child'); const owner = path.join(root, 'owner'); const code = path.join(root, 'code'); fs.mkdirSync(owner, { recursive: true }); fs.mkdirSync(code, { recursive: true });
  const parentUnit = { type: 'slice', id: 'S01' }; const childUnit = { type: 'task', id: 'T01', slice: 'S01' };
  write(path.join(owner, 'parent.md'), plan()); write(path.join(owner, 'legacy.md'), '# legacy plan\n');
  const child = delivery.buildDelivery({ schema_version: 1, unit: childUnit, plan: 'legacy.md', plan_fingerprint: delivery.sha256('# legacy plan\n'), bindings: [] }, { ownerRoot: owner, codeDir: code });
  writeJson(path.join(owner, 'legacy-delivery.json'), child);
  const parent = delivery.buildDelivery({ schema_version: 1, unit: parentUnit, plan: 'parent.md', plan_fingerprint: delivery.sha256(plan()), bindings: [], expected_children: [{ unit: childUnit, delivery: 'legacy-delivery.json' }] }, { ownerRoot: owner, codeDir: code });
  assert(parent.diagnostics.some((item) => item.startsWith('child_plan_legacy_or_unstructured:')));
  assert(parent.diagnostics.some((item) => item.includes('child_reported:plan_legacy')));
});

test('tampered child fingerprint is diagnosed', () => {
  const fx = fixture('child-invalid', { type: 'slice', id: 'S01' });
  const childUnit = { type: 'task', id: 'T01', slice: 'S01' };
  const child = delivery.finalizeOutput({ schema_version: 1, generated_by: 'forge-delivery', unit: childUnit, plan: {}, criteria: [], facts: [], diagnostics: [], depth: 0, lineage: [delivery.unitKey(fx.unit)], source_limits: {} });
  child.delivery_fingerprint = 'tampered'; writeJson(path.join(fx.owner, 'child.json'), child);
  const output = build(fx, { ...fx.input, expected_children: [{ unit: childUnit, delivery: 'child.json' }, { unit: childUnit, delivery: 'child.json' }] });
  assert(output.diagnostics.some((item) => item.startsWith('child_fingerprint_invalid:')));
});

test('child cycles, duplicate paths, maximum depth and child count are bounded', () => {
  const fx = fixture('child-bounds', { type: 'slice', id: 'S01' });
  const childUnit = { type: 'task', id: 'T01', slice: 'S01' };
  const cycle = delivery.finalizeOutput({ schema_version: 1, generated_by: 'forge-delivery', unit: childUnit, plan: {}, criteria: [], facts: [], diagnostics: [], depth: 0, lineage: [delivery.unitKey(fx.unit)], source_limits: {} });
  const deepUnit = { type: 'task', id: 'T02', slice: 'S01' };
  const deep = delivery.finalizeOutput({ schema_version: 1, generated_by: 'forge-delivery', unit: deepUnit, plan: {}, criteria: [], facts: [], diagnostics: [], depth: delivery.MAX_DEPTH, lineage: [delivery.unitKey(deepUnit)], source_limits: {} });
  writeJson(path.join(fx.owner, 'cycle.json'), cycle); writeJson(path.join(fx.owner, 'deep.json'), deep);
  const bounded = build(fx, { ...fx.input, expected_children: [
    { unit: childUnit, delivery: 'cycle.json' }, { unit: childUnit, delivery: 'cycle.json' }, { unit: deepUnit, delivery: 'deep.json' },
  ] });
  assert(bounded.diagnostics.some((item) => item.startsWith('child_cycle:')));
  assert(bounded.diagnostics.some((item) => item.startsWith('child_cycle_or_duplicate:')));
  assert(bounded.diagnostics.some((item) => item.startsWith('child_depth_invalid:')));
  const tooMany = build(fx, { ...fx.input, expected_children: Array.from({ length: delivery.MAX_CHILDREN + 1 }, (_, index) => ({ unit: { type: 'task', id: `T${index}` }, delivery: `missing-${index}.json` })) });
  assert(tooMany.diagnostics.includes('children_limit_exceeded'));
});

test('facts do not promote one another and table limits point to full detail', () => {
  const fx = fixture('facts');
  const output = build(fx, { ...fx.input, facts: { implementation: { status: 'concluída', reference: 'commit abc' } } });
  assert.strictEqual(output.facts.find((item) => item.name === 'implementation').status, 'concluída');
  for (const item of output.facts.filter((fact) => fact.name !== 'implementation')) assert.strictEqual(item.status, 'não informado/pendente');
  const markdown = delivery.renderDeliveryMarkdown(output, { tableLimit: 1, detailReference: 'full.json' });
  assert.match(markdown, /critério\(s\) no detalhe integral/); assert.match(markdown, /full\.json/);
});

test('same input produces byte-equivalent delivery without generated timestamp', () => {
  const fx = fixture('deterministic');
  const left = JSON.stringify(build(fx)); const right = JSON.stringify(build(fx));
  assert.strictEqual(left, right); assert(!left.includes('generated_at'));
});

test('CLI reads declared input and prints JSON or Markdown without writing artifacts', () => {
  const fx = fixture('cli'); const inputPath = writeJson(path.join(fx.owner, 'input.json'), fx.input);
  for (const format of ['--json', '--markdown']) {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'forge-delivery.js'), '--input', inputPath, '--owner-root', fx.owner, '--code-dir', fx.code, format], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr); assert(result.stdout.length > 20);
  }
  assert.strictEqual(fs.existsSync(path.join(fx.owner, 'T01-DELIVERY.json')), false);
});

test('v2 delivery accepts single-root legacy artifact and key-link paths', () => {
  const lab = require('./forge-code-roots.test'), f = lab.fixture();
  try {
    const contract = { ...f.contract, code_roots: [f.contract.code_roots[0]] };
    const planText = lab.plan(f.contract).replace(/^roots_schema:.*\n/m, '').replace(/beta::same.txt/g, 'same.txt').replace(/alpha::same.txt/g, 'same.txt').replace('  key_links: []', "  key_links:\n    - from: same.txt\n      to: same.txt\n      via: fixture");
    write(path.join(f.owner, 'PLAN.md'), planText);
    const input = { schema_version: 2, unit: { type: 'task', id: 'T-legacy' }, plan: 'PLAN.md',
      plan_fingerprint: delivery.sha256(planText), execution_contract: contract, bindings: [] };
    const output = delivery.buildDelivery(input, { ownerRoot: f.owner, codeDir: f.a });
    const artifacts = output.criteria.filter(row => row.artifact_path);
    assert(artifacts.length > 0);
    assert(artifacts.every(row => row.artifact_path === 'alpha::same.txt'));
    const link = output.criteria.find(row => row.link_from);
    assert.equal(link.link_from, 'alpha::same.txt');
    assert.equal(link.link_to, 'alpha::same.txt');
    assert(output.criteria.every(row => row.required_roots.includes('alpha')));
    assert.throws(() => delivery.buildDelivery({ ...input, execution_contract: f.contract }, { ownerRoot: f.owner, codeDir: f.a }), /legacy-multiroot-refused/);
  } finally { f.cleanup(); }
});

test('v2 global truths require both roots and reject a substituted identity', () => {
  const lab = require('./forge-code-roots.test'), f = lab.fixture(), contract = f.contract;
  const planText = lab.plan(contract); write(path.join(f.owner, 'PLAN.md'), planText);
  const unit = { type: 'task', id: 'T-roots' }, fingerprint = delivery.sha256(planText);
  const input = { schema_version: 2, unit, plan: 'PLAN.md', plan_fingerprint: fingerprint, execution_contract: contract, bindings: [] };
  for (const root of contract.code_roots) {
    writeJson(path.join(f.owner, root.id + '.json'), { schema_version: 1, kind: 'verification', unit, plan_fingerprint: fingerprint,
      root_id: root.id, root_identity_sha256: root.identity_sha256, execution_contract_sha256: require('./forge-code-roots').digest(contract),
      code_dir: root.path, revision: root.id + '-different-revision', environment: 'fixture', captured_at: new Date().toISOString(),
      result: { passed: true, checks: [{ command: 'observed fixture', exitCode: 0 }] } });
  }
  const binding = id => ({ criterion_id: criterionId(unit, 'truth', 0), coverage: 'behavioral', root_id: id,
    source: { kind: 'verification', path: id + '.json', check_index: 0 } });
  input.bindings = [binding('alpha')];
  const build = () => delivery.buildDelivery(input, { ownerRoot: f.owner, codeDir: f.a });
  assert.notStrictEqual(build().criteria[0].status, 'verificado');
  input.bindings.push(binding('beta')); assert.strictEqual(build().criteria[0].status, 'verificado');
  const source = JSON.parse(fs.readFileSync(path.join(f.owner, 'beta.json'))); source.root_identity_sha256 = 'forged';
  writeJson(path.join(f.owner, 'beta.json'), source); assert.notStrictEqual(build().criteria[0].status, 'verificado'); f.cleanup();
});

test('documentary capture is distinct from behavior and requires bound independent review provenance', () => {
  const fx=fixture('documentary'), id=criterionId(fx.unit,'truth',0);
  const criterion=delivery.inventoryPlan(fx.planText,'task/PLAN.md',fx.unit).criteria.find(row=>row.id===id);
  const capture={schema_version:1,original_manifest_sha256:'a'.repeat(64),original_result_sha256:'b'.repeat(64),
    original_receipt_sha256:'c'.repeat(64),review_reference:'review:fixture',reviewer:'reviewer',producer:'worker',
    criteria:[{criterion_id:id,text:criterion.text,eligibility:'documentary',status:'met',
      rationale:'The fixture criterion requires documentary review.',evidence:'Exact content reviewed.',
      documents:[{path:'doc.md',sha256:'d'.repeat(64)}]}]};
  const emit=value=>{const payload=structuredClone(value);payload.fingerprint=delivery.fingerprint(payload);
    writeJson(path.join(fx.owner,'documentary.json'),artifactEnvelope(fx,[],{documentary:payload}));};
  fx.input.bindings=[bind('artifact','documentary.json',id,{property:'documentary'},'documentary')];
  emit(capture);let result=byId(build(fx),id);assert.equal(result.status,'verificado');
  const documentaryBytes = JSON.parse(fs.readFileSync(path.join(fx.owner, 'documentary.json'), 'utf8'));
  assert.deepStrictEqual(delivery.buildDelivery(fx.input, { ownerRoot: fx.owner, codeDir: fx.code,
    sourceEnvelopes: { 'documentary.json': documentaryBytes } }), build(fx));
  assert.equal(result.evidence[0].coverage,'documentary');
  for(const mutate of [value=>{value.reviewer=value.producer;},value=>{value.criteria[0].text='foreign';},
    value=>{value.criteria[0].eligibility='behavioral';},value=>{value.criteria[0].documents=[];},
    value=>{value.original_manifest_sha256='bad';},value=>{value.criteria=[null];},value=>{value.criteria[0].documents=[null];}]) {
    const changed=structuredClone(capture);mutate(changed);emit(changed);
    assert.notEqual(byId(build(fx),id).status,'verificado');
  }
  emit(capture);const source=JSON.parse(fs.readFileSync(path.join(fx.owner,'documentary.json')));
  source.documentary.criteria[0].evidence='changed without recapture';writeJson(path.join(fx.owner,'documentary.json'),source);
  assert.notEqual(byId(build(fx),id).status,'verificado');
  writeJson(path.join(fx.owner,'documentary.json'),artifactEnvelope(fx,[]));
  assert.notEqual(byId(build(fx),id).status,'verificado','coverage label alone is never proof');
});

test('mixed obligations are AND tuples, survive missing bindings and aggregate fail closed', () => {
  const fx=fixture('mixed-obligations',{type:'task',id:'T01',milestone:'M001',slice:'S01'}),id=criterionId(fx.unit,'truth',0);
  const criterion=delivery.inventoryPlan(fx.planText,'task/PLAN.md',fx.unit).criteria.find(c=>c.id===id);
  const required=[{aspect:criterion.aspects[0],root_id:'alpha',coverage:'behavioral'},{aspect:criterion.aspects[0],root_id:'alpha',coverage:'documentary'}];
  const observation=coverage=>({aspect:criterion.aspects[0],root_id:'alpha',coverage,positive:true,negative:false,limitations:[],reasons:[],revision:'same'});
  const classify=observations=>delivery.classifyCriterion({...criterion,required_coverages:required,observations});
  assert.notEqual(classify([observation('behavioral')]).status,'verificado');
  assert.notEqual(classify([observation('documentary')]).status,'verificado');
  assert.equal(classify([observation('behavioral'),observation('documentary')]).status,'verificado');
  assert.notEqual(classify([observation('behavioral'),{...observation('documentary'),root_id:'beta'}]).status,'verificado','no Cartesian substitution');
  assert.notEqual(classify([observation('behavioral'),{...observation('documentary'),negative:true}]).status,'verificado');
  assert.notEqual(classify([observation('behavioral'),{...observation('documentary'),revision:'foreign'}]).status,'verificado');
  writeJson(path.join(fx.owner,'verify.json'),verificationEnvelope(fx,[{exitCode:0}],{root_id:'alpha'}));
  fx.input.bindings=[{...bind('verification','verify.json',id,{check_index:0},'behavioral'),required_coverages:required}];
  let output=build(fx);assert.deepStrictEqual(byId(output,id).required_coverages,required);
  assert.notEqual(byId(output,id).status,'verificado','removing documentary binding retains obligation on behavioral binding');
  fx.input.bindings[0].source.path='missing.json';output=build(fx);
  assert.deepStrictEqual(byId(output,id).required_coverages,required,'source failure cannot erase obligation');
  fx.input.bindings[0].required_coverages=[{...required[0],coverage:'arbitrary'}];
  assert(build(fx).diagnostics.some(d=>d.startsWith('binding_required_coverages_invalid')));
  const child=build(fx,{...fx.input,bindings:[]});
  child.criteria[0]=classify([observation('behavioral'),observation('documentary')]);
  const aggregate=()=>build(fx,{...fx.input,bindings:[],unit:{type:'slice',id:'S01',milestone:'M001'},
    expected_children:[{unit:fx.unit,delivery:'mixed-child.json'}]});
  writeJson(path.join(fx.owner,'mixed-child.json'),delivery.finalizeOutput(child));
  assert.equal(byId(aggregate(),id).status,'verificado');
  child.criteria[0].evidence=child.criteria[0].evidence.filter(row=>row.coverage!=='documentary');
  child.criteria[0].status='verificado';child.criteria[0].pending=[];
  writeJson(path.join(fx.owner,'mixed-child.json'),delivery.finalizeOutput(child));
  assert.notEqual(byId(aggregate(),id).status,'verificado','aggregation recomputes mixed obligation despite claimed green status');
  child.criteria[0].required_coverages=[{...required[0],coverage:'unsupported'}];
  writeJson(path.join(fx.owner,'mixed-child.json'),delivery.finalizeOutput(child));
  assert(aggregate().diagnostics.some(d=>d.includes('child_required_coverages_invalid')));
});

function summaryDelivery(criteria) {
  return { unit: { id: 'T01' }, criteria, diagnostics: ['plan_legacy'],
    facts: ['implementation', 'ci', 'review', 'merge', 'installation', 'human_acceptance'].map((name) => ({ name, status: 'não informado/pendente' })) };
}
const HISTORICAL_SECTION = [
  '## Entrega por critério', '', 'Detalhe integral reconstruível: T01-DELIVERY.json', '',
  '| Critério | Situação | Evidência | Ambiente exercitado | Pendência/limite |', '|---|---|---|---|---|',
  '| T01#b — z (p#2) | não verificado | nenhuma | não informado | falta |',
  '| T01#a — x &#124; y (p#1) | verificado | nenhuma | não informado | nenhuma |',
  '', '### Fatos independentes', '', '| Fato | Situação | Referência |', '|---|---|---|',
  ...['Implementação', 'CI', 'Revisão', 'Merge', 'Instalação', 'Aceite humano'].map((label) => `| ${label} | não informado/pendente | não informado |`),
  '', 'Diagnósticos: plan&#95;legacy.', ''].join('\n');

test('summary:false keeps the historical section bytes and the default inserts only the summary below the title', () => {
  const output = summaryDelivery([
    { id: 'T01#a', text: 'x | y', reference: 'p#1', status: 'verificado', evidence: [], pending: [] },
    { id: 'T01#b', text: 'z', reference: 'p#2', status: 'não verificado', evidence: [], pending: ['falta'] }]);
  const before = JSON.stringify(output);
  assert.strictEqual(delivery.renderDeliveryMarkdown(output, { summary: false }), HISTORICAL_SECTION);
  const markdown = delivery.renderDeliveryMarkdown(output);
  const summary = 'Resumo: 1 verificado(s), 0 parcialmente verificado(s) e 1 não verificado(s) de 2 critério(s). Pendências: T01#b.'
    + ' Fatos: Implementação — não informado/pendente; CI — não informado/pendente; Revisão — não informado/pendente;'
    + ' Merge — não informado/pendente; Instalação — não informado/pendente; Aceite humano — não informado/pendente. Um fato não implica outro.';
  assert.strictEqual(markdown, HISTORICAL_SECTION.replace('## Entrega por critério\n\n', `## Entrega por critério\n\n${summary}\n\n`));
  assert(markdown.startsWith('## Entrega por critério\n\nResumo: '));
  assert.strictEqual(JSON.stringify(output), before, 'rendering never changes the delivery');
  assert(fs.readFileSync(path.join(__dirname, 'forge-delivery.js'), 'utf8').includes('documentaryObservation'));
  process.stdout.write('PASS delivery summary insertion: summary:false keeps historical bytes, default adds only the Resumo paragraph under the title\n');
});

test('delivery summary counts statuses, names up to three pending IDs and keeps the six facts independent', () => {
  const statuses = ['não verificado', 'parcialmente verificado', 'verificado', 'não verificado', 'não verificado', 'verificado'];
  const output = summaryDelivery(statuses.map((status, index) => ({ id: `T01|c${index}*`, text: `t${index}`, reference: `p#${index}`, status, evidence: [], pending: [] })));
  output.facts[0] = { name: 'implementation', status: 'concluída <b>', reference: 'commit abc' };
  const paragraph = delivery.renderDeliveryMarkdown(output, { detailReference: 'full.json' }).split('\n')[2];
  assert(paragraph.startsWith('Resumo: 2 verificado(s), 1 parcialmente verificado(s) e 3 não verificado(s) de 6 critério(s).'));
  assert(paragraph.includes(' Pendências: T01&#124;c0&#42;, T01&#124;c3&#42;, T01&#124;c4&#42; e mais 1 em full.json.'), paragraph);
  assert(paragraph.includes('Implementação — concluída &lt;b&gt;; CI — não informado/pendente;'));
  for (const label of ['Implementação', 'CI', 'Revisão', 'Merge', 'Instalação', 'Aceite humano']) assert(paragraph.includes(`${label} — `), label);
  assert(paragraph.endsWith('. Um fato não implica outro.'));
  assert(!paragraph.includes('|') && !paragraph.includes('<b>'));
  const fx = fixture('summary-real');
  const built = build(fx); const fingerprint = built.fingerprint; const bytes = JSON.stringify(built);
  const real = delivery.renderDeliveryMarkdown(built);
  assert(real.includes(`Resumo: 0 verificado(s), 0 parcialmente verificado(s) e ${built.criteria.length} não verificado(s) de ${built.criteria.length} critério(s).`));
  assert.strictEqual(JSON.stringify(build(fx)), bytes); assert.strictEqual(built.fingerprint, fingerprint);
  const verified = summaryDelivery([{ id: 'T01#a', text: 'x', reference: 'p', status: 'verificado', evidence: [], pending: [] }]);
  assert(delivery.renderDeliveryMarkdown(verified).includes(' Pendências: nenhuma. '));
  process.stdout.write('PASS delivery summary content: status counts, at most three pending IDs, six separate facts and the independence sentence, escaped\n');
});

test('issue 533: sidecar empty_function_body advisory republishes a provable delivery, fail closed', () => {
  // Issue 533: a published sidecar delivery whose only unproven criterion is an
  // empty_function_body false positive gets the narrow #284 disposition.
  const assert = require('assert'), fs = require('fs'), path = require('path'), crypto = require('crypto');
  const roots = require('./forge-code-roots'), delivery = require('./forge-delivery'), advisory = require('./forge-sidecar-artifact-advisory');
  const lab = require('./forge-code-roots.test');
  const hash = b => crypto.createHash('sha256').update(b).digest('hex');
  const M = 'M001', S = 'S01', T = 'T01', unit = { type: 'task', id: T, slice: S, milestone: M };
  const base = `.gsd/milestones/${M}/slices/${S}/tasks/${T}`;
  const LINE = ' ✓ test/lib.test.js (3 tests) 12ms';

  function fixture(label, { flags, extraUnproven = false, line = LINE, testSource, artifact = 'src/prelude.js', capture } = {}) {
    const l = lab.laboratory('i533-' + label), owner = path.join(l.dir, 'owner'); fs.mkdirSync(owner);
    const code = lab.checkout(path.join(l.dir, 'code', 'same'));
    const contract = roots.validateContract({ schema_version: 2, owner, primary_root_id: 'alpha', code_roots: [{ id: 'alpha', path: code }] });
    fs.mkdirSync(path.join(code, 'src')); fs.mkdirSync(path.join(code, 'test'));
    fs.writeFileSync(path.join(code, 'src', 'prelude.js'), "module.exports = String.raw`\nfunction clearTimeout() {}\nfunction setTimeout() { return 0; }\n`;\n");
    fs.writeFileSync(path.join(code, 'src', 'oracle.js'), "const PRELUDE = require('./prelude.js');\nmodule.exports = () => PRELUDE.length;\n");
    fs.writeFileSync(path.join(code, 'test', 'lib.test.js'), testSource || "const run = require('../src/oracle.js');\nrequire('assert').ok(run() > 0);\n");
    const root = contract.code_roots[0];
    const planText = `---\nid: ${T}\ntier: standard\neffort: medium\ndepends: []\nroots_schema: 2\nprimary_root_id: alpha\ncode_roots:\n  - id: alpha\n    path: '${root.path.replace(/\\/g, '/')}'\n    vcs: ${root.vcs}\n`
      + `writes:\n  - 'alpha::src/prelude.js'\n  - 'alpha::src/oracle.js'\n  - 'alpha::test/lib.test.js'\nexpected_output:\n  - 'alpha::src/prelude.js'\n`
      + `must_haves:\n  truths:\n    - 'The oracle evaluates the prelude.'\n  artifacts:\n    - path: 'alpha::${artifact}'\n      provides: 'Prelude source'\n      min_lines: 1\n`
      + (extraUnproven ? `    - path: 'alpha::src/oracle.js'\n      provides: 'Oracle'\n      min_lines: 1\n` : '')
      + `  key_links: []\n---\n## Description\nPrelude.\n## Steps\n1. Apply.\n## Must-Haves\nAll.\n## Standards\nExisting.\n## Files to Change\nsrc.\n`;
    const dir = path.join(owner, ...base.split('/')); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${T}-PLAN.md`), planText);
    const fingerprint = delivery.sha256(planText), common = { schema_version: 1, unit, plan_fingerprint: fingerprint, root_id: 'alpha',
      root_identity_sha256: root.identity_sha256, execution_contract_sha256: roots.digest(contract), code_dir: root.path, revision: 'r1',
      workspace: { dirty: false }, environment: 'fixture', captured_at: new Date().toISOString() };
    const verificationRef = `${base}/${T}-VERIFICATION-alpha-ENVELOPE.json`, artifactRef = `${base}/${T}-ARTIFACT-alpha-ENVELOPE.json`;
    fs.writeFileSync(path.join(owner, ...verificationRef.split('/')), JSON.stringify({ ...common, kind: 'verification',
      result: { passed: true, checks: [{ command: 'npm test', exitCode: 0, stdout: `\n RUN\n${line}\n Test Files  1 passed (1)\n`, ...capture }] } }));
    const flag = flags || [{ level: 'substantive', regex_name: 'empty_function_body', line_number: 2, matched_text: 'function clearTimeout() {}', path: 'src/prelude.js' }];
    const rows = [{ path: `alpha::${artifact}`, exists: true, substantive: false, wired: true, flags: flag }];
    if (extraUnproven) rows.push({ path: 'alpha::src/oracle.js', exists: true, substantive: false, wired: true, flags: [{ level: 'substantive', reason: 'below_min_lines' }] });
    fs.writeFileSync(path.join(owner, ...artifactRef.split('/')), JSON.stringify({ ...common, kind: 'artifact', result: { rows } }));
    const input = { schema_version: 2, unit, plan: `${base}/${T}-PLAN.md`, plan_fingerprint: fingerprint, execution_contract: contract,
      bindings: [{ criterion: { kind: 'truth', index: 0 }, coverage: 'behavioral', source: { kind: 'verification', check_index: 0, path: verificationRef } },
        ...rows.map((_, index) => ({ criterion: { kind: 'artifact', index }, coverage: 'structural', source: { kind: 'artifact', row_index: index, property: 'substantive', path: artifactRef } }))],
      expected_children: [] };
    const output = delivery.buildDelivery(input, { ownerRoot: owner, codeDir: root.path });
    fs.writeFileSync(path.join(dir, `${T}-DELIVERY-INPUT.json`), `${JSON.stringify(input, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, `${T}-DELIVERY.json`), `${JSON.stringify(output, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, `${T}-SUMMARY.md`), `---\nstatus: done\n---\n\n# ${T} Summary\n\nDone.\n\n`
      + delivery.renderDeliveryMarkdown(output, { detailReference: `./${T}-DELIVERY.json`, summary: false }));
    const live = { cwd: owner, milestone: M, slice: S, task: T, assertAuthority() {}, attestStoppedWriter: () => true, readPendingQuestions: () => [] };
    return { ...l, owner, code, dir, output, live, file: name => path.join(dir, `${T}-${name}`) };
  }
  const review = (challenge, patch = {}) => ({ reference: 'review:fixture-533', reviewer: 'reviewer', producer: 'worker', pending_questions: [],
    input_sha256: challenge.input_sha256, delivery_sha256: challenge.delivery_sha256, summary_sha256: challenge.summary_sha256,
    criteria: challenge.criteria.map(c => ({ criterion_id: c.criterion_id, artifact_sha256: c.artifact_sha256, flags_sha256: c.flags_sha256,
      rationale: 'Inert timer inside the String.raw prelude source required by the security checklist.',
      evidence: [{ check_index: 0, stdout_line: LINE, test_path: 'alpha::test/lib.test.js' }] })), ...patch });
  const snapshot = f => ['DELIVERY-INPUT.json', 'DELIVERY.json', 'SUMMARY.md'].map(n => hash(fs.readFileSync(f.file(n))));

  function main() {
    let f = fixture('main');
    try {
      assert.equal(f.output.criteria.find(c => c.origin === 'artifact').status, 'não verificado');
      const before = snapshot(f);
      for (const missing of ['assertAuthority', 'attestStoppedWriter', 'readPendingQuestions'])
        assert.throws(() => advisory.inspect({ ...f.live, [missing]: undefined }), /live-authority-required/);
      assert.throws(() => advisory.inspect({ ...f.live, attestStoppedWriter: () => 'true' }), /writer-not-stopped/);
      assert.throws(() => advisory.inspect({ ...f.live, readPendingQuestions: () => [{ id: 'q' }] }), /pending-questions/);
      const challenge = advisory.inspect(f.live);
      assert.equal(challenge.criteria.length, 1); assert.deepEqual(challenge.criteria[0].checks, [{ check_index: 0, command: 'npm test' }]);
      assert.throws(() => advisory.apply(f.live), /independent-review-required/);
      const refuse = (patch, pattern) => assert.throws(() => advisory.apply({ ...f.live, attestReview: c => patch(review(c)) }), pattern);
      refuse(r => ({ ...r, reviewer: 'worker' }), /independent-review-required/);
      refuse(r => ({ ...r, pending_questions: ['open'] }), /independent-review-required/);
      refuse(r => ({ ...r, delivery_sha256: '0'.repeat(64) }), /independent-review-required/);
      refuse(r => { r.criteria[0].flags_sha256 = 'x'; return r; }, /review-binding/);
      refuse(r => { r.criteria[0].evidence[0].stdout_line = ' ✓ test/lib.test.js invented'; return r; }, /evidence-unobserved/);
      refuse(r => { r.criteria[0].evidence[0].stdout_line = ' Test Files  1 passed (1)'; return r; }, /test-unnamed/);
      refuse(r => { r.criteria[0].evidence[0].check_index = 1; return r; }, /evidence-unobserved/);
      refuse(r => { r.criteria[0].evidence[0].test_path = 'alpha::src/oracle.js'; return r; }, /test-unnamed/);
      assert.deepEqual(snapshot(f), before, 'refusals never write');
      console.log('PASS sidecar advisory requires live authority, independent bound review and observed named sealed lines');
      const applied = advisory.apply({ ...f.live, attestReview: c => review(c) });
      assert.equal(applied.status, 'applied');
      const input = JSON.parse(fs.readFileSync(f.file('DELIVERY-INPUT.json'))), stored = JSON.parse(fs.readFileSync(f.file('DELIVERY.json')));
      assert(stored.criteria.every(c => c.status === 'verificado' && !c.pending.length));
      const rebuilt = delivery.buildDelivery(input, { ownerRoot: f.owner, codeDir: f.code });
      assert.equal(rebuilt.delivery_fingerprint, stored.delivery_fingerprint, 'the completion gate rebuild matches');
      const bindings = input.bindings.filter(b => b.criterion?.kind === 'artifact');
      assert.deepEqual(bindings.map(b => [b.coverage, b.source.kind, b.source.property || b.source.check_index]), [['structural', 'artifact', 'exists'], ['behavioral', 'verification', 0]]);
      assert(bindings.every(b => b.advisory_disposition.flags[0].regex_name === 'empty_function_body' && b.advisory_disposition.review_reference === 'review:fixture-533'));
      assert.equal(input.artifact_advisory.original_delivery_sha256, before[1]);
      const artifact = JSON.parse(fs.readFileSync(path.join(f.owner, ...`${base}/${T}-ARTIFACT-alpha-ENVELOPE.json`.split('/'))));
      assert.equal(artifact.result.rows[0].substantive, false, 'original flags and capture stay unchanged');
      assert(fs.readFileSync(f.file('SUMMARY.md'), 'utf8').startsWith(`---\nstatus: done\n---\n\n# ${T} Summary\n\nDone.\n\n`));
      assert(fs.readFileSync(f.file('SUMMARY.md'), 'utf8').endsWith(delivery.renderDeliveryMarkdown(stored, { detailReference: `./${T}-DELIVERY.json`, summary: false })));
      const appliedHashes = snapshot(f);
      assert.throws(() => advisory.apply({ ...f.live, attestReview: () => { throw new Error('review revoked'); } }), /review revoked/);
      assert.deepEqual(snapshot(f), appliedHashes, 'revoked live review never writes');
      let reattestations = 0;
      assert.equal(advisory.apply({ ...f.live, attestReview: c => { reattestations++; return review(c); } }).status, 'already-applied');
      assert.equal(reattestations, 1, 'idempotence still requires live cached-review attestation');
      const tampered = structuredClone(input); tampered.bindings[1].source.property = 'wired';
      fs.writeFileSync(f.file('DELIVERY-INPUT.json'), JSON.stringify(tampered));
      const tamperedHashes = snapshot(f);
      assert.throws(() => advisory.apply({ ...f.live, attestReview: c => review(c) }), /resume-drift/);
      assert.deepEqual(snapshot(f), tamperedHashes, 'tampered binding never writes');
      assert.throws(() => advisory.inspect(f.live), /already-applied/);
      console.log('PASS applied disposition republishes a delivery the completion gate rebuilds as verified, retaining the original flags');
    } finally { f.cleanup(); }
    f = fixture('resume');
    try {
      const original = fs.readFileSync(f.file('DELIVERY.json'));
      advisory.apply({ ...f.live, attestReview: c => review(c) });
      const summary = fs.readFileSync(f.file('SUMMARY.md')), final = fs.readFileSync(f.file('DELIVERY.json'));
      fs.writeFileSync(f.file('DELIVERY.json'), original);
      let resumedReviews = 0;
      const resumed = advisory.apply({ ...f.live, attestReview: c => { resumedReviews++; return review(c); } });
      assert.equal(resumedReviews, 1, 'interrupted publication re-attests the original review');
      assert.equal(resumed.resumed, true); assert(fs.readFileSync(f.file('DELIVERY.json')).equals(final)); assert(fs.readFileSync(f.file('SUMMARY.md')).equals(summary));
      fs.writeFileSync(f.file('DELIVERY.json'), '{"forged":true}\n');
      assert.throws(() => advisory.apply({ ...f.live, attestReview: c => review(c) }), /resume-drift|json-invalid|delivery/);
      console.log('PASS interrupted publication resumes only from the original or final projection');
    } finally { f.cleanup(); }
    for (const [label, flags] of [['forged-marker', undefined], ['forged-other-flag', [{ level: 'substantive', regex_name: 'todo_comment', line_number: 2 }]]]) {
      f = fixture(label, { flags });
      try {
        const forged = JSON.parse(fs.readFileSync(f.file('DELIVERY-INPUT.json')));
        const current = snapshot(f);
        forged.bindings[1].source.property = 'exists';
        forged.artifact_advisory = { schema_version: 1, issue: 533, summary_prefix_length: 0,
          original_input_sha256: current[0], original_delivery_sha256: current[1], original_summary_sha256: current[2] };
        if (flags) {
          const saved = Buffer.from(JSON.stringify({ schema_version: 1,
            input: fs.readFileSync(f.file('DELIVERY-INPUT.json'), 'utf8'),
            delivery: fs.readFileSync(f.file('DELIVERY.json'), 'utf8'), summary: fs.readFileSync(f.file('SUMMARY.md'), 'utf8') }) + '\n');
          fs.writeFileSync(f.file('DELIVERY-INPUT.json') + '.artifact-advisory-original.json', saved);
          forged.artifact_advisory.original_snapshot_sha256 = hash(saved);
        }
        fs.writeFileSync(f.file('DELIVERY-INPUT.json'), JSON.stringify(forged));
        const before = snapshot(f);
        let reviews = 0;
        assert.throws(() => advisory.apply({ ...f.live, attestReview: () => { reviews++; throw new Error('must not authorize forged marker'); } }), flags ? /ineligible/ : /file-missing|resume-drift|must not authorize/);
        assert.equal(reviews, 0, 'forged marker and ineligible original fail before live approval');
        assert.deepEqual(snapshot(f), before, 'current-hash marker is never approval');
        assert.equal(fs.existsSync(f.file('DELIVERY-INPUT.json') + '.artifact-advisory-original.json'), !!flags);
      } finally { f.cleanup(); }
    }
    f = fixture('intermediate-junction', { testSource: "require('../src/link/oracle.js');\n" });
    try {
      // Keep the external target in the laboratory, outside this code root.
      const target = path.join(path.dirname(f.code), 'external-advisory');
      fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'oracle.js'), "require('../prelude.js');\n");
      fs.symlinkSync(target, path.join(f.code, 'src', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      const before = snapshot(f);
      assert.throws(() => advisory.apply({ ...f.live, attestReview: c => review(c) }), /source-link|source-symlink|path-link|outside-root/);
      assert.deepEqual(snapshot(f), before, 'intermediate directory link never proves the root artifact');
    } finally { f.cleanup(); }
    for (const [label, options, pattern] of [
      ['other-flag', { flags: [{ level: 'substantive', regex_name: 'todo_comment', line_number: 2 }] }, /ineligible/],
      ['reason-flag', { flags: [{ level: 'substantive', regex_name: 'empty_function_body', line_number: 2, reason: 'x' }] }, /ineligible/],
      ['other-unproven', { extraUnproven: true }, /ineligible/],
      ['stale-line', { flags: [{ level: 'substantive', regex_name: 'empty_function_body', line_number: 1, matched_text: 'function clearTimeout() {}' }] }, /source-changed/],
    ]) {
      f = fixture(label, options);
      try { assert.throws(() => advisory.inspect(f.live), pattern, label); } finally { f.cleanup(); }
    }
    // A test-file artifact can use a passing line for the exact file as its witness.
    const refusedLines = [
      ' ✓ other/lib.test.js (1 test) 2ms',
      ' ✓ test/not-lib.test.js (1 test) 2ms',
      ' ↓ test/lib.test.js (2 tests | 2 skipped)',
      ' ✓ test/lib.test.js (2 tests | 2 skipped) 2ms',
    ];
    const ownTest = { artifact: 'test/lib.test.js',
      testSource: "const provide = () => {};\nrequire('assert').ok(typeof provide === 'function');\n",
      flags: [{ level: 'substantive', regex_name: 'empty_function_body', line_number: 1, matched_text: 'const provide = () => {};', path: 'test/lib.test.js' }] };
    const jestLine = ' PASS .\\test\\lib.test.js (1.5 s)';
    f = fixture('self-test', { ...ownTest, line: [LINE, jestLine, ...refusedLines].join('\n') });
    try {
      const before = snapshot(f);
      assert.throws(() => advisory.apply({ ...f.live, attestReview: c => { const r = review(c); r.criteria[0].evidence[0].stdout_line = ' ✓ test/other.test.js (1 test) 2ms'; return r; } }), /evidence-unobserved/);
      for (const line of refusedLines) {
        assert.throws(() => advisory.apply({ ...f.live, attestReview: c => {
          const r = review(c); r.criteria[0].evidence[0].stdout_line = line; return r;
        } }), /test-unnamed/, line);
      }
      assert.deepEqual(snapshot(f), before, 'a line not observed for the test file never writes');
      assert.equal(advisory.apply({ ...f.live, attestReview: c => {
        const r = review(c), evidence = r.criteria[0].evidence;
        evidence.push({ ...evidence[0], stdout_line: jestLine });
        return r;
      } }).status, 'applied');
      const stored = JSON.parse(fs.readFileSync(f.file('DELIVERY.json')));
      assert(stored.criteria.every(c => c.status === 'verificado' && !c.pending.length));
      const input = JSON.parse(fs.readFileSync(f.file('DELIVERY-INPUT.json')));
      assert(input.bindings.some(binding => binding.evidence_limit?.includes('the exact artifact test file')));
      console.log('PASS a test-file artifact is witnessed by its own observed named line');
    } finally { f.cleanup(); }
    const cutLine = 'PASS test/lib.test.js';
    const truncated = { stdout: `\n${cutLine}\n…[truncated]`, stdout_truncated: true };
    const reviewCut = c => { const r = review(c); r.criteria[0].evidence[0].stdout_line = cutLine; return r; };
    f = fixture('self-test-truncated', { ...ownTest, capture: truncated });
    try {
      const before = snapshot(f);
      assert.throws(() => advisory.apply({ ...f.live, attestReview: reviewCut }), /test-unnamed/);
      assert.deepEqual(snapshot(f), before, 'a displayed line fragment never writes');
    } finally { f.cleanup(); }
    f = fixture('self-test-retained', { ...ownTest, capture: { ...truncated, observed_stdout_lines: [cutLine] } });
    try { assert.equal(advisory.apply({ ...f.live, attestReview: reviewCut }).status, 'applied'); } finally { f.cleanup(); }
    f = fixture('self-non-test', { artifact: 'src/oracle.js',
      flags: [{ level: 'substantive', regex_name: 'empty_function_body', line_number: 2, matched_text: 'module.exports', path: 'src/oracle.js' }] });
    try {
      const before = snapshot(f);
      assert.throws(() => advisory.apply({ ...f.live, attestReview: c => { const r = review(c); r.criteria[0].evidence[0].test_path = 'alpha::src/oracle.js'; return r; } }), /test-unnamed/);
      assert.deepEqual(snapshot(f), before, 'a non-test artifact never witnesses itself');
    } finally { f.cleanup(); }
    f = fixture('unrelated-test', { testSource: "require('assert').ok(true);\n" });
    try { assert.throws(() => advisory.apply({ ...f.live, attestReview: c => review(c) }), /test-unrelated/); } finally { f.cleanup(); }
    console.log('PASS closed regex list, other unproven criteria, stale lines and unrelated tests refuse');
  }
    main();
});

for (const root of roots) { try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {} }
process.stdout.write(`\n${passed} passed, ${skipped} skipped\n`);
