'use strict';

// Read-only authenticated evidence. No artifact or workflow output grants reuse.
const fs = require('fs');
const crypto = require('crypto');
const POLICY = require('./forge-release-policy.js');
const proofs = new WeakMap();
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;
const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
function fail(code) { throw Object.assign(new Error(code), { code }); }
function sameRepo(value, repository) {
  return value && value.id === repository.id && value.full_name === repository.full_name && value.fork === false;
}
function signature(run) {
  return JSON.stringify([run.id, run.workflow_id, run.path, run.event, run.head_sha, run.head_branch,
    run.run_attempt, run.status, run.conclusion, run.created_at, run.updated_at, run.run_started_at,
    run.repository && [run.repository.id, run.repository.full_name, run.repository.fork],
    run.head_repository && [run.head_repository.id, run.head_repository.full_name, run.head_repository.fork]]);
}
function isVerifiedProof(proof, candidate, policy = POLICY) {
  const binding = proof && proofs.get(proof);
  return !!binding && binding.sha === candidate.candidate_sha && binding.repository === JSON.stringify([candidate.repository.id, candidate.repository.full_name]) &&
    binding.policy === sha(JSON.stringify(policy));
}
async function verifyReuse({ reader, session, repository, candidate_sha, policy = POLICY, gitOptions = null }) {
  try {
    if (!positive(repository.id) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository.full_name) ||
        repository.fork === true || !validSha(candidate_sha)) fail('reuse-candidate');
    const base = '/repos/' + repository.full_name;
    const get = async (url, array = false) => (await reader.get(url, session, { allowArray: array })).data;
    const authenticated = await reader.authenticate(repository, session);
    if (!sameRepo(authenticated, repository)) fail('reuse-repository');
    const merge = await get(base + '/git/commits/' + candidate_sha);
    if (merge.sha !== candidate_sha || !merge.tree || !validSha(merge.tree.sha) ||
        !Array.isArray(merge.parents) || merge.parents.length !== 2 || !merge.parents.every(row => validSha(row.sha))) fail('reuse-merge');
    const associatedResponse = await reader.get(base + '/commits/' + candidate_sha + '/pulls?per_page=100', session, { allowArray: true });
    const associated = associatedResponse.data;
    if (!Array.isArray(associated) || associated.length !== 1 || associatedResponse.headers.link || !positive(associated[0].number)) fail('reuse-pr-association');
    const number = associated[0].number;
    // API 2026-03-10 removed merge_commit_sha. Keep both identity reads on the supported PR schema.
    const getPr = async () => (await reader.get(base + '/pulls/' + number, session, { apiVersion: '2022-11-28' })).data;
    const pr = await getPr();
    const prIdentity = value => JSON.stringify([value.number, value.state, value.merged, value.merge_commit_sha,
      value.head && [value.head.sha, value.head.ref, value.head.repo && value.head.repo.id, value.head.repo && value.head.repo.full_name, value.head.repo && value.head.repo.fork],
      value.base && [value.base.ref, value.base.repo && value.base.repo.id, value.base.repo && value.base.repo.full_name, value.base.repo && value.base.repo.fork]]);
    if (pr.number !== number || pr.state !== 'closed' || pr.merged !== true || pr.merge_commit_sha !== candidate_sha ||
        !pr.base || pr.base.ref !== 'master' || !sameRepo(pr.base.repo, repository) || !pr.head || !sameRepo(pr.head.repo, repository) ||
        !validSha(pr.head.sha) || merge.parents[1].sha !== pr.head.sha || typeof pr.head.ref !== 'string') fail('reuse-pr-identity');
    const localGit = gitOptions || { spawnSync: (binary, args, options) => require('child_process').spawnSync(binary, args,
      { ...options, env: require('./forge-offline-ci.js').scrubEnvironment(process.env) }) };
    require('./forge-release-checks.js').gitBytes(['merge-base', '--is-ancestor', merge.parents[0].sha, pr.head.sha], localGit);
    const head = await get(base + '/git/commits/' + pr.head.sha);
    if (head.sha !== pr.head.sha || !head.tree || head.tree.sha !== merge.tree.sha) fail('reuse-tree');
    // These bytes include the explicit PR HEAD checkout and full-by-default mode.
    for (const revision of [candidate_sha, pr.head.sha]) {
      const source = await get(base + '/contents/.github/workflows/ci.yml?ref=' + revision);
      if (source.type !== 'file' || source.path !== '.github/workflows/ci.yml' || source.sha !== policy.workflows.ci.blob_oid ||
          source.encoding !== 'base64' || typeof source.content !== 'string' ||
          sha(Buffer.from(source.content, 'base64')) !== policy.workflows.ci.blob_sha256) fail('reuse-workflow-source');
    }
    const metadata = await get(base + '/actions/workflows/ci.yml');
    if (!positive(metadata.id) || metadata.path !== policy.workflows.ci.path || metadata.state !== 'active') fail('reuse-workflow');
    const endpoint = base + '/actions/workflows/' + metadata.id + '/runs?head_sha=' + pr.head.sha + '&event=pull_request&per_page=100';
    const list = await get(endpoint);
    if (!Number.isSafeInteger(list.total_count) || list.total_count < 1 || list.total_count > 100 ||
        !Array.isArray(list.workflow_runs) || list.workflow_runs.length !== list.total_count) fail('reuse-run-list');
    const runs = list.workflow_runs;
    for (const run of runs) {
      if (!positive(run.id) || run.workflow_id !== metadata.id || run.path !== policy.workflows.ci.path || run.event !== 'pull_request' ||
          run.head_sha !== pr.head.sha || run.head_branch !== pr.head.ref || !sameRepo(run.repository, repository) ||
          !sameRepo(run.head_repository, repository) || !positive(run.run_attempt) || !Number.isFinite(Date.parse(run.created_at)) ||
          !Number.isFinite(Date.parse(run.updated_at)) || run.run_started_at != null && !Number.isFinite(Date.parse(run.run_started_at))) fail('reuse-run-identity');
    }
    const start = run => Date.parse(run.run_started_at || run.created_at);
    runs.sort((left, right) => start(right) - start(left));
    const run = runs[0];
    for (const other of runs.slice(1)) {
      if (start(other) === start(run) || other.status !== 'completed' || Date.parse(other.updated_at) > start(run)) fail('reuse-run-ambiguous');
    }
    if (run.status !== 'completed' || run.conclusion !== 'success') fail('reuse-run-not-success');
    const current = await get(base + '/actions/runs/' + run.id);
    if (signature(current) !== signature(run)) fail('reuse-run-changed');
    const result = await get(base + '/actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=100');
    const expected = require('./forge-release-checks.js').expandJobs(policy.workflows.ci);
    if (!Array.isArray(result.jobs) || result.total_count !== expected.length || result.jobs.length !== expected.length) fail('reuse-coverage');
    const names = new Set(expected.map(job => job.name)), ids = new Set();
    for (const job of result.jobs) {
      if (!positive(job.id) || ids.has(job.id) || !names.delete(job.name) || job.run_id !== run.id || job.head_sha !== pr.head.sha ||
          job.status !== 'completed' || job.conclusion !== 'success' ||
          job.run_attempt !== undefined && job.run_attempt !== run.run_attempt ||
          job.workflow_id !== undefined && job.workflow_id !== metadata.id) fail('reuse-job');
      ids.add(job.id);
    }
    if (names.size) fail('reuse-coverage');
    const after = await get(base + '/actions/runs/' + run.id), latest = await get(endpoint);
    if (signature(after) !== signature(run) || !Array.isArray(latest.workflow_runs) || latest.total_count !== list.total_count ||
        JSON.stringify(latest.workflow_runs.map(signature).sort()) !== JSON.stringify(runs.map(signature).sort()) ||
        prIdentity(await getPr()) !== prIdentity(pr)) fail('reuse-snapshot-changed');
    const proof = Object.freeze({ candidate_sha, pr: number, head_sha: pr.head.sha, tree: merge.tree.sha,
      workflow_id: metadata.id, run_id: run.id, attempt: run.run_attempt, full_jobs: expected.length });
    proofs.set(proof, { sha: candidate_sha, repository: JSON.stringify([repository.id, repository.full_name]), policy: sha(JSON.stringify(policy)) });
    return { reusable: true, proof };
  } catch (error) {
    return { reusable: false, reason: error && typeof error.code === 'string' && /^[a-z][a-z0-9-]{0,80}$/.test(error.code) ? error.code : 'reuse-unavailable' };
  }
}
async function main(argv, env = process.env) {
  if (argv.length !== 4 || argv[0] !== '--sha' || !validSha(argv[1]) || argv[2] !== '--output' || !argv[3]) fail('reuse-cli-arguments');
  let result = { reusable: false, reason: 'full-event-default' };
  if (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/master' && env.GITHUB_SHA === argv[1] &&
      env.GITHUB_WORKFLOW_SHA === argv[1] && env.GITHUB_WORKFLOW_REF === env.GITHUB_REPOSITORY + '/.github/workflows/ci.yml@refs/heads/master') {
    const repository = { id: Number(env.GITHUB_REPOSITORY_ID), full_name: env.GITHUB_REPOSITORY, fork: false };
    try {
      const reader = require('./forge-release-github.js').createGitHubReader({ token: env.GH_TOKEN || env.GITHUB_TOKEN });
      result = await verifyReuse({ reader, session: reader.startSession(), repository, candidate_sha: argv[1] });
    } catch (_) { result = { reusable: false, reason: 'reuse-unavailable' }; }
  }
  fs.appendFileSync(argv[3], 'full=' + String(!result.reusable) + '\n');
  return result;
}
module.exports = { verifyReuse, isVerifiedProof, main };
if (require.main === module) main(process.argv.slice(2)).then(result => process.stdout.write(JSON.stringify(result) + '\n'))
  .catch(() => { process.stderr.write('CI reuse decision failed; full validation remains required.\n'); process.exitCode = 1; });
