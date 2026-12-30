'use strict';
const assert=require('assert/strict'),fs=require('fs'),os=require('os'),path=require('path'),cp=require('child_process');
const api=require('./forge-owner-window-recovery'),doctor=require('./forge-doctor'),windows=require('./forge-owner-transport-window'),runs=require('./forge-runs'),roots=require('./forge-code-roots');
const lab=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-window-recovery-'))),saved={...process.env},children=[],owners=[];
const put=(p,s)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,s);};
const command=(bin,args,cwd)=>{const r=cp.spawnSync(bin,args,{cwd,encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);return r.stdout;};
const actor=(host,name)=>{process.env.CODEX_THREAD_ID=name;process.env.FORGE_CLAUDE_OWNER_SESSION_ID=name;process.env.FORGE_CLAUDE_OWNER_SOURCE='claude-sessionstart-env-v1';};

async function recoverNestedSvnPlan() {
 const svn = require('./forge-code-roots.test');
 const checkout = svn.checkout(path.join(lab, 'nested-svn'), 'svn');
 const owner = path.join(checkout, 'widget');
 fs.mkdirSync(path.join(owner, '.gsd'), { recursive: true });
 svn.command('svn', ['add', '--depth', 'empty', 'widget'], checkout);
 svn.command('svn', ['commit', '-m', 'fixture widget', 'widget'], checkout);
 owners.push(owner);
 const host = 'codex', taskId = 'T-20261230211000-nested-svn';
 actor(host, 'nested-svn-plan-owner');
 const session = runs.observeHostSession(host).sessionId;
 runs.add(owner, { id: taskId, kind: 'task', session_id: session, host_runtime: host });
 windows.ensureTask(owner, taskId);
 const request = { schema_version: 1, scope: 'standalone-task', phase: 'plan', taskId, cwd: owner,
   contextRoot: owner, hostRuntime: host, workflowId: taskId, dispatchId: 'svn-preflight-rejection', resultFile: path.join(lab, 'svn-result.json') };
 const prep = require('./forge-task-preparation');
 const fingerprint = prep.preparationRequestFingerprint(prep.validateRequest(request));
 const artifact = prep.requiredArtifact(request);
 const binding = { kind: 'artifact-preparation', coordination: 'observed-host-session-v1', task_id: taskId,
   dispatch_id: request.dispatchId, request_sha256: fingerprint, host_runtime: host, host_session_sha256: roots.digest(session) };
 const bindingFile = path.join(lab, 'nested-svn-binding.json');
 put(bindingFile, JSON.stringify(binding));
 const coordinator = Number(command(process.execPath, ['-e',
   `require(process.argv[1]).open(process.argv[2],JSON.parse(require('fs').readFileSync(process.argv[3])));console.log(process.pid)`,
   path.join(__dirname,'forge-owner-transport-window.js'), owner, bindingFile], owner));
 const sidecar = cp.spawn(process.execPath, ['-e', 'process.stdin.resume();'], { stdio: ['pipe','ignore','ignore'], windowsHide: true });
 let sidecarJoined = false;
 const joined = new Promise(resolve => sidecar.once('close', code => { sidecarJoined = code === 0; resolve(code); }));
 children.push({writer:sidecar,joined});
 const plan = [
  '---', 'tier: standard', 'effort: medium', 'depends: []', 'writes: [widget.js]', 'expected_output: [widget.js]',
  'must_haves:', '  truths: [Widget draws]', '  artifacts: []', '  key_links: []', '---',
  '## Steps', 'Draw.', '## Must-Haves', 'Draws.', '## Standards', 'Reuse.', '## Files to Change', 'widget.js', '',
 ].join('\n');
 assert.deepEqual(prep.inspectPhaseContent('plan', taskId, plan), {ok:true});
 const returned = {status:'done', summary:'fixture', questions:[], artifacts:[{path:artifact,content:plan}]};
 const requestHash = 'a'.repeat(64);
 const surface = require('./forge-task-execution').protectedSnapshot(owner);
 const receipt = {phase:'failed', dispatch_id:request.dispatchId, request_fingerprint:fingerprint,
   route:{worker_mode:'sidecar', resolved_worker_engine:'claude', host_runtime:host},
   before_state:{[artifact]:null}, preparation_surface:surface,
   final_evidence:{stage:'returned',provider_called:true,transport:'claude-cli',scope:request.scope,phase:'plan',unit_type:'plan-milestone',
     dispatch_id:request.dispatchId,host,worker:'claude',request:{sha256:requestHash}},
   saved_candidate:{sha256:roots.digest(returned),result:returned,plan_sha256:null},
   failure:{reason_code:'root-checkout-required',provider_called:true,recovery:'operator-required'}};
 const receiptFile = request.resultFile + '.receipt.json';
 const writeReceipt = value => put(receiptFile, JSON.stringify(value));
 writeReceipt(receipt);
 const snapshot = () => api.capture({owner,request});
 assert.equal(snapshot().scope.measurement_profile, 'nested-svn-plan-rejection-v1');
 assert.equal(snapshot().scope.code_states[0].path, fs.realpathSync.native(checkout));
 const expected = snapshot().observation_sha256;
 const adapter = (override = {}) => doctor.createOwnerRecoveryAdapter({hostRuntime:host,
   observeWriters: challenge => ({
     coverage_complete:true, previous_session_sha256:challenge.scope.previous_host_session_sha256,
     joined:sidecarJoined, possible_writers: sidecarJoined ? 0 : 1,
     writers:[{state:sidecarJoined ? 'joined' : 'active', reference:'fixture child close callback'}],
     previous_coordinator:{ ...challenge.previous_coordinator,pid:coordinator,state:'joined',reference:'fixture coordinator synchronously joined' },
     closed_sidecar:{ state:'joined',pid:sidecar.pid,dispatch_id:request.dispatchId,returned_request_sha256:requestHash,reference:'fixture sidecar close' },
     reference:'fixture process family observed', ...override,
   }),
   reconcile:()=>({reconciled:true,reference:'fixture SVN and owner measurements compared'}),
 });
 await assert.rejects(api.recover({owner,request,expected,adapter:adapter()}), /owner-window-writer-unproven/);
 sidecar.stdin.end();
 assert.equal(await joined, 0);
 await assert.rejects(api.recover({owner,request,expected,adapter:adapter({closed_sidecar:null})}), /owner-window-writer-unproven/);
 for (const pid of [coordinator, process.pid]) {
   const closed_sidecar = { state:'joined', pid, dispatch_id:request.dispatchId,
     returned_request_sha256:requestHash, reference:'invalid joined PID' };
   await assert.rejects(api.recover({owner,request,expected,adapter:adapter({closed_sidecar})}), /owner-window-writer-unproven/);
 }
 writeReceipt({...receipt,saved_candidate:{...receipt.saved_candidate,sha256:'0'.repeat(64)}});
 assert.throws(snapshot, /root-checkout-required/);
 writeReceipt(receipt);
 put(path.join(owner,'.gsd','foreign-edit.txt'),'foreign');
 assert.throws(snapshot, /owner-window-surface-drift/);
 fs.unlinkSync(path.join(owner,'.gsd','foreign-edit.txt'));
 assert.equal(snapshot().observation_sha256, expected);
 const result = await api.recover({owner,request,expected,adapter:adapter()});
 assert.equal(result.recovered,true);
 const audit = JSON.parse(fs.readFileSync(result.audit_file, 'utf8'));
 assert.deepEqual(audit.closed_sidecar, { pid:sidecar.pid, dispatch_id:request.dispatchId, returned_request_sha256:requestHash });
 assert.equal(windows.observed(owner),null);
 assert.equal(fs.readFileSync(receiptFile,'utf8'),JSON.stringify(receipt));
 assert.equal(fs.existsSync(path.join(owner,artifact)),false);
 assert.equal(runs.get(owner,taskId).session_id,session);
 assert.deepEqual(require('./forge-task-execution').protectedSnapshot(owner),surface);
}

(async()=>{
 for(const host of ['codex','claude']){
  const owner=path.join(lab,host,'owner'),code=path.join(lab,host,'code');
  fs.mkdirSync(path.join(owner,'.gsd'),{recursive:true});fs.mkdirSync(code,{recursive:true});
  owners.push(owner);
  command('git',['init','-q'],code);put(path.join(code,'index.txt'),'base\n');command('git',['add','index.txt'],code);command('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','base'],code);put(path.join(code,'index.txt'),'retained working change\n');
  actor(host,'previous-'+host);const previous=runs.observeHostSession(host,process.env.FORGE_CLAUDE_OWNER_SESSION_ID),task='T-20261115221000-recovery-'+host;
  windows.ensureTask(owner,task);runs.add(owner,{id:task,kind:'task',session_id:previous.sessionId,host_runtime:host,owner_session_source:previous.source,cwd:owner,root:owner});
  const q={schema_version:1,scope:'standalone-task',phase:'brainstorm',taskId:task,cwd:code,contextRoot:owner,hostRuntime:host,workflowId:'fixture399',dispatchId:'dispatch-'+host,resultFile:path.join(lab,host,'channel/result.json'),inputs:{brief:'Isolated recovery fixture'},constraints:{auto_commit:false,deploy:false}};
  fs.mkdirSync(path.dirname(q.resultFile));const validated=require('./forge-task-preparation').validateRequest(q),fingerprint=require('./forge-task-preparation').preparationRequestFingerprint(validated);
  // The factor is the existing canonical root/state census, with equal explicit
  // or implicit representations. DATA alone never grants settlement authority.
  const codeBefore=api.measurePreparationCodeState({owner,request:q}),explicitCode=api.measurePreparationCodeState({owner,request:{...q,execution_contract:roots.singleContract(owner,code)}});
  assert.deepEqual(explicitCode,codeBefore);assert.equal(codeBefore.code_states[0].path,fs.realpathSync.native(code));assert(codeBefore.code_states[0].pre_dirty.some(x=>x.path==='index.txt'));
  const beforeMarker=path.join(code,'before-factor-change.txt');put(beforeMarker,'private changed file');assert.notDeepEqual(api.measurePreparationCodeState({owner,request:q}),codeBefore);fs.unlinkSync(beforeMarker);assert.deepEqual(api.measurePreparationCodeState({owner,request:q}),codeBefore);
  const receiptFile=q.resultFile+'.receipt.json';put(receiptFile,JSON.stringify({phase:'failed',dispatch_id:q.dispatchId,request_fingerprint:fingerprint,failure:{reason_code:'artifact-direct-write-detected'}}));const receiptBefore=fs.readFileSync(receiptFile);
  const binding={kind:'artifact-preparation',coordination:'observed-host-session-v1',task_id:task,dispatch_id:q.dispatchId,request_sha256:fingerprint,host_runtime:host,host_session_sha256:roots.digest(previous.sessionId)};
  const qfile=path.join(lab,host,'binding.json');put(qfile,JSON.stringify(binding));
  // Real old custody process exits without releasing its window.
  command(process.execPath,['-e',`const w=require(process.argv[1]);w.open(process.argv[2],JSON.parse(require('fs').readFileSync(process.argv[3])));process.exit(0);`,path.join(__dirname,'forge-owner-transport-window.js'),owner,qfile],owner);
  const held=windows.observed(owner);assert(held);
  let closed=false;const writer=cp.spawn(process.execPath,['-e','process.stdin.resume();'],{stdio:['pipe','ignore','ignore'],windowsHide:true});
  const joined=new Promise(resolve=>writer.once('close',()=>{closed=true;resolve();}));
  children.push({writer,joined});
  actor(host,'current-'+host);
  const observe=challenge=>({challenge_sha256:roots.digest(challenge),scope_sha256:challenge.scope_sha256,observation_kind:'live-host-writer-census',coverage_complete:true,
   previous_session_sha256:challenge.scope.previous_host_session_sha256,writers:[{state:closed?'joined':'active',reference:'actual separately tracked child'}],
   previous_owner_stopped:true,joined:closed,possible_writers:closed?0:1,reference:'observed actual old custody exit and worker ChildProcess.close'});
  const reconcile=challenge=>({scope_sha256:challenge.scope_sha256,reconciled:true,reference:'fixture reconciled exact owner and every code snapshot'});
  const adapter=doctor.createOwnerRecoveryAdapter({hostRuntime:host,observeWriters:observe,reconcile});
  const inspect=()=>api.inspect({owner,request:q});let initial=inspect();assert.equal(initial.status,'held');assert.equal(initial.holder_state,'absent');
  const requestFile=path.join(lab,host,'request.json');put(requestFile,JSON.stringify(q));
  const preview=JSON.parse(command(process.execPath,[path.join(__dirname,'forge-doctor.js'),'--owner-window','--cwd',owner,'--request',requestFile,'--json'],owner));assert.equal(preview.status,'held');
  const refused=cp.spawnSync(process.execPath,[path.join(__dirname,'forge-doctor.js'),'--owner-window','--cwd',owner,'--request',requestFile,'--apply','--json'],{encoding:'utf8',windowsHide:true});assert.equal(refused.status,2);assert.equal(JSON.parse(refused.stdout).reason_code,'owner-window-live-host-required');
  assert.equal(windows.observed(owner).sha256,held.sha256,'inspection and apply flag cannot mutate the window');
  await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter:{}}),/owner-window-live-host-required/);
  await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter}),/owner-window-writer-unproven/);
  assert.equal(windows.observed(owner).sha256,held.sha256,'dead holder must not release a live writer');
  writer.stdin.end();await joined;
  const forged=api.createHostAdapter({hostRuntime:host,observeWriters:()=>({joined:true,possible_writers:0,previous_owner_stopped:true,reference:'unbound JSON'}),reconcile});
  await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter:forged}),/owner-window-writer-unproven/);
  for(const override of [{coverage_complete:false},{previous_owner_stopped:false},{previous_session_sha256:'0'.repeat(64)},{writers:[{state:'active',reference:'still active despite a zero count'}]}]){
   const invalid=doctor.createOwnerRecoveryAdapter({hostRuntime:host,observeWriters:ch=>({...observe(ch),...override}),reconcile});
   await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter:invalid}),/owner-window-writer-unproven/);
  }
  const foreign=api.createHostAdapter({hostRuntime:host==='codex'?'claude':'codex',observeWriters:observe,reconcile});
  await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter:foreign}),/owner-window-cross-host-unsupported/);
  actor(host,'changed-session-'+host);await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter}),/owner-window-host-session-changed/);actor(host,'current-'+host);
  const indexRace=doctor.createOwnerRecoveryAdapter({hostRuntime:host,observeWriters:observe,reconcile:ch=>{command('git',['add','index.txt'],code);return reconcile(ch);}});
  await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter:indexRace}),/owner-window-recovery-conflict/,'index-only change must invalidate the reconciled scope');
  command('git',['restore','--staged','--','index.txt'],code);
  initial=inspect();
  const raced=doctor.createOwnerRecoveryAdapter({hostRuntime:host,observeWriters:observe,reconcile:ch=>{put(path.join(code,'raced.txt'),'retained race');return reconcile(ch);}});
  await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter:raced}),/owner-window-recovery-conflict/);
  assert.equal(fs.readFileSync(path.join(code,'raced.txt'),'utf8'),'retained race');fs.unlinkSync(path.join(code,'raced.txt'));
  const write=fs.writeFileSync;fs.writeFileSync=function(file,...args){if(path.basename(path.dirname(String(file)))==='owner-window-recovery')throw Object.assign(new Error('fixture denied'),{code:'EACCES'});return write.call(this,file,...args);};
  try{await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter}),error=>error.code==='owner-window-audit-write-failed'&&error.cause_code==='EACCES');}finally{fs.writeFileSync=write;}
  assert(windows.observed(owner),'audit failure before release must retain custody');
  put(path.join(owner,'.gsd','changed.txt'),'changed');
  await assert.rejects(api.recover({owner,request:q,expected:initial.observation_sha256,adapter}),/owner-window-recovery-conflict/);
  fs.unlinkSync(path.join(owner,'.gsd','changed.txt'));
  const before=require('./forge-task-execution').protectedSnapshot(owner);
  const result=await doctor.recoverOwnerWindow({owner,request:q,expected:inspect().observation_sha256,adapter});assert.equal(result.recovered,true);assert.equal(windows.observed(owner),null);
  assert.deepEqual(require('./forge-task-execution').protectedSnapshot(owner),before,'recovery must not publish artifacts, adopt run or replace protected metadata');
  assert(fs.readFileSync(receiptFile).equals(receiptBefore),'failed producer receipt remains immutable');
  const audit=JSON.parse(fs.readFileSync(result.audit_file));assert.equal(audit.outcome,'recovered');assert.equal(audit.scope.binding_sha256,held.sha256);assert.equal(audit.actor.host_runtime,host);
  assert.equal(runs.get(owner,task).session_id,previous.sessionId,'recovery does not silently transfer old task ownership');
  const repeat=await api.recover({owner,request:q,expected:initial.observation_sha256,adapter});assert.equal(repeat.status,'already-absent');
  if(host==='codex'){
   const next={...q,dispatchId:'second-orphan',resultFile:path.join(lab,host,'channel/second.json')},nextFingerprint=require('./forge-task-preparation').preparationRequestFingerprint(require('./forge-task-preparation').validateRequest(next));
   put(next.resultFile+'.receipt.json',JSON.stringify({phase:'failed',dispatch_id:next.dispatchId,request_fingerprint:nextFingerprint}));
   put(qfile,JSON.stringify({...binding,dispatch_id:next.dispatchId,request_sha256:nextFingerprint}));
   command(process.execPath,['-e',`const w=require(process.argv[1]);w.open(process.argv[2],JSON.parse(require('fs').readFileSync(process.argv[3])));process.exit(0);`,path.join(__dirname,'forge-owner-transport-window.js'),owner,qfile],owner);
   const expected=api.inspect({owner,request:next}).observation_sha256;
   fs.writeFileSync=function(file,...args){if(path.basename(path.dirname(String(file)))==='owner-window-recovery'&&args[1]?.flag!=='wx')throw Object.assign(new Error('fixture final audit denied'),{code:'EACCES'});return write.call(this,file,...args);};
   let partialAudit;try{partialAudit=await api.recover({owner,request:next,expected,adapter});}finally{fs.writeFileSync=write;}
   assert.equal(partialAudit.recovered,true);assert.equal(partialAudit.audit_saved,false);assert.equal(windows.observed(owner),null,'post-release audit failure must not claim the old window is held');
  }
 }
 const host='codex',owner=path.join(lab,'rejected','owner'),code=path.join(lab,'rejected','code');
 fs.mkdirSync(path.join(owner,'.gsd'),{recursive:true});fs.mkdirSync(code,{recursive:true});owners.push(owner);
 command('git',['init','-q'],code);
 command('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','base'],code);
 actor(host,'rejected-plan-owner');
 const session=runs.observeHostSession(host).sessionId,taskId='T-20261214220000-rejected';
 runs.add(owner,{id:taskId,kind:'task',session_id:session,host_runtime:host});windows.ensureTask(owner,taskId);
 const request={schema_version:1,scope:'standalone-task',phase:'plan',taskId,cwd:code,contextRoot:owner,hostRuntime:host,
  workflowId:'rejection-fixture',dispatchId:'plan-rejected',resultFile:path.join(lab,'rejected','result.json'),inputs:{brief:'fixture'}};
 const prep=require('./forge-task-preparation'),validated=prep.validateRequest(request),fingerprint=prep.preparationRequestFingerprint(validated),artifact=prep.requiredArtifact(validated);
 const binding={kind:'artifact-preparation',coordination:'observed-host-session-v1',task_id:taskId,dispatch_id:request.dispatchId,
  request_sha256:fingerprint,host_runtime:host,host_session_sha256:roots.digest(session)};
 const bindingPath=path.join(lab,'rejected','binding.json');put(bindingPath,JSON.stringify(binding));
 const coordinator=Number(command(process.execPath,['-e',`require(process.argv[1]).open(process.argv[2],JSON.parse(require('fs').readFileSync(process.argv[3])));console.log(process.pid)`,
  path.join(__dirname,'forge-owner-transport-window.js'),owner,bindingPath],owner));
 const child=cp.spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore'],windowsHide:true});
 const childJoined=new Promise(resolve=>child.once('close',resolve));children.push({writer:child,joined:childJoined});
 const requestHash='a'.repeat(64),contextHash='b'.repeat(64),model='claude-fixture',effort='medium',
  provisional=require('./forge-claude-provisional');
 const capture=provisional.prepare({binding:{request_sha256:requestHash,context_sha256:contextHash,dispatch_id:request.dispatchId,phase:'plan',model,effort},
  roots:[owner,code],storeRoot:path.join(lab,'rejected','private'),validate(){throw Error('historical result must not be replayed');}});
 const failure=Object.assign(new Error('fixture'),{code:'claude-invalid-result'});
 const malformed='---\ntier: light\neffort: low\nwrites: [widget.css]\nexpected_output: [widget.css]\n---\n\n## Steps\nFix CSS.\n';
 capture.start(child);
 capture.capture({subtype:'success',is_error:false,subagent_stats:{spawned:0,started_in_background:0},
  structured_output:{status:'done',questions:[],artifacts:[{path:artifact,content:malformed}]}},failure,{observation:{tool_activity:{write:0,shell:0}}});
 child.stdin.end();assert.equal(await childJoined,0);capture.closeAudit({code:0,signal:null,protocolValid:true});
 const reference=provisional.describe(failure),closed=provisional.inspectClosedTerminal(reference);
 assert.equal(closed.payload.pid,child.pid);
 const surface=require('./forge-task-execution').protectedSnapshot(owner);
 const rejectedReceipt={phase:'failed',dispatch_id:request.dispatchId,request_fingerprint:fingerprint,
  route:{worker_mode:'sidecar',resolved_worker_engine:'claude'},before_state:{[artifact]:null},preparation_surface:surface,provisional_terminal:reference,
  final_evidence:{model_sent:model,effort,transport:'claude-cli',request:{sha256:requestHash},context:{sha256:contextHash}},
  failure:{reason_code:failure.code,diagnostic:{reason:'typed-standalone-preparation-structured-fields',observation:{process_exit_observed:true}}}};
 const rejectedFile=request.resultFile+'.receipt.json';put(rejectedFile,JSON.stringify(rejectedReceipt));
 const evidence={owner,request,expected:api.inspect({owner,request}).observation_sha256};
 const adapter=(withSidecar,reconcile=()=>({reconciled:true,reference:'fixture owner and code scope reviewed'}))=>doctor.createOwnerRecoveryAdapter({hostRuntime:host,
  observeWriters:challenge=>({coverage_complete:true,previous_session_sha256:challenge.scope.previous_host_session_sha256,joined:true,possible_writers:0,
   writers:[{state:'joined',reference:'observed coordinator exit and child close'}],reference:'closed fixture process family',
   previous_coordinator:{...challenge.previous_coordinator,pid:coordinator,state:'joined',reference:'actual coordinator process exit'},
   ...(withSidecar?{closed_sidecar:{pid:child.pid,close_sha256:closed.close_sha256,state:'joined',reference:'actual child close observed'}}:{})}),reconcile});
 const auditPath=path.join(path.dirname(reference.private_ref),'close-audit.json'),auditBytes=fs.readFileSync(auditPath);
 assert.equal(api.inspect({owner,request}).measurement_profile,'rejected-readonly-preparation-coordination-v1');
 await assert.rejects(api.recover({...evidence,adapter:adapter(false)}),/owner-window-writer-unproven/);
 fs.writeFileSync(auditPath,Buffer.concat([Buffer.from('{'),auditBytes]));
 await assert.rejects(api.recover({...evidence,adapter:adapter(true)}),/owner-window-recovery-conflict/);
 fs.writeFileSync(auditPath,auditBytes);
 const race=path.join(code,'raced.txt');
 await assert.rejects(api.recover({...evidence,adapter:adapter(true,()=>{put(race,'fixture concurrent write');return {reconciled:true,reference:'fixture race'};})}),/owner-window-recovery-conflict/);
 assert(windows.observed(owner));fs.unlinkSync(race);
 const done=await api.recover({...evidence,adapter:adapter(true)});assert.equal(done.recovered,true);assert.equal(windows.observed(owner),null);
 const recoveryAudit=JSON.parse(fs.readFileSync(done.audit_file));
 assert.equal(recoveryAudit.closed_sidecar_reference,'actual child close observed');
 assert.equal(recoveryAudit.scope.rejected_terminal.close_sha256,closed.close_sha256);
 assert.deepEqual(JSON.parse(fs.readFileSync(rejectedFile)),rejectedReceipt);assert(!fs.existsSync(path.join(owner,artifact)));
 assert.deepEqual(require('./forge-task-execution').protectedSnapshot(owner),surface);
 await recoverNestedSvnPlan();
 console.log('PASS real orphan custody across both hosts and same-session rejected read-only plan custody');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
 for(const child of children)child.writer.stdin.end();await Promise.all(children.map(child=>child.joined));
 for(const owner of owners){const held=windows.observed(owner);if(held)windows.recover(owner,held,challenge=>({challenge_sha256:roots.digest(challenge),joined:true,possible_writers:0,reference:'fixture cleanup after all actual child close events'}));
  const control=windows.controlRoot(owner);assert.equal(fs.realpathSync.native(path.dirname(control)),fs.realpathSync.native(os.tmpdir()));if(fs.existsSync(control)){assert(!fs.lstatSync(control).isSymbolicLink());fs.rmSync(control,{recursive:true,force:true});}}
 process.env=saved;assert.equal(path.dirname(lab),fs.realpathSync.native(os.tmpdir()));fs.rmSync(lab,{recursive:true,force:true});
});
