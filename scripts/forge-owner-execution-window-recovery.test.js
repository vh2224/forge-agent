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
// The actual anchor producer and verifier run in both fixture processes.
// Only the Windows observation and private key stores are DATA substitutions.
function installSidecarBootData(scripts, data) {
 const Module=require('node:module'),crypto=require('node:crypto'),file=path.join(scripts,'forge-native-boot-recovery.js');
 const previous=require.cache[file],fixture=new Module(file,module);
 fixture.filename=file;
 fixture.paths=Module._nodeModulePaths(scripts);
 const sid='fixture-sidecar-user',sidHash=crypto.createHash('sha256').update(sid).digest('hex');
 fixture.__fixture={
  observe(scope, hostPID){
   assert(Array.isArray(scope.code_states));
   const requestedPids=[...new Set([process.pid,hostPID].filter(pid=>Number.isSafeInteger(pid)&&pid>0))];
   return{boot_id:data.boot_id,uptime_ms:data.uptime_ms,machine_sha256:data.machine_sha256,
    sid_sha256:sidHash,root_identity_sha256:data.physical_roots_sha256,
    processes:requestedPids.map(pid=>({pid,started:'133485408000000000',sid}))};
  },
  key(){return Buffer.alloc(32,13);},
 };
 let source=fs.readFileSync(file,'utf8');
 function substitute(start,end,body) {
  const from=source.indexOf(start),to=source.indexOf(end,from);
  assert(from>=0&&to>from);
  source=source.slice(0,from)+body+'\n'+source.slice(to);
 }
 substitute('function observe(scope,hostPID=0){','function key(',
  'function observe(scope,hostPID=0){return module.__fixture.observe(scope,hostPID);}');
 substitute('function key(create,sid){','function mac(',
  'function key(create,sid){return module.__fixture.key(create,sid);}');
 fixture._compile(source,file);
 fixture.loaded=true;
 require.cache[file]=fixture;
 return()=>{
  if(previous)require.cache[file]=previous;
  else delete require.cache[file];
 };
}

async function runSvnSidecar(administrative=false) {
 const f=lab.fixture('svn'),saved={...process.env},limits=require('./forge-vcs').SVN_STRICT_POLICY;
 let producer,joined;
 try {
  const home=path.join(f.dir,'home');fs.mkdirSync(home);
  Object.assign(process.env,{HOME:home,USERPROFILE:home,FORGE_HOME:path.resolve(__dirname,'..')});
  const q=require('./forge-issues-429-432.test').activityRequest(f,'codex');
  const requestFile=path.join(f.dir,'request.json'),producerFile=path.join(f.dir,'producer.cjs');
  put(requestFile,q);
  const boot={boot_id:7,uptime_ms:'600000',machine_sha256:'1'.repeat(64),physical_roots_sha256:'2'.repeat(64)};
  const bootSetup=administrative?`(${installSidecarBootData.toString()})(s,${JSON.stringify(boot)});`:'';
  if(administrative){
   const attempt=require('./forge-attempt-recovery');
   put(q.resultFile+'.recovery.json',{schema_version:2,budget:'tier-ceiling',started_at:Date.now(),
    unit:'execute-task/T01',attempts:[],pending_questions:[],request_identity_sha256:roots.digest(attempt.requestIdentity(q)),
    reservations:[{route_key:'retained-fixture-destination'}]});
  }
  put(producerFile,`const fs=require('fs'),path=require('path'),assert=require('node:assert/strict'),s=process.argv[2],q=JSON.parse(fs.readFileSync(process.argv[3]));${bootSetup}require(path.join(s,'forge-protected-owner-activity')).withExecutionActivity(q,${JSON.stringify({captureSidecarRetirementOrigin:administrative})},async()=>{require(path.join(s,'forge-unit-sidecar')).beginArtifactAttempt(q);process.exit(0);}).catch(e=>{console.error(e.code||e.message);process.exitCode=1;});`);
  const large=path.join(f.a,'unrelated.bin');put(large,administrative?'preserved fixture data\n':'');
  if(!administrative)fs.truncateSync(large,limits.maxFileBytes+1);
  producer=cp.spawn(process.execPath,[producerFile,__dirname,requestFile],{stdio:['ignore','ignore','pipe'],env:{...process.env},windowsHide:true});
  let stderr='';producer.stderr.setEncoding('utf8');producer.stderr.on('data',chunk=>{stderr+=chunk;});
  const joinedProducer=await new Promise(resolve=>producer.once('close',(code,signal)=>resolve({code,signal})));
  joined=true;assert.equal(joinedProducer.code,0,stderr);assert.equal(joinedProducer.signal,null);

  const held=windows.observed(f.owner),receiptFile=q.resultFile+'.receipt.json';
  const files=[receiptFile,runs.runFile(f.owner,'M001'),lease.leaseFile(f.owner,'execute-task/T01'),q.planFile];
  const original=files.map(file=>fs.readFileSync(file));
  assert.equal(JSON.parse(original[0]).phase,'started');
  assert.equal(runs.get(f.owner,'M001').session_id,process.env.CODEX_THREAD_ID);
  const ownerBefore=execution.protectedSnapshot(f.owner);
  const assertHeld=()=>{
   assert.equal(windows.observed(f.owner).sha256,held.sha256);
   assert.deepEqual(files.map(file=>fs.readFileSync(file)),original);
   assert.deepEqual(execution.protectedSnapshot(f.owner),ownerBefore);
  };
  const options={owner:f.owner,request:q};
  if(administrative){await testAdministrativeSidecar(f,q,held,files,original,ownerBefore,large,boot);return;}
  // The strict inventory must refuse before even reading the large dirty file.
  let blocked,largeFileRead=false;
  const readFile=fs.readFileSync;
  fs.readFileSync=function(file,...args){
   if(file===large){largeFileRead=true;throw new Error('fixture prevented a read before bounded inventory');}
   return readFile.call(this,file,...args);
  };
  try{blocked=api.inspect(options);}finally{fs.readFileSync=readFile;}
  assert.equal(largeFileRead,false,'owner recovery must not pre-read the unversioned file before the bounded snapshot');
  assert.equal(blocked.status,'held');assert.equal(blocked.recovery,'blocked');
  assert.equal(blocked.reason_code,'svn-snapshot-limit');assert.equal(blocked.root_id,'alpha');
  assert.equal(blocked.observation_sha256,null);
  assert.equal(blocked.snapshot_diagnostic.stage,'inventory');
  assert.equal(blocked.snapshot_diagnostic.limits.maxFileBytes,limits.maxFileBytes);
  assert(blocked.snapshot_diagnostic.inventory_bytes>=limits.maxFileBytes+1);
  assert(!JSON.stringify(blocked).includes('unrelated.bin'));
  const cli=cp.spawnSync(process.execPath,[path.join(__dirname,'forge-doctor.js'),'--owner-window','--cwd',f.owner,'--request',requestFile,'--json'],{encoding:'utf8',windowsHide:true});
  assert.equal(cli.status,1,cli.stderr);assert.deepEqual(JSON.parse(cli.stdout).snapshot_diagnostic.limits,blocked.snapshot_diagnostic.limits);
  let observations=0;
  const lockGeneration=require('./forge-lock').status(windows.controlRoot(f.owner),'owner-transport-window').metadata.generation;
  const observe=challenge=>{
   observations++;
   assert.deepEqual(challenge.previous_coordinator,{pid:producer.pid,lock_generation:lockGeneration});
   return {coverage_complete:true,previous_session_sha256:challenge.scope.previous_host_session_sha256,previous_owner_stopped:joined,
    writers:[{state:'joined',reference:'actual fixture ChildProcess.close'}],joined:true,possible_writers:0,reference:'joined fixture coordinator',
    previous_coordinator:{pid:producer.pid,lock_generation:lockGeneration,state:'joined',reference:'observed producer ChildProcess.close'}};
  };
  const reconcile=()=>({reconciled:true,reference:'fixture exact root and channel reconciliation'});
  const adapter=api.createObservedHostAdapter({hostRuntime:'codex',observeWriters:observe,reconcile});
  await assert.rejects(api.recover({...options,adapter,expected:blocked.observation_sha256}),{code:'svn-snapshot-limit'});
  assert.equal(observations,0);assertHeld();

  // Use a small file and deliberately small limit to test full remeasurement
  // after an explicit increase without hashing a 512 MiB fixture on every CAS.
  fs.truncateSync(large,64);
  const constrained={...options,svnSnapshotLimits:{maxFileBytes:32}};
  assert.equal(api.inspect(constrained).reason_code,'svn-snapshot-limit');
  const short={...options,svnSnapshotLimits:{maxFileBytes:128,timeoutMs:1}};
  const timeout=api.inspect(short);
  assert.equal(timeout.status,'held');
  assert.equal(timeout.reason_code,'svn-snapshot-timeout');
  assert.equal(timeout.snapshot_diagnostic.budget_ms,1);
  assert.equal(timeout.observation_sha256,null);
  const full={...options,svnSnapshotLimits:{maxFileBytes:128,timeoutMs:3600_000}};
  const expected=api.inspect(full).observation_sha256;assert.match(expected,/^[a-f0-9]{64}$/);
  assert.throws(()=>api.inspect({...options,svnSnapshotLimits:{unbounded:true}}),{code:'svn-snapshot-policy-invalid'});
  for(const timeoutMs of [0,3600_001,1.5]){
   assert.throws(()=>api.inspect({...options,svnSnapshotLimits:{timeoutMs}}),{code:'svn-snapshot-policy-invalid'});
  }
  const differentBudget={...full,svnSnapshotLimits:{...full.svnSnapshotLimits,timeoutMs:120_000}};
  await assert.rejects(api.recover({...differentBudget,adapter,expected}),{code:'owner-window-recovery-conflict'});
  assert.equal(observations,0);
  const wrongGeneration=api.createObservedHostAdapter({hostRuntime:'codex',observeWriters:challenge=>{
   const proof=observe(challenge);proof.previous_coordinator.lock_generation='foreign';return proof;
  },reconcile});
  await assert.rejects(api.recover({...full,adapter:wrongGeneration,expected}),{code:'owner-window-previous-coordinator-unproven'});
  assertHeld();
  const raced=api.createObservedHostAdapter({hostRuntime:'codex',observeWriters:observe,reconcile:()=>{
   fs.writeFileSync(large,Buffer.alloc(64,7));return reconcile();
  }});
  await assert.rejects(api.recover({...full,adapter:raced,expected}),{code:'owner-window-recovery-conflict'});
  assertHeld();fs.writeFileSync(large,Buffer.alloc(64));
  if(process.platform!=='win32'){
   const mode=fs.statSync(large).mode&0o777;
   fs.chmodSync(large,mode^0o100);
   assert.notEqual(api.inspect(full).observation_sha256,expected,'mode-only change is part of the SVN observation');
   fs.chmodSync(large,mode);
  }
  const result=await require('./forge-doctor').recoverOwnerWindow({...full,adapter,expected});
  assert.equal(result.recovered,true);assert.equal(windows.observed(f.owner),null);
  assert.deepEqual(files.map(file=>fs.readFileSync(file)),original);
  assert.deepEqual(execution.protectedSnapshot(f.owner),ownerBefore);
  assert(fs.readFileSync(large).equals(Buffer.alloc(64)));
  assert(controller.incompleteUnits(f.owner,'M001').length);
  const audit=JSON.parse(fs.readFileSync(result.audit_file,'utf8'));
  assert.deepEqual(audit.scope.svn_snapshot_limits,full.svnSnapshotLimits);
  assert.equal(audit.scope.code_states.find(root=>root.root_id==='alpha').start_sha,'1');
  assert.equal(audit.previous_coordinator_reference,'observed producer ChildProcess.close');
  console.log('PASS SVN sidecar inventory refusal, complete remeasurement and joined same-session coordination recovery');
 } finally {
  const held=windows.observed(f.owner);
  if(held&&joined&&!administrative)windows.recover(f.owner,held,challenge=>({challenge_sha256:roots.digest(challenge),joined:true,possible_writers:0,reference:'private fixture cleanup after actual producer close'}));
  const control=windows.controlRoot(f.owner);
  // For the intentionally interrupted administrative fixture, cleanup is
  // separate from recovery and only removes our private lab after an actual join.
  if(fs.existsSync(control)&&(!windows.observed(f.owner)||(administrative&&joined))){
   assert.equal(fs.realpathSync.native(path.dirname(control)),fs.realpathSync.native(require('os').tmpdir()));
   assert(!fs.lstatSync(control).isSymbolicLink());fs.rmSync(control,{recursive:true,force:true});
  }
  process.env=saved;f.cleanup();
 }
}

async function testAdministrativeSidecar(f,q,held,files,original,ownerBefore,dirty,boot){
 const doctor=require('./forge-doctor'),osRuntime=require('./forge-legacy-preparation-retirement');
 const originalOS=osRuntime.observeLocalWindows,locks=require('./forge-lock'),control=windows.controlRoot(f.owner);
 const lockDir=locks.lockPath(control,'owner-transport-window'),metadata=locks.status(control,'owner-transport-window').metadata;
 const bootMs=metadata.acquired_at+30000,postBoot={...boot,boot_id:8,uptime_ms:'1000'};
 const restoreBoot=installSidecarBootData(__dirname,postBoot);
 const bindingFile=path.join(lockDir,'binding.json'),bindingBytes=fs.readFileSync(bindingFile);
 const originalBinding=JSON.parse(bindingBytes);
 assert.match(originalBinding.sidecar_boot_anchor.mac,/^[a-f0-9]{64}$/);
 const dirtyBytes=fs.readFileSync(dirty),stateFile=q.resultFile+'.recovery.json';
 const unit='execute-task/T01';
 const stateBytes=fs.readFileSync(stateFile),begin=controller.lookupRecord(f.owner,'transaction',metadata.request_id||held.binding.begin_key);
 let reused=false,writerMode='complete',changes=null,writerChanges=null,authorization=true,clock=0,fenced=false,invokeFence=true;
 osRuntime.observeLocalWindows=async scope=>{
  assert(scope.code_states.some(root=>root.path===f.a));
  return{kind:'actual-local-windows-os-observation',machine_sha256:postBoot.machine_sha256,
   physical_roots_sha256:postBoot.physical_roots_sha256,boot_ms:bootMs,
   monotonic_ns:String(++clock),processes:reused?[{pid:metadata.holder_pid,started_ms:bootMs+3000}]:[]};
 };
 const adapter=doctor.createSidecarRetirementAdapter({
  async withQuiescedWriters(challenge,action){
   if(!invokeFence)return;
   assert.equal(fenced,false);
   fenced=true;
   try{return await action();}finally{fenced=false;}
  },
  observeCurrentWriters(challenge,observation){
   assert(fenced,'writer observation must occur within the host fence');
   writerChanges?.();
   return{challenge_sha256:roots.digest(challenge),actor_sha256:roots.digest(challenge.actor),scope_sha256:challenge.scope_sha256,
   processes_sha256:writerMode==='foreign-census'?'f'.repeat(64):observation.processes_sha256,
   observation_kind:'live-current-host-writer-reconciliation',coverage_complete:true,relaunch_fenced:true,unknown:writerMode==='unknown'?['unknown relay']:[],
   live_writers:writerMode==='active'?[{pid:42}]:[],joined_current_writers:[],reference:'fixture census',native_agents_observation_reference:'fixture dispatch inventory'};},
  reconcile(challenge){assert(fenced);changes?.();return{scope_sha256:challenge.scope_sha256,reconciled:true,reference:'fixture exact owner and SVN roots'};},
  authorize(challenge){return{source:'user-text',challenge_sha256:roots.digest(challenge),outcome:authorization?'retire-coordination':'deny',reference:'fixture authorization for the exact window'};},
 });
 const options={owner:f.owner,request:q,adapter,svnSnapshotLimits:{timeoutMs:120_000}};
 const inspect=()=>doctor.inspectSidecarRetirement(options);
 try{
  const withoutAnchor={...originalBinding};delete withoutAnchor.sidecar_boot_anchor;
  put(bindingFile,withoutAnchor);
  await assert.rejects(inspect(),{code:'sidecar-retirement-preboot-anchor-required'});
  put(bindingFile,{...originalBinding,sidecar_boot_anchor:{...originalBinding.sidecar_boot_anchor,mac:'0'.repeat(64)}});
  await assert.rejects(inspect(),{code:'sidecar-retirement-origin-authentication'});
  fs.writeFileSync(bindingFile,bindingBytes);
  postBoot.boot_id=7;await assert.rejects(inspect(),{code:'sidecar-retirement-later-boot-required'});postBoot.boot_id=8;
  postBoot.physical_roots_sha256='9'.repeat(64);
  await assert.rejects(inspect(),{code:'sidecar-retirement-origin-machine-or-roots'});
  postBoot.physical_roots_sha256=boot.physical_roots_sha256;
  reused=true;await assert.rejects(inspect(),/sidecar.*(epoch|coordinator|pid)/);reused=false;
  await assert.rejects(doctor.inspectSidecarRetirement({...options,svnSnapshotLimits:{maxFileBytes:4}}),{code:'svn-snapshot-limit'});
  await assert.rejects(doctor.inspectSidecarRetirement({...options,adapter:{...adapter}}),{code:'sidecar-retirement-live-host-required'});
  const inspection=await inspect();assert.equal(inspection.historical_join,'not-observed');assert.match(inspection.scope_sha256,/^[a-f0-9]{64}$/);
  const apply=(expected=inspection.scope_sha256)=>doctor.retireSidecarWindow({...options,expected});
  await assert.rejects(doctor.retireSidecarWindow({...options,svnSnapshotLimits:{timeoutMs:180_000},expected:inspection.scope_sha256}),
   {code:'sidecar-retirement-observation-changed'});
  authorization=false;await assert.rejects(apply(),{code:'sidecar-retirement-decision-required'});authorization=true;
  invokeFence=false;await assert.rejects(apply(),/sidecar.*fenc/);invokeFence=true;
  writerMode='foreign-census';await assert.rejects(apply(),/sidecar.*writ/);
  for(const mode of ['unknown','active']){
   writerMode=mode;await assert.rejects(apply(),{code:'legacy-retirement-current-writer-unmeasured'});
  }
  writerMode='complete';
  put(q.resultFile+'.returned.json','{}');await assert.rejects(apply(),{code:'sidecar-retirement-output-retained'});fs.unlinkSync(q.resultFile+'.returned.json');
  put(files[0],{...JSON.parse(original[0]),saved_candidate:{result:{fixture:true}}});
  try{await assert.rejects(apply(),{code:'sidecar-retirement-output-retained'});}finally{fs.writeFileSync(files[0],original[0]);}
  changes=()=>fs.writeFileSync(dirty,'late dirty write');await assert.rejects(apply(),{code:'sidecar-retirement-observation-changed'});
  fs.writeFileSync(dirty,dirtyBytes);
  changes=()=>fs.appendFileSync(stateFile,' ');await assert.rejects(apply(),{code:'sidecar-retirement-observation-changed'});
  fs.writeFileSync(stateFile,stateBytes);changes=null;
  writerChanges=()=>fs.writeFileSync(dirty,'unreconciled write during the census');
  try{await assert.rejects(apply(),{code:'sidecar-retirement-observation-changed'});}
  finally{writerChanges=null;fs.writeFileSync(dirty,dirtyBytes);}
  assert.equal(windows.observed(f.owner).sha256,held.sha256);
  assert.deepEqual(files.map(file=>fs.readFileSync(file)),original);
  const rename=fs.renameSync;
  fs.renameSync=(from,to)=>{if(from===lockDir&&path.basename(to).startsWith('sidecar-retired-'))throw Object.assign(new Error('fixture interruption before rename'),{code:'EACCES'});return rename(from,to);};
  try{await assert.rejects(apply(),{code:'EACCES'});}finally{fs.renameSync=rename;}
  assert.equal(windows.observed(f.owner).sha256,held.sha256);
  assert.throws(()=>windows.recover(f.owner,held,()=>assert.fail('ordinary join adapter must not be invoked')),{code:'sidecar-retirement-intent-held'});
  const unlink=fs.unlinkSync;
  fs.unlinkSync=file=>{if(path.basename(file)==='sidecar-retirement-pending.json')throw Object.assign(new Error('fixture readback interruption'),{code:'EACCES'});return unlink(file);};
  try{await assert.rejects(apply(),{code:'EACCES'});}finally{fs.unlinkSync=unlink;}
  assert.equal(windows.observed(f.owner),null);
  assert.throws(()=>windows.withMutation(f.owner,()=>assert.fail('partial retirement cannot admit a new writer')),{code:'sidecar-retirement-readback-pending'});
  const originalLease=lease.readLease(lease.leaseFile(f.owner,unit)).record;
  const successor={milestone:'M001',unit,begin_key:begin.idempotency_key,lease_generation:originalLease.generation,
   owner_token:originalLease.owner_token,host_runtime:'codex',run_id:'M001',claim:q.claim};
  assert.throws(()=>controller.admitAttemptSuccessor(f.owner,successor),{code:'sidecar-retirement-readback-pending'});
  await assert.rejects(apply('f'.repeat(64)),/sidecar-retirement-(readback-pending|observation-changed)/);
  fs.appendFileSync(stateFile,' ');
  try{await assert.rejects(apply(),/sidecar-retirement-(readback-pending|observation-changed)/);}
  finally{fs.writeFileSync(stateFile,stateBytes);}
  assert.throws(()=>windows.withMutation(f.owner,()=>assert.fail('drift cannot clear the pending fence')),{code:'sidecar-retirement-readback-pending'});
  const retired=await apply();assert.equal(retired.status,'retired');
  const audit=JSON.parse(fs.readFileSync(retired.audit_file));assert.equal(audit.historical_join,'not-observed');assert.equal(audit.original_provider_called,'unknown');
  assert.equal(audit.measurement.reservation.begin_sha256,controller.recordChecksum(begin));
  assert.equal(audit.measurement.reservation.state_sha256,roots.digest(stateBytes));
  assert.deepEqual(files.map(file=>fs.readFileSync(file)),original);
  assert.deepEqual(execution.protectedSnapshot(f.owner),ownerBefore);
  assert(fs.readFileSync(stateFile).equals(stateBytes)&&fs.readFileSync(dirty).equals(dirtyBytes));
  assert.throws(()=>windows.open(f.owner,held.binding),{code:'sidecar-boot-anchor-input-forbidden'});
  assert.throws(()=>windows.open(f.owner,withoutAnchor),{code:'sidecar-retirement-dispatch-retired'});
  const sidecar=require('./forge-unit-sidecar');
  assert.throws(()=>sidecar.beginArtifactAttempt(q),{code:'sidecar-retirement-dispatch-retired'});
  assert.throws(()=>sidecar.failArtifactAttempt(q,'fixture-late-failure'),{code:'sidecar-retirement-dispatch-retired'});
  await assert.rejects(sidecar.acceptArtifactResult(q,{}),{code:'sidecar-retirement-dispatch-retired'});
  assert(controller.incompleteUnits(f.owner,'M001').some(record=>record.idempotency_key===begin.idempotency_key));
  assert.throws(()=>controller.admitAttemptSuccessor(f.owner,{...successor,lease_generation:'foreign-generation'}),
  {code:'attempt-successor-generation-changed'},'retirement does not manufacture controller admission');
  const admitted=controller.admitAttemptSuccessor(f.owner,successor);
  assert.equal(admitted.admitted,true);assert.equal(admitted.provider_called,false);
  assert.deepEqual(files.map(file=>fs.readFileSync(file)),original);
  console.log('PASS administrative Sidecar isolated SVN, boot/census DATA, exact reservation, interruption fences and preserved controller gates');
 }finally{osRuntime.observeLocalWindows=originalOS;restoreBoot();}
}

// Native coordination DATA is not Native enrollment/admission. All join facts
// below come from actual local ChildProcess close events, without a provider.
function retainLargeSvnCensus(resultFile, codeDir) {
 const {SVN_STRICT_POLICY,validateSvnStrictSnapshot}=require('./forge-vcs');
 const repository='file:///forge-census-fixture',propertiesHash=roots.digest('[]');
 const material={code_dir:codeDir,svnversion:'1',inventory:[{path:'',kind:'dir',revision:'1',url:repository,repository_root:repository,uuid:'fixture-svn',wc_root:codeDir,depth:'infinity'}]};
 const baseline={vcs:'svn',ok:true,version:1,...material,observed_svnversion:'1',local_nodes:[],fingerprint:roots.digest(JSON.stringify(material))};
 const entries=[{path:'',kind:'dir',hash:null,properties_hash:propertiesHash,status:{item:'normal',props:'none'}}];
 const emptyHash=roots.digest(Buffer.alloc(0)),nameTail='a'.repeat(165)+'.txt';
 for(let i=0;i<52_000;i++)entries.push({path:`fixture-${String(i).padStart(5,'0')}-${nameTail}`,kind:'file',hash:emptyHash,properties_hash:propertiesHash,status:{item:'unversioned',props:'none'}});
 const census={vcs:'svn',ok:true,entries,coverage:{version:2,complete:true,scope:'all-local-descendants',code_dir:codeDir,
  links:'opaque-no-follow',ignored:true,properties:true,administrative_exclusion:'.svn',policy:SVN_STRICT_POLICY,
  count:entries.length,bytes:0,fingerprint:roots.digest(JSON.stringify(entries))},baseline};
 assert(validateSvnStrictSnapshot(census));
 const contents=Buffer.from(JSON.stringify(census)),sha256=roots.digest(contents),file=resultFile+'.svn-state.'+sha256+'.json';
 assert(contents.length>require('./forge-native-host-bridge').LIMIT.aggregate);
 fs.writeFileSync(file,contents,{flag:'wx'});
 return {file,kind:'file',sha256,bytes:contents.length};
}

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
  const directory=fs.mkdtempSync(path.join(f.dir,'forge-native-'));
  q.resultFile=path.join(directory,'native-result');
  const census=retainLargeSvnCensus(q.resultFile,f.a);
  put(q.resultFile+'.manifest.json',{request:q,prepared:{snapshots:[{svn_state_ref:{sha256:census.sha256,bytes:census.bytes}}]}});
  const host=await childProcess('previous host'),writer=await childProcess('possible detached descendant'),relay=await childProcess('Native Node relay owner'),leaseRecord=lease.readLease(lease.leaseFile(f.owner,'execute-task/T01')).record,begin=controller.lookupRecord(f.owner,'transaction',leaseRecord.request_id),sha=roots.digest,dispatch=q.dispatchId,requestSHA=sha(q),sessionSHA=sha(previous),nonce='b'.repeat(64),invocation='a'.repeat(64);
  const endpoint=process.platform==='win32'?'\\\\.\\pipe\\forge-native-'+sha(Buffer.from(directory)):path.join(directory,'owner.sock'),stat=fs.statSync(directory),attemptId='fixture-native-orphan',args={description:'Recovery DATA',subagent_type:'forge-native-files',prompt:'retained exact fixture',model:'opus',effort:'high'},seal={schema_version:1,dispatch_id:dispatch,tool:'Agent',arguments:args,invocation_sha256:invocation,binding:{request_sha256:requestSHA,dispatch_id:dispatch,arguments_sha256:sha(args),invocation_sha256:invocation}};
  // The real bridge writes these attempt/pointer fields with its key-sorted
  // digest. A fixture that reused roots.digest hid a recovery that could never
  // accept a genuine Native attempt (owner-window-native-attempt-mismatch).
  const produced=require('./forge-native-host-bridge').bridgeDigest;
  for(const value of [q.execution_contract,{directory,dev:stat.dev,ino:stat.ino,attempt_id:attemptId},args])assert.notEqual(produced(value),sha(value),'fixture must distinguish the producer digest');
  const sealFile=path.join(directory,'sealed-invocation.json');put(sealFile,seal);const sealBytes=fs.readFileSync(sealFile),pointer={schema_version:1,kind:'native-host-agent-input-pointer-v1',nonce,attempt_id:attemptId,dispatch_id:dispatch,request_sha256:requestSHA,host_session_sha256:sessionSHA,claim_generation:q.claim.generation,begin_checksum:controller.recordChecksum(begin),lease_generation:leaseRecord.generation,host_pid:host.child.pid,host_started:host.started,source_sha256:sha(fs.readFileSync(path.join(__dirname,'forge-native-host-bridge.js'))),sealed_file:'sealed-invocation.json',sealed_bytes:sealBytes.length,sealed_sha256:sha(sealBytes),raw_arguments_sha256:produced({...args,prompt:'forge-native-agent-input:v1:'+nonce}),effective_arguments_sha256:produced(args)};
  const pointerFile=path.join(directory,'agent-input-pointer.json');put(pointerFile,pointer);put(path.join(directory,'attempt.json'),{schema_version:1,attempt_id:attemptId,directory,endpoint,owner_identity_sha256:'c'.repeat(64),execution_contract_sha256:produced(q.execution_contract),run_id:q.runId,claim_generation:q.claim.generation,begin_checksum:controller.recordChecksum(begin),lease_generation:leaseRecord.generation,host_session_sha256:sessionSHA,dispatch_id:dispatch,invocation_sha256:invocation,channel_identity_sha256:produced({directory,dev:stat.dev,ino:stat.ino,attempt_id:attemptId}),request_sha256:requestSHA});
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
  assert.deepEqual(current.scope.native_relay.channels.find(row=>row.file===census.file),census);
  assert.equal(current.scope.coverage.artifacts_accepted,false);
  const processRow=row=>({state:row.closed?'joined':'active',pid:row.child.pid,started:row.started,reference:'actual '+row.label+' ChildProcess.close'}),observe=challenge=>({coverage_complete:true,previous_session_sha256:sessionSHA,previous_owner_stopped:host.closed,joined:children.every(x=>x.closed),possible_writers:children.filter(x=>!x.closed).length,writers:children.map(processRow),reference:'actual private host/relay/descendant close events',native_host_process:processRow(host),native_relay_process:{state:'joined',pid:relayHolder,started:'synchronous-opener-joined',lock_generation:metadata.generation,reference:'actual synchronous opener exit0 plus detached relay writer included in writers'},native_descendants_joined:children.every(x=>x.closed)}),reconcile=()=>({reconciled:true,reference:'all measured Native channels, physical roots, index and metadata'}),adapter=api.createObservedHostAdapter({hostRuntime:'claude',observeWriters:observe,reconcile}),recover=(extra={})=>api.recover({owner:f.owner,request:q,expected:capture().observation_sha256,adapter,...extra});
  await assert.rejects(recover(),/owner-window-writer-unproven/);await stopped(host);await assert.rejects(recover(),/owner-window-writer-unproven/);await stopped(writer);await assert.rejects(recover(),/owner-window-writer-unproven/,'separate relay writer must join');await stopped(relay);
  for(const patch of [{native_host_process:{...processRow(host),started:'foreign'}},{native_relay_process:{state:'active',pid:relayHolder,started:'active',lock_generation:metadata.generation,reference:'not joined'}},{native_descendants_joined:false}]){const refused=api.createObservedHostAdapter({hostRuntime:'claude',observeWriters:challenge=>({...observe(challenge),...patch}),reconcile});await assert.rejects(recover({adapter:refused}),/owner-window-native-writers-unproven/);assert.equal(windows.observed(f.owner).sha256,held.sha256);}
  const pointerBytes=fs.readFileSync(pointerFile);fs.unlinkSync(pointerFile);assert.throws(capture,/owner-window-native-evidence-required/);fs.writeFileSync(pointerFile,pointerBytes);put(pointerFile,{...pointer,request_sha256:'d'.repeat(64)});assert.throws(capture,/owner-window-native-pointer-mismatch/);fs.writeFileSync(pointerFile,pointerBytes);
  const sealOriginal=fs.readFileSync(sealFile);fs.appendFileSync(sealFile,' ');assert.throws(capture,/owner-window-native-pointer-mismatch/);fs.writeFileSync(sealFile,sealOriginal);
  const retained=path.join(directory,'new-retained.capture'),expected=capture().observation_sha256,raced=api.createObservedHostAdapter({hostRuntime:'claude',observeWriters:observe,reconcile:()=>{put(retained,'new possible output');return reconcile();}});await assert.rejects(api.recover({owner:f.owner,request:q,expected,adapter:raced}),/owner-window-recovery-conflict/);fs.unlinkSync(retained);assert.equal(windows.observed(f.owner).sha256,held.sha256);
  const before=execution.protectedSnapshot(f.owner),code=execution.replayState(f.a),runFile=runs.runFile(f.owner,'M001'),leaseFile=lease.leaseFile(f.owner,'execute-task/T01'),preserved=[runFile,leaseFile,q.resultFile+'.receipt.json',q.resultFile+'.returned.json',...fs.readdirSync(directory).map(n=>path.join(directory,n))].map(file=>({file,bytes:fs.readFileSync(file)}));const recovered=await recover();assert.equal(recovered.recovered,true);assert.equal(windows.observed(f.owner),null);for(const row of preserved)assert(fs.readFileSync(row.file).equals(row.bytes));assert.deepEqual(execution.protectedSnapshot(f.owner),before);assert.deepEqual(execution.replayState(f.a),code);assert.equal(runs.get(f.owner,'M001').session_id,previous);assert(controller.incompleteUnits(f.owner,'M001').length);assert.equal((await recover()).status,'already-absent');console.log('PASS Native orphan coordination DATA, actual joins, retained channels/CAS and no run/lease/claim/result transfer');
 }finally{for(const row of children)if(!row.closed)await stopped(row);const seen=windows.observed(f.owner);if(seen)windows.recover(f.owner,seen,challenge=>({challenge_sha256:roots.digest(challenge),joined:true,possible_writers:0,reference:'private fixture cleanup after all actual close events'}));const control=windows.controlRoot(f.owner);if(fs.existsSync(control)){assert.equal(fs.realpathSync.native(path.dirname(control)),fs.realpathSync.native(require('os').tmpdir()));assert(!fs.lstatSync(control).isSymbolicLink());fs.rmSync(control,{recursive:true,force:true});}process.env=saved;f.cleanup();}
}

// Private original-module DATA backend; it cannot mint a production witness.
async function runBootData(){
 const Module=require('module'),crypto=require('crypto'),f=lab.fixture(),saved={...process.env},copies=new Map(),state={boot:7,uptime:'600000',machine:'1'.repeat(64),secret:Buffer.alloc(32,9),keyReads:0,revoked:false};let windowCap=null;
 const load=name=>{if(copies.has(name))return copies.get(name).exports;const file=path.join(__dirname,name+'.js'),m=new Module(file+'#private-boot-DATA',module);m.filename=file;m.paths=Module._nodeModulePaths(__dirname);copies.set(name,m);const realRequire=Module.createRequire(file);m.require=id=>id==='./forge-native-boot-recovery'?load('forge-native-boot-recovery'):id==='./forge-owner-window-recovery'?load('forge-owner-window-recovery'):id==='./forge-owner-transport-window'?load('forge-owner-transport-window'):id==='./forge-native-host-profile'?profileFacade:realRequire(id);let text=fs.readFileSync(file,'utf8');
  if(name==='forge-native-boot-recovery'){
   const replaceFunction=(begin,end,value)=>{const at=text.indexOf(begin),finish=text.indexOf(end,at);assert(at>=0&&finish>at);text=text.slice(0,at)+value+'\n'+text.slice(finish);};
   replaceFunction('function observe(scope,hostPID=0){','function key(',"function observe(scope,hostPID=0){return module.__fixture.observe(scope,hostPID);}");
   replaceFunction('function key(create,sid){','function mac(',"function key(create,sid){return module.__fixture.key(create,sid);}");
   text+='\nmodule.exports.__DATA={trustedWindowsRuntime,readAnchor};\n';m.__fixture={observe:scope=>({machine_sha256:state.machine,sid_sha256:'2'.repeat(64),boot_id:state.boot,uptime_ms:state.uptime,root_identity_sha256:roots.digest([scope.owner,...scope.code_states.map(r=>r.path)].map(p=>{const s=fs.lstatSync(p,{bigint:true});return{path:p,dev:String(s.dev),ino:String(s.ino),birth:String(s.birthtimeNs)};})),processes:[{pid:1001,started:'2001',sid:'fixture-user'},{pid:process.pid,started:'3001',sid:'fixture-user'}]}),key:()=>Buffer.from(state.secret)};
   // Preserve actual processFact and use its exact expected SID digest.
   m.__fixture.observe=(original=>scope=>({...original(scope),sid_sha256:roots.digest(Buffer.from('fixture-user'))}))(m.__fixture.observe);
   m.__fixture.key=()=>{state.keyReads++;return Buffer.from(state.secret);};
  }
  m._compile(text,file);return m.exports;
 };
 // Like the real profile read prelude, admission re-enters the owner mutation guard: it must
 // never observe a window lock directory whose binding.json is not yet written.
 const profileToken=Object.freeze({}),profileFacade={assertCapabilityAdmission(handle){assert.strictEqual(handle,profileToken);assert(!state.revoked,'DATA profile revoked');return{profile_id:'claude-agent-files-foreground-v1'};},assertActivityAdmission(handle,request){this.assertCapabilityAdmission(handle);assert.strictEqual(request.contextRoot,f.owner);copies.get('forge-owner-transport-window')?.exports.withMutation(f.owner,()=>true);return{profile_id:'claude-agent-files-foreground-v1',live_relay_reference:relay};}};let relay;
 try{
  const home=path.join(f.dir,'home');fs.mkdirSync(home);Object.assign(process.env,{HOME:home,USERPROFILE:home,FORGE_HOME:path.resolve(__dirname,'..'),FORGE_NATIVE_HOST_PID:'1001',FORGE_NATIVE_HOST_STARTED:'2001'});
  const q=require('./forge-issues-429-432.test').activityRequest(f,'claude');q.route={...q.route,worker_mode:'native',resolved_worker_engine:'claude',model:'claude-opus-5-5',model_resolved:'claude-opus-5-5',host_runtime:'claude'};
  const directory=fs.mkdtempSync(path.join(f.dir,'forge-native-'));
  q.resultFile=path.join(directory,'native-result');
  const census=retainLargeSvnCensus(q.resultFile,f.a);
  const previous=runs.get(f.owner,'M001').session_id,held=lease.readLease(lease.leaseFile(f.owner,'execute-task/T01')).record,begin=controller.lookupRecord(f.owner,'transaction',held.request_id),requestSHA=roots.digest(q),fingerprint=require('./forge-unit-sidecar').artifactFingerprint(q),recoveryIdentity=roots.digest(require('./forge-attempt-recovery').requestIdentity(q));
  relay={protocol_version:1,kind:'native-host-live-relay',directory,endpoint:'fixture-pipe',attempt_id:'boot-data-attempt',dispatch_id:q.dispatchId,request_sha256:requestSHA,host_session_sha256:roots.digest(previous),profile_id:'claude-agent-files-foreground-v1'};
  const binding={kind:'unit-execution',coordination:'native-host-profile-v1',task_id:q.runId,dispatch_id:q.dispatchId,request_sha256:requestSHA,unit_key:'execute-task/T01',request_fingerprint:fingerprint,recovery_identity_sha256:recoveryIdentity,result_file_sha256:roots.digest(path.resolve(q.resultFile)),host_runtime:'claude',host_session_sha256:roots.digest(previous),begin_key:begin.idempotency_key,begin_sha256:controller.recordChecksum(begin),lease_generation:held.generation,owner_token_sha256:roots.digest(held.owner_token),lease_deadline_at:held.expires_at,native_host_relay:relay};
  put(q.resultFile+'.receipt.json',{phase:'failed',dispatch_id:q.dispatchId,fingerprint,recovery_identity_sha256:recoveryIdentity,failure:{provider_called:false}});put(path.join(directory,'retained.capture'),'unchanged private bytes');
  const boot=load('forge-native-boot-recovery'),w=load('forge-owner-transport-window'),r=load('forge-owner-window-recovery'),realBoot=require('./forge-native-boot-recovery');
  assert.throws(()=>realBoot.createEnrollment({},q),/native-host-profile-required/);assert.throws(()=>realBoot.sealEnrollment({},{}),/native-boot-enrollment-required/);assert.throws(()=>realBoot.consumeFencedWitness({},{}),/native-boot-witness-required/);
  const locks=require('./forge-lock'),draft={...binding,owner:f.owner},newAdmission=()=>boot.admitEnrollment(boot.createEnrollment(profileToken,q),{owner:f.owner,binding:draft});
  const noKey=(operation,pattern,label)=>{const before=state.keyReads;assert.throws(operation,pattern,label);assert.equal(state.keyReads,before,label+' refuses before key/MAC');};
  noKey(()=>newAdmission(),/reconciliation-lock-handle-required/,'admission requires actual mutation guard');
  let stale;w.withMutation(f.owner,()=>{stale=newAdmission();});
  w.withMutation(f.owner,()=>noKey(()=>boot.sealEnrollment(stale,{owner:f.owner,binding:draft}),/native-boot-enrollment-guard/,'released and reacquired guard'));
  noKey(()=>boot.sealEnrollment(stale,{owner:f.owner,binding:draft}),/native-boot-enrollment-required/,'failed consume invalidates admission');
  w.withMutation(f.owner,guard=>{
   const revoked=newAdmission();guard.release();
   noKey(()=>boot.sealEnrollment(revoked,{owner:f.owner,binding:draft}),/reconciliation-lock-handle-required/,'revoked current guard');
  });
  w.withMutation(f.owner,()=>{
   for(const options of [undefined,null]){const missing=newAdmission();noKey(()=>boot.sealEnrollment(missing,options),/native-boot-enrollment-required/,'missing consume options');noKey(()=>boot.sealEnrollment(missing,{owner:f.owner,binding:draft}),/native-boot-enrollment-required/,'missing-options consume invalidates admission');}
   const changed=newAdmission();noKey(()=>boot.sealEnrollment(changed,{owner:f.owner,binding:{...draft,dispatch_id:'different'}}),/native-boot-enrollment-required/,'changed request binding');
   noKey(()=>boot.sealEnrollment(changed,{owner:f.owner,binding:draft}),/native-boot-enrollment-required/,'request mismatch consumes admission');
   const cloned=newAdmission();noKey(()=>boot.sealEnrollment({...cloned},{owner:f.owner,binding:draft}),/native-boot-enrollment-required/,'copied admission');
   const wrongOwner=newAdmission();noKey(()=>boot.sealEnrollment(wrongOwner,{owner:f.a,binding:draft}),/native-boot-enrollment-required/,'different owner');
   const metadataOnly=newAdmission();noKey(()=>boot.sealEnrollment(metadataOnly,{owner:f.owner,binding:draft,metadata:{generation:'g',owner_token:'t'}}),/lock-owned-handle-required/,'caller metadata is not owned lock');
   const copiedLock=newAdmission(),revokedProfile=newAdmission(),positive=newAdmission(),releasedLock=newAdmission();
   const lock=locks.acquireSync(w.controlRoot(f.owner),'owner-transport-window',{allowStaleRecovery:false,retries:1});
   try{
    // No profile read prelude or nested withMutation is permitted in this interval.
    noKey(()=>boot.sealEnrollment(copiedLock,{owner:f.owner,binding:draft,lock:{...lock}}),/lock-owned-handle-required/,'copied genuine lock metadata');
    noKey(()=>boot.sealEnrollment(copiedLock,{owner:f.owner,binding:draft,lock}),/native-boot-enrollment-required/,'copied-lock failure consumes admission');
    state.revoked=true;try{noKey(()=>boot.sealEnrollment(revokedProfile,{owner:f.owner,binding:draft,lock}),/DATA profile revoked/,'revoked profile');}finally{state.revoked=false;}
    const before=state.keyReads;assert.equal(boot.sealEnrollment(positive,{owner:f.owner,binding:draft,lock}).mac.length,64);assert.equal(state.keyReads,before+1,'same live guard and real lock can seal');
    noKey(()=>boot.sealEnrollment(positive,{owner:f.owner,binding:draft,lock}),/native-boot-enrollment-required/,'successful admission replay');
   }finally{lock.release();}
   noKey(()=>boot.sealEnrollment(releasedLock,{owner:f.owner,binding:draft,lock}),/lock-owned-handle-required/,'released window lock');
  });
  const enrollment=boot.createEnrollment(profileToken,q);assert.throws(()=>realBoot.sealEnrollment(enrollment,{}),/native-boot-enrollment-required/,'DATA enrollment is not a production capability');assert.throws(()=>boot.sealEnrollment(enrollment,{owner:f.owner,binding:draft,metadata:{generation:'g',owner_token:'t'}}),/native-boot-enrollment-required/,'an enrollment is sealed only after its admission');windowCap=w.open(f.owner,binding,enrollment);const seen=w.observed(f.owner),anchor=seen.binding.native_boot_anchor;assert(anchor&&anchor.mac.length===64);assert.throws(()=>w.open(f.owner,{...binding,native_boot_anchor:anchor}),/native-boot-anchor-input-forbidden/);
  assert.throws(()=>boot.prepareRecovery({owner:f.owner,request:q}),/native-boot-later-epoch-required/,'same boot cannot release');state.boot=8;state.uptime='600000';assert.throws(()=>boot.prepareRecovery({owner:f.owner,request:q}),/native-boot-uptime-not-regressed/,'late verification fails even after simulated restart');state.uptime='1000';state.machine='9'.repeat(64);assert.throws(()=>boot.prepareRecovery({owner:f.owner,request:q}),/native-boot-machine-or-roots-changed/);state.machine='1'.repeat(64);
  const key=Buffer.from(state.secret);state.secret=Buffer.alloc(32,7);assert.throws(()=>boot.prepareRecovery({owner:f.owner,request:q}),/native-boot-anchor-authentication/,'copied data without original private key fails');state.secret=key;
  const file=path.join(require('./forge-lock').lockPath(w.controlRoot(f.owner),'owner-transport-window'),'binding.json'),original=fs.readFileSync(file);const corrupt=JSON.parse(original);corrupt.native_boot_anchor.payload.uptime_ms='900000';put(file,corrupt);assert.throws(()=>boot.prepareRecovery({owner:f.owner,request:q}),/native-boot-anchor-authentication/);fs.writeFileSync(file,original);
  const noAnchor=JSON.parse(original);delete noAnchor.native_boot_anchor;put(file,noAnchor);assert.throws(()=>boot.prepareRecovery({owner:f.owner,request:q}),/native-boot-legacy-anchor-required/);fs.writeFileSync(file,original);
  assert.throws(()=>boot.prepareRecovery({owner:f.owner,request:q,unpersisted:true}),/native-boot-unpersisted-request-forbidden/);assert.throws(()=>boot.prepareRecovery({owner:f.owner,unpersisted:'yes'}),/native-boot-unpersisted-mode-invalid/);
  assert.throws(()=>boot.prepareRecovery({owner:f.owner,unpersisted:true}),{code:'native-boot-request-persisted'},'the retained receipt and census in the relay prevent unpersisted recovery');
  const prepared=boot.prepareRecovery({owner:f.owner,request:q});assert.throws(()=>w.recover(f.owner,seen,JSON.parse(JSON.stringify(prepared.witness))),/native-boot-witness-required/);assert.throws(()=>realBoot.assertMeasurementWitness(prepared.witness,{owner:f.owner,binding:seen.binding}),/native-boot-witness-required/);
  const measured=r.capture({owner:f.owner,request:q,bootWitness:prepared.witness});
  assert.equal(measured.observation_sha256,prepared.scope_sha256);
  assert.deepEqual(measured.scope.native_relay.channels.find(row=>row.file===census.file),census);
  assert.equal(measured.scope.native_relay.artifacts_accepted,false);
  assert.equal(measured.scope.retained_channels.find(row=>row.file===q.resultFile+'.manifest.json').present,false);
  const changed=path.join(directory,'changed.capture');put(changed,'late channel write');assert.throws(()=>w.recover(f.owner,seen,prepared.witness),/native-boot-recovery-conflict/);fs.unlinkSync(changed);assert.equal(w.observed(f.owner).sha256,seen.sha256);
  const fresh=boot.prepareRecovery({owner:f.owner,request:q}),runFile=runs.runFile(f.owner,'M001'),leaseFile=lease.leaseFile(f.owner,'execute-task/T01'),preserved=[runFile,leaseFile,q.planFile,q.resultFile+'.receipt.json',path.join(directory,'retained.capture'),census.file].map(file=>({file,bytes:fs.readFileSync(file)})),ownerBefore=execution.protectedSnapshot(f.owner),codeBefore=execution.replayState(f.a);
  const doctorSource=fs.readFileSync(path.join(__dirname,'forge-doctor.js'),'utf8'),start=doctorSource.indexOf('      if(windowMode&&args.apply&&'),end=doctorSource.indexOf('\n      const report = windowMode',start);assert(start>0&&end>start);let output='';const frame=new Function('require','process','owner','request','windowMode','args','unpersisted',doctorSource.slice(start,end));frame(id=>id==='./forge-owner-transport-window'?w:id==='./forge-native-boot-recovery'?{recover:options=>boot.recover(options)}:assert.fail('unexpected CLI dependency'),{stdout:{write:text=>{output+=text;}}},f.owner,q,true,{apply:true},false);const result=JSON.parse(output);assert.equal(result.recovered,true);assert.equal(result.proof_kind,'previous-local-kernel-epoch-ended');assert.equal(result.historical_join,'not-observed');assert.equal(result.artifacts_accepted,false);assert.equal(result.run_transferred,false);assert.equal(w.observed(f.owner),null);windowCap=null;
  for(const row of preserved)assert(fs.readFileSync(row.file).equals(row.bytes));assert.deepEqual(execution.protectedSnapshot(f.owner),ownerBefore);assert.deepEqual(execution.replayState(f.a),codeBefore);assert.equal(runs.get(f.owner,'M001').session_id,previous);assert(controller.incompleteUnits(f.owner,'M001').length);assert.throws(()=>w.recover(f.owner,seen,fresh.witness),/owner-window-recovery-conflict/);
  console.log('PASS private boot DATA: original signature/capability, later epoch, legacy/copied/tampered/late/forged/CAS refusal, actual doctor apply frame and state preservation; no LIVE witness');
 }finally{const w=copies.get('forge-owner-transport-window')?.exports;if(w&&w.observed(f.owner)){if(windowCap)w.close(windowCap,c=>({challenge_sha256:crypto.createHash('sha256').update(JSON.stringify(c)).digest('hex'),joined:true,possible_writers:0,reference:'private no-invocation DATA cleanup'}));}const control=windows.controlRoot(f.owner);if(fs.existsSync(control)){assert.equal(fs.realpathSync.native(path.dirname(control)),fs.realpathSync.native(require('os').tmpdir()));assert(!fs.lstatSync(control).isSymbolicLink());fs.rmSync(control,{recursive:true,force:true});}state.secret.fill(0);process.env=saved;f.cleanup();}
}

(async()=>{if(process.argv.includes('--boot-data-only'))await runBootData();else if(process.argv.includes('--native-orphan-only'))await runNative();else if(process.argv.includes('--svn-sidecar-only'))await runSvnSidecar();else if(process.argv.includes('--administrative-sidecar-only'))await runSvnSidecar(true);else{for(const host of ['codex','claude'])await run(host);await runSvnSidecar();await runSvnSidecar(true);await runNative();await runBootData();}})().catch(error=>{console.error(error);process.exitCode=1;});
