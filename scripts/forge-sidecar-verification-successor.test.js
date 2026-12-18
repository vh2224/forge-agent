'use strict';
const assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const side=require('./forge-unit-sidecar'),successor=require('./forge-sidecar-verification-successor');
const roots=require('./forge-code-roots'),xllm=require('./forge-xllm');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
async function svnTestDependency({shared=false,historical=false,publicationDrift=false}={}){
  const lab=require('./forge-code-roots.test'), f=lab.fixture('svn'), previous={...process.env}, run=xllm.runExecute;
  if(shared) { f.owner=f.a; f.contract=roots.validateContract({ ...f.contract, owner:f.owner }); }
  const repair=require('./forge-sidecar-verification-repair'), activity=require('./forge-protected-owner-activity');
  try {
    const home=path.join(f.dir,'home');fs.mkdirSync(home);
    Object.assign(process.env,{HOME:home,USERPROFILE:home,FORGE_HOME:path.resolve(__dirname,'..')});
    const relative='pkg/src/__tests__/dependency.test.cjs', target=path.join(f.a,relative);
    const secondRelative='pkg/src/__tests__/vue-harness.test.cjs', secondTarget=path.join(f.a,secondRelative);
    const secondBefore="throw Error('preexisting delayed diagnostic');\n";
    const secondAfter="require('assert').equal(2+2,4);\n";
    const multiple=shared&&historical;
    const before="throw Error('preexisting test harness mismatch');\n";
    const after="require('assert').equal(require('fs').readFileSync('../same.txt','utf8'),'after\\n');\n";
    fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,before);
    if(multiple)fs.writeFileSync(secondTarget,secondBefore);
    fs.writeFileSync(path.join(f.a,'pkg/package.json'),JSON.stringify({name:'fixture',scripts:{test:multiple?'node --test':'node'}}));
    lab.command('svn',['add','pkg'],f.a);lab.command('svn',['commit','-m','fixture prerequisite'],f.a);lab.command('svn',['update'],f.a);
    const request=require('./forge-issues-429-432.test').activityRequest(f,'codex');
    const command='npm --prefix pkg test -- src/__tests__/dependency.test.cjs'+(multiple?' src/__tests__/vue-harness.test.cjs':'');
    fs.writeFileSync(request.planFile,fs.readFileSync(request.planFile,'utf8')
      .replace('must_haves:', 'verify:\n  - '+JSON.stringify(command)+'\nmust_haves:'));
    request.roadmapFile=path.join(f.owner,'.gsd/milestones/M001/M001-ROADMAP.md');
    fs.writeFileSync(request.roadmapFile,'# Roadmap\n- [ ] **S01: Fixture** `depends:[]`\n');
    request.route=require('./forge-dispatch-resolve').resolveDispatch({cwd:f.owner,unitType:'execute-task',scope:'milestone',phase:'execute',
      milestoneId:'M001',unitId:'T01',hostRuntime:'codex',planPath:request.planFile,roadmapPath:request.roadmapFile});
    delete request.verification.preferenceCommands;
    let calls=0, leaseBefore;
    const leaseFile=require('./forge-unit-lease').leaseFile(f.owner,'execute-task/T01');
    const leasePath=path.relative(f.owner,leaseFile).replace(/\\/g,'/');
    xllm.runExecute=async options=>{
      calls++;options.onBeforeSpawn?.();
      leaseBefore=fs.readFileSync(leaseFile);
      const child=activity.currentScope().spawn(process.execPath,['-e',"require('fs').writeFileSync('same.txt','after\\n')"],
        {cwd:options.cwd,env:xllm.buildSidecarEnv('minimal'),windowsHide:true,stdio:'ignore'});
      assert.equal(await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);}),0);
      return {status:'done',summary:'fixture implementation',files_changed:['same.txt'],must_haves_status:[]};
    };
    const receipt=side.artifactAttemptFiles(request).receiptFile;
    const eventPath='.gsd/forge/events.jsonl';
    let beforeEvents;
    await assert.rejects(side.runUnitSidecar(request,{onVerificationCheck:()=>{
      beforeEvents=JSON.parse(fs.readFileSync(receipt)).milestone_delivery.protected_roots[0].snapshot[eventPath];
    }}),{code:'execution-verification-failed'});
    const record=JSON.parse(fs.readFileSync(receipt));
    if(shared){
      const delivery=record.milestone_delivery, recovery=record.recovery_baseline;
      const current=hash(fs.readFileSync(path.join(f.owner,eventPath)));
      assert.notEqual(beforeEvents,current,'the failed command must append actual owner events');
      assert.equal(delivery.protected_owner[eventPath],current);
      assert.equal(recovery.protected_roots[0].snapshot[eventPath],current);
      if(!historical)assert.equal(delivery.protected_roots[0].snapshot[eventPath],current,'checkpoint must advance the shared code view');
      else {
        delivery.protected_roots[0].snapshot[eventPath]=beforeEvents;
        fs.writeFileSync(receipt,JSON.stringify(record,null,2)+'\n');
      }
    }
    const original=fs.readFileSync(receipt);
    assert.equal(record.delivery_capture.passed,false);
    const failed=record.delivery_capture.gate.roots[0].result.checks[0];
    assert.match(failed.stdout+'\n'+failed.stderr,/preexisting test harness mismatch/);
    if(multiple) {
      assert.match(failed.stdout+'\n'+failed.stderr,/preexisting delayed diagnostic/);
      fs.writeFileSync(secondTarget,secondAfter);
    }
    fs.writeFileSync(target,after);
    const correction={path:relative,check_index:0,before_sha256:hash(before),after_sha256:hash(after),
      attest:facts=>({observed:true,facts_sha256:roots.digest(facts),reference:'fixture independently repaired its test harness'})};
    const secondCorrection={...correction,path:secondRelative,before_sha256:hash(secondBefore),after_sha256:hash(secondAfter)};
    const corrections=multiple?[correction,secondCorrection]:correction;
    const reconcileOwner=()=>activity.createOwnerReconciliation({request,hostRuntime:'codex',
      assertAuthority:()=>true,attestStoppedWriter:()=>true,readPendingQuestions:()=>[],originalBytes:{[leasePath]:leaseBefore},
      attestChanges:challenge=>({challenge_sha256:roots.digest(challenge),changes:challenge.changes.map(row=>{
        assert.equal(row.path,leasePath);return {...row,kind:'same-unit-lease-clock',reference:'fixture captured lease'};
      })})});
    const ownerReconciliation=reconcileOwner();
    let publishing = false, publicationChecks = 0;
    const options={request,bindings:request.verification.bindings,reference:'fixture verified test dependency',
      assertAuthority:()=>{ if (publishing) publicationChecks++; return true; },attestStoppedWriter:challenge=>challenge?.dispatch_id===request.dispatchId
        &&challenge.parent_receipt_sha256===hash(original),readPendingQuestions:()=>[],testDependencyCorrection:corrections,ownerReconciliation};
    assert.throws(()=>repair.create({...options,testDependencyCorrection:undefined}),/execution-outside-claim/);
    const unattested={...correction,attest:()=>null};
    assert.throws(()=>repair.create({...options,testDependencyCorrection:multiple?[unattested,secondCorrection]:unattested}),/attestation-required/);
    if(multiple) {
      assert.throws(()=>repair.create({...options,testDependencyCorrection:correction}),/unapproved-delta/);
      assert.throws(()=>repair.create({...options,testDependencyCorrection:[correction,correction]}),/dependency-scope/);
    }
    const unrelated=path.join(f.a,'unrelated.txt');fs.writeFileSync(unrelated,'extra');
    assert.throws(()=>repair.create({...options,ownerReconciliation:reconcileOwner()}),/unapproved-delta/);fs.unlinkSync(unrelated);
    lab.command('svn',['propset','fixture-check','unexpected',relative],f.a);
    assert.throws(()=>repair.create({...options,ownerReconciliation:reconcileOwner()}),/content-only|unapproved-delta/);
    lab.command('svn',['propdel','fixture-check',relative],f.a);
    // same.txt already carries the original worker's content edit. A property
    // edit leaves its path/hash projection unchanged but is still foreign.
    const capture=require('./forge-surgical-reset').captureAttemptSnapshot;
    const beforeProperty=capture(f.a);
    lab.command('svn',['propset','fixture-unrelated-property','changed','same.txt'],f.a);
    try {
      const afterProperty=capture(f.a);
      assert.deepEqual(afterProperty.pre_dirty,beforeProperty.pre_dirty);
      assert.notEqual(afterProperty.svn_state.coverage.fingerprint,beforeProperty.svn_state.coverage.fingerprint);
      assert.throws(()=>repair.create({...options,ownerReconciliation:reconcileOwner()}),/unapproved-delta/);
    } finally { lab.command('svn',['propdel','fixture-unrelated-property','same.txt'],f.a); }
    if(historical) {
      const corrupt=structuredClone(record);
      corrupt.milestone_delivery.protected_roots[0].snapshot[eventPath]='1'.repeat(64);
      const badBytes=Buffer.from(JSON.stringify(corrupt,null,2)+'\n');
      fs.writeFileSync(receipt,badBytes);
      try {
        assert.throws(()=>repair.create({...options,ownerReconciliation:reconcileOwner(),
          attestStoppedWriter:challenge=>challenge.parent_receipt_sha256===hash(badBytes)}),/shared-owner-checkpoint-unbound/);
      } finally { fs.writeFileSync(receipt,original); }
    }
    const handle=repair.create(options),view=successor.read(handle,request);
    const summary = side.target(f.owner, side.locations(request).delivery.output);
    const summaryBefore = fs.existsSync(summary) ? fs.readFileSync(summary) : null;
    const originalOutput = fs.readFileSync(request.resultFile);
    let driftObserved = false;
    const reconciliation = require('./forge-artifact-reconciliation');
    const withOwnerLock = reconciliation.withOwnerLock;
    if (publicationDrift) reconciliation.withOwnerLock = (root, operation, lock) => withOwnerLock(root, () => {
      if (publishing && !driftObserved) {
        lab.command('svn', ['propset', 'fixture-publication-drift', 'new', 'same.txt'], f.a);
        driftObserved = true;
      }
      return operation();
    }, lock);
    try {
      const delivery = side.runUnitSidecar(request, { verificationSuccessor: handle, ownerReconciliation,
        onPhase: ({ phase }) => { if (phase === 'publishing') publishing = true; } });
      if (publicationDrift) {
        await assert.rejects(delivery, { code: 'verification-test-dependency-unapproved-delta' });
        assert.equal(driftObserved, true);
        assert.equal(publicationChecks, 2, 'the first locked check refused before projecting owner expectations');
        assert.deepEqual(fs.existsSync(summary) ? fs.readFileSync(summary) : null, summaryBefore);
        assert.deepEqual(fs.readFileSync(request.resultFile), originalOutput);
        assert.deepEqual(fs.readFileSync(receipt), original);
        assert.equal(calls, 1);
        console.log('PASS retained SVN verification refused fresh property drift under the publication lock');
        return;
      }
      assert.equal((await delivery).status, 'done');
    } finally { reconciliation.withOwnerLock = withOwnerLock; }
    console.log(`Retained SVN repair checks during publication: ${publicationChecks}`);
    assert.equal(publicationChecks, 3);
    const ready=JSON.parse(fs.readFileSync(view.receiptFile));
    assert.equal(ready.delivery_capture.passed,true);assert.deepEqual(ready.result,record.result);
    assert.deepEqual(ready.milestone_delivery.verified_files,record.milestone_delivery.verified_files);
    if(multiple) assert.deepEqual(ready.verification_successor.test_dependency_corrections.map(row=>row.path),[relative,secondRelative]);
    else assert.equal(ready.verification_successor.test_dependency_correction.path,relative);
    assert.deepEqual(fs.readFileSync(receipt),original);assert.equal(calls,1);
    console.log('PASS retained SVN verification with '+(multiple?'two independently repaired test dependencies':'one independently repaired test dependency')+' and unchanged worker result');
  } finally {xllm.runExecute=run;process.env=previous;f.cleanup();}
}
async function svnPremeasuredOutput({watcher=false,advance=false}={}){
  const lab=require('./forge-code-roots.test'), f=lab.fixture('svn'), previous={...process.env}, execute=xllm.runExecute;
  const repair=require('./forge-sidecar-verification-repair'), activity=require('./forge-protected-owner-activity');
  try {
    f.owner=f.a;f.contract=roots.validateContract({...f.contract,owner:f.owner});
    const home=path.join(f.dir,'home');fs.mkdirSync(home);
    Object.assign(process.env,{HOME:home,USERPROFILE:home,FORGE_HOME:path.resolve(__dirname,'..')});
    const request=require('./forge-issues-429-432.test').activityRequest(f,'codex');
    const target=path.join(f.a,'generated/measured.json'), staged=path.join(f.dir,'measured-before-worker.json');
    const cache='services/node_modules/.cache/webpack/client_development';
    const unrelatedCache='unrelated/node_modules/.cache/webpack/client_development';
    const cachePath=path.join(f.a,cache);
    const foreign=path.join(f.a,'foreign.txt');
    if(advance){
      fs.writeFileSync(foreign,'before committed advance\n');
      fs.mkdirSync(path.join(f.a,'.gsd'),{recursive:true});
      fs.writeFileSync(path.join(f.a,'.gsd','retained-note.txt'),'versioned metadata\n');
      lab.command('svn',['add','--depth','empty','.gsd'],f.a);
      lab.command('svn',['add','foreign.txt','.gsd/retained-note.txt'],f.a);
      lab.command('svn',['commit','--depth','empty','-m','original foreign file','foreign.txt','.gsd','.gsd/retained-note.txt'],f.a);

      const metadataInventory=require('./forge-vcs').svnMaterialBaseline(f.a).inventory
        .filter(row=>row.path==='.gsd'||row.path.startsWith('.gsd/')).map(row=>row.path);
      assert.deepEqual(metadataInventory,['.gsd','.gsd/retained-note.txt']);
    }
    if(watcher){
      const packages=['services','unrelated'];
      for(const name of packages)fs.mkdirSync(path.join(f.a,name));
      fs.writeFileSync(path.join(f.a,'services','package.json'),JSON.stringify({scripts:{test:'node --version'}}));
      lab.command('svn',['add',...packages],f.a);
      lab.command('svn',['propset','svn:ignore','node_modules',...packages],f.a);
      lab.command('svn',['commit','-m','fixture verification packages',...packages],f.a);
      for(const dir of [cachePath,path.join(f.a,unrelatedCache)]){
        fs.mkdirSync(dir,{recursive:true});
        fs.writeFileSync(path.join(dir,'index.pack'),'initial pack');
      }
    }
    const contents='{"diagnostics":[]}\n', contentSha=hash(contents);
    fs.writeFileSync(staged,contents);
    const before=new Date(Date.now()-10000);fs.utimesSync(staged,before,before);
    request.contextFile=path.join(f.dir,'context.md');
    fs.writeFileSync(request.contextFile,'Owner measured input before edits: '+staged+'. SHA-256 '+contentSha+'.\n');
    const contextSha=hash(fs.readFileSync(request.contextFile));
    const plan=fs.readFileSync(request.planFile,'utf8')
      .replace('writes:\n',"writes:\n  - 'alpha::generated/measured.json'\n  - 'alpha::generated/seed.txt'\n")
      .replace('expected_output:\n',"expected_output:\n  - 'alpha::generated/measured.json'\n")
      .replace("  artifacts:\n","  artifacts:\n    - path: 'alpha::generated/measured.json'\n      provides: 'Premeasured output'\n      min_lines: 1\n");
    const check="node -e \"process.exit(require('node:fs').existsSync('generated/measured.json')?0:2)\"";
    const checks=watcher?[check,'npm --prefix services test -- probe']:[check];
    fs.writeFileSync(request.planFile,plan.replace('must_haves:','verify:\n'+checks.map(command=>'  - '+JSON.stringify(command)).join('\n')+'\nmust_haves:'));
    request.roadmapFile=path.join(f.owner,'.gsd/milestones/M001/M001-ROADMAP.md');
    fs.writeFileSync(request.roadmapFile,'# Roadmap\n- [ ] **S01: Fixture** `depends:[]`\n');
    request.route=require('./forge-dispatch-resolve').resolveDispatch({cwd:f.owner,unitType:'execute-task',scope:'milestone',phase:'execute',
      milestoneId:'M001',unitId:'T01',hostRuntime:'codex',planPath:request.planFile,roadmapPath:request.roadmapFile});
    delete request.verification.preferenceCommands;
    request.verification.bindings.push({root_id:'alpha',criterion:{kind:'artifact',index:1},aspect:'declared-property',coverage:'structural',
      source:{kind:'artifact',row_index:1,property:'substantive'}});
    const claim=require('./forge-claim-gate').recordAndEvaluate({cwd:f.owner,runId:request.runId,unit:'execute-task/T01',source:'plan-writes',
      codeDir:f.a,executionContract:request.execution_contract,paths:roots.validatePlan(fs.readFileSync(request.planFile,'utf8'),request.execution_contract).writes,
      readyAlternatives:0,wait:false});
    assert.equal(claim.decision,'proceed');
    request.claim=require('./forge-runs').get(f.owner,request.runId).write_claim;
    const leasePath=path.relative(f.owner,require('./forge-unit-lease').leaseFile(f.owner,'execute-task/T01')).replace(/\\/g,'/');
    let workerCalls=0,leaseBefore;
    xllm.runExecute=async options=>{
      workerCalls++;options.onBeforeSpawn?.();leaseBefore=fs.readFileSync(path.join(f.owner,leasePath));
      const child=activity.currentScope().spawn(process.execPath,['-e',"const fs=require('fs');fs.writeFileSync('same.txt','after\\n');fs.mkdirSync('generated');fs.writeFileSync('generated/seed.txt','worker output\\n')"],
        {cwd:f.a,env:xllm.buildSidecarEnv('minimal'),windowsHide:true,stdio:'ignore'});
      assert.equal(await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);}),0);
      return {status:'done',summary:'fixture implemented without access to measured output',files_changed:['same.txt','generated/seed.txt'],must_haves_status:[]};
    };
    await assert.rejects(side.runUnitSidecar(request),{code:'execution-verification-failed'});
    const receipt=side.artifactAttemptFiles(request).receiptFile, original=fs.readFileSync(receipt), record=JSON.parse(original);
    assert.equal(record.delivery_capture.artifacts[0].result.missing[0].path,'alpha::generated/measured.json');
    let svnBaseAdvance;
    if(advance){
      const saved=JSON.parse(fs.readFileSync(record.recovery_baseline.state_file,'utf8')).repos[0].svn_state.baseline;
      assert.equal(record.milestone_delivery.svn_evidence[0].baseline_sha256,saved.fingerprint);
      fs.writeFileSync(foreign,'after committed advance\n');
      fs.writeFileSync(path.join(f.a,'foreign-note.txt'),'new clean repository file\n');
      lab.command('svn',['add','foreign-note.txt'],f.a);
      lab.command('svn',['commit','-m','independent commit','foreign.txt','foreign-note.txt'],f.a);
      const current=require('./forge-vcs').svnMaterialBaseline(f.a);
      assert.equal(current.ok,true);
      svnBaseAdvance={before_sha256:saved.fingerprint,after_sha256:current.fingerprint,paths:['foreign.txt','foreign-note.txt']};
    }
    const observation={request,output:'generated/measured.json',assertAuthority:()=>true,
      attestStoppedWriter:challenge=>challenge.parent_receipt_sha256===hash(original)};
    const contextBytes=fs.readFileSync(request.contextFile);
    assert.equal(record.recovery_baseline.context_input.sha256,contextSha);
    fs.appendFileSync(request.contextFile,'Changed after the original attempt.\n');
    try { assert.throws(()=>repair.observePremeasuredOutput(observation),/context-unbound/); }
    finally { fs.writeFileSync(request.contextFile,contextBytes); }
    if(watcher)assert.throws(()=>repair.observePremeasuredOutput({...observation,webpackPackCache:unrelatedCache}),/cache-unbound/);

    const scope=advance?{...observation,svnBaseAdvance}:observation;

    if(advance){
      assert.throws(()=>repair.observePremeasuredOutput(observation),/unapproved-delta/);
      const incomplete={...svnBaseAdvance,paths:['foreign.txt']};
      assert.throws(()=>repair.observePremeasuredOutput({...observation,svnBaseAdvance:incomplete}),/svn-advance-unbound/);
      assert.throws(()=>repair.observePremeasuredOutput({...scope,
        assertAuthority:challenge=>challenge.svn_base_advance?.paths.length===1}),/proof-required/);
      lab.command('svn',['propset','fixture-validation','before-anchor','same.txt'],f.a);
      try { assert.throws(()=>repair.observePremeasuredOutput(scope),/svn-advance-unbound/); }
      finally { lab.command('svn',['propdel','fixture-validation','same.txt'],f.a); }
      const metadata='.gsd/retained-note.txt';
      lab.command('svn',['propset','fixture-validation','versioned-metadata',metadata],f.a);
      try { assert.throws(()=>repair.observePremeasuredOutput(scope),/svn-advance-unbound/); }
      finally { lab.command('svn',['propdel','fixture-validation',metadata],f.a); }
      const foreignRevision=lab.command('svn',['info','--show-item','revision','foreign.txt'],f.a).trim();
      lab.command('svn',['propset','fixture-validation','committed-property','foreign.txt'],f.a);
      lab.command('svn',['commit','-m','change an SVN property','foreign.txt'],f.a);
      try {
        const baseline=require('./forge-vcs').svnMaterialBaseline(f.a);
        assert.equal(baseline.ok,true);
        const withProperty={...svnBaseAdvance,after_sha256:baseline.fingerprint};
        assert.throws(()=>repair.observePremeasuredOutput({...scope,svnBaseAdvance:withProperty}),/svn-advance-unbound/);
      } finally { lab.command('svn',['update','-r',foreignRevision,'foreign.txt'],f.a); }
    }
    if(watcher){
      const initialPack=path.join(cachePath,'index.pack'), prior=fs.readFileSync(initialPack);
      fs.writeFileSync(initialPack,'changed before the observed checkpoint');
      try { assert.throws(()=>repair.observePremeasuredOutput({...scope,webpackPackCache:cache}), advance?/svn-advance-unbound/:/unapproved-delta/); }
      finally { fs.writeFileSync(initialPack,prior); }
    }
    const strictAnchor=repair.observePremeasuredOutput(scope);
    if(watcher)assert.throws(()=>repair.observePremeasuredOutput({...scope,webpackPackCache:cache,
      assertAuthority:challenge=>challenge.webpack_pack_cache===unrelatedCache}),/proof-required/);
    const anchor=watcher?repair.observePremeasuredOutput({...scope,webpackPackCache:cache,
      assertAuthority:challenge=>challenge.webpack_pack_cache===cache && (!advance
        || challenge.svn_base_advance?.after_sha256===svnBaseAdvance.after_sha256)}):strictAnchor;
    fs.copyFileSync(staged,target,fs.constants.COPYFILE_EXCL);
    const reconcile=()=>activity.createOwnerReconciliation({request,hostRuntime:'codex',assertAuthority:()=>true,attestStoppedWriter:()=>true,
      readPendingQuestions:()=>[],originalBytes:{[leasePath]:leaseBefore},
      attestChanges:challenge=>({challenge_sha256:roots.digest(challenge),changes:challenge.changes.map(row=>{
        assert.equal(row.path,leasePath);return {...row,kind:'same-unit-lease-clock',reference:'fixture lease'};})})});
    const ownerReconciliation=reconcile();
    const proof={path:'generated/measured.json',source:fs.realpathSync.native(staged),sha256:contentSha,contextSha256:contextSha,anchor,
      attest:facts=>({observed:facts.source_sha256===contentSha,facts_sha256:roots.digest(facts),reference:'fixture pre-edit output'})};
    const options={request,bindings:request.verification.bindings,reference:'fixture completes measured output',assertAuthority:()=>true,
      attestStoppedWriter:challenge=>challenge.parent_receipt_sha256===hash(original),readPendingQuestions:()=>[],ownerReconciliation,premeasuredOutput:proof};
    if(watcher){
      fs.renameSync(path.join(cachePath,'index.pack'),path.join(cachePath,'index.pack.old'));
      fs.writeFileSync(path.join(cachePath,'index.pack'),'new index');
      fs.writeFileSync(path.join(cachePath,'7.pack'),'new pack');
      assert.throws(()=>repair.create({...options,premeasuredOutput:{...proof,anchor:strictAnchor}}),/unapproved-delta/);
      const unexpected=path.join(cachePath,'unexpected.js');
      fs.writeFileSync(unexpected,'unrelated ignored source');
      assert.throws(()=>repair.create(options),/unapproved-delta/);
      fs.unlinkSync(unexpected);
      const fakePack=path.join(cachePath,'8.pack');
      fs.mkdirSync(fakePack);
      try { assert.throws(()=>repair.create(options),/cache-unbound/); }
      finally { fs.rmdirSync(fakePack); }
    }
    if(advance){
      const note='foreign-note.txt';
      const base=lab.command('svn',['info','--show-item','revision',note],f.a).trim();
      fs.writeFileSync(path.join(f.a,note),'second committed advance\n');
      lab.command('svn',['commit','-m','subsequent independent commit',note],f.a);
      try { assert.throws(()=>repair.create(options),/unapproved-delta/); }
      finally { lab.command('svn',['update','-r',base,note],f.a); }
    }
    assert.throws(()=>repair.create({...options,premeasuredOutput:{...proof,path:'same.txt'}}),/proof-required/);
    assert.throws(()=>repair.create({...options,premeasuredOutput:{...proof,sha256:'9'.repeat(64)}}),/source-unbound/);
    assert.throws(()=>repair.create({...options,premeasuredOutput:{...proof,contextSha256:'8'.repeat(64)}}),/source-unbound/);
    assert.throws(()=>repair.create({...options,premeasuredOutput:{...proof,attest:()=>null}}),/attestation-required/);
    const unrelated=path.join(f.a,'other.txt');fs.writeFileSync(unrelated,'foreign');
    assert.throws(()=>repair.create({...options,ownerReconciliation:reconcile()}),/unapproved-delta/);fs.unlinkSync(unrelated);
    lab.command('svn',['propset','fixture-validation','changed','same.txt'],f.a);
    try { assert.throws(()=>repair.create({...options,ownerReconciliation:reconcile()}),/unapproved-delta/); }
    finally { lab.command('svn',['propdel','fixture-validation','same.txt'],f.a); }
    const cap=repair.create(options), kept=successor.read(cap,request);
    assert.equal((await side.runUnitSidecar(request,{verificationSuccessor:cap,ownerReconciliation})).status,'done');
    const followed=JSON.parse(fs.readFileSync(kept.receiptFile,'utf8'));
    assert.equal(followed.delivery_capture.passed,true);
    assert.deepEqual(followed.result,record.result);
    assert.deepEqual(followed.milestone_delivery.verified_files,record.milestone_delivery.verified_files);
    assert.equal(followed.verification_successor.premeasured_output.source_sha256,contentSha);
    if(watcher){
      const evidence=followed.verification_successor.premeasured_output;
      assert.equal(evidence.webpack_pack_cache,cache);
      assert.notEqual(evidence.full_post_join_svn_sha256,evidence.post_join_svn_sha256);
    }
    if(advance){
      const evidence=followed.verification_successor.premeasured_output.svn_base_advance;
      assert.equal(evidence.original_receipt_sha256,hash(original));
      assert.deepEqual(evidence.changes.map(row=>row.path).sort(),svnBaseAdvance.paths.toSorted());
      for(const row of evidence.changes)assert.equal(row.sha256,hash(fs.readFileSync(path.join(f.a,row.path))));
      assert.equal(evidence.from,record.milestone_delivery.code_state[0].start_sha);
      assert.equal(evidence.to,followed.milestone_delivery.code_state[0].start_sha);
      assert.notEqual(evidence.from,evidence.to);
      assert.deepEqual(followed.verification_seal,record.verification_seal);
    }
    assert.deepEqual(fs.readFileSync(receipt),original);
    assert.equal(workerCalls,1);
    console.log('PASS exact missing premeasured output, unchanged executor result, and original receipt');
  } finally {xllm.runExecute=execute;process.env=previous;f.cleanup();}
}
async function main(){
  if(process.argv.includes('--svn-test-dependency-only'))return svnTestDependency();
  if(process.argv.includes('--svn-publication-drift-only'))return svnTestDependency({publicationDrift:true});
  if(process.argv.includes('--svn-measured-output-only'))return svnPremeasuredOutput();
  if(process.argv.includes('--svn-measured-cache-only'))return svnPremeasuredOutput({watcher:true});
  if(process.argv.includes('--svn-measured-base-only'))return svnPremeasuredOutput({watcher:true,advance:true});
  if(process.argv.includes('--svn-shared-test-dependency-only')){
    await svnTestDependency({shared:true,historical:true});
    return svnTestDependency({shared:true});
  }
  await svnTestDependency({shared:true,historical:true});
  await svnTestDependency({shared:true});
  await svnTestDependency({publicationDrift:true});
  await svnPremeasuredOutput();
  await svnPremeasuredOutput({watcher:true});
  await svnPremeasuredOutput({watcher:true,advance:true});
  const f=await require('./forge-native-recovery-delivery.test').fixture();
  const original=xllm.runExecute,previousThread=process.env.CODEX_THREAD_ID;
  try{
    process.env.CODEX_THREAD_ID='fixture-sidecar-verification-owner';
    require('./forge-runs').update(f.owner,f.request.runId,{session_id:process.env.CODEX_THREAD_ID,host_runtime:'codex',owner_session_source:'CODEX_THREAD_ID'});
    const r=f.request;fs.unlinkSync(f.receiptFile);
    const recovery=require('./forge-attempt-recovery'),abandon=require('./forge-attempt-abandon');
    r.recoveryStateFile=path.join(path.dirname(r.resultFile),'retained-recovery.json');
    r.verification.commandTimeoutMs=1000;
    const originalVerification=structuredClone(r.verification);
    for(const row of f.contract.code_roots)fs.writeFileSync(path.join(row.path,'check.cjs'),
      "setTimeout(()=>{require('assert').equal(require('fs').readFileSync('same.txt','utf8'),'after\\n');console.log('PASS claimed root content')},2000)");
    let calls=0;xllm.runExecute=async()=>{calls++;for(const row of f.contract.code_roots)fs.writeFileSync(path.join(row.path,'same.txt'),'after\n');return f.result();};
    const observations=[];
    const earlier={...r,dispatchId:'earlier-fixture-dispatch',resultFile:r.resultFile+'.earlier'};
    recovery.captureFailure({stateFile:r.recoveryStateFile,unit:'execute-task/T01',contract:f.contract,request:earlier,
      route:r.route,receiptFile:earlier.resultFile+'.receipt.json',layer:'transport-adapter',error:{code:'sidecar-timeout',provider_called:'unknown'}});
    await assert.rejects(side.runUnitSidecar(r,{onVerificationCheck:row=>observations.push(row)}),{code:'execution-verification-failed'});
    // Model another verified failure in the same receipt's existing history.
    // The actual replay below still uses the production metadata refusal path.
    recovery.captureFailure({stateFile:r.recoveryStateFile,unit:'execute-task/T01',contract:f.contract,request:r,
      route:r.route,receiptFile:f.receiptFile,layer:'publication',error:{code:'execution-verification-failed',provider_called:false}});
    const parentBytes=fs.readFileSync(f.receiptFile),outputBytes=fs.readFileSync(r.resultFile),parent=JSON.parse(parentBytes);
    assert.equal(calls,1);assert.equal(parent.phase,'executed');assert.equal(parent.result.status,'done');
    const capturedLeaseFile=require('./forge-unit-lease').leaseFile(f.owner,'execute-task/T01');
    assert.equal(parent.milestone_delivery.protected_owner[path.relative(f.owner,capturedLeaseFile).replace(/\\/g,'/')],hash(fs.readFileSync(capturedLeaseFile)),
      'owned failure events preserve the exact lease already captured with the executed delivery');
    assert.equal(parent.delivery_capture.passed,false);
    const check=parent.delivery_capture.gate.roots[0].result.checks[0];
    assert.equal(check.exitCode,124);
    if(process.platform==='win32'){
      assert(check.cleanup,'actual Windows process cleanup retained');
      assert.equal(check.cleanup.status,'joined');assert.equal(check.cleanup.active_processes,0);
    }else{
      assert.match(check.stderr,/timeout after 1000ms/,'actual synchronous POSIX timeout retained');
    }
    assert(observations.some(row=>row.state==='finished'&&row.exit_code===124&&row.index===1));
    console.log('PASS failed sidecar verification retains actual capture, stdout and platform timeout diagnostics before publication refusal');
    // Reproduce an owner diagnostic caller that omitted its external sink.
    // Keep its real append; only a closed, live-attested surface may reconcile.
    const eventsFile=path.join(f.owner,'.gsd/forge/events.jsonl'),beforeEvents=fs.readFileSync(eventsFile);
    const diagnostic=require('./forge-verify').runRootVerification(f.contract,{commandsByRoot:r.verification.commandsByRoot,commandTimeoutMs:10000});
    assert.equal(diagnostic.passed,true);
    const appendedEvents=fs.readFileSync(eventsFile).subarray(beforeEvents.length);
    const eventProof={originalBytes:beforeEvents,appendedBytes:appendedEvents,attestAppend:challenge=>{
      assert.equal(challenge.appended_sha256,hash(appendedEvents));assert.equal(challenge.event_count,2);
      return {observed:diagnostic.passed,reference:'fixture:actual-owner-diagnostic'};
    }};
    const create=overrides=>successor.create({request:r,timeoutMs:10000,reference:'conversation:fixture-verification-timeout',
      assertAuthority:f.assertBoundary,assertBoundary:f.assertBoundary,attestStoppedWriter:()=>true,
      ownerVerificationEvents:eventProof,
      attestFailure:challenge=>({observed:true,reason_code:'execution-verification-failed',exit_code:124,timed_out:true,
        reference:'fixture:actual-gate',root_id:'alpha',check_index:0,command_sha256:challenge.roots[0].command_sha256[0]}),...overrides});
    assert.throws(()=>create({assertAuthority:undefined}),/live-authority-required/);
    assert.throws(()=>create({attestStoppedWriter:()=>false}),/writer-not-stopped/);
    assert.throws(()=>create({timeoutMs:1000}),/increase-required/);
    assert.throws(()=>create({attestFailure:()=>({observed:true})}),/observation-required/);
    assert.throws(()=>create({ownerVerificationEvents:undefined}),/events-proof-required/);
    assert.throws(()=>create({ownerVerificationEvents:{...eventProof,attestAppend:()=>({observed:false})}}),/events-attestation-required/);
    assert.throws(()=>create({ownerVerificationEvents:{...eventProof,appendedBytes:Buffer.from('{}\n')}}),/events-proof-required/);
    {
      const line=Buffer.from(JSON.stringify({event:'attempt-replay-refused',unit:'execute-task/T01',dispatch_id:r.dispatchId,
        reason_code:'replay-refusal-retained-output',record_sha256:'a'.repeat(64)})+'\n');
      fs.writeFileSync(eventsFile,Buffer.concat([beforeEvents,appendedEvents,line]));
      assert.throws(()=>create({ownerVerificationEvents:{...eventProof,appendedBytes:Buffer.concat([appendedEvents,line])}}),/events-invalid/,
        'replay refusal event without a replayed output');
      fs.writeFileSync(eventsFile,Buffer.concat([beforeEvents,appendedEvents]));
    }
    assert.throws(()=>create({request:{...r,linked_begin_key:'unsupported'}}),/scope-unsupported/);
    // A real replay refused by the owner leaves the prior receipt intact and
    // appends its failure to the designated history (including earlier attempts).
    {
      const recoveryFile=r.recoveryStateFile,recoveryBytes=fs.readFileSync(recoveryFile);
      const recordFile=r.resultFile+'.abandon.jsonl';
      const beforeRefusal=Buffer.concat([beforeEvents,appendedEvents]);
      try {
        await assert.rejects(side.runUnitSidecar(r),{code:'execution-protected-metadata'});
        assert.equal(calls,1);
        assert(fs.readFileSync(f.receiptFile).equals(parentBytes));
        assert(fs.readFileSync(eventsFile).equals(beforeRefusal));
        const replayed=fs.readFileSync(r.resultFile),historyBytes=fs.readFileSync(recoveryFile);
        const originalHistory=JSON.parse(historyBytes);
        assert.deepEqual(originalHistory.attempts.map(row=>row.reason_code),['sidecar-timeout','execution-verification-failed','execution-verification-failed','execution-protected-metadata']);
        assert(successor.read(create(),r));
        const refusal=require('./forge-replay-refusal');
        const classification=refusal.classifyReplayRefusal({version:refusal.REFUSAL_SET_VERSION,receipt:parent,
          inspection:{phase:'executed',receipt_sha256:hash(parentBytes),receipt_checked:true,process_stopped:true,retained_output:true,valid_saved_response:false,incomplete_execution:false},
          replay:{attempted:true,refused:true,reason_code:'execution-protected-metadata',provider_called:false},
          facts:{identity_matches:true,claim_matches:true,pending_questions:[],authority_present:true,failure_class:'unknown'}});
        const adapter=abandon.createAbandonmentAdapter({attestWriter:()=>null,attestRoot:()=>null,revalidateAttribution:()=>null});
        const recorded=await abandon.recordRefusal({request:r,adapter,classification,emitEvents:true});
        assert.equal(recorded.owner_event,'appended',JSON.stringify(recorded));
        const events=fs.readFileSync(eventsFile),suffix=events.subarray(beforeEvents.length);
        const withRefusal=bytes=>({...eventProof,appendedBytes:bytes,attestAppend:()=>({observed:true,reference:'fixture:replay-refusal-event'})});
        const observed=create({ownerVerificationEvents:withRefusal(events.subarray(beforeEvents.length))});
        assert(successor.read(observed,r));
        fs.writeFileSync(eventsFile,Buffer.concat([beforeRefusal,suffix,Buffer.from('{"other":true}\n')]));
        assert.throws(()=>create({ownerVerificationEvents:withRefusal(fs.readFileSync(eventsFile).subarray(beforeEvents.length))}),/events-invalid/);
        fs.writeFileSync(eventsFile,events);
        const journalBytes=fs.readFileSync(recordFile);
        fs.unlinkSync(recordFile);
        assert.throws(()=>create({ownerVerificationEvents:withRefusal(events.subarray(beforeEvents.length))}),/events-invalid/);
        fs.writeFileSync(recordFile,journalBytes);
        fs.writeFileSync(eventsFile,beforeRefusal);
        for (const mutate of [
          state => { state.attempts.splice(1,2); },
          state => { state.attempts.at(-1).result += '.foreign'; },
          state => { state.attempts.at(-1).reason_code = 'sidecar-unit-failed'; },
        ]) {
          const invalid=JSON.parse(historyBytes);mutate(invalid);fs.writeFileSync(recoveryFile,JSON.stringify(invalid));
          assert.throws(()=>create(),/parent-binding/);
        }
        fs.writeFileSync(recoveryFile,historyBytes);
        const pinned=create();
        fs.appendFileSync(recoveryFile,'\n');
        assert.throws(()=>successor.read(pinned,r),/source-changed/);
        fs.unlinkSync(recoveryFile);
        assert.throws(()=>create(),/parent-binding/);
        assert(fs.readFileSync(r.resultFile).equals(replayed));
      } finally {
        fs.writeFileSync(r.resultFile,outputBytes);
        fs.writeFileSync(recoveryFile,recoveryBytes);
        fs.writeFileSync(eventsFile,beforeRefusal);
        if(fs.existsSync(recordFile))fs.unlinkSync(recordFile);
      }
      console.log('PASS successor binds actual replay failure, canonical state and owner append to the same retained attempt');
    }
    await assert.rejects(side.runUnitSidecar(r,{verificationSuccessor:{}}),/capability-required/);
    const cap=create(),view=successor.read(cap,r);
    const stateFile=parent.recovery_baseline.state_file,stateBytes=fs.readFileSync(stateFile);
    fs.writeFileSync(stateFile,JSON.stringify({...JSON.parse(stateBytes),attempt:'foreign'}));
    assert.throws(()=>create(),/baseline-binding/);assert.throws(()=>successor.read(cap,r),/source-changed/);
    fs.writeFileSync(stateFile,stateBytes);
    await assert.rejects(side.runUnitSidecar(r,{verificationSuccessor:cap,verification:{}}),/policy-mixing/);
    assert.throws(()=>successor.read(cap,{...r,route:{...r.route,effort:'low'}}),/capability-required/);
    const old=fs.readFileSync(path.join(f.a,'same.txt'));fs.appendFileSync(path.join(f.a,'same.txt'),'drift');
    assert.throws(()=>successor.read(cap,r),/source-changed/);fs.writeFileSync(path.join(f.a,'same.txt'),old);
    const claim=require('./forge-runs').get(f.owner,r.runId).write_claim;
    require('./forge-runs').update(f.owner,r.runId,{write_claim:{...claim,generation:'foreign'}});
    assert.throws(()=>successor.read(cap,r),/claim|source-changed/);
    require('./forge-runs').update(f.owner,r.runId,{write_claim:claim});
    for(const [file,bytes] of [[f.receiptFile,parentBytes],[r.resultFile,outputBytes]]){
      fs.writeFileSync(file,JSON.stringify({...JSON.parse(bytes),summary:'tampered'}));
      assert.throws(()=>successor.read(cap,r),/source-changed/);fs.writeFileSync(file,bytes);
    }
    for(const field of ['kind','result','verification_seal','milestone_delivery']){
      assert.throws(()=>view.assertRecord({...parent,verification_successor:view.info,verification_seal:view.seal,[field]:{forged:true}}),/record-changed/);
    }
    const leaseApi=require('./forge-unit-lease'),leaseFile=leaseApi.leaseFile(f.owner,'execute-task/T01');
    const originalLease=fs.readFileSync(leaseFile),savedLease=JSON.parse(originalLease);
    fs.writeFileSync(leaseFile,JSON.stringify({...savedLease,heartbeat_at:Date.now(),expires_at:savedLease.expires_at+60000}));
    assert.throws(()=>successor.read(cap,r),/source-changed/);
    assert.throws(()=>create(),/original-lease-required/);
    assert.throws(()=>create({lease:{originalBytes:originalLease,ownerToken:'foreign',generation:savedLease.generation}}),/lease-binding/);
    const clockCap=create({lease:{originalBytes:originalLease,ownerToken:savedLease.owner_token,generation:savedLease.generation}});
    const clock=successor.read(clockCap,r);
    const clockParent={...parent,verification_successor:clock.info,verification_seal:clock.seal};
    assert.notDeepEqual(clock.expectedOwner(clockParent,parent.milestone_delivery.protected_owner),parent.milestone_delivery.protected_owner);
    fs.writeFileSync(leaseFile,originalLease);
    console.log('PASS successor refuses JSON authority, active writers, unchanged budget, wrong observation, changed request, source and claim');
    // An imported ready record cannot make a successor skip its actual gate.
    const imported=create(),importView=successor.read(imported,r);
    fs.writeFileSync(importView.receiptFile,JSON.stringify({...parent,phase:'ready',kind:'review-fix'}));
    await assert.rejects(side.runUnitSidecar(r,{verificationSuccessor:imported}),/already-used/);
    const published=await side.runUnitSidecar(r,{verificationSuccessor:cap});
    assert.equal(published.status,'done');assert.equal(calls,1,'no second provider inference');
    const next=JSON.parse(fs.readFileSync(view.receiptFile));
    await assert.rejects(side.publishReadyRecord(r,next),/capability-required/);
    assert.throws(()=>side.materialize(r,next),/capability-required/);
    await assert.rejects(side.publishReadyRecord(r,next,undefined,undefined,{verificationSuccessor:cap}),/live-ready-required/);
    assert.equal(next.phase,'ready');assert.equal(next.delivery_capture.passed,true);
    assert.equal(next.verification_successor.provider_called,false);
    assert.equal(next.verification_successor.owner_event_reconciliation.event_count,2);
    assert.deepEqual(fs.readFileSync(eventsFile),Buffer.concat([beforeEvents,appendedEvents]));
    assert.equal(next.verification_seal.command_timeout_ms,10000);
    assert.deepEqual(next.verification_seal.roots,parent.verification_seal.roots);
    assert.deepEqual(next.result,parent.result);assert.deepEqual(fs.readFileSync(f.receiptFile),parentBytes);
    assert.deepEqual(fs.readFileSync(r.resultFile),outputBytes);
    assert(fs.readFileSync(path.join(f.owner,'.gsd/milestones/M901/slices/S01/S01-PLAN.md'),'utf8').includes('[x]'));
    await assert.rejects(side.runUnitSidecar(r,{verificationSuccessor:cap}),/already-used|protected|source-changed/);
    console.log('PASS actual verification-only successor publishes identical worker result after fresh checks without changing original receipt, result, seal or command order');
    assert.equal(hash(parentBytes),next.verification_successor.parent_receipt_sha256);
    assert.equal(roots.digest(r.verification),roots.digest(originalVerification));
  }finally{if(previousThread===undefined)delete process.env.CODEX_THREAD_ID;else process.env.CODEX_THREAD_ID=previousThread;xllm.runExecute=original;f.cleanup();}
  await require('./forge-sidecar-raw-request-recovery-cases.cjs').main();
  await svnTestDependency();
}
module.exports={main};if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
