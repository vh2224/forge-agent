'use strict';
// Synthetic consent adapter; real questions, roots, controller and reconciliation.
// No operator-project data or provider inference is used by this fixture.
const assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const activity=require('./forge-protected-owner-activity'),questions=require('./forge-pending-questions');
const roots=require('./forge-code-roots'),runs=require('./forge-runs'),execution=require('./forge-task-execution');
const support=require('./forge-issues-434-436.test'),successor=require('./forge-sidecar-verification-successor');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const put=(file,bytes)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);};
async function fixture(action,answers={}){return support.fixture(async f=>{
  const file=path.join(f.a,'.gsd/forge/events.jsonl'),prefix=Buffer.from('{"retained":true}\n');put(file,prefix);
  const h=support.historical(f),decision=activity.reconciliationDecision(h.request),owner=questions.openQuestions(decision);
  questions.answer({cwd:f.owner,identity:owner.identity_sha256,answers:[{id:'owner-delta-approval',answer:answers.ownerAnswer??'aprovar',source:'tool-answer'}]});
  const ts=new Date().toISOString(),triple=[{ts,kind:'resource-admission',reason:'platform-unsupported:win32',source:'platform-degraded',workers:2,pressureLevel:null},
    {ts,kind:'resource-pool-granted',granted:2,ceiling:2,reason:'pool-granted'},
    {ts,kind:'resource-pool-released',granted:2,reason:'pool-released'}];
  const appended=Buffer.from([...triple,...triple].map(JSON.stringify).join('\n')+'\n');fs.appendFileSync(file,appended);
  const originalOwnerAnswer=fs.readFileSync(path.join(f.owner,'.gsd/forge/questions',owner.identity_sha256+'.json'));
  const rootOptions={ownerDecision:owner.identity_sha256,rootId:'alpha',originalBytes:prefix,appendedBytes:appended};
  const proposal=activity.codeRootAppendDecision(h.request,rootOptions),opened=questions.openQuestions(proposal);
  const answerFile=path.join(f.owner,'.gsd/forge/questions',opened.identity_sha256+'.json');
  const originFile=path.join(f.owner,'.gsd/forge/questions',opened.identity_sha256+'.origin.json');
  const answer=()=>questions.answer({cwd:f.owner,identity:opened.identity_sha256,answers:[{id:'code-root-append-approval',answer:answers.rootAnswer??'aprovar',source:'tool-answer'}]});
  const options=()=>({request:h.request,hostRuntime:'codex',operatorDecision:owner.identity_sha256,
    assertAuthority:()=>true,attestStoppedWriter:()=>true,readPendingQuestions:()=>[],originalBytes:h.originalBytes,
    attestChanges:challenge=>({challenge_sha256:roots.digest(challenge),changes:challenge.changes.map(row=>({...row,
      kind:row.path.includes('/questions')?'decision-record':'operator-reviewed',reference:'synthetic exact fixture observation'}))}),
    codeRootAppendApproval:{...rootOptions,operatorDecision:opened.identity_sha256,
      attestOperatorAnswer:challenge=>({observed:true,challenge_sha256:roots.digest(challenge),reference:'synthetic host actually handled this canonical answer'})}});
  await action({f,h,file,prefix,appended,rootOptions,proposal,opened,answerFile,originFile,answer,options});
  assert(fs.readFileSync(path.join(f.owner,'.gsd/forge/questions',owner.identity_sha256+'.json')).equals(originalOwnerAnswer));
  support.unchanged(f,h);
});}

// Issue455: old resolved answers are reviewed DATA; only the fresh answer authorizes.
function historyPaths(x,id){return['.json','.origin.json'].map(s=>path.join(x.f.owner,'.gsd/forge/questions',id+s));}
function removeFixtureQuestions(x,ids){for(const id of ids)for(const file of historyPaths(x,id))if(fs.existsSync(file))fs.unlinkSync(file);}
function oldHistory(x){
  x.answer();
  const owner=questions.openQuestions(activity.reconciliationDecision(x.h.request));
  questions.answer({cwd:x.f.owner,identity:owner.identity_sha256,answers:[{id:'owner-delta-approval',answer:'nao',source:'tool-answer'}]});
  const root=questions.openQuestions(activity.codeRootAppendDecision(x.h.request,{...x.rootOptions,ownerDecision:owner.identity_sha256}));
  questions.answer({cwd:x.f.owner,identity:root.identity_sha256,answers:[{id:'code-root-append-approval',answer:'nao',source:'tool-answer'}]});
  const ids=[x.rootOptions.ownerDecision,x.opened.identity_sha256,owner.identity_sha256,root.identity_sha256];
  const pins=new Map(ids.flatMap(id=>historyPaths(x,id).map(file=>[file,fs.readFileSync(file)])));
  for(const id of ids){const answer=questions.continuation({cwd:x.f.owner,identity:id});assert(answer.ok);
    assert.equal(answer.identity.unit,'execute-task/T01');assert.equal(answer.identity.milestone,'M001');assert.equal(answer.identity.slice,'S01');assert.equal(answer.identity.task,'T01');assert.equal(answer.identity.workflow_id,'M001');
    for(const field of ['dispatch_id','request_fingerprint','receipt_phase'])assert.equal(answer.identity[field],null,'owner-origin history cannot prove an exact old request');}
  return{ids,pins,owner:owner.identity_sha256,root:root.identity_sha256};
}
function freshHistoryApproval(x,history,created=[],checkCoverage=true){
  const decision=activity.reconciliationDecision(x.h.request);
  if(checkCoverage){for(const[file,bytes]of history.pins){const relative=path.relative(x.f.owner,file).replace(/\\/g,'/');assert.equal(decision.changes.filter(row=>row.path===relative&&row.after===sha(bytes)).length,1,'both exact historical carrier hashes remain in reviewed');}
    const digest=roots.digest({owner:fs.realpathSync.native(x.f.owner),unit:'execute-task/T01',dispatch_id:x.h.request.dispatchId,changes:decision.changes});
    assert.equal(decision.delta_sha256,digest,'history must not be omitted from reviewed digest');assert.equal(decision.decision_set,'owner-delta/'+digest);}
  const owner=questions.openQuestions(decision);created.push(owner.identity_sha256);
  questions.answer({cwd:x.f.owner,identity:owner.identity_sha256,answers:[{id:'owner-delta-approval',answer:'aprovar',source:'tool-answer'}]});
  const rootOptions={...x.rootOptions,ownerDecision:owner.identity_sha256};
  const append=questions.openQuestions(activity.codeRootAppendDecision(x.h.request,rootOptions));created.push(append.identity_sha256);
  questions.answer({cwd:x.f.owner,identity:append.identity_sha256,answers:[{id:'code-root-append-approval',answer:'aprovar',source:'tool-answer'}]});
  const original=x.options();return{...original,operatorDecision:owner.identity_sha256,
    attestChanges:challenge=>{const classified=original.attestChanges(challenge);return{...classified,changes:classified.changes.map(row=>history.ids.slice(0,2).some(id=>row.path.endsWith('/'+id+'.json')||row.path.endsWith('/'+id+'.origin.json'))?{...row,kind:'operator-reviewed'}:row)};},
    codeRootAppendApproval:{...original.codeRootAppendApproval,...rootOptions,operatorDecision:append.identity_sha256}};
}
function refusedHistory(error){return typeof error?.code==='string'&&(/^(owner-reconciliation-|pending-question-|root-append-)/.test(error.code)||error.code==='ENOENT');}
async function historicalCarrierNegatives(){return fixture(async x=>{
  const history=oldHistory(x),stateFile=historyPaths(x,history.owner)[0],originFile=historyPaths(x,history.owner)[1];
  assert.throws(()=>activity.createOwnerReconciliation(x.options()),refusedHistory,'an old positive answer is not current authority');
  const extra=(name,patch={},resolved=true)=>{const d=activity.reconciliationDecision(x.h.request),q=questions.openQuestions({...d,...patch});
    if(resolved)questions.answer({cwd:x.f.owner,identity:q.identity_sha256,answers:[{id:d.questions[0].id,answer:'nao',source:'tool-answer'}]});
    return()=>removeFixtureQuestions(x,[q.identity_sha256]);};
  const mutate=(file,change)=>{const bytes=fs.readFileSync(file);change(bytes);return()=>fs.writeFileSync(file,bytes);};
  const cases=[
    {name:'unresolved historical pair',prepare:()=>extra('pending',{},false)},
    {name:'missing origin pair',prepare:()=>mutate(originFile,()=>fs.unlinkSync(originFile))},
    {name:'corrupt canonical origin',prepare:()=>mutate(originFile,b=>{const v=JSON.parse(b);v.identity_sha256='f'.repeat(64);fs.writeFileSync(originFile,JSON.stringify(v));})},
    {name:'canonical cross-unit history',prepare:()=>extra('unit',{unit:'execute-task/T02',task:'T02'})},
    {name:'canonical cross-workflow history',prepare:()=>extra('workflow',{workflow_id:'M002'})},
    {name:'canonical unknown decision purpose',prepare:()=>extra('purpose',{decision_set:'unrelated/'+sha('synthetic unknown purpose')})}
  ];
  for(const row of cases){const restore=row.prepare(),created=[];try{
    assert.throws(()=>{const options=freshHistoryApproval(x,history,created,false);activity.createOwnerReconciliation(options);},refusedHistory,row.name);
  }finally{removeFixtureQuestions(x,created);restore();}}
  const created=[],options=freshHistoryApproval(x,history,created);
  try{
    const old=fs.readFileSync(stateFile);fs.appendFileSync(stateFile,' ');
    assert.throws(()=>activity.createOwnerReconciliation(options),refusedHistory,'new current carrier hash was not approved');fs.writeFileSync(stateFile,old);
    assert.throws(()=>activity.createOwnerReconciliation({...options,operatorDecision:undefined}),refusedHistory,'fresh current approval is mandatory');
    const cap=activity.createOwnerReconciliation(options);activity.withOwnerReconciliationRead(cap,x.h.request,()=>{});
    fs.appendFileSync(stateFile,' ');assert.throws(()=>activity.withOwnerReconciliationRead(cap,x.h.request,()=>{}),'historical state mutation after capability must refuse');fs.writeFileSync(stateFile,old);
    const origin=fs.readFileSync(originFile);fs.unlinkSync(originFile);assert.throws(()=>activity.withOwnerReconciliationRead(cap,x.h.request,()=>{}),'historical origin deletion after capability must refuse');fs.writeFileSync(originFile,origin);
    activity.withOwnerReconciliationRead(cap,x.h.request,()=>{});
    for(const[file,bytes]of history.pins)assert(fs.readFileSync(file).equals(bytes),'all old answers/origins retained byte-exact');
    console.log('PASS issue455 historical carrier negatives: unresolved/missing/corrupt/cross-unit/cross-workflow/purpose, fresh hashes, post-cap mutation/deletion; no old answer grants authority');
  }finally{removeFixtureQuestions(x,created);}
});}

// These are real module calls with invalid handles, not an injected profile.
// They prove refusal precedes the action and all owner-window/lease writes.
async function nativeProfileForgeryNegatives(x){
  const windows=require('./forge-owner-transport-window');
  assert.equal(windows.observed(x.f.owner),null);
  const before=execution.protectedSnapshot(x.f.owner),request={...structuredClone(x.h.request),
    scope:'milestone',unitType:'execute-task',phase:'execute',route:{...x.h.request.route,worker_mode:'native'}};
  let calls=0;
  const forged=[{},Object.freeze({joined:true,provider_called:false}),
    JSON.parse(JSON.stringify({profile_id:'forge-native463-fixture-foreground-v1',joined:true,possible_writers:0})),
    Object.freeze({assertJoined:()=>({joined:true}),assertActivityAdmission:()=>true})];
  for(const handle of forged){
    await assert.rejects(activity.withNativeExecutionActivity(request,handle,async()=>{calls++;}),
      error=>error.code==='native-host-profile-required');
    assert.equal(calls,0);assert.equal(windows.observed(x.f.owner),null);
    assert.deepEqual(execution.protectedSnapshot(x.f.owner),before,'forged profile cannot open or extend a lease/window');
  }
  console.log('PASS native activity refuses JSON/facts/function-shaped profiles before action or owner writes');
}

// Independent observation for the actual isolated Bridge CLI integration.
// This helper never mints profile/join/publication/settlement authority. In
// particular an absent external window alone does not prove native settlement.
function assertFixtureNativeCoordination({fixtureRoot,owner,dispatchId,unit,generation,phase}){
  const os=require('node:os'),lease=require('./forge-unit-lease'),windows=require('./forge-owner-transport-window');
  const root=fs.realpathSync.native(fixtureRoot),tmp=fs.realpathSync.native(os.tmpdir());
  assert.equal(path.dirname(root),tmp);assert.match(path.basename(root),/^forge-native463-fixture-[A-Za-z0-9_-]+$/);
  assert(!fs.lstatSync(root).isSymbolicLink());
  const marker=path.join(root,'FIXTURE-ORIGIN.json'),stat=fs.lstatSync(marker);
  assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size<=4096);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker)),{schema_version:1,kind:'forge-native463-isolated-fixture',root});
  const physicalOwner=fs.realpathSync.native(owner),rel=path.relative(root,physicalOwner);
  assert(rel&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel));
  assert.equal(path.resolve(owner),physicalOwner);assert.match(unit,/^execute-task\/T\d+(?:\.\d+)?$/);
  assert.equal(typeof dispatchId,'string');assert(dispatchId);assert.equal(typeof generation,'string');assert(generation);
  assert(['held','absent','held-with-lease-drift','held-live-relay'].includes(phase));
  const observed=windows.observed(physicalOwner),held=lease.readLease(lease.leaseFile(physicalOwner,unit));
  // The negative phase deliberately leaves lease corruption to the REAL runtime
  // guard below, while still proving exact fixture/window identity here.
  if(phase!=='held-with-lease-drift'){assert(lease.validRecord(held.record,unit));assert.equal(held.record.generation,generation);}
  if(phase!=='absent'){
    assert(observed);assert.equal(observed.binding.kind,'unit-execution');
    assert.equal(observed.binding.coordination,'native-host-profile-v1');
    assert.equal(observed.binding.dispatch_id,dispatchId);assert.equal(observed.binding.unit_key,unit);
    assert.equal(observed.binding.lease_generation,generation);
    if(phase==='held-live-relay')assert.equal(observed.binding.native_host_relay?.profile_id,'claude-agent-files-foreground-v1');
  }else assert.equal(observed,null);
  return Object.freeze({phase,lease_generation:generation,authority:false});
}

// Assertion bodies for the REAL Bridge owner fixture, not a producer or driver.
// The genuine opaque profile and live runtime must already exist in that owner
// process; no JSON object, injected invoke callback or test factory is accepted.
// These interop phases are drafts until exercised by the canonical CLI fixture.
async function assertGenuineNativeActivityPhase(runtime,profileHandle,expected){
  const {phase,request,publicationAttemptWitness,publicationWitness,...fixture}=expected;
  assert(['before-terminal','joined-before-publication','ready-before-or-after','pending-unrelated-drift','published-upgrade','settled','owner-drift','lease-drift','live-relay-bound'].includes(phase));
  assertFixtureNativeCoordination({...fixture,phase:phase==='settled'?'absent':phase==='lease-drift'?'held-with-lease-drift':phase==='live-relay-bound'?'held-live-relay':'held'});
  const profile=require('./forge-native-host-profile');
  if(phase==='pending-unrelated-drift'){
    const refuses=error=>['native-host-publication-owner-changed','execution-protected-metadata'].includes(error.code);
    assert.throws(()=>runtime.assertReplayAdmission(),refuses);await assert.rejects(runtime.reconcile(),refuses);return;
  }
  if(phase==='lease-drift'){
    await assert.rejects(runtime.reconcile(),error=>error.code==='protected-owner-lease-changed');
    // Use a separate real fixture/profile for this destructive negative. The
    // profile's live lease refusal also discriminates a forged profile handle.
    assert.throws(()=>profile.assertJoined(profileHandle),error=>error.code==='native-host-lease-required');
    return;
  }
  const capability=profile.assertCapabilityAdmission(profileHandle); // genuine intent/current sources, not execution/join
  if(capability.profile_id===profile.FIXTURE_PROFILE_ID&&phase!=='settled'){
    const window=require('./forge-owner-transport-window').observed(fixture.owner);
    assert(!Object.hasOwn(window.binding,'native_host_relay'),'fixture binding remains unchanged');
  }
  if(phase==='live-relay-bound'){
    const admission=profile.assertActivityAdmission(profileHandle,request),ref=admission.live_relay_reference;
    assert.equal(admission.profile_id,'claude-agent-files-foreground-v1');assert(ref);
    const observed=require('./forge-owner-transport-window').observed(fixture.owner);
    assert.deepEqual(observed.binding.native_host_relay,ref,'same genuine current profile/request relay is the locator in the actual window');
    assert.equal(ref.request_sha256,roots.digest(request));assert.equal(ref.dispatch_id,fixture.dispatchId);
    assert.equal(ref.host_session_sha256,observed.binding.host_session_sha256);
    assert.deepEqual(Object.keys(ref).sort(),['protocol_version','kind','directory','endpoint','attempt_id','dispatch_id','request_sha256','host_session_sha256','profile_id'].sort());
    assert.throws(()=>runtime.assertSettled(),error=>error.code==='native-owner-activity-not-settled','relay metadata alone never settles the activity');
  }else if(phase==='before-terminal'){
    assert.throws(()=>profile.assertJoined(profileHandle),error=>error.code==='native-host-writer-unproven');
    await assert.rejects(runtime.observeJoined({joined:true}),error=>error.code==='native-owner-profile-foreign');
    assert.throws(()=>runtime.assertReplayAdmission({joined:true}),error=>error.code==='native-owner-replay-arguments');
    await assert.rejects(runtime.reconcile({joined:true}),error=>error.code==='native-owner-reconcile-arguments');
    assert.throws(()=>runtime.assertReplayAdmission(),error=>error.code==='native-host-writer-unproven');
    assert.throws(()=>runtime.assertSettled(),error=>error.code==='native-owner-activity-not-settled');
    assert.throws(()=>runtime.spawn(),error=>error.code==='native-owner-process-spawn-forbidden');
  }else if(phase==='joined-before-publication'){
    assert.equal(profile.assertJoined(profileHandle).joined,true);
    await runtime.observeJoined(profileHandle);
    runtime.assertReplayAdmission();await runtime.reconcile();
    assert.throws(()=>runtime.assertSettled(),error=>error.code==='native-owner-activity-not-settled');
  }else if(phase==='ready-before-or-after'){
    assert.equal(profile.assertJoined(profileHandle).joined,true);
    assert.throws(()=>runtime.observePublicationAttempt({}),error=>error.code==='native-original-publication-attempt-required');
    const pending=runtime.observePublicationAttempt(publicationAttemptWitness);
    assert(!pending?.then,'original ready callback must remain synchronous');assert.equal(pending.pending,true);
    assert.equal(profile.assertPublicationAttemptCurrent(profileHandle,publicationAttemptWitness).joined,true);
    runtime.assertReplayAdmission();await runtime.reconcile();
    await assert.rejects(runtime.retrySettlement(),error=>error.code==='native-owner-publication-pending');
    assert.throws(()=>runtime.assertSettled(),error=>error.code==='native-owner-activity-not-settled');
    assertFixtureNativeCoordination({...fixture,phase:'held'});
  }else if(phase==='published-upgrade'){
    await runtime.observePublication(publicationWitness);await runtime.reconcile();
    assert.equal(profile.assertPublicationCurrent(profileHandle,publicationWitness).joined,true);
    assert.throws(()=>runtime.assertSettled(),error=>error.code==='native-owner-activity-not-settled');
  }else if(phase==='owner-drift'){
    assert.equal(profile.assertJoined(profileHandle).joined,true);
    assert.throws(()=>runtime.assertReplayAdmission(),error=>error.code==='execution-protected-metadata');
    await assert.rejects(runtime.reconcile(),error=>error.code==='execution-protected-metadata');
  }else{
    assert.equal(runtime.assertSettled(),true);
    assert.throws(()=>runtime.assertReplayAdmission(),error=>error.code==='native-owner-replay-window-required');
  }
}


// Issues 501/502: canonical immutable answers and both real hook consumers.
async function approvalLabelCases() {
  const positive=['aprovar','aprovado','sim','autorizar','Autorizar (Recomendado)','Aprovar (Recommended)'];
  for(const answer of positive)await fixture(async x=>{
    x.answer();const pins=[x.answerFile,x.originFile].map(file=>[file,fs.readFileSync(file)]);
    const cap=activity.createOwnerReconciliation(x.options());activity.withOwnerReconciliationRead(cap,x.h.request,()=>{});
    for(const[file,bytes]of pins)assert(fs.readFileSync(file).equals(bytes),'saved answer/origin stays byte-exact');
  },{ownerAnswer:answer,rootAnswer:answer});
  for(const answer of ['nao','Autorizar somente estes arquivos','Autorizar (Recommended) extra','Autorizar (Recomendado) (Recommended)','Autorizar\n(Recomendado)']){
    await fixture(async x=>{x.answer();assert.throws(()=>activity.createOwnerReconciliation(x.options()),/owner-reconciliation-operator-decision-required/);},{ownerAnswer:answer});
    await fixture(async x=>{x.answer();assert.throws(()=>activity.createOwnerReconciliation(x.options()),/root-append-answer-required/);},{rootAnswer:answer});
  }
  console.log('PASS approval labels: exact enum/one PT or EN suffix; negatives and immutable canonical answers');
}
async function hookAppendBudgetCases() {await support.fixture(async f=>{
  const relative='.gsd/forge/evidence-budget.jsonl',file=path.join(f.owner,relative),prefix=Buffer.from('{"retained":true}\n');let calls=0,last;
  const attestAppend=challenge=>{calls++;last=challenge;return{observed:true,reference:'synthetic bounded hook observation'};};
  function proof(suffix,{original=prefix,before=original,bytes=Buffer.concat([before,suffix]),attest=attestAppend}={}){
    put(file,bytes);return activity.hookAppendProof(f.owner,{path:relative,before:sha(original),after:sha(bytes)},
      {originalBytes:{[relative]:original},attestAppend:attest},'execute-task/T01','fixture-dispatch');
  }
  const medium=Buffer.from(Array.from({length:193},(_,i)=>JSON.stringify({i,pad:'x'.repeat(230)})+'\n').join(''));
  proof(medium);assert.equal(last.rows,193);assert.equal(last.appended_sha256,sha(medium));assert(fs.readFileSync(file).subarray(0,prefix.length).equals(prefix));
  proof(Buffer.from('{}\n'.repeat(4096)));assert.equal(last.rows,4096);
  const base=Buffer.from(JSON.stringify({payload:''})+'\n'),max=1024*1024;
  const sized=n=>Buffer.from(JSON.stringify({payload:'x'.repeat(n-base.length)})+'\n');
  const exact=Buffer.from(sized(2048).toString().repeat(512));assert.equal(exact.length,max);proof(exact);assert.equal(last.rows,512);assert.equal(last.appended_sha256,sha(exact));
  const largerPrefix=Buffer.from(sized(2048).toString().repeat(768)),remaining=Buffer.from(sized(2048).toString().repeat(256));
  proof(remaining,{original:largerPrefix});assert.equal(fs.statSync(file).size,2*max);assert.equal(last.original_sha256,sha(largerPrefix));
  assert.throws(()=>proof(Buffer.concat([remaining,Buffer.from('{}\n')]),{original:largerPrefix}),/protected-owner-source-invalid/);
  for(const suffix of [Buffer.from('{}\n'.repeat(4097)),sized(max+1),Buffer.from('{invalid}\n'),Buffer.from('{}')]){
    const priorCalls=calls;assert.throws(()=>proof(suffix),/owner-reconciliation-(?:delta-limit|append-invalid)|protected-owner-source-invalid/);assert.equal(calls,priorCalls,'invalid append never reaches attestation');
  }
  assert.throws(()=>proof(Buffer.from('{}\n'),{before:Buffer.from('wrong-prefix\n')}),/append-invalid/);
  assert.throws(()=>proof(Buffer.from('{}\n'),{attest:()=>({observed:false})}),/hook-proof-required/);
  console.log('PASS hook budget:193/4096 lines, exact1MiB suffix/2MiB total with1.5MiB prefix, over-limit/JSON/LF/prefix/attestation negatives');
});}
async function classifiedHookBudgetCase(){await support.fixture(async f=>{
  const journal='.gsd/forge/evidence-budget.jsonl',file=path.join(f.owner,journal),prefix=Buffer.from('{"retained":true}\n');put(file,prefix);
  const h=support.historical(f),suffix=Buffer.from('{}\n'.repeat(193));fs.appendFileSync(file,suffix);
  const decision=activity.reconciliationDecision(h.request),opened=questions.openQuestions(decision);
  questions.answer({cwd:f.owner,identity:opened.identity_sha256,answers:[{id:'owner-delta-approval',answer:'Autorizar (Recomendado)',source:'tool-answer'}]});
  const answerFile=path.join(f.owner,'.gsd/forge/questions',opened.identity_sha256+'.json'),answerBytes=fs.readFileSync(answerFile);
  const options={request:h.request,hostRuntime:'codex',operatorDecision:opened.identity_sha256,assertAuthority:()=>true,attestStoppedWriter:()=>true,readPendingQuestions:()=>[],originalBytes:h.originalBytes,
    attestChanges:challenge=>({challenge_sha256:roots.digest(challenge),changes:challenge.changes.map(row=>({...row,
      kind:row.path.includes('/questions')?'decision-record':row.path.includes('/runs/')?'canonical-stop':row.path===journal?'hook-append':row.path.includes('/leases/')?'same-unit-lease-clock':row.path==='.gsd/forge/auto-mode.json'?'canonical-stop':'operator-reviewed',reference:'synthetic exact classified hook observation'}))})};
  const cap=activity.createOwnerReconciliation(options);activity.withOwnerReconciliationRead(cap,h.request,()=>{});
  assert(fs.readFileSync(file).equals(Buffer.concat([prefix,suffix])));assert(fs.readFileSync(answerFile).equals(answerBytes));support.unchanged(f,h);
  console.log('PASS classified hook-append consumer admits193 exact retained rows with fresh scoped answer');
});}

async function assertHostCoordinationReconciliation() {
  const global = '.gsd/forge/compact-signal.json';
  const scoped = '.gsd/forge/compact-signal-fixture-actor-claude.json';
  const source = 'fixture host coordination observation';
  const decisionRequired = /owner-reconciliation-operator-decision-required/;
  const invalidSignal = /owner-reconciliation-compact-signal-invalid/;
  function approve(f, h, answer = 'aprovar') {
    const opened = questions.openQuestions(activity.reconciliationDecision(h.request));
    questions.answer({ cwd: f.owner, identity: opened.identity_sha256, answers: [{ id: 'owner-delta-approval', answer, source: 'tool-answer' }] });
    return opened.identity_sha256;
  }
  function options(h, operatorDecision) {
    return { request: h.request, hostRuntime: h.request.route.host_runtime, operatorDecision,
      assertAuthority: () => true, attestStoppedWriter: () => true, readPendingQuestions: () => [], originalBytes: h.originalBytes,
      attestChanges: challenge => ({ challenge_sha256: roots.digest(challenge), changes: challenge.changes.map(row => ({ ...row,
        kind: row.path.includes('/questions') ? 'decision-record' : 'operator-reviewed', reference: source })) }) };
  }
  function postCompact(f) {
    const session = process.env.FORGE_CLAUDE_OWNER_SESSION_ID;
    const hooked = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'forge-hook.js'), 'post-compact'], {
      cwd: f.owner, input: JSON.stringify({ hook_event_name: 'PostCompact', session_id: session, cwd: f.owner }),
      encoding: 'utf8', windowsHide: true, timeout: 10000,
    });
    assert.equal(hooked.status, 0, hooked.error?.message || hooked.stderr);
    const bytes = fs.readFileSync(path.join(f.owner, scoped));
    assert(fs.readFileSync(path.join(f.owner, global)).equals(bytes));
    return bytes;
  }
  await support.fixture(async f => {
    const h = support.historical(f, { host: 'claude' });
    const bytes = postCompact(f), decision = activity.reconciliationDecision(h.request);
    for (const file of [global, scoped]) assert(decision.changes.some(row => row.path === file && row.after === sha(bytes)));
    assert.throws(() => activity.createOwnerReconciliation(options(h)), decisionRequired);
    assert.throws(() => activity.createOwnerReconciliation(options(h, approve(f, h, 'nao'))), decisionRequired);
    const approved = options(h, approve(f, h));
    assert.throws(() => activity.createOwnerReconciliation({ ...approved, attestChanges(challenge) {
      fs.appendFileSync(path.join(f.owner, scoped), ' ');
      return approved.attestChanges(challenge);
    } }), invalidSignal, 'post-approval byte change');
    put(path.join(f.owner, scoped), bytes);
    const cap = activity.createOwnerReconciliation(approved);
    activity.assertOwnerReconciliationReady(cap, h.request);
    fs.linkSync(path.join(f.owner, scoped), path.join(f.dir, 'outside-signal.json'));
    assert.throws(() => activity.assertOwnerReconciliationReady(cap, h.request), invalidSignal, 'same bytes with an external hardlink');
    fs.unlinkSync(path.join(f.dir, 'outside-signal.json'));
    runs.update(f.owner, 'M001', { worker: 'different-worker' });
    assert.throws(() => activity.assertOwnerReconciliationReady(cap, h.request), invalidSignal, 'producer worker changed');
    support.unchanged(f, h);
  });
  await support.fixture(async f => {
    const filelock = require('./forge-filelock');
    const window = require('./forge-owner-transport-window');
    const oldTarget = path.join(f.dir, 'previous-owner-draft.txt');
    const newTarget = path.join(f.dir, 'new-owner-draft.txt');
    const session = 'fixture-actor-claude';
    assert(filelock.acquireFileLock(f.owner, oldTarget, 'M001', session).acquired);
    const oldLock = filelock.lockPathFor(f.owner, oldTarget);
    const oldLockBytes = fs.readFileSync(oldLock);
    const h = support.historical(f, { host: 'claude' });
    const originalResponse = fs.readFileSync(h.request.resultFile + '.returned.json');
    const acquired = filelock.acquireFileLock(f.owner, newTarget, 'M001', session);
    assert(acquired.acquired);
    const newLock = filelock.lockPathFor(f.owner, newTarget);
    const newGuard = path.join(f.owner, '.gsd', '.locks', path.basename(newLock, '.json').replace(/^v2-/, 'filelock-'));
    assert(fs.existsSync(newGuard));
    postCompact(f);
    const formerApproval = approve(f, h);
    assert.throws(() => activity.createOwnerReconciliation(options(h, formerApproval)), decisionRequired);
    const released = window.withMutation(f.owner, () =>
      filelock.releaseFileLockDetailed(f.owner, newTarget, 'M001', acquired.owner_token, acquired.generation));
    assert.equal(released.ok, true);
    assert(!fs.existsSync(newLock) && !fs.existsSync(newGuard));
    assert(fs.readFileSync(oldLock).equals(oldLockBytes));
    assert.throws(() => activity.createOwnerReconciliation(options(h, formerApproval)), decisionRequired);
    const ownerReconciliation = activity.createOwnerReconciliation(options(h, approve(f, h)));
    const verificationSuccessor = require('./forge-sidecar-verification-repair').create(support.repairOptions(h, { ownerReconciliation }));
    const xllm = require('./forge-xllm'), execute = xllm.runExecute;
    let providerCalls = 0;
    xllm.runExecute = async () => { providerCalls++; throw Error('unexpected provider call'); };
    try {
      const result = await require('./forge-unit-sidecar').runUnitSidecar(h.request, { ownerReconciliation, verificationSuccessor });
      assert.equal(result.status, 'done');
      assert.equal(providerCalls, 0);
      assert(fs.readFileSync(h.request.resultFile + '.returned.json').equals(originalResponse));
      support.unchanged(f, h);
      const delivery = require('./forge-milestone-time-clock').readCurrentTaskDelivery({
        cwd: f.owner, milestone: 'M001', slice: 'S01', task: 'T01', begunAt: 0, completedAt: Date.now() + 1000,
      });
      assert.equal(delivery.status, 'proven', JSON.stringify(delivery));
    } finally {
      xllm.runExecute = execute;
    }
  });
  const shape = { recovered_at: Date.now(), milestone: 'M001', worker: null, session_id: 'fixture-actor-claude' };
  const badSignals = [
    ['malformed JSON', '{no json', scoped, invalidSignal],
    ['extra field', JSON.stringify({ ...shape, extra: true }), scoped, invalidSignal],
    ['different session', JSON.stringify({ ...shape, session_id: 'other-claude-session' }), scoped, invalidSignal],
    ['different run', JSON.stringify({ ...shape, milestone: 'M002' }), scoped, invalidSignal],
    ['legacy fallback', JSON.stringify({ ...shape, milestone: null }), scoped, invalidSignal],
    // A scoped name is now read as a possible foreign signal: the owner's session under another name is invalid.
    ['wrong scope', JSON.stringify(shape), '.gsd/forge/compact-signal-other.json', invalidSignal],
    ['other host', JSON.stringify(shape), scoped, decisionRequired, 'codex'],
  ];
  for (const [label, bytes, target, refusal, host = 'claude'] of badSignals) await support.fixture(async f => {
    const h = support.historical(f, { host });
    put(path.join(f.owner, global), bytes);
    put(path.join(f.owner, target), bytes);
    assert.throws(() => activity.createOwnerReconciliation(options(h, approve(f, h))), refusal, label);
    support.unchanged(f, h);
  });
  await support.fixture(async f => {
    const file = path.join(f.owner, global);
    put(file, JSON.stringify(shape));
    const h = support.historical(f, { host: 'claude' });
    fs.unlinkSync(file);
    assert.throws(() => activity.createOwnerReconciliation(options(h, approve(f, h))), /owner-reconciliation-deletion-refused/);
    support.unchanged(f, h);
  });
  await support.fixture(async f => {
    const h = support.historical(f, { host: 'claude' });
    const lock = require('./forge-filelock'), file = path.join(f.a, 'same.txt');
    const held = lock.acquireFileLock(f.owner, file, 'M001', process.env.FORGE_CLAUDE_OWNER_SESSION_ID, { intent: 'write' });
    assert.equal(held.acquired, true);
    try {
      const lockFile = lock.lockPathFor(f.owner, file), hash = path.basename(lockFile).slice(3, -5);
      const relative = path.relative(f.owner, lockFile).split(path.sep).join('/');
      const compatibility = '.gsd/.locks/filelock-' + hash + '/';
      const rows = activity.reconciliationDecision(h.request).changes;
      for (const expected of [relative, compatibility, compatibility + 'metadata.json']) assert(rows.some(row => row.path === expected), expected);
      assert(rows.some(row => row.path.startsWith(compatibility + 'owner-')));
      assert.throws(() => activity.createOwnerReconciliation(options(h, approve(f, h))), decisionRequired, 'genuine active same-owner file lock bundle');
      assert(fs.existsSync(lockFile));
    } finally { assert.equal(held.release(), true); }
    support.unchanged(f, h);
  });
  for (const [label, write] of [
    ['foreign lock holder', f => {
      const held = require('./forge-filelock').acquireFileLock(f.owner, path.join(f.b, 'same.txt'), 'M002', 'foreign-session', { intent: 'write' });
      assert.equal(held.acquired, true);
      return () => assert.equal(held.release(), true);
    }],
    ['operation mutex', f => {
      const lockFile = require('./forge-filelock').lockPathFor(f.owner, path.join(f.a, 'same.txt'));
      const held = require('./forge-lock').tryAcquireSync(f.owner, 'filelock-' + path.basename(lockFile).slice(3, -5) + '-v2');
      assert(held);
      return () => assert(held.release().ok);
    }],
    ['malformed lock data', f => put(path.join(f.owner, '.gsd/forge/file-locks/v2-' + 'a'.repeat(64) + '.json'), '{invalid')],
    ['unrelated coordination path', f => put(path.join(f.owner, '.gsd/forge/compact-signal/nested.json'), JSON.stringify(shape))],
  ]) await support.fixture(async f => {
    const h = support.historical(f, { host: 'claude' }), release = write(f);
    try { assert.throws(() => activity.createOwnerReconciliation(options(h, approve(f, h))), decisionRequired, label); }
    finally { if (release) release(); }
    support.unchanged(f, h);
  });
  // An operator conversation without a run compacting in the same owner: its exact
  // run-less pair is operator-reviewable; every other shape stays refused.
  const foreignSession = 'operator-conversation', foreignPath = '.gsd/forge/compact-signal-' + foreignSession + '.json';
  const foreignShape = { recovered_at: Date.now() - 1000, milestone: null, worker: null, session_id: foreignSession };
  const foreignCases = [
    ['foreign run-less pair', [[foreignPath, foreignShape], [global, foreignShape]], null],
    ['foreign scoped only', [[foreignPath, foreignShape]], null],
    ['owner pair then foreign global', [['owner'], [foreignPath, foreignShape], [global, foreignShape]], null],
    ['foreign signal naming a run', [[foreignPath, { ...foreignShape, milestone: 'M001' }], [global, { ...foreignShape, milestone: 'M001' }]], invalidSignal],
    ['invalid session identity', [['.gsd/forge/compact-signal-operator_conversation.json', { ...foreignShape, session_id: 'operator conversation' }]], invalidSignal],
    ['foreign file of another session', [['.gsd/forge/compact-signal-someone-else.json', foreignShape], [global, foreignShape]], invalidSignal],
    ['foreign extra field', [[foreignPath, { ...foreignShape, extra: true }], [global, { ...foreignShape, extra: true }]], invalidSignal],
    ['global unlike any signal', [[foreignPath, foreignShape], [global, { ...foreignShape, recovered_at: 1 }]], invalidSignal],
  ];
  for (const [label, writes, refusal] of foreignCases) await support.fixture(async f => {
    const h = support.historical(f, { host: 'claude' });
    for (const [target, value] of writes) {
      if (target === 'owner') postCompact(f); else put(path.join(f.owner, target), JSON.stringify(value));
    }
    assert.throws(() => activity.createOwnerReconciliation(options(h)), decisionRequired, label + ' without approval');
    if (refusal) assert.throws(() => activity.createOwnerReconciliation(options(h, approve(f, h))), refusal, label);
    else activity.assertOwnerReconciliationReady(activity.createOwnerReconciliation(options(h, approve(f, h))), h.request);
    support.unchanged(f, h);
  });
  const otherRun = id => ({ id, kind: 'milestone', host_runtime: 'claude', session_id: foreignSession, active: true });
  for (const records of [[otherRun('M002')], [otherRun('M002'), otherRun('M003')], ['{']]) {
    await support.fixture(async f => {
      const h = support.historical(f, { host: 'claude' });
      for (const target of [foreignPath, global]) put(path.join(f.owner, target), JSON.stringify(foreignShape));
      const approved = options(h, approve(f, h));
      assert.throws(() => activity.createOwnerReconciliation({ ...approved, attestChanges(challenge) {
        for (const row of records) put(runs.runFile(f.owner, row.id || 'M002'), typeof row === 'string' ? row : JSON.stringify(row));
        return approved.attestChanges(challenge);
      } }), invalidSignal);
      support.unchanged(f, h);
    });
  }
  await support.fixture(async f => {
    const h = support.historical(f, { host: 'claude' });
    for (const target of [foreignPath, global]) put(path.join(f.owner, target), JSON.stringify(foreignShape));
    const cap = activity.createOwnerReconciliation(options(h, approve(f, h)));
    put(runs.runFile(f.owner, 'M002'), JSON.stringify(otherRun('M002')));
    assert.throws(() => activity.assertOwnerReconciliationReady(cap, h.request), invalidSignal);
  });
  if (process.platform === 'win32') await support.fixture(async f => {
    const h = support.historical(f, { host: 'claude' });
    const alias = '.gsd/forge/compact-signal-Fixture-actor-claude.json';
    const raw = JSON.stringify({ ...foreignShape, session_id: 'Fixture-actor-claude' });
    for (const target of [alias, global]) put(path.join(f.owner, target), raw);
    assert.throws(() => activity.createOwnerReconciliation(options(h, approve(f, h))), invalidSignal);
  });
  console.log('PASS foreign run-less PostCompact pair is operator-reviewable; other foreign shapes stay refused');
  console.log('PASS issue591 exact Claude PostCompact pair; invalid and foreign signals, deletions, and file-lock artifacts stay refused');
}
// Pool stale-slot reaps reached a root's events.jsonl before the resource sink
// was forwarded to the pool. Only their exact shape joins the triplet grammar.
async function poolReapSuffixCases(){
  const {POOL_MAX_CEILING}=require('./forge-resource-pool');
  const reap=(ts,slot)=>({ts,kind:'stale-lease-reaped',slot:'resource-pool/slot-'+slot,reason:'stale-lease-reaped'});
  const at=n=>new Date(Date.now()-60000+n).toISOString();
  const triple=n=>[{ts:at(n),kind:'resource-admission',reason:'platform-unsupported:win32',source:'platform-degraded',workers:2,pressureLevel:null},
    {ts:at(n+2),kind:'resource-pool-granted',granted:2,ceiling:2,reason:'pool-granted'},
    {ts:at(n+3),kind:'resource-pool-released',granted:2,reason:'pool-released'}];
  const accepted=[
    ['sixteen reaps alone',Array.from({length:16},(_,i)=>reap(at(i),i))],
    ['last valid slot',[reap(at(0),POOL_MAX_CEILING-1)]],
    ['reap inside an acquire triplet',[triple(0)[0],reap(at(1),0),...triple(0).slice(1)]]];
  const refused=[
    ['extra key',[{...reap(at(0),0),owner:'x'}]],
    ['foreign reason',[{...reap(at(0),0),reason:'other'}]],
    ['foreign slot',[{...reap(at(0),0),slot:'other/slot-0'}]],
    ['leading zero slot',[{...reap(at(0),0),slot:'resource-pool/slot-01'}]],
    ['first out-of-range slot',[reap(at(0),POOL_MAX_CEILING)]],
    ['noncanonical timestamp',[reap(at(0).slice(0,10),0)]],
    ['duplicate slot',[reap(at(0),3),reap(at(1),3)]],
    ['incomplete triplet beside reaps',[reap(at(0),0),...triple(1).slice(0,2)]],
    ['time going back',[reap(at(5),0),reap(at(1),1)]]];
  for(const [label,rows,ok] of [...accepted.map(([l,r])=>[l,r,true]),...refused.map(([l,r])=>[l,r,false])]) await support.fixture(async f=>{
    const file=path.join(f.a,'.gsd/forge/events.jsonl'),prefix=Buffer.from('{"retained":true}\n');put(file,prefix);
    const h=support.historical(f),owner=questions.openQuestions(activity.reconciliationDecision(h.request));
    questions.answer({cwd:f.owner,identity:owner.identity_sha256,answers:[{id:'owner-delta-approval',answer:'aprovar',source:'tool-answer'}]});
    const appended=Buffer.from(rows.map(JSON.stringify).join('\n')+'\n');fs.appendFileSync(file,appended);
    const call=()=>activity.codeRootAppendDecision(h.request,{ownerDecision:owner.identity_sha256,rootId:'alpha',originalBytes:prefix,appendedBytes:appended});
    if(ok){const proposal=call();assert.equal(proposal.changes[0].event_count,rows.length,label);assert.equal(proposal.changes[0].appended_sha256,crypto.createHash('sha256').update(appended).digest('hex'),label);}
    else assert.throws(call,/root-append-events-invalid/,label);
    fs.writeFileSync(file,prefix);
  });
  console.log('PASS pool stale-slot reaps join the root append grammar only in their exact shape');
}
async function replayRefusalEventCase(){await support.fixture(async f=>{
  const events='.gsd/forge/events.jsonl',file=path.join(f.owner,events);
  const h=support.historical(f),prefix=h.originalBytes[events];
  const abandon=require('./forge-attempt-abandon'),refusal=require('./forge-replay-refusal');
  const classification=refusal.classifyReplayRefusal({version:refusal.REFUSAL_SET_VERSION,receipt:h.parent,
    inspection:{phase:h.parent.phase,receipt_sha256:roots.digest(h.parentBytes),receipt_checked:true,process_stopped:true,retained_output:true,valid_saved_response:false,incomplete_execution:false},
    replay:{attempted:true,refused:true,reason_code:'execution-protected-metadata',provider_called:false},
    facts:{identity_matches:true,claim_matches:true,pending_questions:[],authority_present:true,failure_class:'unknown'}});
  const adapter=abandon.createAbandonmentAdapter({attestWriter:()=>null,attestRoot:()=>null,revalidateAttribution:()=>null});
  const recorded=await abandon.recordRefusal({request:h.request,adapter,classification,emitEvents:true});
  assert.equal(recorded.owner_event,'appended',JSON.stringify(recorded));
  const canonical=fs.readFileSync(file).subarray(prefix.length),row=JSON.parse(canonical.toString('utf8'));
  const line=patch=>Buffer.from(JSON.stringify({...row,...patch})+'\n');
  const classify=kind=>challenge=>({challenge_sha256:roots.digest(challenge),changes:challenge.changes.map(row=>({...row,
    kind:row.path.includes('/questions')?'decision-record':row.path===events?kind:row.path.includes('/runs/')?'canonical-stop':row.path.includes('/leases/')?'same-unit-lease-clock':row.path==='.gsd/forge/auto-mode.json'?'canonical-stop':'operator-reviewed',reference:'synthetic replay refusal observation'}))});
  const approve=()=>{const opened=questions.openQuestions(activity.reconciliationDecision(h.request));
    questions.answer({cwd:f.owner,identity:opened.identity_sha256,answers:[{id:'owner-delta-approval',answer:'Autorizar (Recomendado)',source:'tool-answer'}]});return opened.identity_sha256;};
  const options=(decision,kind='replay-refusal-event')=>({request:h.request,hostRuntime:'codex',operatorDecision:decision,assertAuthority:()=>true,attestStoppedWriter:()=>true,
    readPendingQuestions:()=>[],originalBytes:h.originalBytes,attestChanges:classify(kind)});
  const attempt=(suffix,kind)=>{fs.writeFileSync(file,Buffer.concat([prefix,suffix]));return activity.createOwnerReconciliation(options(approve(),kind));};
  const cap=attempt(canonical);activity.withOwnerReconciliationRead(cap,h.request,()=>{});
  const journal=h.request.resultFile+'.abandon.jsonl',original=fs.readFileSync(journal);
  fs.unlinkSync(journal);
  assert.throws(()=>activity.assertOwnerReconciliationReady(cap,h.request),{code:'abandon-record-conflict'});
  assert.throws(()=>attempt(canonical),/append-invalid/);
  fs.writeFileSync(journal,original);
  assert.throws(()=>attempt(line({dispatch_id:'foreign-dispatch'})),/append-invalid/,'foreign dispatch refusal event');
  assert.throws(()=>attempt(line({reason_code:'replay-refusal-other'})),/append-invalid/,'other refusal reason');
  assert.throws(()=>attempt(Buffer.concat([line({}),Buffer.from('{"other":true}\n')])),/append-invalid/,'extra event row');
  assert.throws(()=>attempt(line({}),'hook-append'),/append-invalid/,'events are not a hook journal');
  fs.writeFileSync(file,Buffer.concat([prefix,line({})]));
  assert.throws(()=>activity.createOwnerReconciliation({...options(approve()),operatorDecision:undefined}),/operator-decision-required|change-kind-invalid|append-invalid/,'needs operator approval');
  fs.writeFileSync(file,prefix);support.unchanged(f,h);
  console.log('PASS replay-refusal-event admits only the canonical refusal line of this unit and dispatch under operator approval');
});}

async function assertReconciledReadyTransition() {
  await support.fixture(async f => {
    const h = support.historical(f);
    const { failure: ignoredFailure, ...parent } = h.parent;
    const executed = { ...parent, phase: 'executed', delivery_capture: { passed: true } };
    const write = value => put(h.parentFile, JSON.stringify(value, null, 2) + '\n');
    write(executed);
    const leases = require('./forge-unit-lease');
    const unit = 'execute-task/T01';
    const leaseFile = leases.leaseFile(f.owner, unit);
    const lease = leases.readLease(leaseFile).record;
    assert(leases.heartbeat(f.owner, unit, lease.owner_token, lease.generation, { ttlMs: 60000 }).ok);
    const recovery = activity.createOwnerReconciliation({
      ...support.repairOptions(h), originalBytes: h.originalBytes,
      attestChanges: challenge => ({
        challenge_sha256: roots.digest(challenge),
        changes: challenge.changes.map(row => ({ ...row, kind: 'same-unit-lease-clock', reference: 'synthetic clock renewal' })),
      }),
    });
    const ready = { ...executed, phase: 'ready', artifacts: [{ path: '.gsd/synthetic.md', content: 'fixture only' }] };
    assert.equal(activity.persistReconciledReady(h.request, h.parentFile, executed, ready, () => assert.fail('unscoped callback')), false);
    activity.withOwnerReconciliationRead(recovery, h.request, () => {
      assert.equal(activity.persistReconciledReady(h.request, h.parentFile, executed, ready,
        () => assert.fail('read-only reconciliation')), false);
    });
    await activity.withReconciliationHandoff(h.request, { ownerReconciliation: recovery }, async () => {
      assert.equal(activity.persistReconciledReady(h.request, h.parentFile + '.successor', executed, ready,
        () => assert.fail('different receipt channel')), false);
      assert.throws(() => activity.persistReconciledReady(h.request, h.parentFile, executed, { ...ready, dispatch_id: 'foreign' },
        () => assert.fail('foreign callback')), /ready-transition-invalid/);
      assert.equal(activity.persistReconciledReady(h.request, h.parentFile, executed, ready, () => write(ready)), true);
      execution.assertProtected(f.owner, h.parent.recovery_baseline.protected_owner);
      assert.deepEqual(JSON.parse(fs.readFileSync(h.parentFile, 'utf8')), ready);
    });
    console.log('PASS reconciled ready write recognizes only the exact verified receipt advancement');
  });
}

async function main(){
  await assertReconciledReadyTransition();
  await poolReapSuffixCases();await approvalLabelCases();await hookAppendBudgetCases();await classifiedHookBudgetCase();await replayRefusalEventCase();
  await fixture(async x=>{
    await nativeProfileForgeryNegatives(x);
    assert.throws(()=>activity.createOwnerReconciliation(x.options()),/root-append-answer-required/,'unanswered cannot authorize');
    const pending=fs.readFileSync(x.answerFile);
    questions.answer({cwd:x.f.owner,identity:x.opened.identity_sha256,answers:[{id:'code-root-append-approval',answer:'nao',source:'tool-answer'}]});
    assert.throws(()=>activity.createOwnerReconciliation(x.options()),/root-append-answer-required/,'negative answer');
    fs.writeFileSync(x.answerFile,pending);x.answer();
    const options=x.options();
    for(const attestOperatorAnswer of [undefined,()=>({observed:false}),()=>({observed:true,challenge_sha256:'f'.repeat(64),reference:'wrong'})])
      assert.throws(()=>activity.createOwnerReconciliation({...options,codeRootAppendApproval:{...options.codeRootAppendApproval,attestOperatorAnswer}}),/root-append-live-answer-required/);
    assert.throws(()=>activity.createOwnerReconciliation({...options,codeRootAppendApproval:{...options.codeRootAppendApproval,rootId:'beta'}}),/root-append/);
    assert.throws(()=>activity.createOwnerReconciliation({...options,codeRootAppendApproval:{...options.codeRootAppendApproval,originalBytes:Buffer.from('foreign')}}),/root-append/);
    const events=fs.readFileSync(x.file);
    const invalid=Buffer.from(x.appended);invalid[invalid.indexOf(Buffer.from('platform-unsupported'))]=0x80;
    fs.writeFileSync(x.file,Buffer.concat([x.prefix,invalid]));
    assert.throws(()=>activity.createOwnerReconciliation({...options,codeRootAppendApproval:{...options.codeRootAppendApproval,appendedBytes:invalid}}),/root-append-events-invalid/,'invalid UTF-8 is not silently replaced');fs.writeFileSync(x.file,events);
    fs.appendFileSync(x.file,'{"seventh":true}\n');
    assert.throws(()=>activity.createOwnerReconciliation(options),/root-append-bytes-invalid/);fs.writeFileSync(x.file,events);
    const other=path.join(x.f.a,'.gsd/unapproved.md');put(other,'foreign');
    assert.throws(()=>activity.createOwnerReconciliation(options),/root-append-protected-delta-invalid/);fs.unlinkSync(other);
    assert.throws(()=>activity.createOwnerReconciliation({...options,attestStoppedWriter:()=>false}),/authority-required/);
    const cap=activity.createOwnerReconciliation(options),snapshot=x.h.parent.recovery_baseline.protected_roots.find(row=>row.root_id==='alpha').snapshot;
    activity.withOwnerReconciliationRead(cap,x.h.request,()=>execution.assertProtected(x.f.a,snapshot));
    assert.throws(()=>activity.withOwnerReconciliationRead({},x.h.request,()=>{}),/capability-required/);
    const original=fs.readFileSync(x.originFile);fs.appendFileSync(x.originFile,' ');
    assert.throws(()=>activity.withOwnerReconciliationRead(cap,x.h.request,()=>{}),/root-append-answer-changed/);fs.writeFileSync(x.originFile,original);
    fs.appendFileSync(x.file,'{"later":true}\n');
    assert.throws(()=>activity.withOwnerReconciliationRead(cap,x.h.request,()=>{}),/root-append-root-changed/);fs.writeFileSync(x.file,events);
    const source=path.join(x.f.a,'same.txt'),sourceBytes=fs.readFileSync(source);fs.appendFileSync(source,'foreign');
    assert.throws(()=>activity.withOwnerReconciliationRead(cap,x.h.request,()=>{}),/root-changed/);fs.writeFileSync(source,sourceBytes);
    const held=runs.get(x.f.owner,'M001').write_claim;runs.update(x.f.owner,'M001',{write_claim:{...held,generation:'foreign'}});
    assert.throws(()=>activity.withOwnerReconciliationRead(cap,x.h.request,()=>{}),/authority-changed/);runs.update(x.f.owner,'M001',{write_claim:held});
    assert.throws(()=>activity.reconciliationDecision(x.h.request,options.operatorDecision,{validatedRootAppend:{carriers:[{relative:'.gsd/anything'}]}}),/root-append-capability-required/);
    assert(fs.readFileSync(x.file).equals(events));
    console.log('PASS root append: explicit live consent, exact bytes and all retained-root/CAS negatives');
  });
  await fixture(async x=>{
    const history=oldHistory(x),current=freshHistoryApproval(x,history);
    const cap=activity.createOwnerReconciliation(current);
    const repaired=require('./forge-sidecar-verification-repair').create(support.repairOptions(x.h,{ownerReconciliation:cap}));
    const bound=successor.bindOwnerReconciliation(repaired,x.h.request,cap);assert.equal(bound,repaired,'same genuine successor');
    assert.throws(()=>successor.bindOwnerReconciliation(repaired,x.h.request,{}),/reconciliation-mismatch/);
    const view=successor.read(bound,x.h.request);view.check();
    const retained=fs.readFileSync(x.file);fs.appendFileSync(x.file,'{"racing":true}\n');
    assert.throws(()=>view.check(),/root-append-root-changed/);fs.writeFileSync(x.file,retained);
    const xllm=require('./forge-xllm'),original=xllm.runExecute;let calls=0;
    xllm.runExecute=async()=>{calls++;throw Error('unexpected provider');};
    try{
      const result=await require('./forge-unit-sidecar').runUnitSidecar(x.h.request,{verificationSuccessor:bound,ownerReconciliation:cap});
      assert.equal(result.status,'done');assert.equal(calls,0);assert(fs.readFileSync(x.file).equals(retained));
      assert.equal(JSON.parse(fs.readFileSync(view.receiptFile)).verification_successor.provider_called,false);
      for(const[file,bytes]of history.pins)assert(fs.readFileSync(file).equals(bytes),'publication preserves both positive and negative historical answers and origins');
      assert(fs.readFileSync(x.h.parentFile).equals(x.h.parentBytes));assert(fs.readFileSync(x.h.parent.recovery_baseline.state_file).equals(x.h.stateBytes));
      console.log('PASS issue455 fresh current approval publishes retained result with exact historical positive/negative pairs as data, zero providers and original receipt/S0/event bytes');
      assert.throws(()=>view.check(),/capability-required/,'consumed reconciliation cannot be reused');
    }finally{xllm.runExecute=original;}
    console.log('PASS root append: same opaque approval reaches outside-context successor and actual zero-provider publication');
  });
  await historicalCarrierNegatives();
  await assertHostCoordinationReconciliation();
}
module.exports={main,assertReconciledReadyTransition,assertFixtureNativeCoordination,assertGenuineNativeActivityPhase,assertHostCoordinationReconciliation};if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1;});
