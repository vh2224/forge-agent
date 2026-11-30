'use strict';
// Real minimum PR checks. FULL remains the same-SHA release prerequisite.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const CATALOG = Object.freeze([
  'forge-ci-workflow.test.js',
  'forge-offline-ci.test.js',
  'forge-release-checks.test.js',
  'forge-release-gate.test.js',
  'forge-release-workflow.test.js',
  'forge-unit-lease.test.js',
  'forge-write-claim.test.js',
  'forge-protected-owner-activity.test.js',
  'forge-native-host-profile.test.js',
  'forge-native-host-request.test.js',
  'forge-native-supervision.test.js',
  'forge-procedure-context.test.js',
  'forge-personal-context.test.js',
  'forge-ci-units.test.js',
  'forge-ci-shards.test.js',
  'forge-ci-parallel.test.js',
  'forge-dispatch-policy.test.js',
  'forge-dispatch-guard.test.js',
  'forge-dispatch-resolve.test.js',
  'forge-dispatch-security.test.js',
  'forge-unit-controller.test.js',
  'run-tests-changed.test.js',
  'run-tests-shards.test.js',
]);

function validateCatalog(available) {
  if (!Array.isArray(available) || !CATALOG.length || new Set(CATALOG).size !== CATALOG.length)
    throw new Error('pr-gates-catalog-invalid');
  const selected = available.filter(name => CATALOG.some(match => name.toLowerCase().includes(match)));
  if (selected.length !== CATALOG.length || new Set(selected).size !== CATALOG.length
      || CATALOG.some(name => !selected.includes(name))) throw new Error('pr-gates-catalog-incomplete-or-ambiguous');
  return CATALOG.slice();
}

function run(invoke = spawnSync) {
  const root = path.resolve(__dirname, '..');
  const available = fs.readdirSync(__dirname).filter(name => name.endsWith('.test.js'));
  const catalog = validateCatalog(available);
  const commands = [
    [path.join(__dirname, 'run-tests.js'), ...catalog.flatMap(name => ['--match', name]), '--verbose'],
    [path.join(__dirname, 'forge-native-host-bridge.test.js'), '--manifest-spool-only'],
  ];
  console.log(`PR checks: ${catalog.length} critical suites and existing Bridge manifest/spool scenario; complete suite runs in FULL CI.`);
  for (const args of commands) {
    const result = invoke(process.execPath, args, { cwd: root, windowsHide: true, shell: false,
      stdio: 'inherit', env: { ...process.env, FORGE_KEYCHAIN_DISABLED: '1' } });
    if (!result || result.error || result.signal || result.status !== 0)
      return result && Number.isInteger(result.status) && result.status > 0 ? result.status : 1;
  }
  return 0;
}

module.exports = { CATALOG, validateCatalog, run };
if (require.main === module) {
  try {
    if (process.argv.length !== 2) throw new Error('pr-gates-unexpected-argument');
    process.exitCode = run();
  } catch (error) { console.error(error.code || error.message); process.exitCode = 2; }
}
