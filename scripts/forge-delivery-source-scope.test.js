'use strict';const assert=require('assert/strict'),fs=require('fs'),os=require('os'),path=require('path'),cp=require('child_process');
const clock=require('./forge-milestone-time-clock'),fixture=require('./fixtures/completion-delivery.cjs');let passed=0,failed=0;
function test(name,fn){const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'forge-glob-delivery-'));try{fn(cwd);passed++;console.log('PASS '+name);}catch(e){failed++;console.error('FAIL '+name+' '+e.stack);}finally{fs.rmSync(cwd,{recursive:true,force:true});}}
function git(cwd,args){return cp.execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true}).trim();}
function setup(cwd,writes,ignore='node_modules/\n.gsd/\n'){const o={milestone:'M001',slice:'S01',task:'T01'},f=fixture.prepare(cwd,o);fs.writeFileSync(path.join(cwd,'.gitignore'),ignore);git(cwd,['add','.gitignore','src/T01.js']);git(cwd,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture sources']);let text=fs.readFileSync(f.planFile,'utf8').replace('writes: [src/T01.js]','writes: ['+writes+']');fs.writeFileSync(f.planFile,text);const begunAt=Date.now()-1000;fixture.publish(cwd,{...o,at:new Date().toISOString()});return{cwd,...o,begunAt,completedAt:Date.now()+1000};}
function withInventory(cwd,o){
 const f=fixture.prepare(cwd,o),snapshot=require('./forge-surgical-reset').captureAttemptSnapshot(cwd),inventory=require('./forge-delivery-source-policy').capture(cwd,snapshot);
 for(const suffix of ['VERIFY-ENVELOPE','ARTIFACT-ENVELOPE']){const file=path.join(cwd,f.base,o.task+'-'+suffix+'.json'),envelope=JSON.parse(fs.readFileSync(file,'utf8'));Object.assign(envelope,{revision:snapshot.start_sha,workspace:snapshot.pre_dirty,source_inventory:inventory});fs.writeFileSync(file,JSON.stringify(envelope));}
 const input=JSON.parse(fs.readFileSync(path.join(cwd,f.base,o.task+'-DELIVERY-INPUT.json'),'utf8'));
 fs.writeFileSync(path.join(cwd,f.base,o.task+'-DELIVERY.json'),JSON.stringify(require('./forge-delivery').buildDelivery(input,{ownerRoot:cwd,codeDir:cwd})));
 return{f,inventory,snapshot};
}
test('ignored install glob is admitted while concrete source remains strict',cwd=>{const o=setup(cwd,'src/T01.js, node_modules/**');fs.mkdirSync(path.join(cwd,'node_modules/pkg'),{recursive:true});fs.writeFileSync(path.join(cwd,'node_modules/pkg/index.js'),'ignored dependency');const r=clock.readCurrentTaskDelivery(o);assert.equal(r.status,'proven',JSON.stringify(r));fs.appendFileSync(path.join(cwd,'src/T01.js'),'//changed');assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');});
test('source glob binds concrete captured files and detects new files/removal',cwd=>{const o=setup(cwd,'src/**');assert.equal(clock.readCurrentTaskDelivery(o).status,'proven');fs.writeFileSync(path.join(cwd,'src/new.js'),'new');assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');fs.unlinkSync(path.join(cwd,'src/new.js'));fs.unlinkSync(path.join(cwd,'src/T01.js'));assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');assert.equal(clock.readHistoricalTaskDelivery(o).status,'proven','history uses captured universe, never current glob expansion');});
test('empty unproved glob and traversal are refused',cwd=>{let o=setup(cwd,'src/T01.js, missing/**');assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');const f=fixture.prepare(cwd,o);fs.writeFileSync(f.planFile,fs.readFileSync(f.planFile,'utf8').replace('missing/**','../outside/**'));assert.throws(()=>fixture.publish(cwd,o),/fixture-delivery-unproven/);assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');});
test('changed ignore policy cannot exclude new source',cwd=>{const o=setup(cwd,'src/T01.js, node_modules/**');fs.writeFileSync(path.join(cwd,'.gitignore'),'.gsd/\n');assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');});
test('added source during proof is caught by final universe recheck',cwd=>{const o=setup(cwd,'src/**, node_modules/**');let changed=false;const revisionBlobReader=(root,revision,relative)=>{if(!changed){changed=true;fs.writeFileSync(path.join(cwd,'src/race.js'),'raced');}return{ok:true,hash:git(root,['rev-parse',revision+':'+relative])};};assert.equal(clock.readCurrentTaskDelivery({...o,revisionBlobReader}).status,'unproven');assert.equal(changed,true);});
test('ignored concrete required source is never excluded',cwd=>{const o=setup(cwd,'src/T01.js, node_modules/required.js');assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');});
test('ignored secret glob cannot bypass concrete coverage',cwd=>{const o=setup(cwd,'src/T01.js, secret/**');fs.appendFileSync(path.join(cwd,'.gitignore'),'secret/\n');fs.mkdirSync(path.join(cwd,'secret'));fs.writeFileSync(path.join(cwd,'secret/key.js'),'source');assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');});
test('mixed visible and ignored source glob requires all concrete bindings',cwd=>{const o=setup(cwd,'src/**');fs.appendFileSync(path.join(cwd,'.gitignore'),'src/private.js\n');fs.writeFileSync(path.join(cwd,'src/private.js'),'not captured');assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');});
test('captured ignore inventory admits common basename and wildcard rules in source globs',cwd=>{
 const o=setup(cwd,'src/**, node_modules/**','node_modules/\n.gsd/\n*.tsbuildinfo\ncoverage/\n');
 assert.equal(clock.readHistoricalTaskDelivery(o).status,'unproven','legacy ambiguous capture remains fail closed');
 withInventory(cwd,o);assert.equal(clock.readCurrentTaskDelivery(o).status,'proven');assert.equal(clock.readHistoricalTaskDelivery(o).status,'proven');
 fs.writeFileSync(path.join(cwd,'src/cache.tsbuildinfo'),'new hidden source');
 assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven','new ignored source is not silently excluded');
 assert.equal(clock.readHistoricalTaskDelivery(o).status,'proven','history never consults current ignored source');
});
test('inventory captures matching ignored source and refuses its missing binding',cwd=>{
 const o=setup(cwd,'src/**','node_modules/\n.gsd/\n*.tsbuildinfo\ncoverage/\n');fs.writeFileSync(path.join(cwd,'src/cache.tsbuildinfo'),'hidden');
 const {inventory}=withInventory(cwd,o);assert.deepEqual(inventory.ignored,['src/cache.tsbuildinfo']);
 assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');assert.equal(clock.readHistoricalTaskDelivery(o).status,'unproven');
});
test('captured inventory binds exact revision, overlay and digest without consulting live ignores',cwd=>{
 const o=setup(cwd,'src/**','node_modules/\n.gsd/\n*.tsbuildinfo\ncoverage/\n'),{snapshot,inventory}=withInventory(cwd,o);
 const envelope={revision:snapshot.start_sha,workspace:snapshot.pre_dirty,source_inventory:inventory},expand=require('./forge-delivery-source-scope').expand;
 assert(expand(cwd,envelope,['src/**']).paths.includes('src/T01.js'));
 for(const changed of [{...inventory,ignored:['src/hidden.js']},{...inventory,revision:'a'.repeat(40)},{...inventory,workspace_sha256:'0'.repeat(64)}])assert.throws(()=>expand(cwd,{...envelope,source_inventory:changed},['src/**']),/delivery-source-inventory-invalid/);
 fs.writeFileSync(path.join(cwd,'.gitignore'),'src/**\n');fs.unlinkSync(path.join(cwd,'src/T01.js'));
 assert.equal(clock.readHistoricalTaskDelivery(o).status,'proven');assert.equal(clock.readCurrentTaskDelivery(o).status,'unproven');
});
test('inventory capture excludes install/control trees and refuses a raced source snapshot',cwd=>{
 const o=setup(cwd,'src/**','node_modules/\n.gsd/\n*.tsbuildinfo\ncoverage/\n');
 fs.mkdirSync(path.join(cwd,'node_modules/pkg'),{recursive:true});fs.writeFileSync(path.join(cwd,'node_modules/pkg/ignored.js'),'installation');
 fs.mkdirSync(path.join(cwd,'coverage'),{recursive:true});fs.writeFileSync(path.join(cwd,'coverage/result.txt'),'diagnostic');
 const snapshot=require('./forge-surgical-reset').captureAttemptSnapshot(cwd),policy=require('./forge-delivery-source-policy');
 assert.deepEqual(policy.capture(cwd,snapshot).ignored,['coverage/result.txt']);
 fs.appendFileSync(path.join(cwd,'.gitignore'),'src/hidden.js\n');
 assert.throws(()=>policy.capture(cwd,snapshot),/delivery-source-policy-unproven/);
});
const svnLab = require('./forge-svn-lab');
if (svnLab.hasSvnToolchain()) test('native SVN publishes declared bindings from both oversized captures', cwd => {
  const lab = svnLab.createLab('forge-delivery-svn-projection-');
  const side = require('./forge-unit-sidecar'), roots = require('./forge-code-roots');
  try {
    svnLab.initializeSvn(lab);
    const codeDir = fs.realpathSync.native(lab.wc), owner = fs.realpathSync.native(cwd);
    const milestone = 'M001', slice = 'S01', task = 'T01';
    const planFile = path.join(owner, '.gsd/milestones/M001/slices/S01/tasks/T01/T01-PLAN.md');
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    fs.mkdirSync(path.join(codeDir, 'src'));
    fs.writeFileSync(path.join(codeDir, 'src/T01.js'), 'module.exports = 0;\n');
    fs.writeFileSync(path.join(codeDir, 'src/related.js'), 'module.exports = 0;\n');
    for (const args of [['add', 'src'], ['commit', '-m', 'fixture baseline'], ['update']]) {
      const run = svnLab.run(['svn', '--non-interactive', '--config-dir', lab.config, ...args], { cwd: codeDir });
      assert.equal(run.exit, 0, run.stderr);
    }
    fs.writeFileSync(path.join(codeDir, 'src/T01.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(codeDir, 'src/related.js'), 'module.exports = require("./T01");\n');
    const plan = fixture.plan(task)
      .replace('writes: [src/T01.js]', 'writes: [src/T01.js, src/related.js]')
      .replace('  key_links: []', '  key_links:\n    - from: src/related.js\n      to: src/T01.js\n      via: Imports the expected export');
    fs.writeFileSync(planFile, plan);
    const contract = roots.singleContract(owner, codeDir);
    const request = { cwd: codeDir, contextRoot: owner, unitType: 'execute-task', scope: 'milestone',
      phase: 'execute', milestoneId: milestone, sliceId: slice, taskId: task, planFile,
      execution_contract: contract, route: { worker_mode: 'native' } };
    require('./fixtures/issues-434-436/execution-fixtures.cjs').declareBindings(request);
    request.verification.bindings.find(binding => binding.criterion.kind === 'artifact').source =
      { kind: 'artifact', row_index: 0, property: 'exists' };
    const loc = side.locations(request), unit = loc.rules[loc.delivery.input].unit;
    const begunAt = Date.now() - 1000;
    const captured = require('./forge-verify').captureRootDelivery(contract, plan, { unit,
      commandsByRoot: { primary: ['node -e "process.exit(require(\'./src/related.js\')===1?0:1)"'] } });
    assert.equal(captured.passed, true);
    const envelopes = [...captured.gate.roots, ...captured.artifacts];
    const result = { status: 'done', summary: 'Delivered bounded SVN fixture.', must_haves_status: [] };
    const build = (selected = request, capture = captured) =>
      side.executeDeliveryArtifacts(selected, loc, result, owner, codeDir, capture);
    const sourceContent = (artifacts, envelope) =>
      artifacts.find(row => row.path === loc.delivery.rootSources.find(source => source.kind === envelope.kind).path).content;
    const small = build();
    for (const envelope of envelopes) {
      assert.equal(sourceContent(small, envelope), JSON.stringify(envelope, null, 2) + '\n');
      assert.deepEqual(envelope.workspace.map(row => row.path).sort(), ['src/T01.js', 'src/related.js']);
    }
    // Use real hashes for declared sources and representative census width for unrelated rows.
    const padding = Array.from({ length: 21435 }, (_, index) => ({
      path: 'unrelated/' + 'fixture/'.repeat(14) + String(index).padStart(5, '0') + '.txt',
      hash: 'b'.repeat(64), status: 'modified',
    }));
    for (const envelope of envelopes) envelope.workspace = Object.freeze([...envelope.workspace, ...padding]);
    const fullCapture = JSON.stringify(captured);
    for (const envelope of envelopes) assert(Buffer.byteLength(JSON.stringify(envelope)) > 4000000);
    const artifacts = build();
    assert.equal(JSON.stringify(captured), fullCapture, 'publication leaves both full captures untouched');
    const projected = envelopes.map(envelope => {
      const bytes = sourceContent(artifacts, envelope);
      assert(Buffer.byteLength(bytes) < 512 * 1024);
      const scoped = JSON.parse(bytes);
      assert.deepEqual(scoped.workspace, envelope.workspace.slice(0, 2));
      assert.deepEqual(scoped.workspace_projection, { kind: 'declared-paths-v1', full_count: 21437,
        full_sha256: roots.digest(envelope.workspace) });
      return scoped;
    });
    assert.deepEqual(build(request, { passed: true, gate: { roots: [projected[0]] }, artifacts: [projected[1]] }),
      artifacts, 'documentary replay keeps the projection byte-for-byte');
    const workspace = envelopes[0].workspace.slice(0, 1500);
    const verify = { ...envelopes[0], workspace, result: structuredClone(envelopes[0].result) };
    verify.result.checks[0].stdout = 'x'.repeat(256 * 1024);
    const artifact = { ...envelopes[1], workspace };
    assert(Buffer.byteLength(JSON.stringify(verify, null, 2)) > 512 * 1024);
    assert(Buffer.byteLength(JSON.stringify(artifact, null, 2)) < 512 * 1024);
    const asymmetric = build(request, { passed: true, gate: { roots: [verify] }, artifacts: [artifact] });
    for (const envelope of [verify, artifact]) {
      const scoped = JSON.parse(sourceContent(asymmetric, envelope));
      assert.deepEqual(scoped.workspace, workspace.slice(0, 2));
      assert.equal(scoped.workspace_projection.full_sha256, roots.digest(workspace));
    }
    for (const artifact of artifacts) fs.writeFileSync(path.join(owner, artifact.path), artifact.content);
    const proofOptions = { cwd: owner, milestone, slice, task, begunAt, completedAt: Date.now() + 1000 };
    let proof = clock.readCurrentTaskDelivery(proofOptions);
    assert.equal(proof.status, 'proven', JSON.stringify(proof));
    assert.equal(proof.captures.length, 2);
    assert.equal(clock.readHistoricalTaskDelivery(proofOptions).status, 'proven');
    fs.appendFileSync(path.join(codeDir, 'src/related.js'), '// changed after verification\n');
    proof = clock.readCurrentTaskDelivery(proofOptions);
    assert.equal(proof.status, 'unproven');
    assert.equal(proof.reason, 'delivery-current-source-changed');
    const refused = { code: 'invalid-artifact-result', message: 'artifact-limit' };
    assert.throws(() => build({ ...request, route: { worker_mode: 'sidecar' } }), refused);
    for (const workspace of [envelopes[0].workspace.slice(1), [...envelopes[0].workspace, padding[0]]]) {
      assert.throws(() => build(request, { ...captured, gate: { roots: [{ ...envelopes[0], workspace }] } }), refused);
    }
  } finally {
    svnLab.cleanupChildren(lab);
  }
});
else console.log('SKIP native SVN oversized sources: svn and svnadmin are required');
console.log(JSON.stringify({passed,failed}));if(failed)process.exitCode=1;
