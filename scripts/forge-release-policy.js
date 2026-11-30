'use strict';

const { MATRIX } = require('./forge-offline-ci.js');

// Reviewed Git blob bytes, not checkout bytes or GitHub workflow metadata.
// Updating a workflow requires reviewing its semantic mappings and these pins.
const POLICY = {
  schema_version: 1,
  branch: 'master',
  ref: 'refs/heads/master',
  origin_event: 'push',
  release_workflow: '.github/workflows/release.yml',
  workflows: {
    ci: {
      filename: 'ci.yml', path: '.github/workflows/ci.yml',
      blob_oid: '7e6843947678e0106006769fe7d934ccad4fc9a5',
      blob_sha256: 'd448e9384531bd636de08b537fac9e773ccbfb9e294eaf258eec70d3a64bb615',
      jobs: [
        { key: 'validation-mode', kind: 'native', needs: [], name: 'CI validation mode', runner: 'ubuntu-latest', matrix: null },
        { key: 'operational-offline', kind: 'native', needs: [],
          name: 'Offline ${{ matrix.host }} / ${{ matrix.platform }}',
          runner: '${{ matrix.os }}', matrix: { include: [
            { host: 'both', os: 'ubuntu-latest', platform: 'linux' },
            { host: 'both', os: 'macos-latest', platform: 'darwin' },
            { host: 'both', os: 'windows-latest', platform: 'win32' },
          ] } },
        { key: 'test', kind: 'native', needs: ['validation-mode'], name: 'Tests (${{ matrix.label }})', max_parallel: 20,
          runner: '${{ matrix.os }}', matrix: { include: [
            {"os":"ubuntu-latest","platform":"linux","shard-index":0,"shard-count":5,"label":"ubuntu-latest, shard 1/5","workers":3,"single-worker-jobs":0},
            {"os":"ubuntu-latest","platform":"linux","shard-index":1,"shard-count":5,"label":"ubuntu-latest, shard 2/5","workers":3,"single-worker-jobs":0},
            {"os":"ubuntu-latest","platform":"linux","shard-index":2,"shard-count":5,"label":"ubuntu-latest, shard 3/5","workers":3,"single-worker-jobs":0},
            {"os":"ubuntu-latest","platform":"linux","shard-index":3,"shard-count":5,"label":"ubuntu-latest, shard 4/5","workers":3,"single-worker-jobs":0},
            {"os":"ubuntu-latest","platform":"linux","shard-index":4,"shard-count":5,"label":"ubuntu-latest, shard 5/5","workers":3,"single-worker-jobs":0},
            {"os":"macos-latest","platform":"darwin","shard-index":0,"shard-count":5,"label":"macos-latest, shard 1/5","workers":3,"single-worker-jobs":0},
            {"os":"macos-latest","platform":"darwin","shard-index":1,"shard-count":5,"label":"macos-latest, shard 2/5","workers":3,"single-worker-jobs":0},
            {"os":"macos-latest","platform":"darwin","shard-index":2,"shard-count":5,"label":"macos-latest, shard 3/5","workers":3,"single-worker-jobs":0},
            {"os":"macos-latest","platform":"darwin","shard-index":3,"shard-count":5,"label":"macos-latest, shard 4/5","workers":3,"single-worker-jobs":0},
            {"os":"macos-latest","platform":"darwin","shard-index":4,"shard-count":5,"label":"macos-latest, shard 5/5","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":0,"shard-count":10,"label":"windows-latest, shard 1/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":1,"shard-count":10,"label":"windows-latest, shard 2/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":2,"shard-count":10,"label":"windows-latest, shard 3/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":3,"shard-count":10,"label":"windows-latest, shard 4/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":4,"shard-count":10,"label":"windows-latest, shard 5/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":5,"shard-count":10,"label":"windows-latest, shard 6/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":6,"shard-count":10,"label":"windows-latest, shard 7/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":7,"shard-count":10,"label":"windows-latest, shard 8/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":8,"shard-count":10,"label":"windows-latest, shard 9/10","workers":3,"single-worker-jobs":0},
            {"os":"windows-latest","platform":"win32","shard-index":9,"shard-count":10,"label":"windows-latest, shard 10/10","workers":3,"single-worker-jobs":0},
          ] } },
        { key: 'pr-critical-linux', kind: 'native', needs: [], name: 'PR critical (ubuntu-latest)',
          runner: 'ubuntu-latest', matrix: null },
        { key: 'pr-critical-macos', kind: 'native', needs: [], name: 'PR critical (macos-latest)',
          runner: 'macos-latest', matrix: null },
        { key: 'pr-critical-windows', kind: 'native', needs: [], name: 'PR critical (windows-latest)',
          runner: 'windows-latest', matrix: null },
        { key: 'required-offline-windows', kind: 'alias', needs: ['operational-offline'],
          name: 'Offline ${{ matrix.host }} / ${{ matrix.platform }}', runner: 'ubuntu-latest',
          matrix: { host: ['claude', 'codex'], platform: ['linux', 'darwin', 'win32'] } },
        { key: 'required-tests-windows', kind: 'alias', needs: ['validation-mode', 'test', 'pr-critical-windows'],
          name: 'Tests (windows-latest)', runner: 'ubuntu-latest', matrix: null },
        { key: 'required-tests-macos', kind: 'alias', needs: ['validation-mode', 'test', 'pr-critical-macos'],
          name: 'Tests (macos-latest)', runner: 'ubuntu-latest', matrix: null },
        { key: 'required-tests-linux', kind: 'alias', needs: ['validation-mode', 'test', 'pr-critical-linux'],
          name: 'Tests (ubuntu-latest)', runner: 'ubuntu-latest', matrix: null },
      ],
    },
    app: {
      filename: 'app.yml', path: '.github/workflows/app.yml',
      blob_oid: '2b8b405ca5e30d2213cad659d1f26d084df95938',
      blob_sha256: 'aa82f5187c6872e6cb8f9b468f5812b4f1e118fba0997b4351ea7c2f4f07296f',
      jobs: [{ key: 'app', kind: 'native', needs: [], name: 'Swift app and PTY regressions', runner: 'macos-26', matrix: null }],
    },
    release: {
      filename: 'release.yml', path: '.github/workflows/release.yml',
      blob_oid: 'e2aa55f21757438d3b1f60e578ba4ff94808f347',
      blob_sha256: '3397f1470b33e654933a87d05405db3e606f0de54c184c4d01f207c33ee3f49a',
      // Release is source-pinned but never waits for itself; job identity binds receipts.
      jobs: [
        { key: 'coordinator', kind: 'coordinator', name: 'Release coordinator', needs: [], runner: 'ubuntu-latest', matrix: null, permissions: { contents: 'read', actions: 'read', 'pull-requests': 'read' } },
        { key: 'publisher', kind: 'publisher', name: 'Release publisher', needs: ['coordinator'], runner: 'ubuntu-latest', matrix: null, permissions: { contents: 'write', actions: 'read', 'pull-requests': 'read' } },
      ],
    },
  },
  local: {
    version: 'forge-release-version --check; preserve no-publication/semver semantics',
    tree: 'clean before and after; stable HEAD and status',
    hosts: MATRIX.hosts, platforms: MATRIX.platforms, suites: MATRIX.suites,
    offline_kind: 'simulation',
    regeneration_platforms: MATRIX.platforms,
    regeneration: 'three unique platforms; matching tree/package digests; idempotent',
    package: 'forge-package build/checksum', security: 'forge-release-gate securityAudit',
    real_provider_smoke: 'manual-opt-in',
    ci_baseline: 'no new failures and no stale known-failure entries; discover suites dynamically',
  },
};

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

module.exports = deepFreeze(POLICY);
