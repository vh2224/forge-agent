'use strict';
// Genuine canonical owner family plus explicitly labeled private DATA call-count checks; DATA grants no LIVE capability.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const PORTUGUESE_SECURITY_SCOPE='Obrigar criptografia para a assinatura e bloquear a confirmação quando indisponível.';
function createOwnerFixture({root=null,legacy=false,workflow='M901',mode='step',securityScope=false,primaryVcs='git'}={}){
 if(root){root=fs.realpathSync.native(root);for(const key of ['HOME','USERPROFILE','CODEX_HOME','CLAUDE_CONFIG_DIR']){const rel=path.relative(root,path.resolve(process.env[key]||''));if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('fixture homes must be isolated before Forge imports');}}
 const controller=require('./forge-unit-controller'),runs=require('./forge-runs'),claims=require('./forge-write-claim'),lab=require('./forge-code-roots.test');
 const put=(file,text)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof text==='string'?text:JSON.stringify(text));};
 let f;
 if(!root)f=lab.fixture(primaryVcs);else{
 const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(root,'owner-fixture-'))),mark=crypto.randomBytes(16).toString('hex');fs.writeFileSync(path.join(dir,'OWNED'),mark);
 const owner=path.join(dir,'owner');fs.mkdirSync(owner);const a=lab.checkout(path.join(dir,'alpha'),primaryVcs),b=lab.checkout(path.join(dir,'beta'));
 const contract=require('./forge-code-roots').validateContract({schema_version:2,owner,primary_root_id:'alpha',code_roots:[{id:'alpha',path:a},{id:'beta',path:b}]});
 f={dir,owner,a,b,contract,cleanup(){assert.equal(path.dirname(fs.realpathSync.native(dir)),root);assert(!fs.lstatSync(dir).isSymbolicLink());assert.equal(fs.readFileSync(path.join(dir,'OWNED'),'utf8'),mark);fs.rmSync(dir,{recursive:true,force:true});}};
 }
 const milestone='M901',slice='S01',task='T01',base=path.join(f.owner,'.gsd/milestones',milestone,'slices',slice),planFile=path.join(base,'tasks',task,task+'-PLAN.md');
 let plan=lab.plan(f.contract).replace('id: T-roots','id: T01').replace('effort: medium','effort: high').replace('must_haves:',"verify:\n  - node check.cjs\nmust_haves:");
 if(securityScope)plan=plan.replace('id: T01\n','id: T01\ndomain: security\n')+'\n'+PORTUGUESE_SECURITY_SCOPE+'\n';
 put(planFile,plan);put(planFile.replace('-PLAN.md','-PLAN-GATE.md'),'status: approved\nplan_sha256: '+crypto.createHash('sha256').update(plan).digest('hex')+'\n');
 const securityFile=planFile.replace('-PLAN.md','-SECURITY.md'),securitySpec=fs.readFileSync(path.join(__dirname,'../shared/forge-dispatch.md'),'utf8'),
   securityScan=require('./forge-native-host-request').scanSecurityPlan(plan,securitySpec);
 let securitySha256=null;
 if(securityScan.required){
  const skill=fs.readFileSync(path.join(__dirname,'../skills/forge-security/SKILL.md'),'utf8'),
    templates=[...skill.matchAll(/```markdown\r?\n(# Security Checklist \u2014 [\s\S]*?)\r?\n```/g)].map(match=>match[1]);
  assert.equal(templates.length,2,'both canonical security checklist templates remain available');
  const checklist=templates[0].replaceAll('{T## or S##}',task).replaceAll('{T##}',task).replaceAll('{title}','Native fixture');
  put(securityFile,checklist);securitySha256=crypto.createHash('sha256').update(checklist).digest('hex');
 }
 put(path.join(base,slice+'-PLAN.md'),'# Slice\n- [ ] **T01** — fixture\n');put(path.join(base,slice+'-CONTEXT.md'),'# Context\n## Decisions\nPreserve exact claimed files.\n');
 put(path.join(f.owner,'.gsd/milestones',milestone,milestone+'-ROADMAP.md'),'# Roadmap\n- [ ] **S01: Native** '+String.fromCharCode(96)+'depends:[]'+String.fromCharCode(96)+'\n');
 put(path.join(f.owner,'.gsd/forge-prefs.jsonc'),{tier_models:{standard:['claude-sonnet-5-5']},effort:{'execute-task':'high'},auto_commit:false});
 for(const root of f.contract.code_roots)put(path.join(root.path,'check.cjs'),"require('assert').equal(require('fs').readFileSync('same.txt','utf8'),'after\\n');console.log('PASS native463 claimed root content');\n");
 runs.add(f.owner,{id:milestone,kind:'milestone',host_runtime:'claude',session_id:'fixture-native463'});
 claims.recordClaim(f.owner,milestone,{schema_version:2,source:'plan-writes',unit:'execute-task/T01',execution_contract:f.contract,paths:f.contract.code_roots.map(r=>({root_id:r.id,path:'same.txt'}))});
 require('./forge-state').write(f.owner,{milestone,phase:'idle',active_slice:slice,active_task:'—',auto_mode:'on'});
 const key='native463-original-begin';controller.beginSerial(f.owner,{milestone,unit:'execute-task/T01',slice,host_runtime:'claude',owner_token:'fixture-native463-owner',session:'fixture-native463',idempotency_key:key,ttl_ms:300000},legacy?{}:{workflow:{mode,workflow_id:workflow,remaining_steps:12}});
 const begin=controller.lookupRecord(f.owner,'transaction',key),input={schema_version:1,owner:f.owner,run_id:milestone,milestone_id:milestone,slice_id:slice,task_id:task,begin_key:key,expected_begin_sha256:controller.recordChecksum(begin),workflow_id:null,dispatch_id:null,verification_bindings:[
 {root_id:'alpha',criterion:{kind:'truth',index:0},aspect:'default',coverage:'behavioral',source:{kind:'verification',check_index:0}},
 {root_id:'beta',criterion:{kind:'truth',index:0},aspect:'default',coverage:'behavioral',source:{kind:'verification',check_index:0}},
 {root_id:'alpha',criterion:{kind:'artifact',index:0},aspect:'declared-property',coverage:'structural',source:{kind:'verification',check_index:0}},
 {root_id:'beta',criterion:{kind:'artifact',index:1},aspect:'declared-property',coverage:'structural',source:{kind:'verification',check_index:0}}]};
 return{...f,milestone,workflow,base,planFile,input,begin,key,securityFile,securityScan,securitySha256};
}
module.exports={createOwnerFixture};
function assertOwnedChannelSingleRefreshData(){
 const Module=require('node:module'),root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-native-channel-refresh-'))),marker=crypto.randomBytes(16).toString('hex');fs.writeFileSync(path.join(root,'OWNED'),marker);
 const contextFile=path.join(root,'owner-context.md'),renderFile=path.join(root,'render.md'),text='TEST DATA context',render='TEST DATA render';fs.writeFileSync(contextFile,text);fs.writeFileSync(renderFile,render);
 const bridgeFile=require.resolve('./forge-native-host-bridge'),requestFile=require.resolve('./forge-native-host-request'),bridgeRaw=fs.readFileSync(bridgeFile,'utf8'),requestRaw=fs.readFileSync(requestFile,'utf8'),hash=b=>crypto.createHash('sha256').update(b).digest('hex');
 const bridgeCopy=new Module(bridgeFile+'#single-refresh-data',module);bridgeCopy.filename=bridgeFile;bridgeCopy.paths=Module._nodeModulePaths(path.dirname(bridgeFile));bridgeCopy._compile(bridgeRaw+'\nmodule.exports.__refreshData=(channel,row,read)=>{channels.set(channel,row);currentChannel=read;};\n',bridgeFile);
 const copy=new Module(requestFile+'#single-refresh-data',module);copy.filename=requestFile;copy.paths=Module._nodeModulePaths(path.dirname(requestFile));const originalRequire=copy.require.bind(copy);copy.require=id=>id==='./forge-native-host-bridge'?bridgeCopy.exports:originalRequire(id);
 copy._compile(requestRaw+'\nmodule.exports.__refreshData=(v)=>{inspect=()=>{v.inspect();return{facts:{...v.facts},stamp:digest(v.facts)};};contexts.set(v.context,{input:{},initial:{facts:{...v.facts},stamp:digest(v.facts)}});requests.set(v.handle,{context:v.context,request:v.request,sha256:digest(v.request),context_sha256:hash(v.text),renderSources:[{file:v.renderFile,sha256:hash(v.render)}],channel:v.channel});};\n',requestFile);
 const context={},handle={},channel={},facts={generation:1},request={resultFile:path.join(root,'native-result'),contextFile,dispatchId:'TEST-DATA'},events=[];let channelError=null;
 const refresh=row=>{assert.strictEqual(row,channelRow);events.push('owner-channel');if(channelError)throw channelError;};
 const channelRow={attempt:'TEST-attempt',dispatch:request.dispatchId,directory:root,context,admissionAPI:Object.freeze({assertCurrent:()=>refresh(channelRow),writeImmutable:()=>{throw Error('DATA writer must remain unused');}})};
 bridgeCopy.exports.__refreshData(channel,channelRow,refresh);copy.exports.__refreshData({context,handle,channel,facts,request,text,renderFile,render,inspect(){events.push('owner-request');}});
 const read=()=>copy.exports.readExecutionRequest(handle);
 try{
  const projected=bridgeCopy.exports.assertOwnedChannel(channel,context);assert(Object.isFrozen(projected));assert(Object.isFrozen(projected.admission));for(const obj of [projected,projected.admission])for(const d of Object.values(Object.getOwnPropertyDescriptors(obj)))assert(Object.hasOwn(d,'value'),'canonical return contains only frozen own data, not getters');events.length=0;
  assert.deepEqual(read(),request);assert.deepEqual(events,['owner-request','owner-channel'],'request owner validation plus exactly one actual owned-channel refresh');read();assert.deepEqual(events,['owner-request','owner-channel','owner-request','owner-channel'],'each new request revalidates; no cache or retained frame');
  events.length=0;facts.generation=2;assert.throws(read,e=>e.code==='native-host-owner-authority-changed');assert.deepEqual(events,['owner-request'],'between-call owner drift refuses before channel');facts.generation=1;
  events.length=0;channelError=new Error('TEST-current-channel-drift');assert.throws(read,e=>e===channelError);assert.deepEqual(events,['owner-request','owner-channel']);channelError=null;
  events.length=0;assert.throws(()=>copy.exports.assertExecutionRequest(handle,{context:{}}),e=>e.code==='native-host-request-handle-foreign');assert.deepEqual(events,[]);
  assert.throws(()=>copy.exports.readExecutionRequest({}),e=>e.code==='native-host-request-handle-required');assert.throws(()=>bridgeCopy.exports.assertOwnedChannel(channel,{}),e=>e.code==='native-host-owned-channel-required');
  fs.writeFileSync(contextFile,'changed');assert.throws(read,e=>e.code==='native-host-request-source-changed');fs.writeFileSync(contextFile,text);
  fs.writeFileSync(renderFile,'changed');assert.throws(read,e=>e.code==='native-host-render-source-changed');fs.writeFileSync(renderFile,render);
  request.extra=true;assert.throws(read,e=>e.code==='native-host-request-changed');delete request.extra;assert.deepEqual(read(),request);
  assert.equal(hash(fs.readFileSync(bridgeFile)),hash(bridgeRaw));assert.equal(hash(fs.readFileSync(requestFile)),hash(requestRaw));console.log('PASS single owned-channel refresh DATA: exact owner counts, fresh calls, owner/channel/request/source/render/foreign guards; no LIVE authority');
 }finally{assert.equal(fs.readFileSync(path.join(root,'OWNED'),'utf8'),marker);assert(!fs.lstatSync(root).isSymbolicLink());assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});}
}

function assertSynchronousReadPrelude(){
 assertOwnedChannelSingleRefreshData();
 const Module=require('node:module'),saved={...process.env},root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-native-prelude-'))),marker=crypto.randomBytes(16).toString('hex');
 fs.writeFileSync(path.join(root,'OWNED'),marker);
 for(const key of ['HOME','USERPROFILE','CODEX_HOME','CLAUDE_CONFIG_DIR','FORGE_HOME']){process.env[key]=path.join(root,key.toLowerCase());fs.mkdirSync(process.env[key]);}
 const owner=path.join(root,'owner'),spool=path.join(root,'spool');fs.mkdirSync(owner);fs.mkdirSync(path.join(owner,'.gsd'));fs.mkdirSync(spool);
 const contextFile=path.join(spool,'context.md'),text='TEST ONLY: no live authority';fs.writeFileSync(contextFile,text);
 const filename=require.resolve('./forge-native-host-request'),raw=fs.readFileSync(filename,'utf8'),hash=x=>crypto.createHash('sha256').update(x).digest('hex'),copy=new Module(filename+'#prelude-data',module);copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 const context={},handle={},profile={},badProfile={},request={contextFile,resultFile:path.join(spool,'result'),dispatchId:'TEST-ONLY',verification:{bindings:[1]}},state={generation:1},calls={inspect:0,profile:0,builder:0,sidecar:0,snapshots:0,activityFresh:0};let action=null,active=false;
 const initial={owner,actor:{sessionId:'TEST-ONLY'},gates:{plan:'approved'},claim_generation:1};let api;
 const actualRequire=copy.require.bind(copy);let ownerCheckEligible=true,ownerCheckRequest;
 const realExecution=actualRequire('./forge-task-execution'),fakeActivity={nativeOwnerCheckEligible(root,r){ownerCheckRequest=r;return ownerCheckEligible&&root===owner&&JSON.stringify(r)===JSON.stringify(request);},expectedProtectedOwner(root,before){assert.equal(root,owner);calls.activityFresh++;fakeProfile.assertActivityAdmission(profile,ownerCheckRequest);return{...before};}};
 const fakeProfile={
  assertSynchronousReadBinding(p,c,h){assert.equal(p,profile);assert.equal(c,context);assert.equal(h,handle);return true;},
  invocationOptions(p,h){calls.profile++;assert(api.synchronousReadPreludeActive(h,p));for(let i=0;i<8;i++)assert.equal(api.assertOwnerContext(context).claim_generation,1);if(action)action();return{nativeHostIntent:p,nativeHostRequest:request};},
  assertCapabilityAdmission(){assert.equal(api.assertOwnerContext(context).claim_generation,1);return{};},
  assertActivityAdmission(p,r){assert.equal(p,profile);assert.deepEqual(r,request);assert.notEqual(r,request);assert(api.synchronousReadPreludeActive(handle,p));for(let i=0;i<8;i++)api.assertOwnerContext(context);if(action)return action();return{test_only:true};}
 };
 copy.require=id=>{
  if(id==='./forge-native-host-profile')return fakeProfile;
  if(id==='./forge-protected-owner-activity')return fakeActivity;
  if(id==='./forge-task-execution')return{...realExecution,protectedSnapshot(root){calls.snapshots++;return realExecution.protectedSnapshot(root);}};
  if(id==='./forge-native-invocation')return{buildNativeInvocation(){calls.builder++;api.assertOwnerContext(context);return{ok:true};}};
  if(id==='./forge-unit-sidecar')return{validateRecoveryRequest(){calls.sidecar++;api.assertOwnerContext(context);return{supported:true};}};
  return actualRequire(id);
 };
 copy._compile(raw+String.raw`
 module.exports.__preludeTest={seed(v){
  inspect=()=>{v.inspect();return{facts:{...v.initial,claim_generation:v.state.generation},stamp:digest({...v.initial,claim_generation:v.state.generation})};};
  contexts.set(v.context,{input:{},initial:{facts:v.initial,stamp:digest(v.initial)},request:v.handle});
  requests.set(v.handle,{context:v.context,request:v.request,sha256:digest(v.request),context_sha256:hash(v.text),renderSources:[],channel:{}});
  channelState=()=>({result_file:v.request.resultFile,context_file:v.request.contextFile,dispatch_id:v.request.dispatchId,admission:{}});
 },clear(){return [...[]];}};
 `,filename);api=copy.exports;
 api.__preludeTest.seed({context,handle,request,initial,state,text,inspect(){calls.inspect++;}});
 const windows=actualRequire('./forge-owner-transport-window');
 const run=()=>api.runSynchronousReadPrelude(handle,profile,'execute-owner-preflight');
 const refusal=(code,fn)=>assert.throws(fn,e=>e.code===code);
 try{
  const start=calls.inspect,value=run();assert.deepEqual(value.request,request);assert.equal(calls.inspect-start,2,'many internal inspections borrow only inside the closed fenced operation');assert.equal(calls.builder,1);assert.equal(calls.sidecar,1);
  assert.equal(api.synchronousReadPreludeActive(handle,profile),false);assert.equal(windows.currentPublicationGuard(owner,true),undefined);
  const outside=calls.inspect;api.assertOwnerContext(context);api.assertOwnerContext(context);assert.equal(calls.inspect-outside,2,'no reuse survives EXIT');
  const second=calls.inspect;run();assert.equal(calls.inspect-second,2,'next boundary must revalidate ENTRY and EXIT');
  assert.deepEqual(api.runSynchronousReadPrelude(handle,profile,'activity-admission',request),{test_only:true});
  refusal('native-host-request-handle-required',()=>api.runSynchronousReadPrelude({},profile,'execute-owner-preflight'));
  assert.throws(()=>api.runSynchronousReadPrelude(handle,badProfile,'execute-owner-preflight'));
  refusal('native-host-read-prelude-operation',()=>api.runSynchronousReadPrelude(handle,profile,()=>{}));
  refusal('native-host-read-prelude-operation',()=>api.runSynchronousReadPrelude(handle,profile,'execute-owner-preflight',request));
  let getterCalls=0,insideCallbacks=0;const getterBindings=[1];Object.defineProperty(getterBindings,'0',{enumerable:true,get(){getterCalls++;if(api.synchronousReadPreludeActive(handle,profile))insideCallbacks++;return 1;}});
  const getterRequest={...request,verification:{bindings:getterBindings}};assert.deepEqual(api.runSynchronousReadPrelude(handle,profile,'activity-admission',getterRequest),{test_only:true});assert.equal(getterCalls,1);assert.equal(insideCallbacks,0,'getter executes only before the fenced frame exists');
  let mapCalls=0;const ownMap=[1];ownMap.map=()=>{mapCalls++;if(api.synchronousReadPreludeActive(handle,profile))insideCallbacks++;return[1];};assert.throws(()=>api.runSynchronousReadPrelude(handle,profile,'activity-admission',{...request,verification:{bindings:ownMap}}),e=>e.name==='DataCloneError');assert.equal(mapCalls,0);
  const proxyRequest=new Proxy(request,{ownKeys(){if(api.synchronousReadPreludeActive(handle,profile))insideCallbacks++;return Reflect.ownKeys(request);}});assert.throws(()=>api.runSynchronousReadPrelude(handle,profile,'activity-admission',proxyRequest),e=>e.name==='DataCloneError');assert.equal(insideCallbacks,0);assert.equal(api.synchronousReadPreludeActive(handle,profile),false);
  const sentinel=new Error('TEST_BODY_SENTINEL');action=()=>{throw sentinel;};assert.throws(run,e=>e===sentinel);action=null;assert.equal(api.synchronousReadPreludeActive(handle,profile),false);
  action=()=>api.runSynchronousReadPrelude(handle,profile,'execute-owner-preflight');refusal('native-host-read-prelude-nested',run);action=null;
  action=()=>({then(){}});refusal('native-host-read-prelude-sync-required',()=>api.runSynchronousReadPrelude(handle,profile,'activity-admission',request));action=null;
  action=()=>{state.generation++;};refusal('native-host-owner-authority-changed',run);state.generation=1;action=null;assert.equal(api.synchronousReadPreludeActive(handle,profile),false);
  const target=path.join(owner,'.gsd','TEST-ONLY-TAMPER');action=()=>fs.writeFileSync(target,'intrusion');refusal('native-host-read-prelude-owner-changed',run);action=null;fs.unlinkSync(target);
  assert.equal(api.synchronousReadPreludeActive(handle,profile),false);assert.equal(windows.currentPublicationGuard(owner,true),undefined);run();
  assert.equal(hash(fs.readFileSync(filename)),hash(raw),'test private module leaves Source unchanged');
  // Closed owner-check DATA uses the real fence/snapshot producer. No LIVE profile is minted.
  const baseline=actualRequire('./forge-task-execution').protectedSnapshot(owner),ownerCheck=(before=baseline)=>api.runSynchronousReadPrelude(handle,profile,'activity-owner-check',{request,baseline:before});
  const checkStart=calls.snapshots;assert.equal(ownerCheck(),true);assert.equal(calls.snapshots-checkStart,2,'covered comparison needs only complete ENTRY/EXIT snapshots');
  assert.equal(api.synchronousReadPreludeActive(handle,profile),false);
  const freshCount=calls.activityFresh,secondSnapshotStart=calls.snapshots;ownerCheck();assert(calls.activityFresh>freshCount,'next call fully revalidates again');assert.equal(calls.snapshots-secondSnapshotStart,2,'second call recaptures both complete snapshots');
  refusal('execution-protected-metadata',()=>ownerCheck({...baseline,extra:undefined}));
  refusal('execution-protected-metadata',()=>ownerCheck({...baseline,extra:'a'.repeat(64)}));
  ownerCheckEligible=false;refusal('native-host-owner-check-scope-changed',ownerCheck);ownerCheckEligible=true;
  refusal('native-host-owner-check-data',()=>api.runSynchronousReadPrelude(handle,profile,'activity-owner-check',{request,baseline:[],extra:true}));
  let ownerGetterInside=0;const getterBaseline={...baseline};Object.defineProperty(getterBaseline,'TEST_ONLY',{enumerable:true,get(){if(api.synchronousReadPreludeActive(handle,profile))ownerGetterInside++;return undefined;}});
  refusal('execution-protected-metadata',()=>ownerCheck(getterBaseline));assert.equal(ownerGetterInside,0,'baseline clone callbacks stay outside the frame');
  const ownerSentinel=new Error('TEST_OWNER_CHECK_SENTINEL');action=()=>{throw ownerSentinel;};const throwStart=calls.snapshots;assert.throws(ownerCheck,e=>e===ownerSentinel);assert.equal(calls.snapshots-throwStart,2,'throw retains EXIT');action=null;
  action=()=>{state.generation++;};refusal('native-host-owner-authority-changed',ownerCheck);state.generation=1;action=null;
  action=()=>fs.writeFileSync(target,'owner-check intrusion');refusal('native-host-read-prelude-owner-changed',ownerCheck);action=null;fs.unlinkSync(target);
  assert.equal(api.synchronousReadPreludeActive(handle,profile),false);ownerCheck();
  console.log('PASS closed synchronous Native prelude: real owner fence/snapshot ENTRY EXIT, bounded inspection reuse, no cross-boundary reuse, genuine-handle binding, throw/nested/thenable/generation/tamper refusal; TEST DATA only');
 }finally{process.env=saved;assert.equal(fs.readFileSync(path.join(root,'OWNED'),'utf8'),marker);assert(!fs.lstatSync(root).isSymbolicLink());assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});}
}

// Issue 550 successor begin keys: forge-orchestrate appends ':released-'+checksum(prior).slice(0,16)
// per administratively released begin (<=32 hops). A milestone-scoped key outgrows 128 chars at hop 3;
// prepare-budget/prepare must still admit it, and nothing outside that exact grammar.
function assertSuccessorBeginKeyGrammar(){
 const request=require('./forge-native-host-request'),sha=v=>crypto.createHash('sha256').update(String(v)).digest('hex');
 const base='forge-orchestrate-next:M-20261127135255-formulario-trom:execute-task/T01:S02',hop=(key,n)=>{for(let i=0;i<n;i++)key=key+':released-'+sha(key).slice(0,16);return key;};
 const input=begin_key=>({schema_version:1,owner:path.resolve(os.tmpdir(),'forge-successor-key-owner'),run_id:'M-20261127135255-formulario-trom',milestone_id:'M-20261127135255-formulario-trom',slice_id:'S02',task_id:'T01',begin_key,expected_begin_sha256:'a'.repeat(64)});
 const refused=key=>assert.throws(()=>request.normalizeOwnerInput(input(key)),e=>e.code==='native-host-owner-input-id','refused begin_key '+key.length);
 for(const n of [0,1,2,3,32]){const key=hop(base,n);assert.equal(request.normalizeOwnerInput(input(key)).begin_key,key,'successor hop '+n);}
 assert(hop(base,3).length>128,'the reproduced three-hop key exceeds the plain id bound');
 assert.equal(request.normalizeOwnerInput(input(hop('a'.repeat(128),2))).begin_key.length,128+2*26,'a maximal ordinary base keeps its successor chain');
 refused(hop(base,33));refused('a'.repeat(129));refused('a'.repeat(129)+':released-'+'0'.repeat(16));
 refused(base+':'+'x'.repeat(130));refused(base+':released-'+'A'.repeat(16)+':released-'+'0'.repeat(16)+':'+'x'.repeat(60));
 refused(hop(base,2)+':released-0123'+'x'.repeat(60));refused(hop(base,2)+':released-'+'0'.repeat(17)+'x'.repeat(40));refused(':'+hop(base,2));
 for(const k of ['run_id','milestone_id','dispatch_id'])assert.throws(()=>request.normalizeOwnerInput({...input(base),[k]:hop(base,3)}),e=>e.code==='native-host-owner-input-id','successor grammar stays begin_key-only: '+k);
 console.log('PASS issue550 successor begin_key grammar: 0..32 released hops admitted, 33 hops/foreign suffix/over-long base refused, other ids keep the 128 bound');
}
function assertOwnerCheckEligibilityFallbacks(){
 const Module=require('node:module'),filename=require.resolve('./forge-protected-owner-activity'),raw=fs.readFileSync(filename,'utf8'),copy=new Module(filename+'#owner-check-data',module);copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 const actualRequire=copy.require.bind(copy),root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-owner-check-data-'))),other=path.join(root,'other');fs.mkdirSync(other);let attribution=null;
 assert.equal(actualRequire('./forge-managed-attribution').currentAttribution(root),null,'actual API has null without attribution');
 copy.require=name=>name==='./forge-managed-attribution'?{currentAttribution(){return attribution;},projectExpected(_root,before){return before;}}:actualRequire(name);
 copy._compile(raw+'\nmodule.exports.__ownerCheckData={seed:s=>scopes.add(s),run:(s,fn)=>contexts.run(s,fn),reconcile:(s,fn)=>reconciliationContext.run(s,fn)};\n',filename);
 const api=copy.exports,data=api.__ownerCheckData,method=/    canAssertProtectedOwner\(root, request\) \{[\s\S]*?\n    \},/.exec(raw);assert(method,'original Native eligibility method is present exactly once');
 const request={scope:'milestone'},roots=actualRequire('./forge-code-roots'),requestSha=roots.digest(request);
 // Evaluate the original pure predicate with closed TEST DATA, not a production scope/enrollment.
 const predicate=changes=>{const env={roots,fs,owner:root,r:request,requestSha,ingressOwnerChecks:false,publicationWitness:null,publicationAttemptWitness:null,publication:null,publicationAttempt:null,settling:false,settled:false,coordinationClosed:false,leaseClosed:false,...changes};return Function(...Object.keys(env),'return ({'+method[0]+'}).canAssertProtectedOwner;')(...Object.values(env));};
 let checks=0;const scope=Object.freeze({kind:'native-execution',canAssertProtectedOwner:predicate({}),assertProtectedOwner(){checks++;return true;}});data.seed(scope);
 try{
  assert.equal(api.assertNativeProtectedOwner(root,{}),false,'no scope falls back');
  data.run({...scope},()=>assert.equal(api.assertNativeProtectedOwner(root,{}),false,'JSON/function-shaped scope is not branded'));
  data.run(scope,()=>{assert.equal(api.nativeOwnerCheckEligible(root,request),true);assert.equal(api.assertNativeProtectedOwner(root,{}),true);assert.equal(checks,1);assert.equal(api.assertNativeProtectedOwner(other,{}),false);assert.equal(api.nativeOwnerCheckEligible(root,{changed:true}),false);});
  for(const key of ['ingressOwnerChecks','publicationWitness','publicationAttemptWitness','publication','publicationAttempt','settling','settled','coordinationClosed','leaseClosed'])assert.equal(predicate({[key]:true})(root,request),false,key+' retains full fallback');
  for(const key of ['linked_begin_key','linkedEntryBinding'])assert.equal(predicate({r:{...request,[key]:'TEST-ONLY'}})(root),false,'linked case retains fallback');
  data.run(scope,()=>{attribution={active:true};assert.equal(api.assertNativeProtectedOwner(root,{}),false);attribution={active:false};assert.equal(api.assertNativeProtectedOwner(root,{}),false);attribution=null;data.reconcile({},()=>assert.equal(api.assertNativeProtectedOwner(root,{}),false));assert.equal(checks,1);});
  const nonnative=Object.freeze({...scope,kind:'external'});data.seed(nonnative);data.run(nonnative,()=>assert.equal(api.assertNativeProtectedOwner(root,{}),false));
  assert.equal(hashBytes(fs.readFileSync(filename)),hashBytes(raw),'private DATA review leaves Source intact');
  console.log('PASS Native owner-check scope eligibility/fallback DATA; no production capability enrollment');
 }finally{fs.rmdirSync(other);fs.rmdirSync(root);}
 function hashBytes(x){return crypto.createHash('sha256').update(x).digest('hex');}
}

function main({autoOnly=false,svnOnly=false}={}){
const saved={...process.env},privateRoot=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-native463-request-'))),marker=crypto.randomBytes(16).toString('hex');
fs.writeFileSync(path.join(privateRoot,'OWNED'),marker);
for(const [key,rel]of Object.entries({HOME:'home',USERPROFILE:'home',CODEX_HOME:'home/codex',CLAUDE_CONFIG_DIR:'home/claude',FORGE_HOME:'forge'})){process.env[key]=path.join(privateRoot,rel);fs.mkdirSync(process.env[key],{recursive:true});}
process.env.FORGE_CLAUDE_OWNER_SESSION_ID='fixture-native463';process.env.FORGE_CLAUDE_OWNER_SOURCE='claude-sessionstart-env-v1';
const put=(file,text)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof text==='string'||Buffer.isBuffer(text)?text:JSON.stringify(text));};
const source=path.resolve(__dirname,'..'),procedures=JSON.parse(fs.readFileSync(path.join(source,'shared/forge-procedures.json'),'utf8'));
for(const rel of ['shared/forge-procedures.json',...procedures.modules.filter(r=>r.status==='ready').map(r=>r.path)])put(path.join(process.env.FORGE_HOME,rel),fs.readFileSync(path.join(source,rel)));
put(path.join(process.env.FORGE_HOME,'forge-agent-prefs.jsonc'),{});
// Exact-parent isolation is refused before any Forge import or lifecycle call.
const isolation=path.join(privateRoot,'isolation-root');fs.mkdirSync(isolation);
const homes=Object.fromEntries(['HOME','USERPROFILE','CODEX_HOME','CLAUDE_CONFIG_DIR'].map(key=>[key,process.env[key]]));
for(const bad of Object.keys(homes)){
 for(const key of Object.keys(homes)){process.env[key]=path.join(isolation,key.toLowerCase());fs.mkdirSync(process.env[key],{recursive:true});}
 process.env[bad]=privateRoot;const before=fs.readdirSync(isolation).sort();
 try{assert.throws(()=>createOwnerFixture({root:isolation}),/fixture homes must be isolated before Forge imports/);assert.deepEqual(fs.readdirSync(isolation).sort(),before);}
 finally{Object.assign(process.env,homes);}
}
const accounts=require('./forge-accounts'),oldLaunch=accounts.resolveLaunch;accounts.resolveLaunch=()=>({name:'isolated-native463-fixture',token:'fixture-only-not-a-credential'});
const request=require('./forge-native-host-request'),controller=require('./forge-unit-controller'),runs=require('./forge-runs'),claims=require('./forge-write-claim'),questions=require('./forge-pending-questions'),lab=require('./forge-code-roots.test');
const fixture=options=>createOwnerFixture(options);
function code(name,fn){assert.throws(fn,error=>typeof error.code==='string'&&error.code.includes(name));}
function assertSvnRenderIsolation() {
  const f = fixture({ root: privateRoot, primaryVcs: 'svn' });
  try {
    const primary = f.contract.code_roots[0], secondary = f.contract.code_roots[1];
    assert.equal(primary.id, f.contract.primary_root_id);
    assert.equal(primary.vcs, 'svn');
    assert.equal(secondary.vcs, 'git');
    runs.update(f.owner, f.milestone, { branch: 'forge/unrelated-registry-branch' });
    const context = request.buildOwnerContext(f.input);
    const facts = request.assertOwnerContext(context);
    assert.deepEqual(facts.render_isolation, { mode: 'shared', primary_root_id: primary.id, code_dir: primary.path, branch: null });
    assert.deepEqual(facts.execution_contract, f.contract);
    assert.deepEqual(facts.writes.map(row => row.root_id), [primary.id, secondary.id]);
    const prompt = require('./forge-prompt').renderPrompt({
      cwd: facts.owner, codeDir: facts.render_isolation.code_dir, isolationMode: facts.render_isolation.mode,
      branch: facts.render_isolation.branch, unitType: 'execute-task', milestoneId: facts.milestone_id,
      sliceId: facts.slice_id, taskId: facts.task_id, autoCommit: false, unitEffort: facts.route.effort,
    }).prompt;
    assert(prompt.includes('WORKING_DIR: ' + f.owner));
    assert(prompt.includes('--cwd "' + primary.path + '"'));
    assert(!/^(?:ISOLATION|BRANCH):/m.test(prompt));
    code('owned-channel-required', () => request.buildExecutionRequest(context, {}));
    runs.update(f.owner, f.milestone, { session_id: 'other-fixture-owner' });
    code('actor-required', () => request.assertOwnerContext(context));
  } finally {
    f.cleanup();
  }
  console.log('PASS SVN primary renders shared with its physical code dir and the genuine owner claim and lease');
}
function assertAutoPlanGateOwner(){const auto=fixture({mode:'auto'});try{
 const gateFile=auto.planFile.replace('-PLAN.md','-PLAN-GATE.md');fs.unlinkSync(gateFile);
 const context=request.buildOwnerContext(auto.input),facts=request.assertOwnerContext(context),adapters=request.ownerAdapters(context);
 assert.equal(facts.gates.plan,'skipped');assert.equal(facts.gates.planSkipReason,'auto-defer');
 assert.equal(facts.gates.authorizationReference,'native-host-auto/'+auto.input.expected_begin_sha256);
 assert.equal(fs.existsSync(gateFile),false,'auto creates no human approval marker');
 assert(adapters.executionPlanGate&&Object.isFrozen(adapters.executionPlanGate));
 const execution=require('./forge-task-execution'),r={phase:'execute',scope:'milestone',unitType:'execute-task',cwd:facts.execution_contract.code_roots.find(v=>v.id===facts.execution_contract.primary_root_id).path,contextRoot:facts.owner,milestoneId:facts.milestone_id,sliceId:facts.slice_id,taskId:facts.task_id,workflowId:facts.workflow_id,dispatchId:'unissued-fixture-dispatch',route:facts.route,planFile:facts.plan_file,execution_contract:facts.execution_contract,gates:facts.gates};
 code('auto-plan-gate-request-required',()=>execution.withAutoPlanGateAdapterSync(adapters.executionPlanGate,r,()=>assert.fail('unissued channel must not grant execution')));
 for(const foreign of [{},JSON.parse(JSON.stringify(adapters.executionPlanGate))])code('auto-gate-adapter-required',()=>execution.withAutoPlanGateAdapterSync(foreign,r,()=>assert.fail('JSON is not gate authority')));
 put(auto.planFile,fs.readFileSync(auto.planFile,'utf8')+'\nChanged plan after adapter production.\n');
 assert.throws(()=>request.ownerAdapters(context),'current plan drift refuses the old context');
 }finally{auto.cleanup();}}

try{
 if(svnOnly){assertSvnRenderIsolation();return;}
 if(autoOnly){assertAutoPlanGateOwner();console.log('forge-native-host-request auto owner context/closed adapter regressions passed; full-channel positive remains integration evidence');return;}
 if(require('./forge-svn-lab').hasSvnToolchain()) assertSvnRenderIsolation();
 else console.log('SKIP SVN primary render: svn and svnadmin are required');
 const f=fixture();try{
  const context=request.buildOwnerContext(f.input),one=request.assertOwnerContext(context),two=request.assertOwnerContext(context);
  assert.deepEqual(two,one,'complete real canonical owner and route remain stable');
  assert.equal(one.workflow_id,f.workflow);assert.equal(one.gates.security,f.securityScan.required?'passed':'not-applicable');assert.equal(one.input_hashes.security,f.securitySha256);
  const {workflow_id,dispatch_id,...withoutSelectors}=f.input;assert.equal(request.assertOwnerContext(request.buildOwnerContext(withoutSelectors)).workflow_id,f.workflow);
  code('verification-declarations-schema',()=>request.normalizeOwnerInput({...f.input,verification_bindings:[{...f.input.verification_bindings[0],approved:true}]}));
  code('verification-declarations-schema',()=>request.normalizeOwnerInput({...f.input,verification_bindings:[{...f.input.verification_bindings[0],status:'met'}]}));
  code('verification-declarations-schema',()=>request.normalizeOwnerInput({...f.input,verification_bindings:[{...f.input.verification_bindings[0],source:{kind:'verification',check_index:0,passed:true}}]}));
  const declared=request.normalizeOwnerInput(f.input);assert.deepEqual(declared.verification_bindings,f.input.verification_bindings);
  const missing={...f.input};delete missing.verification_bindings;
  const noDeclarations=request.buildOwnerContext(missing);code('verification-bindings-required',()=>request.buildExecutionRequest(noDeclarations,{}));
  const verify=require('./forge-verify'),delivery=require('./forge-delivery'),text=fs.readFileSync(f.planFile,'utf8'),
    seal=verify.normalizeExecutionVerification(f.contract,text,{preferenceCommands:[],commandTimeoutMs:30000},{},{}),
    unit={type:'task',id:'T01',milestone:f.milestone,slice:'S01'};
  assert.equal(delivery.validateExecutionBindings(text,f.contract,unit,declared.verification_bindings,seal).bindings,4);
  for(const change of [rows=>{rows[0].root_id='foreign';},rows=>{rows[0].source.check_index=999;},
    rows=>{rows[0].criterion.index=999;},rows=>{rows.pop();}]){
    const rows=structuredClone(declared.verification_bindings);change(rows);assert.throws(()=>delivery.validateExecutionBindings(text,f.contract,unit,rows,seal));
  }
  assert.equal(one.route.model_resolved,'claude-sonnet-5-5');assert.equal(one.route.effort,'high');
  code('owner-context-required',()=>request.assertOwnerContext({...request.describeOwnerContext(context)}));
  code('request-handle-required',()=>request.readExecutionRequest({}));
  code('publication-request-required',()=>request.assertOwnerContext(context,{publicationAttemptWitness:{}}));
  code('owner-context-options',()=>request.assertOwnerContext(context,{publicationAttemptWitness:{},publicationWitness:{}}));
  let runtimeCalls=0;
  const forgedRuntime=Object.freeze({kind:'native-execution',projectPublicationLease(){runtimeCalls++;return{};}});
  for(const key of ['runtime','publicationRuntime'])code('owner-context-options',()=>request.assertOwnerContext(context,{[key]:forgedRuntime}));
  assert.equal(runtimeCalls,0,'runtime cannot enter through options or function-shaped JSON');
  assert.deepEqual(request.assertOwnerContext(context),one,'failed pending brand/options cannot replace initial authority');
 }finally{f.cleanup();}
 const securitySpec=fs.readFileSync(path.join(source,'shared/forge-dispatch.md'),'utf8');
 const scanSecurity=plan=>{
  const {required,hits,suppressed}=request.scanSecurityPlan(plan,securitySpec);
  return {required,hits,suppressed};
 };
 for(const plan of [PORTUGUESE_SECURITY_SCOPE,'---\ndomain: backend\n---\n'+PORTUGUESE_SECURITY_SCOPE,
  '---\nnotes:\n  domain: security\n---\n'+PORTUGUESE_SECURITY_SCOPE,'---\ndomain: [security]\n---\n'+PORTUGUESE_SECURITY_SCOPE,
  '---\ndomain: security-research\n---\n'+PORTUGUESE_SECURITY_SCOPE,'---\nid: T01\n---\ndomain: security\n'+PORTUGUESE_SECURITY_SCOPE]){
  assert.deepEqual(scanSecurity(plan),{required:false,hits:0,suppressed:0});
 }
 for(const declaration of ['---\ndomain: security\n---\n','\uFEFF---\r\ndomain: security # declared scope\r\n---\r\n',
  '---\ndomain: "security"\n---\n',"---\ndomain: 'security'\n---\n"]){
  assert.deepEqual(scanSecurity(declaration+PORTUGUESE_SECURITY_SCOPE),{required:true,hits:0,suppressed:0});
 }
 code('security-domain-ambiguous',()=>scanSecurity('---\ndomain: backend\ndomain: security\n---\n'+PORTUGUESE_SECURITY_SCOPE));
 assert.deepEqual(scanSecurity('---\ndomain: backend\n---\nRequire crypto for the signature.'),{required:true,hits:1,suppressed:0});
 assert.deepEqual(scanSecurity('Fixture scope: sessionToken.'),{required:true,hits:2,suppressed:0});
 assert.deepEqual(scanSecurity('Record output tokens.'),{required:false,hits:1,suppressed:1});
 assert.deepEqual(scanSecurity('---\ndomain: security\n---\nRecord output tokens.'),{required:true,hits:1,suppressed:1});
 const sensitive=fixture({securityScope:true});try{
  assert.equal(sensitive.securityScan.required,true,'explicit domain is scanned in the actual owner plan');
  assert.equal(sensitive.securityScan.hits,0,'Portuguese fixture does not depend on an English keyword');
  const checklist=fs.readFileSync(sensitive.securityFile),context=request.buildOwnerContext(sensitive.input);
  assert.equal(request.assertOwnerContext(context).gates.security,'passed');
  assert.equal(request.assertOwnerContext(context).input_hashes.security,sensitive.securitySha256);
  fs.unlinkSync(sensitive.securityFile);code('execution-security-required',()=>request.buildOwnerContext(sensitive.input));
  assert.throws(()=>request.assertOwnerContext(context),'removing required evidence invalidates an existing context');
  put(sensitive.securityFile,'');code('execution-security-required',()=>request.buildOwnerContext(sensitive.input));
  put(sensitive.securityFile,'unstructured text cannot mean readiness');code('security-checklist-unready',()=>request.buildOwnerContext(sensitive.input));
  put(sensitive.securityFile,checklist);assert.equal(request.assertOwnerContext(request.buildOwnerContext(sensitive.input)).gates.security,'passed');
 }finally{sensitive.cleanup();}
 for(const [name,mutate]of[
  ['actor',f=>runs.update(f.owner,f.milestone,{session_id:'foreign-session'})],
  ['claim',f=>{const claim=claims.readClaim(runs.get(f.owner,f.milestone));claims.recordClaim(f.owner,f.milestone,{...claim,paths:[{root_id:f.contract.primary_root_id,path:'other.txt'}]});}],
  ['lease',f=>{const a=require('./forge-unit-lease'),file=a.leaseFile(f.owner,'execute-task/T01'),v=JSON.parse(fs.readFileSync(file,'utf8'));v.generation='foreign-generation';put(file,v);}],
  ['begin',f=>{const file=controller.transactionFile(f.owner,f.key),v=JSON.parse(fs.readFileSync(file,'utf8'));v.workflow_binding.workflow_id='M999';put(file,v);}],
  ['plan',f=>fs.appendFileSync(f.planFile,'\nChanged after context creation.\n')],
  ['gate',f=>put(f.planFile.replace('-PLAN.md','-PLAN-GATE.md'),'status: refused\n')],
  ['security',f=>put(f.planFile.replace('-PLAN.md','-SECURITY.md'),'unstructured text cannot mean readiness')],
  ['context',f=>fs.appendFileSync(path.join(f.base,'S01-CONTEXT.md'),'changed\n')],
  ['prefs/route',f=>put(path.join(f.owner,'.gsd/forge-prefs.jsonc'),{tier_models:{standard:['claude-opus-4-8']},effort:{'execute-task':'high'},auto_commit:false})],
  ['root',f=>fs.renameSync(f.contract.code_roots[0].path,f.contract.code_roots[0].path+'-moved')],
 ]){const f=fixture();try{const context=request.buildOwnerContext(f.input);mutate(f);assert.throws(()=>request.assertOwnerContext(context),undefined,name+' change must refuse');}finally{f.cleanup();}}
 const q=fixture();try{
  const foreign=questions.openQuestions({cwd:q.owner,unit:'research-slice/S99',workflow_id:'M902',decision_set:'foreign-only',questions:[{id:'foreign-q',question:'Pergunta não relacionada 測試?',status:'pending'}]});
  const scoped=request.buildOwnerContext(q.input);assert.equal(request.assertOwnerContext(scoped).workflow_id,'M901');
  const pending=questions.openQuestions({cwd:q.owner,unit:'research-slice/S99',workflow_id:q.workflow,decision_set:'workflow-only',questions:[{id:'original-q',question:'Decisão obrigatória do fluxo: correção 測試?',status:'pending'}]});
  code('pending-questions',()=>request.assertOwnerContext(scoped));code('pending-questions',()=>request.buildOwnerContext(q.input));
  questions.answer({cwd:q.owner,identity:pending.identity_sha256,answers:[{id:'original-q',answer:'Resposta explícita de fixture: sim 測試',source:'user-text'}]});
  assert.equal(request.assertOwnerContext(request.buildOwnerContext(q.input)).workflow_id,q.workflow);
  code('selector-mismatch',()=>request.buildOwnerContext({...q.input,workflow_id:'M902'}));assert.equal(foreign.status,'pending');
 }finally{q.cleanup();}
 for(const mode of ['auto','task','step']){const off=fixture({mode});try{
  put(path.join(off.owner,'.gsd/forge-prefs.jsonc'),{tier_models:{standard:['claude-sonnet-5-5']},effort:{'execute-task':'high'},auto_commit:false,plan_gate:{interactive:'off'}});
  fs.unlinkSync(off.planFile.replace('-PLAN.md','-PLAN-GATE.md'));
  const context=request.buildOwnerContext(off.input);assert.equal(request.assertOwnerContext(context).gates.plan,'skipped');assert.equal(request.assertOwnerContext(context).gates.planSkipReason,'interactive-off');
 }finally{off.cleanup();}}
 const skill=fs.readFileSync(path.join(source,'skills/forge-security/SKILL.md'),'utf8'),
   securityTemplates=[...skill.matchAll(/```markdown\r?\n(# Security Checklist \u2014 [\s\S]*?)\r?\n```/g)].map(match=>match[1]);
 assert.equal(securityTemplates.length,2,'both actual canonical checklist templates are exercised');
 for(const template of securityTemplates){const security=fixture();try{
   const checklist=template.replaceAll('{T## or S##}','T01').replaceAll('{T##}','T01').replaceAll('{title}','Native fixture');
   put(security.planFile.replace('-PLAN.md','-SECURITY.md'),checklist);
   assert.equal(request.assertOwnerContext(request.buildOwnerContext(security.input)).gates.security,'passed','readiness accepts the real canonical em-dash header');
   put(security.planFile.replace('-PLAN.md','-SECURITY.md'),checklist.replace('\u2014','?'));
   code('security-checklist-unready',()=>request.buildOwnerContext(security.input));
 }finally{security.cleanup();}}
 assertAutoPlanGateOwner();
 const legacy=fixture({legacy:true});try{code('workflow-binding-unavailable',()=>request.buildOwnerContext(legacy.input));assert(!Object.hasOwn(controller.lookupRecord(legacy.owner,'transaction',legacy.key),'workflow_binding'));}finally{legacy.cleanup();}
 for(const workflow of ['fluxo-corre\u00e7\u00e3o-\u6e2c\u8a66','fluxo-correc\u0327a\u0303o-\u6e2c\u8a66']){const unicode=fixture({workflow});try{
  const bytes=fs.readFileSync(controller.transactionFile(unicode.owner,unicode.key));
  controller.beginSerial(unicode.owner,{milestone:unicode.milestone,unit:'execute-task/T01',slice:'S01',host_runtime:'claude',owner_token:'fixture-native463-owner',idempotency_key:unicode.key},{workflow:{mode:'step',workflow_id:workflow,remaining_steps:1}});
  assert(fs.readFileSync(controller.transactionFile(unicode.owner,unicode.key)).equals(bytes));
  assert(Buffer.from(controller.lookupRecord(unicode.owner,'transaction',unicode.key).workflow_binding.workflow_id).equals(Buffer.from(workflow)));
  code('workflow-question-scope-unsupported',()=>request.buildOwnerContext({...unicode.input,workflow_id:workflow}));
 }finally{unicode.cleanup();}}
 console.log('forge-native-host-request canonical owner tests passed; full-request positive is exercised by real Bridge CLI tests');
}finally{
 accounts.resolveLaunch=oldLaunch;process.env=saved;assert.equal(fs.readFileSync(path.join(privateRoot,'OWNED'),'utf8'),marker);assert(!fs.lstatSync(privateRoot).isSymbolicLink());assert.equal(path.dirname(fs.realpathSync.native(privateRoot)),fs.realpathSync.native(os.tmpdir()));fs.rmSync(privateRoot,{recursive:true,force:true});
}

}
if(require.main===module){
 const [selector,...extra]=process.argv.slice(2);
 assert(!extra.length&&[undefined,'--auto-plan-gate-only','--synchronous-prelude-only','--svn-render-only'].includes(selector),'unknown request test selector');
 if(selector==='--svn-render-only')main({svnOnly:true});
 else{
  assertSuccessorBeginKeyGrammar();assertSynchronousReadPrelude();assertOwnerCheckEligibilityFallbacks();
  if(selector!=='--synchronous-prelude-only')main({autoOnly:selector==='--auto-plan-gate-only'});
 }
}
