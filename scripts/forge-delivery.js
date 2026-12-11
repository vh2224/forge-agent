#!/usr/bin/env node
'use strict';

// Deterministic acceptance-criterion delivery projection. This helper only
// reads declared files and renders data; it never runs evidence commands.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { hasStructuredMustHaves, parseMustHaves } = require('./forge-must-haves.js');
const { resolveEvidenceFiles } = require('./forge-evidence-path.js');

const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_CRITERIA = 1000;
const MAX_BINDINGS = 5000;
const MAX_CHILDREN = 100;
const MAX_DEPTH = 4;
const MAX_OBSERVATIONS = 100;
const FACT_NAMES = Object.freeze(['implementation', 'ci', 'review', 'merge', 'installation', 'human_acceptance']);
const FACT_LABELS = Object.freeze({
  implementation: 'Implementação', ci: 'CI', review: 'Revisão', merge: 'Merge',
  installation: 'Instalação', human_acceptance: 'Aceite humano',
});

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}
function fingerprint(value) { return sha256(JSON.stringify(canonical(value))); }
function isObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function nonEmpty(value) { return typeof value === 'string' && value.trim().length > 0; }
function normalizeSlashes(value) { return String(value).replace(/\\/g, '/'); }
function normalizeArtifactPath(value) {
  if (!nonEmpty(value) || path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return null;
  const normalized = path.posix.normalize(normalizeSlashes(value).trim()).replace(/^\.\//, '');
  if (!normalized || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}
function unitKey(unit) {
  if (!isObject(unit) || !nonEmpty(unit.type) || !nonEmpty(unit.id)) return null;
  if (!['task', 'slice', 'milestone'].includes(unit.type)) return null;
  return [unit.milestone, unit.slice, unit.type, unit.id].filter(nonEmpty).join('/');
}
function sameUnit(left, right) { return unitKey(left) !== null && unitKey(left) === unitKey(right); }
function isDescendantUnit(unit, ancestor) {
  if (!unitKey(unit) || !unitKey(ancestor)) return false;
  if (ancestor.type === 'milestone') {
    return ['slice', 'task'].includes(unit.type) && unit.milestone === ancestor.id
      && (unit.type !== 'task' || nonEmpty(unit.slice));
  }
  return ancestor.type === 'slice' && unit.type === 'task'
    && unit.slice === ancestor.id && unit.milestone === ancestor.milestone;
}
function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function rootRealpaths(roots) {
  return roots.filter(nonEmpty).map((root) => fs.realpathSync.native(path.resolve(root)));
}

function resolveSafeFile(reference, roots, options = {}) {
  if (!nonEmpty(reference)) return { error: 'reference_missing' };
  const absolute = path.isAbsolute(reference) ? path.resolve(reference) : path.resolve(options.base || roots[0], reference);
  let real;
  let missing = false;
  try { real = fs.realpathSync.native(absolute); } catch (error) {
    if (error.code !== 'ENOENT' || !options.allowMissing) return { error: error.code === 'ENOENT' ? 'source_missing' : 'source_unreadable' };
    // Staging precedes publication. Resolve the nearest existing ancestor using
    // the same physical roots as disk reads; never treat a dangling link as an
    // absent directory or use the unvalidated caller string as evidence identity.
    let ancestor = absolute;
    for (;;) {
      try {
        const physical = fs.realpathSync.native(ancestor);
        real = path.resolve(physical, path.relative(ancestor, absolute));
        missing = true;
        break;
      } catch (ancestorError) {
        if (ancestorError.code !== 'ENOENT') return { error: 'source_unreadable' };
        try { if (fs.lstatSync(ancestor).isSymbolicLink()) return { error: 'source_unreadable' }; }
        catch (statError) { if (statError.code !== 'ENOENT') return { error: 'source_unreadable' }; }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return { error: 'source_unreadable' };
        ancestor = parent;
      }
    }
  }
  if (!roots.some((root) => inside(root, real))) return { error: 'source_outside_roots' };
  if (missing) return { path: real };
  let stat;
  try { stat = fs.statSync(real); } catch (_) { return { error: 'source_unreadable' }; }
  if (!stat.isFile()) return { error: 'source_not_file' };
  if (stat.size > (options.maxBytes || MAX_FILE_BYTES)) return { error: 'source_too_large' };
  return { path: real, size: stat.size };
}

function readJsonReference(reference, roots, cache, options = {}) {
  const resolved = resolveSafeFile(reference, roots, options);
  if (resolved.error) return resolved;
  if (cache.has(resolved.path)) return cache.get(resolved.path);
  let result;
  try {
    result = { path: resolved.path, value: JSON.parse(fs.readFileSync(resolved.path, 'utf8')) };
  } catch (error) {
    result = { path: resolved.path, error: error instanceof SyntaxError ? 'source_malformed_json' : 'source_unreadable' };
  }
  cache.set(resolved.path, result);
  return result;
}

function criterionId(unit, kind, index) { return `${unitKey(unit)}:${kind}:${index}`; }
function normalizeAspects(value) {
  if (value === undefined) return ['default'];
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => !nonEmpty(item))) return null;
  return [...new Set(value.map((item) => item.trim()))];
}
function makeCriterion(unit, kind, index, text, reference, type, aspects, extra = {}) {
  return {
    id: criterionId(unit, kind, index), unit: canonical(unit), origin: kind, index,
    text: String(text), reference: String(reference), type, aspects, observations: [], ...extra,
  };
}

function inventoryPlan(raw, planReference, unit) {
  const diagnostics = [];
  if (!nonEmpty(raw)) return { criteria: [], diagnostics: ['plan_empty'], structured: false };
  if (!hasStructuredMustHaves(raw)) return { criteria: [], diagnostics: ['plan_legacy'], structured: false };
  let parsed;
  try { parsed = parseMustHaves(raw); } catch (_) { return { criteria: [], diagnostics: ['plan_malformed'], structured: false }; }
  const criteria = [];
  for (let index = 0; index < parsed.truths.length; index++) {
    criteria.push(makeCriterion(unit, 'truth', index, parsed.truths[index], `${planReference}#must_haves.truths[${index}]`, 'functional', ['default']));
  }
  for (let index = 0; index < parsed.artifacts.length; index++) {
    const item = parsed.artifacts[index];
    criteria.push(makeCriterion(unit, 'artifact', index, `${item.path}: ${item.provides}`, `${planReference}#must_haves.artifacts[${index}]`, 'structural', ['declared-property'], { artifact_path: item.path }));
  }
  for (let index = 0; index < parsed.key_links.length; index++) {
    const item = parsed.key_links[index];
    criteria.push(makeCriterion(unit, 'key_link', index, `${item.from} → ${item.to}: ${item.via}`, `${planReference}#must_haves.key_links[${index}]`, 'structural', ['declared-link'], {
      link_from: item.from, link_to: item.to, link_via: item.via,
    }));
  }
  if (criteria.length === 0) diagnostics.push('plan_inventory_empty');
  return { criteria, diagnostics, structured: true };
}

function addAdditionalCriteria(criteria, entries, unit, diagnostics) {
  if (entries === undefined) return;
  if (!Array.isArray(entries)) { diagnostics.push('additional_criteria_invalid'); return; }
  const seen = new Set();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!isObject(entry) || !nonEmpty(entry.id) || !nonEmpty(entry.text) || !nonEmpty(entry.reference)
      || !['functional', 'structural'].includes(entry.type)) {
      diagnostics.push(`additional_criterion_invalid:${index}`); continue;
    }
    const aspects = normalizeAspects(entry.aspects);
    if (!aspects) { diagnostics.push(`additional_criterion_aspects_invalid:${index}`); continue; }
    if (seen.has(entry.id)) { diagnostics.push(`additional_criterion_duplicate:${entry.id}`); continue; }
    seen.add(entry.id);
    criteria.push(makeCriterion(unit, 'additional', entry.id, entry.text, entry.reference, entry.type, aspects));
  }
}

function resolveCriterionSelector(binding, criteria, unit) {
  if (nonEmpty(binding.criterion_id)) return criteria.some((item) => item.id === binding.criterion_id) ? binding.criterion_id : null;
  if (!isObject(binding.criterion) || !['truth', 'artifact', 'key_link', 'additional'].includes(binding.criterion.kind)) return null;
  const index = binding.criterion.index !== undefined ? binding.criterion.index : binding.criterion.id;
  const id = criterionId(unit, binding.criterion.kind, index);
  return criteria.some((item) => item.id === id) ? id : null;
}

// Admission checks declarations, not outcomes. The same inventory/selectors as
// delivery are used; passing a command later is still not criterion evidence.
function attributeCriterionRoots(criteria, contract, legacy) {
  const rootPaths = require('./forge-code-roots');
  for (const criterion of criteria) {
    for (const field of ['artifact_path', 'link_from', 'link_to']) if (criterion[field]) {
      criterion[field] = rootPaths.qualified(rootPaths.resolvePath(contract, criterion[field], { legacy }));
    }
    const paths = criterion.artifact_path ? [criterion.artifact_path]
      : criterion.link_from && criterion.link_to ? [criterion.link_from, criterion.link_to] : [];
    criterion.required_roots = paths.length ? [...new Set(paths.map(value => rootPaths.resolvePath(contract, value).root_id))]
      : contract.code_roots.map(root => root.id);
  }
}
function validateExecutionBindings(planText, contract, unit, bindings, seal) {
  const fail = code => { throw Object.assign(new Error(code), { code, provider_called: false }); };
  const inventory = inventoryPlan(planText, '<execution-plan>', unit);
  if (!inventory.structured || inventory.diagnostics.length || !inventory.criteria.length) fail('verification-criteria-invalid');
  if (!Array.isArray(bindings) || !bindings.length || bindings.length > MAX_BINDINGS) fail('verification-bindings-required');
  const checked = require('./forge-code-roots').validatePlan(planText, contract);
  attributeCriterionRoots(inventory.criteria, contract, checked.schema_version === 1);
  const covered = new Set(), coverage = new Set(), obligations = new Map();
  for (const binding of bindings) {
    if (!isObject(binding) || !isObject(binding.source)) fail('verification-binding-invalid');
    const id = resolveCriterionSelector(binding, inventory.criteria, unit);
    const criterion = inventory.criteria.find(row => row.id === id);
    const root = contract.code_roots.find(row => row.id === binding.root_id);
    const aspect = nonEmpty(binding.aspect) ? binding.aspect : criterion?.aspects[0];
    if (!criterion || !root || !criterion.aspects.includes(aspect)) fail('verification-binding-invalid');
    if (criterion.artifact_path && require('./forge-code-roots').resolvePath(contract, criterion.artifact_path).root_id !== root.id) fail('verification-binding-root-mismatch');
    if (binding.required_coverages !== undefined) {
      if (!validRequiredCoverages(binding.required_coverages, criterion)
          || binding.required_coverages.some(row => !contract.code_roots.some(root => root.id === row.root_id))
          || obligations.has(id) && fingerprint(obligations.get(id)) !== fingerprint(binding.required_coverages)) fail('verification-binding-invalid');
      obligations.set(id, binding.required_coverages);
    }
    if (binding.source.kind === 'verification') {
      const commands = seal?.roots.find(row => row.root_id === root.id)?.commands;
      if (!['behavioral', 'structural'].includes(binding.coverage)
          || (criterion.type === 'functional' || criterion.origin === 'key_link') && binding.coverage !== 'behavioral'
          || !Number.isInteger(binding.source.check_index) || binding.source.check_index < 0
          || !commands?.[binding.source.check_index]) fail('verification-binding-source-invalid');
    } else if (binding.source.kind === 'artifact' && binding.source.property === 'documentary') {
      // Only the independent documentary repair produces that capture, after
      // its own review. Ordinary execution/verification cannot promise it.
      fail('verification-binding-source-invalid');
    } else if (binding.source.kind === 'artifact') {
      const rows = checked.artifacts.filter(row => row.root_id === root.id);
      if (criterion.type !== 'structural' || criterion.origin === 'key_link' || binding.coverage !== 'structural'
          || !Number.isInteger(binding.source.row_index) || binding.source.row_index < 0
          || !rows[binding.source.row_index]
          || criterion.artifact_path !== require('./forge-code-roots').qualified(rows[binding.source.row_index])
          || !['exists', 'substantive', 'wired'].includes(binding.source.property)) fail('verification-binding-source-invalid');
    } else fail('verification-binding-source-invalid');
    covered.add(JSON.stringify([id, aspect, root.id]));
    coverage.add(JSON.stringify([id, aspect, root.id, binding.coverage]));
  }
  if (inventory.criteria.some(row => row.aspects.some(aspect => row.required_roots.some(root => !covered.has(JSON.stringify([row.id, aspect, root])))))
      || [...obligations].some(([id, rows]) => rows.some(row => !coverage.has(JSON.stringify([id, row.aspect, row.root_id, row.coverage]))))) fail('verification-bindings-incomplete');
  return { criteria: inventory.criteria.length, bindings: bindings.length };
}

function contextReasons(envelope, expected) {
  const reasons = [];
  if (!expected.inputPlanFingerprintValid) reasons.push('input_plan_fingerprint_invalid');
  if (!sameUnit(envelope.unit, expected.unit)) reasons.push('source_unit_mismatch');
  if (envelope.plan_fingerprint !== expected.planFingerprint) reasons.push('source_plan_fingerprint_mismatch');
  if (envelope.kind === 'artifact' && envelope.result?.svn_source_bindings_consistent === false) reasons.push('svn_source_bindings_changed');
  for (const field of ['code_dir', 'revision', 'environment', 'captured_at']) if (!nonEmpty(envelope[field])) reasons.push(`source_context_missing:${field}`);
  if (nonEmpty(envelope.code_dir)) {
    try {
      const root = expected.executionContract?.code_roots.find(row => row.id === envelope.root_id);
      if (expected.executionContract && (!root || envelope.root_identity_sha256 !== root.identity_sha256
          || envelope.execution_contract_sha256 !== require('./forge-code-roots').digest(expected.executionContract))) reasons.push('source_root_identity_mismatch');
      if (fs.realpathSync.native(path.resolve(envelope.code_dir)) !== (root ? root.path : expected.codeDirReal)) reasons.push('source_code_dir_mismatch');
    } catch (_) { reasons.push('source_code_dir_unavailable'); }
  }
  return reasons;
}

function observationBase(binding, sourcePath, aspect) {
  return { aspect, source: normalizeSlashes(sourcePath), coverage: binding.coverage || null, positive: false, negative: false, limitations: [], reasons: [] };
}
function invalidObservation(binding, source, aspect, reason) {
  const observation = observationBase(binding, source || binding.source && binding.source.path || '<invalid>', aspect);
  observation.reasons.push(reason);
  observation.limitations.push(reason);
  return observation;
}
function checkExitCode(check) {
  if (Number.isInteger(check.exitCode)) return check.exitCode;
  if (Number.isInteger(check.exit_code)) return check.exit_code;
  return undefined;
}

function verificationObservation(binding, envelope, sourcePath, criterion, expected) {
  const aspect = nonEmpty(binding.aspect) ? binding.aspect : criterion.aspects[0];
  const observation = observationBase(binding, `${sourcePath}#checks[${binding.source.check_index}]`, aspect);
  observation.environment = nonEmpty(envelope.environment) ? envelope.environment : null;
  observation.revision = nonEmpty(envelope.revision) ? envelope.revision : null;
  if (expected.executionContract) observation.root_id = envelope.root_id;
  const reasons = contextReasons(envelope, expected);
  if (expected.executionContract && criterion.artifact_path && require('./forge-code-roots').resolvePath(expected.executionContract, criterion.artifact_path).root_id !== envelope.root_id) reasons.push('criterion_root_mismatch');
  if (envelope.schema_version !== SCHEMA_VERSION || envelope.kind !== 'verification' || !isObject(envelope.result)) reasons.push('verification_envelope_invalid');
  if (!['behavioral', 'structural'].includes(binding.coverage)) reasons.push('binding_coverage_invalid');
  if (criterion.type === 'functional' && binding.coverage !== 'behavioral') reasons.push('functional_requires_behavioral_evidence');
  if (criterion.origin === 'key_link' && binding.coverage !== 'behavioral') reasons.push('key_link_requires_behavioral_evidence');
  const checks = envelope.result && envelope.result.checks;
  const index = binding.source.check_index;
  if (!Array.isArray(checks) || checks.length === 0) reasons.push(envelope.result && envelope.result.skipped ? `verification_skipped:${envelope.result.skipped}` : 'verification_checks_empty');
  if (!envelope.result || typeof envelope.result.passed !== 'boolean') reasons.push('verification_aggregate_missing');
  let checksSchemaValid = Array.isArray(checks) && checks.length > 0;
  if (checksSchemaValid) {
    checksSchemaValid = checks.every((entry) => isObject(entry) && nonEmpty(entry.command)
      && checkExitCode(entry) !== undefined
      && (entry.skipped === undefined || nonEmpty(entry.skipped)));
    if (!checksSchemaValid) reasons.push('verification_checks_schema_invalid');
  }
  if (checksSchemaValid && typeof envelope.result.passed === 'boolean') {
    const computedPassed = checks.every((entry) => checkExitCode(entry) === 0);
    if (envelope.result.passed !== computedPassed) reasons.push('verification_aggregate_inconsistent');
  }
  if (!Number.isInteger(index) || !Array.isArray(checks) || !isObject(checks[index])) reasons.push('verification_check_missing');
  const check = Array.isArray(checks) && isObject(checks[index]) ? checks[index] : null;
  if (check) {
    const exitCode = checkExitCode(check);
    const skip = check.skipped || (envelope.result && envelope.result.skipped);
    if (skip) { observation.negative = true; reasons.push(`verification_skipped:${skip}`); }
    else if (exitCode === undefined) reasons.push('verification_exit_code_missing');
    else if (exitCode !== 0) { observation.negative = true; reasons.push(exitCode === 124 ? 'verification_timeout' : `verification_failed:${exitCode}`); }
    else if (reasons.length === 0) observation.positive = true;
  }
  observation.reasons.push(...reasons);
  observation.limitations.push(...reasons.filter((reason) => !reason.startsWith('verification_failed:') && reason !== 'verification_timeout'));
  return observation;
}

function artifactObservation(binding, envelope, sourcePath, criterion, expected) {
  if (binding.source.property === 'documentary') return documentaryObservation(binding, envelope, sourcePath, criterion, expected);
  const aspect = nonEmpty(binding.aspect) ? binding.aspect : criterion.aspects[0];
  const index = binding.source.row_index;
  const property = binding.source.property;
  const observation = observationBase(binding, `${sourcePath}#rows[${index}].${property}`, aspect);
  observation.environment = nonEmpty(envelope.environment) ? envelope.environment : null;
  observation.revision = nonEmpty(envelope.revision) ? envelope.revision : null;
  if (expected.executionContract) observation.root_id = envelope.root_id;
  const reasons = contextReasons(envelope, expected);
  if (expected.executionContract && criterion.artifact_path && require('./forge-code-roots').resolvePath(expected.executionContract, criterion.artifact_path).root_id !== envelope.root_id) reasons.push('criterion_root_mismatch');
  if (envelope.schema_version !== SCHEMA_VERSION || envelope.kind !== 'artifact' || !isObject(envelope.result)) reasons.push('artifact_envelope_invalid');
  if (criterion.type !== 'structural' || binding.coverage !== 'structural') reasons.push('artifact_evidence_structural_only');
  if (criterion.origin === 'key_link') reasons.push('key_link_requires_behavioral_evidence');
  if (!['exists', 'substantive', 'wired'].includes(property)) reasons.push('artifact_property_invalid');
  if (envelope.result && envelope.result.legacy) reasons.push('artifact_result_legacy');
  const rows = envelope.result && envelope.result.rows;
  if (!Array.isArray(rows)) reasons.push('artifact_rows_invalid');
  if (!Number.isInteger(index) || !Array.isArray(rows) || !isObject(rows[index])) reasons.push('artifact_row_missing');
  const row = Array.isArray(rows) && isObject(rows[index]) ? rows[index] : null;
  if (row && ['exists', 'substantive', 'wired'].includes(property)) {
    const rowPath = normalizeArtifactPath(row.path);
    const expectedPath = normalizeArtifactPath(criterion.artifact_path);
    if (!rowPath) reasons.push('artifact_row_path_invalid');
    if (criterion.origin === 'artifact' && (!expectedPath || rowPath !== expectedPath)) reasons.push('artifact_path_mismatch');
    if (typeof row[property] !== 'boolean') reasons.push('artifact_row_property_invalid');
    if (row.approximate !== undefined && typeof row.approximate !== 'boolean') reasons.push('artifact_approximate_invalid');
    const flagsValid = row.flags === undefined || (Array.isArray(row.flags)
      && row.flags.every((flag) => isObject(flag)
        && (flag.reason === undefined || typeof flag.reason === 'string')
        && (flag.level === undefined || typeof flag.level === 'string')));
    if (!flagsValid) reasons.push('artifact_flags_invalid');
    const flags = flagsValid && Array.isArray(row.flags) ? row.flags : [];
    const approximate = row.approximate === true || flags.some((flag) => flag.reason === 'approximate' || flag.level === 'approximate');
    if (approximate) reasons.push('artifact_result_approximate');
    if (row[property] === false) { observation.negative = true; reasons.push(`artifact_${property}_failed`); }
    else if (row[property] !== true) reasons.push(`artifact_${property}_unknown`);
    else if (reasons.length === 0) observation.positive = true;
  }
  observation.reasons.push(...reasons);
  observation.limitations.push(...reasons.filter((reason) => !reason.endsWith('_failed')));
  return observation;
}

// Documentary captures use the same persisted-envelope trust boundary as local
// command captures. A digest detects alteration; it is not a signature or a
// substitute for the live authority required by the capture adapter.
function documentaryObservation(binding, envelope, sourcePath, criterion, expected) {
  const observation = observationBase(binding, `${sourcePath}#documentary`, binding.aspect || criterion.aspects[0]);
  observation.environment = envelope.environment || null;
  observation.revision = envelope.revision || null;
  if (expected.executionContract) observation.root_id = envelope.root_id;
  const reasons = contextReasons(envelope, expected);
  const capture = envelope.documentary;
  const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (binding.coverage !== 'documentary' || envelope.kind !== 'artifact' || envelope.schema_version !== SCHEMA_VERSION
      || !isObject(capture) || capture.schema_version !== 1) reasons.push('documentary_capture_invalid');
  if (isObject(capture)) {
    const {fingerprint: saved, ...payload} = capture;
    if (saved !== fingerprint(payload)) reasons.push('documentary_capture_fingerprint');
    if (!sha(capture.original_manifest_sha256) || !sha(capture.original_result_sha256)
        || !sha(capture.original_receipt_sha256) || !nonEmpty(capture.review_reference)
        || !nonEmpty(capture.reviewer) || !nonEmpty(capture.producer)
        || capture.reviewer === capture.producer) reasons.push('documentary_provenance_invalid');
    const rows = Array.isArray(capture.criteria) ? capture.criteria.filter(row => isObject(row) && row.criterion_id === criterion.id && row.root_id === envelope.root_id) : [];
    const row = rows[0];
    if (rows.length !== 1 || row.text !== criterion.text || row.root_id !== envelope.root_id
        || row.eligibility !== 'documentary' || row.status !== 'met' || !nonEmpty(row.rationale)
        || !nonEmpty(row.evidence) || !Array.isArray(row.documents) || !row.documents.length
        || row.documents.some(doc => !isObject(doc) || !nonEmpty(doc.path) || !sha(doc.sha256))) reasons.push('documentary_criterion_invalid');
    observation.review_reference = capture.review_reference;
    observation.evidence_limit = 'Independent review of documentary requirements only; no implementation, remote CI or UAT claim.';
  }
  observation.positive = reasons.length === 0;
  observation.reasons.push(...reasons);
  observation.limitations.push(...reasons);
  return observation;
}

function advisoryObservation(binding, ownerRoot, criterion) {
  const aspect = nonEmpty(binding.aspect) ? binding.aspect : criterion.aspects[0];
  const observation = observationBase(binding, binding.source.path || 'verification_evidence', aspect);
  const axes = isObject(binding.source.axes) ? binding.source.axes : {};
  const resolved = resolveEvidenceFiles(ownerRoot, axes);
  observation.reasons.push('advisory_evidence_not_proof');
  observation.limitations.push('advisory_evidence_not_proof');
  observation.advisory_files = (resolved.files || []).map((entry) => entry.name);
  return observation;
}

function validRequiredCoverages(value, criterion) {
  return Array.isArray(value) && value.length > 0 && value.length <= 64
    && value.every(row => isObject(row) && Object.keys(row).sort().join(',') === 'aspect,coverage,root_id'
      && criterion.aspects.includes(row.aspect) && nonEmpty(row.root_id)
      && ['behavioral', 'documentary'].includes(row.coverage))
    && new Set(value.map(row => JSON.stringify([row.aspect,row.root_id,row.coverage]))).size === value.length;
}
function applyBindings(input, criteria, context, diagnostics) {
  const bindings = input.bindings === undefined ? [] : input.bindings;
  if (!Array.isArray(bindings)) { diagnostics.push('bindings_invalid'); return; }
  if (bindings.length > MAX_BINDINGS) { diagnostics.push('bindings_limit_exceeded'); return; }
  const byId = new Map(criteria.map((criterion) => [criterion.id, criterion]));
  const cache = new Map();
  const svnSourceDigests = new WeakMap();
  for (let index = 0; index < bindings.length; index++) {
    const binding = bindings[index];
    if (!isObject(binding) || !isObject(binding.source)) { diagnostics.push(`binding_invalid:${index}`); continue; }
    const criterionIdValue = resolveCriterionSelector(binding, criteria, context.unit);
    if (!criterionIdValue) { diagnostics.push(`binding_unknown_criterion:${index}`); continue; }
    const criterion = byId.get(criterionIdValue);
    // Obligations precede source loading: absent evidence must not erase them.
    if (binding.required_coverages !== undefined) {
      if (!validRequiredCoverages(binding.required_coverages, criterion)
        || criterion.required_coverages && fingerprint(criterion.required_coverages) !== fingerprint(binding.required_coverages)) {
        diagnostics.push(`binding_required_coverages_invalid:${index}`);
        criterion.truncated_aspects = [...criterion.aspects];
        continue;
      }
      criterion.required_coverages = structuredClone(binding.required_coverages);
    }
    const aspect = nonEmpty(binding.aspect) ? binding.aspect : criterion.aspects[0];
    if (!criterion.aspects.includes(aspect)) { diagnostics.push(`binding_unknown_aspect:${index}`); continue; }
    if (criterion.observations.length >= MAX_OBSERVATIONS) {
      diagnostics.push(`binding_observation_limit:${criterion.id}`);
      criterion.truncated_aspects = criterion.truncated_aspects || [];
      if (!criterion.truncated_aspects.includes(aspect)) criterion.truncated_aspects.push(aspect);
      continue;
    }
    if (binding.source.kind === 'advisory') {
      criterion.observations.push(advisoryObservation(binding, context.ownerRoot, criterion));
      continue;
    }
    if (!['verification', 'artifact'].includes(binding.source.kind)) {
      criterion.observations.push(invalidObservation(binding, binding.source.path, aspect, 'binding_source_kind_invalid')); continue;
    }
    const staged = context.sourceEnvelopes?.[binding.source.path];
    const loaded = staged ? { ...resolveSafeFile(binding.source.path, context.roots, { base: context.ownerRoot, allowMissing: true }), value: staged }
      : readJsonReference(binding.source.path, context.roots, cache, { base: context.ownerRoot });
    if (loaded.error) { criterion.observations.push(invalidObservation(binding, binding.source.path, aspect, loaded.error)); continue; }
    if (!isObject(loaded.value)) { criterion.observations.push(invalidObservation(binding, loaded.path, aspect, 'source_schema_invalid')); continue; }
    const observation = binding.source.kind === 'verification'
      ? verificationObservation(binding, loaded.value, loaded.path, criterion, context)
      : artifactObservation(binding, loaded.value, loaded.path, criterion, context);
    if (Object.hasOwn(loaded.value, 'svn_source_bindings')) {
      if (!svnSourceDigests.has(loaded.value)) {
        const root = context.executionContract?.code_roots.find(row => row.id === loaded.value.root_id);
        let digest = null;
        if (root?.vcs === 'svn') {
          try {
            require('./forge-delivery-source-policy').readSvnSources(loaded.value);
            digest = loaded.value.svn_source_bindings.sha256;
          } catch { /* malformed bindings cannot contribute evidence */ }
        }
        svnSourceDigests.set(loaded.value, digest);
      }
      const digest = svnSourceDigests.get(loaded.value);
      if (digest) observation.svn_source_bindings_sha256 = digest;
      else {
        observation.positive = false;
        observation.reasons.push('svn_source_bindings_invalid');
        observation.limitations.push('svn_source_bindings_invalid');
      }
    }
    criterion.observations.push(observation);
  }
}

function classifyCriterion(criterion) {
  const aspects = Array.isArray(criterion.aspects) && criterion.aspects.length ? criterion.aspects : ['default'];
  const observations = Array.isArray(criterion.observations) ? [...criterion.observations] : [];
  const truncatedAspects = Array.isArray(criterion.truncated_aspects) ? criterion.truncated_aspects : [];
  for (const aspect of truncatedAspects.filter((item) => aspects.includes(item))) {
    observations.push({ aspect, source: '<truncated>', coverage: null, positive: false, negative: false,
      limitations: ['evidence_truncated'], reasons: ['evidence_truncated'] });
  }
  let anyPositive = false;
  let fullyPositive = true;
  const pending = [];
  const evidence = [];
  for (const aspect of aspects) {
    const relevant = observations.filter((entry) => entry && entry.aspect === aspect);
    const positive = relevant.some((entry) => entry.positive === true);
    const missingRoots = (criterion.required_roots || []).filter(root => !relevant.some(entry => entry.positive === true && entry.root_id === root));
    const missingCoverages = (criterion.required_coverages || []).filter(row => row.aspect === aspect
      && !relevant.some(entry => entry.positive === true && entry.root_id === row.root_id && entry.coverage === row.coverage));
    const negative = relevant.some((entry) => entry.negative === true);
    const limited = relevant.some((entry) => Array.isArray(entry.limitations) && entry.limitations.length > 0);
    anyPositive = anyPositive || positive;
    fullyPositive = fullyPositive && positive && !negative && !limited && missingRoots.length === 0 && missingCoverages.length === 0;
    pending.push(...missingCoverages.map(row => `coverage_unverified:${aspect}:${row.root_id}:${row.coverage}`));
    pending.push(...missingRoots.map(root => `root_unverified:${aspect}:${root}`));
    if (!positive) pending.push(`aspect_unverified:${aspect}`);
    if (negative && positive) pending.push(`evidence_conflict:${aspect}`);
    else if (negative) pending.push(`negative_evidence:${aspect}`);
    if (limited) pending.push(...relevant.flatMap((entry) => entry.limitations || []).map((reason) => `${aspect}:${reason}`));
    evidence.push(...relevant.map((entry) => ({ ...entry })));
  }
  const revisionGroups = new Map();
  for (const entry of observations.filter(entry => entry && aspects.includes(entry.aspect) && entry.positive === true && nonEmpty(entry.revision))) {
    const key = entry.root_id || 'legacy';
    if (!revisionGroups.has(key)) revisionGroups.set(key, new Set());
    revisionGroups.get(key).add(entry.revision.trim());
  }
  for (const revisions of revisionGroups.values()) if (revisions.size > 1) {
    fullyPositive = false;
    pending.push(`revision_mismatch:${[...revisions].sort().join(',')}`);
  }
  const status = fullyPositive ? 'verificado' : anyPositive ? 'parcialmente verificado' : 'não verificado';
  return { ...criterion, status, evidence, pending: [...new Set(pending)], observations: undefined,
    truncated_aspects: truncatedAspects.length ? [...new Set(truncatedAspects)] : undefined };
}

function normalizeFacts(facts) {
  const source = isObject(facts) ? facts : {};
  return FACT_NAMES.map((name) => {
    const value = source[name];
    if (!isObject(value) || !nonEmpty(value.status) || !nonEmpty(value.reference)) return { name, status: 'não informado/pendente', reference: null };
    return { name, status: value.status.trim(), reference: value.reference.trim() };
  });
}

function outputCore(output) {
  const clone = { ...output };
  delete clone.delivery_fingerprint;
  return clone;
}
function finalizeOutput(output) { return { ...output, delivery_fingerprint: fingerprint(outputCore(output)) }; }
function validateChildDelivery(child, expectedUnit, parentUnit) {
  if (!isObject(child) || child.schema_version !== SCHEMA_VERSION || child.generated_by !== 'forge-delivery') return { error: 'child_schema_invalid' };
  if (!sameUnit(child.unit, expectedUnit)) return { error: 'child_unit_mismatch' };
  if (child.delivery_fingerprint !== fingerprint(outputCore(child))) return { error: 'child_fingerprint_invalid' };
  if (!Array.isArray(child.criteria) || child.criteria.length > MAX_CRITERIA) return { error: 'child_criteria_invalid' };
  if (!Number.isInteger(child.depth) || child.depth < 0 || child.depth >= MAX_DEPTH) return { error: 'child_depth_invalid' };
  if (!Array.isArray(child.lineage) || child.lineage.includes(unitKey(parentUnit))) return { error: 'child_cycle' };
  if (!isDescendantUnit(expectedUnit, parentUnit)) return { error: 'child_unit_hierarchy_invalid' };
  const childKey = unitKey(expectedUnit);
  if (!child.lineage.includes(childKey)) return { error: 'child_lineage_invalid' };
  const criteria = [];
  for (const item of child.criteria) {
    if (item?.required_coverages !== undefined && (!Array.isArray(item.aspects)
      || !validRequiredCoverages(item.required_coverages, item))) return { error: 'child_required_coverages_invalid' };
    if (!isObject(item) || !unitKey(item.unit)
      || !(sameUnit(item.unit, expectedUnit) || isDescendantUnit(item.unit, expectedUnit))
      || !child.lineage.includes(unitKey(item.unit))
      || !['truth', 'artifact', 'key_link', 'additional'].includes(item.origin)
      || (item.origin === 'additional' ? !nonEmpty(item.index) : !Number.isInteger(item.index) || item.index < 0)
      || item.id !== criterionId(item.unit, item.origin, item.index) || !nonEmpty(item.text)
      || !nonEmpty(item.reference) || !['functional', 'structural'].includes(item.type)
      || !Array.isArray(item.aspects) || item.aspects.length === 0 || !Array.isArray(item.evidence)
      || item.evidence.some((entry) => !isObject(entry) || !nonEmpty(entry.aspect)
        || !item.aspects.includes(entry.aspect) || typeof entry.positive !== 'boolean'
        || typeof entry.negative !== 'boolean' || !Array.isArray(entry.limitations)
        || !Array.isArray(entry.reasons))) return { error: 'child_criterion_invalid' };
    const recomputed = classifyCriterion({ ...item, observations: item.evidence, status: undefined, evidence: undefined, pending: undefined });
    criteria.push({ ...recomputed, child: true });
  }
  const diagnostics = [];
  if (!isObject(child.plan) || child.plan.structured !== true) diagnostics.push('child_plan_legacy_or_unstructured');
  if (criteria.length === 0) diagnostics.push('child_inventory_empty');
  if (Array.isArray(child.diagnostics)) {
    for (const diagnostic of child.diagnostics) if (nonEmpty(diagnostic)) diagnostics.push(`child_reported:${diagnostic}`);
  }
  return { criteria, depth: child.depth, lineage: child.lineage, diagnostics };
}

function aggregateChildren(input, context, diagnostics) {
  const expected = input.expected_children === undefined ? [] : input.expected_children;
  if (!Array.isArray(expected)) { diagnostics.push('expected_children_invalid'); return { criteria: [], depth: 0, lineage: [] }; }
  if (expected.length > MAX_CHILDREN) { diagnostics.push('children_limit_exceeded'); return { criteria: [], depth: 0, lineage: [] }; }
  const cache = new Map();
  const seenPaths = new Set();
  const criteria = [];
  let depth = 0;
  const lineage = [];
  for (let index = 0; index < expected.length; index++) {
    const childRef = expected[index];
    if (!isObject(childRef) || !unitKey(childRef.unit) || !nonEmpty(childRef.delivery)) { diagnostics.push(`child_invalid:${index}`); continue; }
    const loaded = readJsonReference(childRef.delivery, [context.ownerRootReal], cache, { base: context.ownerRoot });
    if (loaded.error) { diagnostics.push(`child_${loaded.error}:${unitKey(childRef.unit)}`); continue; }
    if (seenPaths.has(loaded.path)) { diagnostics.push(`child_cycle_or_duplicate:${unitKey(childRef.unit)}`); continue; }
    seenPaths.add(loaded.path);
    const checked = validateChildDelivery(loaded.value, childRef.unit, context.unit);
    if (checked.error) { diagnostics.push(`${checked.error}:${unitKey(childRef.unit)}`); continue; }
    criteria.push(...checked.criteria);
    diagnostics.push(...checked.diagnostics.map((item) => `${item}:${unitKey(childRef.unit)}`));
    depth = Math.max(depth, checked.depth + 1);
    lineage.push(...checked.lineage);
  }
  return { criteria, depth, lineage };
}

// Issue 343 U3b: a sidecar cohort member validates its canonical plan through the runtime view
// minted by its live handle (forge-execution-batch validateMemberPlan): the view must bind these
// exact plan bytes and this measured physical contract. The plan fingerprint and every criterion
// stay the original plan's. Without a view, the plan itself (the previous behavior).
function memberPlanText(options, contract, planRaw) {
  if (!options || options.memberView === undefined) return planRaw;
  const view = options.memberView;
  if (!require('./forge-execution-batch').isMemberView(view) || view.canonical_plan_sha256 !== sha256(planRaw)
      || view.runtime_contract_sha256 !== require('./forge-code-roots').digest(contract)) throw new Error('delivery-member-view-invalid');
  return view.runtime_plan_text;
}

function buildDelivery(input, options = {}) {
  if (!isObject(input) || ![1, 2].includes(input.schema_version)) throw new Error('input schema_version 1 or 2 is required');
  const unit = input.unit;
  if (!unitKey(unit)) throw new Error('input.unit must contain a valid type and id');
  if (unit.type === 'slice' && Object.hasOwn(unit, 'slice')) throw new Error('input.unit.slice must be omitted for slice delivery');
  if (!nonEmpty(options.ownerRoot) || !nonEmpty(options.codeDir)) throw new Error('ownerRoot and codeDir are required');
  const [ownerRootReal, codeDirReal] = rootRealpaths([options.ownerRoot, options.codeDir]);
  const executionContract = input.schema_version === 2 ? require('./forge-code-roots').validateContract(input.execution_contract, { owner: ownerRootReal, revalidate: true }) : null;
  if (executionContract && executionContract.code_roots.find(r => r.id === executionContract.primary_root_id).path !== codeDirReal) throw new Error('delivery-primary-root-mismatch');
  if (options.memberView !== undefined && !executionContract) throw new Error('delivery-member-view-invalid');
  const roots = [...new Set([ownerRootReal, codeDirReal, ...(executionContract?.code_roots.map(r => r.path) || [])])];
  const planResolved = path.isAbsolute(String(input.plan || ''))
    ? { error: 'reference_not_relative' }
    : resolveSafeFile(input.plan, [ownerRootReal], { base: ownerRootReal });
  let planRaw = '';
  const diagnostics = [];
  if (planResolved.error) diagnostics.push(`plan_${planResolved.error}`);
  else {
    // Keep the existing safe physical resolution and 1MiB delivery-source
    // limit; the descriptor read must remain bounded if the file then grows.
    const read = require('./forge-autonomy-sources').readBoundedStableFile(planResolved.path,
      MAX_FILE_BYTES, { expectedReal: fs.realpathSync.native(planResolved.path) });
    if (read.error) diagnostics.push(`plan_${read.error}`);
    else planRaw = read.buffer.toString('utf8');
  }
  const actualPlanFingerprint = planRaw ? sha256(planRaw) : null;
  if (!nonEmpty(input.plan_fingerprint)) diagnostics.push('plan_fingerprint_missing');
  else if (actualPlanFingerprint !== input.plan_fingerprint) diagnostics.push('plan_fingerprint_mismatch');
  const planReference = nonEmpty(input.plan) ? normalizeSlashes(input.plan) : '<plan-missing>';
  const inventory = inventoryPlan(planRaw, planReference, unit);
  diagnostics.push(...inventory.diagnostics);
  const criteria = inventory.criteria;
  // A milestone ROADMAP aggregates children/additional criteria; it is not a task
  // execution plan. Preserve full validation for every structured plan and for
  // task/slice units, including all write/path/root checks.
  const aggregateRoadmap = unit.type === 'milestone' && !hasStructuredMustHaves(planRaw);
  const checkedPlan = executionContract && !aggregateRoadmap
    ? require('./forge-code-roots').validatePlan(memberPlanText(options, executionContract, planRaw), executionContract) : null;
  if (executionContract) attributeCriterionRoots(criteria, executionContract, checkedPlan?.schema_version === 1);
  addAdditionalCriteria(criteria, input.additional_criteria, unit, diagnostics);
  if (criteria.length > MAX_CRITERIA) throw new Error(`criteria limit exceeded (${MAX_CRITERIA})`);
  const context = {
    unit, ownerRoot: ownerRootReal, ownerRootReal, codeDirReal, roots, executionContract,
    sourceEnvelopes: options.sourceEnvelopes,
    planFingerprint: actualPlanFingerprint,
    inputPlanFingerprintValid: nonEmpty(input.plan_fingerprint) && input.plan_fingerprint === actualPlanFingerprint,
  };
  applyBindings(input, criteria, context, diagnostics);
  let classified = criteria.map(classifyCriterion);
  const children = aggregateChildren(input, context, diagnostics);
  classified = classified.concat(children.criteria);
  const ownKey = unitKey(unit);
  const output = {
    schema_version: SCHEMA_VERSION,
    generated_by: 'forge-delivery',
    ...(executionContract ? { execution_contract: executionContract } : {}),
    unit: canonical(unit),
    plan: { reference: planReference, fingerprint: actualPlanFingerprint, structured: inventory.structured },
    criteria: classified,
    facts: normalizeFacts(input.facts),
    diagnostics: [...new Set(diagnostics)].sort(),
    depth: children.depth,
    lineage: [...new Set([ownKey, ...children.lineage])].sort(),
    source_limits: { max_file_bytes: MAX_FILE_BYTES, max_criteria: MAX_CRITERIA, max_bindings: MAX_BINDINGS, max_children: MAX_CHILDREN, max_depth: MAX_DEPTH },
  };
  return finalizeOutput(output);
}

function escapeMarkdownCell(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\\/g, '&#92;').replace(/`/g, '&#96;').replace(/\|/g, '&#124;')
    .replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/!/g, '&#33;')
    .replace(/\*/g, '&#42;').replace(/_/g, '&#95;').replace(/~/g, '&#126;')
    .replace(/\r?\n/g, '<br>');
}
function evidenceText(criterion) {
  if (!criterion.evidence || criterion.evidence.length === 0) return 'nenhuma';
  return criterion.evidence.map((entry) => {
    const reasons = Array.isArray(entry.reasons) && entry.reasons.length ? ` [${entry.reasons.join(', ')}]` : '';
    return `${entry.positive ? 'ok' : entry.negative ? 'falha' : 'limite'}: ${entry.source}${reasons}`;
  }).join('; ');
}
// Human lead for the delivery section. It only counts and names what the
// delivery already states; facts stay separate and never promote one another.
function renderDeliverySummary(delivery, ranked, detail) {
  const count = (status) => ranked.filter((criterion) => criterion.status === status).length;
  const pending = ranked.filter((criterion) => criterion.status !== 'verificado');
  const named = pending.slice(0, 3).map((criterion) => escapeMarkdownCell(criterion.id)).join(', ');
  const more = pending.length > 3 ? ` e mais ${pending.length - 3} em ${escapeMarkdownCell(detail)}` : '';
  const facts = delivery.facts.map((fact) => `${FACT_LABELS[fact.name]} — ${escapeMarkdownCell(fact.status)}`).join('; ');
  return `Resumo: ${count('verificado')} verificado(s), ${count('parcialmente verificado')} parcialmente verificado(s)`
    + ` e ${count('não verificado')} não verificado(s) de ${ranked.length} critério(s).`
    + ` Pendências: ${pending.length ? `${named}${more}` : 'nenhuma'}.`
    + ` Fatos: ${facts || 'nenhum informado'}. Um fato não implica outro.`;
}
function renderDeliveryMarkdown(delivery, options = {}) {
  const limit = Number.isInteger(options.tableLimit) && options.tableLimit > 0 ? options.tableLimit : 50;
  const detail = options.detailReference || `${delivery.unit.id}-DELIVERY.json`;
  const ranked = [...delivery.criteria].sort((a, b) => {
    const rank = { 'não verificado': 0, 'parcialmente verificado': 1, verificado: 2 };
    return (rank[a.status] - rank[b.status]) || a.id.localeCompare(b.id);
  });
  const visible = ranked.slice(0, limit);
  const omitted = ranked.slice(limit);
  const lines = ['## Entrega por critério', '', `Detalhe integral reconstruível: ${escapeMarkdownCell(detail)}`, '', '| Critério | Situação | Evidência | Ambiente exercitado | Pendência/limite |', '|---|---|---|---|---|'];
  for (const criterion of visible) {
    const environments = [...new Set((criterion.evidence || []).map((entry) => entry.environment).filter(nonEmpty))];
    lines.push(`| ${escapeMarkdownCell(`${criterion.id} — ${criterion.text} (${criterion.reference})`)} | ${escapeMarkdownCell(criterion.status)} | ${escapeMarkdownCell(evidenceText(criterion))} | ${escapeMarkdownCell(environments.join('; ') || 'não informado')} | ${escapeMarkdownCell((criterion.pending || []).join('; ') || 'nenhuma')} |`);
  }
  if (omitted.length) {
    const counts = omitted.reduce((acc, item) => { acc[item.status] = (acc[item.status] || 0) + 1; return acc; }, {});
    lines.push(`| … ${omitted.length} critério(s) no detalhe integral | tabela limitada | ${escapeMarkdownCell(JSON.stringify(counts))} | — | consultar ${escapeMarkdownCell(detail)} |`);
  }
  lines.push('', '### Fatos independentes', '', '| Fato | Situação | Referência |', '|---|---|---|');
  for (const fact of delivery.facts) lines.push(`| ${FACT_LABELS[fact.name]} | ${escapeMarkdownCell(fact.status)} | ${escapeMarkdownCell(fact.reference || 'não informado')} |`);
  if (delivery.diagnostics.length) lines.push('', `Diagnósticos: ${delivery.diagnostics.map(escapeMarkdownCell).join('; ')}.`);
  // summary:false reproduces the historical table-only bytes (canonical SUMMARY).
  if (options.summary !== false) lines.splice(2, 0, renderDeliverySummary(delivery, ranked, detail), '');
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (['--input', '--owner-root', '--code-dir', '--detail-reference', '--table-limit'].includes(arg)) result[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++index];
    else if (arg === '--json') result.format = 'json';
    else if (arg === '--markdown') result.format = 'markdown';
    else throw new Error(`unknown option: ${arg}`);
  }
  if (!result.input || !result.ownerRoot || !result.codeDir || !result.format) throw new Error('usage: forge-delivery.js --input <json> --owner-root <path> --code-dir <path> (--json|--markdown)');
  return result;
}

function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const roots = rootRealpaths([args.ownerRoot, args.codeDir]);
  const loaded = readJsonReference(args.input, roots, new Map(), { base: roots[0] });
  if (loaded.error) throw new Error(`input_${loaded.error}`);
  const delivery = buildDelivery(loaded.value, { ownerRoot: args.ownerRoot, codeDir: args.codeDir });
  if (args.format === 'json') process.stdout.write(`${JSON.stringify(delivery, null, 2)}\n`);
  else process.stdout.write(renderDeliveryMarkdown(delivery, { detailReference: args.detailReference, tableLimit: Number(args.tableLimit) || undefined }));
}

module.exports = {
  SCHEMA_VERSION, MAX_FILE_BYTES, MAX_CRITERIA, MAX_BINDINGS, MAX_CHILDREN, MAX_DEPTH, MAX_OBSERVATIONS,
  sha256, canonical, fingerprint, unitKey, normalizeArtifactPath, resolveSafeFile, inventoryPlan, classifyCriterion,
  buildDelivery, renderDeliveryMarkdown, escapeMarkdownCell, finalizeOutput, validateExecutionBindings,
};

if (require.main === module) {
  try { runCli(); } catch (error) { process.stderr.write(`${JSON.stringify({ error: error.message })}\n`); process.exitCode = 1; }
}
