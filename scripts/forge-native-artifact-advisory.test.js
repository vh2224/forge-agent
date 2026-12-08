'use strict';
const assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const native=require('./forge-native-recovery-delivery'),advisory=require('./forge-native-artifact-advisory'),side=require('./forge-unit-sidecar');
const {fixture}=require('./forge-native-recovery-delivery.test'),{capabilities}=require('./forge-recovery-transition.test');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
async function setup(mode='initializer'){
  const f=await fixture();
  try{
    const handoff=await side.recoverUnitSidecar(f.request,f.recovery,f.runtime),request=handoff.result.request;
    const nativeInvocation=require('./forge-native-invocation').buildNativeInvocation({hostRuntime:'codex',resolvedDispatch:request.route,activeCapabilities:capabilities,prompt:'Helper advisory fixture; no provider invocation.',forkTurns:'none',taskName:'advisory',agentType:'forge-executor'});
    const observedLine=mode==='global'?'1..5':'PASS helper observer returns increment';
    for(const root of f.contract.code_roots)fs.writeFileSync(path.join(root.path,'check.cjs'),(mode==='no-import'?"require('assert').ok(require('fs').readFileSync('same.txt','utf8').includes('notify'));":"require('assert').equal(require('./same.txt').notify(1),2);")+'console.log('+JSON.stringify(observedLine)+');');
    const pointers=[],options={request,nativeInvocation,assertBoundary:f.assertBoundary,assertAuthority:f.assertBoundary,persistDeliveryReceipt:p=>pointers.push(p)};
    const first=native.prepare(options);first.start();
    for(const root of f.contract.code_roots)fs.writeFileSync(path.join(root.path,'same.txt'),mode==='ordinary-empty'?"function absent() {}\nmodule.exports={notify:value=>value+1};\n":"let notify = () => {};\nnotify = (value) => { return value+1; };\nmodule.exports={notify};\n");
    const result=f.result();for(const item of result.must_haves_status){if(item.kind==='artifact')item.evidence=[{root_id:item.root_id,check:'node check.cjs',stdout_line:observedLine}];else for(const e of item.evidence)e.stdout_line=observedLine;}
    first.returned(result);assert.throws(()=>first.verify(result),/artifact-evidence-not-executed/);
    const captureFile=fs.readdirSync(path.dirname(request.resultFile)).filter(n=>/^forge-verification-[a-f0-9]{64}\.json$/.test(n)).map(n=>path.join(path.dirname(request.resultFile),n)).find(file=>JSON.parse(fs.readFileSync(file)).dispatch_id===request.dispatchId);
    assert(captureFile);const returnedReceiptFile=pointers.at(-1).file,savedManifest=JSON.parse(fs.readFileSync(request.resultFile+'.manifest.json'));
    return {...f,request,result,options,captureFile,returnedReceiptFile,savedManifest};
  }catch(error){f.cleanup();throw error;}
}
const review=dossier=>({reference:'fixture:independent-semantic-review',reviewer:'fixture-reviewer',producer:'fixture-writer',pending_questions:[],...Object.fromEntries(['manifest_sha256','receipt_sha256','result_sha256','capture_sha256'].map(k=>[k,dossier[k]])),criteria:dossier.criteria.map(c=>({criterion_id:c.criterion_id,artifact_sha256:c.artifact_sha256,flags_sha256:c.flags_sha256,classification:c.classification||'intentional-callback-initializer',rationale:c.classification==='generated-content-equality'?'Reviewed fresh generator/input equality and actual direct-generator assertions; original line-count flag stays visible.':'Read the exact helper and direct-import test: real replacement returns increment; empty initializer is not missing implementation.',checks:c.candidate_checks}))});
async function generatedFixture(noImport=false){
  const f=await fixture({existenceOnly:true,generatedArtifact:true});
  try{
    const handoff=await side.recoverUnitSidecar(f.request,f.recovery,f.runtime),request=handoff.result.request;
    for(const root of f.contract.code_roots){
      fs.writeFileSync(path.join(root.path,'input.json'),JSON.stringify({value:'observed'}));
      fs.writeFileSync(path.join(root.path,'generator.cjs'),"exports.render=()=> '# Generated '+JSON.parse(require('fs').readFileSync(__dirname+'/input.json','utf8')).value+'\\n';");
      fs.writeFileSync(path.join(root.path,'check.cjs'),(noImport?"require('assert').ok(require('fs').readFileSync('same.md','utf8').includes('Generated'));":"require('assert').equal(require('fs').readFileSync('same.md','utf8'),require('./generator.cjs').render());")+"console.log('PASS fresh generated content equals input');");
    }
    const nativeInvocation=require('./forge-native-invocation').buildNativeInvocation({hostRuntime:'codex',resolvedDispatch:request.route,activeCapabilities:capabilities,prompt:'Generated advisory fixture; no provider.',forkTurns:'none',taskName:'generated',agentType:'forge-executor'});
    const pointers=[],options={request,nativeInvocation,assertBoundary:f.assertBoundary,assertAuthority:f.assertBoundary,persistDeliveryReceipt:p=>pointers.push(p)},first=native.prepare(options);first.start();
    for(const root of f.contract.code_roots)fs.writeFileSync(path.join(root.path,'same.md'),require(path.join(root.path,'generator.cjs')).render());
    const result=f.result();for(const item of result.must_haves_status){if(item.kind==='artifact')item.evidence=[{root_id:item.root_id,check:'node check.cjs',stdout_line:'PASS fresh generated content equals input'}];else for(const e of item.evidence)e.stdout_line='PASS fresh generated content equals input';}
    first.returned(result);assert.throws(()=>first.verify(result),/artifact-advisory-ineligible/);
    const captureFile=fs.readdirSync(path.dirname(request.resultFile)).filter(n=>/^forge-verification-[a-f0-9]{64}\.json$/.test(n)).map(n=>path.join(path.dirname(request.resultFile),n)).find(file=>JSON.parse(fs.readFileSync(file)).dispatch_id===request.dispatchId);assert(captureFile);
    const attestGeneration=scope=>{const q=require('./forge-code-roots').resolvePath(f.contract,scope.artifact_path),root=f.contract.code_roots.find(r=>r.id===q.root_id);return{reference:'fixture:fresh-generation',content:require(path.join(root.path,'generator.cjs')).render(),sources:[{path:q.root_id+'::generator.cjs',role:'generator'},{path:q.root_id+'::input.json',role:'input'}]};};
    return{...f,request,result,options,captureFile,returnedReceiptFile:pointers.at(-1).file,savedManifest:JSON.parse(fs.readFileSync(request.resultFile+'.manifest.json')),attestGeneration};
  }catch(error){f.cleanup();throw error;}
}

const VITEST_COMMAND = 'node ./node_modules/vitest/vitest.mjs run --reporter=verbose helper.test.js';
const VITEST_TEST = 'helper.test.js';
const VITEST_SUITE = 'artifact behavior';
const VITEST_CASE = 'uses stable inert teardown for invalid input';
const CONSTRUCTOR_CASE = 'preserves prototype defaults in an account clone';
const UNRELATED_CASE = 'checks an independent arithmetic invariant';
const FORGED_CASE = 'assertion title with no test in the source';
const viteLine = (name, elapsed = 1) => `✓ ${VITEST_TEST} > ${VITEST_SUITE} > ${name} ${elapsed}ms`;
const VITEST_LINE = viteLine(VITEST_CASE);
const VITEST_SUMMARY = 'Tests  2 passed (2)';
const TRUTH_LINE = 'PASS teardown effects and cross-root fixture linkage';
const NOOP_ARTIFACT = 'same.cjs';
const artifactAt = root => root === 'alpha' ? NOOP_ARTIFACT : VITEST_TEST;
const caseAt = root => root === 'alpha' ? VITEST_CASE : CONSTRUCTOR_CASE;

function fixtureTest(rootId, related) {
  const helper = rootId === 'alpha';
  const declarations = helper ? (related ? `const { attach } = require('./${NOOP_ARTIFACT}');`
    : `// const { attach } = require('./${NOOP_ARTIFACT}');
const attach = input => input ? () => input.dispose() : inert; const inert = () => undefined;`)
    : `function FixtureAccount() {}
FixtureAccount.prototype.active = true;`;
  const body = helper ? `const inert = attach(null);
    assert.equal(attach(undefined), inert);
    assert.equal(inert(), undefined);
    let calls = 0;
    attach({ dispose() { calls++; } })();
    assert.equal(calls, 1);`
    : `const account = new FixtureAccount();
    const copy = Object.assign(Object.create(Object.getPrototypeOf(account)), account);
    assert.equal(copy.active, true);
    assert.equal(Object.hasOwn(copy, 'active'), false);`;
  const unrelated = helper ? 'assert.equal({ attach: 7 }.attach, 7);'
    : 'assert.equal({ FixtureAccount: 7 }.FixtureAccount, 7);';
  return `const assert = require('node:assert/strict');
${declarations}
describe(${JSON.stringify(VITEST_SUITE)}, () => {
  test(${JSON.stringify(caseAt(rootId))}, () => {
    ${body}
  });
  test(${JSON.stringify(UNRELATED_CASE)}, () => {
    ${unrelated}
  });
});
`;
}

async function vitestFixture({ related = true, project = '' } = {}) {
  const roots = require('./forge-code-roots');
  const inProject = file => project ? `${project}/${file}` : file;
  const runner = inProject('node_modules/vitest/vitest.mjs');
  const launcher = inProject('node_modules/cross-env/src/bin/cross-env.js');
  const args = ['run', ...(project ? ['--root', project] : []), '--reporter=verbose', VITEST_TEST];
  const command = project ? `node ${launcher} VITE_CLIENT=fixture node ${runner} ${args.join(' ')}` : VITEST_COMMAND;
  const f = await fixture({ beforeBegin({ request, originalOptions, contract, owner, dir }) {
    const plan = fs.readFileSync(request.planFile, 'utf8').replace('node check.cjs', command)
      .replaceAll('alpha::same.txt', `alpha::${inProject(NOOP_ARTIFACT)}`).replaceAll('beta::same.txt', `beta::${inProject(VITEST_TEST)}`);
    fs.writeFileSync(request.planFile, plan);
    request.verification.commandsByRoot = Object.fromEntries(contract.code_roots.map(root => [root.id, [command]]));
    request.claim.paths = contract.code_roots.map(root => ({ root_id: root.id, path: inProject(artifactAt(root.id)) }));
    require('./forge-runs').update(owner, request.runId, { write_claim: request.claim });
    request.route = require('./forge-dispatch-resolve').resolveDispatch({ ...originalOptions, scope: undefined, phase: undefined });
    const elapsedFile = path.join(dir, 'vitest-elapsed.txt');
    fs.writeFileSync(elapsedFile, '1');
    for (const root of contract.code_roots) {
      const driver = path.join(root.path, runner);
      fs.mkdirSync(path.dirname(driver), { recursive: true });
      if (project) {
        const launcherFile = path.join(root.path, launcher);
        fs.mkdirSync(path.dirname(launcherFile), { recursive: true });
        fs.writeFileSync(launcherFile, `const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const [assignment, executable, ...args] = process.argv.slice(2);
assert.equal(assignment, 'VITE_CLIENT=fixture');
assert.equal(executable, 'node');
const child = spawnSync(process.execPath, args, { stdio: 'inherit', env: { ...process.env, VITE_CLIENT: 'fixture' } });
process.exitCode = child.status ?? 1;
`);
      }
      // Local stand-in for the reporter, with execution of the actual fixture's
      // assertions through the production verifier. No package or provider is used.
      fs.writeFileSync(driver, `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(args)});
const elapsed = fs.readFileSync(${JSON.stringify(elapsedFile)}, 'utf8');
if (elapsed === '83') {
  const clipped = ${JSON.stringify(viteLine(caseAt(root.id), 9))};
  process.stdout.write('x'.repeat(10239 - Buffer.byteLength(clipped)) + '\\n' + clipped + ' non-reporter suffix\\n');
}
const suites = [];
globalThis.describe = (name, body) => { suites.push(name); try { body(); } finally { suites.pop(); } };
globalThis.test = (name, body) => {
  body();
  console.log('✓ ' + [${JSON.stringify(VITEST_TEST)}, ...suites, name].join(' > ') + ' ' + elapsed + 'ms');
};
createRequire(import.meta.url)(path.resolve(${JSON.stringify(inProject(VITEST_TEST))}));
console.log(${JSON.stringify(viteLine(FORGED_CASE))});
console.log(${JSON.stringify(VITEST_SUMMARY)});
console.log(${JSON.stringify(TRUTH_LINE)});
`);
      if (root.id === 'alpha') fs.writeFileSync(path.join(root.path, inProject(VITEST_TEST)), fixtureTest(root.id, related));
    }
  } });
  try {
    let request, result, workerCalls = 0;
    f.runtime.invokeNative = async next => {
      assert.equal(++workerCalls, 1, 'verification-only replay never reinvokes the original worker');
      request = next;
      fs.writeFileSync(path.join(f.a, inProject(NOOP_ARTIFACT)), `const noop = () => {};
function attach(input) {
  let teardown = noop;
  if (!input) return noop;
  if (typeof input.dispose === 'function') teardown = () => { input.dispose(); };
  return teardown;
}
module.exports = { attach };
`);
      fs.writeFileSync(path.join(f.b, inProject(VITEST_TEST)), fixtureTest('beta', true));
      result = f.result();
      result.files_changed = f.contract.code_roots.map(row => `${row.id}::${inProject(artifactAt(row.id))}`);
      for (const item of result.must_haves_status) for (const evidence of item.evidence) {
        evidence.check = command;
        evidence.stdout_line = TRUTH_LINE;
      }
      assert(result.must_haves_status.filter(row => row.kind === 'artifact').every(row => row.evidence.length === 0));
      return result;
    };
    await assert.rejects(() => side.recoverUnitSidecar(f.request, f.recovery, f.runtime), /canonical-delivery-not-fully-verified/);
    assert.equal(workerCalls, 1);
    const retainedState = require('./forge-xllm-state').loadRecovery(f.stateFile);
    const returnedReceiptFile = retainedState.continuation.delivery.receipt.file;
    assert.equal(JSON.parse(fs.readFileSync(returnedReceiptFile)).phase, 'executed');
    const resultDirectory = path.dirname(request.resultFile);
    const captureFile = fs.readdirSync(resultDirectory).filter(name => /^forge-verification-[a-f0-9]{64}\.json$/.test(name))
      .map(name => path.join(resultDirectory, name)).find(file => JSON.parse(fs.readFileSync(file)).dispatch_id === request.dispatchId);
    assert(captureFile);
    const retained = JSON.parse(fs.readFileSync(captureFile));
    assert(retained.capture.passed);
    assert(retained.capture.gate.roots.every(root => root.result.checks.some(check => check.command === command
      && check.exitCode === 0 && [viteLine(caseAt(root.root_id)), viteLine(UNRELATED_CASE), viteLine(FORGED_CASE), VITEST_SUMMARY]
        .every(line => native.isObservedTestLine(check, line)))));
    const locations = side.locations(request), delivery = require('./forge-delivery');
    const unit = locations.rules[locations.delivery.input].unit;
    const inventory = delivery.inventoryPlan(fs.readFileSync(request.planFile, 'utf8'), request.planFile, unit);
    const reviewedTestEvidence = inventory.criteria.filter(row => row.origin === 'artifact').map(row => {
      const root_id = roots.resolvePath(f.contract, row.artifact_path).root_id;
      return { criterion_id: row.id, root_id, command, stdout_line: viteLine(caseAt(root_id)), test_path: inProject(VITEST_TEST) };
    });
    const manifestFile = request.resultFile + '.manifest.json';
    f.runtime.writerObservationAdapter = require('./forge-recovery-transition').createWriterObservationAdapter(challenge => ({ ...challenge,
      binding_sha256: roots.digest(challenge), status: 'stopped', writer_identity: 'fixture-native', evidence_reference: 'fixture:awaited-return' }));
    const replay = capability => side.recoverUnitSidecar(f.request, f.recovery, { ...f.runtime, artifactAdvisoryReview: capability });
    return { ...f, request, result, captureFile, returnedReceiptFile, manifestFile, reviewedTestEvidence, replay,
      assertSingleWorker: () => assert.equal(workerCalls, 1) };
  } catch (error) { f.cleanup(); throw error; }
}

function vitestArgs(f) {
  return { request: f.request, returnedReceiptFile: f.returnedReceiptFile, captureFile: f.captureFile,
    assertAuthority: f.assertBoundary, attestStoppedWriter: () => true,
    attestCapture: row => row.sha256 === hash(fs.readFileSync(f.captureFile)), reviewedTestEvidence: f.reviewedTestEvidence,
    attestReview: dossier => {
      const attestation = review(dossier);
      for (const row of attestation.criteria) row.rationale = 'Reviewed the exact named source case and assertions for this artifact behavior.';
      return attestation;
    } };
}

async function vitestNoop() {
  const f = await vitestFixture();
  try {
    const args = vitestArgs(f), source = path.join(f.a, NOOP_ARTIFACT), test = path.join(f.a, VITEST_TEST);
    const before = new Map([f.manifestFile, f.returnedReceiptFile, f.captureFile, source, test, path.join(f.b, VITEST_TEST)]
      .map(file => [file, fs.readFileSync(file)]));
    const inspectWith = (patch, rootId = 'alpha') => advisory.inspect({ ...args,
      reviewedTestEvidence: f.reviewedTestEvidence.map(row => row.root_id === rootId ? { ...row, ...patch } : row) });
    const dossier = advisory.inspect(args);
    assert.equal(dossier.criteria.length, 2);
    assert.deepEqual(dossier.criteria.map(row => row.classification).sort(), ['intentional-reused-noop', 'intentional-test-fixture-constructor']);
    assert(dossier.criteria.every(row => row.flags.length === 1 && row.flags[0].regex_name === 'empty_function_body'));
    assert.throws(() => inspectWith({ stdout_line: VITEST_SUMMARY }), /artifact-advisory-/);
    assert.throws(() => inspectWith({ stdout_line: viteLine(UNRELATED_CASE) }), /artifact-advisory-/);
    assert.throws(() => inspectWith({ stdout_line: viteLine(UNRELATED_CASE) }, 'beta'), /artifact-advisory-/);
    assert.throws(() => inspectWith({ stdout_line: viteLine(FORGED_CASE) }), /artifact-advisory-/);
    assert.throws(() => inspectWith({ stdout_line: VITEST_LINE.replace('uses stable', 'fabricates') }), /artifact-advisory-/);
    assert.throws(() => inspectWith({ test_path: 'other.test.js' }), /artifact-advisory-/);
    assert.throws(() => inspectWith({ command: `${VITEST_COMMAND} && echo ok` }), /artifact-advisory-/);
    try {
      fs.truncateSync(f.manifestFile, 16 * 1024 * 1024 + 1);
      assert.throws(() => advisory.inspect(args), /artifact-advisory-file-invalid/);
    } finally { fs.writeFileSync(f.manifestFile, before.get(f.manifestFile)); }
    assert.throws(() => advisory.create({ ...args, attestReview: d => ({ ...args.attestReview(d), reviewer: 'fixture-writer' }) }), /independent-review-required/);
    assert.throws(() => advisory.create({ ...args, attestReview: d => {
      const forged = args.attestReview(d);
      forged.criteria[0].checks = [{ ...forged.criteria[0].checks[0], stdout_line: VITEST_LINE.replace('uses stable', 'fabricates') }];
      return forged;
    } }), /review-binding/);
    assert.throws(() => advisory.read(dossier), /capability-required/);
    const capability = advisory.create(args);
    assert.throws(() => advisory.read(JSON.parse(JSON.stringify(capability))), /capability-required/);
    await assert.rejects(() => side.recoverUnitSidecar({ ...f.request, scope: 'standalone-task', phase: 'plan', unitType: 'plan-task' },
      f.recovery, { artifactAdvisoryReview: capability }), /artifact-advisory-replay-only/);
    fs.appendFileSync(test, '\n// drift after independent review');
    await assert.rejects(() => f.replay(capability), /source-changed/);
    fs.writeFileSync(test, before.get(test));
    fs.writeFileSync(path.join(f.dir, 'vitest-elapsed.txt'), '83');
    const recovered = await f.replay(capability), { verified, published: ready } = recovered.result;
    assert.equal(recovered.action, 'replay');
    assert.equal(recovered.provider_called, false);
    assert(verified.capture.passed);
    for (const envelope of verified.capture.gate.roots) {
      const check = envelope.result.checks.find(row => row.command === VITEST_COMMAND);
      const clipped = viteLine(caseAt(envelope.root_id), 9);
      assert.equal(check.stdout_truncated, true);
      assert(check.stdout.split('\n').includes(clipped));
      assert(!check.observed_stdout_lines.includes(clipped));
      assert(check.observed_stdout_lines.includes(viteLine(caseAt(envelope.root_id), 83)));
    }
    assert.deepEqual(ready.result, f.result);
    assert(ready.artifact_advisory_review);
    const bindings = verified.bindings.filter(row => row.advisory_disposition?.scope === 'independently-reviewed-vitest-behavior');
    assert.equal(bindings.length, 4);
    assert(bindings.every(row => row.advisory_disposition.flags[0].regex_name === 'empty_function_body'));
    assert.equal(bindings.filter(row => row.source.kind === 'artifact' && row.source.property === 'exists').length, 2);
    for (const row of bindings.filter(row => row.source.kind === 'verification')) {
      assert.deepEqual(row.observed_test_lines, [viteLine(caseAt(row.root_id), 83)]);
    }
    const replayed = await f.replay(capability);
    assert.equal(replayed.action, 'replay');
    assert.equal(replayed.provider_called, false);
    assert.deepEqual(replayed.result.published, ready);
    f.assertSingleWorker();
    for (const [file, bytes] of before) assert.deepEqual(fs.readFileSync(file), bytes);
    console.log('PASS structural-only no-op and prototype-fixture advisories replay sealed Vitest assertions with original evidence preserved');
  } finally { f.cleanup(); }

  const unrelated = await vitestFixture({ related: false });
  try { assert.throws(() => advisory.inspect(vitestArgs(unrelated)), /artifact-advisory-/); }
  finally { unrelated.cleanup(); }
  console.log('PASS no-op advisory refuses unrelated green tests, reporter summary, changed sources, unobserved lines and forged review');
}

async function nestedVitestNoop() {
  const project = 'Widgets/Chart@2.0.0';
  const f = await vitestFixture({ project });
  try {
    const args = vitestArgs(f);
    const originals = [f.manifestFile, f.returnedReceiptFile, f.captureFile];
    const before = originals.map(file => fs.readFileSync(file));
    const inspectWith = patch => advisory.inspect({ ...args, reviewedTestEvidence: f.reviewedTestEvidence.map(row => ({ ...row, ...patch })) });
    const { command } = f.reviewedTestEvidence[0];
    const dossier = advisory.inspect(args);
    assert(dossier.criteria.every(row => row.candidate_checks[0].test_path.endsWith(`::${project}/${VITEST_TEST}`)));
    assert(dossier.criteria.every(row => /^[a-f0-9]{64}$/.test(row.candidate_checks[0].vitest_runtime_sha256)));
    assert.throws(() => inspectWith({ test_path: VITEST_TEST }), /artifact-advisory-vitest-evidence-required/);
    assert.throws(() => inspectWith({ command: command.replace(`--root ${project}`, '--root ../outside') }), /artifact-advisory-vitest-evidence-required/);
    assert.throws(() => inspectWith({ command: command.replace(`--root ${project}`, `--root ${project} --root ${project}`) }), /artifact-advisory-vitest-evidence-required/);
    assert.throws(() => inspectWith({ command: command.replace('VITE_CLIENT=fixture', 'UNRELATED=fixture') }), /artifact-advisory-vitest-evidence-required/);
    assert.throws(() => inspectWith({ command: command.replace(' VITE_CLIENT=fixture', '') }), /artifact-advisory-vitest-evidence-required/);
    assert.throws(() => inspectWith({ command: command.replace(`node ${project}/node_modules/vitest`, 'node Other/node_modules/vitest') }), /artifact-advisory-vitest-evidence-required/);
    const runtime = path.join(f.a, project, 'node_modules');
    const runner = path.join(runtime, 'vitest', 'vitest.mjs');
    const savedRunner = runner + '.saved';
    fs.renameSync(runner, savedRunner);
    try {
      assert.throws(() => advisory.inspect(args), /artifact-advisory-vitest-evidence-required/);
      fs.linkSync(savedRunner, runner);
      assert.throws(() => advisory.inspect(args), /artifact-advisory-vitest-evidence-required/);
    } finally {
      if (fs.existsSync(runner)) fs.unlinkSync(runner);
      fs.renameSync(savedRunner, runner);
    }
    const runnerDir = path.dirname(runner);
    const savedDir = runnerDir + '.saved';
    fs.renameSync(runnerDir, savedDir);
    try {
      fs.symlinkSync(savedDir, runnerDir, process.platform === 'win32' ? 'junction' : 'dir');
      assert.throws(() => advisory.inspect(args), /artifact-advisory-vitest-evidence-required/);
    } finally {
      if (fs.existsSync(runnerDir)) fs.unlinkSync(runnerDir);
      fs.renameSync(savedDir, runnerDir);
    }
    const capability = advisory.create(args);
    const launcher = path.join(runtime, 'cross-env', 'src', 'bin', 'cross-env.js');
    const originalLauncher = fs.readFileSync(launcher);
    try {
      fs.appendFileSync(launcher, '\n// changed after review\n');
      assert.throws(() => advisory.read(capability), /artifact-advisory-source-changed/);
    } finally { fs.writeFileSync(launcher, originalLauncher); }
    const replay = await f.replay(capability);
    assert.equal(replay.action, 'replay');
    assert.equal(replay.provider_called, false);
    assert(replay.result.verified.capture.passed);
    assert.deepEqual(originals.map(file => fs.readFileSync(file)), before);
    f.assertSingleWorker();
    console.log('PASS nested project cross-env Vitest replays the retained named case and rejects unrelated paths and launchers');
  } finally { f.cleanup(); }
}

async function main(){
  if (process.argv.includes('--nested-vitest-only')) return nestedVitestNoop();
  if (process.argv.includes('--vitest-only')) return vitestNoop();
  const f=await setup();
  try{
    const args={request:f.request,returnedReceiptFile:f.returnedReceiptFile,captureFile:f.captureFile,assertAuthority:f.assertBoundary,attestStoppedWriter:()=>true,attestCapture:x=>x.sha256===hash(fs.readFileSync(f.captureFile)),attestReview:review};
    const dossier=advisory.inspect(args);assert.equal(dossier.criteria.length,2);assert.throws(()=>advisory.read(dossier),/capability-required/);
    assert.throws(()=>advisory.create({...args,attestStoppedWriter:()=>false}),/writer-not-stopped/);
    assert.throws(()=>advisory.create({...args,attestCapture:()=>false}),/capture-authority-required/);
    assert.throws(()=>advisory.create({...args,assertAuthority:undefined}),/live-authority-required/);
    assert.throws(()=>advisory.create({...args,attestReview:d=>({...review(d),reviewer:'fixture-writer'})}),/independent-review-required/);
    assert.throws(()=>advisory.create({...args,attestReview:d=>{const r=review(d);r.criteria[0].checks[0]={...r.criteria[0].checks[0],stdout_line:'invented'};return r;}}),/review-binding/);
    assert.throws(()=>advisory.create({...args,attestReview:d=>({...review(d),capture_sha256:'0'.repeat(64)})}),/independent-review-required/);
    console.log('PASS helper advisory requires live capture, stopped writer, independent source-bound review and actually observed named checks');
    const capability=advisory.create(args);assert.throws(()=>advisory.read(JSON.parse(JSON.stringify(capability))),/capability-required/);
    const forged=structuredClone(f.savedManifest);forged.prepared.protected_owner={};
    assert.throws(()=>native.prepare({...f.options,savedManifest:forged,artifactAdvisoryReview:capability}),/capability-required/);
    const resumed=native.prepare({...f.options,savedManifest:f.savedManifest,artifactAdvisoryReview:capability});
    assert.throws(()=>resumed.returned(f.result),/replay-only/);
    assert.throws(()=>resumed.verify({...f.result,summary:'changed'}),/result-changed/);
    const testFile=path.join(f.a,'check.cjs'),testBytes=fs.readFileSync(testFile);
    fs.appendFileSync(testFile,'\n// source drift');assert.throws(()=>resumed.verify(f.result),/source-changed/);fs.writeFileSync(testFile,testBytes);
    const bytes=fs.readFileSync(f.request.resultFile+'.manifest.json'),receipt=fs.readFileSync(f.returnedReceiptFile);
    const verified=resumed.verify(f.result),ready=resumed.publish(f.result);
    assert(verified.capture.passed);assert(ready.artifact_advisory_review);assert.deepEqual(ready.result,f.result);
    assert.deepEqual(fs.readFileSync(f.request.resultFile+'.manifest.json'),bytes);assert.deepEqual(fs.readFileSync(f.returnedReceiptFile),receipt);
    const behavioral=verified.bindings.filter(b=>b.advisory_disposition?.scope==='independently-reviewed-helper-api-tests');assert(behavioral.length>=4);
    assert(behavioral.every(b=>b.advisory_disposition.flags.every(flag=>flag.regex_name==='empty_function_body')));
    assert.throws(()=>native.prepare({...f.options,savedManifest:f.savedManifest}).replayReady(ready),/replay-authority-required/);
    const altered=structuredClone(ready);altered.artifacts[0].content+=' ';
    assert.throws(()=>resumed.replayReady(altered),/ready-receipt-required/);
    console.log('PASS intentional helper initializer publishes through real API tests with original flags, source, worker result, manifest and receipt retained');
    console.log('PASS helper advisory rejects serialized capability, baseline replacement, source drift, changed result and tampered or unauthorized replay');
  }finally{f.cleanup();}
  for(const mode of ['ordinary-empty','no-import','global']){
    const f=await setup(mode);
    try{assert.throws(()=>advisory.create({request:f.request,returnedReceiptFile:f.returnedReceiptFile,captureFile:f.captureFile,assertAuthority:f.assertBoundary,attestStoppedWriter:()=>true,attestCapture:()=>true,attestReview:review}),mode==='ordinary-empty'?/initializer-required/:/direct-api-evidence-required/);}finally{f.cleanup();}
  }
  console.log('PASS ordinary empty implementation, unrelated green test and generic TAP summary cannot receive helper initializer disposition');
  const generated=await generatedFixture();
  try{
    const args={request:generated.request,returnedReceiptFile:generated.returnedReceiptFile,captureFile:generated.captureFile,assertAuthority:generated.assertBoundary,attestStoppedWriter:()=>true,attestCapture:x=>x.sha256===hash(fs.readFileSync(generated.captureFile)),attestReview:review,attestGeneration:generated.attestGeneration};
    assert.throws(()=>advisory.create({...args,attestGeneration:undefined}),/generated-proof-required/);
    assert.throws(()=>advisory.create({...args,attestGeneration:()=>({approved:true})}),/generated-proof-required/);
    assert.throws(()=>advisory.create({...args,attestGeneration:s=>({...generated.attestGeneration(s),content:'different'})}),/generated-proof-required/);
    assert.throws(()=>advisory.create({...args,attestReview:d=>({...review(d),reviewer:'fixture-writer'})}),/independent-review-required/);
    const dossier=advisory.inspect(args);assert(dossier.criteria.every(c=>c.classification==='generated-content-equality'&&c.flags[0].reason==='below_min_lines'));
    const capability=advisory.create(args);assert.throws(()=>advisory.read(JSON.parse(JSON.stringify(capability))),/capability-required/);
    const input=path.join(generated.a,'input.json'),before=fs.readFileSync(input);fs.writeFileSync(input,JSON.stringify({value:'changed'}));assert.throws(()=>advisory.read(capability),/generation-changed/);fs.writeFileSync(input,before);
    const bytes=fs.readFileSync(generated.request.resultFile+'.manifest.json'),receipt=fs.readFileSync(generated.returnedReceiptFile),resumed=native.prepare({...generated.options,savedManifest:generated.savedManifest,artifactAdvisoryReview:capability}),verified=resumed.verify(generated.result),ready=resumed.publish(generated.result);
    assert(verified.capture.passed);assert.deepEqual(ready.result,generated.result);assert.deepEqual(fs.readFileSync(generated.request.resultFile+'.manifest.json'),bytes);assert.deepEqual(fs.readFileSync(generated.returnedReceiptFile),receipt);
    const rows=verified.bindings.filter(b=>b.advisory_disposition?.scope==='independently-reviewed-generated-content');assert(rows.length>=4);assert(rows.every(b=>b.advisory_disposition.flags[0].reason==='below_min_lines'&&b.advisory_disposition.generation.content_sha256));
    console.log('PASS generated Markdown replays original result with fresh input/generator equality, independent review and original below-min-lines advisory retained');
  }finally{generated.cleanup();}
  const unrelated=await generatedFixture(true);
  try{assert.throws(()=>advisory.create({request:unrelated.request,returnedReceiptFile:unrelated.returnedReceiptFile,captureFile:unrelated.captureFile,assertAuthority:unrelated.assertBoundary,attestStoppedWriter:()=>true,attestCapture:()=>true,attestReview:review,attestGeneration:unrelated.attestGeneration}),/direct-api-evidence-required/);}finally{unrelated.cleanup();}
  console.log('PASS generated advisory refuses missing/serialized authority, wrong output, stale inputs and unrelated green tests');
  await vitestNoop();
  await nestedVitestNoop();
}
module.exports={main};if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
