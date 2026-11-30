#!/usr/bin/env node
'use strict';
// Synthetic historical attempts only; real controller, lease and registry APIs.
const assert=require('assert/strict'),fs=require('fs');
const support=require('./forge-issues-434-436.test'),requestSupport=require('./forge-issues-429-432.test');
const activity=require('./forge-protected-owner-activity'),runs=require('./forge-runs'),roots=require('./forge-code-roots'),lease=require('./forge-unit-lease'),controller=require('./forge-unit-controller');
const questions=require('./forge-pending-questions');
function actor(host,id){if(host==='codex')process.env.CODEX_THREAD_ID=id;else Object.assign(process.env,{FORGE_CLAUDE_OWNER_SESSION_ID:id,FORGE_CLAUDE_OWNER_SOURCE:'claude-sessionstart-env-v1'});}
async function fixture(host,fn){return support.fixture(async f=>{
 const original=requestSupport.activityRequest;let h;
 try{requestSupport.activityRequest=(lab)=>original(lab,host);h=support.historical(f,{expired:true});}finally{requestSupport.activityRequest=original;}
 return fn(f,h);
});}
function transfer(f,h,host,id,extra={}){
 actor(host,id);const inspection=runs.inspectOwnerResume(f.owner,'M001',{hostRuntime:host,expectedSession:id});
 return activity.resumeAttemptOwner({request:h.request,hostRuntime:host,expectedSession:id,expectedRecordSha256:inspection.record_sha256,
  confirmOwnerStopped:true,confirmWorkspaceQuiescent:true,assertAuthority:()=>true,attestStoppedWriter:()=>true,readPendingQuestions:()=>[],...extra});
}
function frozen(f,h){return{receipt:fs.readFileSync(h.parentFile),state:fs.readFileSync(h.parent.recovery_baseline.state_file),lease:fs.readFileSync(lease.leaseFile(f.owner,'execute-task/T01')),begin:fs.readFileSync(controller.transactionFile(f.owner,'fixture-begin')),claim:roots.digest(runs.get(f.owner,'M001').write_claim)};}
function unchanged(f,h,b){support.unchanged(f,h);assert(fs.readFileSync(h.parentFile).equals(b.receipt));assert(fs.readFileSync(h.parent.recovery_baseline.state_file).equals(b.state));assert(fs.readFileSync(lease.leaseFile(f.owner,'execute-task/T01')).equals(b.lease));assert(fs.readFileSync(controller.transactionFile(f.owner,'fixture-begin')).equals(b.begin));assert.equal(roots.digest(runs.get(f.owner,'M001').write_claim),b.claim);}
// Synthetic retained attempts: no provider, scratch replay or existing recovery gate is replaced.
async function firstOwnerFixture(host,fn,{identity='token',linked=false}={}){return support.fixture(async f=>{
 const recovery=require('./forge-attempt-recovery'),side=require('./forge-unit-sidecar'),path=require('path');
 const originalRequest=requestSupport.activityRequest,originalBegin=controller.begin,originalCapture=side.captureMilestoneBaseline;let h,linkedOptions,token;
 try{
  controller.begin=(owner,input,options)=>{
   if(input.idempotency_key==='fixture-begin'){
    const record=runs.get(owner,'M001');token=identity==='token'?host+'-'+record.session_id:'fixture-loop';
    runs.update(owner,'M001',{owner_resume_history:[{kind:'stopped-owner-transfer',current_session_sha256:roots.digest(record.session_id),
      current_host_runtime:host,previous_owner_stopped_attested:true,workspace_quiescent_attested:true,mechanism:'trusted-caller-attestation-v1',
      boundary:{unit:'synthetic-completed-predecessor'}}]});
    input={...input,owner_token:token,...(identity==='session'?{session:record.session_id}:{})};
   }
   return originalBegin(owner,input,options);
  };
  requestSupport.activityRequest=lab=>{
   let request=originalRequest(lab,host);
   if(linked){
    const prior=path.join(f.dir,'linked-prior.receipt.json');fs.writeFileSync(prior,JSON.stringify({phase:'failed',
      recovery_identity_sha256:roots.digest(recovery.requestIdentity(request)),failure:{reason_code:'fixture-retained-linked',provider_called:false}}));
    const physical=[{root_id:'owner',path:f.owner},...request.execution_contract.code_roots.map(root=>({root_id:root.id,path:root.path}))];
    const original={...request};linkedOptions={ownerToken:token,prefsReader:()=>({ok:true,prefs:{workflow:{skip_discuss:true,skip_research:true}}}),
      processProbe:()=> 'stopped',inspectAttempt:()=>({receipt_path:prior,request:original,roots:physical,pending_questions:[]}),
      reconcileRoots:({root})=>({root_id:root.root_id,process_stopped:true,reconciled:true}),
      captureEntryBaseline:()=>({sha256:'a'.repeat(64),roots:physical}),questionStateAdapter:()=>({answers:[]}),
      entryAuthority:recovery.createAuthority(reference=>({reference,status:'resolved',answer:'authorize',resolved_at:new Date().toISOString()}))};
    const begin=controller.lookupRecord(f.owner,'transaction','fixture-begin');
    const consumed=controller.consumeFailure(f.owner,{milestone:'M001',unit:begin.unit,begin_key:begin.idempotency_key,owner_token:token,host_runtime:host,slice:'S01'},linkedOptions);
    const entered=controller.reenter(f.owner,{milestone:'M001',unit:begin.unit,owner_token:token,host_runtime:host,
      entry:{entry_id:'first-active-original-owner',failure_key:consumed.failure_key,failure_checksum:consumed.failure_checksum,authorization_ref:'conversation:first-active-linked'}},linkedOptions);
    request={...request,claim:runs.get(f.owner,'M001').write_claim,linked_begin_key:entered.transaction.idempotency_key};
    request=recovery.bindLinkedRequest(request,linkedOptions);
   }
   return request;
  };
  side.captureMilestoneBaseline=(request,receipt,options={})=>originalCapture(request,receipt,{...options,...(linkedOptions?{linkedEntryOptions:linkedOptions}:{})});
  h=support.historical(f,{expired:true});
 }finally{requestSupport.activityRequest=originalRequest;controller.begin=originalBegin;side.captureMilestoneBaseline=originalCapture;}
 return fn(f,h,{linkedOptions,token});
});}
async function firstActiveOriginalOwner(host){return firstOwnerFixture(host,(f,h)=>{
 const before=frozen(f,h),runFile=runs.runFile(f.owner,'M001'),savedRun=fs.readFileSync(runFile),leaseFile=lease.leaseFile(f.owner,'execute-task/T01'),savedLease=fs.readFileSync(leaseFile);
 const originalSession=runs.get(f.owner,'M001').session_id;
 assert.throws(()=>transfer(f,h,host,originalSession),/resume-scope-invalid/);
 for(const extra of [{assertAuthority:()=>false},{attestStoppedWriter:()=>false},{readPendingQuestions:()=>[{status:'pending'}]},{confirmOwnerStopped:false}]){
  assert.throws(()=>transfer(f,h,host,'new-first-owner',extra),/authority-required|pending-questions|attestation-required/);assert(fs.readFileSync(runFile).equals(savedRun));
 }
 const held=JSON.parse(savedLease);fs.writeFileSync(leaseFile,JSON.stringify({...held,session:'unrelated-session'}));
 assert.throws(()=>transfer(f,h,host,'new-first-owner'),/resume-scope-invalid/);fs.writeFileSync(leaseFile,savedLease);
 assert.equal(transfer(f,h,host,'new-first-owner').status,'transferred');unchanged(f,h,before);
 assert.equal(runs.get(f.owner,'M001').session_id,'new-first-owner');
});}
async function firstActiveSessionOwner(host){return firstOwnerFixture(host,(f,h)=>{
 const before=frozen(f,h);assert.equal(transfer(f,h,host,'new-session-bound-owner').status,'transferred');unchanged(f,h,before);
},{identity:'session'});}
async function firstActiveLinkedBinding(host){return firstOwnerFixture(host,(f,h,live)=>{
 const recovery=require('./forge-attempt-recovery'),beginKey=h.request.linked_begin_key;
 const unchangedFiles=[h.parentFile,h.parent.recovery_baseline.state_file,lease.leaseFile(f.owner,'execute-task/T01'),controller.transactionFile(f.owner,beginKey)];
 const bytes=unchangedFiles.map(file=>fs.readFileSync(file)),claimBefore=roots.digest(runs.get(f.owner,'M001').write_claim);
 const {linkedEntryBinding:oldHandle,...plain}=h.request,saved=JSON.parse(JSON.stringify(plain));actor(host,'linked-new-owner');
 const entryOptions={...live.linkedOptions,entryAuthority:recovery.createAuthority(reference=>{
  assert.equal(runs.observeHostSession(host,'linked-new-owner')?.sessionId,'linked-new-owner');
  return{reference,status:'resolved',answer:'authorize',resolved_at:new Date().toISOString()};})};
 const incoming=recovery.bindLinkedRequest(JSON.parse(JSON.stringify(saved)),entryOptions);
 assert.notStrictEqual(incoming.linkedEntryBinding,oldHandle,'session B has no cached original handle');
 const moved=transfer(f,{...h,request:incoming},host,'linked-new-owner');assert.equal(moved.status,'transferred');
 const bound=recovery.bindLinkedRequest(JSON.parse(JSON.stringify(saved)),entryOptions);
 assert.notStrictEqual(bound.linkedEntryBinding,incoming.linkedEntryBinding,'post-transfer binding is freshly validated');
 assert.throws(()=>recovery.bindLinkedRequest({...bound,linkedEntryBinding:{}},entryOptions),/binding-required/);
 assert.equal(controller.validateLinkedEntry(f.owner,beginKey,entryOptions).begin_key,beginKey);
 assert.equal(moved.scope.begin_key,beginKey);assert.equal(moved.scope.unit,'execute-task/T01');
 const options={request:bound,hostRuntime:host,ownerTransfer:moved.ownerTransfer,assertAuthority:()=>true,attestStoppedWriter:()=>true,
  readPendingQuestions:()=>[],originalBytes:h.originalBytes,
  attestChanges:challenge=>({challenge_sha256:roots.digest(challenge),changes:challenge.changes.map(row=>({...row,
   kind:row.path.includes('/runs/')?'canonical-owner-transfer':row.path.includes('/leases/')?'same-unit-lease-clock':'canonical-stop',reference:'synthetic exact scoped transfer'}))})};
 assert(activity.createOwnerReconciliation(options),'fresh transfer handle composes with the existing owner reconciliation');
 assert.throws(()=>activity.createOwnerReconciliation({...options,ownerTransfer:JSON.parse(JSON.stringify(moved.ownerTransfer))}),/transfer-proof-required/);
 unchangedFiles.forEach((file,index)=>assert(fs.readFileSync(file).equals(bytes[index])));assert.equal(roots.digest(runs.get(f.owner,'M001').write_claim),claimBefore);
 assert.equal(runs.get(f.owner,'M001').session_id,'linked-new-owner');
 // Existing #510 scratch/replay and canonical completion suites remain the downstream proof;
 // this regression claims only new-session transfer, fresh linked identity and immutable custody.
},{linked:true});}

let passed=0,failed=0;
async function test(name,fn){try{await fn();passed++;console.log('PASS '+name);}catch(e){failed++;console.error('FAIL '+name+'\n'+e.stack);}}
async function main(){for(const host of ['codex','claude']){
 await test(host+' first active original begin owner transfers with fresh authority',()=>firstActiveOriginalOwner(host));
 await test(host+' opaque original token binds through the explicit lease session',()=>firstActiveSessionOwner(host));
 await test(host+' first active linked owner binds fresh serialized requests and preserves original custody',()=>firstActiveLinkedBinding(host));
 await test(host+' repeated stopped-owner transfers preserve original open attempt',()=>fixture(host,(f,h)=>{
  runs.update(f.owner,'M001',{active:false});const before=frozen(f,h);
  for(const id of ['second-owner','third-owner','fourth-owner']){
   assert.equal(transfer(f,h,host,id).status,'transferred');const record=runs.get(f.owner,'M001');
   assert.equal(record.active,true);assert.equal(record.session_id,id);assert.equal(record.owner_resume_history.at(-1).kind,'stopped-owner-transfer');unchanged(f,h,before);
  }
  assert.equal(runs.get(f.owner,'M001').owner_resume_history.length,3);
 }));
 await test(host+' prior exact delta approval composes with latest transfer through verified replay/completion',()=>fixture(host,async(f,h)=>{
  runs.update(f.owner,'M001',{active:false});transfer(f,h,host,'second-owner');
  const decision=activity.reconciliationDecision(h.request),opened=questions.openQuestions(decision);
  questions.answer({cwd:f.owner,identity:opened.identity_sha256,answers:[{id:'owner-delta-approval',answer:'aprovar',source:'user-text'}]});
  const approved=activity.reconciliationDecision(h.request,opened.identity_sha256);
  assert.equal(approved.delta_sha256,decision.delta_sha256,'approval must match its own exact unchanged pre-transfer delta');
  const priorCarriers=new Map(['.gsd/forge/runs/M001.json','.gsd/forge/auto-mode.json'].map(p=>[p,fs.readFileSync(require('path').join(f.owner,p))]));
  const resumed=transfer(f,h,host,'third-owner'),before=frozen(f,h);
  const currentView=activity.reconciliationDecision(h.request,opened.identity_sha256);
  const projected=currentView.changes.map(row=>priorCarriers.has(row.path)?{...row,after:require('crypto').createHash('sha256').update(priorCarriers.get(row.path)).digest('hex')}:row).filter(row=>row.before!==row.after);
  assert.deepEqual(projected,approved.changes,'only the new canonical run transfer may change the approved delta');
  const options={request:h.request,hostRuntime:host,operatorDecision:opened.identity_sha256,ownerTransfer:resumed.ownerTransfer,
   assertAuthority:()=>true,attestStoppedWriter:()=>true,readPendingQuestions:()=>[],originalBytes:h.originalBytes,
   attestChanges:challenge=>({challenge_sha256:roots.digest(challenge),changes:challenge.changes.map(row=>({...row,
    kind:row.path.includes('/questions')?'decision-record':row.path.includes('/runs/')?'canonical-owner-transfer':row.path.includes('/leases/')?'same-unit-lease-clock':'canonical-stop',reference:'synthetic actual API observation'}))})};
  assert(activity.createOwnerReconciliation(options),'approved previous delta plus actual new handle reconciles');
  assert.throws(()=>activity.createOwnerReconciliation({...options,ownerTransfer:{}}),/operator-decision-required|transfer-proof-required/);
  const note=require('path').join(f.owner,'.gsd/HANDOFF-new.md');fs.writeFileSync(note,'new unapproved metadata\n');
  assert.throws(()=>activity.createOwnerReconciliation(options),/operator-decision-required/);fs.unlinkSync(note);
  unchanged(f,h,before);
  const reconciliation=activity.createOwnerReconciliation(options),repair=require('./forge-sidecar-verification-repair');
  const cap=repair.create(support.repairOptions(h,{ownerReconciliation:reconciliation})),xllm=require('./forge-xllm'),original=xllm.runExecute;
  let calls=0;xllm.runExecute=async()=>{calls++;throw Error('unexpected provider');};
  try{
   const result=await require('./forge-unit-sidecar').runUnitSidecar(h.request,{verificationSuccessor:cap,ownerReconciliation:reconciliation});
   assert.equal(result.status,'done');assert.equal(calls,0);support.unchanged(f,h);
   const delivery=require('./forge-milestone-time-clock').readCurrentTaskDelivery({cwd:f.owner,milestone:'M001',slice:'S01',task:'T01',begunAt:0,completedAt:Date.now()+1000});
   assert.equal(delivery.status,'proven',JSON.stringify(delivery));
   const begin=controller.lookupRecord(f.owner,'transaction','fixture-begin');
   const completed=require('./forge-orchestrate').run('complete',{cwd:f.owner,milestone:'M001',unit:'execute-task/T01',begin_key:'fixture-begin',host_runtime:host,owner_token:'fixture-loop',generation:begin.generation,result:{status:'done',summary:'synthetic repeated-transfer recovery'}});
   assert.equal(completed.outcome,'completed',JSON.stringify(completed));
  }finally{xllm.runExecute=original;}
 }));
 await test(host+' history never substitutes for live authority or exact original scope',()=>fixture(host,(f,h)=>{
  assert.throws(()=>transfer(f,h,host,'unrelated-active'),/resume-scope-invalid/,'first active owner is not a repeated transfer');
  runs.update(f.owner,'M001',{active:false});transfer(f,h,host,'second-owner');const before=frozen(f,h),file=runs.runFile(f.owner,'M001'),saved=fs.readFileSync(file);
  const mutations=[r=>{delete r.owner_resume_history;},r=>{r.owner_resume_history.at(-1).kind='same-owner-reactivation';},
   r=>{r.owner_resume_history.at(-1).current_session_sha256='f'.repeat(64);},r=>{delete r.owner_resume_history.at(-1).boundary;},
   r=>{r.owner_resume_history.at(-1).boundary.attempt_recovery=[];},r=>{r.owner_resume_history.at(-1).boundary.attempt_recovery.unit='execute-task/T99';},
   r=>{r.owner_resume_history.at(-1).boundary.attempt_recovery.request_sha256='a'.repeat(64);},
   r=>{r.owner_resume_history.at(-1).boundary.attempt_recovery.parent_receipt_sha256='b'.repeat(64);},
   r=>{r.owner_resume_history.at(-1).boundary.attempt_recovery.repair_generation='foreign';},r=>{r.worker='still-running';}];
  for(const mutate of mutations){const value=JSON.parse(saved);mutate(value);fs.writeFileSync(file,JSON.stringify(value));assert.throws(()=>transfer(f,h,host,'third-owner'),/resume-scope-invalid/);fs.writeFileSync(file,saved);}
  for(const extra of [{assertAuthority:()=>false},{attestStoppedWriter:()=>false},{readPendingQuestions:()=>[{id:'pending',status:'pending'}]},
   {confirmOwnerStopped:false},{confirmWorkspaceQuiescent:false},{expectedRecordSha256:'c'.repeat(64)}]){
   assert.throws(()=>transfer(f,h,host,'third-owner',extra),/authority-required|pending-questions|attestation-required|snapshot-changed/);assert(fs.readFileSync(file).equals(saved));
  }
  assert.throws(()=>transfer(f,h,host,'second-owner'),/resume-scope-invalid/,'same active session uses ordinary reconciliation');
  unchanged(f,h,before);
 }));
 }console.log(passed+' passed, '+failed+' failed; no providers or real operator project');if(failed)process.exitCode=1;}
module.exports={main,firstActiveOriginalOwner,firstActiveSessionOwner,firstActiveLinkedBinding};
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
