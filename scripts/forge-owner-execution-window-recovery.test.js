'use strict';
// Live local ChildProcess joins, without providers or real consumer state.
const assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),cp=require('child_process');
const lab=require('./forge-code-roots.test'),api=require('./forge-owner-window-recovery'),windows=require('./forge-owner-transport-window'),roots=require('./forge-code-roots');
const runs=require('./forge-runs'),controller=require('./forge-unit-controller'),lease=require('./forge-unit-lease'),execution=require('./forge-task-execution');
const put=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));};
const actor=(host,name)=>{process.env.CODEX_THREAD_ID=name;process.env.FORGE_CLAUDE_OWNER_SESSION_ID=name;process.env.FORGE_CLAUDE_OWNER_SOURCE='claude-sessionstart-env-v1';};
const git=(args,cwd)=>{const r=cp.spawnSync('git',args,{cwd,encoding:'utf8',windowsHide:true,maxBuffer:1024*1024});assert.equal(r.status,0,r.stderr);return r.stdout;};
async function run(host){
 const f=lab.fixture(),saved={...process.env},children=[];let ownerExited=false,writerClosed=false;
 try{
  const home=path.join(f.dir,'home');fs.mkdirSync(home);Object.assign(process.env,{HOME:home,USERPROFILE:home,FORGE_HOME:path.resolve(__dirname,'..')});
  const q=require('./forge-issues-429-432.test').activityRequest(f,host),previous=runs.get(f.owner,'M001').session_id;
  const requestFile=path.join(f.dir,'request.json'),producer=path.join(f.dir,'producer.cjs');put(requestFile,q);
  put(producer,`const fs=require('fs'),path=require('path'),s=process.argv[2],q=JSON.parse(fs.readFileSync(process.argv[3]));require(path.join(s,'forge-protected-owner-activity')).withExecutionActivity(q,{},async()=>{require(path.join(s,'forge-unit-sidecar')).beginArtifactAttempt(q);process.exit(0);}).catch(e=>{console.error(e.code||e.message);process.exitCode=1;});`);
  const writer=cp.spawn(process.execPath,['-e','process.stdin.resume();'],{stdio:['pipe','ignore','ignore'],windowsHide:true});
  const writerJoin=new Promise(resolve=>writer.once('close',(code,signal)=>{writerClosed=true;resolve({code,signal});}));children.push({child:writer,join:writerJoin});
  const old=cp.spawn(process.execPath,[producer,__dirname,requestFile],{stdio:['ignore','pipe','pipe'],env:{...process.env},windowsHide:true});let stderr='';old.stderr.setEncoding('utf8');old.stderr.on('data',chunk=>{stderr+=chunk;});
  const oldJoin=new Promise(resolve=>old.once('close',(code,signal)=>{ownerExited=true;resolve({code,signal});}));children.push({child:old,join:oldJoin});
  const ended=await oldJoin;assert.equal(ended.code,0,stderr);assert.equal(ended.signal,null);
  const held=windows.observed(f.owner);assert.equal(held.binding.kind,'unit-execution');assert.equal(held.binding.host_runtime,host);assert.equal(held.binding.host_session_sha256,roots.digest(previous));
  actor(host,'current-execution-'+host);
  const capture=()=>api.capture({owner:f.owner,request:q}),current=capture();assert.equal(current.scope.measurement_profile,'milestone-execution-coordination-v1');
  // The generic execution orphan profile remains sidecar-only. A locator or
  // native route does not establish Agent join or permit adopting this window.
  assert.throws(()=>api.capture({owner:f.owner,request:{...q,route:{...q.route,worker_mode:'native'}}}),error=>error.code==='owner-window-execution-scope-mismatch');
  assert.equal(windows.observed(f.owner).sha256,held.sha256,'native refusal does not settle or alter the sidecar window');
  assert.equal(current.scope.retained_channels.length,8);assert(current.scope.retained_channels.some(row=>row.present));assert(current.scope.retained_channels.some(row=>!row.present));
  const observe=challenge=>({coverage_complete:true,previous_session_sha256:challenge.scope.previous_host_session_sha256,previous_owner_stopped:ownerExited,
   writers:[{state:ownerExited?'joined':'active',reference:'actual old producer ChildProcess.close'},{state:writerClosed?'joined':'active',reference:'actual separately tracked writer ChildProcess.close'}],
   joined:ownerExited&&writerClosed,possible_writers:writerClosed?0:1,reference:'actual fixture close events'});
  const reconcile=()=>({reconciled:true,reference:'exact measured owner, roots, index and retained channels'});
  const adapter=api.createObservedHostAdapter({hostRuntime:host,observeWriters:observe,reconcile});
  const recover=(extra={})=>api.recover({owner:f.owner,request:q,expected:capture().observation_sha256,adapter,...extra});
  assert.equal(api.inspect({owner:f.owner,request:q}).holder_state,'absent');
  await assert.rejects(recover({adapter:{}}),/owner-window-live-host-required/);
  await assert.rejects(recover(),/owner-window-writer-unproven/,'dead owner must not release a separate live writer');
  assert.equal(windows.observed(f.owner).sha256,held.sha256);
  writer.stdin.end();const writerEnd=await writerJoin;assert.equal(writerEnd.code,0);assert.equal(writerEnd.signal,null);
  const forged=api.createHostAdapter({hostRuntime:host,observeWriters:()=>({joined:true,possible_writers:0}),reconcile});
  await assert.rejects(recover({adapter:forged}),/owner-window-writer-unproven/);
  const foreign=api.createObservedHostAdapter({hostRuntime:host==='codex'?'claude':'codex',observeWriters:observe,reconcile});
  await assert.rejects(recover({adapter:foreign}),/owner-window-cross-host-unsupported/);
  assert.throws(()=>api.capture({owner:f.owner,request:{...q,workflowId:'foreign-workflow'}}),/owner-window-request-mismatch/);
  assert.throws(()=>api.capture({owner:f.owner,request:{...q,resultFile:path.join(f.dir,'foreign-result.json')}}),/owner-window-request-mismatch/);
  assert.throws(()=>api.capture({owner:f.owner,request:q,receiptCopy:q.resultFile+'.receipt.json'}),/execution-receipt-copy-unsupported/);
  actor(host,'another-current-'+host);await assert.rejects(recover(),/owner-window-host-session-changed/);actor(host,'current-execution-'+host);
  const expected=capture().observation_sha256;
  for(const suffix of ['','.returned.json','.manifest.json']){
   const file=q.resultFile+suffix;put(file,{dispatch_id:'foreign-dispatch'});assert.throws(()=>capture(),/owner-window-execution-channel-mismatch/);fs.unlinkSync(file);
  }
  const forgedReceiptFile=q.resultFile+'.receipt.json',receiptOriginal=fs.readFileSync(forgedReceiptFile),forgedReceipt=JSON.parse(receiptOriginal);
  forgedReceipt.manifest_sha256='0'.repeat(64);put(forgedReceiptFile,forgedReceipt);assert.throws(()=>capture(),/owner-window-execution-channel-mismatch/);fs.writeFileSync(forgedReceiptFile,receiptOriginal);
  const mutate=async(file,change)=>{
   const bytes=fs.existsSync(file)?fs.readFileSync(file):null;
   const raced=api.createObservedHostAdapter({hostRuntime:host,observeWriters:observe,reconcile:()=>{change(bytes);return reconcile();}});
   try{await assert.rejects(api.recover({owner:f.owner,request:q,expected,adapter:raced}),error=>typeof error.code==='string','post-measurement changes refuse');assert.equal(windows.observed(f.owner).sha256,held.sha256);}
   finally{if(bytes)fs.writeFileSync(file,bytes);else if(fs.existsSync(file))fs.unlinkSync(file);}
  };
  const runFile=runs.runFile(f.owner,'M001'),leaseFile=lease.leaseFile(f.owner,'execute-task/T01'),beginFile=controller.transactionFile(f.owner,'fixture-begin');
  await mutate(runFile,b=>{const row=JSON.parse(b);row.write_claim.generation='foreign-generation';put(runFile,row);});
  await mutate(leaseFile,b=>{const row=JSON.parse(b);row.generation='foreign-generation';put(leaseFile,row);});
  await mutate(beginFile,b=>fs.writeFileSync(beginFile,Buffer.concat([b,Buffer.from(' ')])));
  await mutate(q.planFile,b=>fs.writeFileSync(q.planFile,Buffer.concat([b,Buffer.from('\nforeign plan')])));
  await mutate(q.resultFile+'.receipt.json',b=>fs.writeFileSync(q.resultFile+'.receipt.json',Buffer.concat([b,Buffer.from(' ')])));
  await mutate(q.resultFile+'.returned.json',()=>put(q.resultFile+'.returned.json','{"retained":"new candidate"}'));
  await mutate(path.join(f.owner,'.gsd/foreign-control.json'),()=>put(path.join(f.owner,'.gsd/foreign-control.json'),'{}'));
  const lowRecover=windows.recover,fencedFile=q.resultFile+'.manifest.json';
  windows.recover=(owner,observed,attest)=>lowRecover(owner,observed,challenge=>{put(fencedFile,{dispatch_id:q.dispatchId});return attest(challenge);});
  try{await assert.rejects(recover(),/owner-window-writer-unproven/,'low-level attestation preserves its closed refusal when final fenced scope changes');assert(windows.observed(f.owner));}
  finally{windows.recover=lowRecover;fs.unlinkSync(fencedFile);}
  const staged=api.createObservedHostAdapter({hostRuntime:host,observeWriters:observe,reconcile:()=>{git(['add','same.txt'],f.a);return reconcile();}});
  fs.appendFileSync(path.join(f.a,'same.txt'),'index-only change\n');const indexExpected=capture().observation_sha256;
  await assert.rejects(api.recover({owner:f.owner,request:q,expected:indexExpected,adapter:staged}),/owner-window-recovery-conflict/);git(['restore','--staged','--','same.txt'],f.a);
  const before=execution.protectedSnapshot(f.owner),code=execution.replayState(f.a),runBytes=fs.readFileSync(runFile),leaseBytes=fs.readFileSync(leaseFile),receiptBytes=fs.readFileSync(q.resultFile+'.receipt.json');
  const result=await recover();assert.equal(result.recovered,true);assert.equal(windows.observed(f.owner),null);
  assert.deepEqual(execution.protectedSnapshot(f.owner),before);assert.deepEqual(execution.replayState(f.a),code);
  assert(fs.readFileSync(runFile).equals(runBytes));assert(fs.readFileSync(leaseFile).equals(leaseBytes));assert(fs.readFileSync(q.resultFile+'.receipt.json').equals(receiptBytes));
  const audit=JSON.parse(fs.readFileSync(result.audit_file));assert.equal(audit.outcome,'recovered');assert.equal(audit.scope.measurement_profile,'milestone-execution-coordination-v1');
  assert.equal(runs.get(f.owner,'M001').session_id,previous);assert(controller.incompleteUnits(f.owner,'M001').length,'coordination release does not complete the open begin');
  const legacy={...held.binding};delete legacy.coordination;delete legacy.host_runtime;delete legacy.host_session_sha256;
  const legacyFile=path.join(f.dir,'legacy.json');put(legacyFile,legacy);
  const oldLegacy=cp.spawnSync(process.execPath,['-e',"const fs=require('fs'),w=require(process.argv[1]);w.open(process.argv[2],JSON.parse(fs.readFileSync(process.argv[3])));process.exit(0);",path.join(__dirname,'forge-owner-transport-window.js'),f.owner,legacyFile],{encoding:'utf8',windowsHide:true});
  assert.equal(oldLegacy.status,0,oldLegacy.stderr);assert.throws(()=>capture(),/owner-window-binding-unsupported/);
  windows.recover(f.owner,windows.observed(f.owner),challenge=>({challenge_sha256:roots.digest(challenge),joined:true,possible_writers:0,reference:'fixture final cleanup after both actual children closed and synchronous legacy opener joined'}));
  console.log('PASS '+host+' actual execution orphan, retained channels, joined-only coordination release and identity/index/metadata/receipt negatives');
 }finally{
  for(const row of children)if(row.child.stdin&&!row.child.stdin.destroyed)row.child.stdin.end();await Promise.all(children.map(row=>row.join));
  const held=windows.observed(f.owner);if(held)windows.recover(f.owner,held,challenge=>({challenge_sha256:roots.digest(challenge),joined:true,possible_writers:0,reference:'fixture cleanup only after every actual ChildProcess.close'}));
  const control=windows.controlRoot(f.owner);if(fs.existsSync(control)){assert.equal(fs.realpathSync.native(path.dirname(control)),fs.realpathSync.native(require('os').tmpdir()));assert(!fs.lstatSync(control).isSymbolicLink());fs.rmSync(control,{recursive:true,force:true});}
  process.env=saved;f.cleanup();
 }
}
// Native coordination DATA is not Native enrollment/admission. All join facts
// below come from actual local ChildProcess close events, without a provider.
async function runNative(){
 const f=lab.fixture(),saved={...process.env},children=[];let held=null;
 const stopped=async row=>{if(row.child.stdin&&!row.child.stdin.destroyed)row.child.stdin.end();const result=await row.join;assert.equal(result.code,0);assert.equal(result.signal,null);return result;};
 async function childProcess(label){
  const child=cp.spawn(process.execPath,['-e',"process.stdout.write(JSON.stringify({pid:process.pid,started:String(performance.timeOrigin)})+'\\n');process.stdin.resume();"],{stdio:['pipe','pipe','pipe'],windowsHide:true});
  const row={child,closed:false,label,started:null},join=new Promise(resolve=>child.once('close',(code,signal)=>{row.closed=true;resolve({code,signal});}));row.join=join;children.push(row);let line='';const observed=await new Promise((resolve,reject)=>{child.stdout.on('data',b=>{line+=b.toString();const i=line.indexOf('\n');if(i>=0)try{resolve(JSON.parse(line.slice(0,i)));}catch(error){reject(error);}});child.once('error',reject);child.once('close',()=>{if(!line.includes('\n'))reject(Error('fixture startup missing'));});});assert.equal(observed.pid,child.pid);row.started=observed.started;return row;
 }
 try{
  const home=path.join(f.dir,'home');fs.mkdirSync(home);Object.assign(process.env,{HOME:home,USERPROFILE:home,FORGE_HOME:path.resolve(__dirname,'..')});
  const q=require('./forge-issues-429-432.test').activityRequest(f,'claude'),previous=runs.get(f.owner,'M001').session_id;
  // This recovery-only fixture names a Native request; it never invokes or
  // fabricates a genuine Native profile capability or producer witness.
  q.route={...q.route,worker_mode:'native',resolved_worker_engine:'claude',model:'claude-opus-5-5',model_resolved:'claude-opus-5-5',host_runtime:'claude'};
  const host=await childProcess('previous host'),writer=await childProcess('possible detached descendant'),relay=await childProcess('Native Node relay owner'),leaseRecord=lease.readLease(lease.leaseFile(f.owner,'execute-task/T01')).record,begin=controller.lookupRecord(f.owner,'transaction',leaseRecord.request_id),sha=roots.digest,dispatch=q.dispatchId,requestSHA=sha(q),sessionSHA=sha(previous),nonce='b'.repeat(64),invocation='a'.repeat(64);
  const directory=fs.mkdtempSync(path.join(f.dir,'forge-native-')),endpoint=process.platform==='win32'?'\\\\.\\pipe\\forge-native-'+sha(Buffer.from(directory)):path.join(directory,'owner.sock'),stat=fs.statSync(directory),attemptId='fixture-native-orphan',args={description:'Recovery DATA',subagent_type:'forge-native-files',prompt:'retained exact fixture',model:'opus',effort:'high'},seal={schema_version:1,dispatch_id:dispatch,tool:'Agent',arguments:args,invocation_sha256:invocation,binding:{request_sha256:requestSHA,dispatch_id:dispatch,arguments_sha256:sha(args),invocation_sha256:invocation}};
  const sealFile=path.join(directory,'sealed-invocation.json');put(sealFile,seal);const sealBytes=fs.readFileSync(sealFile),pointer={schema_version:1,kind:'native-host-agent-input-pointer-v1',nonce,attempt_id:attemptId,dispatch_id:dispatch,request_sha256:requestSHA,host_session_sha256:sessionSHA,claim_generation:q.claim.generation,begin_checksum:controller.recordChecksum(begin),lease_generation:leaseRecord.generation,host_pid:host.child.pid,host_started:host.started,source_sha256:sha(fs.readFileSync(path.join(__dirname,'forge-native-host-bridge.js'))),sealed_file:'sealed-invocation.json',sealed_bytes:sealBytes.length,sealed_sha256:sha(sealBytes),raw_arguments_sha256:sha({...args,prompt:'forge-native-agent-input:v1:'+nonce}),effective_arguments_sha256:sha(args)};
  const pointerFile=path.join(directory,'agent-input-pointer.json');put(pointerFile,pointer);put(path.join(directory,'attempt.json'),{schema_version:1,attempt_id:attemptId,directory,endpoint,owner_identity_sha256:'c'.repeat(64),execution_contract_sha256:sha(q.execution_contract),run_id:q.runId,claim_generation:q.claim.generation,begin_checksum:controller.recordChecksum(begin),lease_generation:leaseRecord.generation,host_session_sha256:sessionSHA,dispatch_id:dispatch,invocation_sha256:invocation,channel_identity_sha256:sha({directory,dev:stat.dev,ino:stat.ino,attempt_id:attemptId}),request_sha256:requestSHA});
  const fingerprint=require('./forge-unit-sidecar').artifactFingerprint(q),recoveryIdentity=sha(require('./forge-attempt-recovery').requestIdentity(q));put(q.resultFile+'.receipt.json',{phase:'failed',dispatch_id:dispatch,fingerprint,recovery_identity_sha256:recoveryIdentity,failure:{provider_called:false}});put(q.resultFile+'.returned.json',{dispatch_id:dispatch,retained:'DATA, never accepted'});
  const binding={kind:'unit-execution',coordination:'native-host-profile-v1',task_id:q.runId,dispatch_id:dispatch,request_sha256:requestSHA,unit_key:'execute-task/T01',request_fingerprint:fingerprint,recovery_identity_sha256:recoveryIdentity,result_file_sha256:sha(path.resolve(q.resultFile)),host_runtime:'claude',host_session_sha256:sessionSHA,begin_key:begin.idempotency_key,begin_sha256:controller.recordChecksum(begin),lease_generation:leaseRecord.generation,owner_token_sha256:sha(leaseRecord.owner_token),lease_deadline_at:leaseRecord.expires_at,native_host_relay:{protocol_version:1,kind:'native-host-live-relay',directory,endpoint,attempt_id:attemptId,dispatch_id:dispatch,request_sha256:requestSHA,host_session_sha256:sessionSHA,profile_id:'claude-agent-files-foreground-v1'}};
  // Actual relay process owns the orphan window. It receives only this private
  // fixture binding; no real host session/window is examined or recovered.
  const bindingFile=path.join(f.dir,'binding.json');put(bindingFile,binding);
  relay.child.stdin.write(''); // keep its independently tracked process alive
  const opener=cp.spawnSync(process.execPath,['-e',"const fs=require('fs'),w=require(process.argv[1]);const cap=w.open(process.argv[2],JSON.parse(fs.readFileSync(process.argv[3])));process.stdout.write('opened');",path.join(__dirname,'forge-owner-transport-window.js'),f.owner,bindingFile],{encoding:'utf8',windowsHide:true});assert.equal(opener.status,0,opener.stderr);
  // The opener really joined; the separate relay writer is still covered by
  // the exhaustive live writer proof and remains a mandatory negative below.
  held=windows.observed(f.owner);const metadata=require('./forge-lock').status(windows.controlRoot(f.owner),'owner-transport-window').metadata,relayHolder=metadata.holder_pid;
  actor('claude','current-native-recovery');const capture=()=>api.capture({owner:f.owner,request:q}),current=capture();assert.equal(current.scope.measurement_profile,'native-execution-orphan-coordination-v1');assert.equal(current.scope.request_sha256,requestSHA);assert.equal(current.scope.native_relay.host_pid,host.child.pid);assert.equal(current.scope.native_relay.host_started,host.started);assert.equal(api.inspect({owner:f.owner}).reason_code,'owner-window-request-required');
  const processRow=row=>({state:row.closed?'joined':'active',pid:row.child.pid,started:row.started,reference:'actual '+row.label+' ChildProcess.close'}),observe=challenge=>({coverage_complete:true,previous_session_sha256:sessionSHA,previous_owner_stopped:host.closed,joined:children.every(x=>x.closed),possible_writers:children.filter(x=>!x.closed).length,writers:children.map(processRow),reference:'actual private host/relay/descendant close events',native_host_process:processRow(host),native_relay_process:{state:'joined',pid:relayHolder,started:'synchronous-opener-joined',lock_generation:metadata.generation,reference:'actual synchronous opener exit0 plus detached relay writer included in writers'},native_descendants_joined:children.every(x=>x.closed)}),reconcile=()=>({reconciled:true,reference:'all measured Native channels, physical roots, index and metadata'}),adapter=api.createObservedHostAdapter({hostRuntime:'claude',observeWriters:observe,reconcile}),recover=(extra={})=>api.recover({owner:f.owner,request:q,expected:capture().observation_sha256,adapter,...extra});
  await assert.rejects(recover(),/owner-window-writer-unproven/);await stopped(host);await assert.rejects(recover(),/owner-window-writer-unproven/);await stopped(writer);await assert.rejects(recover(),/owner-window-writer-unproven/,'separate relay writer must join');await stopped(relay);
  for(const patch of [{native_host_process:{...processRow(host),started:'foreign'}},{native_relay_process:{state:'active',pid:relayHolder,started:'active',lock_generation:metadata.generation,reference:'not joined'}},{native_descendants_joined:false}]){const refused=api.createObservedHostAdapter({hostRuntime:'claude',observeWriters:challenge=>({...observe(challenge),...patch}),reconcile});await assert.rejects(recover({adapter:refused}),/owner-window-native-writers-unproven/);assert.equal(windows.observed(f.owner).sha256,held.sha256);}
  const pointerBytes=fs.readFileSync(pointerFile);fs.unlinkSync(pointerFile);assert.throws(capture,/owner-window-native-evidence-required/);fs.writeFileSync(pointerFile,pointerBytes);put(pointerFile,{...pointer,request_sha256:'d'.repeat(64)});assert.throws(capture,/owner-window-native-pointer-mismatch/);fs.writeFileSync(pointerFile,pointerBytes);
  const sealOriginal=fs.readFileSync(sealFile);fs.appendFileSync(sealFile,' ');assert.throws(capture,/owner-window-native-pointer-mismatch/);fs.writeFileSync(sealFile,sealOriginal);
  const retained=path.join(directory,'new-retained.capture'),expected=capture().observation_sha256,raced=api.createObservedHostAdapter({hostRuntime:'claude',observeWriters:observe,reconcile:()=>{put(retained,'new possible output');return reconcile();}});await assert.rejects(api.recover({owner:f.owner,request:q,expected,adapter:raced}),/owner-window-recovery-conflict/);fs.unlinkSync(retained);assert.equal(windows.observed(f.owner).sha256,held.sha256);
  const before=execution.protectedSnapshot(f.owner),code=execution.replayState(f.a),runFile=runs.runFile(f.owner,'M001'),leaseFile=lease.leaseFile(f.owner,'execute-task/T01'),preserved=[runFile,leaseFile,q.resultFile+'.receipt.json',q.resultFile+'.returned.json',...fs.readdirSync(directory).map(n=>path.join(directory,n))].map(file=>({file,bytes:fs.readFileSync(file)}));const recovered=await recover();assert.equal(recovered.recovered,true);assert.equal(windows.observed(f.owner),null);for(const row of preserved)assert(fs.readFileSync(row.file).equals(row.bytes));assert.deepEqual(execution.protectedSnapshot(f.owner),before);assert.deepEqual(execution.replayState(f.a),code);assert.equal(runs.get(f.owner,'M001').session_id,previous);assert(controller.incompleteUnits(f.owner,'M001').length);assert.equal((await recover()).status,'already-absent');console.log('PASS Native orphan coordination DATA, actual joins, retained channels/CAS and no run/lease/claim/result transfer');
 }finally{for(const row of children)if(!row.closed)await stopped(row);const seen=windows.observed(f.owner);if(seen)windows.recover(f.owner,seen,challenge=>({challenge_sha256:roots.digest(challenge),joined:true,possible_writers:0,reference:'private fixture cleanup after all actual close events'}));const control=windows.controlRoot(f.owner);if(fs.existsSync(control)){assert.equal(fs.realpathSync.native(path.dirname(control)),fs.realpathSync.native(require('os').tmpdir()));assert(!fs.lstatSync(control).isSymbolicLink());fs.rmSync(control,{recursive:true,force:true});}process.env=saved;f.cleanup();}
}

// Issue 562: a retained live Bridge owner releases ONLY coordination, and only
// after it observed the exact host identity and every observed descendant gone.
// Pure decision + activity proof checks; no live host, provider or project.
async function runHostExit(){
 const os=require('node:os');
 const saved={...process.env},root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-host-exit-')));
 for(const key of ['HOME','USERPROFILE','CODEX_HOME','CLAUDE_CONFIG_DIR','FORGE_HOME']){process.env[key]=path.join(root,key.toLowerCase());fs.mkdirSync(process.env[key],{recursive:true});}
 const bridge=require('./forge-native-host-bridge'),activity=require('./forge-protected-owner-activity'),roots=require('./forge-code-roots');
 const {hostExitStep,checkedHostExitCensus,hostExitProof,releaseOnHostExit,startHostExitSupervisor,HOST_EXIT_MIN_SPAN_MS}=bridge.hostExitInternals;
 const census=(host_present,descendants=[])=>({kind:'native-host-exit-census-v1',host_present,descendants});
 const session='00000000-0000-4000-8000-0000000000a1',bootstrap={pid:4242,started:'134406299326633580'};
 function fakeRow(extra={}){return{dispatch:'native-dispatch-a',directory:path.join(root,'spool-missing'),enrollment:{live:true,bootstrap,observation:{host_session:session}},...extra};}
 try{

 // census-shape: only the closed OS census is data.
 assert.deepEqual(checkedHostExitCensus(census(false)),census(false));
 for(const bad of [{...census(false),extra:1},{...census(false),kind:'other'},{...census('no')},census(false,[{pid:0,started:'1'}]),census(false,[{pid:1,started:'x'}]),census(false,[{pid:1,started:'1',exe:'a'}])])
  assert.throws(()=>checkedHostExitCensus(bad),e=>e.code==='native-host-exit-census');

 // decision: present host or any surviving descendant resets the confirmation run.
 let state={known:[],absent:[]};
 assert.equal(hostExitStep(state,census(true,[{pid:7,started:'134406299326633590'}]),1000).action,'wait-host');
 assert.deepEqual(state.known,[{pid:7,started:'134406299326633590'}],'observed descendants are tracked while the host lives');
 assert.equal(hostExitStep(state,census(false,[{pid:7,started:'134406299326633590'}]),2000).action,'wait-descendants','an orphaned tool child keeps the window');
 assert.equal(hostExitStep(state,census(false),3000).action,'confirm');
 assert.equal(hostExitStep(state,census(true),4000).action,'wait-host','a reappearing host resets');
 assert.equal(state.absent.length,0);
 assert.equal(hostExitStep(state,census(false),10000).action,'confirm');
 assert.equal(hostExitStep(state,census(false),10000+HOST_EXIT_MIN_SPAN_MS-1).action,'confirm','span below the minimum is not enough');
 const released=hostExitStep(state,census(false),10000+HOST_EXIT_MIN_SPAN_MS);
 assert.equal(released.action,'release');assert.equal(released.observations.length,3);
 assert(released.observations.every(r=>r.host_present===false&&r.descendants===0));
 const overflow={known:[],absent:[{observed_at:1,host_present:false,descendants:0}]};
 assert.equal(hostExitStep(overflow,census(false,Array.from({length:257},(_,i)=>({pid:i+10,started:'1'}))),9).action,'wait-overflow');
 assert.equal(overflow.absent.length,0,'an overflowing tree is never treated as empty');
 const clock={known:[],absent:[]};hostExitStep(clock,census(false),50);
 assert.throws(()=>hostExitStep(clock,census(false),50),e=>e.code==='native-host-exit-clock');

 // activity proof: the Bridge proof is accepted only for the bound dispatch/session.
 const row=fakeRow(),proof=hostExitProof(row,released.observations),expected={dispatch_id:'native-dispatch-a',host_session_sha256:roots.digest(session)};
 assert.equal(activity.hostExitReleaseProof(proof,expected).reference,'native-host-exit:native-dispatch-a:'+proof.census_sha256);
 const mutate=fn=>{const copy=structuredClone(proof);fn(copy);return copy;};
 for(const[bad,code]of [
  [mutate(p=>{p.dispatch_id='other';}),'native-owner-host-exit-proof-binding'],
  [mutate(p=>{p.host_session_sha256=roots.digest('foreign');}),'native-owner-host-exit-proof-binding'],
  [mutate(p=>{p.extra=true;}),'native-owner-host-exit-proof-shape'],
  [mutate(p=>{p.observations[1].host_present=true;}),'native-owner-host-exit-proof-observations'],
  [mutate(p=>{p.observations[1].descendants=1;}),'native-owner-host-exit-proof-observations'],
  [mutate(p=>{p.observations=[p.observations[0]];}),'native-owner-host-exit-proof-observations'],
  [mutate(p=>{p.observations[2].observed_at=p.observations[1].observed_at;}),'native-owner-host-exit-proof-observations'],
  [mutate(p=>{p.observations=p.observations.slice(0,2);p.observations[1].observed_at=p.observations[0].observed_at+1;p.census_sha256=roots.digest(p.observations);}),'native-owner-host-exit-proof-span'],
  [mutate(p=>{p.census_sha256='0'.repeat(64);}),'native-owner-host-exit-proof-census'],
 ])assert.throws(()=>activity.hostExitReleaseProof(bad,expected),e=>e.code===code,code);

 // release: activity receives the proof once; publication state keeps its window.
 const calls=[];const released2=releaseOnHostExit(fakeRow({activity:{releaseAfterHostExit(p){calls.push(p);return activity.hostExitReleaseProof(p,expected);}}}),released.observations);
 assert.equal(released2.status,'released');assert.equal(calls.length,1);assert.equal(calls[0].host_pid,bootstrap.pid);
 const pending=fakeRow({receipt:{record:{}},activity:{releaseAfterHostExit(){throw Error('must not release');}}});
 assert.equal(releaseOnHostExit(pending,released.observations).status,'retained-publication');
 const refused=releaseOnHostExit(fakeRow({activity:{releaseAfterHostExit(){throw Object.assign(Error('x'),{code:'protected-owner-authority-changed'});}}}),released.observations);
 assert.equal(refused.status,'refused');assert.equal(refused.error.code,'protected-owner-authority-changed');
 assert.equal(releaseOnHostExit(fakeRow(),released.observations).status,'no-window','an owner that never opened a window simply ends');

 // supervisor: fixture rows are never supervised; a live row exits only after release.
 assert.equal(startHostExitSupervisor({enrollment:{live:false}}),null);
 const script=[census(true),census(false),census(false)];let t=0,exited=0,closed=0;
 const live=fakeRow({server:{close(){closed++;}},activity:{releaseAfterHostExit:p=>activity.hostExitReleaseProof(p,expected)}});
 startHostExitSupervisor(live,{census:()=>script.shift(),now:()=>(t+=HOST_EXIT_MIN_SPAN_MS),exit:()=>{exited++;}});
 try{live.hostExitTick();live.hostExitTick();assert.equal(exited+closed,0,'one absence is not an exit');live.hostExitTick();}
 finally{clearInterval(live.hostExitTimer);}
 assert.equal(live.hostExit.status,'released');assert.equal(closed,1);
 await new Promise(resolve=>setTimeout(resolve,1100));assert.equal(exited,1);
 const flaky=fakeRow({activity:{releaseAfterHostExit(){throw Error('must not release');}}});let n=0;
 startHostExitSupervisor(flaky,{census:()=>{n++;if(n===2)throw Object.assign(Error('os'),{code:'native-host-os-observation-refused'});return census(false);},now:()=>(t+=HOST_EXIT_MIN_SPAN_MS),exit:()=>{throw Error('must not exit');}});
 try{flaky.hostExitTick();flaky.hostExitTick();flaky.hostExitTick();assert.equal(flaky.hostExit,undefined,'an observation failure never counts as absence');}
 finally{clearInterval(flaky.hostExitTimer);}

 // structure: the activity path cannot borrow live profile authority or publish.
 const source=fs.readFileSync(require.resolve('./forge-protected-owner-activity'),'utf8');
 const body=source.slice(source.indexOf('releaseAfterHostExit(proof) {'),source.indexOf('assertSettled() {',source.indexOf('releaseAfterHostExit(proof) {')));
 assert(body.includes("fail('native-owner-host-exit-publication-pending')"));assert(body.includes('sameActorClaim()'));
 for(const forbidden of ['assertLive(','syncProfile(','observePublication','controller.','begin.'])assert(!body.includes(forbidden),forbidden);
 const bridgeSource=fs.readFileSync(require.resolve('./forge-native-host-bridge'),'utf8');
 assert(/startServer\(row\)[\s\S]{0,200}startHostExitSupervisor\(row\)/.test(bridgeSource),'owner starts supervision once its endpoint listens');
 assert(bridgeSource.includes("exclude:process.pid"),'the owner never counts its own subtree as a host writer');
 console.log('forge-native-host-bridge host-exit release tests passed');
 }finally{process.env=saved;fs.rmSync(root,{recursive:true,force:true});}
}

(async()=>{if(process.argv.includes('--native-orphan-only'))await runNative();else if(process.argv.includes('--host-exit-only'))await runHostExit();else{for(const host of ['codex','claude'])await run(host);await runNative();await runHostExit();}})().catch(error=>{console.error(error);process.exitCode=1;});
