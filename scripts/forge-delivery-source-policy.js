'use strict';
// Only capture writes an object. Historical/current readers never recover a
// missing captured blob from today's policy or mutate the object database.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { git } = require('./forge-git-process');
const { readBoundedStableFile } = require('./forge-autonomy-sources');
const fail = () => { throw Object.assign(new Error('delivery-source-policy-unproven'), { code: 'delivery-source-policy-unproven' }); };
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const SVN_SOURCE_LIMIT = 256;
const SVN_SOURCE_BYTES = 8 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const literalSource = value => typeof value === 'string' && value.length <= 1024 && !/[\\:\x00-\x1f*?\[\]]/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..' && !/^\.(?:git|svn|gsd)$/i.test(part));

function captureSvnSources(root, snapshot, declared) {
  if (snapshot.vcs !== 'svn' || !declared?.length) return;
  const state = snapshot.svn_state;
  if (!state?.coverage?.complete || !Array.isArray(state.baseline?.inventory) || !Array.isArray(state.entries)
      || !SHA256.test(state.baseline.fingerprint || '')) fail();
  const key = require('./forge-code-roots').key;
  const dirty = new Set(snapshot.pre_dirty.map(row => key(row.path)));
  const trackedFiles = new Set(state.baseline.inventory.filter(row => row.kind === 'file').map(row => key(row.path)));
  const observed = new Map(state.entries.map(row => [key(row.path), row]));
  // SVN's strict census folds Windows path casing. Keep the case used by the
  // plan for the evidence identifier and use the physical key for membership.
  const paths = [...new Map(declared.filter(file => literalSource(file) && !dirty.has(key(file)) && trackedFiles.has(key(file)))
    .map(file => [key(file), file])).values()].sort();
  if (paths.length > SVN_SOURCE_LIMIT) fail();
  let remaining = SVN_SOURCE_BYTES;
  const files = paths.map(relative => {
    const absolute = path.join(root, relative);
    const result = readBoundedStableFile(absolute, remaining, { expectedReal: absolute });
    if (result.error || result.stat.nlink !== 1) fail();
    remaining -= result.buffer.length;
    const row = observed.get(key(relative));
    const hash = crypto.createHash('sha256').update(result.buffer).digest('hex');
    if (row?.kind !== 'file' || row.status?.item !== 'normal' || !['none', 'normal'].includes(row.status.props) || row.hash !== hash) fail();
    return { path: relative, hash };
  });
  if (!files.length) return;
  const body = { schema_version: 1, revision: snapshot.start_sha, baseline_sha256: state.baseline.fingerprint,
    workspace_sha256: digest(snapshot.pre_dirty), files };
  return { ...body, sha256: digest(body) };
}

function readSvnSources(envelope) {
  const { sha256, ...body } = envelope.svn_source_bindings || {};
  const measuredBaseline = Object.hasOwn(body, 'baseline_sha256');
  if (Object.keys(body).sort().join() !== `${measuredBaseline ? 'baseline_sha256,' : ''}files,revision,schema_version,workspace_sha256`
      || measuredBaseline && !SHA256.test(body.baseline_sha256 || '')
      || body.schema_version !== 1 || !/^\d+(?::\d+)?$/.test(body.revision || '') || body.revision !== envelope.revision
      || body.workspace_sha256 !== digest(envelope.workspace) || sha256 !== digest(body)
      || !Array.isArray(body.files) || !body.files.length || body.files.length > SVN_SOURCE_LIMIT) fail();
  const key = require('./forge-code-roots').key;
  const dirty = new Set(envelope.workspace.map(row => key(row.path))), bindings = new Map();
  for (const row of body.files) {
    if (!row || Object.keys(row).sort().join() !== 'hash,path' || !literalSource(row.path)
        || dirty.has(key(row.path)) || bindings.has(key(row.path)) || !SHA256.test(row.hash || '')) fail();
    bindings.set(key(row.path), row.hash);
  }
  return bindings;
}
function ignoredInventory(root) {
  try {
    const paths = git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', '.',
      ':(glob,exclude)**/node_modules/**', ':(glob,exclude)**/.gsd/**',
      ':(glob,exclude)**/.git/**', ':(glob,exclude)**/.svn/**'], {
      maxBuffer: 4 * 1024 * 1024, timeout: 10000,
      env: { GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' },
    }).split('\0').filter(Boolean);
    if (paths.length > 65536) fail();
    const installation = require('./forge-surgical-reset').isInstallArtifactPath;
    const sources = paths.filter(value => !installation(value) && !/(?:^|\/)(?:\.gsd|\.git|\.svn)(?:\/|$)/.test(value));
    if (sources.some(value => value.length > 1024 || /[\\\x00-\x1f:]/.test(value)
        || value.split('/').some(part => !part || part === '.' || part === '..'))) fail();
    return [...new Set(sources)].sort();
  } catch { fail(); }
}
function capturePolicy(root, snapshot) {
  const row = snapshot.pre_dirty.find(entry => entry.path === '.gitignore');
  if (!row || row.hash === null) return;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.hash || '')) fail();
  const file = path.join(root, '.gitignore');
  try {
    const initial = fs.lstatSync(file);
    if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1) fail();
    const first = readBoundedStableFile(file, 1024 * 1024, { expectedReal: file });
    if (first.error || first.stat.nlink !== 1) fail();
    const stored = git(root, ['hash-object', '-w', '--path=.gitignore', '--stdin'], {
      input: first.buffer, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 4096,
    }).trim();
    const last = readBoundedStableFile(file, 1024 * 1024, { expectedReal: file });
    const final = fs.lstatSync(file);
    if (stored !== row.hash || last.error || !first.buffer.equals(last.buffer)
        || !final.isFile() || final.isSymbolicLink() || final.nlink !== 1
        || first.stat.dev !== last.stat.dev || first.stat.ino !== last.stat.ino
        || first.stat.mtimeMs !== last.stat.mtimeMs || first.stat.ctimeMs !== last.stat.ctimeMs) fail();
  } catch { fail(); }
}
function physicallyAbsent(root, relative) {
  if (typeof relative !== 'string' || relative.length > 1024 || /[\\\x00-\x1f:]/.test(relative)) return false;
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return false;
  let at = root;
  for (const part of parts) {
    at = path.join(at, part);
    try {
      const entry = fs.lstatSync(at);
      if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
    } catch (error) { return error.code === 'ENOENT'; }
  }
  return false;
}
function measuredRemovals(root, snapshot) {
  const nullPaths = snapshot.pre_dirty.filter(row => row.hash === null).map(row => row.path);
  if (!nullPaths.length) return [];
  const options = { maxBuffer: 4 * 1024 * 1024, timeout: 10000,
    env: { GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' } };
  try {
    const missing = git(root, ['ls-files', '--deleted', '-z'], options);
    const staged = git(root, ['diff-index', '--cached', '--no-renames', '--diff-filter=D', '--name-only', '-z', snapshot.start_sha, '--'], options);
    const candidates = new Set([...missing.split('\0'), ...staged.split('\0')].filter(Boolean));
    if (candidates.size > 65536 || nullPaths.length > 65536) fail();
    return [...new Set(nullPaths.filter(relative => candidates.has(relative) && physicallyAbsent(root, relative)))].sort();
  } catch { fail(); }
}
function capture(root, snapshot) {
  if (snapshot.vcs !== 'git') return;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshot.start_sha || '') || !Array.isArray(snapshot.pre_dirty)) fail();
  const ignored = ignoredInventory(root);
  const removed = measuredRemovals(root, snapshot);
  capturePolicy(root, snapshot);
  // No history reader inventories today's ignores. The captured inventory is
  // bound to the same revision and exact dirty overlay as its source envelope.
  const final = require('./forge-surgical-reset').captureAttemptSnapshot(root);
  if (final.start_sha !== snapshot.start_sha || digest(final.pre_dirty) !== digest(snapshot.pre_dirty)
      || digest(ignoredInventory(root)) !== digest(ignored)
      || digest(measuredRemovals(root, final)) !== digest(removed)) fail();
  const body = { schema_version: 1, revision: snapshot.start_sha,
    workspace_sha256: digest(snapshot.pre_dirty), ignored, ...(removed.length ? { removed } : {}) };
  return { ...body, sha256: digest(body) };
}
function irrelevantRule(rule, pattern) {
  // These namespaces cannot be delivery sources at any depth (code-roots).
  if (['.gsd/', '.git/', '.svn/'].includes(rule)) return true;
  if (rule.includes('\\')) return false;
  const body = rule.replace(/^!/, ''), anchored = body.startsWith('/');
  const relative = body.replace(/^\//, '').replace(/\/$/, '');
  // A basename rule also applies below the source prefix; it is not a root
  // path just because the current checkout has no matching nested directory.
  if (!anchored && !relative.includes('/')) return false;
  const rulePrefix = relative.split(/[*?\[]/, 1)[0];
  const fixedRule = /[*?\[]/.test(relative) ? rulePrefix.replace(/[^/]*$/, '') : rulePrefix;
  const fixedSource = pattern.slice(0, pattern.search(/[*?]/)).replace(/[^/]*$/, '');
  const a = fixedRule.replace(/\/$/, ''), b = fixedSource.replace(/\/$/, '');
  if (!a || !b || [a,b].some(value => value.split('/').some(part => !part || part === '.' || part === '..'))) return false;
  return a !== b && !a.startsWith(b + '/') && !b.startsWith(a + '/');
}
module.exports = { capture, captureSvnSources, readSvnSources, irrelevantRule };
