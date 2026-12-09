'use strict';
// Issue 533: the issue-284 disposition for a heuristic `empty_function_body`
// false positive, for a milestone execute-task whose canonical delivery was
// already published by the unit sidecar (including a linked reentry and a run
// finished by forge-sidecar-verification-successor). Without it the only binding
// of that artifact is the structural `substantive` property, so `complete` of the
// same begin refuses with delivery-criteria-unproven and no canonical proof exists.
//
// Fail closed and narrow: only own-unit artifact criteria whose sole unproven
// evidence is a `substantive` binding failed by a closed list of regex names are
// eligible; every other unproven criterion refuses. Proof is structural existence
// plus named lines actually observed in a passing sealed check of the same root,
// whose named test is the artifact itself or statically reaches it. Live owner callbacks and an
// independent review adapter are required; imported JSON flags are never authority.
// The original flags, plan, captures and source stay unchanged; no provider runs.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { stripVTControlCharacters } = require('node:util');
const delivery = require('./forge-delivery'), roots = require('./forge-code-roots');

const ADVISORY_REGEX_NAMES = new Set(['empty_function_body']);
const MAX_JSON = 8 * 1024 * 1024, MAX_SOURCE = 1024 * 1024, MAX_CRITERIA = 16, MAX_EVIDENCE = 8, MAX_GRAPH_FILES = 32, MAX_GRAPH_DEPTH = 4;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LIMIT = 'Flag heurística mantida visível; comportamento provado só por linhas nomeadas observadas em check selado aprovado da mesma raiz, com revisão independente; sem alegação de CI remoto ou UAT.';
const EVIDENCE_LIMIT = 'Named line observed in a passing sealed local check whose named test statically reaches the artifact; independent review; no remote CI or UAT claim.';
const SELF_TEST_LIMIT = 'Passing line for the exact artifact test file observed in a sealed local check; independent review; no remote CI or UAT claim.';
const fail = code => { throw Object.assign(new Error(code), { code }); };
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const text = value => typeof value === 'string' && value.trim().length > 0;
const native = () => require('./forge-native-recovery-delivery');

function readStable(file, max) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { fail('sidecar-artifact-advisory-file-missing'); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > max) fail('sidecar-artifact-advisory-file-invalid');
  // Reject parent junctions as well as final-component links before any read.
  if (roots.key(fs.realpathSync.native(file)) !== roots.key(path.resolve(file))) fail('sidecar-artifact-advisory-source-link');
  const read = require('./forge-autonomy-sources').readBoundedStableFile(file, max, { expectedReal: path.resolve(file) });
  if (read.error) fail('sidecar-artifact-advisory-file-unstable');
  return read.buffer;
}
function json(bytes) { try { return JSON.parse(bytes.toString('utf8')); } catch { return fail('sidecar-artifact-advisory-json-invalid'); } }
function writeAtomic(file, content) {
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, content); fs.renameSync(temporary, file); } catch (error) { try { fs.unlinkSync(temporary); } catch { /* absent */ } throw error; }
}
function liveAuthority({ assertAuthority, attestStoppedWriter, readPendingQuestions }) {
  if ([assertAuthority, attestStoppedWriter, readPendingQuestions].some(fn => typeof fn !== 'function')) fail('sidecar-artifact-advisory-live-authority-required');
  return () => {
    assertAuthority();
    if (attestStoppedWriter() !== true) fail('sidecar-artifact-advisory-writer-not-stopped');
    const pending = readPendingQuestions();
    if (!Array.isArray(pending) || pending.length) fail('sidecar-artifact-advisory-pending-questions');
  };
}

// Static relative-import reachability inside one code root. Bounded, no
// execution and no module resolution beyond literal relative specifiers.
const STEM = /\.(?:[cm]?[jt]sx?)$/;
const SELF_TEST = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
function namesPassingTestFile(check, line, relative) {
  const displayed = typeof check.stdout === 'string' ? check.stdout.split(/\r?\n/) : [];
  // Truncation inserts a marker after a byte prefix that can end mid-line.
  if (displayed.at(-1) === '…[truncated]' && displayed.at(-2) === line && !displayed.slice(0, -2).includes(line)
      && !native().isObservedTestLine({ ...check, stdout: undefined }, line)) return false;
  const output = stripVTControlCharacters(line).trim();
  const vitest = /^[✓√]\s+(.+?)\s+\((\d+) tests?(?:\s+\|\s+(\d+) skipped)?\)(?:\s+\d+(?:\.\d+)?\s*(?:ms|s))?$/.exec(output);
  if (vitest && Number(vitest[2]) <= Number(vitest[3] || 0)) return false;
  const jest = /^PASS\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\))?$/.exec(output);
  const named = (vitest || jest)?.[1];
  return named?.replace(/\\/g, '/').replace(/^\.\//, '') === relative;
}

function reaches(rootPath, fromRelative, targetRelative) {
  const target = targetRelative.replace(STEM, ''), seen = new Set([fromRelative]);
  let frontier = [fromRelative];
  for (let depth = 0; depth < MAX_GRAPH_DEPTH && frontier.length; depth++) {
    const next = [];
    for (const relative of frontier) {
      const source = readStable(path.join(rootPath, ...relative.split('/')), MAX_SOURCE).toString('utf8');
      for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"\r\n]+)['"]/g)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relative), match[1]));
        if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('.gsd/')) continue;
        if (resolved.replace(STEM, '') === target) return true;
        const found = [resolved, ...['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'].map(ext => resolved.replace(STEM, '') + ext)]
          .find(candidate => { try { const stat = fs.lstatSync(path.join(rootPath, ...candidate.split('/'))); return stat.isFile() && !stat.isSymbolicLink(); } catch { return false; } });
        if (!found || seen.has(found)) continue;
        if (seen.size >= MAX_GRAPH_FILES) fail('sidecar-artifact-advisory-graph-budget');
        seen.add(found); next.push(found);
      }
    }
    frontier = next;
  }
  return false;
}

// Reads and revalidates the published task delivery; returns the challenge.
function collect({ cwd, milestone, slice, task }) {
  if (![milestone, slice, task].every(value => typeof value === 'string' && ID.test(value)) || typeof cwd !== 'string') fail('sidecar-artifact-advisory-unit-invalid');
  const owner = fs.realpathSync.native(cwd), base = `.gsd/milestones/${milestone}/slices/${slice}/tasks/${task}`;
  const reference = name => `${base}/${task}-${name}`;
  const absolute = value => {
    if (typeof value !== 'string' || !value.startsWith(base + '/') || value.includes('\\') || value.split('/').some(part => part === '..' || part === '.' || !part)) fail('sidecar-artifact-advisory-reference-foreign');
    return path.join(owner, ...value.split('/'));
  };
  const files = {}, load = (value, max) => { const bytes = readStable(absolute(value), max); files[value] = hash(bytes); return bytes; };
  const refs = { input: reference('DELIVERY-INPUT.json'), delivery: reference('DELIVERY.json'), summary: reference('SUMMARY.md'), plan: reference('PLAN.md') };
  const inputBytes = load(refs.input, MAX_JSON), deliveryBytes = load(refs.delivery, MAX_JSON), summaryBytes = load(refs.summary, MAX_JSON);
  const input = json(inputBytes), stored = json(deliveryBytes), unit = { type: 'task', id: task, slice, milestone }, key = delivery.unitKey(unit);
  if (input?.schema_version !== 2 || delivery.unitKey(input.unit) !== key || input.plan !== refs.plan || !Array.isArray(input.bindings)
      || (input.expected_children || []).length || input.additional_criteria !== undefined) fail('sidecar-artifact-advisory-input-invalid');
  load(refs.plan, MAX_SOURCE);
  const contract = roots.validateContract(input.execution_contract, { owner, revalidate: true });
  const codeDir = contract.code_roots.find(row => row.id === contract.primary_root_id).path;
  const envelopes = new Map();
  for (const binding of input.bindings) {
    if (!binding?.source || !['verification', 'artifact'].includes(binding.source.kind)) fail('sidecar-artifact-advisory-input-invalid');
    if (!envelopes.has(binding.source.path)) envelopes.set(binding.source.path, json(load(binding.source.path, MAX_JSON)));
  }
  const build = value => delivery.buildDelivery(value, { ownerRoot: owner, codeDir });
  return { owner, base, refs, files, input, stored, inputBytes, deliveryBytes, summaryBytes, unit, key, contract, envelopes, build };
}

function challengeOf(state) {
  const { input, stored, summaryBytes, contract, envelopes, key } = state, task = state.unit.id;
  const rebuilt = state.build(input);
  if (rebuilt.delivery_fingerprint !== stored.delivery_fingerprint || delivery.finalizeOutput(stored).delivery_fingerprint !== stored.delivery_fingerprint) fail('sidecar-artifact-advisory-delivery-changed');
  const section = delivery.renderDeliveryMarkdown(stored, { detailReference: `./${task}-DELIVERY.json`, summary: false });
  if (!summaryBytes.toString('utf8').endsWith(section)) fail('sidecar-artifact-advisory-summary-drift');
  if (rebuilt.diagnostics.length) fail('sidecar-artifact-advisory-diagnostics');
  const unproven = rebuilt.criteria.filter(row => row.status !== 'verificado' || row.pending.length);
  if (!unproven.length) fail('sidecar-artifact-advisory-nothing-unproven');
  if (unproven.length > MAX_CRITERIA) fail('sidecar-artifact-advisory-budget');
  const criteria = [];
  for (const criterion of unproven) {
    if (criterion.origin !== 'artifact' || criterion.child || delivery.unitKey(criterion.unit) !== key) fail('sidecar-artifact-advisory-other-criteria-unproven');
    const own = input.bindings.map((binding, index) => ({ binding, index }))
      .filter(({ binding }) => binding.criterion_id === criterion.id || binding.criterion?.kind === 'artifact' && binding.criterion.index === criterion.index);
    if (own.length !== 1) fail('sidecar-artifact-advisory-binding-shape');
    const { binding, index: binding_index } = own[0];
    if (binding.source.kind !== 'artifact' || binding.source.property !== 'substantive' || binding.coverage !== 'structural'
        || binding.required_coverages !== undefined || binding.aspect !== undefined && binding.aspect !== criterion.aspects[0]) fail('sidecar-artifact-advisory-binding-shape');
    const observed = criterion.evidence;
    if (observed.length !== 1 || observed[0].negative !== true || observed[0].positive !== false || observed[0].limitations.length
        || roots.digest(observed[0].reasons) !== roots.digest(['artifact_substantive_failed'])) fail('sidecar-artifact-advisory-ineligible');
    const q = roots.resolvePath(contract, criterion.artifact_path, { legacy: contract.code_roots.length === 1 });
    const artifactEnvelope = envelopes.get(binding.source.path), row = artifactEnvelope?.result?.rows?.[binding.source.row_index];
    if (artifactEnvelope?.kind !== 'artifact' || artifactEnvelope.root_id !== q.root_id || !row || row.path !== roots.qualified(q)
        || row.exists !== true || row.substantive !== false || !Array.isArray(row.flags) || row.flags.length > 16) fail('sidecar-artifact-advisory-ineligible');
    const flags = row.flags.filter(flag => flag?.level === 'substantive');
    // Only wired advisories may accompany the eligible flags; the wired property is not bound here.
    if (!flags.length || row.flags.some(flag => !flag || !['substantive', 'wired'].includes(flag.level))
        || flags.some(flag => !ADVISORY_REGEX_NAMES.has(flag.regex_name) || flag.reason !== undefined || !Number.isInteger(flag.line_number) || flag.line_number < 1)) fail('sidecar-artifact-advisory-ineligible');
    const root = contract.code_roots.find(entry => entry.id === q.root_id), file = path.resolve(root.path, q.path);
    if (roots.key(fs.realpathSync.native(file)) !== roots.key(file)) fail('sidecar-artifact-advisory-source-link');
    const bytes = readStable(file, MAX_SOURCE), lines = bytes.toString('utf8').split(/\r?\n/);
    if (flags.some(flag => lines[flag.line_number - 1] === undefined || typeof flag.matched_text === 'string' && !lines[flag.line_number - 1].includes(flag.matched_text))) fail('sidecar-artifact-advisory-source-changed');
    const verifications = [...envelopes].filter(([, value]) => value?.kind === 'verification' && value.root_id === q.root_id);
    if (verifications.length !== 1) fail('sidecar-artifact-advisory-verification-source');
    const [verification_source, verification] = verifications[0];
    if (verification.revision !== artifactEnvelope.revision || roots.digest(verification.workspace) !== roots.digest(artifactEnvelope.workspace)) fail('sidecar-artifact-advisory-capture-stale');
    const sealed = [...new Set(input.bindings.filter(b => b.source.kind === 'verification' && b.source.path === verification_source).map(b => b.source.check_index))].sort((a, b) => a - b);
    const checks = sealed.map(check_index => ({ check_index, check: verification.result?.checks?.[check_index] }))
      .filter(({ check }) => check && check.exitCode === 0 && !check.skipped && !verification.result.skipped)
      .map(({ check_index, check }) => ({ check_index, command: check.command }));
    if (!checks.length) fail('sidecar-artifact-advisory-sealed-check-required');
    criteria.push({ criterion_id: criterion.id, binding_index, artifact_path: roots.qualified(q), artifact_sha256: hash(bytes),
      flags: structuredClone(flags), flags_sha256: roots.digest(flags), artifact_source: binding.source.path, verification_source, checks });
  }
  return { schema_version: 1, unit: key, input_sha256: hash(state.inputBytes), delivery_sha256: hash(state.deliveryBytes),
    summary_sha256: hash(summaryBytes), files: structuredClone(state.files), criteria };
}

function reviewed(state, challenge, review) {
  if (!text(review?.reference) || !text(review.reviewer) || !text(review.producer) || review.reviewer === review.producer
      || !Array.isArray(review.pending_questions) || review.pending_questions.length
      || ['input_sha256', 'delivery_sha256', 'summary_sha256'].some(k => review[k] !== challenge[k])
      || !Array.isArray(review.criteria) || review.criteria.length !== challenge.criteria.length) fail('sidecar-artifact-advisory-independent-review-required');
  return challenge.criteria.map(dossier => {
    const matches = review.criteria.filter(row => row?.criterion_id === dossier.criterion_id), row = matches[0];
    if (matches.length !== 1 || row.artifact_sha256 !== dossier.artifact_sha256 || row.flags_sha256 !== dossier.flags_sha256 || !text(row.rationale)
        || !Array.isArray(row.evidence) || !row.evidence.length || row.evidence.length > MAX_EVIDENCE) fail('sidecar-artifact-advisory-review-binding');
    const verification = state.envelopes.get(dossier.verification_source), q = roots.resolvePath(state.contract, dossier.artifact_path);
    const root = state.contract.code_roots.find(entry => entry.id === q.root_id);
    const evidence = row.evidence.map(item => {
      const line = item?.stdout_line;
      if (!dossier.checks.some(c => c.check_index === item?.check_index)) fail('sidecar-artifact-advisory-evidence-unobserved');
      const check = verification.result.checks[item.check_index];
      if (typeof line !== 'string' || !line.trim() || /[\r\n\0]/.test(line)
          || Buffer.byteLength(line, 'utf8') > 2048 || native().isGlobalEvidenceLine(line)
          || !native().isObservedTestLine(check, line)) fail('sidecar-artifact-advisory-evidence-unobserved');
      let test;
      try { test = roots.resolvePath(state.contract, item.test_path, { legacy: state.contract.code_roots.length === 1 }); } catch { fail('sidecar-artifact-advisory-test-invalid'); }
      if (test.root_id !== q.root_id) fail('sidecar-artifact-advisory-test-unnamed');
      const selfTest = test.path === q.path;
      const named = selfTest ? SELF_TEST.test(q.path) && namesPassingTestFile(check, line, q.path) : line.includes(path.posix.basename(test.path));
      if (!named) fail('sidecar-artifact-advisory-test-unnamed');
      const testFile = path.resolve(root.path, test.path);
      if (roots.key(fs.realpathSync.native(testFile)) !== roots.key(testFile)) fail('sidecar-artifact-advisory-source-link');
      if (!selfTest && !reaches(root.path, test.path, q.path)) fail('sidecar-artifact-advisory-test-unrelated');
      return { check_index: item.check_index, stdout_line: line, test_path: roots.qualified(test), test_sha256: hash(readStable(testFile, MAX_SOURCE)) };
    });
    if (new Set(evidence.map(e => JSON.stringify([e.check_index, e.stdout_line]))).size !== evidence.length) fail('sidecar-artifact-advisory-review-binding');
    return { ...dossier, rationale: row.rationale, evidence };
  });
}

function rewrite(state, review, dossiers, challenge) {
  const next = structuredClone(state.input);
  for (const dossier of [...dossiers].sort((a, b) => b.binding_index - a.binding_index)) {
    const original = next.bindings[dossier.binding_index];
    const selector = original.criterion_id !== undefined ? { criterion_id: original.criterion_id } : { criterion: structuredClone(original.criterion) };
    const advisory_disposition = { state: 'advisory-retained', scope: 'independently-reviewed-sidecar-tests',
      flags: dossier.flags.map(({ level, regex_name, line_number }) => ({ level, regex_name, line_number })),
      review_reference: review.reference, reviewer: review.reviewer, artifact_sha256: dossier.artifact_sha256, limit: LIMIT };
    const replaced = [{ ...structuredClone(original), source: { ...original.source, property: 'exists' }, advisory_disposition: structuredClone(advisory_disposition) },
      ...dossier.evidence.map(item => ({ ...structuredClone(selector), coverage: 'behavioral',
        source: { kind: 'verification', check_index: item.check_index, path: dossier.verification_source },
        observed_test_lines: [item.stdout_line], evidence_limit: item.test_path === dossier.artifact_path ? SELF_TEST_LIMIT : EVIDENCE_LIMIT,
        advisory_disposition: structuredClone(advisory_disposition) }))];
    next.bindings.splice(dossier.binding_index, 1, ...replaced);
  }
  const section = delivery.renderDeliveryMarkdown(state.stored, { detailReference: `./${state.unit.id}-DELIVERY.json`, summary: false });
  next.artifact_advisory = { schema_version: 1, issue: 533, challenge_sha256: roots.digest(challenge),
    original_input_sha256: challenge.input_sha256, original_delivery_sha256: challenge.delivery_sha256, original_summary_sha256: challenge.summary_sha256,
    summary_prefix_length: state.summaryBytes.toString('utf8').length - section.length,
    review: { reference: review.reference, reviewer: review.reviewer, producer: review.producer },
    criteria: dossiers.map(d => ({ criterion_id: d.criterion_id, artifact_path: d.artifact_path, artifact_sha256: d.artifact_sha256,
      flags: structuredClone(d.flags), rationale: d.rationale, evidence: structuredClone(d.evidence) })) };
  return next;
}

// Fixed owner-scoped name; the editable marker never supplies a snapshot path.
function snapshotFile(state) { return path.join(state.owner, ...state.refs.input.split('/')) + '.artifact-advisory-original.json'; }
function snapshotOf(state) {
  const bytes = Buffer.from(JSON.stringify({ schema_version: 1, input: state.inputBytes.toString('utf8'),
    delivery: state.deliveryBytes.toString('utf8'), summary: state.summaryBytes.toString('utf8') }) + '\n');
  if (bytes.length > MAX_JSON) fail('sidecar-artifact-advisory-budget');
  return bytes;
}
function originalState(state) {
  const bytes = readStable(snapshotFile(state), MAX_JSON), saved = json(bytes), record = state.input.artifact_advisory;
  if (saved?.schema_version !== 1 || ['input', 'delivery', 'summary'].some(k => typeof saved[k] !== 'string')
      || hash(bytes) !== record.original_snapshot_sha256) fail('sidecar-artifact-advisory-resume-drift');
  const inputBytes = Buffer.from(saved.input), deliveryBytes = Buffer.from(saved.delivery), summaryBytes = Buffer.from(saved.summary);
  const input = json(inputBytes), stored = json(deliveryBytes);
  if (input.schema_version !== 2 || input.artifact_advisory !== undefined || delivery.unitKey(input.unit) !== state.key
      || input.plan !== state.refs.plan || !Array.isArray(input.bindings)
      || (input.expected_children || []).length || input.additional_criteria !== undefined
      || roots.digest(input.execution_contract) !== roots.digest(state.input.execution_contract)) fail('sidecar-artifact-advisory-resume-drift');
  const files = { ...state.files, [state.refs.input]: hash(inputBytes), [state.refs.delivery]: hash(deliveryBytes), [state.refs.summary]: hash(summaryBytes) };
  return { ...state, input, stored, inputBytes, deliveryBytes, summaryBytes, files };
}

function publish(state, next, original) {
  const output = state.build(next);
  if (output.diagnostics.length || output.criteria.some(row => row.status !== 'verificado' || row.pending.length)) fail('sidecar-artifact-advisory-still-unproven');
  const inputContent = `${JSON.stringify(next, null, 2)}\n`, deliveryContent = `${JSON.stringify(output, null, 2)}\n`;
  const summary = original.summaryText.slice(0, next.artifact_advisory.summary_prefix_length)
    + delivery.renderDeliveryMarkdown(output, { detailReference: `./${state.unit.id}-DELIVERY.json`, summary: false });
  const file = value => path.join(state.owner, ...value.split('/'));
  // Input first: a crash leaves an input whose rebuild differs from the stored
  // projection; a rerun resumes the remaining deterministic writes.
  if (original.snapshot) {
    const snapshot = snapshotFile(state);
    if (fs.existsSync(snapshot)) {
      if (!readStable(snapshot, MAX_JSON).equals(original.snapshot)) fail('sidecar-artifact-advisory-resume-drift');
    } else writeAtomic(snapshot, original.snapshot);
  }
  if (original.input) writeAtomic(file(state.refs.input), inputContent);
  if (original.delivery) writeAtomic(file(state.refs.delivery), deliveryContent);
  if (original.summary) writeAtomic(file(state.refs.summary), summary);
  return { status: 'applied', unit: state.key, criteria: next.artifact_advisory.criteria.map(c => c.criterion_id),
    delivery_fingerprint: output.delivery_fingerprint, input_sha256: hash(inputContent), delivery_sha256: hash(deliveryContent), summary_sha256: hash(summary) };
}

// Read-only: validates eligibility and returns the challenge for the reviewer.
function inspect(options = {}) {
  const check = liveAuthority(options);
  check();
  const state = collect(options);
  if (state.input.artifact_advisory !== undefined) fail('sidecar-artifact-advisory-already-applied');
  return challengeOf(state);
}

function apply(options = {}) {
  const check = liveAuthority(options);
  if (typeof options.attestReview !== 'function') fail('sidecar-artifact-advisory-independent-review-required');
  check();
  let state = collect(options);
  if (state.input.artifact_advisory !== undefined) return resume(state, check, options);
  const challenge = challengeOf(state);
  const review = options.attestReview(structuredClone(challenge));
  const dossiers = reviewed(state, challenge, review);
  const snapshot = snapshotOf(state);
  const next = rewrite(state, review, dossiers, challenge);
  next.artifact_advisory.original_snapshot_sha256 = hash(snapshot);
  check();
  // Fresh reread: nothing may change between the review and publication.
  const fresh = collect(options);
  if (roots.digest(challengeOf(fresh)) !== roots.digest(challenge)) fail('sidecar-artifact-advisory-source-changed');
  state = fresh;
  return publish(state, next, { input: true, delivery: true, summary: true, summaryText: state.summaryBytes.toString('utf8'), snapshot });
}

// Completes an interrupted apply from the already-written input; it never
// accepts an input whose published projection is neither original nor final.
function resume(state, check, options) {
  const record = state.input.artifact_advisory;
  if (record?.schema_version !== 1 || record.issue !== 533 || !Number.isSafeInteger(record.summary_prefix_length) || record.summary_prefix_length < 0) fail('sidecar-artifact-advisory-record-invalid');
  const original = originalState(state), challenge = challengeOf(original);
  if (record.challenge_sha256 !== roots.digest(challenge)) fail('sidecar-artifact-advisory-resume-drift');
  // A cached review may be re-attested, but persisted JSON is never approval.
  const review = options.attestReview(structuredClone(challenge));
  const dossiers = reviewed(original, challenge, review), next = rewrite(original, review, dossiers, challenge);
  next.artifact_advisory.original_snapshot_sha256 = record.original_snapshot_sha256;
  if (roots.digest(next) !== roots.digest(state.input)) fail('sidecar-artifact-advisory-resume-drift');
  const output = state.build(next), deliveryContent = JSON.stringify(output, null, 2) + '\n';
  const summaryText = original.summaryBytes.toString('utf8');
  const deliveryFinal = hash(state.deliveryBytes) === hash(deliveryContent);
  if (!deliveryFinal && !state.deliveryBytes.equals(original.deliveryBytes)) fail('sidecar-artifact-advisory-resume-drift');
  const expectedSummary = summaryText.slice(0, next.artifact_advisory.summary_prefix_length) + delivery.renderDeliveryMarkdown(output, { detailReference: './' + state.unit.id + '-DELIVERY.json', summary: false });
  const summaryFinal = state.summaryBytes.toString('utf8') === expectedSummary;
  if (!summaryFinal && !state.summaryBytes.equals(original.summaryBytes)) fail('sidecar-artifact-advisory-resume-drift');
  check();
  const fresh = collect(options);
  if (roots.digest(fresh.files) !== roots.digest(state.files)
      || roots.digest(challengeOf(originalState(fresh))) !== roots.digest(challenge)) fail('sidecar-artifact-advisory-source-changed');
  const result = publish(fresh, next, { input: false, delivery: !deliveryFinal, summary: !summaryFinal, summaryText });
  return { ...result, status: deliveryFinal && summaryFinal ? 'already-applied' : 'applied', resumed: true };
}

module.exports = { inspect, apply, ADVISORY_REGEX_NAMES };
