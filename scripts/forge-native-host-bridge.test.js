'use strict';
// CLI integration, not a live Claude/provider test. Nothing runs on require.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const crypto=require('node:crypto'),cp=require('node:child_process'),net=require('node:net');
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const digest=v=>hash(JSON.stringify(stable(v)));
function put(file,bytes){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,Buffer.isBuffer(bytes)||typeof bytes==='string'?bytes:JSON.stringify(bytes));}
function start(file,args,options={}){
  const proc=cp.spawn(process.execPath,[file,...args],{stdio:['ignore','pipe','pipe'],windowsHide:true,...options});
  let stdout=Buffer.alloc(0),stderr=Buffer.alloc(0);proc.stdout.on('data',b=>{stdout=Buffer.concat([stdout,b]);assert(stdout.length<=2*1024*1024,'bounded fixture stdout');});
  proc.stderr.on('data',b=>{stderr=Buffer.concat([stderr,b]);assert(stderr.length<=2*1024*1024,'bounded fixture stderr');});
  const closed=new Promise((resolve,reject)=>{proc.once('error',reject);proc.once('close',(code,signal)=>resolve({code,signal,stdout,stderr,pid:proc.pid,closed:true}));});
  return{proc,closed};
}
const SOURCE_ERROR_CLASSES=new Set(['Error','TypeError','RangeError','ReferenceError','SyntaxError','URIError','EvalError','AssertionError','UnknownError']);
const SOURCE_ERROR_FILES=new Set(['forge-native-host-bridge.js','forge-native-host-request.js','forge-native-host-profile.js','forge-prompt.js','forge-procedure-context.js','forge-delivery.js','forge-unit-sidecar.js','forge-code-roots.js','forge-plan-validation.js','forge-prefs.js','forge-task-execution.js','forge-surgical-reset.js','forge-vcs.js']);
function fixtureSourceError(value){
 const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).sort().join(',')===keys.slice().sort().join(',');
 if(!exact(value,['kind','error_class','frames'])||value.kind!=='native-host-source-error-v1'||!SOURCE_ERROR_CLASSES.has(value.error_class)||!Array.isArray(value.frames)||value.frames.length>4)return null;
 const frames=[];for(const row of value.frames){if(!exact(row,['file','line','column'])||!SOURCE_ERROR_FILES.has(row.file)||!Number.isSafeInteger(row.line)||row.line<1||row.line>9999999||!Number.isSafeInteger(row.column)||row.column<1||row.column>999999)return null;frames.push({file:row.file,line:row.line,column:row.column});}
 return{kind:value.kind,error_class:value.error_class,frames};
}
function fixtureOSDiagnostic(error){try{return readonlyBridgeData().safeError(error).os_diagnostic||null;}catch{return null;}}
async function cli(command,args,{expect=0,env=process.env}={}){
  const r=await start(path.join(__dirname,'forge-native-host-bridge.js'),[command,...args],{env}).closed;
  try{assert.equal(r.code,expect,'CLI exit; stderr SHA '+hash(r.stderr));}catch(error){
    let reason=null;try{const value=JSON.parse(r.stderr.toString('utf8').trim());
      const token=v=>typeof v==='string'&&/^[A-Za-z0-9_.-]{1,160}$/.test(v)?v:null;
      if(value&&typeof value==='object'&&!Array.isArray(value)){reason={code:token(value.code),stage:token(value.stage),provider_called:[true,false].includes(value.provider_called)?value.provider_called:'unknown'};const sourceError=fixtureSourceError(value.source_error);if(sourceError)reason.source_error=sourceError;}
    }catch{}
    error.native463_diagnostic={command,expected_exit:expect,exit_code:r.code,signal:r.signal,closed:r.closed,stderr_bytes:r.stderr.length,stderr_sha256:hash(r.stderr),reason};throw error;
  }assert.equal(r.signal,null);assert.equal(r.closed,true);
  const line=r.stdout.toString('utf8').trim();return{...r,value:line?JSON.parse(line.split('\n').at(-1)):null};
}
function holdAdmission(ref){
  const socket=net.connect(ref.endpoint);let bytes=Buffer.alloc(0);
  const closed=new Promise(resolve=>socket.once('close',resolve));
  const admitted=new Promise((resolve,reject)=>{
    socket.once('error',reject);socket.once('connect',()=>socket.write(JSON.stringify({protocol_version:1,kind:'candidate',
      attempt_id:ref.attempt_id,issuer_message_id:crypto.randomUUID(),body_bytes:1,body_sha256:hash('x')})+'\n'));
    socket.on('data',chunk=>{bytes=Buffer.concat([bytes,chunk]);assert(bytes.length<=2048);const n=bytes.indexOf(10);
      if(n>=0){const ack=JSON.parse(bytes.subarray(0,n));if(ack.ack==='admitted')resolve();else reject(Error(ack.error?.code||'fixture-admission-refused'));}});
  });return{socket,closed,admitted};
}
// Executed in a separate process. This is the fixture Agent's only product writer.
function fixtureWorker(job){
  for(const root of job.code_roots){assert(path.isAbsolute(root.path));put(path.join(root.path,'same.txt'),'after\n');}
}
async function relay(job,event){
  const raw=JSON.stringify(event),messageId=crypto.randomUUID(),metadata={protocol_version:1,kind:'host-observation',
    attempt_id:job.reference.attempt_id,issuer_message_id:messageId,host_session:event.host_session,dispatch_id:event.dispatch_id,
    invocation_sha256:event.invocation_sha256,event_type:({launch:'PreToolUse','worker-start':'SubagentStart','worker-stop':'SubagentStop','foreground-return':'Handback'})[event.event],
    tool_use_id:event.tool_use_id,agent_id:event.worker_id,agent_run_id:event.worker_id,capture_reference:null,capture_sha256:hash(raw)};
  const envelope=path.join(job.root,'relay-'+messageId+'.json');put(envelope,{message:metadata,capture:raw});
  // Calls the actual measured hook allowlist, which delegates to the same bridge CLI.
  const r=await start(path.join(__dirname,'forge-hook.js'),['--native-host-relay','--attempt',job.attempt_file,'--observation',envelope]).closed;
  assert.equal(r.code,0,'real hook retention; stderr SHA '+hash(r.stderr));assert(r.closed);
}

// Private fixture transport cut, not a real Claude Hook/OS provenance proof.
// It sends the actual final worker-stop record, then drops only its ACK observer.
async function cutFinalRelayAfterPending(job,event){const raw=JSON.stringify(event),messageId=crypto.randomUUID(),metadata={protocol_version:1,kind:'host-observation',attempt_id:job.reference.attempt_id,issuer_message_id:messageId,host_session:event.host_session,dispatch_id:event.dispatch_id,invocation_sha256:event.invocation_sha256,event_type:'SubagentStop',tool_use_id:event.tool_use_id,agent_id:event.worker_id,agent_run_id:event.worker_id,capture_reference:null,capture_sha256:hash(raw)},body=Buffer.from(JSON.stringify({message:metadata,capture:raw}));const socket=net.connect(job.reference.endpoint);let bytes=Buffer.alloc(0),pending=false,ready=false;const closed=new Promise((resolve,reject)=>{socket.once('error',reject);socket.once('close',resolve);});socket.once('connect',()=>socket.write(JSON.stringify({protocol_version:1,kind:'relay',attempt_id:job.reference.attempt_id,issuer_message_id:messageId,body_bytes:body.length,body_sha256:hash(body)})+'\n'));socket.on('data',chunk=>{bytes=Buffer.concat([bytes,chunk]);assert(bytes.length<=8192);let at;while((at=bytes.indexOf(10))>=0){const value=JSON.parse(bytes.subarray(0,at));bytes=bytes.subarray(at+1);if(value.ack==='admitted')socket.write(body);else if(value.ack==='completion-pending'){pending=true;socket.destroy();return;}else if(value.ready){ready=true;assert.fail('cut observer unexpectedly consumed ready');}else if(value.ack==='refused')assert.fail('fixture relay refused before pending');}});await closed;assert(pending);assert.equal(ready,false);put(path.join(job.root,'ack-observer-cut.json'),{stage:'completion-pending-received',ready_received:false,socket_close_observed:true,worker_activity_at_cutoff:'unknown',fixture_only:true});}

async function fixtureHost(job){
  const common={schema_version:1,kind:'forge-native463-fixture-observation',host_session:'fixture-native463',
    dispatch_id:job.reference.dispatch_id,invocation_sha256:job.reference.invocation_sha256,tool_use_id:'fixture-agent-tool',result:null};
  const event=(kind,worker,parent,result=null)=>({...common,event:kind,worker_id:worker,parent_worker_id:parent,result});
  await relay(job,event('launch','root',null));
  await relay(job,event('worker-start','writer','root'));
  const writer=await start(__filename,['--fixture-worker',job.job_file]).closed;
  assert.equal(writer.code,0);assert(writer.closed,'actual product writer close precedes worker-stop observation');
  const candidate=path.join(job.root,'candidate.txt');put(candidate,job.raw_result);
  // Valid candidate alone cannot mint a host return or complete the join barrier.
  await cli('accept',['--attempt',job.attempt_file,'--candidate',candidate]);
  const pending=await cli('status',['--attempt',job.attempt_file]);assert.equal(pending.value.ready,false);
  // Handback can precede Stop. A valid captured result still cannot finish a known live descendant.
  await relay(job,event('foreground-return','root',null,job.raw_result));
  const unjoined=await cli('status',['--attempt',job.attempt_file]);assert.equal(unjoined.value.ready,false);
  await relay(job,event('worker-stop','writer','root'));
  if(job.partial_publication)await relay(job,event('worker-stop','root',null));else await cutFinalRelayAfterPending(job,event('worker-stop','root',null));
  put(path.join(job.root,'host-process-closed-writer.json'),{writer_pid:writer.pid,writer_closed:writer.closed,writer_exit:writer.code,provider_called:'unknown'});
}
async function waitReady(attempt){
  // This observes canonical status without creating a checkpoint or refreshing a lifecycle clock.
  for(let i=0;i<200;i++){
    const r=await cli('status',['--attempt',attempt]);if(r.value.ready===true&&r.value.completion_receipt&&!r.value.historical)return r.value;
    if(r.value.phase==='failed')assert.fail('owner refused; inspect retained private channel');
    if(r.value.replay_diagnostic?.error){const reported=r.value.replay_diagnostic.error.code,code=typeof reported==='string'&&/^[a-z0-9_-]{1,96}$/.test(reported)?reported:'unrecognized';assert.fail('recorded replay refusal: '+code);}
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.fail('fixture status did not observe readiness; not a worker-timeout attribution');
}

// Data-only access to ORIGINAL private normalizers/policy. No channel, profile,
// witness factory, mock producer or approved handle is exposed or used here.
function readonlyBridgeData(){const Module=require('node:module'),filename=require.resolve('./forge-native-host-bridge'),raw=fs.readFileSync(filename);assert(raw.length<2*1024*1024);const copy=new Module(filename+'#readonly-data',module);copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));copy._compile(raw.toString('utf8').replace(/^\uFEFF/,'').replace(/^#![^\n]*(?:\n|$)/,'')+'\nmodule.exports.__readonlyData={nativeFileLockData:{deferCurrentHostFileLock,assertFileLockDeferral,acquireLiveWriteFileLock,routeOwnerLocator,originalHookBootstrap,originalHookBinding,ownerLocatorFile,physical,read,parse,endpoint,plain,closed},originalHook,verifyLiveSender,ORIGINAL_HOOK_CARRIER_KEYS,normalizeReference,liveRuntimeHome,liveHistoricalStatusAllowed,safeError,validateInitialPrepareCommand,assertClosedPrepareShell,assertNativePreSettings,assertNativePostSettings,validateInitialPreparePost,parseObservedPrepareBody,longDirectory,canonicalPrepareSessionExports,canonicalPrepareSessionValues,checkedHookCarrier,assertOriginalHookSession,validateObservedPrepareSnapshot,calculatePrepareBudget,assertInitialPrepareTimeout,assertReviewedPrepareVersion,REVIEWED_PREPARE_WRAPPERS,STDIN_CARRIER_WRAPPERS,assertStdinCarrierStub,hostStartMs,measureCarrierSnapshots,prepareTransportBudget,measureOriginalPrepare,unverifiedPrechallengeRefusal,macLive,checkLiveMac,livePrechallengeStamp,beginLivePrechallenge,measureLivePrechallenge,finishLivePrechallenge,withLivePrechallengeTiming,withPrechallengeClockForData:(clock,run)=>{const old=livePrechallengeClock;try{livePrechallengeClock=clock;return run();}finally{livePrechallengeClock=old;}}};\n',filename);assert.equal(hash(fs.readFileSync(filename)),hash(raw));return copy.exports.__readonlyData;}
// Claude Code 2.1.333 shell snapshot CODE preimage (#546). Observed 2026-11-30
// on the Windows Git-Bash host (claude.exe --version 2.1.333): lines 1-38 of
// ~/.claude/shell-snapshots/snapshot-bash-<ms>-<id>.sh. Only the two spellings
// of the host executable vary and are parameterized; the two trailing PATH
// export lines are per-session DATA and are not part of the preimage. No PATH,
// session export, token or raw wrapper payload is recorded here.
const CLAUDE_2133_SNAPSHOT_CODE=Object.freeze({host:'claude-code',version:'2.1.333',observed:'2026-11-30',profile:'claude-2.1.333-git-bash-three-shell-v1',code_profile:'claude-2.1.333-bash-rg-claude-exe-pkill-path-v1',parameters:Object.freeze(['<CLAUDE_EXE_WIN>','<CLAUDE_EXE_MSYS>']),sha256:'a18a65f4b23918365fd494fe1f879be0056b8bd1878b17cb13b414a79c6af902',code:"# Snapshot file\n# Unset all aliases to avoid conflicts with functions\nunalias -a 2>/dev/null || true\nshopt -s expand_aliases\n# Check for rg availability\nif ! hash rg 2>/dev/null && ! typeset -f rg >/dev/null 2>&1; then\n  function rg {\n  if [[ -x '<CLAUDE_EXE_WIN>' ]]; then\n  ARGV0=rg '<CLAUDE_EXE_WIN>' ${1+\"$@\"}\n  elif [[ -x <CLAUDE_EXE_MSYS> ]]; then\n  ARGV0=rg <CLAUDE_EXE_MSYS> ${1+\"$@\"}\n  else command rg ${1+\"$@\"}; fi\n}\nfi\n# Shadow pkill to refuse patterns matching the CLI process\nunalias pkill 2>/dev/null || true\nfunction pkill {\n  if [ -n \"${CLAUDE_PID:-}\" ] && [ -r \"/proc/${CLAUDE_PID}/comm\" ]; then\n    local _cc_skip=\"\" _cc_a\n    local -a _cc_probe=()\n    for _cc_a in ${1+\"$@\"}; do\n      if [ -n \"$_cc_skip\" ]; then _cc_skip=\"\"; continue; fi\n      case \"$_cc_a\" in\n        --signal) _cc_skip=1 ;;\n        --signal=*|-e|--echo) ;;\n        -[0-9]*) ;;\n        -[PUGOF]?*) _cc_probe+=(\"$_cc_a\") ;;\n        -[ABCDEFGHIJKLMNOPQRSTUVWXYZ][ABCDEFGHIJKLMNOPQRSTUVWXYZ0-9]*) ;;\n        *) _cc_probe+=(\"$_cc_a\") ;;\n      esac\n    done\n    if command pgrep ${_cc_probe[@]+\"${_cc_probe[@]}\"} 2>/dev/null | command grep -qx \"${CLAUDE_PID}\"; then\n      printf 'pkill: refusing to run — this pattern matches the Claude CLI process (PID %s). Narrow the pattern, or target your own children with `pkill -P $$ ...`.\\n' \"${CLAUDE_PID}\" >&2\n      return 1\n    fi\n  fi\n  command pkill ${1+\"$@\"}\n}\n"});
// Claude Code 2.1.334 shell snapshot CODE preimage. Observed 2026-12-01 on the
// same Windows Git-Bash host (claude.exe --version 2.1.334), two independent
// session snapshots with the same digest. Identical to CODE333 except line 6,
// which now quotes the `hash` and `typeset` builtins. Same recording limits.
const CLAUDE_2134_LINE6_333="if ! hash rg 2>/dev/null && ! typeset -f rg >/dev/null 2>&1; then\n",CLAUDE_2134_LINE6="if ! 'hash' rg 2>/dev/null && ! 'typeset' -f rg >/dev/null 2>&1; then\n";
const CLAUDE_2134_SNAPSHOT_CODE=Object.freeze({...CLAUDE_2133_SNAPSHOT_CODE,version:'2.1.334',observed:'2026-12-01',profile:'claude-2.1.334-git-bash-three-shell-v1',code_profile:'claude-2.1.334-bash-rg-claude-exe-pkill-path-v1',sha256:'3dfdcf92dd2fbf63d2a44cdf6be7c93c7897fcdf75b12be4c6747b6f0f8f7014',code:CLAUDE_2133_SNAPSHOT_CODE.code.replace(CLAUDE_2134_LINE6_333,CLAUDE_2134_LINE6)});
function assertClaude2134SnapshotCode(data){
 const F=CLAUDE_2134_SNAPSHOT_CODE,O=CLAUDE_2133_SNAPSHOT_CODE;
 assert.notEqual(F.code,O.code,'CODE334 preimage really differs from CODE333');assert.equal(F.code.split('\n').length,39);
 assert.deepEqual(F.code.split('\n').map((l,i)=>l===O.code.split('\n')[i]?null:i).filter(i=>i!==null),[5],'only line 6 changed between 2.1.333 and 2.1.334');
 assertClaude2133SnapshotCode(data,F);
 const snap=(code)=>Buffer.from(code.replaceAll("'<CLAUDE_EXE_WIN>'","'C:\\Fixture\\claude.exe'").replaceAll('<CLAUDE_EXE_MSYS>','/c/Fixture/claude.exe')+"export PATH=/c/Fixture/bin\nexport PATH='/c/Fixture/bin'\n");
 // Each version admits only its own CODE.
 assert.throws(()=>data.validateObservedPrepareSnapshot(snap(O.code),F.profile),e=>e.code==='native-host-prepare-snapshot-unsupported','CODE333 is not admitted under the 2.1.334 profile');
 assert.throws(()=>data.validateObservedPrepareSnapshot(snap(F.code),O.profile),e=>e.code==='native-host-prepare-snapshot-unsupported','CODE334 is not admitted under the 2.1.333 profile');
}
// Claude 2.1.337 stdin carrier, observed 2026-12-05 on the Windows Git-Bash host:
// all three shells carry this exact stub; the command body arrives on stdin.
const CLAUDE_2137_STDIN_STUB="(( BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 404 )) && \\builtin printf . >> \"$__CLAUDE_MARK_PATH\" && IFS= \\builtin read -r -d '' __claude_bytes && [[ $__claude_bytes == [0-9][0-9][0-9][0-9][0-9] ]] && LC_ALL=C IFS= \\builtin read -r -N \"$__claude_bytes\" __claude_line && \\builtin printf . >> \"$__CLAUDE_MARK_PATH\" || { \\builtin echo 'This command did not run. The shell stopped waiting. Run it again.'; \\builtin exit 126; }; SECONDS=0; eval \"\\builtin unset -v __CLAUDE_MARK_PATH __claude_bytes __claude_line; $__claude_line\"";
function assertClaude2137StdinCarrier(data){
 const P='claude-2.1.337-git-bash-stdin-carrier-v1';
 assert.equal(hash(Buffer.from(CLAUDE_2137_STDIN_STUB)),'5a78c963f5f4f0f77b5f10ad8aa0555a84a2c2d35976ab146797b56d4e409fe9','stub preimage digest');
 assert.deepEqual(Object.keys(data.STDIN_CARRIER_WRAPPERS),[P],'only 2.1.337 is a stdin carrier');
 assert.equal(data.assertStdinCarrierStub(P,CLAUDE_2137_STDIN_STUB).sha256,'5a78c963f5f4f0f77b5f10ad8aa0555a84a2c2d35976ab146797b56d4e409fe9');
 const cmd='"C:\\node.exe" "C:\\b.js" prepare --input "C:\\i.json"';
 for(const bad of [CLAUDE_2137_STDIN_STUB+' ',' '+CLAUDE_2137_STDIN_STUB,CLAUDE_2137_STDIN_STUB+'; echo writer','echo writer; '+CLAUDE_2137_STDIN_STUB,CLAUDE_2137_STDIN_STUB.replace('exit 126','exit 0'),CLAUDE_2137_STDIN_STUB.replace('>= 404','>= 0'),CLAUDE_2137_STDIN_STUB.replace('$__claude_line"','$__claude_line; echo writer"'),CLAUDE_2137_STDIN_STUB.replace(/\n?$/,'\n'),'',cmd,undefined,null])
  assert.throws(()=>data.assertStdinCarrierStub(P,bad),e=>e.code==='native-host-prepare-shell-wrapper-unsupported','stub is byte-exact');
 for(const other of ['claude-2.1.334-git-bash-three-shell-v1','claude-2.1.333-git-bash-three-shell-v1','__proto__','toString'])assert.throws(()=>data.assertStdinCarrierStub(other,CLAUDE_2137_STDIN_STUB),e=>e.code==='native-host-prepare-shell-wrapper-unsupported','argv-body profiles never accept the stub');
 // 2.1.337 snapshot CODE is the 2.1.334 CODE; 2.1.333 CODE is refused under 2.1.337.
 const snap=code=>Buffer.from(code.replaceAll("'<CLAUDE_EXE_WIN>'","'C:\\Fixture\\claude.exe'").replaceAll('<CLAUDE_EXE_MSYS>','/c/Fixture/claude.exe')+"export PATH=/c/Fixture/bin\nexport PATH='/c/Fixture/bin'\n");
 assert.equal(data.validateObservedPrepareSnapshot(snap(CLAUDE_2134_SNAPSHOT_CODE.code),P).code_profile,'claude-2.1.337-bash-rg-claude-exe-pkill-path-v1');
 assert.throws(()=>data.validateObservedPrepareSnapshot(snap(CLAUDE_2133_SNAPSHOT_CODE.code),P),e=>e.code==='native-host-prepare-snapshot-unsupported','CODE333 is not admitted under 2.1.337');
 // FILETIME (100 ns since 1601) -> Unix ms, as the live process observer reports it.
 assert.equal(data.hostStartMs('134409603268201909'),Date.parse('2026-12-05T16:05:26.820Z'));
 for(const bad of ['','-1','1.5','116444736000000000','0',' 1','1'.repeat(21),1796486726820,undefined])assert.throws(()=>data.hostStartMs(bad),e=>e.code==='native-host-prepare-snapshot-unsupported');
 // The carrier branch replaces argv-body parsing, measures every candidate snapshot and rechecks them all.
 const measure=data.measureOriginalPrepare.toString(),carrier=data.measureCarrierSnapshots.toString();
 assert(measure.includes('if(carrier){assertStdinCarrierStub(REVIEWED_PREPARE_WRAPPERS[reviewedPrepare.profile],args[2]);continue;}'),'every shell argv carries the exact stub');
 assert(measure.includes('snapshot=measureCarrierSnapshots(reviewedPrepare.profile,enrollment)'),'carrier snapshots are checked under the reviewed version profile');
 assert(measure.includes('for(const measured of [].concat(snapshot))assertObservedPrepareFilesCurrent(measured)'),'every carrier candidate is rechecked after ancestry');
 assert(carrier.includes('Number(m[1])>=since')&&carrier.includes('if(!candidates.length||candidates.length>MAX_CARRIER_SNAPSHOTS)'),'candidates start at host start; none or too many refuse');
 assert(carrier.includes('validateObservedPrepareSnapshot(read(file,65536),profile)')&&carrier.includes('binaryPin(facts.rg_fallback_exe,enrollment.bootstrap.exe_sha256)'),'each candidate passes reviewed CODE and binds the host binary');
}
function assertClaude2133SnapshotCode(data,F=CLAUDE_2133_SNAPSHOT_CODE){
 assert.equal(hash(Buffer.from(F.code)),F.sha256,'CODE'+F.version+' preimage matches its recorded digest');assert.equal(F.code.split('\n').length,39);
 for(const p of F.parameters)assert.equal(F.code.split(p).length-1,2,'each executable spelling appears twice');
 const win='C:\\Fixture\\Claude Code\\claude.exe',msys='/c/Fixture/claude.exe',winOk='C:\\Fixture\\claude.exe';
 const snap=(w,m,code=F.code,tail="export PATH=/c/Fixture/bin:/c/Program\\ Files\\ \\(x86\\)/x\nexport PATH='/c/Fixture/bin'\n")=>Buffer.from(code.replaceAll("'<CLAUDE_EXE_WIN>'","'"+w+"'").replaceAll('<CLAUDE_EXE_MSYS>',m)+tail);
 const positive=snap(winOk,msys);
 if(process.platform==='win32'){
  const facts=data.validateObservedPrepareSnapshot(positive,F.profile);assert.equal(facts.code_profile,F.code_profile);assert.equal(facts.sha256,hash(positive));assert.equal(facts.rg_fallback_exe,'C:\\Fixture\\claude.exe');
 }else assert.throws(()=>data.validateObservedPrepareSnapshot(positive,F.profile),e=>e.code==='native-host-prepare-snapshot-unsupported','Windows-only host profile refuses elsewhere');
 // Binding: both spellings must name the same executable; code and shape are exact.
 for(const bad of [snap(winOk,'/c/Other/claude.exe'),snap(win,msys),snap(winOk,msys,F.code.replace('return 1','return 0')),snap(winOk,msys,F.code+'echo writer\n'),snap(winOk,msys,F.code,"export PATH=/c/x;echo\nexport PATH='/c/x'\n"),snap(winOk,msys,F.code,"export PATH=/c/x\nexport PATH=/c/x\n"),snap(winOk,msys,F.code,"export PATH=/c/x\nexport PATH='/c/x'"),Buffer.from(snap(winOk,msys).toString().replace(/\n/g,'\r\n'))])
  assert.throws(()=>data.validateObservedPrepareSnapshot(bad,F.profile),e=>e.code==='native-host-prepare-snapshot-unsupported');
 assert.throws(()=>data.validateObservedPrepareSnapshot(positive),e=>e.code==='native-host-prepare-snapshot-unsupported','CODE'+F.version+' is not admitted under the 2.1.322 profile');
}
function assertLongDirectoryRefusesReparse(data){
 const base=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'forge-546-long-'));
 try{
  fs.mkdirSync(path.join(base,'real','inner'),{recursive:true});
  assert.equal(data.longDirectory(path.join(base,'real','inner')),path.join(base,'real','inner'));
  const type=process.platform==='win32'?'junction':'dir';
  for(const name of ['link','LINK~1']){fs.symlinkSync(path.join(base,'real'),path.join(base,name),type);
   for(const p of [path.join(base,name),path.join(base,name,'inner')])assert.throws(()=>data.longDirectory(p),e=>e.code==='native-host-prepare-wrapper-path','reparse point refuses before resolution: '+name);}
  for(const bad of ['relative/dir',path.join(base,'missing'),path.join(base,'real','inner','..','missing')])assert.throws(()=>data.longDirectory(bad),e=>e.code==='native-host-prepare-wrapper-path');
  // A real 8.3 alias (Windows runner TEMP) resolves to its long physical name.
  if(process.platform==='win32'&&/~[0-9]/.test(os.tmpdir()))assert.equal(data.longDirectory(os.tmpdir()).toLowerCase(),path.resolve(fs.realpathSync.native(os.tmpdir())).toLowerCase());
 }finally{fs.rmSync(base,{recursive:true,force:true});}
}
function assertPrepareBudgetRegressions(data=readonlyBridgeData()){
 assert.deepEqual(data.assertReviewedPrepareVersion('2.1.322'),{profile:'claude-2.1.322-git-bash-three-shell-v1',admission:false});
 assert.deepEqual(data.assertReviewedPrepareVersion('2.1.333'),{profile:'claude-2.1.333-git-bash-three-shell-v1',admission:false});
 assert.deepEqual(data.assertReviewedPrepareVersion('2.1.334'),{profile:'claude-2.1.334-git-bash-three-shell-v1',admission:false});
 assert.deepEqual(data.assertReviewedPrepareVersion('2.1.337'),{profile:'claude-2.1.337-git-bash-stdin-carrier-v1',admission:false});
 assert.deepEqual({...data.REVIEWED_PREPARE_WRAPPERS},{'claude-2.1.322-git-bash-three-shell-v1':'claude-2.1.322-git-bash-three-shell-v1','claude-2.1.333-git-bash-three-shell-v1':'claude-2.1.333-git-bash-three-shell-v1','claude-2.1.334-git-bash-three-shell-v1':'claude-2.1.333-git-bash-three-shell-v1','claude-2.1.337-git-bash-stdin-carrier-v1':'claude-2.1.337-git-bash-stdin-carrier-v1'},'2.1.334 observes the unchanged 2.1.333 wrapper; 2.1.337 its own stdin carrier');
 assertClaude2137StdinCarrier(data);
 assert(data.measureOriginalPrepare.toString().includes("if(!Object.hasOwn(REVIEWED_PREPARE_WRAPPERS,reviewedPrepare.profile)||selected.profile!==REVIEWED_PREPARE_WRAPPERS[reviewedPrepare.profile])fail('native-host-prepare-shell-wrapper-unsupported')"),'observed wrapper profile is bound to the reviewed host version');
 assert(data.measureOriginalPrepare.toString().includes('measureObservedPrepareFiles({...selected,profile:reviewedPrepare.profile},enrollment)'),'snapshot CODE is checked under the reviewed version profile');
 const request=require('./forge-native-host-request'),originalBuild=request.buildOwnerContext,priorVersion=process.env.FORGE_NATIVE_HOST_EXE_VERSION;let builds=0;
 try{
  request.buildOwnerContext=()=>{builds++;throw Object.assign(Error('DATA-only required owner context'),{code:'fixture-owner-context-required'});};
  for(const [version,code]of [[undefined,'native-host-prepare-version-missing'],['','native-host-prepare-version-missing'],['private-secret','native-host-prepare-version-invalid'],['2.1.335','native-host-prepare-version-unsupported'],['2.1.336','native-host-prepare-version-unsupported'],['2.1.338','native-host-prepare-version-unsupported'],['2.1.321','native-host-prepare-version-unsupported'],['__proto__','native-host-prepare-version-invalid'],['2.1.332','native-host-prepare-version-unsupported'],['2.1.323','native-host-prepare-version-unsupported']]){if(version===undefined)delete process.env.FORGE_NATIVE_HOST_EXE_VERSION;else process.env.FORGE_NATIVE_HOST_EXE_VERSION=version;assert.throws(()=>data.prepareTransportBudget({}),error=>error.code===code);assert.equal(builds,0,'denial precedes any OwnerContext inspection or admission');}
  process.env.FORGE_NATIVE_HOST_EXE_VERSION='2.1.322';assert.throws(()=>data.prepareTransportBudget({}),error=>error.code==='fixture-owner-context-required');assert.equal(builds,1,'matching hint still requires genuine owner context');
 }finally{request.buildOwnerContext=originalBuild;if(priorVersion===undefined)delete process.env.FORGE_NATIVE_HOST_EXE_VERSION;else process.env.FORGE_NATIVE_HOST_EXE_VERSION=priorVersion;}
 const measure=data.measureOriginalPrepare.toString();assert(measure.includes('assertReviewedPrepareVersion(enrollment.bootstrap.exe_version)'));assert(measure.indexOf('native-host-original-prepare-factory-required')<measure.indexOf('assertReviewedPrepareVersion'));assert(measure.indexOf('assertReviewedPrepareVersion')<measure.indexOf('currentLiveHost'));
 assert.throws(()=>data.measureOriginalPrepare({bootstrap:{exe_version:'2.1.333'}},'unused'),error=>error.code==='native-host-original-prepare-factory-required','JSON cannot bypass private original factory');
 const bootstrapDiagnostic=data.safeError(Object.assign(Error('PRIVATE_SETTINGS'),{code:'native-host-original-bootstrap-required'}));assert.match(bootstrapDiagnostic.guidance,/--hooks-only/);assert(!JSON.stringify(bootstrapDiagnostic).includes('PRIVATE_SETTINGS'));
 const cap=require('./forge-native-host-profile').prepareTimeoutCapMs();assert.equal(cap,1800000);
 assert.equal(data.calculatePrepareBudget(1800000,{}).prepare_timeout_ms,600000);
 assert.equal(data.calculatePrepareBudget(90000,{}).prepare_timeout_ms,90000);
 assert.equal(data.calculatePrepareBudget(1800000,{BASH_DEFAULT_TIMEOUT_MS:'120000',BASH_MAX_TIMEOUT_MS:'180000'}).prepare_timeout_ms,180000,'applied lower Bash cap is preserved');
 assert.equal(data.calculatePrepareBudget(1800000,{BASH_DEFAULT_TIMEOUT_MS:'60000',BASH_MAX_TIMEOUT_MS:'90000'}).prepare_timeout_ms,90000,'both applied lower limits are preserved');
 assert.equal(data.calculatePrepareBudget(1800000,{BASH_MAX_TIMEOUT_MS:'2400000'}).prepare_timeout_ms,cap,'larger host allowance cannot exceed the profile cap');
 assert.equal(data.calculatePrepareBudget(1800000,{BASH_MAX_TIMEOUT_MS:'1.2e5',BASH_DEFAULT_TIMEOUT_MS:'240_000'}).prepare_timeout_ms,240000);
 for(const raw of ['0','-1','Infinity','2;writer','1__2'])assert.throws(()=>data.calculatePrepareBudget(1800000,{BASH_MAX_TIMEOUT_MS:raw}),e=>e.code==='native-host-prepare-bash-timeout-invalid');
 for(const value of [90000,180000,240000,cap])assert.doesNotThrow(()=>data.assertInitialPrepareTimeout(value,value));for(const raw of [undefined,'1800000','600000',0,600000,1799999,1800001])assert.throws(()=>data.assertInitialPrepareTimeout(raw,cap),e=>e.code==='native-host-original-prepare-timeout-mismatch');
 assert.equal(data.calculatePrepareBudget(1800000,{BASH_MAX_TIMEOUT_MS:'1800000'}).prepare_timeout_ms,1800000,'real host allowance and canonical unit ceiling permit the bounded prepare');
 assert.equal(data.calculatePrepareBudget(90000,{BASH_MAX_TIMEOUT_MS:'1800000'}).prepare_timeout_ms,90000,'larger host allowance does not enlarge a smaller unit ceiling');
}
function assertLiveDataRegressions(ref,request){const data=readonlyBridgeData();
 // Pure DATA controls exercise the actual comparison helpers, not originalHook,
 // an OS producer, enrollment, admission, HMAC, Agent or a genuine SDK session.
 const carrierSession='fixture-carrier-session',carrierBootstrap={pid:321,started:'123456789012345678',exe:path.resolve('fixture-claude.exe'),exe_sha256:'a'.repeat(64),exe_version:'3.2.41',hook:path.resolve('fixture-forge-hook.js'),hook_sha256:'b'.repeat(64),config:path.resolve('fixture-claude-home')};
 const carrierValues=data.canonicalPrepareSessionValues({hostRuntime:'claude',sessionId:carrierSession},carrierBootstrap),carrierEnv=Object.fromEntries(carrierValues);assert.equal(carrierValues.length,11);
 assert.deepEqual(data.checkedHookCarrier(carrierSession,carrierBootstrap,{}),{sessionId:carrierSession,pid:321,started:carrierBootstrap.started,source_kind:'original-hook-current-os'});
 assert.equal(data.checkedHookCarrier(carrierSession,carrierBootstrap,carrierEnv).source_kind,'sessionstart-env-current-os');
 for(const[key]of carrierValues){const missing={...carrierEnv};delete missing[key];assert.throws(()=>data.checkedHookCarrier(carrierSession,carrierBootstrap,missing),e=>e.code==='native-host-live-hook-binding');const wrong={...carrierEnv,[key]:'foreign'};assert.throws(()=>data.checkedHookCarrier(carrierSession,carrierBootstrap,wrong),e=>e.code==='native-host-live-hook-binding');assert.throws(()=>data.checkedHookCarrier(carrierSession,carrierBootstrap,{[key]:''}),e=>e.code==='native-host-live-hook-binding');}
 let carrierGetterReads=0;const carrierGetter={...carrierEnv};Object.defineProperty(carrierGetter,carrierValues[0][0],{enumerable:true,get(){carrierGetterReads++;return carrierSession;}});assert.throws(()=>data.checkedHookCarrier(carrierSession,carrierBootstrap,carrierGetter),e=>e.code==='native-host-live-hook-binding');assert.equal(carrierGetterReads,0);
 for(const bad of [undefined,'',carrierSession+'\n','x'.repeat(257)])assert.throws(()=>data.checkedHookCarrier(bad,carrierBootstrap,{}),e=>e.code==='native-host-live-hook-binding');
 for(const argv of [['claude.exe'],['claude.exe','--session-id',carrierSession],['claude.exe','--session-id='+carrierSession]])assert.doesNotThrow(()=>data.assertOriginalHookSession(carrierSession,argv));
 for(const argv of [['claude.exe','--session-id'],['claude.exe','--session-id','foreign'],['claude.exe','--session-id=foreign'],['claude.exe','--session-id',carrierSession,'--session-id='+carrierSession]])assert.throws(()=>data.assertOriginalHookSession(carrierSession,argv),e=>e.code==='native-host-live-hook-binding');
 const combined=require('./forge-native-host-bridge').assertHostObservationAndIngress;assert.equal(typeof combined,'function');assert.throws(()=>combined(Object.freeze({}),Object.freeze({})),e=>e.code==='native-host-host-witness-required');
 assertPrepareBudgetRegressions(data);
 const quoted=value=>'"'+value.replace(/\\/g,'/')+'"',command=quoted(process.execPath)+' '+quoted(require.resolve('./forge-native-host-bridge'))+' prepare --input '+quoted(request.contextFile);const selected=data.validateInitialPrepareCommand(command);assert.equal(path.resolve(selected.nodeToken),path.resolve(process.execPath));assert.equal(path.resolve(selected.script),require.resolve('./forge-native-host-bridge'));assert.equal(path.resolve(selected.input),path.resolve(request.contextFile));assert.equal(data.validateInitialPrepareCommand('git status'),null);
 for(const bad of [command+'; echo writer',command+' | cat',command+' > out','ENV=value '+command,'node '+quoted(require.resolve('./forge-native-host-bridge'))+' prepare --input '+quoted(request.contextFile),command.replace(quoted(request.contextFile),'relative.json')])assert.throws(()=>data.validateInitialPrepareCommand(bad),e=>e.code==='native-host-initial-prepare-command');
 const shell='"C:/fixture/bash.exe" -lc "'+command.replace(/"/g,'\\"')+'"',proof={input:request.contextFile,node_exe:process.execPath};assert.doesNotThrow(()=>data.assertClosedPrepareShell(shell,proof));for(const bad of ['"C:/fixture/bash.exe" -lc "'+command.replace(/"/g,'\\"')+'; echo writer"','"C:/fixture/bash.exe" /tmp/unknown-script.sh'])assert.throws(()=>data.assertClosedPrepareShell(bad,proof));
 // Pure Windows DATA controls: no snapshot bytes, environment values, factory
 // or observation capability is embedded here. Actual snapshot positive is the
 // separately pinned private observation, not a fabricated canonical host.
 if(process.platform==='win32'){
  const body="source /c/fixture/shell-snapshots/snapshot-bash-1234567890123-Abc123.sh 2>/dev/null || true && export TEMP='C:/fixture/tmp' TMP='C:/fixture/tmp' && shopt -u extglob 2>/dev/null || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && eval '"+command+"' < /dev/null && pwd -P >| /c/fixture/tmp/claude-ab12-cwd";
  const parsed=data.parseObservedPrepareBody(body,proof);assert.equal(parsed.command_sha256,hash(Buffer.from(command)));assert.equal(path.basename(parsed.snapshot),'snapshot-bash-1234567890123-Abc123.sh');
  // Pure DATA controls; the real factory alone derives its private expected
  // block from current branded enrollment/actor, never these fixture objects.
  const actor={hostRuntime:'claude',sessionId:'00000000-0000-4000-8000-000000000001'},bootstrap={pid:321,started:'123456789012345678',exe:path.resolve('fixture-claude.exe'),exe_sha256:'a'.repeat(64),exe_version:'3.2.41',hook:path.resolve('fixture-forge-hook.js'),hook_sha256:'b'.repeat(64),config:path.resolve('fixture-claude-home')};
  const exported=data.canonicalPrepareSessionExports(actor,bootstrap),lines=exported.split('\n');assert.equal(lines.length,12);assert.equal(lines[11],':');assert.equal(lines[0],"export FORGE_CLAUDE_OWNER_SESSION_ID='"+actor.sessionId+"'");assert.equal(lines[2],"export FORGE_NATIVE_HOST_PID='321'");
  const names=['FORGE_CLAUDE_OWNER_SESSION_ID','FORGE_CLAUDE_OWNER_SOURCE','FORGE_NATIVE_HOST_PID','FORGE_NATIVE_HOST_STARTED','FORGE_NATIVE_HOST_EXE','FORGE_NATIVE_HOST_EXE_SHA256','FORGE_NATIVE_HOST_EXE_VERSION','FORGE_NATIVE_HOST_HOOK','FORGE_NATIVE_HOST_HOOK_SHA256','FORGE_NATIVE_HOST_CONFIG_DIR','FORGE_NATIVE_HOST_BOOTSTRAP_SOURCE'];assert.deepEqual(lines.slice(0,11).map(line=>/^export ([A-Z0-9_]+)=/.exec(line)[1]),names);
  const at=' && shopt -u extglob',withBlock=block=>body.replace(at,' && '+block+at),canonical=withBlock(exported),bound={...proof,session_exports:exported},result=data.parseObservedPrepareBody(canonical,bound);assert.equal(result.command_sha256,parsed.command_sha256);assert.equal(result.session_exports_sha256,hash(Buffer.from(exported)));assert.deepEqual(data.parseObservedPrepareBody(body,bound),parsed,'legacy R7 is byte-equivalent data');
  const ownerPair=lines.slice(0,2).join('\n')+'\n';for(const count of [1,2,8,9,16]){const prefix=('\n'+ownerPair).repeat(count)+'\n';const accepted=data.parseObservedPrepareBody(withBlock(prefix+exported),bound);assert.equal(accepted.session_exports_sha256,hash(Buffer.from(exported)));assert.equal(accepted.command_sha256,parsed.command_sha256);}
  for(const prefix of [ownerPair.repeat(17),('\n'+ownerPair).repeat(17)+'\n','\n',ownerPair.replace(actor.sessionId,'foreign-session'),ownerPair.split('\n').reverse().join('\n'),ownerPair+'export FORGE_NATIVE_HOST_PID=1\n',ownerPair+'export EXTRA=1\n',ownerPair+'$(echo writer)\n',ownerPair+'; echo writer\n',lines[0]+'\n',ownerPair.replace("'claude-sessionstart-env-v1'","'foreign-source'")])assert.throws(()=>data.parseObservedPrepareBody(withBlock(prefix+exported),bound),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');
  assert.throws(()=>data.parseObservedPrepareBody(canonical,proof),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');
  for(let i=0;i<11;i++){const bad=[...lines];bad[i]+='foreign';assert.throws(()=>data.parseObservedPrepareBody(withBlock(bad.join('\n')),bound),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');}
  const swapped=[...lines];[swapped[0],swapped[1]]=[swapped[1],swapped[0]];
  for(const block of [lines.slice(1).join('\n'),[lines[0],...lines].join('\n'),swapped.join('\n'),exported+'\nexport EXTRA=1',exported.replace(/\n:$/,'\ntrue'),exported+'; echo writer',exported.replace(/\n/g,'\r\n'),exported.replace("'321'","'322'"),exported.replace("'"+actor.sessionId+"'","'foreign-session'")])assert.throws(()=>data.parseObservedPrepareBody(withBlock(block),bound),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');
  for(const bad of [canonical.replace(' && { \\builtin unalias', ' && '+exported+' && { \\builtin unalias'),body.replace(' && { \\builtin unalias',' && '+exported+' && { \\builtin unalias'),canonical+'; echo writer',canonical.replace(command,command+'; echo writer')])assert.throws(()=>data.parseObservedPrepareBody(bad,bound),e=>/^native-host-(prepare-|initial-prepare-)/.test(e.code));
  const insideEval=body.replace(command,command+' && '+exported+at);assert.throws(()=>data.parseObservedPrepareBody(insideEval,bound),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');
  const wrongHead=body.replace(' && eval ', ' && '+exported+' && eval ');assert.throws(()=>data.parseObservedPrepareBody(wrongHead,bound),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');
  const foreignSession=data.canonicalPrepareSessionExports({...actor,sessionId:'00000000-0000-4000-8000-000000000002'},bootstrap);assert.throws(()=>data.parseObservedPrepareBody(canonical,{...proof,session_exports:foreignSession}),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');
  for(const stale of [{...bootstrap,pid:322},{...bootstrap,started:'123456789012345679'},{...bootstrap,hook_sha256:'c'.repeat(64)}])assert.throws(()=>data.parseObservedPrepareBody(canonical,{...proof,session_exports:data.canonicalPrepareSessionExports(actor,stale)}),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');
  for(const bad of [{...bootstrap,pid:0},{...bootstrap,started:'not-time'},{...bootstrap,hook:'relative-hook.js'},{...bootstrap,exe_sha256:'unknown'},{...bootstrap,exe_version:'03.2.41'},{...bootstrap,exe_version:undefined}])assert.throws(()=>data.canonicalPrepareSessionExports(actor,bad),e=>e.code==='native-host-prepare-session-exports');

  for(const bad of [body+'; echo writer',body.replace('source ','source evil; '),body.replace("TMP='C:/fixture/tmp'","TMP='C:/different'"),body.replace('claude-ab12-cwd','unbound-output'),body.replace('1234567890123-Abc123','unknown'),body.replace(command,command+'; echo writer')])assert.throws(()=>data.parseObservedPrepareBody(bad,proof),e=>/^native-host-(prepare-|initial-prepare-)/.test(e.code));
  // Claude 2.1.333 wrapper DATA (#546): \builtin shopt, braced eval, quoted
  // cwd file and an 8.3 TEMP alias. Same command, gates and refusals as 2.1.322.
  const body2133="source /c/fixture/shell-snapshots/snapshot-bash-1234567890123-Abc123.sh 2>/dev/null || true && export TEMP='C:\\FIXTUR~1\\tmp' TMP='C:\\FIXTUR~1\\tmp' && \\builtin shopt -u extglob 2>/dev/null || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && { eval '"+command+"' < /dev/null; } && pwd -P >| '/c/FIXTUR~1/tmp/claude-ab12-cwd'";
  const parsed2133=data.parseObservedPrepareBody(body2133,proof);assert.equal(parsed2133.profile,'claude-2.1.333-git-bash-three-shell-v1');assert.equal(parsed2133.command_sha256,parsed.command_sha256);assert.equal(parsed.profile,'claude-2.1.322-git-bash-three-shell-v1');
  const at2133=' && \\builtin shopt -u extglob',with2133=block=>body2133.replace(at2133,' && '+block+at2133),legacyOwner=lines[0]+'\n'+lines[1]+'\n\n';
  for(const block of [legacyOwner.repeat(17)+exported])assert.throws(()=>data.parseObservedPrepareBody(with2133(block),bound),e=>e.code==='native-host-prepare-shell-wrapper-unsupported','legacy owner-only prefix is bounded');
  for(const block of [exported,legacyOwner+exported,legacyOwner.repeat(9)+exported,legacyOwner.repeat(16)+exported])assert.equal(data.parseObservedPrepareBody(with2133(block),bound).session_exports_sha256,hash(Buffer.from(exported)));
  assert.equal(data.parseObservedPrepareBody(withBlock(legacyOwner.repeat(3)+exported),bound).session_exports_sha256,hash(Buffer.from(exported)),'legacy owner-only prefix is profile-independent');
  const foreignOwner=data.canonicalPrepareSessionExports({...actor,sessionId:'00000000-0000-4000-8000-000000000002'},bootstrap).split('\n');
  for(const block of [foreignOwner[0]+'\n'+foreignOwner[1]+'\n\n'+exported,legacyOwner+'export EXTRA=1\n\n'+exported,exported+'\n'+legacyOwner+exported,'echo writer\n'+exported,legacyOwner+legacyOwner.slice(1)+exported])assert.throws(()=>data.parseObservedPrepareBody(with2133(block),bound),e=>e.code==='native-host-prepare-shell-wrapper-unsupported');
  for(const bad of [body2133+'; echo writer',body2133.replace("{ eval '"+command+"' < /dev/null; }","eval '"+command+"' < /dev/null"),body2133.replace("'/c/FIXTUR~1/tmp/claude-ab12-cwd'","/c/FIXTUR~1/tmp/claude-ab12-cwd"),body2133.replace("claude-ab12-cwd'","claude-ab12-cwd' ; echo"),body2133.replace('/c/FIXTUR~1/tmp/claude','/c/~/tmp/claude'),body2133.replace(command,command+'; echo writer'),body2133.replace(' && \\builtin shopt',' && shopt')])assert.throws(()=>data.parseObservedPrepareBody(bad,proof),e=>/^native-host-(prepare-|initial-prepare-)/.test(e.code));
 }
 for(const bad of [Buffer.from('export PATH=/c/x\n'.repeat(40)),Buffer.from('#\n'.repeat(38)+"export PATH=/c/x;echo\nexport PATH='/c/x'\n")])assert.throws(()=>data.validateObservedPrepareSnapshot(bad,'claude-2.1.333-git-bash-three-shell-v1'),e=>e.code==='native-host-prepare-snapshot-unsupported');
 assertClaude2133SnapshotCode(data);assertClaude2134SnapshotCode(data);assertLongDirectoryRefusesReparse(data);
 assert.throws(()=>data.validateObservedPrepareSnapshot(Buffer.from('#\n'),'claude-9.9.9-unknown'),e=>e.code==='native-host-prepare-snapshot-unsupported');
 for(const bad of [Buffer.alloc(65537),Buffer.from('export PATH=bad\n'),Buffer.from([0xff]),Buffer.from('function node { echo writer; }\n')])assert.throws(()=>data.validateObservedPrepareSnapshot(bad),e=>e.code==='native-host-prepare-snapshot-unsupported');
 const directory=process.env.CLAUDE_CONFIG_DIR,hook=path.join(directory,'fixture-live-hook.js'),settings=path.join(directory,'fixture-live-settings.json');fs.writeFileSync(hook,'// data-only physical config test\n',{flag:'wx'});try{const good={hooks:{PreToolUse:[{matcher:'*',hooks:[{type:'command',command:fs.realpathSync.native(process.execPath),args:[hook,'native-live','pre'],onFailure:'block'}]}]}};put(settings,good);assert.doesNotThrow(()=>data.assertNativePreSettings([settings],{hook}));for(const mutate of [v=>v.disableAllHooks=true,v=>v.hooks.PreToolUse[0].matcher='Agent',v=>delete v.hooks.PreToolUse[0].hooks[0].onFailure,v=>v.hooks.PreToolUse[0].hooks[0].async=true,v=>v.hooks.PreToolUse[0].hooks[0].args[0]=path.join(directory,'foreign-hook.js')]){const bad=structuredClone(good);mutate(bad);put(settings,bad);assert.throws(()=>data.assertNativePreSettings([settings],{hook}));}put(settings,good);assert.throws(()=>data.assertNativePreSettings([settings,settings],{hook}),e=>e.code==='native-host-native-hook-settings-ambiguous');}finally{fs.unlinkSync(settings);fs.unlinkSync(hook);}
 // Configuration DATA only: fail before paid Agent/handoff, without changing operator settings.
 {const directory=process.env.CLAUDE_CONFIG_DIR,hook=path.join(directory,'fixture-native-post-hook.js'),settings=path.join(directory,'fixture-native-post-settings.json');fs.writeFileSync(hook,'// configuration DATA only\n',{flag:'wx'});try{
  const good={hooks:{PostToolUse:[{matcher:'*',hooks:[{type:'command',command:fs.realpathSync.native(process.execPath),args:[hook,'native-live','post'],onFailure:'block',timeout:1800}]}]}};put(settings,good);assert.doesNotThrow(()=>data.assertNativePostSettings([settings],{hook}));const longer=structuredClone(good);longer.hooks.PostToolUse[0].hooks[0].timeout=3600;put(settings,longer);assert.doesNotThrow(()=>data.assertNativePostSettings([settings],{hook}));
  for(const timeout of [undefined,null,0,600,'1800']){const bad=structuredClone(good);if(timeout===undefined)delete bad.hooks.PostToolUse[0].hooks[0].timeout;else bad.hooks.PostToolUse[0].hooks[0].timeout=timeout;put(settings,bad);assert.throws(()=>data.assertNativePostSettings([settings],{hook}),e=>e.code==='native-host-native-posthook-timeout-1800-required');}
  for(const mutate of [v=>v.hooks.PostToolUse[0].matcher='Agent',v=>delete v.hooks.PostToolUse[0].hooks[0].onFailure,v=>v.hooks.PostToolUse[0].hooks[0].async=true,v=>v.hooks.PostToolUse[0].hooks[0].args[0]=path.join(directory,'foreign-hook.js')]){const bad=structuredClone(good);mutate(bad);put(settings,bad);assert.throws(()=>data.assertNativePostSettings([settings],{hook}),e=>e.code==='native-host-native-hook-config');}
  put(settings,good);assert.throws(()=>data.assertNativePostSettings([settings,settings],{hook}),e=>e.code==='native-host-native-posthook-required');put(settings,{hooks:{}});assert.throws(()=>data.assertNativePostSettings([settings],{hook}),e=>e.code==='native-host-native-posthook-required');
 }finally{fs.unlinkSync(settings);fs.unlinkSync(hook);}}
assert.equal(data.liveRuntimeHome(),fs.realpathSync.native(process.env.CLAUDE_CONFIG_DIR));assert.deepEqual(data.normalizeReference({...ref}),ref);const requestSHA=require('./forge-code-roots').digest(request),live={...ref,request_sha256:requestSHA};assert.deepEqual(data.normalizeReference(live),live);assert.equal(live.request_sha256,requestSHA);assert.throws(()=>data.normalizeReference({...live,request_sha256:'invalid'}),e=>e.code==='native-host-protocol-sha256');assert.throws(()=>data.normalizeReference({...live,extra:true}),e=>e.code==='native-host-reference-schema');
 for(const code of ['ENOENT','ECONNREFUSED','native-host-owner-unavailable']){assert.equal(data.liveHistoricalStatusAllowed('status',{code}),true);for(const command of ['accept','replay','relay'])assert.equal(data.liveHistoricalStatusAllowed(command,{code}),false);}for(const code of ['native-host-live-mac','native-host-live-unverified-prechallenge-refusal','native-host-live-control-source','native-host-header-binding','native-host-reference-schema','native-host-live-ipc-cap','EACCES'])assert.equal(data.liveHistoricalStatusAllowed('status',{code}),false);
 // DUMMY-key protocol DATA only: no socket, real key, host/profile or enrollment.
 {const key=Buffer.alloc(32,91),domain='forge-native463-original-hook/v1',reported={code:'native-host-live-original-prebash-required',stage:'native-host-bridge',provider_called:true,source_error:{kind:'native-host-source-error-v1',error_class:'TypeError',frames:[{file:'forge-native-host-bridge.js',line:28,column:3}]}};
 const early={protocol_version:1,ack:'refused',error:reported},first=value=>{const error=data.unverifiedPrechallengeRefusal(value);if(error)throw error;const{server_mac,...unsigned}=value;data.checkLiveMac(key,{domain:domain+'/challenge',...unsigned},server_mac);return value;};
 const error=data.unverifiedPrechallengeRefusal(early);assert.equal(error.code,'native-host-live-unverified-prechallenge-refusal');assert.equal(error.provider_called,'unknown');assert.throws(()=>first(early),e=>e===error||e.code===error.code);
 const retained=data.safeError(error);assert.equal(retained.provider_called,'unknown');assert.equal(retained.unverified_refusal.trust,'UNAUTHENTICATED');assert.equal(retained.unverified_refusal.reported_code,reported.code);assert.deepEqual(retained.unverified_refusal.reported_source_error,reported.source_error);
 assert.deepEqual(data.safeError(Object.assign(new Error(error.code),retained)).unverified_refusal,retained.unverified_refusal,'wrapped diagnostic preserves explicit unverified trust');
 const invalid={...retained.unverified_refusal,trust:'AUTHENTICATED'};assert(!Object.hasOwn(data.safeError({code:error.code,unverified_refusal:invalid}),'unverified_refusal'));
 for(const value of [{...early,extra:'foreign'}, {...early,protocol_version:2}, {...early,error:{...reported,message:'PRIVATE_MUST_NOT_ESCAPE'}}, {...early,server_mac:'0'.repeat(64)}])assert.equal(data.unverifiedPrechallengeRefusal(value),null);
 let accessed=0;const getter={protocol_version:1,ack:'refused'};Object.defineProperty(getter,'error',{enumerable:true,get(){accessed++;return reported;}});assert.equal(data.unverifiedPrechallengeRefusal(getter),null);assert.equal(accessed,0);
 const challenge={protocol_version:1,kind:'native-host-live-control-challenge',nonce:'a'.repeat(64),sequence:1,binding:{attempt_id:'dummy-attempt'},tool_use_id:null,command:'status'},signed={...challenge,server_mac:data.macLive(key,{domain:domain+'/challenge',...challenge}).toString('hex')};assert.equal(first(signed),signed);assert.throws(()=>first({...signed,sequence:2}),e=>e.code==='native-host-live-mac');
 const response={protocol_version:1,ack:'refused',error:reported},signedAck={...response,server_mac:data.macLive(key,{domain:domain+'/ack',nonce:challenge.nonce,sequence:challenge.sequence,response}).toString('hex')},ack=value=>{const{server_mac,...unsigned}=value;data.checkLiveMac(key,{domain:domain+'/ack',nonce:challenge.nonce,sequence:challenge.sequence,response:unsigned},server_mac);};assert.doesNotThrow(()=>ack(signedAck));assert.throws(()=>ack(response),e=>e.code==='native-host-live-mac');assert.throws(()=>ack({...signedAck,error:{...reported,code:'native-host-foreign'}}),e=>e.code==='native-host-live-mac');key.fill(0);}
 const marker='PRIVATE_MESSAGE_MUST_NOT_ESCAPE',sanitized=data.safeError({code:'native-host-os-observation-refused',message:marker,os_diagnostic:{action:'acl',status:2,signal:null,spawn_code:null,typed_error:'native-host-os-observation-refused',exception_type:'System.Security.AccessControl.PrivilegeNotHeldException',hresult:-2147024891,stderr_captured_bytes:630,stderr_captured_sha256:'a'.repeat(64),stderr_may_be_truncated:false,raw:marker,command_line:marker,message:marker}});assert.equal(sanitized.os_diagnostic.hresult,-2147024891);assert.equal(sanitized.os_diagnostic.status,2);assert.equal(sanitized.os_diagnostic.exception_type,'System.Security.AccessControl.PrivilegeNotHeldException');assert.equal(sanitized.os_diagnostic.signal,null);assert.equal(sanitized.provider_called,'unknown');assert(!JSON.stringify(sanitized).includes(marker));assert(!Object.hasOwn(sanitized.os_diagnostic,'raw'));
}

// Serialized into this fixture's private Node preload before any Accounts/VCS import.
// Only failed original Git status results are observed; no command or env is changed.
function fixtureGitFailureObserver(fixtureRoot,sourceRoot,privateParent){
  const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),child=require('node:child_process'),original=child.spawnSync;
  const hash=value=>crypto.createHash('sha256').update(value).digest('hex'),key=value=>process.platform==='win32'?value.toLowerCase():value;
  // The shared preload also runs in the parent/fixture host. Observe only the
  // original positive bridge OWNER, not their expected negative test commands.
  const expectedScript=path.join(sourceRoot,'scripts/forge-native-host-bridge.js'),expectedInput=path.join(fixtureRoot,'owner-input.json'),expectedObservation=path.join(fixtureRoot,'host-observation.json'),argv=process.argv;
  if(argv.length!==7||argv[2]!=='owner'||argv[3]!=='--input'||argv[5]!=='--host-observation'||key(path.resolve(argv[1]||''))!==key(expectedScript)||key(path.resolve(argv[4]||''))!==key(expectedInput)||key(path.resolve(argv[6]||''))!==key(expectedObservation))return;
  try{for(const file of [expectedScript,expectedInput,expectedObservation])if(key(fs.realpathSync.native(file))!==key(file)||!fs.lstatSync(file).isFile()||fs.lstatSync(file).isSymbolicLink())return;}catch{return;}
  const directory=path.join(fixtureRoot,'git-failure-observations'),lockFile=path.join(directory,'.observer.lock');
  const MAX_FILES=16,MAX_TOTAL=262144,MAX_RECORD=16384,MAX_STDERR=8192,MAX_HASH=67108864;let sequence=0;
  function own(value,name){const row=value&&(typeof value==='object'||typeof value==='function')?Object.getOwnPropertyDescriptor(value,name):null;return row&&Object.hasOwn(row,'value')?row.value:undefined;}
  function token(value){return typeof value==='string'&&/^[A-Za-z0-9_.-]{1,128}$/.test(value)?value:null;}
  function byteFacts(value){if(!Buffer.isBuffer(value)&&typeof value!=='string')return{bytes:null,sha256:null};const size=Buffer.isBuffer(value)?value.length:Buffer.byteLength(value);return{bytes:size,sha256:size<=MAX_HASH?hash(value):null};}
  function redactPrefix(text,prefix){if(typeof prefix!=='string'||!prefix)return text;const needle=prefix.toLowerCase(),haystack=text.toLowerCase();let start=0,result='';for(;;){const at=haystack.indexOf(needle,start);if(at<0)return result+text.slice(start);result+=text.slice(start,at)+'[PRIVATE_PREFIX]';start=at+prefix.length;}}
  function sanitizedStderr(value,effectiveEnv){
    if(!Buffer.isBuffer(value)&&typeof value!=='string')return null;
    let text=(Buffer.isBuffer(value)?value.subarray(0,MAX_STDERR):Buffer.from(value).subarray(0,MAX_STDERR)).toString('utf8');
    const prefixes=[fixtureRoot,privateParent,sourceRoot,...['HOME','USERPROFILE','CODEX_HOME','CLAUDE_CONFIG_DIR','APPDATA','LOCALAPPDATA','TEMP','TMP'].map(name=>process.env[name])].filter(value=>typeof value==='string'&&value.length>=4).sort((a,b)=>b.length-a.length);
    for(const prefix of prefixes){const slash=prefix.replaceAll('\\','/');for(const variant of [prefix,slash,slash.replace(/^([A-Za-z]):/,(_,drive)=>'/'+drive.toLowerCase()),prefix.replaceAll('\\','\\\\')])text=redactPrefix(text,variant);}
    // Redact exact known secret values in memory, without persisting the values.
    for(const env of [process.env,effectiveEnv])if(env&&typeof env==='object')for(const name of Object.keys(env))if(/TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|CREDENTIAL|AUTHORIZATION|COOKIE/i.test(name)){const value=own(env,name);if(typeof value==='string'&&value.length>=6)text=text.split(value).join('[REDACTED_SECRET]');}
    text=text.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g,'[REDACTED_SECRET]')
      .replace(/\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+\/=\-]{8,}/gi,'[REDACTED_AUTHORIZATION]')
      .replace(/\b(?:Authorization|Proxy-Authorization|Cookie|Set-Cookie)[ \t]*:[^\r\n]*/gi,'[REDACTED_AUTHORIZATION_HEADER]')
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,'[REDACTED_SECRET]')
      .replace(/\b((?:https?|ssh|git):\/\/)[^\/\s:@]+:[^\/\s@]+@/gi,'$1[REDACTED_SECRET]@')
      .replace(/\b(authorization|[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)[A-Za-z0-9_]*)[ \t]*[=:][ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n]+)/gi,'$1=[REDACTED_SECRET]')
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/\r\n/g,'\n').replace(/[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ');
    return Buffer.from(text).subarray(0,MAX_STDERR).toString('utf8');
  }
  function observe(args,result,thrown){
    let lock=null,lockIdentity=null;try{
      const[command,argv,options]=args;if(typeof command!=='string'||!['git','git.exe'].includes(path.basename(command).toLowerCase())||!Array.isArray(argv)||argv.length!==6||argv[0]!=='-C'||typeof argv[1]!=='string'||argv[2]!=='status'||argv[3]!=='--porcelain'||argv[4]!=='-uall'||argv[5]!=='-z')return;
      const cwd=fs.realpathSync.native(argv[1]);if(key(path.resolve(argv[1]))!==key(cwd)||key(fs.realpathSync.native(fixtureRoot))!==key(fixtureRoot)||key(fs.realpathSync.native(privateParent))!==key(privateParent)||key(path.dirname(fixtureRoot))!==key(privateParent))return;
      const relative=path.relative(fixtureRoot,cwd).replaceAll('\\','/');if(!/^owner-fixture-[A-Za-z0-9_-]+\/(?:alpha|beta)$/.test(relative))return;
      const effectiveEnv=options&&typeof options==='object'&&options.env!==undefined?options.env:process.env;if(!effectiveEnv||typeof effectiveEnv!=='object')return;
      const selectedGitEnv=['GIT_OPTIONAL_LOCKS','GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_CEILING_DIRECTORIES','GIT_CONFIG','GIT_CONFIG_GLOBAL','GIT_CONFIG_SYSTEM','GIT_CONFIG_NOSYSTEM','GIT_CONFIG_COUNT','GIT_CONFIG_PARAMETERS','GIT_NO_REPLACE_OBJECTS'].map(name=>{const present=Object.hasOwn(effectiveEnv,name),value=own(effectiveEnv,name),facts=typeof value==='string'?byteFacts(value):{bytes:null,sha256:null};return{name,present,...facts};});
      const failure=thrown||own(result,'error'),stdout=own(result,'stdout')??own(failure,'stdout'),stderr=own(result,'stderr')??own(failure,'stderr'),status=own(result,'status')??own(failure,'status'),signal=own(result,'signal')??own(failure,'signal'),stdoutFacts=byteFacts(stdout),stderrFacts=byteFacts(stderr),message=own(failure,'message');
      const record={schema_version:1,operation:'git-status-porcelain-uall-z',process_scope:'fixed-positive-bridge-owner',observation:thrown?'original-throw':'original-failed-result',at:new Date().toISOString(),observer_pid:process.pid,root_relative:relative,physical_root_sha256:hash(key(cwd)),fixture_root_sha256:hash(key(fixtureRoot)),environment_scope:effectiveEnv===process.env?'inherited-process':'explicit-options',selected_git_env:selectedGitEnv,status:Number.isSafeInteger(status)?status:null,signal:signal===null?null:token(signal),error_code:token(own(failure,'code')),error_message_facts:byteFacts(message),stdout_captured:stdoutFacts,stderr_captured:stderrFacts,stderr_sanitized_prefix:sanitizedStderr(stderr,effectiveEnv),stderr_prefix_truncated:typeof stderrFacts.bytes==='number'?stderrFacts.bytes>MAX_STDERR:null,privacy:'private bounded sanitized stderr only; no stdout content, raw command, raw env, raw stack or credential values'};
      const bytes=Buffer.from(JSON.stringify(record)+'\n');if(bytes.length>MAX_RECORD)return;
      try{fs.mkdirSync(directory,{mode:0o700});}catch(error){if(error.code!=='EEXIST')return;}
      const stat=fs.lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink()||key(fs.realpathSync.native(directory))!==key(directory))return;
      try{lock=fs.openSync(lockFile,'wx',0o600);lockIdentity=fs.fstatSync(lock);}catch{return;}
      let total=0,count=0;for(const name of fs.readdirSync(directory)){if(name==='.observer.lock')continue;if(!/^failure-[0-9]+-[0-9]+-[a-f0-9]{16}\.json$/.test(name))return;const item=fs.lstatSync(path.join(directory,name));if(!item.isFile()||item.isSymbolicLink()||item.nlink!==1||item.size>MAX_RECORD)return;total+=item.size;count++;}
      if(count>=MAX_FILES||total+bytes.length>MAX_TOTAL)return;
      fs.writeFileSync(path.join(directory,'failure-'+process.pid+'-'+(++sequence)+'-'+crypto.randomBytes(8).toString('hex')+'.json'),bytes,{flag:'wx',mode:0o600});
    }catch{}finally{if(lock!==null){try{fs.closeSync(lock);}catch{}try{const current=fs.lstatSync(lockFile);if(!current.isSymbolicLink()&&current.dev===lockIdentity.dev&&current.ino===lockIdentity.ino)fs.unlinkSync(lockFile);}catch{}}}
  }
  child.spawnSync=function(...args){let result;try{result=Reflect.apply(original,this,args);}catch(error){observe(args,null,error);throw error;}if(result&&(own(result,'error')||own(result,'status')!==0))observe(args,result,null);return result;};
}

const { get: fixtureNativeStackGet, set: fixtureNativeStackSet } =
  Object.getOwnPropertyDescriptor(new Error(),'stack') || {};
function fixtureTestSourceError(error) {
  if (!error || !['object','function'].includes(typeof error)) return null;
  let descriptor;try { descriptor=Object.getOwnPropertyDescriptor(error,'stack'); } catch { return null; }
  let stack=descriptor&&Object.hasOwn(descriptor,'value')?descriptor.value:null;
  if (descriptor && typeof fixtureNativeStackGet==='function'
      && descriptor.get===fixtureNativeStackGet && descriptor.set===fixtureNativeStackSet) {
    try { stack=Reflect.apply(fixtureNativeStackGet,error,[]); } catch { return null; }
  }
  if (typeof stack!=='string'||stack.length>32768) return null;
  const prefix=__filename+':',frames=[];
  for (const line of stack.split('\n').slice(1,65)) {
    if (!/^\s*at\s/.test(line)) continue;
    const index=line.lastIndexOf(prefix);if(index<0||index>0&&!/[\s(]/.test(line[index-1]))continue;
    const location=/^([1-9]\d{0,6}):([1-9]\d{0,6})\)?$/.exec(line.slice(index+prefix.length));if(!location)continue;
    frames.push({file:path.basename(__filename),line:Number(location[1]),column:Number(location[2])});
    if(frames.length===4)break;
  }
  return frames.length?{kind:'native463-fixture-test-source-error-v1',frames}:null;
}
async function assertReadClientSerializationData() {
 // Original relay/header/server functions and real lock/lease APIs; DATA authority callbacks only.
 const vm=require('node:vm'),{EventEmitter}=require('node:events'),lock=require('./forge-lock'),lease=require('./forge-unit-lease'),file=path.join(__dirname,'forge-native-host-bridge.js'),raw=fs.readFileSync(file,'utf8'),auth=readonlyBridgeData();
 const extract=(a,b)=>{assert.equal(raw.split(a).length,2);const at=raw.indexOf(a),end=raw.indexOf(b,at);assert(end>at);return raw.slice(at,end);};
 const relayBody=extract('async function relayCurrentHostHook(','\nfunction liveChallenge('),serverBody=extract('function serveLiveHook(','\n\nconst ordinaryFileLockDeferrals='),headerBody=extract('function startServer(','\nfunction readback('),one=n=>{const rows=raw.split('\n').filter(x=>x.startsWith('function '+n+'('));assert.equal(rows.length,1);return rows[0];};
 const lab=fs.mkdtempSync(path.join(os.tmpdir(),'forge-read-client-data-')),keyDir=path.join(lab,'auth');fs.mkdirSync(keyDir,{mode:0o700});
 const token='DATA-owner-token',gen='DATA-generation',unit='execute-task/T01',deadline=Date.now()+30000,key=Buffer.alloc(32,9),leasePath=lease.leaseFile(lab,unit);fs.mkdirSync(path.dirname(leasePath),{recursive:true});fs.writeFileSync(leasePath,JSON.stringify({protocol_version:lease.PROTOCOL_VERSION,unit,owner_token:token,generation:gen,acquired_at:Date.now(),heartbeat_at:Date.now(),expires_at:deadline,grace_ms:0}));
 let connections=0,clientClosed=0,profileCalls=0,releaseCalls=0,connectServer,probeOnce=false;const endings=[],endWaiters=[],allSockets=[],heldKeys=[],trace=[];
 const binding={attempt_id:'DATA-attempt',dispatch_id:'DATA-dispatch',request_sha256:'DATA-request',session_sha256:'DATA-session-sha',window_sha256:'DATA-window'},ref={attempt_id:binding.attempt_id,dispatch_id:binding.dispatch_id,request_sha256:binding.request_sha256,host_session_sha256:binding.session_sha256,profile_id:'DATA-profile',endpoint:'DATA-pipe',directory:'DATA-spool'};
 let observed={sha256:binding.window_sha256,binding:{native_host_relay:ref,unit_key:unit,lease_generation:gen,lease_deadline_at:deadline,owner_token_sha256:hash(token)}};
 const make=()=>{const s=new EventEmitter();s.destroyed=false;s.closed=false;s.setTimeout=()=>s;s.destroy=e=>{if(s.closed)return s;s.destroyed=true;if(e)s.emit('error',e);s.closed=true;s.emit('close');return s;};allSockets.push(s);return s;};
 const finishServer=s=>{if(!s.closed){s.closed=true;s.emit('close');}};
 const nextEnd=()=>endings.length?Promise.resolve(endings.shift()):new Promise(resolve=>endWaiters.push(resolve));
 const server=new EventEmitter(),row={enrollment:{live:true},liveSequence:0,activity:{assertIngressCurrent(){trace.push('ingress');}}};server.listen=()=>server;
 const sc={nonfatalUnsealedHookRefusals:new WeakSet(),Buffer,crypto,path,LIVE_DOMAIN:'DATA-domain',LIVE_PHASES:['pre','post','stop'],LIMIT:{body:2048,header:4096},json:v=>Buffer.from(JSON.stringify(v)+'\n'),parse:b=>JSON.parse(b.toString('utf8')),hash,nativeDigest:digest,net:{createServer(fn){connectServer=fn;return server;}},endpoint:()=>ref.endpoint,
  currentChannel:()=>trace.push('channel'),currentLiveBinding:()=>binding,liveKey:()=>Buffer.from(key),macLive:auth.macLive,checkLiveMac:auth.checkLiveMac,closed:(v,ks,code)=>{if(Object.keys(v).sort().join(',')!==ks.slice().sort().join(','))throw Object.assign(Error(code),{code});},fail:code=>{throw Object.assign(Error(code),{code});},safeError:auth.safeError,
  livePrechallengeStamp:()=>null,beginLivePrechallenge:()=>null,measureLivePrechallenge:(o,k,fn)=>fn(),finishLivePrechallenge:()=>{},verifyLiveSender:()=>trace.push('sender'),checkedAgentProjection:()=>undefined,retainLiveObservation:()=>{profileCalls++;trace.push('retain');return{};},liveControlCommands:()=>({accept:'DATA-accept',replay:'DATA-replay'}),checkpoint:()=>trace.push('failed-checkpoint'),liveHookOutput:()=>({}),waitForCompletion:()=>assert.fail('Read-only transactions cannot enter completion pending'),sendLiveReady:()=>assert.fail('Read-only data is not ready authority'),
  reply(s,v){if(v.ack==='live-retained'&&!probeOnce){probeOnce=true;const probe=make(),denied=make();probe.write=b=>{probe.frame=JSON.parse(b)};probe.end=()=>probe;denied.write=b=>{denied.frame=JSON.parse(b)};denied.end=()=>denied;connectServer(probe);probe.emit('data',Buffer.from('{"protocol_version":1,"kind":"live-hook","phase":"pre"}\n'));assert.equal(probe.frame.kind,'native-host-live-challenge','actual closure frees admission BEFORE ACK write');finishServer(s);connectServer(denied);denied.emit('data',Buffer.from('{"protocol_version":1,"kind":"live-hook","phase":"pre"}\n'));assert.equal(denied.frame.ack,'refused','old close cannot clear the new socket active slot');finishServer(denied);finishServer(probe);}s.write(Buffer.from(JSON.stringify(v)+'\n'));}};
 vm.createContext(sc);sc.liveChallenge=vm.runInContext('('+one('liveChallenge')+')',sc);sc.replyLive=vm.runInContext('('+one('replyLive')+')',sc);sc.serveLiveHook=vm.runInContext('('+serverBody+')',sc);vm.runInContext('('+headerBody+')',sc)(row);
 const who={parent:{pid:7,started:'DATA-parent'},p:{pid:8,started:'DATA-client'},hook_sha256:'DATA-hook',bridge_sha256:'DATA-bridge',foreground:null};
 const clientContext={Buffer,path,process:{execPath:'DATA-node',argv:['DATA-node','DATA-hook']},LIVE_ID:'DATA-profile',LIVE_DOMAIN:'DATA-domain',LIVE_PHASES:['pre','post','stop'],LIMIT:{body:2048,header:4096},
  api:n=>n==='owner-transport-window'?{observed:()=>observed}:n==='unit-lease'?lease:n==='lock'?{...lock,releaseHandle:h=>{releaseCalls++;assert(clientClosed>=releaseCalls,'mutex release waits client close, not ACK');return lock.releaseHandle(h);}}:assert.fail('Unknown real API '+n),
  originalHook:()=>who,originalHookBinding:()=>({sessionId:'DATA-session',pid:7,started:'DATA-parent'}),nativeDigest:v=>v==='DATA-session'?'DATA-session-sha':'DATA-argv',physical:v=>v,endpoint:()=>ref.endpoint,clientAgentInput:()=>null,liveKeyDirectory:()=>keyDir,livePair:()=>[{},{}],read:p=>p.endsWith('ingress.key')?Buffer.from(key):Buffer.from('DATA-node'),copyBuffer:b=>{const value=Buffer.from(b);heldKeys.push(value);return value;},
  net:{connect(){connections++;assert(clientClosed>=connections-1,'next connect is after previous client close');const client=make(),s=make();client.write=b=>{queueMicrotask(()=>s.emit('data',b));return true;};s.write=b=>{queueMicrotask(()=>client.emit('data',b));return true;};client.end=()=>client;s.end=()=>{const end={client,server:s};const waiter=endWaiters.shift();if(waiter)waiter(end);else endings.push(end);return s;};connectServer(s);queueMicrotask(()=>client.emit('connect'));return client;}},json:v=>Buffer.from(JSON.stringify(v)+'\n'),parse:b=>JSON.parse(b.toString('utf8')),hash,unverifiedPrechallengeRefusal:()=>null,checkLiveMac:auth.checkLiveMac,macLive:auth.macLive,fail:code=>{throw Object.assign(Error(code),{code});},materializedAgentReply:r=>r,receiveReadyFrame:()=>assert.fail('No ready receipt')};
 const relay=vm.runInNewContext('('+relayBody+')',clientContext,{filename:file});
 try{
  for(const phase of ['pre','post']){const promises=[0,1,2].map(i=>relay({owner:lab,phase,capture:JSON.stringify({session_id:'DATA-session',hook_event_name:phase==='pre'?'PreToolUse':'PostToolUse',tool_name:'Read',tool_use_id:'DATA-read-'+i,tool_input:{file_path:path.join(lab,'DATA-'+i)},...(phase==='post'?{tool_response:{type:'text'}}:{})}),hookSource:'DATA-hook'}));
   for(let i=0;i<3;i++){const end=await nextEnd();await Promise.resolve();assert.equal(connections,clientClosed+1,'ACK alone does not start queued client');assert(fs.existsSync(path.join(keyDir,'native-live-read')));clientClosed++;end.client.closed=true;end.client.emit('close');finishServer(end.server);}const replies=await Promise.all(promises);assert(replies.every(x=>x.exit_code===0));assert(!fs.existsSync(path.join(keyDir,'native-live-read')));}
  assert.equal(profileCalls,6);assert.equal(row.liveSequence,6);assert.equal(releaseCalls,6);assert(heldKeys.every(k=>k.every(v=>v===0)));
  const originalWindow=observed,originalAcquire=clientContext.api;let lateHandle=null;
  clientContext.api=n=>n==='lock'?{...lock,async acquire(...args){lateHandle=await lock.acquire(...args);observed={...observed,sha256:'DATA-changed'};return lateHandle;}}:originalAcquire(n);
  await assert.rejects(relay({owner:lab,phase:'pre',capture:JSON.stringify({session_id:'DATA-session',tool_name:'Read',tool_input:{file_path:path.join(lab,'DATA')}}),hookSource:'DATA-hook'}),e=>e.code==='native-host-live-read-window-changed');assert.equal(connections,6);assert(!lock.assertOwned(lateHandle));observed=originalWindow;clientContext.api=originalAcquire;
  const leaseBytes=fs.readFileSync(leasePath);for(const state of ['generation','expired']){let handle;clientContext.api=n=>n==='lock'?{...lock,async acquire(...args){handle=await lock.acquire(...args);const value=JSON.parse(leaseBytes);if(state==='generation')value.generation='DATA-changed';else value.expires_at=Date.now()-1;fs.writeFileSync(leasePath,JSON.stringify(value));return handle;}}:originalAcquire(n);await assert.rejects(relay({owner:lab,phase:'pre',capture:JSON.stringify({session_id:'DATA-session',tool_name:'Read',tool_input:{file_path:path.join(lab,'DATA')}}),hookSource:'DATA-hook'}),e=>e.code==='native-host-live-read-lease-changed');assert(!lock.assertOwned(handle));assert.equal(connections,6);fs.writeFileSync(leasePath,leaseBytes);}clientContext.api=originalAcquire;
  const netBefore=clientContext.net,sentinel=Object.assign(Error('DATA-original-socket-error'),{code:'DATA-socket-error'});for(const [phase,tool]of [['pre','Agent'],['pre','Write'],['post','Bash'],['stop','Read']]){clientContext.api=n=>n==='lock'||n==='unit-lease'?assert.fail('Non-Read-pre/post must not acquire'):originalAcquire(n);clientContext.net={connect(){const s=make();queueMicrotask(()=>s.destroy(sentinel));return s;}};await assert.rejects(relay({owner:lab,phase,capture:JSON.stringify({session_id:'DATA-session',tool_name:tool}),hookSource:'DATA-hook'}),e=>e===sentinel);}clientContext.api=originalAcquire;clientContext.net=netBefore;
  assert(raw.includes("if(result.ready){sendLiveReady(row,socket,challenge,result.ready,()=>verifyLiveSender(row,result.sender,result.phase));return;}releaseAdmission();replyLive"),'release remains outside pending/ready special branches');
  console.log('PASS Read pre/post3 clients canonical async lock/HMAC/header/server functions, before-ACK private release, delayed old close identity, after-close mutex release, window CAS and key zeroing; DATA only');
 }finally{for(const s of allSockets)finishServer(s);assert(!fs.existsSync(path.join(keyDir,'native-live-read')));fs.rmSync(lab,{recursive:true,force:true});}
}

async function assertNativeFileLockInteropData(){
 const Module=require('node:module'),vm=require('node:vm'),saved={...process.env},base=fs.realpathSync.native(os.tmpdir()),lab=fs.realpathSync.native(fs.mkdtempSync(path.join(base,'forge-native-lock-'))),marker=crypto.randomBytes(16).toString('hex');put(path.join(lab,'OWNED'),marker);const handles=[];let leaseHeld=null;
 try{
  for(let at=path.dirname(lab);at!==path.dirname(at);at=path.dirname(at))assert(!fs.existsSync(path.join(at,'.gsd'))&&!fs.existsSync(path.join(at,'.git')),'owned fixture cannot inherit Owner or Source');
  const owner=path.join(lab,'owner'),code=path.join(lab,'code'),config=path.join(lab,'claude'),home=path.join(lab,'home'),channel=path.join(lab,'channel');for(const p of [owner,code,config,home,channel])fs.mkdirSync(p);put(path.join(owner,'.gsd','SCHEMA-VERSION'),'fixture');Object.assign(process.env,{HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:config,FORGE_HOME:path.join(lab,'forge'),TMP:lab,TEMP:lab,TMPDIR:lab});
  const git=args=>{const r=cp.spawnSync('git',args,{cwd:code,windowsHide:true,encoding:'utf8',maxBuffer:1024*1024});assert.equal(r.status,0);};git(['init','--quiet']);git(['config','user.email','fixture@example.invalid']);git(['config','user.name','Native lock fixture']);const target=path.join(code,'CHANGELOG.md');put(target,'fixture\n');git(['add','.']);git(['commit','--quiet','-m','fixture']);
  const roots=require('./forge-code-roots'),runs=require('./forge-runs'),claims=require('./forge-write-claim'),leases=require('./forge-unit-lease'),execution=require('./forge-task-execution'),prefs=require('./forge-prefs'),filelock=require('./forge-filelock'),controller=require('./forge-unit-controller'),contract=roots.singleContract(owner,code),session='00000000-0000-4000-8000-000000000010',foreignSession='00000000-0000-4000-8000-000000000011';
  runs.add(owner,{id:'M001',kind:'milestone',active:true,host_runtime:'claude',session_id:session});runs.add(owner,{id:'M002',kind:'milestone',active:true,host_runtime:'claude',session_id:foreignSession});claims.recordClaim(owner,'M001',{schema_version:2,source:'manual',unit:'M001',execution_contract:contract,paths:[{root_id:'primary',path:'CHANGELOG.md'}]});const claim=claims.readClaim(runs.get(owner,'M001'));
  const planFile=path.join(owner,'.gsd','T01-PLAN.md'),plan="---\nid: T01\ntier: standard\neffort: medium\ndepends: []\nwrites:\n  - 'primary::CHANGELOG.md'\nexpected_output:\n  - 'primary::CHANGELOG.md'\nmust_haves:\n  truths:\n    - 'Changed file is retained.'\n  artifacts:\n    - path: 'primary::CHANGELOG.md'\n      provides: Result\n      min_lines: 1\n  key_links: []\n---\n## Description\nFixture only.\n";put(planFile,plan);const writes=roots.validatePlan(plan,contract).writes;const taskCwd=path.join(owner,'.gsd','milestones','M001','slices','S01','tasks','T01');fs.mkdirSync(taskCwd,{recursive:true});
  leaseHeld=leases.acquire(owner,'execute-task/T01',{hostRuntime:'claude',session,requestId:'fixture-BEGIN',ttlMs:60000});assert(leaseHeld.ok);const actualLease=leases.readLease(leases.leaseFile(owner,'execute-task/T01')).record;assert.equal(actualLease.request_id,'fixture-BEGIN');const begin={schema_version:1,idempotency_key:'fixture-BEGIN',action:'begin',phase:'committed',milestone:'M001',unit:{key:'execute-task/T01'},host_runtime:'claude',lease_generation:actualLease.generation};
  const request={phase:'execute',scope:'milestone',unitType:'execute-task',cwd:code,contextRoot:owner,milestoneId:'M001',sliceId:'S01',taskId:'T01',runId:'M001',workflowId:'fixture-workflow',dispatchId:'fixture-dispatch',planFile,contextFile:path.join(owner,'.gsd','T01-CONTEXT.md'),resultFile:path.join(channel,'native-result'),route:{worker_mode:'native',host_runtime:'claude',model:'TEST-model',effort:'medium'},claim,execution_contract:contract,gates:{plan:'approved'},constraints:{auto_commit:false,deploy:false},verification:{preferenceCommands:[],commandTimeoutMs:1000,bindings:[]},budgets:{},prompt:{content:'TEST DATA, not a Native invocation'},procedure_context:{},securityFile:null,researchFile:null};
  // Actual manifest schema: plan_sha256 is TOPLEVEL, not prepared.plan_sha256.
  const manifest={request,prepared:{execution_contract:contract,claims:[claim],snapshots:[],protected_owner:execution.protectedSnapshot(owner),protected_roots:[]},plan_sha256:hash(plan),context_sha256:hash('fixture'),inputs:[],verification_seal:{}};put(request.resultFile+'.manifest.json',manifest);
  const hook=path.join(config,'forge-hook.js'),settingsFile=path.join(config,'settings.json');put(hook,fs.readFileSync(path.join(__dirname,'forge-hook.js')));const settings={hooks:{PreToolUse:[{matcher:'*',hooks:[{type:'command',command:fs.realpathSync.native(process.execPath),args:[hook,'native-live','pre'],onFailure:'block'}]}]}};put(settingsFile,settings);
  const data=readonlyBridgeData(),n=data.nativeFileLockData,locator=n.ownerLocatorFile(session);put(locator,{schema_version:1,kind:'native-host-owner-locator-v1',host_runtime:'claude',session_id:session,owner});const ref={protocol_version:1,kind:'native-host-live-relay',directory:channel,endpoint:n.endpoint(channel),attempt_id:'fixture-attempt',dispatch_id:request.dispatchId,request_sha256:roots.digest(request),host_session_sha256:roots.digest(session),profile_id:'claude-agent-files-foreground-v1'};
  const binding={kind:'unit-execution',task_id:'M001',coordination:'native-host-profile-v1',host_runtime:'claude',host_session_sha256:roots.digest(session),dispatch_id:request.dispatchId,request_sha256:ref.request_sha256,unit_key:'execute-task/T01',request_fingerprint:'fixture',recovery_identity_sha256:hash('fixture'),result_file_sha256:hash(request.resultFile),begin_key:actualLease.request_id,begin_sha256:controller.recordChecksum(begin),lease_generation:actualLease.generation,owner_token_sha256:hash(actualLease.owner_token),lease_deadline_at:actualLease.expires_at,native_host_relay:ref,owner};let active=true;const observed=()=>active?{binding,sha256:hash(JSON.stringify(binding))}:null;
  const host=path.join(lab,'fixture-claude.exe');put(host,'DATA-only host identity');const self={pid:101,ppid:202,started:'1100',sid:'S-DATA',command_line:'HOOK'},parent={pid:202,ppid:303,started:'2200',sid:'S-DATA',exe:host,command_line:'HOST'},fakeProcess={execPath:process.execPath,execArgv:[],argv:[process.execPath,hook,'pre'],env:{},pid:self.pid,ppid:parent.pid};
  const scope={path,fs,Buffer,process:fakeProcess,require:{main:{filename:hook}},__filename:require.resolve('./forge-native-host-bridge'),LIMIT:require('./forge-native-host-bridge').LIMIT,LIVE_ID:'claude-agent-files-foreground-v1',LIVE_PHASES:['pre','post'],ORIGINAL_HOOK_CARRIER_KEYS:data.ORIGINAL_HOOK_CARRIER_KEYS,ordinaryFileLockDeferrals:new WeakMap(),own:Object.freeze,hash,nativeDigest:roots.digest,plain:n.plain,closed:n.closed,physical:n.physical,read:n.read,parse:n.parse,endpoint:n.endpoint,inside:(r,p)=>{const v=path.relative(r,p);return v===''||!path.isAbsolute(v)&&v!=='..'&&!v.startsWith('..'+path.sep);},fail:code=>{throw Object.assign(Error(code),{code});},liveRuntimeHome:()=>config,livePair:items=>items[0].action==='process'?[self,parent]:items.map(()=>({})),liveArgv:v=>v==='HOOK'?fakeProcess.argv:[host,'--session-id',session],binaryMeasure:()=>({sha256:'a'.repeat(64),identity:{dev:1,ino:2,size:1,mtimeMs:1,ctimeMs:1}}),observeHostVersion:()=> '2.1.322',liveProcess:()=>parent,ownerLocatorFile:n.ownerLocatorFile};
  scope.api=name=>({'native-host-profile':require('./forge-native-host-profile'),'workspace':require('./forge-workspace'),'runs':runs,'write-claim':claims,'code-roots':roots,'owner-transport-window':{observed},'unit-lease':leases,'unit-controller':{lookupRecord:(o,k,key)=>{assert.equal(o,owner);assert.equal(k,'transaction');assert.equal(key,'fixture-BEGIN');return begin;},recordChecksum:controller.recordChecksum}}[name]||assert.fail('unexpected DATA dependency '+name));
  const bind=fn=>vm.compileFunction('return ('+fn.toString()+');',Object.keys(scope))(...Object.values(scope));
  scope.originalHook=bind(data.originalHook);scope.originalHookBootstrap=bind(n.originalHookBootstrap);scope.assertOriginalHookSession=bind(data.assertOriginalHookSession);scope.checkedHookCarrier=data.checkedHookCarrier;scope.originalHookBinding=bind(n.originalHookBinding);scope.routeOwnerLocator=bind(n.routeOwnerLocator);scope.assertNativePreSettings=data.assertNativePreSettings;
  const bridge={deferCurrentHostFileLock:bind(n.deferCurrentHostFileLock),assertFileLockDeferral:bind(n.assertFileLockDeferral)};
  const hookTestFile=path.join(__dirname,'forge-hook-evidence-deferral.test.js'),hookTest=fs.readFileSync(hookTestFile,'utf8'),hcopy=new Module(hookTestFile+'#native-filelock-data',module);hcopy.filename=hookTestFile;hcopy.paths=Module._nodeModulePaths(path.dirname(hookTestFile));const realHookRequire=Module.createRequire(hookTestFile);hcopy.require=name=>['fs','node:fs'].includes(name)?fs:realHookRequire(name);hcopy._compile(hookTest.slice(0,hookTest.indexOf("if(process.argv[2]==='--agent-materialization-data-only')"))+'\nmodule.exports.__runner=createNativeFileLockHookDataRunner();',hookTestFile);const ordinary=hcopy.exports.__runner;
  const activityFile=require.resolve('./forge-protected-owner-activity'),activityBytes=fs.readFileSync(activityFile,'utf8'),acopy=new Module(activityFile+'#native-filelock-data',module);acopy.filename=activityFile;acopy.paths=Module._nodeModulePaths(path.dirname(activityFile));acopy._compile(activityBytes+'\nmodule.exports.__ledger=createNativeFileLockLedger;',activityFile);const make=acopy.exports.__ledger;
  const raw=id=>({session_id:session,cwd:taskCwd,hook_event_name:'PreToolUse',agent_id:'TEST-child',agent_type:'forge-native-files',tool_name:'Write',tool_use_id:id,tool_input:{file_path:target,content:'new fixture\n'}}),before=execution.protectedSnapshot(owner);let ledger;ledger=make(owner,request,{sessionId:session},writes,()=>execution.assertProtected(owner,ledger.project(before)));
  const run=(event,mod=bridge,runId='M001',enabled=true)=>ordinary({owner,data:event,bridge:mod,filelock,runs,runId,hook,enabled});let r=run(raw('native-write'));assert.equal(r.blockMessage,null);assert.equal(r.nativeFileLockDeferred,true);assert.equal(r.ordinaryCalls,0);assert.notEqual(taskCwd,owner);assert.notEqual(code,owner);assert.equal(r.caller_cwd,taskCwd);assert.equal(r.resolver_calls,1);assert.equal(r.resolved_owner,owner,'actual Hook resolver must return the Owner, not the task cwd');assert.deepEqual(execution.protectedSnapshot(owner),before,'ordinary deferral itself does not mutate Owner');
  const row={activity:{acquireFileLockForTool:event=>ledger.acquire(event)}};n.acquireLiveWriteFileLock(row,'pre',raw('native-write'));execution.assertProtected(owner,ledger.project(before));assert(filelock.checkFileLock(owner,target).held);
  r=run({...raw('foreign-write'),session_id:foreignSession,cwd:owner},bridge,'M002');assert(r.blockMessage);assert(filelock.checkFileLock(owner,target).held,'ordinary competitor cannot steal Native lease');
  r=run(raw('forged'),{deferCurrentHostFileLock:()=>({}),assertFileLockDeferral:bridge.assertFileLockDeferral});assert(r.blockMessage);assert.equal(r.ordinaryCalls,0);
  const badSettings=structuredClone(settings);delete badSettings.hooks.PreToolUse[0].hooks[0].onFailure;put(settingsFile,badSettings);r=run(raw('missing-failclosed'));assert(r.blockMessage);assert.equal(r.ordinaryCalls,0);put(settingsFile,settings);
  const bad={...raw('foreign-file'),tool_input:{file_path:path.join(code,'other.md'),content:'x'}};r=run(bad);assert(r.blockMessage);assert.equal(r.ordinaryCalls,0);
  const unrelated=path.join(owner,'.gsd','unrelated.json');put(unrelated,'{}');assert.throws(()=>execution.assertProtected(owner,ledger.project(before)),e=>e.code==='execution-protected-metadata');fs.unlinkSync(unrelated);ledger.releaseAll();execution.assertProtected(owner,ledger.project(before));assert.equal(filelock.checkFileLock(owner,target).held,false);
  active=false;r=run({...raw('ordinary-no-window'),cwd:owner});assert.equal(r.blockMessage,null);assert.equal(r.nativeFileLockDeferred,false);assert.equal(r.ordinaryCalls,1);handles.push(...r.handles);assert(r.handles[0].release());handles.length=0;r=run({...raw('ordinary-no-bridge'),cwd:owner},null);assert.equal(r.blockMessage,null);assert.equal(r.ordinaryCalls,1);assert(r.handles[0].release());
  const local=prefs.preferenceLayerDescriptors(owner).find(p=>p.name==='local').jsoncPath;put(local,JSON.stringify({forge_isolation:{file_locks:false}}));assert.equal(prefs.readPrefsCached(owner).prefs.forge_isolation.file_locks,false);const disabledBefore=execution.protectedSnapshot(owner);let disabled;disabled=make(owner,request,{sessionId:session},writes,()=>execution.assertProtected(owner,disabled.project(disabledBefore)));assert.equal(disabled.acquire(raw('disabled')),false);assert.equal(filelock.checkFileLock(owner,target).held,false);assert.deepEqual(execution.protectedSnapshot(owner),disabledBefore);
  put(local,JSON.stringify({forge_isolation:{file_locks:true}}));assert.equal(prefs.readPrefsCached(owner).prefs.forge_isolation.file_locks,true);
  // Actual canonical after-write GUARD_RELEASE_FAILED, injected only at owned operation guard release.
  const lockAPI=require('./forge-lock'),operationHandles=[],minted=[],filelockFile=require.resolve('./forge-filelock'),fcopy=new Module(filelockFile+'#owned-release-fault',module),realFileRequire=Module.createRequire(filelockFile);fcopy.filename=filelockFile;fcopy.paths=Module._nodeModulePaths(path.dirname(filelockFile));fcopy.require=name=>/^\.\/forge-lock(?:\.js)?$/.test(name)?{...lockAPI,tryAcquireSync(cwd,name,opts){const h=lockAPI.tryAcquireSync(cwd,name,opts);if(h&&name.endsWith('-v2')){operationHandles.push(h);return{...h,release:()=>({ok:false,reason:'TEST-owned-release-failure'})};}return h;}}:realFileRequire(name);fcopy._compile(fs.readFileSync(filelockFile,'utf8').replace(/^#![^\n]*\n/,''),filelockFile);
  const faultAPI={...fcopy.exports,acquireFileLock(cwd,file,run,sid,opts){const tokenFactory=opts.tokenFactory;return fcopy.exports.acquireFileLock(cwd,file,run,sid,{...opts,tokenFactory:()=>{const value=tokenFactory();minted.push(value);return value;}});}},faultCopy=new Module(activityFile+'#owned-filelock-fault',module),realActivityRequire=Module.createRequire(activityFile);faultCopy.filename=activityFile;faultCopy.paths=Module._nodeModulePaths(path.dirname(activityFile));faultCopy.require=name=>/^\.\/forge-filelock(?:\.js)?$/.test(name)?faultAPI:realActivityRequire(name);faultCopy._compile(activityBytes+'\nmodule.exports.__ledger=createNativeFileLockLedger;',activityFile);const faultBefore=execution.protectedSnapshot(owner);let fault;fault=faultCopy.exports.__ledger(owner,request,{sessionId:session},writes,()=>execution.assertProtected(owner,fault.project(faultBefore)));
  try{assert.throws(()=>fault.acquire(raw('after-write-release-fault')),e=>e.code==='GUARD_RELEASE_FAILED');assert.equal(minted.length,2);execution.assertProtected(owner,fault.project(faultBefore));assert.throws(()=>fault.releaseAll(),e=>e.code==='native-owner-filelock-prior-operation-unsettled');}finally{for(const h of operationHandles)assert(h.release().ok);if(minted.length===2)assert(filelock.releaseFileLock(owner,target,'M001',minted[1],minted[0]));}
  console.log('PASS Native filelock owned DATA: real canonical lease/protected snapshot, ordinary deferral and concurrent refusal, forged/foreign denial, unrelated tamper, disabled prefs/nonNative fallback; no live admission authority');
 }finally{for(const h of handles)try{h.release();}catch{}if(leaseHeld?.ok)leasesForCleanup();for(const key of Object.keys(process.env))if(!Object.hasOwn(saved,key))delete process.env[key];Object.assign(process.env,saved);assert.equal(fs.realpathSync.native(os.tmpdir()),base,'fixture restores native temporary directory before cleanup');assert.equal(fs.readFileSync(path.join(lab,'OWNED'),'utf8'),marker);assert.equal(path.dirname(lab),base);fs.rmSync(lab,{recursive:true,force:true});}
 function leasesForCleanup(){const lease=require('./forge-unit-lease');lease.release(path.join(lab,'owner'),'execute-task/T01',leaseHeld.owner_token,leaseHeld.generation);}
}

async function assertLiveControlAuthenticatedBudgetData(){
 // Original client/server bodies, real HMAC, independent socket DATA clocks.
 // Candidate work holds the server turn; it does not advance authority or leases.
 const vm=require('node:vm'),{EventEmitter}=require('node:events'),file=path.join(__dirname,'forge-native-host-bridge.js'),raw=fs.readFileSync(file,'utf8'),auth=readonlyBridgeData(),nativeDigest=require('./forge-code-roots').digest,win=path.win32,keyBytes=Buffer.alloc(32,11),binary=Buffer.from('DATA-only-binary'),domain='DATA-control-budget';
 const body=(a,b)=>{const at=raw.indexOf(a);assert(at>=0&&raw.indexOf(a,at+1)<0);const end=raw.indexOf(b,at);assert(end>at);return raw.slice(at,end);},helper=n=>{const rows=raw.split('\n').filter(l=>l.startsWith('function '+n+'('));assert.equal(rows.length,1);return rows[0];},fail=code=>{throw Object.assign(Error(code),{code});};
 function clock(){let now=0,deadline=Infinity,callback=null;const socket=new EventEmitter(),calls=[],writes=[];Object.assign(socket,{destroyed:false,ended:false,setTimeout(ms,fn){assert([0,20000,180000].includes(ms));if(fn)callback=fn;assert.equal(typeof callback,'function');calls.push(ms);deadline=ms===0?Infinity:now+ms;return socket;},write(b){if(!socket.destroyed)writes.push(JSON.parse(Buffer.from(b).toString('utf8')));return !socket.destroyed;},end(){socket.ended=true;socket.emit('close');},destroy(error){if(socket.destroyed)return;socket.destroyed=true;if(error)socket.emit('error',error);socket.emit('close');}});return{socket,calls,writes,advance(ms,{busy=false}={}){now+=ms;if(!busy&&!socket.destroyed&&now>=deadline)callback();},get now(){return now;}};}
 for(const mode of ['late-candidate-ack','client-bad-mac','client-bad-binding','server-bad-mac','server-bad-binding']){
  const clientClock=clock(),serverClock=clock(),node='C:\\fixture\\node.exe',bridge='C:\\fixture\\bridge.js',reference='C:\\fixture\\attempt.json',session='DATA-session',sid='DATA-SID',host={pid:7,started:'host-start',exe:node,sid},self={pid:8,ppid:7,started:'control-start',exe:node,sid},binding={attempt_id:'a',dispatch_id:'d',request_sha256:'r',session_sha256:nativeDigest(session)},ref={...binding,host_session_sha256:binding.session_sha256,endpoint:'DATA-pipe'},base={Buffer,path:win,__filename:bridge,process:{execPath:node},fail},emit=vm.runInNewContext(helper('liveShellAtom')+'\n'+helper('liveControlCommands')+'\nliveControlCommands',base),command=emit({referenceFile:reference}).accept,argv=[node,bridge,'accept','--attempt',reference.replaceAll('\\','/')],mod={};let clearedKey=null,candidateWork=0,verifiedSender=0;
  const row={referenceFile:reference,liveSequence:0,liveControl:{command,tool_use_id:'DATA-tool'},genuineReturn:Buffer.from('DATA-retained-return'),enrollment:{observation:{host_session:session},bootstrap:{pid:host.pid,started:host.started,exe_sha256:hash(binary),sid_sha256:hash(sid)}}},parse=b=>JSON.parse(b.toString('utf8')),json=v=>Buffer.from(JSON.stringify(v)+'\n');
  const client=vm.runInNewContext('('+body('function liveControlClient(','\n\n\nfunction liveRuntimeHome(')+')',{...base,module:mod,require:{main:mod},process:{execPath:node,argv,execArgv:[],pid:8,env:{FORGE_CLAUDE_OWNER_SESSION_ID:session}},liveProcess:()=>self,liveKeyDirectory:()=>win.dirname(reference),livePair:()=>[{},{}],read:p=>p.endsWith('ingress.key')?Buffer.from(keyBytes):binary,copyBuffer:b=>(clearedKey=Buffer.from(b)),net:{connect:()=>clientClock.socket},LIMIT:{header:4096},json,parse,hash,nativeDigest,LIVE_DOMAIN:domain,unverifiedPrechallengeRefusal:auth.unverifiedPrechallengeRefusal,checkLiveMac:auth.checkLiveMac,macLive:auth.macLive,receiveReadyFrame:()=>assert.fail('No ready frame in control DATA clock')});
  const serverContext={...base,crypto:{randomBytes:()=>Buffer.alloc(32,4),randomUUID:()=> 'DATA-candidate'},LIMIT:{header:4096},closed:auth.nativeFileLockData.closed,liveControlCommands:()=>({accept:command}),completionBinding:()=>binding,reply:(socket,value)=>socket.write(json(value)),liveKey:()=>Buffer.from(keyBytes),macLive:auth.macLive,checkLiveMac:auth.checkLiveMac,LIVE_DOMAIN:domain,parse,nativeDigest,copyBuffer:b=>Buffer.from(b),safeError:e=>({code:e.code||'DATA-error'}),currentReadyFacts:()=>assert.fail('No ready state'),sendLiveReady:()=>assert.fail('No ready state'),deferLiveReplay:()=>assert.fail('No replay'),acceptCandidate:(r,id,bytes)=>{assert.equal(r,row);assert(bytes.equals(row.genuineReturn));candidateWork++;clientClock.advance(25000);serverClock.advance(25000,{busy:true});assert(!clientClock.socket.destroyed,'authenticated candidate work must survive beyond20s');return{sha256:hash(bytes)};}};
  const processDATA=pid=>pid===self.pid?{...self,command_line:command.replaceAll("'",'"')}:host,receiver=vm.runInNewContext('('+body('function verifyControlSender(','\nfunction serveLiveControl(')+')',{...base,closed:auth.nativeFileLockData.closed,liveArgv:vm.runInNewContext('('+helper('liveArgv')+')',base),liveProcess:processDATA,read:()=>binary,hash,nativeDigest,binaryPin:(p,h)=>{assert.equal(p,node);assert.equal(h,hash(binary));}});serverContext.verifyControlSender=(r,s,c)=>{receiver(r,s,c);verifiedSender++;};
  const serve=vm.runInNewContext(helper('liveChallenge')+'\n'+helper('replyLive')+'\n('+body('function serveLiveControl(','\nfunction liveControlClient(')+')',serverContext),pending=client(ref,'accept').then(value=>({value}),error=>({error}));clientClock.socket.emit('connect');serverClock.socket.setTimeout(20000,()=>serverClock.socket.destroy());serve(row,serverClock.socket,{command:'accept'});const challenge=serverClock.writes[0];
  if(mode==='client-bad-mac')challenge.server_mac='0'.repeat(64);if(mode==='client-bad-binding'){challenge.binding={...challenge.binding,dispatch_id:'foreign'};const{server_mac,...unsigned}=challenge;challenge.server_mac=auth.macLive(keyBytes,{domain:domain+'/challenge',...unsigned}).toString('hex');}clientClock.socket.emit('data',json(challenge));
  if(mode.startsWith('client-')){const result=await pending;assert.equal(result.error.code,mode==='client-bad-mac'?'native-host-live-mac':'native-host-live-control-challenge');assert.deepEqual(clientClock.calls,[20000]);assert.deepEqual(serverClock.calls,[20000]);assert.equal(clientClock.writes.length,1);assert.equal(candidateWork,0);continue;}
  assert.deepEqual(clientClock.calls,[20000,180000]);const packet=clientClock.writes[1];if(mode==='server-bad-mac')packet.mac='0'.repeat(64);if(mode==='server-bad-binding'){packet.authentication.binding={...packet.authentication.binding,dispatch_id:'foreign'};packet.mac=auth.macLive(keyBytes,packet.authentication).toString('hex');}serverClock.socket.emit('data',json(packet));
  if(mode.startsWith('server-')){assert.deepEqual(serverClock.calls,[20000]);assert.equal(candidateWork,0);assert.equal(verifiedSender,0);}else{assert.deepEqual(serverClock.calls,[20000,180000]);assert.equal(candidateWork,1);assert.equal(verifiedSender,1);assert.equal(clientClock.now,25000);assert.equal(serverClock.now,25000);assert(!clientClock.socket.destroyed&&!serverClock.socket.destroyed);}
  clientClock.socket.emit('data',json(serverClock.writes[1]));const result=await pending;if(mode==='late-candidate-ack')assert.equal(result.value.ack,'live-control-retained');else assert.equal(result.error.code,mode==='server-bad-mac'?'native-host-live-mac':'native-host-live-control-replay');assert(clearedKey.every(n=>n===0));
 }
 console.log('PASS native live control authenticated180s independent-clock DATA TEST: late candidate ACK plus invalid MAC/binding retain initial20s');
}

async function assertLiveControlSenderReferenceData(){
 // Original client/emitter/receiver with real HMAC and explicit OS/socket DATA.
 // The separate own-Windows-Node probe establishes Node's native argv[0..1].
 const vm=require('node:vm'),{EventEmitter}=require('node:events'),file=path.join(__dirname,'forge-native-host-bridge.js'),raw=fs.readFileSync(file,'utf8'),sourceHash=hash(raw),auth=readonlyBridgeData(),nativeDigest=require('./forge-code-roots').digest,win=path.win32;
 const body=(a,b)=>{const start=raw.indexOf(a);assert(start>=0&&raw.indexOf(a,start+1)<0);const end=raw.indexOf(b,start);assert(end>start);return raw.slice(start,end);},helper=n=>{const rows=raw.split('\n').filter(l=>l.startsWith('function '+n+'('));assert.equal(rows.length,1);return rows[0];};
 const node='C:\\fixture\\node.exe',bridge='C:\\fixture\\forge-native-host-bridge.js',reference='C:\\fixture\\channel\\attempt.json',session='DATA-control-session',keyBytes=Buffer.alloc(32,7),binary=Buffer.from('DATA-binary'),sid='DATA-only-SID',host={pid:7,started:'host-start',exe:node,sid},self={pid:8,ppid:7,started:'control-start',exe:node,sid};
 const base={Buffer,path:win,__filename:bridge,process:{execPath:node},fail:code=>{throw Object.assign(Error(code),{code});}};
 const emit=vm.runInNewContext(helper('liveShellAtom')+'\n'+helper('liveControlCommands')+'\nliveControlCommands',base),command=emit({referenceFile:reference}).accept;
 const parseArgv=vm.runInNewContext('('+helper('liveArgv')+')',base),osArgs=Array.from(parseArgv(command.replaceAll("'",'"'))),argv=[node,bridge,...osArgs.slice(2)];assert.equal(argv[4],reference.replaceAll('\\','/'));
 const socket=new EventEmitter(),writes=[];let copiedKey;
 Object.assign(socket,{setTimeout(ms){assert([20000,180000].includes(ms));return socket;},write(bytes){writes.push(JSON.parse(Buffer.from(bytes).toString('utf8')));return true;},end(){socket.emit('close');},destroy(error){if(error)socket.emit('error',error);socket.emit('close');}});
 const moduleData={},context={...base,module:moduleData,require:{main:moduleData},process:{execPath:node,argv,execArgv:[],pid:self.pid,env:{FORGE_CLAUDE_OWNER_SESSION_ID:session}},liveProcess:()=>self,liveKeyDirectory:()=>win.dirname(reference),livePair:()=>[{},{}],read:p=>p.endsWith('ingress.key')?Buffer.from(keyBytes):binary,copyBuffer:b=>(copiedKey=Buffer.from(b)),net:{connect:()=>socket},LIMIT:{header:4096},json:v=>Buffer.from(JSON.stringify(v)+'\n'),parse:b=>JSON.parse(b.toString('utf8')),hash,nativeDigest,LIVE_DOMAIN:'DATA-control-domain',unverifiedPrechallengeRefusal:auth.unverifiedPrechallengeRefusal,checkLiveMac:auth.checkLiveMac,macLive:auth.macLive,receiveReadyFrame:()=>assert.fail('No ready frame in DATA test')};
 const client=vm.runInNewContext('('+body('function liveControlClient(','\n\n\nfunction liveRuntimeHome(')+')',context),ref={attempt_id:'a',dispatch_id:'d',request_sha256:'r',host_session_sha256:nativeDigest(session),endpoint:'DATA-pipe'},pending=client(ref,'accept');socket.emit('connect');
 const challenge={protocol_version:1,kind:'native-host-live-control-challenge',command:'accept',binding:{attempt_id:'a',dispatch_id:'d',request_sha256:'r',session_sha256:ref.host_session_sha256},nonce:'DATA-nonce',sequence:1,tool_use_id:'DATA-tool'};socket.emit('data',Buffer.from(JSON.stringify({...challenge,server_mac:auth.macLive(keyBytes,{domain:'DATA-control-domain/challenge',...challenge}).toString('hex')})+'\n'));
 assert.equal(writes.length,2);const packet=writes[1];auth.checkLiveMac(keyBytes,packet.authentication,packet.mac);const sender=packet.authentication.sender,expected=[node,bridge,'accept','--attempt',reference];assert.equal(sender.argv_sha256,nativeDigest(expected),'Actual original client normalizes only the emitted reference path');
 const receiver=vm.runInNewContext('('+body('function verifyControlSender(','\nfunction serveLiveControl(')+')',{...base,closed:auth.nativeFileLockData.closed,liveArgv:parseArgv,liveProcess:pid=>pid===self.pid?{...self,command_line:command.replaceAll("'",'"')}:host,read:()=>binary,hash,nativeDigest,binaryPin:(file,digest)=>{assert.equal(file,node);assert.equal(digest,hash(binary));}}),row={referenceFile:reference,enrollment:{observation:{host_session:session},bootstrap:{pid:host.pid,started:host.started,exe_sha256:hash(binary),sid_sha256:hash(sid)}}};
 receiver(row,sender,'accept');const foreign=[...expected];foreign[4]=win.join(win.dirname(reference),'foreign.json');assert.throws(()=>receiver(row,{...sender,argv_sha256:nativeDigest(foreign)},'accept'),e=>e.code==='native-host-live-control-source');
 const response={protocol_version:1,ack:'live-control-retained',phase:'DATA-retained',ready:false};socket.emit('data',Buffer.from(JSON.stringify({...response,server_mac:auth.macLive(keyBytes,{domain:'DATA-control-domain/ack',nonce:challenge.nonce,sequence:1,response}).toString('hex')})+'\n'));assert.equal((await pending).ack,'live-control-retained');assert(copiedKey.every(n=>n===0));assert.equal(hash(fs.readFileSync(file)),sourceHash);
 await assertLiveControlAuthenticatedBudgetData();
 console.log('PASS native live control canonical Windows reference and foreign-reference refusal DATA TEST');
}

async function assertLiveIPCTimeoutDiagnostics(){
 // ORIGINAL client/server bodies with a closed DATA socket/clock, real HMAC,
 // and explicit owner/OS callbacks. No Native producer/admission is fabricated.
 const vm=require('node:vm'),{EventEmitter}=require('node:events'),file=path.join(__dirname,'forge-native-host-bridge.js'),raw=fs.readFileSync(file,'utf8'),sourceHash=hash(raw),auth=readonlyBridgeData();
 const body=(begin,end)=>{assert.equal(raw.split(begin).length,2);const start=raw.indexOf(begin),finish=raw.indexOf(end,start);assert(finish>start);return raw.slice(start,finish);};
 const original=body('async function relayCurrentHostHook(','\nfunction liveChallenge('),serverOriginal=body('function serveLiveHook(','\nconst ordinaryFileLockDeferrals='),headerOriginal=body('function startServer(','\nfunction readback('),retainOriginal=body('function retainMessage(','\nfunction acceptCandidate('),checkpointOriginal=body('function checkpoint(','\nfunction assertNativeAdmission(');
 const helper=name=>{const rows=raw.split('\n').filter(line=>line.startsWith('function '+name+'('));assert.equal(rows.length,1);return rows[0];};
 const keyBytes=Buffer.alloc(32,9),capture=JSON.stringify({session_id:'fixture-session'});
 function socketClock(){
  let now=0,deadline=Infinity,callback=null;const calls=[],writes=[],socket=new EventEmitter();Object.assign(socket,{destroyed:false,ended:false});
  socket.setTimeout=(ms,fn)=>{assert([0,20000,60000,180000].includes(ms));calls.push(['timeout',ms]);if(fn!==undefined){assert.equal(typeof fn,'function');callback=fn;}assert.equal(typeof callback,'function','rearm without callback retains the original callback');deadline=ms===0?Infinity:now+ms;return socket;};
  socket.write=bytes=>{if(socket.destroyed)return false;writes.push(JSON.parse(Buffer.from(bytes).toString('utf8')));return true;};
  socket.destroy=error=>{if(socket.destroyed)return socket;socket.destroyed=true;if(error)socket.emit('error',error);socket.emit('close');return socket;};
  socket.end=()=>{socket.ended=true;socket.emit('close');return socket;};
  return{socket,calls,writes,advance(ms){assert(Number.isSafeInteger(ms)&&ms>=0);now+=ms;if(!socket.destroyed&&!socket.ended&&now>=deadline)callback();},get now(){return now;},get callback(){return callback;}};
 }
 for(const state of ['not-connected','header-written','pre-header-written','start-header-written','substop-header-written','bad-mac','bad-binding','queued-timeout','late-ack','pre-late-ack','late-challenge','stop-timeout']){
  const phase=state.startsWith('pre-')?'pre':state.startsWith('start-')?'subagent-start':state.startsWith('substop-')?'subagent-stop':state==='stop-timeout'?'stop':'post',clock=socketClock(),{socket,calls,writes}=clock,queued=['queued-timeout','late-ack','pre-late-ack','late-challenge','stop-timeout'].includes(state),late=['late-ack','pre-late-ack','late-challenge'].includes(state);let keyCopy=null,timeoutError=null;
  const destroy=socket.destroy;socket.destroy=error=>{timeoutError=error;return destroy(error);};
  const ref={attempt_id:'fixture-attempt',dispatch_id:'fixture-dispatch',request_sha256:'fixture-request',host_session_sha256:'digest-session',profile_id:'fixture-profile',endpoint:'fixture-pipe',directory:'fixture-directory'},observed={sha256:'fixture-window',binding:{native_host_relay:ref}},who={parent:{pid:7,started:'parent-start'},p:{pid:8,started:'hook-start'},hook_sha256:'hook-hash',bridge_sha256:'bridge-hash',foreground:null};
  const context={Buffer,process:{execPath:'fixture-node',argv:['node','hook','native-live',phase]},LIVE_ID:'fixture-profile',LIVE_DOMAIN:'fixture-domain',LIVE_PHASES:['pre','post','subagent-start','subagent-stop','stop'],LIMIT:{body:2048,header:4096},
   api:name=>{assert.equal(name,'owner-transport-window');return{observed:()=>observed};},
   originalHook:()=>{calls.push('original-hook');return who;},originalHookBinding:()=>({sessionId:'fixture-session',pid:7,started:'parent-start'}),nativeDigest:value=>value==='fixture-session'?'digest-session':'fixture-argv',physical:value=>value,endpoint:()=>ref.endpoint,clientAgentInput:()=>null,
   liveKeyDirectory:()=>'/fixture-key',livePair:items=>{assert.deepEqual(JSON.parse(JSON.stringify(items)),[{action:'acl',file:'/fixture-key',directory:true},{action:'acl',file:path.join('/fixture-key','ingress.key')}]);calls.push('ACL-pair');return[{},{}];},path,read:name=>name.endsWith('ingress.key')?Buffer.from(keyBytes):Buffer.from('fixture-node'),copyBuffer:bytes=>(keyCopy=Buffer.from(bytes)),
   net:{connect:name=>{assert.equal(name,ref.endpoint);calls.push('connect');return socket;}},parse:bytes=>JSON.parse(bytes.toString('utf8')),json:value=>Buffer.from(JSON.stringify(value)+'\n'),hash,
   unverifiedPrechallengeRefusal:()=>{calls.push('prechallenge-check');return null;},checkLiveMac:(key,value,mac)=>{assert.equal(key,keyCopy);auth.checkLiveMac(key,value,mac);calls.push(value.domain.endsWith('/challenge')?'challenge-authenticated':'ack-authenticated');},macLive:(key,value)=>{calls.push('envelope-mac');return auth.macLive(key,value);},
   fail:code=>{throw Object.assign(Error(code),{code});},liveHookOutput:()=>{assert.fail('No refusal frame was supplied');},receiveReadyFrame:()=>{assert.fail('No completion frame was supplied');},materializedAgentReply:(reply,projection)=>{assert.equal(projection,null);return reply;}};
  const relay=vm.runInNewContext('('+original+')',context,{filename:file}),pending=relay({owner:'fixture-owner',phase,capture,hookSource:'fixture-hook'}).then(value=>({value}),error=>({error})),initialCallback=clock.callback;assert.equal(typeof initialCallback,'function');
  if(state!=='not-connected'){socket.emit('connect');assert.equal(writes.length,1);assert.equal(writes[0].kind,'live-hook');}
  let challenge;
  if(state==='late-challenge'){assert.deepEqual(calls.filter(Array.isArray),[['timeout',20000],['timeout',60000]]);clock.advance(8408);clock.advance(20445);assert(!socket.destroyed,'modeled local wait plus measured R7 guard sum exceeds20s but remains below60s');assert.equal(writes.length,1,'no envelope before authenticated challenge');}
  if(queued||state==='bad-mac'||state==='bad-binding'){
   const unsigned={protocol_version:1,kind:'native-host-live-challenge',binding:{attempt_id:ref.attempt_id,dispatch_id:ref.dispatch_id,request_sha256:ref.request_sha256,session_sha256:ref.host_session_sha256,window_sha256:observed.sha256},sequence:1,nonce:'fixture-nonce'};if(state==='bad-binding')unsigned.binding.window_sha256='changed';
   challenge={...unsigned,server_mac:state==='bad-mac'?'0'.repeat(64):auth.macLive(keyBytes,{domain:'fixture-domain/challenge',...unsigned}).toString('hex')};socket.emit('data',Buffer.from(JSON.stringify(challenge)+'\n'));
  }
  assert.equal(clock.callback,initialCallback,'the original timeout handler survives the180s rearm');
  if(queued&&phase!=='stop'){assert.deepEqual(calls.filter(Array.isArray),[['timeout',20000],['timeout',60000],['timeout',180000]]);clock.advance(100000);assert.equal(socket.destroyed,false,'authenticated ACK may arrive after20s');}
  if(late){const response={protocol_version:1,ack:'live-retained',exit_code:0,hook_output:{DATA_ONLY:true}},frame={...response,server_mac:auth.macLive(keyBytes,{domain:'fixture-domain/ack',nonce:challenge.nonce,sequence:challenge.sequence,response}).toString('hex')};socket.emit('data',Buffer.from(JSON.stringify(frame)+'\n'));const result=await pending;assert.equal(result.error,undefined);assert.equal(result.value.exit_code,0);assert.equal(result.value.hook_output.DATA_ONLY,true);assert(socket.ended);assert(calls.includes('ack-authenticated'));assert.equal(clock.now,state==='late-challenge'?128853:100000);}
  else if(state==='bad-mac'||state==='bad-binding'){const result=await pending;assert.equal(result.error.code,state==='bad-mac'?'native-host-live-mac':'native-host-live-challenge');assert.deepEqual(calls.filter(Array.isArray),[['timeout',20000],['timeout',60000]]);assert.equal(writes.length,1);}
  else{
   if(queued&&phase!=='stop')clock.advance(80000);else{const handshake=state!=='not-connected'&&phase!=='stop';assert.deepEqual(calls.filter(Array.isArray),handshake?[['timeout',20000],['timeout',60000]]:[['timeout',20000]]);clock.advance(handshake?59999:19999);assert.equal(socket.destroyed,false);clock.advance(1);}
   const result=await pending,error=result.error;assert.equal(error,timeoutError);assert.equal(error.code,'native-host-live-ipc-cap');assert.equal(error.message,'native-host-live-ipc-cap');assert.deepEqual(JSON.parse(JSON.stringify(error.ipc_diagnostic)),{schema_version:1,stage:queued?'envelope-queued':'envelope-not-queued',connected:state!=='not-connected',header_written:state!=='not-connected',challenge_verified:queued});assert.equal(writes.length,queued?2:state==='not-connected'?0:1);
  }
  assert(keyCopy.every(byte=>byte===0),'Original finally clears the key on success and refusal');
 }
 // Actual header/challenge and retained record bodies; closed DATA only.
 // Original guards/HMAC are invoked once; this is not a LIVE capability or timing claim.
 {let now=0;auth.withPrechallengeClockForData(()=>now,()=>{
  const clock=socketClock(),first=clock.socket,busy=socketClock().socket,server=new EventEmitter(),row={enrollment:{live:true},directory:'DATA-channel',sequence:0,counts:{evidence:0,candidate:0},dedup:new Map(),checkpointCount:0,lastCheckpoint:null},calls={header:0,binding:0,key:0,writes:0,context:0};let connected;
  server.listen=()=>server;const rows=[],timing={livePrechallengeStamp:auth.livePrechallengeStamp,beginLivePrechallenge:auth.beginLivePrechallenge,measureLivePrechallenge:auth.measureLivePrechallenge,finishLivePrechallenge:auth.finishLivePrechallenge,withLivePrechallengeTiming:auth.withLivePrechallengeTiming};
  const context={nonfatalUnsealedHookRefusals:new WeakSet(),Buffer,crypto,path,LIVE_DOMAIN:'fixture-domain',LIVE_PHASES:['pre','post','stop'],LIMIT:{body:2048,header:4096,evidence:1024,terminal:65536},...timing,json:value=>Buffer.from(JSON.stringify(value)+'\n'),parse:bytes=>JSON.parse(bytes.toString('utf8')),hash,digest,nativeDigest:digest,
   net:{createServer(fn){connected=fn;return server;}},endpoint:()=> 'DATA-pipe',currentChannel(){calls.header++;now+=11;},currentLiveBinding(){calls.binding++;now+=13;return{attempt_id:'DATA-attempt'};},liveKey(){calls.key++;now+=17;return Buffer.from(keyBytes);},macLive:auth.macLive,safeError:auth.safeError,
   closed:(value,fields,code)=>{if(Object.keys(value).sort().join(',')!==fields.slice().sort().join(','))throw Object.assign(Error(code),{code});},fail:code=>{throw Object.assign(Error(code),{code});},reply:(socket,value)=>socket.write(Buffer.from(JSON.stringify(value)+'\n')),contextFacts(){calls.context++;return{DATA:true};},id:()=>{},
   writeImmutable(r,role,file,bytes){assert.equal(r,row);calls.writes++;rows.push({role,file,value:JSON.parse(Buffer.from(bytes).toString('utf8'))});return{file,sha256:hash(bytes)};}};
  vm.createContext(context);context.liveChallenge=vm.runInContext('('+helper('liveChallenge')+')',context,{filename:file});context.serveLiveHook=vm.runInContext('('+serverOriginal+')',context,{filename:file});const start=vm.runInContext('('+headerOriginal+')',context,{filename:file});start(row);connected(first);first.emit('data',Buffer.from('{"protocol_version":1,"kind":"live-hook","phase":"pre"}\n'));assert.equal(calls.header,1);assert.equal(calls.binding,1);assert.equal(calls.key,1);assert.equal(clock.writes.length,1);assert.equal(clock.writes[0].kind,'native-host-live-challenge');assert(!Object.hasOwn(clock.writes[0],'prechallenge_timing'));assert.deepEqual(clock.calls.filter(Array.isArray),[['timeout',20000]]);
  connected(busy);busy.emit('data',Buffer.from('{"protocol_version":1,"kind":"live-hook","phase":"post"}\n'));assert.equal(calls.header,2,'busy guard remains after the original currentChannel');assert.equal(calls.binding,1);assert.equal(calls.key,1);assert(busy.ended);assert.equal(calls.writes,0,'observation causes no stage FS write or checkpoint');
  const stillBusy=socketClock().socket;connected(stillBusy);stillBusy.emit('data',Buffer.from('{"protocol_version":1,"kind":"live-hook","phase":"post"}\n'));assert(stillBusy.ended);assert.equal(calls.binding,1,'closing a refused overlap cannot release the original active socket');
  const snapshot=auth.withLivePrechallengeTiming(row,{phase:'pre',sequence:1}).prechallenge_timing;assert.equal(snapshot.samples.length,3);assert.deepEqual(snapshot.samples[0].counts,[1,1,1]);assert.equal(snapshot.samples[0].header_ms,11);assert.equal(snapshot.samples[0].binding_ms,13);assert.equal(snapshot.samples[0].key_ms,17);assert.equal(snapshot.samples[0].total_ms,41);assert.equal(snapshot.samples[1].state,'refused');assert.deepEqual(snapshot.samples[1].counts,[1,0,0]);first.end();
  // Existing writes only: body+admission, and the normal failed checkpoint.
  const retain=vm.runInContext('('+retainOriginal+')',context,{filename:file});const h=calls.header;retain(row,'live-observation','original-hook','DATA-message',Buffer.from('{}'),{phase:'pre',sequence:1});assert.equal(calls.writes,2);assert.equal(calls.header,h+1,'only retainMessage original currentChannel runs');const admission=rows.find(x=>path.basename(x.file).startsWith('admission-'));assert(admission.value.metadata.prechallenge_timing);assert.equal(admission.value.metadata.phase,'pre');assert.equal(admission.value.metadata.sequence,1);
  const checkpoint=vm.runInContext('('+checkpointOriginal+')',context,{filename:file}),beforeWrites=calls.writes,beforeContext=calls.context;checkpoint(row,'failed',{code:'DATA-original-code',stage:'DATA-original-stage',provider_called:'unknown'});assert.equal(calls.writes,beforeWrites+1);assert.equal(calls.context,beforeContext+1);const failed=rows.at(-1).value;assert.equal(failed.details.code,'DATA-original-code');assert(failed.details.prechallenge_timing);assert(!Object.hasOwn(auth.safeError({code:'DATA-original-code'}),'prechallenge_timing'),'wire safeError unchanged');
  const marker='PRIVATE_TIMING_MUST_NOT_ESCAPE',privateRow={path:marker,nonce:marker,payload:marker};for(let i=0;i<20;i++){const sample=auth.beginLivePrechallenge(privateRow,'pre',auth.livePrechallengeStamp());auth.measureLivePrechallenge(sample,'header',()=>{now+=2;});auth.finishLivePrechallenge(sample);}const bounded=auth.withLivePrechallengeTiming(privateRow,{phase:'pre'}).prechallenge_timing;assert(bounded.samples.length<=16);assert(Buffer.byteLength(JSON.stringify(bounded)+'\n')<=4096);assert(!JSON.stringify(bounded).includes(marker));for(const sample of bounded.samples){assert.deepEqual(Object.keys(sample).sort(),['header_callback_ms','phase','header_ms','binding_ms','key_ms','total_ms','counts','state'].sort());for(const name of ['header_callback_ms','header_ms','binding_ms','key_ms','total_ms'])assert(Number.isSafeInteger(sample[name])&&sample[name]>=0);assert(sample.counts.every(n=>Number.isSafeInteger(n)&&n>=0));}
  let operationCalls=0;const sentinel=new Error('DATA-original-refusal'),sample=auth.beginLivePrechallenge(privateRow,'post',auth.livePrechallengeStamp());assert.throws(()=>auth.measureLivePrechallenge(sample,'binding',()=>{operationCalls++;throw sentinel;}),e=>e===sentinel);assert.equal(operationCalls,1);assert.equal(sample.state,'refused');assert.equal(auth.measureLivePrechallenge(null,'header',()=>7),7);let getter=0;const metadata={};Object.defineProperty(metadata,'secret',{enumerable:true,get(){getter++;throw sentinel;}});assert.strictEqual(auth.withLivePrechallengeTiming(privateRow,metadata),metadata);assert.equal(getter,0,'telemetry does not invoke caller getters');
 });}

 // Exact server/challenge/ACK bodies. Owner/OS validation callbacks below are
 // explicit closed DATA, not a genuine owner context, Request handle or LIVE proof.
 assert(raw.includes("socket.setTimeout(20000,()=>socket.destroy());serveLiveHook(row,socket,header,prechallengeObservation,releaseAdmission)"),'canonical listener initial20 remains');
 for(const state of ['post-late-ack','pre-late-ack','bad-mac','bad-binding','stop-unchanged','post-timeout']){
  const phase=state.startsWith('pre-')?'pre':state==='stop-unchanged'?'stop':'post',clock=socketClock(),{socket,calls,writes}=clock,keys=[],binding={attempt_id:'fixture-attempt',dispatch_id:'fixture-dispatch'},row={liveSequence:0,activity:{assertIngressCurrent(){calls.push('ingress');}}};
  socket.setTimeout(20000,()=>socket.destroy());const initialCallback=clock.callback;
  const context={nonfatalUnsealedHookRefusals:new WeakSet(),Buffer,crypto,measureLivePrechallenge:auth.measureLivePrechallenge,finishLivePrechallenge:auth.finishLivePrechallenge,LIVE_DOMAIN:'fixture-domain',LIVE_PHASES:['pre','post','stop'],LIMIT:{body:2048,header:4096},json:value=>Buffer.from(JSON.stringify(value)+'\n'),parse:bytes=>JSON.parse(bytes.toString('utf8')),hash,nativeDigest:digest,
   currentChannel:r=>{assert.equal(r,row);calls.push('channel');},currentLiveBinding:r=>{assert.equal(r,row);return binding;},liveKey:r=>{assert.equal(r,row);const key=Buffer.from(keyBytes);keys.push(key);return key;},macLive:auth.macLive,checkLiveMac:(key,value,mac)=>{auth.checkLiveMac(key,value,mac);calls.push('envelope-authenticated');},
   closed:(value,fields,code)=>{if(!value||Object.keys(value).sort().join(',')!==fields.slice().sort().join(','))throw Object.assign(Error(code),{code});},fail:code=>{throw Object.assign(Error(code),{code});},reply:(target,value)=>{assert.equal(target,socket);socket.write(Buffer.from(JSON.stringify(value)+'\n'));},
   verifyLiveSender:(r,sender,p)=>{assert.equal(r,row);assert.equal(p,phase);calls.push('sender');clock.advance(state==='post-timeout'?180000:state.endsWith('late-ack')?100000:0);},checkedAgentProjection:(r,p,raw,projection)=>{assert.equal(r,row);assert.equal(p,phase);assert.equal(projection,undefined);return undefined;},
   retainLiveObservation:(r,p)=>{assert.equal(r,row);assert.equal(p,phase);calls.push('retain');return{};},liveControlCommands:()=>({accept:'DATA-accept',replay:'DATA-replay'}),safeError:auth.safeError,checkpoint:()=>{calls.push('refusal-checkpoint');},liveHookOutput:()=>({DATA_ONLY:true}),sendLiveReady:()=>{assert.fail('No Agent/return/ready path belongs to initial ACK');},waitForCompletion:()=>{assert.fail('Initial PostBash ACK cannot await an Agent/return');}};
  vm.createContext(context);context.liveChallenge=vm.runInContext('('+helper('liveChallenge')+')',context,{filename:file});context.replyLive=vm.runInContext('('+helper('replyLive')+')',context,{filename:file});const serve=vm.runInContext('('+serverOriginal+')',context,{filename:file});serve(row,socket,{phase},null,()=>calls.push('admission-release'));assert.equal(writes.length,1);const challenge=writes[0],{server_mac,...unsigned}=challenge;auth.checkLiveMac(keyBytes,{domain:'fixture-domain/challenge',...unsigned},server_mac);
  const authentication={domain:'fixture-domain',binding:structuredClone(binding),sequence:challenge.sequence,nonce:challenge.nonce,phase,raw_sha256:hash(Buffer.from(capture)),raw_bytes:Buffer.byteLength(capture),sender:{},foreground:null};if(state==='bad-binding')authentication.binding.attempt_id='changed';const packet={authentication,capture,mac:state==='bad-mac'?'0'.repeat(64):auth.macLive(keyBytes,authentication).toString('hex')};socket.emit('data',Buffer.from(JSON.stringify(packet)+'\n'));for(let i=0;i<8;i++)await Promise.resolve();assert.equal(clock.callback,initialCallback,'server rearm keeps canonical listener callback');
  const arms=calls.filter(Array.isArray),negative=state==='bad-mac'||state==='bad-binding';
  if(negative){assert.deepEqual(arms,[['timeout',20000]]);assert(!calls.includes('sender'));assert(!calls.includes('ingress'));assert.equal(writes.at(-1).ack,'refused');assert.equal(writes.at(-1).error.code,state==='bad-mac'?'native-host-live-mac':'native-host-live-replay');}
  else{assert.deepEqual(arms,phase==='stop'?[['timeout',20000]]:[['timeout',20000],['timeout',180000]]);assert(calls.indexOf('envelope-authenticated')<calls.indexOf('sender'));if(phase!=='stop')assert(calls.findIndex(v=>Array.isArray(v)&&v[1]===180000)<calls.indexOf('sender'));assert.equal(calls.filter(v=>v==='ingress').length,2);assert(calls.includes('retain'));if(state==='post-timeout'){assert.equal(clock.now,180000);assert(socket.destroyed);assert.equal(writes.length,1,'180s server timeout delivers no ACK');}else{assert.equal(writes.at(-1).ack,'live-retained');const{server_mac,...response}=writes.at(-1);auth.checkLiveMac(keyBytes,{domain:'fixture-domain/ack',nonce:challenge.nonce,sequence:challenge.sequence,response},server_mac);assert(socket.ended);}}
  assert(keys.every(key=>key.every(byte=>byte===0)),'Original challenge/envelope/ACK functions clear copied keys');
 }
 // Separate DATA client/server clocks: a blocked server stack cannot service its
 // timer/close callbacks, while the client process can time out independently.
 // Replay guard costs; do not sleep, spawn or claim actual SDK/owner authority.
 {
  const profileFile=path.join(__dirname,'forge-native-host-profile.js'),profileSource=fs.readFileSync(profileFile,'utf8'),profileHash=hash(profileSource),begin=profileSource.indexOf('function admitLiveObservation('),end=profileSource.indexOf('\nfunction liveFileResponse(',begin);
  assert(begin>=0&&end>begin);const profileBody=profileSource.slice(begin,end),profileRow={state:{live:true},sealed:{},liveArgs:{},workers:new Map(),live:{agentTool:'DATA-admitted-Agent',agentId:null,started:false,stopped:false,pending:new Map(),completed:new Map(),returned:false}};
  const profileAdmit=vm.runInNewContext('('+profileBody+')',{current:()=>profileRow,captured:value=>value,liveCommon:()=>{},text:(v,max)=>assert(typeof v==='string'&&v.length<=max),fail:code=>{throw Object.assign(Error(code),{code});},invalidate:(r,error)=>{throw error;}},{filename:profileFile});
  async function lifecycleCase(phase,state='late',stopActive=false){
   let wall=0,clientNow=0,serverNow=0,clientDeadline=Infinity,serverDeadline=Infinity,clientTimer=null,serverTimer=null,clientDone=false,clientResult,authenticated=false,serverBusy=false,profileCalls=0,sdkReads=0;
   const events=[],trace=[],client=new EventEmitter(),serverSocket=new EventEmitter(),listener=new EventEmitter(),arms={client:[],server:[]},binding={attempt_id:'DATA-attempt',dispatch_id:'DATA-dispatch',request_sha256:'DATA-request',session_sha256:'DATA-session',window_sha256:'DATA-window'},rawEvent={session_id:'DATA-session',cwd:'DATA-code',hook_event_name:phase==='subagent-start'?'SubagentStart':'SubagentStop',agent_id:'DATA-agent',agent_type:'forge-native-files',...(phase==='subagent-stop'?{stop_hook_active:stopActive,background_tasks:[],session_crons:[]}: {})},bytes=JSON.stringify(rawEvent),row={enrollment:{live:true},liveSequence:0,activity:{assertIngressCurrent(){trace.push('activity');}}};
   function later(side,fn){events.push({side,fn});}
   function maybeClientTimeout(){if(!client.destroyed&&!client.ended&&clientNow>=clientDeadline){const fn=clientTimer;clientDeadline=Infinity;fn();}}
   function consume(ms){assert(Number.isSafeInteger(ms)&&ms>=0);serverBusy=true;wall+=ms;serverNow=wall;clientNow=wall;maybeClientTimeout();serverBusy=false;}
   function socket(side,self,peer){Object.assign(self,{destroyed:false,ended:false});self.on('error',()=>{});self.setTimeout=(ms,fn)=>{assert([0,20000,60000,180000].includes(ms));arms[side].push(ms);if(fn!==undefined){if(side==='client')clientTimer=fn;else serverTimer=fn;}const cb=side==='client'?clientTimer:serverTimer;assert.equal(typeof cb,'function');if(side==='client')clientDeadline=ms===0?Infinity:clientNow+ms;else serverDeadline=ms===0?Infinity:serverNow+ms;return self;};self.write=data=>{if(self.destroyed)return false;const copy=Buffer.from(data);later(side==='client'?'server':'client',()=>{if(peer.destroyed||peer.ended)return;if(side==='client'&&serverDeadline!==Infinity)serverDeadline=serverNow+arms.server.at(-1);if(side==='server'&&clientDeadline!==Infinity)clientDeadline=clientNow+arms.client.at(-1);peer.emit('data',copy);});return true;};self.destroy=error=>{if(self.destroyed)return self;self.destroyed=true;trace.push(side+'-destroy');if(error)self.emit('error',error);self.emit('close');later(side==='client'?'server':'client',()=>{if(!peer.destroyed){peer.destroyed=true;peer.emit('close');}});return self;};self.end=()=>{if(self.ended)return self;self.ended=true;self.emit('close');later(side==='client'?'server':'client',()=>{if(!peer.destroyed){peer.destroyed=true;peer.emit('close');}});return self;};}
   socket('client',client,serverSocket);socket('server',serverSocket,client);let connect;listener.listen=()=>listener;
   const serverContext={nonfatalUnsealedHookRefusals:new WeakSet(),Buffer,crypto,path,LIVE_DOMAIN:'fixture-domain',LIVE_PHASES:['pre','post','subagent-start','subagent-stop','stop'],LIMIT:{body:2048,header:4096},json:v=>Buffer.from(JSON.stringify(v)+'\n'),parse:b=>JSON.parse(b.toString('utf8')),hash,nativeDigest:digest,
    net:{createServer(fn){connect=fn;return listener;}},endpoint:()=> 'DATA-pipe',livePrechallengeStamp:()=>null,beginLivePrechallenge:()=>null,measureLivePrechallenge:(s,p,fn)=>fn(),finishLivePrechallenge:()=>{},
    currentChannel(){trace.push('channel');if(state==='late-handshake'&&!authenticated)consume(4976);},currentLiveBinding(){if(authenticated&&state==='lease-drift')throw Object.assign(Error('DATA-lease-expired'),{code:'DATA-lease-expired'});if(!authenticated)consume(state==='initial-cap'?60001:state==='late-handshake'?14435:4801);return state==='bad-binding'?{...binding,window_sha256:'DATA-changed'}:binding;},liveKey(){if(!authenticated){consume(state==='late-handshake'?1026:939);if(state==='late-handshake')consume(8);}return Buffer.from(keyBytes);},macLive:auth.macLive,checkLiveMac:(key,v,mac)=>{auth.checkLiveMac(key,v,mac);authenticated=true;trace.push('server-MAC');},
    closed:(value,fields,code)=>{if(Object.keys(value).sort().join(',')!==fields.slice().sort().join(','))throw Object.assign(Error(code),{code});},fail:code=>{throw Object.assign(Error(code),{code});},reply:(s,v)=>{if(v.kind==='native-host-live-challenge'&&state==='bad-challenge-MAC')v={...v,server_mac:'0'.repeat(64)};if(v.ack==='live-retained')trace.push('server-ACK');s.write(Buffer.from(JSON.stringify(v)+'\n'));},safeError:auth.safeError,
    verifyLiveSender(){trace.push('sender');consume(state==='over180'?180001:0);},checkedAgentProjection:()=>undefined,liveControlCommands:()=>({accept:'DATA-accept',replay:'DATA-replay'}),
    retainLiveObservation(r,p,capture){trace.push('retain');consume(95000);const value=JSON.parse(capture);if(phase==='subagent-stop'&&state==='pending-stop')profileRow.live.pending.set('DATA-pending',{});profileCalls++;profileAdmit({}, {live_authenticated:true,raw:Buffer.from(capture),event_type:p});trace.push('profile');consume(6000);return{};},checkpoint:()=>trace.push('checkpoint'),liveHookOutput:()=>({DATA:true}),sendLiveReady:()=>assert.fail('No join/ready authority'),waitForCompletion:()=>assert.fail('No completion wait')};
   vm.createContext(serverContext);serverContext.liveChallenge=vm.runInContext('('+helper('liveChallenge')+')',serverContext,{filename:file});serverContext.replyLive=vm.runInContext('('+helper('replyLive')+')',serverContext,{filename:file});serverContext.serveLiveHook=vm.runInContext('('+serverOriginal+')',serverContext,{filename:file});const listen=vm.runInContext('('+headerOriginal+')',serverContext,{filename:file});listen(row);connect(serverSocket);
   const ref={attempt_id:binding.attempt_id,dispatch_id:binding.dispatch_id,request_sha256:binding.request_sha256,host_session_sha256:binding.session_sha256,profile_id:'fixture-profile',endpoint:'DATA-pipe',directory:'DATA-dir'},observed={sha256:binding.window_sha256,binding:{native_host_relay:ref}},who={parent:{pid:7,started:'DATA-parent'},p:{pid:8,started:'DATA-hook'},hook_sha256:'DATA-hook-sha',bridge_sha256:'DATA-bridge-sha',foreground:null};
   const clientContext={Buffer,path,process:{execPath:'DATA-node',argv:['DATA-node','DATA-hook','native-live',phase]},LIVE_ID:'fixture-profile',LIVE_DOMAIN:'fixture-domain',LIVE_PHASES:['pre','post','subagent-start','subagent-stop','stop'],LIMIT:{body:2048,header:4096},api:()=>({observed:()=>observed}),originalHook:()=>who,originalHookBinding:()=>({sessionId:'DATA-session',pid:7,started:'DATA-parent'}),nativeDigest:v=>v==='DATA-session'?binding.session_sha256:'DATA-argv',physical:v=>v,endpoint:()=>ref.endpoint,clientAgentInput:()=>null,liveKeyDirectory:()=>'/DATA-key',livePair:()=>[{},{}],read:p=>p.endsWith('ingress.key')?Buffer.from(keyBytes):Buffer.from('DATA-binary'),copyBuffer:b=>Buffer.from(b),net:{connect(){later('client',()=>client.emit('connect'));return client;}},json:v=>Buffer.from(JSON.stringify(v)+'\n'),parse:b=>JSON.parse(b.toString('utf8')),hash,unverifiedPrechallengeRefusal:()=>null,checkLiveMac:auth.checkLiveMac,macLive:(key,v)=>state==='bad-envelope-MAC'?Buffer.alloc(32):auth.macLive(key,v),fail:code=>{throw Object.assign(Error(code),{code});},materializedAgentReply:v=>v,receiveReadyFrame:()=>assert.fail('No completion frame')};
   const relay=vm.runInNewContext('('+original+')',clientContext,{filename:file}),pending=relay({owner:'DATA-owner',phase,capture:bytes,hookSource:'DATA-hook'}).then(value=>{clientResult={value};clientDone=true;trace.push('client-ACK');if(phase==='subagent-start'&&value.exit_code===0){assert(profileRow.live.started);sdkReads++;trace.push('modeled-SDK-Read');}},error=>{clientResult={error};clientDone=true;});
   for(let turn=0;turn<100;turn++){for(let m=0;m<8;m++)await Promise.resolve();if(!events.length)break;const event=events.shift();assert(!serverBusy,'server callbacks run only after its synchronous stack yields');if(event.side==='server'&&!serverSocket.destroyed&&!serverSocket.ended&&serverNow>=serverDeadline){serverDeadline=Infinity;serverTimer();}event.fn();}
   for(let m=0;m<8;m++)await Promise.resolve();assert(clientDone,'closed DATA case must settle without wall waits');await pending;
   const ok=state==='late'||state==='late-handshake';if(ok){assert.equal(clientResult.error,undefined);assert.equal(clientResult.value.exit_code,0);assert.equal(clientNow>20000,true);assert.equal(clientNow<180000,true);assert.deepEqual(arms.client,[20000,60000,180000]);assert.deepEqual(arms.server,[20000,180000]);assert.equal(trace.filter(v=>v==='activity').length,2);assert.equal(profileCalls,1);assert(trace.indexOf('server-MAC')<trace.indexOf('sender'));assert(trace.indexOf('profile')<trace.indexOf('server-ACK'));if(phase==='subagent-start'){assert.equal(sdkReads,1);assert(trace.indexOf('client-ACK')<trace.indexOf('modeled-SDK-Read'));}else{assert.equal(sdkReads,0);assert(profileRow.live.stopped&&!profileRow.live.returned);}}
   else if(['initial-cap','over180'].includes(state)){assert.equal(clientResult.error.code,'native-host-live-ipc-cap');assert.equal(sdkReads,0);if(state==='initial-cap'){assert.deepEqual(arms.client,[20000,60000]);assert.equal(profileCalls,0);}else assert.deepEqual(arms.client,[20000,60000,180000]);}
   else if(['bad-challenge-MAC','bad-binding'].includes(state)){assert.equal(clientResult.error.code,state==='bad-binding'?'native-host-live-challenge':'native-host-live-mac');assert.deepEqual(arms.client,[20000,60000]);assert.deepEqual(arms.server,[20000]);assert.equal(profileCalls,0);}
   else{assert.equal(clientResult.error,undefined);assert.equal(clientResult.value.exit_code,2);assert.equal(row.liveFatal.code,state==='bad-envelope-MAC'?'native-host-live-mac':state==='lease-drift'?'DATA-lease-expired':'native-host-live-descendants-pending');if(state==='bad-envelope-MAC')assert.deepEqual(arms.server,[20000]);if(state==='lease-drift')assert.equal(profileCalls,0);assert.equal(sdkReads,0);}
   return{trace,arms};
  }
  await lifecycleCase('subagent-start','late-handshake');await lifecycleCase('subagent-stop');await lifecycleCase('subagent-stop','late',true);assert.equal(profileRow.workers.size,1);assert.equal(profileRow.live.pending.size,0);assert.equal(profileRow.live.returned,false);
  for(const state of ['initial-cap','bad-challenge-MAC','bad-binding','bad-envelope-MAC','lease-drift','over180'])await lifecycleCase('subagent-stop',state,true);
  await lifecycleCase('subagent-stop','pending-stop',true);profileRow.live.pending.clear();assert.equal(hash(fs.readFileSync(profileFile,'utf8')),profileHash);
  console.log('PASS lifecycle ACK DATA: independent clocks/server turns, late Start ACK before modeled Read, repeat Stop original branch, connect20/header60/badMAC/binding/lease/180cap; no actual SDK/Native proof');
 }

 await assertReadClientSerializationData();
 await assertNativeFileLockInteropData();
 const safe=readonlyBridgeData().safeError,legacy={schema_version:1,stage:'envelope-not-queued'},current={...legacy,connected:true,header_written:true,challenge_verified:false},marker='PRIVATE_IPC_MUST_NOT_ESCAPE';
 for(const diagnostic of [legacy,current,{schema_version:1,stage:'envelope-queued',connected:true,header_written:true,challenge_verified:true}]){const error=Object.assign(Error(marker),{code:'native-host-live-ipc-cap',ipc_diagnostic:diagnostic}),value=safe(error);assert.deepEqual(value.ipc_diagnostic,diagnostic);assert(!JSON.stringify(value).includes(marker));}
 let touched=0;const accessor={...current};Object.defineProperty(accessor,'challenge_verified',{enumerable:true,get(){touched++;throw Error(marker);}});const symbol={...current};symbol[Symbol('DATA')]=marker;
 for(const diagnostic of [{...current,connected:'true'},{...current,header_written:1},{...current,challenge_verified:null},{...current,extra:marker},{...current,schema_version:2},{...current,stage:marker},accessor,symbol,[],Object.create(current)]){const value=safe(Object.assign(Error(marker),{code:'native-host-live-ipc-cap',ipc_diagnostic:diagnostic}));assert(!Object.hasOwn(value,'ipc_diagnostic'));assert(!JSON.stringify(value).includes(marker));}assert.equal(touched,0);
 const getterError=Object.assign(Error(marker),{code:'native-host-live-ipc-cap'});Object.defineProperty(getterError,'ipc_diagnostic',{get(){touched++;throw Error(marker);}});assert(!Object.hasOwn(safe(getterError),'ipc_diagnostic'));assert.equal(touched,0);assert(!Object.hasOwn(safe(Object.assign(Error(marker),{code:'native-host-other',ipc_diagnostic:current})),'ipc_diagnostic'));
 assert.equal(hash(fs.readFileSync(file,'utf8')),sourceHash);console.log('PASS actual client/server ACK wait DATA: initial20, authenticated pre/post180, real HMAC/badMAC/binding, callback retention, lateACK/180cap, other phases20, legacy2/new5 safeError/key clearing; no Native authority/I6');
}

async function assertSynchronousPreludeWiring(){
 const Module=require('node:module'),filename=require.resolve('./forge-native-host-bridge'),raw=fs.readFileSync(filename,'utf8'),copy=new Module(filename+'#closed-prelude-data',module);copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 const requestHandle={},profileHandle={},request={test_only:true},options={},calls=[],sentinel=Object.assign(new Error('TEST_STOP_BEFORE_NATIVE_RUN'),{code:'TEST_STOP_BEFORE_NATIVE_RUN'}),actualRequire=copy.require.bind(copy);
 const unavailable=Object.assign(new Error('Foreground unavailable'),{code:'native-host-foreground-unavailable',stage:'native-host-profile'});
 let preflightRefusal;
 copy.require=name=>name==='./forge-native-host-request'?{runSynchronousReadPrelude(h,p,kind){assert.equal(h,requestHandle);assert.equal(p,profileHandle);assert.equal(kind,'execute-owner-preflight');calls.push(kind);if(preflightRefusal)throw preflightRefusal;return{request,options};}}:name==='./forge-native-host-profile'?{}:name==='./forge-native-execution'?{}:name==='./forge-protected-owner-activity'?{async withNativeExecutionActivity(r,p){assert.equal(r,request);assert.equal(p,profileHandle);assert(options.lifecycle?.journal);assert.equal(typeof options.lifecycle.adapter.subscribe,'function');calls.push('activity');throw sentinel;}}:actualRequire(name);
 copy._compile(raw.replace(/^#![^\n]*(?:\n|$)/,'')+'\nmodule.exports.__preludeData={startOwnerExecution,safeError,observeStartup:(listen,store)=>{startServer=listen;checkpoint=store;}};\n',filename);
 const {startOwnerExecution,safeError,observeStartup}=copy.exports.__preludeData;
 const row={requestHandle,profile:profileHandle,directory:path.dirname(filename),attempt:'TEST-ONLY'};
 observeStartup(actual=>{
  assert.equal(actual,row);
  calls.push('relay-listen');
  const server=new (require('node:events').EventEmitter)();
  queueMicrotask(()=>server.emit('listening'));
  return server;
 },(actual,phase)=>{
  assert.equal(actual,row);
  assert.equal(phase,'prepared');
  calls.push('prepared-checkpoint');
 });
 await assert.rejects(startOwnerExecution(row),e=>e===sentinel);
 assert.deepEqual(calls,['execute-owner-preflight','relay-listen','prepared-checkpoint','activity']);
 calls.length=0;
 preflightRefusal=unavailable;
 await assert.rejects(startOwnerExecution(row),error=>{
  assert.equal(error,unavailable);
  const diagnostic=safeError(error);
  assert.equal(diagnostic.code,'native-host-foreground-unavailable');
  assert.equal(diagnostic.provider_called,false);
  assert.match(diagnostic.guidance,/CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1/);
  return true;
 });
 assert.deepEqual(calls,['execute-owner-preflight'],'a refused preflight opens neither the relay nor the activity');
 assert.equal(hash(fs.readFileSync(filename)),hash(raw));
 console.log('PASS bridge closed synchronous preflight before relay and activity; TEST DATA only');
}

// Private Module DATA exercises the original spool functions. These rows are
// never exported by production or admitted as a host/profile/Agent capability.
async function assertManifestSpoolBounds(actualOwnerMetadata=null){
 const Module=require('node:module'),filename=require.resolve('./forge-native-host-bridge'),raw=fs.readFileSync(filename,'utf8'),copy=new Module(filename+'#manifest-spool-data',module);
 copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 const context={},request={resultFile:null,route:{fixture:true}},realRequire=copy.require.bind(copy);
 copy.require=name=>name==='./forge-native-host-request'?{assertOwnerContext(value){assert.equal(value,context);return{};},assertExecutionRequest(){return request;}}:name==='./forge-unit-sidecar'?{artifactFingerprint(){return'fixture';}}:name==='./forge-attempt-recovery'?{canonicalRequest:r=>r,requestIdentity:()=>({fixture:true})}:realRequire(name);
 copy._compile(raw.replace(/^#![^\n]*(?:\n|$)/,'')+'\nmodule.exports.__spoolData={writeImmutable,reserve,reconcile,read,parse,persistReceipt,spoolBound,safeError};\n',filename);
 const d=copy.exports.__spoolData,limit=copy.exports.LIMIT,root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-manifest-bound-'))),st=fs.statSync(root),row={context,enrollment:{live:false},directory:root,identity:{dev:st.dev,ino:st.ino},reservations:new Set(),dispatch:'fixture'};
 const target=path.join(root,'native-result.manifest.json'),clear=()=>{for(const name of fs.readdirSync(root))fs.unlinkSync(path.join(root,name));};request.resultFile=path.join(root,'native-result');
 try{
  assert.equal(limit.manifest,8*1024*1024);assert.equal(limit.input,2*1024*1024);assert.equal(limit.aggregate,16*1024*1024);assert.equal(limit.body,1024*1024);assert.equal(d.spoolBound('native-receipt'),limit.manifest);
  // Representative 19,940-entry owner metadata map: no source/provider contents.
  const map=actualOwnerMetadata||{};if(actualOwnerMetadata===null)for(let i=0;i<19940;i++)map[('.gsd/fixture/'+String(i).padStart(5,'0')+'/').padEnd(100,'x')+(i<1547?'/':'')]=i<1547?'directory':'a'.repeat(64);
  const manifest=Buffer.from(JSON.stringify({request,prepared:{protected_owner:map}}));assert(manifest.length>3247653&&manifest.length<limit.manifest);
  const written=d.writeImmutable(row,'native-manifest',target,manifest);assert.equal(written.sha256,hash(manifest));assert.equal(row.reservations.size,0);assert.equal(Object.keys(d.parse(d.read(target,limit.manifest),limit.manifest).prepared.protected_owner).length,Object.keys(map).length);
  assert.throws(()=>d.read(target),e=>e.code==='native-host-read-bound');assert.throws(()=>d.parse(manifest),e=>e.code==='native-host-json-bound');
  assert.deepEqual(d.writeImmutable(row,'native-manifest',target,manifest),written);
  const tampered=Buffer.from(manifest);tampered[tampered.length-2]^=1;fs.writeFileSync(target,tampered);assert.throws(()=>d.writeImmutable(row,'native-manifest',target,manifest),e=>e.code==='native-host-immutable-conflict');clear();
  for(const size of [limit.manifest-1,limit.manifest]){const bytes=Buffer.from('{"padding":"'+'x'.repeat(size-14)+'"}');assert.equal(bytes.length,size);d.writeImmutable(row,'native-manifest',target,bytes);assert.equal(d.parse(d.read(target,limit.manifest),limit.manifest).padding.length,size-14);clear();}
  assert.throws(()=>d.writeImmutable(row,'native-manifest',target,Buffer.alloc(limit.manifest+1)),e=>e.code==='native-host-spool-bound');assert(!fs.existsSync(target));
  for(const role of ['context','sealed','native-evidence','native-review','native-verification','unknown'])assert.throws(()=>d.reserve(row,role,limit.input+1,target),e=>e.code==='native-host-spool-bound');
  for(const role of ['candidate','return'])assert.throws(()=>d.reserve(row,role,limit.body+1,target),e=>e.code==='native-host-spool-bound');assert.throws(()=>d.reserve(row,'checkpoint',limit.terminal+1,target),e=>e.code==='native-host-spool-bound');
  for(const size of [-1,NaN,Infinity,1.5])assert.throws(()=>d.reserve(row,'native-manifest',size,target),e=>e.code==='native-host-spool-bound');assert.throws(()=>d.reserve(row,'native-manifest',0,target,Array(5).fill(path.join(root,'stage'))),e=>e.code==='native-host-spool-bound');
  // A refused write names its role and sizes (closed data), so the operator sees which spool file overflowed.
  {let refused;try{d.reserve(row,'native-manifest',limit.manifest+1,target);}catch(e){refused=e;}
   assert.deepEqual(refused.spool_diagnostic,{role:'native-manifest',bytes:limit.manifest+1,bound:limit.manifest});
   assert.deepEqual(d.safeError(refused).spool_diagnostic,{role:'native-manifest',bytes:limit.manifest+1,bound:limit.manifest});
   assert.equal(d.safeError(Object.assign(new Error('x'),{code:'x',spool_diagnostic:{role:'C:\secret',bytes:1,bound:2}})).spool_diagnostic,undefined);}
  // Strict SVN census sibling: dedicated role and name, its own bound, outside the worker/evidence aggregate.
  {const big=Buffer.alloc(limit.aggregate+1024*1024,0x20),sha256=hash(big);
   const census=path.join(root,'native-result.svn-state.'+sha256+'.json');
   assert.equal(limit.snapshot,256*1024*1024);assert.equal(d.spoolBound('native-snapshot'),limit.snapshot);
   assert.throws(()=>d.reserve(row,'native-snapshot',1,target),e=>e.code==='native-host-spool-target','census role requires the census name');
   assert.throws(()=>d.reserve(row,'native-manifest',1,census),e=>e.code==='native-host-spool-target','census name is reserved to the census role');
   assert.throws(()=>d.reserve(row,'native-snapshot',1,census,[path.join(root,'stage')]),e=>e.code==='native-host-spool-target');
   assert.throws(()=>d.reserve(row,'native-snapshot',limit.snapshot+1,census),e=>e.code==='native-host-spool-bound'&&e.spool_diagnostic.role==='native-snapshot');
   d.writeImmutable(row,'native-snapshot',census,big);assert.equal(row.reservations.size,0);
   assert.deepEqual(d.writeImmutable(row,'native-snapshot',census,big).sha256,sha256,'an identical census is idempotent');
   assert.deepEqual(copy.exports.measureNativeSvnCensusSpool(census,limit.snapshotAggregate),
     {file:census,kind:'file',sha256,bytes:big.length});
   assert.throws(()=>d.writeImmutable(row,'native-manifest',census,big),e=>e.code==='native-host-spool-target');
   assert.doesNotThrow(()=>d.writeImmutable(row,'native-manifest',target,manifest),'the census does not consume the ordinary spool aggregate');
   {const fd=fs.openSync(path.join(root,'native-result.svn-state.'+'b'.repeat(64)+'.json'),'w');try{fs.ftruncateSync(fd,limit.snapshotAggregate-big.length-10);}finally{fs.closeSync(fd);}}
   assert.throws(()=>d.reserve(row,'native-snapshot',1024,path.join(root,'native-result.svn-state.'+'c'.repeat(64)+'.json')),e=>e.code==='native-host-spool-aggregate');
   clear();}
  const reservation=d.reserve(row,'native-manifest',manifest.length,target);fs.writeFileSync(target,manifest);assert.equal(d.reconcile(row,reservation),true,'failed-write reconciliation uses the manifest role bound');assert.equal(row.reservations.size,0);clear();
  fs.writeFileSync(path.join(root,'occupied'),Buffer.alloc(9*1024*1024));assert.throws(()=>d.reserve(row,'native-manifest',limit.manifest,target),e=>e.code==='native-host-spool-aggregate');clear();
  fs.writeFileSync(target,'{');assert.throws(()=>d.parse(d.read(target,limit.manifest),limit.manifest),e=>e.code==='native-host-json-invalid');clear();
  d.writeImmutable(row,'native-manifest',target,manifest);
  const record={phase:'failed',dispatch_id:row.dispatch,fingerprint:'fixture',route:request.route,manifest_sha256:hash(manifest),recovery_identity_sha256:require('./forge-code-roots').digest({fixture:true})};
  const receipt=Buffer.from(JSON.stringify(record)),receiptSHA=hash(receipt),receiptFile=request.resultFile+'.receipt.json.'+receiptSHA+'.json';fs.writeFileSync(receiptFile,receipt);const pointer={file:receiptFile,sha256:receiptSHA};
  assert.doesNotThrow(()=>d.persistReceipt(row,pointer),'actual receipt consumer reads and parses the larger manifest');
  // Owner ready metadata uses the manifest budget, never the worker/IPC budget.
  const ready={...record,kind:'native-execute-task',phase:'ready',milestone_delivery:{protected_owner:map,protected_roots:{}}},readyBytes=Buffer.from(JSON.stringify(ready)),readySHA=hash(readyBytes),readyFile=request.resultFile+'.receipt.json.'+readySHA+'.json',readyPointer={file:readyFile,sha256:readySHA};
  assert(readyBytes.length>limit.input&&readyBytes.length<=limit.manifest);const ownerReceipt=d.writeImmutable(row,'native-receipt',readyFile,readyBytes);assert.equal(ownerReceipt.sha256,readySHA);
  assert.deepEqual(d.parse(d.read(readyFile,limit.manifest),limit.manifest),ready);assert.equal(row.reservations.size,0);
  assert.throws(()=>d.read(readyFile),e=>e.code==='native-host-read-bound');assert.throws(()=>d.parse(readyBytes),e=>e.code==='native-host-json-bound');
  // A DATA ready-shaped JSON is not an ORIGINAL publication witness. Reaching
  // this unchanged guard proves the actual read/parser passed without minting authority.
  assert.throws(()=>d.persistReceipt(row,readyPointer),e=>e.code==='native-original-publication-attempt-required');fs.unlinkSync(readyFile);
  assert.throws(()=>d.writeImmutable(row,'native-receipt',readyFile,Buffer.alloc(limit.manifest+1)),e=>e.code==='native-host-spool-bound');assert(!fs.existsSync(readyFile));
  assert.throws(()=>d.parse(Buffer.from('[]'),limit.manifest),e=>e.code==='native-host-json-object');
  assert.throws(()=>d.reserve(row,'native-receipt',0,readyFile,Array(5).fill(path.join(root,'stage'))),e=>e.code==='native-host-spool-bound');
  fs.writeFileSync(target,tampered);assert.throws(()=>d.persistReceipt(row,pointer),e=>e.code==='native-host-json-invalid'||e.code==='native-host-receipt-binding');fs.writeFileSync(target,manifest);
  fs.writeFileSync(receiptFile,Buffer.from(receipt.toString().replace('failed','FAILED')));assert.throws(()=>d.persistReceipt(row,pointer),e=>e.code==='native-host-receipt-pointer-hash');
  assert(raw.includes("parse(read(current.resultFile+'.manifest.json',LIMIT.manifest),LIMIT.manifest)"),'replay uses the same explicit manifest read/parse budget');
  console.log('PASS owner manifest/receipt spool DATA: metadata,8MiBboundary,otherroles,aggregate,reconcile,receipt-read-parse,unbranded-ready-refused,malformed/hash/tamper; not LIVE');
 }finally{clear();fs.rmdirSync(root);}
}

async function assertAutoManifestStart(f,observationFile){
 const Module=require('node:module'),filename=require.resolve('./forge-native-host-bridge'),raw=fs.readFileSync(filename,'utf8'),cached=require.cache[filename],copy=new Module(filename+'#private-auto-manifest',module);
 copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 copy._compile(raw.replace(/^#![^\n]*(?:\n|$)/,'')+'\nmodule.exports.__manifestFixture={enrollHost,originalOwnerChannel,row:c=>channels.get(c),executeOwner};\n',filename);
 const execution=require('./forge-task-execution'),delivery=require('./forge-native-recovery-delivery'),originalSnapshot=execution.protectedSnapshot,originalAssert=execution.assertProtected,originalPrepare=delivery.prepare;
 const stop=Object.assign(new Error('TEST_ONLY_STOP_AFTER_REAL_MANIFEST_START'),{code:'TEST_ONLY_STOP_AFTER_REAL_MANIFEST_START'}),extraPrefix='.gsd/fixture-spool-metadata/',metrics={snapshots:0,guards:0,start:0,Agent:0,ownerChecks:0};
 require.cache[filename]=copy;
 try{
  const requestApi=require('./forge-native-host-request'),profileApi=require('./forge-native-host-profile'),context=requestApi.buildOwnerContext(f.input),facts=requestApi.assertOwnerContext(context);
  assert.equal(facts.gates.plan,'skipped');assert.equal(facts.gates.planSkipReason,'auto-defer');
  const host=copy.exports.__manifestFixture.enrollHost(context,observationFile),channel=copy.exports.__manifestFixture.originalOwnerChannel(context,host,'fixture-only-input'),row=copy.exports.__manifestFixture.row(channel);
  row.profile=profileApi.enrollForegroundProfile(context,host);row.requestHandle=requestApi.buildExecutionRequest(context,channel);profileApi.assertCapabilityAdmission(row.profile);
  // The private fixture keeps the ORIGINAL snapshot producer and all its real
  // rechecks. Synthetic hash-only metadata pads that snapshot to the real-world
  // shape; it never mints owner authority or claims filesystem entries exist.
  execution.protectedSnapshot=root=>{const map=originalSnapshot(root);metrics.snapshots++;if(path.resolve(root)===path.resolve(f.owner))for(let i=0;i<19940;i++)map[(extraPrefix+String(i).padStart(5,'0')).padEnd(100,'x')]='a'.repeat(64);return map;};
  execution.assertProtected=(root,expected)=>{metrics.guards++;if(require('./forge-protected-owner-activity').nativeOwnerCheckEligible(root)){const before=metrics.snapshots,result=originalAssert(root,expected);assert.equal(metrics.snapshots-before,2,'genuine Native scope owner check uses ENTRY/EXIT only');metrics.ownerChecks++;return result;}const real=Object.fromEntries(Object.entries(expected).filter(([key])=>!key.startsWith(extraPrefix)));return originalAssert(root,real);};
  delivery.prepare=options=>{const session=originalPrepare(options);return{...session,start(){const result=session.start(),bytes=fs.readFileSync(result.manifest_file),manifest=JSON.parse(bytes);metrics.start++;assert(bytes.length>3247653&&bytes.length<=copy.exports.LIMIT.manifest);assert.equal(manifest.request.gates.planSkipReason,'auto-defer');assert.equal(result.manifest_sha256,hash(bytes));assert(Object.keys(manifest.prepared.protected_owner).length>=19940);assert(metrics.ownerChecks>=1);const before=metrics.snapshots;assert.throws(()=>originalAssert(f.owner,{...manifest.prepared.protected_owner,extra:undefined}),error=>error.code==='execution-protected-metadata');assert.equal(metrics.snapshots-before,2,'baseline refusal retains complete EXIT');throw stop;}};};
  await assert.rejects(copy.exports.__manifestFixture.executeOwner(row),error=>error===stop);
  assert(metrics.snapshots>0&&metrics.guards>0);assert.equal(metrics.start,1);assert.equal(row.sealed,null,'stop is BEFORE original Agent callback');
  console.log('PASS private combined auto-defer + synchronous prelude + ORIGINAL snapshot/guards + native.run/prepare/start with padded owner metadata; stop before Agent, not LIVE');
 }finally{execution.protectedSnapshot=originalSnapshot;execution.assertProtected=originalAssert;delivery.prepare=originalPrepare;if(cached)require.cache[filename]=cached;else delete require.cache[filename];}
}

function assertOriginalHookAbsentENVData(){
 // Exact selected production function; explicit OS/process/binary DATA facades,
 // no genuine hook enrollment, executable invocation, SDK or provider call.
 const data=readonlyBridgeData(),vm=require('node:vm'),hook=path.resolve('fixture-hook-home/forge-hook.js'),exe=path.resolve('fixture-claude.exe'),version='2.1.322',self={pid:101,ppid:202,started:'1100',sid:'S-fixture',command_line:'HOOK'},parent={pid:202,ppid:303,started:'2200',sid:'S-fixture',exe,command_line:'HOST'},bootstrap={pid:202,started:'2200',exe,exe_sha256:'a'.repeat(64),exe_version:version,hook,hook_sha256:hash(Buffer.from('hook')),config:path.dirname(hook)},actor={hostRuntime:'claude',sessionId:'fixture-session'},values=data.canonicalPrepareSessionValues(actor,bootstrap),complete=Object.fromEntries(values);
 assert.deepEqual(data.ORIGINAL_HOOK_CARRIER_KEYS,values.map(([key])=>key));
 function run(env,{phase='pre',binaryDrift=null,processDrift=null,probeFailure=false}={}){
  const calls=[],expected=phase==='session-start'?[process.execPath,hook,'session-start']:[process.execPath,hook,'native-live',phase],fakeProcess={execPath:process.execPath,execArgv:[],env,argv:expected,pid:self.pid,ppid:parent.pid};let measures=0;
  const context={path,process:fakeProcess,require:{main:{filename:hook}},LIVE_PHASES:['pre','post','failure'],ORIGINAL_HOOK_CARRIER_KEYS:data.ORIGINAL_HOOK_CARRIER_KEYS,__filename:require.resolve('./forge-native-host-bridge'),fail:code=>{throw Object.assign(Error(code),{code});},physical:file=>{assert.equal(file,hook);return file;},liveRuntimeHome:()=>path.dirname(hook),livePair:items=>{assert.equal(items.length,2);assert.equal(items[0].pid,self.pid);assert.equal(items[1].pid,parent.pid);return[self,parent];},liveArgv:command=>{assert(['HOOK','HOST'].includes(command));return command==='HOOK'?expected:[exe,'--session-id',actor.sessionId];},binaryMeasure:file=>{assert.equal(file,exe);calls.push('measure');measures++;return{sha256:binaryDrift==='sha'&&measures===2?'b'.repeat(64):bootstrap.exe_sha256,identity:{dev:1,ino:2,size:3,mtimeMs:4,ctimeMs:binaryDrift==='identity'&&measures===2?6:5}};},observeHostVersion:file=>{assert.equal(file,exe);calls.push('version');if(probeFailure)throw Object.assign(Error('native-host-binary-version-unobserved'),{code:'native-host-binary-version-unobserved'});return version;},liveProcess:pid=>{assert.equal(pid,parent.pid);calls.push('process');return{...parent,...(processDrift||{})};},nativeDigest:digest,api:name=>{assert.equal(name,'native-host-profile');return require('./forge-native-host-profile');},hash,read:file=>{assert([hook,require.resolve('./forge-native-host-bridge')].includes(file));return Buffer.from(file===hook?'hook':'bridge');}};
  const original=vm.runInNewContext('('+data.originalHook.toString()+')',context);try{return{value:original(phase,hook),calls};}catch(error){error.fixture_calls=calls;throw error;}
 }
 const absent=run({});assert.equal(absent.value.foreground,null);for(const value of ['0','true','false','01','',true,1])assert.equal(run({...complete,CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:value}).value.foreground,null,'only literal string1 proves the original hook environment');assert.equal(run({...complete,CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:'1'}).value.foreground,'1');assert.equal(run({...complete,FORGE_NATIVE_HOST_FOREGROUND:'1',FORK_SUBAGENT:'0',foreground:'1'}).value.foreground,null,'carrier/prepare/snapshot hints cannot substitute the actual named original hook env');
 const modeKey=Buffer.alloc(32,11),authentication={domain:'DATA-original-hook-mode',foreground:run({...complete,CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:'1'}).value.foreground},mac=data.macLive(modeKey,authentication).toString('hex');data.checkLiveMac(modeKey,authentication,mac);for(const foreground of [undefined,null,'0','true',true])assert.throws(()=>data.checkLiveMac(modeKey,{...authentication,foreground},mac),e=>e.code==='native-host-live-mac','mode fact is bound by the actual MAC');modeKey.fill(0);
 assert.equal(absent.value.exe_version,version);assert.deepEqual(absent.calls,['measure','version','measure','process']);assert.equal(data.checkedHookCarrier(actor.sessionId,bootstrap,{}).source_kind,'original-hook-current-os');
 const full=run(complete);assert.equal(full.value.exe_version,version);assert.deepEqual(full.calls,['measure']);assert.equal(data.checkedHookCarrier(actor.sessionId,bootstrap,complete).source_kind,'sessionstart-env-current-os');
 assert.deepEqual(run({},{phase:'session-start'}).calls,['measure','version','measure','process']);
 for(const[key]of values){const partial={...complete};delete partial[key];assert.throws(()=>run(partial),e=>e.code==='native-host-live-hook-binding'&&e.fixture_calls.length===0);assert.throws(()=>run({[key]:complete[key]}),e=>e.code==='native-host-live-hook-binding'&&e.fixture_calls.length===0);assert.throws(()=>data.checkedHookCarrier(actor.sessionId,bootstrap,partial),e=>e.code==='native-host-live-hook-binding');}
 for(const[key,value]of values)assert.throws(()=>data.checkedHookCarrier(actor.sessionId,bootstrap,{...complete,[key]:value+'foreign'}),e=>e.code==='native-host-live-hook-binding');
 assert.throws(()=>run({...complete,FORGE_NATIVE_HOST_EXE_VERSION:'invalid'}),e=>e.code==='native-host-live-hook-binding'&&e.fixture_calls.join(',')==='measure');
 for(const binaryDrift of ['sha','identity'])assert.throws(()=>run({},{binaryDrift}),e=>e.code==='native-host-binary-version-unbound');
 for(const processDrift of [{pid:203},{started:'2201'},{exe:exe+'changed'},{sid:'S-other'}])assert.throws(()=>run({},{processDrift}),e=>e.code==='native-host-binary-version-unbound');
 assert.throws(()=>run({},{probeFailure:true}),e=>e.code==='native-host-binary-version-unobserved'&&e.fixture_calls.join(',')==='measure,version');
 const verifier=vm.runInNewContext('('+data.verifyLiveSender.toString()+')',{path,process:{execPath:process.execPath},closed:data.nativeFileLockData.closed,livePair:()=>[self,parent],liveArgv:()=>[process.execPath,hook,'native-live','pre'],hash,nativeDigest:digest,__filename:require.resolve('./forge-native-host-bridge'),read:file=>Buffer.from(file===hook?'hook':'bridge'),binaryPin:()=>{},fail:code=>{throw Object.assign(Error(code),{code});}}),receiverRow={enrollment:{bootstrap:{pid:parent.pid,started:parent.started,hook,hook_sha256:hash(Buffer.from('hook')),sid_sha256:hash(parent.sid),exe_sha256:bootstrap.exe_sha256}}},sender={pid:self.pid,started:self.started,exe_sha256:'a'.repeat(64),hook_sha256:hash(Buffer.from('hook')),bridge_sha256:hash(Buffer.from('bridge')),argv_sha256:digest([process.execPath,hook,'native-live','pre'])};verifier(receiverRow,sender,'pre');for(const patch of [{started:'foreign'},{hook_sha256:'f'.repeat(64)},{argv_sha256:'f'.repeat(64)},{bridge_sha256:'f'.repeat(64)}])assert.throws(()=>verifier(receiverRow,{...sender,...patch},'pre'),e=>e.code==='native-host-live-signer-unproved','foreground fact does not bypass sender/source/current process binding');
 console.log('PASS original hook strict ENV/version and literal foreground flag DATA; actual MAC rejects tamper, sender/source drift refuses; no genuine enrollment or Native LIVE');
}

async function assertAgentMaterializationData(){
 assertOriginalHookAbsentENVData();
 // Real selected producer/consumer functions; TEST-only OS/current-row facades
 // are explicit and confer no Native enrollment, HMAC sender or Agent authority.
 const Module=require('module'),filename=require.resolve('./forge-native-host-bridge'),source=fs.readFileSync(filename,'utf8'),copy=new Module(filename+'#agent-input-data',module);
 copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 copy._compile(source.replace(/^#![^\n]*(?:\n|$)/,'')+`\nmodule.exports.__agentData={relayCurrentHostHook,issueAgentWire,clientAgentInput,checkedAgentProjection,materializedAgentReply,agentInputOutputLimit,validateInitialPreparePost,macLive,checkLiveMac,endpoint,configure(f){reference=f.reference;currentChannel=f.currentChannel;liveOS=f.liveOS;livePair=f.livePair;liveACL=f.liveACL;api=f.api;}};\n`,filename);
 const a=copy.exports.__agentData,root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-agent-input-data-'))),marker=crypto.randomBytes(16).toString('hex');put(path.join(root,'OWNED'),marker);
 let aclRefused=false,windowSHA='1'.repeat(64),protectCalls=0;const full={description:'fixture',subagent_type:'forge-native-files',prompt:'mandatory '+ 'x'.repeat(41467),model:'sonnet',effort:'medium'};
 const row={directory:path.join(root,'spool'),attempt:'attempt-data',dispatch:'dispatch-data',reservations:new Set(),sealed:{schema_version:1,dispatch_id:'dispatch-data',tool:'Agent',arguments:full,invocation_sha256:'2'.repeat(64),binding:{}},enrollment:{bootstrap:{pid:101,started:'1000'},liveSources:{fixture:'3'.repeat(64)}}};fs.mkdirSync(row.directory);
 const ref={schema_version:1,attempt_id:row.attempt,directory:row.directory,endpoint:path.join(row.directory,'channel.sock'),owner_identity_sha256:'4'.repeat(64),execution_contract_sha256:'5'.repeat(64),run_id:'run-data',claim_generation:'claim-data',begin_checksum:'6'.repeat(64),lease_generation:'lease-data',host_session_sha256:'7'.repeat(64),dispatch_id:row.dispatch,invocation_sha256:'2'.repeat(64),channel_identity_sha256:'8'.repeat(64),request_sha256:'9'.repeat(64)};
 const failACL=()=>{if(aclRefused)throw Object.assign(Error('TEST_ACL'),{code:'TEST_ACL'});};
 a.configure({reference:r=>{assert.strictEqual(r,row);return structuredClone(ref);},currentChannel:r=>{assert.strictEqual(r,row);},liveOS:()=>{protectCalls++;assert.fail('WIRE must only observe ACL, never protect populated directories/files');},livePair:p=>{assert.equal(p.length,2);failACL();},liveACL:failACL,api:name=>{if(name==='code-roots')return require('./forge-code-roots');assert.equal(name,'owner-transport-window');return{observed:()=>({sha256:windowSHA})};}});
 ref.endpoint=a.endpoint(row.directory);const sealedFile=path.join(row.directory,'sealed-invocation.json'),pointerFile=path.join(row.directory,'agent-input-pointer.json');put(sealedFile,row.sealed);put(path.join(row.directory,'attempt.json'),ref);
 try{
  const wire=a.issueAgentWire(row,full),raw={tool_name:'Agent',tool_use_id:'agent-data-id',tool_input:wire},who={parent:{pid:101,started:'1000'}};
  assert(wire.prompt.length<128);assert.equal(full.prompt.length,41477);assert.equal(protectCalls,0);assert.equal(hash(fs.readFileSync(sealedFile)),row.agentWire.pointer.sealed_sha256);
  const projection=a.clientAgentInput(ref,raw,who);assert.deepEqual(projection.effective_arguments,full);assert.notEqual(projection.raw_arguments_sha256,projection.effective_arguments_sha256);assert.deepEqual(a.checkedAgentProjection(row,'pre',raw,projection),projection);
  assert.equal(Object.hasOwn(wire,'run_in_background'),false,'a host-background-disabled seal carries no run_in_background (the host removes the parameter)');
  assert.throws(()=>a.clientAgentInput(ref,{...raw,tool_input:{...wire,run_in_background:'false'}},who),e=>e.code==='native-host-agent-input-arguments','a host-coerced string mode never matches the sealed wire');
  // Original client validator and relay, with filesystem pointer/seal bytes.
  // Stop at net.connect: this proves client ordering/retry, not server admission.
  {const vm=require('vm'),session='fixture-materialized-session',keyDir=path.join(root,'keys'),boundary=Error('DATA-connect-boundary');fs.mkdirSync(keyDir);put(path.join(keyDir,'ingress.key'),Buffer.alloc(32,9));let connections=0;
   const relay=vm.runInNewContext('('+a.relayCurrentHostHook.toString()+')',{Buffer,process:{execPath:process.execPath},path,LIMIT:copy.exports.LIMIT,LIVE_ID:'claude-agent-files-foreground-v1',LIVE_PHASES:['pre','post','subagent-start','subagent-stop','stop'],api:name=>{assert.equal(name,'owner-transport-window');return{observed:()=>({sha256:windowSHA,binding:{native_host_relay:{...ref,profile_id:'claude-agent-files-foreground-v1'}}})};},parse:b=>JSON.parse(Buffer.from(b).toString()),originalHook:()=>who,originalHookBinding:()=>({sessionId:session,pid:who.parent.pid,started:who.parent.started}),nativeDigest:value=>value===session?ref.host_session_sha256:require('./forge-code-roots').digest(value),endpoint:a.endpoint,physical:value=>value,clientAgentInput:a.clientAgentInput,liveKeyDirectory:()=>keyDir,livePair:()=>[{},{}],read:file=>fs.readFileSync(file),copyBuffer:b=>Buffer.from(b),net:{connect(value){assert.equal(value,ref.endpoint);connections++;throw boundary;}},fail:code=>{throw Object.assign(Error(code),{code});}});
   const snapshot=()=>fs.readdirSync(row.directory).sort().map(name=>({name,sha256:hash(fs.readFileSync(path.join(row.directory,name)))})),before=snapshot(),rawEvent={...raw,session_id:session};
   await assert.rejects(relay({owner:root,phase:'pre',capture:JSON.stringify({...rawEvent,tool_input:{...wire,run_in_background:'false'}}),hookSource:'DATA'}),error=>error.code==='native-host-agent-input-arguments');assert.equal(connections,0);assert.deepEqual(snapshot(),before);assert.equal(row.agentWire.tool_use_id,null);
   await assert.rejects(relay({owner:root,phase:'pre',capture:JSON.stringify(rawEvent),hookSource:'DATA'}),error=>error===boundary);assert.equal(connections,1,'exact unchanged wire reaches the original connect boundary after the original validator');assert.deepEqual(snapshot(),before);assert.equal(row.agentWire.tool_use_id,null);assert.equal(row.executionAdmitted,undefined);
  }
  {const legacy={...row.sealed,arguments:{...full,run_in_background:false}},bytes=fs.readFileSync(sealedFile);put(sealedFile,legacy);assert.throws(()=>a.clientAgentInput(ref,raw,who),e=>e.code==='native-host-agent-input-file-changed'||e.code==='native-host-agent-input-arguments');fs.writeFileSync(sealedFile,bytes);}
  const ack={exit_code:0,hook_output:{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow',permissionDecisionReason:'Native files profile admitted'}}};assert(Buffer.byteLength(JSON.stringify(ack))<2048);
  const output=a.materializedAgentReply(ack,projection,root,{sha256:windowSHA},ref,raw,who);assert.deepEqual(output.hook_output.hookSpecificOutput.updatedInput,full);assert(Buffer.byteLength(JSON.stringify(output.hook_output))>16384);assert.equal(a.agentInputOutputLimit(output),1048576);
  assert.throws(()=>copy.exports.agentInputOutputLimit(JSON.parse(JSON.stringify(output))));assert.throws(()=>copy.exports.agentInputOutputLimit({...output}));
  const goodPrompt=output.hook_output.hookSpecificOutput.updatedInput.prompt;output.hook_output.hookSpecificOutput.updatedInput.prompt+='changed';assert.throws(()=>a.agentInputOutputLimit(output));output.hook_output.hookSpecificOutput.updatedInput.prompt=goodPrompt;
  windowSHA='a'.repeat(64);assert.throws(()=>a.agentInputOutputLimit(output));windowSHA='1'.repeat(64);
  for(const patch of [{nonce:'b'.repeat(64)},{pointer_sha256:'c'.repeat(64)},{tool_use_id:'foreign-id'},{raw_arguments_sha256:'d'.repeat(64)},{effective_arguments:{...full,prompt:'foreign'}}])assert.throws(()=>a.checkedAgentProjection(row,'pre',raw,{...projection,...patch}));
  assert.throws(()=>a.checkedAgentProjection(row,'post',raw,projection));assert.throws(()=>a.checkedAgentProjection(row,'pre',raw,null));
  for(const key of ['request_sha256','claim_generation','begin_checksum','lease_generation','host_session_sha256','dispatch_id']){const old=ref[key];ref[key]=key.endsWith('sha256')||key==='begin_checksum'?'e'.repeat(64):'foreign';assert.throws(()=>a.checkedAgentProjection(row,'pre',raw,projection));ref[key]=old;}
  for(const patch of [{pid:102,started:'1000'},{pid:101,started:'2000'}])assert.throws(()=>a.clientAgentInput(ref,raw,{parent:patch}));
  const sources=row.enrollment.liveSources;row.enrollment.liveSources={foreign:'f'.repeat(64)};assert.throws(()=>a.checkedAgentProjection(row,'pre',raw,projection));row.enrollment.liveSources=sources;
  const pointerBytes=fs.readFileSync(pointerFile),sealedBytes=fs.readFileSync(sealedFile);fs.appendFileSync(pointerFile,' ');assert.throws(()=>a.checkedAgentProjection(row,'pre',raw,projection));fs.writeFileSync(pointerFile,pointerBytes);
  fs.appendFileSync(sealedFile,' ');assert.throws(()=>a.clientAgentInput(ref,raw,who));fs.writeFileSync(sealedFile,sealedBytes);
  fs.writeFileSync(sealedFile,Buffer.alloc(1048577));assert.throws(()=>a.clientAgentInput(ref,raw,who));fs.writeFileSync(sealedFile,sealedBytes);
  const linked=path.join(root,'linked-seal');fs.linkSync(sealedFile,linked);assert.throws(()=>a.clientAgentInput(ref,raw,who));fs.unlinkSync(linked);
  aclRefused=true;assert.throws(()=>a.clientAgentInput(ref,raw,who));aclRefused=false;
  row.agentWire.tool_use_id=raw.tool_use_id;assert.throws(()=>a.checkedAgentProjection(row,'pre',raw,projection));row.agentWire.tool_use_id=null;
  assert.equal(a.clientAgentInput(ref,{...raw,tool_input:full},who),null,'legacy full input remains unchanged');
  const prefixedFull={...full,prompt:'forge-native-agent-input:v1:legacy project-template prompt'};put(sealedFile,{...row.sealed,arguments:prefixedFull});assert.equal(a.clientAgentInput(ref,{...raw,tool_input:prefixedFull},who),null,'exact full legacy seal wins over prefix classification');assert.throws(()=>a.clientAgentInput(ref,{...raw,tool_input:{...prefixedFull,prompt:prefixedFull.prompt+'changed'}},who));fs.writeFileSync(sealedFile,sealedBytes);
  // Exact existing handoff validator: no authority is created by Read(taskfile)
  // or by an auto-background response with empty stdout.
  const prepared=Buffer.from('{"status":"pending-host"}\n'),post={hook_event_name:'PostToolUse',tool_name:'Bash',tool_use_id:'prepare-id',tool_response:{stdout:prepared.toString(),stderr:'',interrupted:false,isImage:false}};
  assert.equal(a.validateInitialPreparePost(post,prepared,hash(prepared)),'prepare-id');assert.throws(()=>a.validateInitialPreparePost({...post,tool_name:'Read'},prepared,hash(prepared)));assert.throws(()=>a.validateInitialPreparePost({...post,tool_response:{...post.tool_response,stdout:''}},prepared,hash(prepared)));
  const key=Buffer.alloc(32,7),auth={agent_input_sha256:digest(projection)},mac=a.macLive(key,auth);a.checkLiveMac(key,auth,mac.toString('hex'));assert.throws(()=>a.checkLiveMac(key,{agent_input_sha256:'0'.repeat(64)},mac.toString('hex')));
  assert.equal(copy.exports.LIMIT.header,2048);assert.equal(copy.exports.LIMIT.body,1048576);assert.equal(hash(fs.readFileSync(filename)),hash(source));
  console.log('PASS Agent materialization DATA: producer pointer/exact effective input/legacy/replay/bindings/file/ACL/bounds/handoff; no Native authority or I6');
 }finally{assert.equal(fs.readFileSync(path.join(root,'OWNED'),'utf8'),marker);assert.equal(path.dirname(root),fs.realpathSync.native(os.tmpdir()));assert(!fs.lstatSync(root).isSymbolicLink());fs.rmSync(root,{recursive:true,force:true});}
}

function channelACLTestData(){
 const Module=require('node:module'),filename=require.resolve('./forge-native-host-bridge'),raw=fs.readFileSync(filename,'utf8'),copy=new Module(filename+'#empty-channel-acl-data',module);copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 copy._compile(raw.replace(/^#![^\n]*(?:\n|$)/,'')+`
const TEST_ORIGINAL_OS=liveOS;
module.exports.__channelACL={liveOS,liveACL,writeFreshLiveFile,LIMIT,
setMutation(fn){liveOS=function(packet){const value=TEST_ORIGINAL_OS(packet);if(packet.action==="protect-file")fn(packet);return value;};},restoreOS(){liveOS=TEST_ORIGINAL_OS;},
testParentDrift(file,bytes,role,change){const savedACL=liveACL;liveACL=function(){change();return {owner:1,current_user:1,protected:true,rules:[{sid:1,kind:"Allow"}]};};try{return writeFreshLiveFile(file,bytes,role);}finally{liveACL=savedACL;}},order(root){
 const original={currentHost,contextFacts,rootList,createLiveKey,liveOS,liveACL},events=[],context={},witness={},protectedDirectories=new Set(),enrollment={context,live:true,fixture:{root}};
 try{currentHost=e=>{if(e!==enrollment)throw Error('TEST enrollment mismatch');};contextFacts=c=>{if(c!==context)throw Error('TEST context mismatch');return{};};rootList=()=>[require('path').join(root,'fixture-owner')];
 liveOS=p=>{if(p.action!=='protect'||!fs.lstatSync(p.file).isDirectory()||fs.readdirSync(p.file).length)throw Error('TEST protect requires empty directory');protectedDirectories.add(p.file);events.push('protect-empty');return{};};
 liveACL=(file,directory)=>{if(!directory||!protectedDirectories.has(file))throw Error('TEST private directory must already be protected');events.push('checked-private-directory');return{};};
 createLiveKey=row=>{if(!protectedDirectories.has(row.directory))throw Error('TEST file before protection');fs.writeFileSync(path.join(row.directory,'first-canonical-file'),'synthetic',{flag:'wx'});events.push('first-file');};
 hostWitnesses.set(witness,enrollment);const channel=createOwnedChannel(context,witness),row=channels.get(channel);return{events,directory:row.directory,files:fs.readdirSync(row.directory)};
 }finally{({currentHost,contextFacts,rootList,createLiveKey,liveOS,liveACL}=original);}
}};
`,filename);assert.equal(hash(fs.readFileSync(filename)),hash(raw));return copy.exports.__channelACL;
}
function assertEmptyChannelProtectionContract(){
 const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-channel-acl-'))),marker=crypto.randomBytes(16).toString('hex');put(path.join(root,'OWNED'),marker);
 try{
  const data=channelACLTestData(),ordered=data.order(root);
  assert.deepEqual(ordered.events,['protect-empty','checked-private-directory','first-file']);assert.deepEqual(ordered.files,['first-canonical-file']);
  if(process.platform==='win32'){
   // Actual unchanged PowerShell API, in a fresh owned private fixture only.
   const empty=path.join(root,'real-empty'),populated=path.join(root,'real-populated'),file=path.join(root,'real-file');fs.mkdirSync(empty);fs.mkdirSync(populated);put(path.join(populated,'leaf'),'fixture');put(file,'fixture');
   data.liveOS({action:'protect',file:empty});data.liveACL(empty,true);const inherited=path.join(empty,'sealed-invocation.json');data.writeFreshLiveFile(inherited,Buffer.from('fixture'),'sealed');data.liveACL(inherited);
   for(const target of [empty,populated,file])assert.throws(()=>data.liveOS({action:'protect',file:target}),error=>{assert.equal(error.code,'native-host-os-observation-refused');assert.equal(error.os_diagnostic.action,'protect');assert.equal(error.os_diagnostic.status,2);return true;});
   assert.equal(fs.readFileSync(inherited,'utf8'),'fixture');console.log('PASS actual Windows protect API: empty directory/private inherited leaf; populated directory/file refuse; no protect widening');
   // A parent launched from PowerShell 7 puts its Core-only Security module first
   // in PSModulePath; the 5.1 child must still resolve Get-Acl/Set-Acl.
   const shadow=path.join(root,'pwsh-modules'),shadowEmpty=path.join(root,'real-empty-shadowed'),oldModulePath=process.env.PSModulePath;
   put(path.join(shadow,'Microsoft.PowerShell.Security','Microsoft.PowerShell.Security.psd1'),"@{ModuleVersion='7.0.0.0';PowerShellVersion='7.0';CompatiblePSEditions=@('Core');GUID='a94c8c7e-9810-47c0-b8af-65089c13a35a';CmdletsToExport=@('Get-Acl','Set-Acl')}\n");fs.mkdirSync(shadowEmpty);
   try{process.env.PSModulePath=shadow+(oldModulePath?path.delimiter+oldModulePath:'');data.liveOS({action:'protect',file:shadowEmpty});data.liveACL(shadowEmpty,true);}
   finally{if(oldModulePath===undefined)delete process.env.PSModulePath;else process.env.PSModulePath=oldModulePath;}
   console.log('PASS actual Windows protect API with a PowerShell 7 PSModulePath parent: system modules pinned');
   // Same four-role/eleven-case owned FileSecurity fixture previously reviewed.
   {const api=data,lab=path.join(root,'fresh-private-leaves');fs.mkdirSync(lab);let passed=0;
   const ok=fn=>{fn();passed++;},refuse=fn=>assert.throws(fn),protectedDir=name=>{const dir=path.join(lab,name);fs.mkdirSync(dir);api.liveOS({action:'protect',file:dir});assert.equal(api.liveACL(dir,true).protected,true);return dir;};
 const parent=protectedDir('roles'),roles=[['ingress-key','ingress.key',32],['owner-locator','owner.json',8192],['sealed','sealed-invocation.json',api.LIMIT.body],['agent-input-pointer','agent-input-pointer.json',api.LIMIT.header]];
 for(const[role,name,length]of roles)ok(()=>{const file=path.join(parent,name),bytes=Buffer.alloc(length,65);api.writeFreshLiveFile(file,bytes,role);const stat=fs.statSync(file),acl=api.liveACL(file);assert(acl.protected&&acl.owner===acl.current_user&&acl.rules.length===1&&acl.rules.every(r=>r.sid===acl.current_user&&r.kind==='Allow'));assert(fs.readFileSync(file).equals(bytes));const beforeACL=JSON.stringify(acl);refuse(()=>api.writeFreshLiveFile(file,bytes,role));assert.equal(fs.statSync(file).ino,stat.ino);assert.equal(JSON.stringify(api.liveACL(file)),beforeACL);assert(fs.readFileSync(file).equals(bytes));});
 ok(()=>{const dir=path.join(lab,'unprotected');fs.mkdirSync(dir);refuse(()=>api.writeFreshLiveFile(path.join(dir,'owner.json'),Buffer.from('data'),'owner-locator'));assert(!fs.existsSync(path.join(dir,'owner.json')));});
 ok(()=>{refuse(()=>api.writeFreshLiveFile(path.join(parent,'wrong.json'),Buffer.from('x'),'owner-locator'));refuse(()=>api.writeFreshLiveFile(path.join(parent,'missing-role'),Buffer.from('x'),'unknown'));refuse(()=>api.writeFreshLiveFile(path.join(parent,'owner.json'),Buffer.alloc(8193),'owner-locator'));});
 ok(()=>{refuse(()=>api.liveOS({action:'protect',file:path.join(parent,'ingress.key')}));refuse(()=>api.liveOS({action:'protect',file:parent}));});
 ok(()=>{refuse(()=>api.liveOS({action:'protect-file',file:parent}));refuse(()=>api.liveOS({action:'protect-file',file:path.join(parent,'absent')}));const file=path.join(parent,'oversize');fs.writeFileSync(file,Buffer.alloc(api.LIMIT.body+1));refuse(()=>api.liveOS({action:'protect-file',file}));});
 ok(()=>{const file=path.join(parent,'ingress.key'),link=path.join(parent,'hardlink');fs.linkSync(file,link);try{refuse(()=>api.liveACL(file));refuse(()=>api.writeFreshLiveFile(file,Buffer.alloc(32),'ingress-key'));}finally{fs.unlinkSync(link);}});
 ok(()=>{const dir=protectedDir('mutation'),file=path.join(dir,'owner.json');api.setMutation(()=>fs.writeFileSync(file,Buffer.from('changed')));try{refuse(()=>api.writeFreshLiveFile(file,Buffer.from('original'),'owner-locator'));}finally{api.restoreOS();}});
 ok(()=>{
  const dir=path.join(lab,'parent-drift'),prior=dir+'-prior',file=path.join(dir,'owner.json');fs.mkdirSync(dir);
  const realOpen=fs.openSync,realStat=fs.statSync,originalInode=9007199254740992n,replacementInode=9007199254740993n;let opens=0,changed=false;
  assert.equal(Number(originalInode),Number(replacementInode));
  fs.statSync=function(...args){const stat=realStat.apply(this,args);if(path.resolve(String(args[0]))===path.resolve(dir)){const ino=changed?replacementInode:originalInode;stat.ino=args[1]?.bigint?ino:Number(ino);}return stat;};
  fs.openSync=function(...args){opens++;return realOpen.apply(this,args);};
  try{refuse(()=>api.testParentDrift(file,Buffer.from('DATA'),'owner-locator',()=>{fs.renameSync(dir,prior);fs.mkdirSync(dir);changed=true;}));assert.equal(opens,0);assert(!fs.existsSync(file));assert(!fs.existsSync(path.join(prior,'owner.json')));}
  finally{fs.openSync=realOpen;fs.statSync=realStat;}
 });

   assert.equal(passed,11);console.log(JSON.stringify({fresh_private_leaf_FileSecurity:true,cases:passed,roles:4,existing_never_repaired:true,parent_before_create:true,SDK:false,I6:false}));}

  }else console.log('SKIP actual Windows ACL probe on non-Windows; strict ordering DATA still checked');
 }finally{assert.equal(fs.readFileSync(path.join(root,'OWNED'),'utf8'),marker);assert.equal(path.dirname(root),fs.realpathSync.native(os.tmpdir()));assert(!fs.lstatSync(root).isSymbolicLink());fs.rmSync(root,{recursive:true,force:true});}
}
async function assertNativeOSFailureOwnerFixture(f,observationFile){
 const Module=require('node:module'),filename=require.resolve('./forge-native-host-bridge'),source=fs.readFileSync(filename,'utf8'),cached=require.cache[filename],copy=new Module(filename+'#canonical-failed-owner',module);copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 copy._compile(source.replace(/^#![^\n]*(?:\n|$)/,'')+'\nmodule.exports.__failedOwner={enrollHost,originalOwnerChannel,row:c=>channels.get(c),executeOwner,safeError};\n',filename);require.cache[filename]=copy;
 const requestApi=require('./forge-native-host-request'),profile=require('./forge-native-host-profile'),windows=require('./forge-owner-transport-window'),lease=require('./forge-unit-lease'),originalBind=profile.bindSealedInvocation,originalJoined=profile.assertJoined;
 const diagnostic={action:'protect',status:2,hresult:-2146233087,typed_error:'native-host-os-observation-refused',exception_type:'System.Management.Automation.RuntimeException',stderr_captured_bytes:0,stderr_captured_sha256:'d'.repeat(64)};let callbackCalls=0,joinedCalls=0;
 try{
  const context=requestApi.buildOwnerContext(f.input),host=copy.exports.__failedOwner.enrollHost(context,observationFile),channel=copy.exports.__failedOwner.originalOwnerChannel(context,host,'synthetic-owner-input'),row=copy.exports.__failedOwner.row(channel);
  row.profile=profile.enrollForegroundProfile(context,host);row.requestHandle=requestApi.buildExecutionRequest(context,channel);
  const leaseBefore=lease.readLease(lease.leaseFile(f.owner,'execute-task/T01')).record;assert(lease.validRecord(leaseBefore,'execute-task/T01'));
  profile.bindSealedInvocation=(...args)=>{originalBind(...args);callbackCalls++;throw Object.assign(Error('SECRET_SYNTHETIC_OS_MESSAGE'),{code:'native-host-os-observation-refused',os_diagnostic:{...diagnostic,packet:'SECRET_PACKET',path:'SECRET_PATH'}});};
  profile.assertJoined=(...args)=>{joinedCalls++;return originalJoined(...args);};
  await assert.rejects(()=>copy.exports.__failedOwner.executeOwner(row),error=>{
   assert.equal(error.code,'native-host-os-observation-refused');assert.equal(error.stage,'native-lifecycle');assert.deepEqual(error.os_diagnostic,diagnostic);
   assert.equal(error.owner_window.status,'held');assert.equal(error.owner_window.possible_native_writers,'unknown');assert.equal(error.owner_window.reason_code,'native-host-os-observation-refused');
   assert(!JSON.stringify(copy.exports.__failedOwner.safeError(error)).includes('SECRET_'));return true;
  });
  assert.equal(callbackCalls,1);assert.equal(joinedCalls,0,'failed action never enters assertJoined settlement');assert(windows.observed(f.owner),'canonical private owner window remains held');
  const leaseAfter=lease.readLease(lease.leaseFile(f.owner,'execute-task/T01')).record;assert(lease.validRecord(leaseAfter,'execute-task/T01'));assert.equal(leaseAfter.generation,leaseBefore.generation);
  assert.equal(profile.describeProfile(row.profile).joined,false);assert.equal(profile.describeProfile(row.profile).known_workers,0);assert.equal(row.ready,null);assert.equal(row.joined,null);
  const files=fs.readdirSync(row.directory).filter(name=>/^native-result\.invocation\.[a-f0-9]{64}\.json$/.test(name));assert.equal(files.length,1);const persisted=JSON.parse(fs.readFileSync(path.join(row.directory,files[0])));
  assert.equal(persisted.reason_code,'native-host-os-observation-refused');assert.deepEqual(persisted.diagnostic.os_diagnostic,diagnostic);assert.equal(persisted.lifecycle.possible_writer,true);assert.equal(persisted.lifecycle.stopped,'unknown');assert(!JSON.stringify(persisted).includes('SECRET_'));
  console.log(JSON.stringify({fixture_os_failure:true,primary_preserved:true,canonical_window_held:true,lease_generation_preserved:true,writer_stopped:'unknown',profile_joined:false,assertJoined_calls:0,Agent_calls:0,scope:'isolated fixture, not Original/I6'}));
 }finally{profile.bindSealedInvocation=originalBind;profile.assertJoined=originalJoined;if(cached)require.cache[filename]=cached;else delete require.cache[filename];}
}
async function assertChannelACLAndPrimaryFailure(){
 assertEmptyChannelProtectionContract();
 // Real child join stops only this fixture process. It is not an Agent join.
 const child=cp.spawnSync(process.execPath,[__filename,'--owner-os-failure-fixture'],{encoding:'utf8',windowsHide:true,maxBuffer:4*1024*1024});
 assert.equal(child.status,0,'isolated canonical owner failure fixture must join naturally');assert.equal(child.signal,null);assert.equal(child.stderr,'');
 const lines=child.stdout.split(/\r?\n/).filter(line=>line.startsWith('{"fixture_os_failure":')),proof=lines.map(line=>JSON.parse(line));assert.equal(proof.length,1);assert.equal(proof[0].canonical_window_held,true);assert.equal(proof[0].profile_joined,false);assert.equal(proof[0].Agent_calls,0);
 console.log('PASS canonical failed owner child JOIN0: primary OS detail retained, private window/lease held, stopped unknown, no fabricated joined writer');
}

function assertPendingPreparedOrderingData(){
 const Module=require('node:module'),filename=require.resolve('./forge-native-host-bridge'),source=fs.readFileSync(filename,'utf8'),copy=new Module(filename+'#pending-ready-DATA',module);copy.filename=filename;copy.paths=Module._nodeModulePaths(path.dirname(filename));
 copy._compile(source.replace(/^#![^\n]*(?:\n|$)/,'')+`
module.exports.__pendingReadyDATA=()=>{const events=[],sent=[],context={},row={context,attempt:'TEST-pending',profile:{},sealed:{},originalInvocation:{}};currentChannel=r=>{if(r!==row)throw Error('TEST row');events.push('current');};api=name=>{if(name!=='native-host-profile')throw Error('TEST api');return{subscribe(){events.push('subscribed');return()=>events.push('disposed');}};};checkpoint=(r,phase)=>{if(r!==row)throw Error('TEST row');events.push('checkpoint:'+phase);};tellParent=payload=>{events.push('published');sent.push(structuredClone(payload));};return{row,events,sent,adapter:lifecycleAdapter(row),stage:payload=>stageOriginalPrepared(row,payload)};};
`,filename);
 const make=copy.exports.__pendingReadyDATA,payload={kind:'prepared',status:'pending-host',arguments:{prompt:'TEST wire DATA'}},identity='a'.repeat(64);
 for(const live of [false,true]){const f=make();f.row.enrollment={live};f.stage(payload);assert.equal(f.sent.length,0);assert.equal(f.row.originalPreparedBytes,undefined);const handle=f.row.pendingHandle;assert.equal(f.adapter.acknowledge(handle),handle);const cleanup=f.adapter.subscribe(handle,()=>{},{identity});assert.equal(f.sent.length,0);assert(f.events.includes('subscribed'));f.adapter.subscriptionReady(handle,{identity});assert.deepEqual(f.sent,[payload]);assert(f.row.originalPreparedBytes.equals(Buffer.from(JSON.stringify(payload)+'\n')));assert(f.events.indexOf('subscribed')<f.events.indexOf('published'));assert.throws(()=>f.adapter.subscriptionReady(handle,{identity}),e=>e.code==='native-host-initial-prepare-output-changed');assert.throws(()=>f.stage(payload),e=>e.code==='native-host-initial-prepare-output-conflict');cleanup();}
 const missing=make();const cleanup=missing.adapter.subscribe(missing.row.pendingHandle,()=>{},{identity});assert.throws(()=>missing.adapter.subscriptionReady(missing.row.pendingHandle,{identity}),e=>e.code==='native-host-initial-prepare-output-changed');assert.equal(missing.sent.length,0);cleanup();
 const tamper=make();tamper.stage(payload);tamper.row.pendingOriginalPrepared.bytes[0]^=1;const tc=tamper.adapter.subscribe(tamper.row.pendingHandle,()=>{},{identity});assert.throws(()=>tamper.adapter.subscriptionReady(tamper.row.pendingHandle,{identity}),e=>e.code==='native-host-initial-prepare-output-changed');assert.equal(tamper.sent.length,0);tc();
 const foreign=make();foreign.stage(payload);const fc=foreign.adapter.subscribe(foreign.row.pendingHandle,()=>{},{identity});assert.throws(()=>foreign.adapter.subscriptionReady('foreign',{identity}),e=>e.code==='native-host-prepared-subscription-required');assert.throws(()=>foreign.adapter.subscriptionReady(foreign.row.pendingHandle,{identity:'b'.repeat(64)}),e=>e.code==='native-host-prepared-subscription-required');fc();assert.throws(()=>foreign.adapter.subscriptionReady(foreign.row.pendingHandle,{identity}),e=>e.code==='native-host-prepared-subscription-required');assert.equal(foreign.sent.length,0);
 console.log(JSON.stringify({pending_prepared_ordering_DATA:true,live_and_fixture_modes:true,publish_after_subscribe:true,missing_tampered_duplicate_disposed_foreign_refused:true,exact_bytes:true,SDK:false,I6:false}));
}
async function assertPreAckBindingAndWindowData(){
 assertPendingPreparedOrderingData();
 const vm=require('vm'),Module=require('module'),bridgeFile=require.resolve('./forge-native-host-bridge'),profileFile=require.resolve('./forge-native-host-profile'),nativeFile=require.resolve('./forge-native-execution'),bridgeText=fs.readFileSync(bridgeFile,'utf8'),profileText=fs.readFileSync(profileFile,'utf8'),nativeText=fs.readFileSync(nativeFile,'utf8');
 // Exact production witness validator; its WeakMap and assertCurrent callback
 // are explicit DATA fixtures, not a genuine owner/host admission capability.
 const start=nativeText.indexOf('function assertOriginalCallbackWitness('),end=nativeText.indexOf('\n}\n',start)+2;assert(start>=0&&end>start);const witnesses=new WeakMap(),rootsDATA={digest};const checkWitness=vm.compileFunction('return ('+nativeText.slice(start,end)+');',['originalCallbackWitnesses','roots'])(witnesses,rootsDATA);
 const request={dispatchId:'DATA-dispatch',route:{model_resolved:'DATA-model',effort:'medium'}},args={prompt:'DATA-effective',model:'sonnet',subagent_type:'forge-native-files'},invocation={ok:true,tool:'Agent',args,host_runtime:'claude',telemetry:{model_resolved:'DATA-model',effort_resolved:'medium'}},witness=Object.freeze({}),context={},handle={},requestHandle={};let witnessChecks=0,hostChecks=0;
 witnesses.set(witness,{facts:Object.freeze({request_sha256:digest(request),dispatch_id:request.dispatchId,arguments_sha256:digest(args),invocation_sha256:digest(invocation)}),liveRequest:request,arguments:args,invocation,assertCurrent:()=>{witnessChecks++;}});
 const profileCopy=new Module(profileFile+'#preack-binding-DATA',module);profileCopy.filename=profileFile;profileCopy.paths=Module._nodeModulePaths(path.dirname(profileFile));const originalRequire=profileCopy.require.bind(profileCopy);profileCopy.require=name=>name==='./forge-native-execution'?{assertOriginalCallbackWitness:checkWitness}:name==='./forge-code-roots'?rootsDATA:originalRequire(name);
 profileCopy._compile(profileText+`
module.exports.__preackBindingDATA=(data)=>{const state={live:true,protocol:'TEST-DATA',stamp:'TEST-state'},row={context:data.context,state,initial:state,invalid:null,sealed:null,capture:null,workers:new Map()};profiles.set(data.handle,row);hostState=()=>{data.hostCheck();return state;};requestApi=()=>({assertExecutionRequest:(handle,expected={})=>{if(handle!==data.requestHandle||expected.context!==undefined&&expected.context!==data.context)fail('TEST-request-handle');return structuredClone(data.request);}});invocationOptionsRow=()=>({});buildProfileInvocation=()=>data.invocation;return row;};
`,profileFile);
 const profile=profileCopy.exports,rowProfile=profile.__preackBindingDATA({handle,context,requestHandle,request,invocation,hostCheck:()=>{hostChecks++;}}),call={args,invocation};
 for(const bad of [{},JSON.parse(JSON.stringify(witness))])assert.throws(()=>profile.bindSealedInvocation(handle,requestHandle,bad,call),e=>e.code==='native-host-original-callback-required');
 assert.throws(()=>profile.bindSealedInvocation({},requestHandle,witness,call),e=>e.code==='native-host-profile-required');
 assert.throws(()=>profile.bindSealedInvocation(handle,requestHandle,witness,{...call,args:{...args,prompt:'changed'}}),e=>e.code==='native-host-original-callback-mismatch');
 assert.throws(()=>profile.bindSealedInvocation(handle,requestHandle,witness,{...call,invocation:{...invocation,tool:'foreign'}}),e=>e.code==='native-host-original-callback-mismatch');
 const oldDispatch=request.dispatchId;request.dispatchId='changed';assert.throws(()=>profile.bindSealedInvocation(handle,requestHandle,witness,call),e=>e.code==='native-host-original-callback-required');request.dispatchId=oldDispatch;
 witnessChecks=0;hostChecks=0;const bound=profile.bindSealedInvocation(handle,requestHandle,witness,call);assert.equal(witnessChecks,1);assert.equal(hostChecks,2);assert(Object.isFrozen(bound.original_callback_binding));assert.deepEqual(Object.keys(bound.original_callback_binding).sort(),['arguments_sha256','dispatch_id','invocation_sha256','request_sha256']);assert.equal(bound.original_callback_binding.arguments_sha256,digest(args));assert.equal(bound.original_callback_binding.invocation_sha256,digest(invocation));
 // Execute the exact Bridge callback body. The outer NativeExecution boundary
 // is unchanged and not executed here; its scope remains separately tested.
 const a=bridgeText.indexOf('invokeNative:async(args,invocation,observer,witness)=>{'),b=bridgeText.indexOf('\n      }});',a);assert(a>=0&&b>a);const body=bridgeText.slice(a+'invokeNative:async(args,invocation,observer,witness)=>{'.length,b),row={profile:handle,requestHandle,enrollment:{live:true},dispatch:request.dispatchId,directory:'TEST-private-channel',pendingHandle:'TEST-pending',attempt:'TEST-attempt'};let writes=0,staged=0,publishedLocator=0;
 const originalSealed=profile.assertSealedIntent;profile.assertSealedIntent=()=>{assert(rowProfile.sealed);return{};};const callback=vm.compileFunction('return async function(args,invocation,observer,witness){'+body+'};',['native','request','profile','row','sha','closed','fail','writeImmutable','path','json','writeReference','publishOwnerLocator','stageOriginalPrepared','reference','issueAgentWire','liveControlCommands'])( {assertOriginalCallbackWitness:()=>assert.fail('Bridge must not redundantly consume witness')},request,profile,row,value=>{assert.match(value,/^[a-f0-9]{64}$/);return value;},(value,keys)=>assert.deepEqual(Object.keys(value).sort(),keys.slice().sort()),code=>{throw Object.assign(Error(code),{code});},()=>{writes++;},path,value=>Buffer.from(JSON.stringify(value)),()=>{},()=>{publishedLocator++;},()=>{staged++;},()=>({}),()=>({}),()=>({}));
 witnessChecks=0;hostChecks=0;assert.equal(await callback(args,invocation,null,witness),'TEST-pending');assert.equal(witnessChecks,1);assert.equal(hostChecks,2);assert.equal(writes,1);assert.equal(staged,1,'one staged prepared payload, not stdout publication');assert.equal(publishedLocator,1);profile.assertSealedIntent=originalSealed;
 const bridgeCopy=new Module(bridgeFile+'#live-window-DATA',module);bridgeCopy.filename=bridgeFile;bridgeCopy.paths=Module._nodeModulePaths(path.dirname(bridgeFile));bridgeCopy._compile(bridgeText.replace(/^#![^\n]*(?:\n|$)/,'')+`
module.exports.__windowDATA=(facts,request,currentWindow,stats)=>{api=name=>name==='native-host-request'?{readExecutionRequest:()=>{stats.requests++;if(currentWindow.requestError)throw Object.assign(Error(currentWindow.requestError),{code:currentWindow.requestError});return structuredClone(request);}}:name==='owner-transport-window'?{observed:()=>currentWindow.value}:name==='code-roots'?{digest:facts.digest}:(()=>{throw Error('TEST module '+name);})();contextFacts=()=>{stats.contexts++;if(currentWindow.contextError)throw Object.assign(Error(currentWindow.contextError),{code:currentWindow.contextError});return{owner:'TEST-owner',actor:currentWindow.actor||{hostRuntime:'claude',sessionId:'TEST-session'}};};const row={directory:'TEST-channel',attempt:'TEST-attempt',dispatch:'TEST-dispatch',requestHandle:{},enrollment:{observation:{host_session:'TEST-session'}}};return{observe:()=>liveWindow(row),reference:()=>liveRelayReference(row),binding:()=>currentLiveBinding(row),oldBinding:()=>liveBinding(row,liveWindow(row))};};
`,bridgeFile);
 const currentRequest={prompt:'first'},currentWindow={value:null},stats={requests:0,contexts:0},windowAPI=bridgeCopy.exports.__windowDATA({digest},currentRequest,currentWindow,stats),relay=windowAPI.reference();currentWindow.value={binding:{dispatch_id:'TEST-dispatch',request_sha256:digest(currentRequest),host_session_sha256:digest('TEST-session'),native_host_relay:relay}};stats.requests=0;stats.contexts=0;windowAPI.observe();assert.equal(stats.requests,1);assert.equal(stats.contexts,1);currentRequest.prompt='second';assert.throws(()=>windowAPI.observe(),e=>e.code==='native-host-live-window-required');assert.equal(stats.requests,2);assert.equal(stats.contexts,2);const nextRelay=windowAPI.reference();currentWindow.value={binding:{...currentWindow.value.binding,request_sha256:digest(currentRequest),native_host_relay:nextRelay}};windowAPI.observe();assert.equal(stats.requests,4,'reference call and new observation are independently fresh');currentWindow.value.binding.dispatch_id='foreign';assert.throws(()=>windowAPI.observe(),e=>e.code==='native-host-live-window-required');

 // Phase-local binding projection: exact tuple and reduced reads, not admission.
 const resetCounts=()=>{stats.requests=0;stats.contexts=0;};
 const refreshWindow=()=>{currentWindow.value={sha256:'c'.repeat(64),binding:{dispatch_id:'TEST-dispatch',request_sha256:digest(currentRequest),host_session_sha256:digest('TEST-session'),native_host_relay:windowAPI.reference()}};};
 refreshWindow();resetCounts();const oldTuple=windowAPI.oldBinding();assert.deepEqual(stats,{requests:2,contexts:2});
 resetCounts();const firstTuple=windowAPI.binding();assert.deepEqual(stats,{requests:1,contexts:1});assert.deepEqual(firstTuple,oldTuple);assert.deepEqual(Object.keys(firstTuple).sort(),['attempt_id','actor_sha256','session_sha256','window_sha256','request_sha256','dispatch_id'].sort());
 assert.deepEqual(firstTuple,{attempt_id:'TEST-attempt',actor_sha256:digest({hostRuntime:'claude',sessionId:'TEST-session'}),session_sha256:digest('TEST-session'),window_sha256:'c'.repeat(64),request_sha256:digest(currentRequest),dispatch_id:'TEST-dispatch'});
 resetCounts();assert.deepEqual(windowAPI.binding(),firstTuple);assert.deepEqual(stats,{requests:1,contexts:1},'second call has its own full DATA request/context reads');
 await Promise.resolve();currentRequest.prompt='new-phase';refreshWindow();currentWindow.value.sha256='d'.repeat(64);resetCounts();const nextTuple=windowAPI.binding();assert.deepEqual(stats,{requests:1,contexts:1});assert.notDeepEqual(nextTuple,firstTuple,'post-wait phase does not borrow challenge observation');assert.equal(nextTuple.request_sha256,digest(currentRequest));assert.equal(nextTuple.window_sha256,'d'.repeat(64));
 currentWindow.actor={hostRuntime:'claude',sessionId:'changed-session'};resetCounts();const changedActor=windowAPI.binding();assert.notEqual(changedActor.actor_sha256,nextTuple.actor_sha256);assert.notEqual(changedActor.session_sha256,nextTuple.session_sha256);assert.deepEqual(stats,{requests:1,contexts:1});delete currentWindow.actor;
 const goodWindow=structuredClone(currentWindow.value);
 for(const change of [()=>{currentWindow.value=null;},()=>{currentWindow.value.binding.dispatch_id='foreign';},()=>{currentWindow.value.binding.request_sha256='e'.repeat(64);},()=>{currentWindow.value.binding.host_session_sha256='e'.repeat(64);},()=>{currentWindow.value.binding.native_host_relay.dispatch_id='foreign';}]){currentWindow.value=structuredClone(goodWindow);change();assert.throws(()=>windowAPI.binding(),e=>e.code==='native-host-live-window-required');}
 currentWindow.value=structuredClone(goodWindow);currentRequest.prompt='stale-current-window';assert.throws(()=>windowAPI.binding(),e=>e.code==='native-host-live-window-required');currentRequest.prompt='new-phase';
 // The real request layer owns actor/claim/source checks; this facade proves
 // their closed errors are propagated, never swallowed into binding success.
 for(const code of ['native-host-owner-authority-changed','native-host-request-source-changed','native-host-render-source-changed','native-host-request-changed']){currentWindow.requestError=code;resetCounts();assert.throws(()=>windowAPI.binding(),e=>e.code===code);assert.deepEqual(stats,{requests:1,contexts:1});}delete currentWindow.requestError;
 currentWindow.contextError='native-host-owner-authority-changed';resetCounts();assert.throws(()=>windowAPI.binding(),e=>e.code==='native-host-owner-authority-changed');assert.deepEqual(stats,{requests:0,contexts:1});delete currentWindow.contextError;
 resetCounts();assert.deepEqual(windowAPI.binding(),nextTuple);assert.deepEqual(stats,{requests:1,contexts:1});
 console.log(JSON.stringify({ipc_phase_binding_DATA:true,tuple_fields:6,old_context_and_request_reads:2,new_context_and_request_reads:1,fresh_second_call:true,fresh_after_await:true,changed_actor_binding:true,window_request_source_claim_refusals_propagated:true,real_OS_HMAC_IPC:false,timing_proof:false,SDK:false,I6:false}));
 console.log(JSON.stringify({preack_binding_DATA:true,profile_branded_witness_checks_per_bind:1,Bridge_redundant_checks:0,host_ENTRY_EXIT:2,binding_fields:4,foreign_clone_mutated_refused:true,liveWindow_requests_per_observation:1,second_call_fresh:true,actual_owner_snapshot_or_OS_HMAC:false,SDK:false,I6:false,qualification:'Exact production witness/Profile bind/Bridge callback/liveWindow bodies; request/host/WeakMap producer and writer APIs are explicit DATA facades. Outer NativeExecution and real owner authority are not claimed.'}));
}

async function assertOwnerLocatorHookPhases({schemaOnly=false,publisherOnly=false}={}){
 const Module=require('module'),saved={...process.env},base=fs.realpathSync.native(os.tmpdir()),lab=fs.realpathSync.native(fs.mkdtempSync(path.join(base,'forge-locator-phase-'))),marker=crypto.randomBytes(16).toString('hex');put(path.join(lab,'OWNED'),marker);let fixtureComplete=false;
 try{
  const owner=path.join(lab,'owner'),code=path.join(lab,'code'),foreign=path.join(lab,'foreign'),config=path.join(lab,'claude'),core=path.join(lab,'forge'),temp=path.join(lab,'tmp'),channel=path.join(lab,'channel');for(const d of [owner,code,foreign,config,core,temp,channel])fs.mkdirSync(d);
  for(const root of [owner,foreign]){fs.mkdirSync(path.join(root,'.gsd'));put(path.join(root,'.gsd','SCHEMA-VERSION'),'fixture');}
  Object.assign(process.env,{HOME:path.join(lab,'home'),USERPROFILE:path.join(lab,'home'),CLAUDE_CONFIG_DIR:config,FORGE_HOME:core,TMP:temp,TEMP:temp,TMPDIR:temp});fs.mkdirSync(process.env.HOME);for(const k of Object.keys(process.env))if(k.startsWith('FORGE_NATIVE_HOST_')||k.startsWith('FORGE_CLAUDE_OWNER_'))delete process.env[k];
  const git=args=>{const r=cp.spawnSync('git',args,{cwd:code,windowsHide:true,encoding:'utf8',maxBuffer:1024*1024});assert.equal(r.status,0,'private fixture Git command');};git(['init','--quiet']);git(['config','user.email','fixture@example.invalid']);git(['config','user.name','Locator fixture']);put(path.join(code,'claimed.txt'),'fixture');put(path.join(code,'unclaimed.txt'),'fixture');git(['add','.']);git(['commit','--quiet','-m','fixture']);
  const runs=require('./forge-runs'),claims=require('./forge-write-claim'),roots=require('./forge-code-roots'),session='fixture-locator-session',contract=roots.singleContract(owner,code);runs.add(owner,{id:'M001',kind:'milestone',active:true,host_runtime:'claude',session_id:session});let claim=claims.recordClaim(owner,'M001',{schema_version:2,source:'manual',unit:'M001',execution_contract:contract,paths:[{root_id:'primary',path:'claimed.txt'}]});
  // No run.execution_contract is manufactured: production must read the claim.
  assert.equal(runs.get(owner,'M001').execution_contract,undefined);assert.equal(require('./forge-workspace').resolveOwner(code,{stopAt:os.homedir()}),null,'fixture CodeDir must have no project ancestor');
  const hookFile=path.join(config,'forge-hook.js'),renderer=require('./forge-claude-renderer');put(hookFile,renderer.addOriginHeader(fs.readFileSync(path.join(__dirname,'forge-hook.js'),'utf8'),{source_id:'hooks'},'scripts/forge-hook.js'));fs.mkdirSync(path.join(config,'session-env'));fs.mkdirSync(path.join(core,'scripts'));
  for(const name of ['forge-home.js','forge-runs.js','forge-filelock.js','forge-workspace.js','forge-owner-transport-window.js','forge-native-host-bridge.js'])put(path.join(core,'scripts',name),'module.exports=require('+JSON.stringify(path.join(__dirname,name))+');\n');
  const bridgeFile=require.resolve('./forge-native-host-bridge'),bridgeSource=fs.readFileSync(bridgeFile,'utf8'),copy=new Module(bridgeFile+'#locator-publisher-DATA',module);copy.filename=bridgeFile;copy.paths=Module._nodeModulePaths(path.dirname(bridgeFile));copy._compile(bridgeSource.replace(/^#![^\n]*(?:\n|$)/,'')+`
const TEST_POSIX_LOCATOR_PROTECTED=new Set();
module.exports.__locatorPublishDATA=(facts)=>{const old={currentChannel,contextFacts,liveWindow,liveOS,liveACL},context={},row={context,enrollment:{live:true,observation:{host_session:facts.actor.sessionId}},sealed:{},originalInvocation:{}};
let aclFacts=null;try{currentChannel=v=>{if(v!==row)throw Error('TEST row');};contextFacts=v=>{if(v!==context)throw Error('TEST context');return facts;};liveWindow=()=>({});liveOS=p=>{const value=old.liveOS(p);if(p.action==='acl'){const leaf=ownerLocatorFile(facts.actor.sessionId),kind=p.file===leaf?'locator-leaf':p.file===path.dirname(leaf)?'locator-directory':'unknown',rules=Array.isArray(value.rules)?value.rules:null;aclFacts={kind,owner_matches_current_user:value.owner===value.current_user,owner_is_string:typeof value.owner==='string',current_user_is_string:typeof value.current_user==='string',protected:value.protected===true,rules_array:!!rules,rule_count:rules&&rules.length<=1024?rules.length:null,all_rules_current_user:!!rules&&rules.every(rule=>plain(rule)&&rule.sid===value.current_user),all_rules_allow:!!rules&&rules.every(rule=>plain(rule)&&rule.kind==='Allow')};}return value;};if(process.platform!=='win32'){
 const leaf=ownerLocatorFile(facts.actor.sessionId),directory=path.dirname(leaf),acl=file=>{if(file!==directory&&file!==leaf)throw Error('TEST locator ACL path');const st=fs.lstatSync(file);physical(file,st.isDirectory());if(!st.isDirectory()&&(!st.isFile()||st.nlink!==1))throw Error('TEST locator regular leaf');return{owner:'TEST-POSIX-SID',current_user:'TEST-POSIX-SID',protected:TEST_POSIX_LOCATOR_PROTECTED.has(file),rules:[{sid:'TEST-POSIX-SID',kind:'Allow'}],TEST_ONLY_POSIX_ACL_FACADE:true};};
 liveOS=p=>{
  if(p.action==='protect'){if(p.file!==directory||!fs.lstatSync(p.file).isDirectory()||fs.readdirSync(p.file).length)throw Error('TEST empty locator directory');physical(p.file,true);fs.chmodSync(p.file,0o700);TEST_POSIX_LOCATOR_PROTECTED.add(p.file);return{};}
  if(p.action==='protect-file'){if(p.file!==leaf)throw Error('TEST locator protect-file path');const st=fs.lstatSync(p.file);physical(p.file);if(!st.isFile()||st.nlink!==1||st.size<1||st.size>8192)throw Error('TEST locator protect-file bound');fs.chmodSync(p.file,0o600);TEST_POSIX_LOCATOR_PROTECTED.add(p.file);return acl(p.file);}
  if(p.action==='acl')return acl(p.file);
  if(p.action==='pair'){if(Object.keys(p).sort().join(',')!=='action,items'||!Array.isArray(p.items)||p.items.length!==2||p.items[0].file!==directory||p.items[1].file!==leaf)throw Error('TEST locator pair');return{kind:'native-host-os-pair-v1',items:p.items.map((item,index)=>{if(Object.keys(item).sort().join(',')!=='action,file'||item.action!=='acl')throw Error('TEST locator pair item');return{index,action:'acl',subject:item.file,value:acl(item.file)};})};}
  throw Error('TEST locator OS action');
 };
 // Keep production liveACL/livePair validators; only OS facts are TEST DATA.
}publishOwnerLocator(row);return ownerLocatorFile(facts.actor.sessionId);}catch(error){if(error?.code==='native-host-key-acl')console.error(JSON.stringify({kind:'locator-fixture-acl-refused',phase:'publish',acl:aclFacts}));throw error;}finally{({currentChannel,contextFacts,liveWindow,liveOS,liveACL}=old);}};
`,bridgeFile);
  const facts={owner,actor:{hostRuntime:'claude',sessionId:session},execution_contract:contract},locator=copy.exports.__locatorPublishDATA(facts),originalLocator=fs.readFileSync(locator);assert.equal(copy.exports.__locatorPublishDATA(facts),locator,'same-session same-owner DATA is immutable and reusable');assert.throws(()=>copy.exports.__locatorPublishDATA({...facts,owner:foreign}),e=>e.code==='native-host-owner-locator-conflict');if(publisherOnly){fixtureComplete=true;console.log('PASS owner locator publisher: physical immutable DATA; platform ACL/facade boundary qualified; no phase loop');return;}
  const controlFile=path.join(lab,'control.json'),ledger=path.join(lab,'relay-ledger.jsonl'),state={owner,code,foreign,session,channel,active:true,foreignActive:false,badACL:false};const saveState=()=>put(controlFile,state);saveState();
  const preload=path.join(lab,'phase-preload.cjs');put(preload,`'use strict';
const fs=require('fs'),path=require('path'),Module=require('module'),bridgeFile=${JSON.stringify(bridgeFile)},controlFile=${JSON.stringify(controlFile)},ledger=${JSON.stringify(ledger)},hookFile=${JSON.stringify(hookFile)},profileFile=${JSON.stringify(require.resolve('./forge-native-host-profile'))};
const readState=()=>JSON.parse(fs.readFileSync(controlFile)),rawSource=fs.readFileSync(bridgeFile,'utf8'),copy=new Module(bridgeFile+'#actual-entrypoint-routing-DATA',module);copy.filename=bridgeFile;copy.paths=Module._nodeModulePaths(path.dirname(bridgeFile));
copy._compile(rawSource.replace(/^#![^\\n]*(?:\\n|$)/,'')+\`
const fixtureControl=path.resolve(${JSON.stringify(controlFile.replace(/\\/g,'/'))}),ledger=path.resolve(${JSON.stringify(ledger.replace(/\\/g,'/'))}),hookFile=path.resolve(${JSON.stringify(hookFile.replace(/\\/g,'/'))}),profileFile=path.resolve(${JSON.stringify(require.resolve('./forge-native-host-profile').replace(/\\/g,'/'))}),readState=()=>JSON.parse(fs.readFileSync(fixtureControl));
const fixtureActualAPI=api,fixturePair=livePair;let fixtureRaw,fixturePhase,fixtureOwner,fixtureWindowReads=0;
const fixtureBoundary=Object.freeze({TEST_ONLY:'existing OS/HMAC relay boundary, not admission'});
api=name=>name==='owner-transport-window'?{observed(owner){const s=readState(),which=owner===s.owner&&s.active?s.session:owner===s.foreign&&s.foreignActive?'other-session':null;if(!which)return null;fixtureOwner=owner;fixtureWindowReads++;return{sha256:hash(owner+(s.driftWindow&&fixtureWindowReads>1?'changed':'')),binding:{kind:'unit-execution',coordination:'native-host-profile-v1',task_id:'M001',host_runtime:'claude',host_session_sha256:nativeDigest(which),native_host_relay:{protocol_version:1,kind:'native-host-live-relay',directory:s.channel,endpoint:endpoint(s.channel),attempt_id:'locator-fixture',dispatch_id:'native-locator-fixture',request_sha256:'b'.repeat(64),host_session_sha256:nativeDigest(which),profile_id:LIVE_ID}}};}}:fixtureActualAPI(name);
livePair=items=>{if(readState().badACL)fail('native-host-key-acl');if(process.platform==='win32')return fixturePair(items);for(const item of items)physical(item.file,item.directory===true);return items.map(()=>({TEST_ONLY_POSIX_ACL:true}));};
originalHook=(phase,source)=>{const s=readState();if(source!==hookFile||process.mainModule?.filename!==hookFile)fail('fixture-hook-entry-required');const parent={pid:process.ppid,started:'12345',exe:process.execPath,sid:'TEST-OS-FACADE',command_line:'"'+process.execPath+'" --session-id '+s.session};return{p:{pid:process.pid,ppid:process.ppid,started:'12346',sid:parent.sid},parent,hook:hookFile,hook_sha256:hash(fs.readFileSync(hookFile)),bridge_sha256:hash(fs.readFileSync(__filename)),exe_sha256:'a'.repeat(64),exe_version:'2.1.322'};};
clientAgentInput=()=>null; // Existing materialization guards are covered separately; no Agent admission here.
liveKeyDirectory=()=>{throw fixtureBoundary;};
const fixtureRelay=module.exports.relayCurrentHostHook;
module.exports.relayCurrentHostHook=async input=>{fixtureRaw=JSON.parse(input.capture);fixturePhase=input.phase;try{return await fixtureRelay(input);}catch(error){if(error!==fixtureBoundary)throw error;const s=readState();if(['Read','Write'].includes(fixtureRaw.tool_name)){const P=require('module'),text=fs.readFileSync(profileFile,'utf8'),p=new P(profileFile+'#live-path-DATA',module);p.filename=profileFile;p.paths=P._nodeModulePaths(path.dirname(profileFile));p._compile(text+'\\\\nmodule.exports.__pathDATA=(facts,request,input,write)=>{requestApi=()=>({assertOwnerContext:()=>facts});return liveToolPath({context:{},request},input,write);};\\\\n',profileFile);const run=fixtureActualAPI('runs').get(s.owner,'M001'),claim=fixtureActualAPI('write-claim').readClaim(run);p.exports.__pathDATA({owner:s.owner,writes:claim.paths},{execution_contract:claim.execution_contract},fixtureRaw.tool_input,fixtureRaw.tool_name==='Write');}
fs.appendFileSync(ledger,JSON.stringify({phase:fixturePhase,owner:fixtureOwner,cwd:fixtureRaw.cwd,session_id:fixtureRaw.session_id,tool:fixtureRaw.tool_name||null,capture_sha256:hash(Buffer.from(input.capture)),boundary:'actual relay routing/ref/session guards before OS/HMAC; explicit DATA facade'})+'\\\\n');return{exit_code:0,hook_output:{hookSpecificOutput:{hookEventName:fixtureRaw.hook_event_name,additionalContext:'TEST routing boundary only; not Native admission/I6'}}};}};
\`,bridgeFile);
const originalLoad=Module._load;Module._load=function(request,parent,isMain){if(request===bridgeFile)return copy.exports;return Reflect.apply(originalLoad,this,arguments);};
`);
  const names={pre:'PreToolUse',post:'PostToolUse','subagent-start':'SubagentStart','subagent-stop':'SubagentStop',stop:'Stop'},baseRaw=(phase,cwd,tool=null)=>({session_id:session,cwd,hook_event_name:names[phase],...(tool?{tool_name:tool,tool_input:tool==='Agent'?{prompt:'forge-native-agent-input:v1:'+'a'.repeat(64)}:tool==='Bash'?{command:'echo fixture'}:{file_path:path.join(code,'claimed.txt'),...(tool==='Write'?{content:'updated fixture'}:{})},tool_use_id:'fixture-'+phase+'-'+tool}:{agent_id:'fixture-worker',agent_type:'forge-native-files'})});
  const fire=(phase,cwd,tool=null,change={},expect=0)=>{const raw={...baseRaw(phase,cwd,tool),...change},r=cp.spawnSync(process.execPath,['--require',preload,hookFile,'native-live',phase],{cwd,env:process.env,input:JSON.stringify(raw),encoding:'utf8',windowsHide:true,maxBuffer:65536});if(r.status!==expect){const reason=String(r.stderr||'').trim().split(/\r?\n/).find(v=>/^[a-z0-9-]{1,100}$/.test(v))||'unknown';console.error(JSON.stringify({kind:'locator-fixture-call-refused',phase,tool:tool||null,cwd_kind:cwd===owner?'owner':cwd===code?'declared':'foreign',status:r.status,expected:expect,signal:r.signal,spawn_code:r.error?.code||null,closed_reason:reason,stderr_sha256:hash(r.stderr||'')}));}assert.equal(r.status,expect,'rendered Hook '+phase+'/'+(tool||'event')+' stderrSHA '+hash(r.stderr||''));assert.equal(r.signal,null);if(expect===0)assert.equal(r.stderr,'');return r;};
  const sequence=schemaOnly?[['post','Bash'],['pre','Agent']]:[['post','Bash'],['pre','Agent'],['subagent-start',null],['pre','Read'],['post','Read'],['pre','Write'],['post','Write'],['subagent-stop',null],['post','Agent'],['stop',null]];
  for(const cwd of [owner,code])for(const[phase,tool]of sequence)fire(phase,cwd,tool);const rows=fs.readFileSync(ledger,'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows.length,sequence.length*2);assert(rows.every(r=>r.owner===owner&&r.session_id===session));assert(sequence.every(([phase,tool])=>rows.filter(r=>r.phase===phase&&r.tool===tool).length===2));
  if(schemaOnly){const held=claims.readClaim(runs.get(owner,'M001')),primary=held.execution_contract.code_roots.find(v=>v.id===held.execution_contract.primary_root_id);assert.equal(fs.realpathSync.native(held.code_dir),fs.realpathSync.native(primary.path));assert.equal(runs.get(owner,'M001').code_dir,undefined);runs.update(owner,'M001',{code_dir:null});fire('pre',code,'Agent');for(const code_dir of [foreign,0,'']){runs.update(owner,'M001',{code_dir});fire('pre',code,'Agent',{},2);}runs.update(owner,'M001',{code_dir:code});runs.update(owner,'M001',{write_claim:{...held,code_dir:foreign}});try{fire('pre',code,'Agent',{},2);}finally{runs.update(owner,'M001',{write_claim:held});}fire('pre',foreign,'Read',{},2);fire('pre',code,'Write',{tool_input:{file_path:path.join(code,'unclaimed.txt'),content:'must refuse'}},2);fixtureComplete=true;console.log(JSON.stringify({M_shape_no_run_code_dir:true,nullable_run_code_dir:true,claim_primary_real:true,positive_phases:4,present_invalid_foreign_or_claim_mismatch_refused:true,actual_HMAC_or_OS_host_admission:false,SDK:false,I6:false}));return;}const deniedBefore=fs.readFileSync(ledger).length;fire('pre',code,'Write',{tool_input:{file_path:path.join(code,'unclaimed.txt'),content:'must refuse'}},2);fire('pre',code,'Read',{tool_input:{file_path:path.join(owner,'.gsd','SCHEMA-VERSION')}},2);fire('pre',foreign,'Read',{},2);fire('pre',code,'Agent',{session_id:'foreign-session'},2);
  for(const bytes of [Buffer.from('{"schema_version":1}'),Buffer.from(JSON.stringify({...JSON.parse(originalLocator),session_id:'foreign-session'})),Buffer.alloc(8193,120)]){fs.writeFileSync(locator,bytes);fire('pre',code,'Agent',{},2);fs.writeFileSync(locator,originalLocator);}
  const hardlink=path.join(lab,'locator-hardlink');fs.linkSync(locator,hardlink);try{fire('pre',code,'Agent',{},2);}finally{fs.unlinkSync(hardlink);}state.badACL=true;saveState();fire('pre',code,'Agent',{},2);state.badACL=false;saveState();
  runs.add(owner,{id:'M002',kind:'milestone',active:true,host_runtime:'claude',session_id:session,code_dir:code});fire('pre',code,'Agent',{},2);runs.update(owner,'M002',{active:false});runs.update(owner,'M001',{code_dir:foreign});fire('pre',code,'Agent',{},2);runs.update(owner,'M001',{code_dir:code});state.driftWindow=true;saveState();fire('pre',code,'Agent',{},2);state.driftWindow=false;saveState();const released=claims.releaseClaim(owner,'M001',{at:Date.now(),mechanism:'manual',evidence:{fixture:true}},{expect:claim});assert(released.ok);fire('pre',code,'Agent',{},2);claim=claims.recordClaim(owner,'M001',{schema_version:2,source:'manual',unit:'M001',execution_contract:contract,paths:[{root_id:'primary',path:'claimed.txt'}]});
  state.active=false;saveState();const quiet=fire('pre',code,'Read');assert.deepEqual(JSON.parse(quiet.stdout),{});fire('pre',code,'Agent',{},2);state.foreignActive=true;saveState();fire('pre',foreign,'Read',{},2);state.foreignActive=false;state.active=true;saveState();assert.equal(fs.readFileSync(ledger).length,deniedBefore,'all rejected/inactive cases never reach relay boundary');
  const backup=path.join(lab,'locator-backup.json');fs.renameSync(locator,backup);try{const quietNoLocator=fire('pre',code,'Read');assert.deepEqual(JSON.parse(quietNoLocator.stdout),{});fire('pre',code,'Agent',{},2);}finally{fs.renameSync(backup,locator);}
  fixtureComplete=true;console.log(JSON.stringify({owner_locator_rendered_hook:true,positive_phases:20,owner_and_declared_CodeDir:true,current_unique_run_and_claim:true,unsafe_foreign_stale_unclaimed_refused:true,valid_inactive_and_no_locator_ordinary_noop:true,actual_HMAC_or_OS_host_admission:false,SDK:false,I6:false,qualification:'Actual rendered Hook process and original relay routing/ref/session path; final OS/HMAC boundary explicitly facaded, current claim/path APIs real; unchanged authentication/materialization evidence reused separately.'}));
 }finally{for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);assert.equal(fs.realpathSync.native(lab),lab);assert.equal(path.dirname(lab),base);assert.equal(fs.readFileSync(path.join(lab,'OWNED'),'utf8'),marker);if(fixtureComplete)fs.rmSync(lab,{recursive:true,force:true});else console.error(JSON.stringify({kind:'locator-fixture-retained',directory:lab,owned_marker_verified:true}));}
}

function fixtureManifestBound(bridgeFile,input,observationFile,limit){
 const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
 assert.deepEqual(process.argv.slice(1),[bridgeFile,'owner','--input',input,'--host-observation',observationFile]);
 const fixture=path.dirname(input);
 assert.equal(path.dirname(observationFile),fixture);
 const marker=JSON.parse(fs.readFileSync(path.join(fixture,'FIXTURE-ORIGIN.json'),'utf8'));
 assert.equal(marker.kind,'forge-native463-isolated-fixture');assert.equal(marker.root,fixture);
 const original=Module._extensions['.js'];
 Module._extensions['.js']=function(module,filename){
  if(filename!==bridgeFile)return original(module,filename);
  Module._extensions['.js']=original;
  const source=fs.readFileSync(filename,'utf8'),selector="function spoolBound(role) { if(role==='native-snapshot')return LIMIT.snapshot;";
  assert.equal(source.split(selector).length,2);
  module._compile(source.replace(selector,`${selector} if(role==='native-manifest')return ${limit};`),filename);
 };
}

async function assertOversizeManifestOwnerExit(f,input,observationFile,preload){
 const execution=require('./forge-task-execution'),lease=require('./forge-unit-lease'),windows=require('./forge-owner-transport-window');
 const controller=require('./forge-unit-controller'),runs=require('./forge-runs');
 const leaseFile=lease.leaseFile(f.owner,'execute-task/T01'),before=lease.readLease(leaseFile).record;
 const beginSHA=controller.recordChecksum(controller.lookupRecord(f.owner,'transaction',f.key));
 const claimSHA=digest(runs.get(f.owner,f.milestone).write_claim);
 const roots=[f.owner,...f.contract.code_roots.map(row=>row.path)];
 for(const root of roots){
  const directory=path.join(root,'.gsd','fixture-census','a'.repeat(35),'b'.repeat(35),'c'.repeat(35));
  fs.mkdirSync(directory,{recursive:true});
  for(let index=0;index<80;index++)fs.writeFileSync(path.join(directory,'fixture-'+String(index).padStart(5,'0')+'.txt'),'fixture\n',{flag:'wx'});
 }
 const protectedSnapshots=roots.map(root=>execution.protectedSnapshot(root));
 const bytes=protectedSnapshots.map(snapshot=>Buffer.byteLength(JSON.stringify(snapshot)));
 const limit=32768;
 assert(bytes.reduce((total,next)=>total+next,0)>limit&&bytes.every(size=>size<limit));
 const bridgeFile=require.resolve('./forge-native-host-bridge');
 const manifestPreload=path.join(path.dirname(input),'manifest-bound-preload.cjs');
 put(manifestPreload,`(${fixtureManifestBound.toString()})(${[bridgeFile,input,observationFile,limit].map(value=>JSON.stringify(value)).join(',')});\n`);
 const env={...process.env};
 for(const key of Object.keys(env))if(['NODE_OPTIONS','NODE_PATH'].includes(key.toUpperCase()))delete env[key];
 console.log(JSON.stringify({fixture:'owner-manifest-limit',phase:'fork',roots:bytes.length,protected_bytes:bytes,manifest_limit:limit}));
 const stderrFile=path.join(path.dirname(input),'manifest-owner-stderr');
 const stderr=fs.openSync(stderrFile,'wx',0o600);
 let proc;
 try{
  proc=cp.fork(bridgeFile,['owner','--input',input,'--host-observation',observationFile],
   {execArgv:['--require',preload,'--require',manifestPreload],env,stdio:['ignore','ignore',stderr,'ipc'],windowsHide:true});
 }finally{fs.closeSync(stderr);}
 let refusal=null,prepared=false;
 proc.on('message',message=>{
  if(message?.kind==='prepared'){prepared=true;proc.kill();}
  if(message?.kind==='refused'){
   refusal=message;
   console.log(JSON.stringify({fixture:'owner-manifest-limit',phase:'refused',code:refusal.error?.code,status:refusal.error?.owner_window?.status??'unverified'}));
   if(refusal.error?.owner_window?.status!=='closed')proc.kill();
   else if(proc.connected)proc.disconnect();
  }
 });
 let deadline;
 const result=await new Promise((resolve,reject)=>{
  proc.once('error',reject);
  proc.once('exit',(code,signal)=>resolve({code,signal}));
  deadline=setTimeout(()=>{proc.kill();reject(Object.assign(new Error('fixture owner exit deadline'),{code:'fixture-owner-exit-deadline'}));},240000);
 }).finally(()=>clearTimeout(deadline));
 const code=refusal?.error?.code||'no-refusal';
 assert.deepEqual(result,{code:0,signal:null},code);
 assert.equal(fs.statSync(stderrFile).size,0);assert.equal(prepared,false);
 assert.equal(code,'native-host-spool-bound');
 assert.equal(refusal.error.provider_called,false);
 assert.equal(refusal.error.spool_diagnostic.role,'native-manifest');
 assert.equal(refusal.error.spool_diagnostic.bound,limit);
 assert(refusal.error.spool_diagnostic.bytes>limit);
 assert.equal(refusal.error.owner_window.status,'closed');
 assert.equal(refusal.error.owner_window.possible_native_writers,0);
 assert.match(refusal.error.owner_window.reference,/^native-manifest-size-refused:pre-seal:[a-f0-9]{64}$/);
 assert.equal(windows.observed(f.owner),null);
 const after=lease.readLease(leaseFile).record;
 assert.equal(after.generation,before.generation);
 assert.equal(after.owner_token,before.owner_token);
 assert.equal(after.request_id,before.request_id);
 assert.equal(controller.recordChecksum(controller.lookupRecord(f.owner,'transaction',f.key)),beginSHA);
 assert.equal(digest(runs.get(f.owner,f.milestone).write_claim),claimSHA);
 const leaseRelative=path.relative(f.owner,leaseFile).split(path.sep).join('/');
 protectedSnapshots[0][leaseRelative]=hash(fs.readFileSync(leaseFile));
 for(let index=0;index<roots.length;index++)execution.assertProtected(roots[index],protectedSnapshots[index]);
 const names=fs.readdirSync(refusal.directory);
 assert(!names.some(name=>['sealed-invocation.json','agent-input-pointer.json','native-result'].includes(name)||name.startsWith('native-result.manifest')||name.startsWith('native-result.receipt')));
 const checkpoints=names.filter(name=>/^checkpoint-/.test(name)).sort();
 const final=JSON.parse(fs.readFileSync(path.join(refusal.directory,checkpoints.at(-1))));
 assert.equal(final.phase,'failed');assert.deepEqual(final.details.owner_window,refusal.error.owner_window);
 console.log('PASS original owner process exited after bounded manifest refusal and verified pre-seal coordination release; disposable fixture only');
}

async function main({partialPublication=false,manifestOnly=false,osFailureOnly=false,unsealedFailure=false}={}){
 if(!osFailureOnly){
  if(!partialPublication&&!manifestOnly)await assertManifestSpoolBounds();
  await assertOwnerLocatorHookPhases();
  await assertAgentMaterializationData();
  await assertSynchronousPreludeWiring();await assertPreAckBindingAndWindowData();
  await assertLiveControlSenderReferenceData();
  await assertLiveIPCTimeoutDiagnostics();
  assertBridgeCohortSelectors();
  await assertChannelACLAndPrimaryFailure();
 }
  // Unix socket paths have a small OS byte limit. Keep the entirely owned
  // fixture parent short even when the CI worker's TMPDIR is deeply nested.
  const old={...process.env},tempParent=process.platform==='win32'?os.tmpdir():fs.realpathSync.native('/tmp');
  const privateTmp=fs.realpathSync.native(fs.mkdtempSync(path.join(tempParent,process.platform==='win32'?'forge-native463-test-':'fn-')));
  let f=null,ownerReference=null,hostClose=null,manifestOwnerExitVerified=false;
  try{
    // Stabilize the private temporary parent BEFORE creating the fixture root.
    process.env.TMP=privateTmp;process.env.TEMP=privateTmp;if(process.platform!=='win32')process.env.TMPDIR=privateTmp;
    const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-native463-fixture-')));
    assert.equal(fs.realpathSync.native(path.dirname(root)),fs.realpathSync.native(os.tmpdir()),'fixture parent equals the current private temporary directory');
    if(process.platform!=='win32')assert(Buffer.byteLength(path.join(root,'channels','forge-native-XXXXXX','owner.sock'))<=103,'fixture Unix socket endpoint must fit the macOS/Linux pathname limit');
    // All homes, account stub and Forge source material are private BEFORE any Forge import.
    for(const [k,rel]of Object.entries({HOME:'home',USERPROFILE:'home',CODEX_HOME:'home/codex',CLAUDE_CONFIG_DIR:'home/claude',FORGE_HOME:'forge',APPDATA:'home/appdata'})){
      process.env[k]=path.join(root,rel);fs.mkdirSync(process.env[k],{recursive:true});}
    for(const key of Object.keys(process.env))if(key.startsWith('FORGE_NATIVE_HOST_'))delete process.env[key];
    process.env.FORGE_CLAUDE_OWNER_SESSION_ID='fixture-native463';process.env.FORGE_CLAUDE_OWNER_SOURCE='claude-sessionstart-env-v1';
    const source=path.resolve(__dirname,'..');for(const dir of ['shared','schemas'])fs.cpSync(path.join(source,dir),path.join(process.env.FORGE_HOME,dir),{recursive:true});
    put(path.join(process.env.FORGE_HOME,'forge-agent-prefs.jsonc'),'{}');
    const preload=path.join(root,'private-account-preload.cjs');
    const gitObserverSource='('+fixtureGitFailureObserver.toString()+')('+[root,source,privateTmp].map(value=>JSON.stringify(value)).join(',')+');\n';
    put(preload,"'use strict';\n"+gitObserverSource+"const a=require("+JSON.stringify(path.join(__dirname,'forge-accounts.js'))+");\na.resolveLaunch=()=>({name:'native463-isolated-fixture',token:'fixture-token-not-a-real-credential'});\n");
    if(partialPublication){
      // Fault the ORIGINAL publisher only after its actual full materialization.
      // No native callback/result/approval is injected, and the fixture retains
      // the genuine ready pointer from before publication acknowledgement.
      fs.appendFileSync(preload,"\nconst side=require("+JSON.stringify(path.join(__dirname,'forge-unit-sidecar.js'))+");\nconst originalMaterialize=side.materialize;let faultOnce=true;side.materialize=(...args)=>{const result=originalMaterialize(...args);if(faultOnce){faultOnce=false;throw Object.assign(new Error('fixture-publication-ack-lost'),{code:'fixture-publication-ack-lost'});}return result;};\n");
      fs.appendFileSync(preload,"const replayAssert=require('node:assert/strict'),replayFs=require('node:fs'),replayWindows=require(REPLAY_WINDOWS),replayActivity=require(REPLAY_ACTIVITY);\nconst replayOutside=new (require('node:async_hooks').AsyncResource)('fixture-replay-outside-native-scope');\nconst originalNativeActivity=replayActivity.withNativeExecutionActivity;\nreplayActivity.withNativeExecutionActivity=(request,profile,action)=>originalNativeActivity(request,profile,runtime=>{\n  const replayBridge=require(REPLAY_BRIDGE),originalReplay=replayBridge.runOriginalReplayPublication;\n  replayBridge.runOriginalReplayPublication=(operation,actualRuntime,actualRequest)=>{\n    const refused=error=>error.code==='native-host-replay-operation-required';\n    replayAssert.throws(()=>replayOutside.runInAsyncScope(()=>originalReplay(operation,actualRuntime,actualRequest)),refused,'outside scope cannot consume genuine operation');\n    replayAssert.throws(()=>originalReplay({},actualRuntime,actualRequest),refused,'foreign operation refused');\n    replayAssert.equal(actualRuntime,runtime);replayAssert.equal(replayActivity.currentScope(),runtime);\n    replayAssert.equal(replayWindows.assertMutationAllowed(runtime.owner),true,'genuine replay runs in original held owner window');\n    const result=originalReplay(operation,actualRuntime,actualRequest);replayAssert(result&&!result.then);\n    replayAssert.throws(()=>originalReplay(operation,actualRuntime,actualRequest),refused,'operation is one-use');\n    replayFs.writeFileSync(REPLAY_LEDGER,JSON.stringify({checks:5,original_runtime:true,synchronous:true}));return result;\n  };return action(runtime);\n});".replaceAll('REPLAY_WINDOWS',JSON.stringify(path.join(__dirname,'forge-owner-transport-window.js'))).replaceAll('REPLAY_ACTIVITY',JSON.stringify(path.join(__dirname,'forge-protected-owner-activity.js'))).replaceAll('REPLAY_BRIDGE',JSON.stringify(path.join(__dirname,'forge-native-host-bridge.js'))).replaceAll('REPLAY_LEDGER',JSON.stringify(path.join(root,'replay-window-checks.json')))+'\n');
    }
    process.env.NODE_OPTIONS='--require '+JSON.stringify(preload);
    // Parent and every CLI/retained owner child observe failed Git status before the same account stub.
    require(preload);
    const bridge=require('./forge-native-host-bridge');
    assert.throws(()=>bridge.collectOriginalHookBootstrap({hookSource:path.join(__dirname,'forge-hook.js')}),e=>e.code==='native-host-original-hook-required','a test/import is not original SessionStart Hook main');
    assert.throws(()=>bridge.assertLiveRelayReference({}, {}, {}),e=>e.code==='native-host-live-channel-required');
    assert.throws(()=>bridge.assertLiveControlCommand({}, {}, 'node arbitrary.js'),e=>e.code==='native-host-live-channel-required');
    for(const [name,args]of [['assertOwnedChannel',[{},{}]],['assertNativeAdmission',[{},{}]],
      ['assertHostObservation',[{},{}]],['assertIngressCapability',[{},{}]],['assertObservation',[{},{}]],['assertCandidate',[{},{}]],['assertOriginalPreparePost',[{}, {}, 'not an authority']]])
      assert.throws(()=>bridge[name](...args),e=>/^native-host-/.test(e.code),'plain JSON cannot forge '+name);
    const marker={schema_version:1,kind:'forge-native463-isolated-fixture',root};put(path.join(root,'FIXTURE-ORIGIN.json'),marker);
    f=require('./forge-native-host-request.test').createOwnerFixture({root,mode:partialPublication||unsealedFailure?'step':'auto'});
    if(!partialPublication&&!unsealedFailure)fs.unlinkSync(f.planFile.replace('-PLAN.md','-PLAN-GATE.md')); // Full tests real auto producer; partial retains approved step path.
    const requestApi=require('./forge-native-host-request'),isolationApi=require('./forge-isolation'),primary=f.contract.code_roots.find(row=>row.id===f.contract.primary_root_id),primaryBranch=isolationApi.gitCurrentBranch(primary.path);
    assert.equal(typeof primaryBranch,'string');assert(primaryBranch);
    const branchContext=requestApi.buildOwnerContext(f.input),renderIsolation=requestApi.assertOwnerContext(branchContext).render_isolation;
    assert.deepEqual(renderIsolation,{mode:'worktree',primary_root_id:primary.id,code_dir:primary.path,branch:primaryBranch},'render binding comes from actual primary checkout, not a fabricated run branch');
    const renamed='native463-observed-branch-'+crypto.randomUUID();
    const renameBranch=branch=>{const child=cp.spawnSync('git',['-C',primary.path,'branch','-m',branch],{encoding:'utf8',windowsHide:true});assert.equal(child.status,0,'private fixture branch rename must complete');};
    let branchMoved=false;try{renameBranch(renamed);branchMoved=true;assert.equal(isolationApi.gitCurrentBranch(primary.path),renamed);assert.throws(()=>requestApi.assertOwnerContext(branchContext),error=>error.code==='native-host-owner-authority-changed','a moved physical branch cannot alias the captured request context');}
    finally{if(branchMoved)renameBranch(primaryBranch);}
    assert.equal(isolationApi.gitCurrentBranch(primary.path),primaryBranch);assert.deepEqual(requestApi.assertOwnerContext(branchContext).render_isolation,renderIsolation,'restoration is actual fixture Git state, not a renewed authority flag');
    const input=path.join(root,'owner-input.json');put(input,f.input);
    const agentFile=path.join(root,'forge-executor.md');put(agentFile,'---\nname: forge-executor\nmodel: claude-sonnet-5-5\neffort: high\n---\nFixture executor only.\n');
    const schema={type:'object',properties:{prompt:{type:'string'},subagent_type:{type:'string'},model:{enum:['sonnet']},effort:{enum:['high']},run_in_background:{type:'boolean',default:false}},required:['prompt','subagent_type','model']};
    const schemaFile=path.join(root,'agent-tool-schema.json');put(schemaFile,schema);
    const config={schema_version:1,profile_id:'forge-native463-fixture-foreground-v1',fixture_root:root,
      fixture_marker_sha256:hash(fs.readFileSync(path.join(root,'FIXTURE-ORIGIN.json'))),relay_protocol:'forge-native463-fixture-foreground-v1'};
    const configFile=path.join(root,'host-configuration.json');put(configFile,config);
    const effortFile=path.join(root,'effort.json');put(effortFile,{transport:'agent-argument',value:'high'});
    const observation={schema_version:1,profile_id:config.profile_id,host_session:'fixture-native463',
      host_binary:{physical_path:fs.realpathSync.native(process.execPath),sha256:hash(fs.readFileSync(process.execPath)),observed_version:process.version},
      active_tool:{name:'Agent',schema_sha256:digest(schema),schema,observation_reference:schemaFile},
      mode_support:{requested_mode:'foreground',effective_configuration_sha256:hash(fs.readFileSync(configFile)),observation_reference:configFile},
      effort_observation:{transport:'agent-argument',value:'high',source_fingerprint:hash(fs.readFileSync(effortFile)),observation_reference:effortFile},
      agent_definition:{agent_type:'forge-executor',physical_path:agentFile,sha256:hash(fs.readFileSync(agentFile))},provenance:'fixture-origin'};
    const observationFile=path.join(root,'host-observation.json');put(observationFile,observation);
    if(unsealedFailure){await assertOversizeManifestOwnerExit(f,input,observationFile,preload);manifestOwnerExitVerified=true;return;}
    if(osFailureOnly){await assertNativeOSFailureOwnerFixture(f,observationFile);return;}
    if(manifestOnly){await assertAutoManifestStart(f,observationFile);return;}
    const ownerDigest=()=>{const rows=[];function walk(dir){for(const name of fs.readdirSync(dir).sort()){const file=path.join(dir,name),st=fs.lstatSync(file);assert(!st.isSymbolicLink());if(st.isDirectory())walk(file);else rows.push([path.relative(f.owner,file),hash(fs.readFileSync(file))]);}}walk(f.owner);return digest(rows);};
    // DATA-only reviewed version hint; this budget lookup grants no original host authority.
    const beforeBudget=ownerDigest(),budget=await cli('prepare-budget',['--input',input],{env:{...process.env,FORGE_NATIVE_HOST_EXE_VERSION:'2.1.322',BASH_DEFAULT_TIMEOUT_MS:'240_000',BASH_MAX_TIMEOUT_MS:'120000'}});
    assert.equal(budget.value.kind,'native-host-prepare-budget');assert.equal(budget.value.prepare_timeout_ms,240000);assert.equal(budget.value.profile_cap_ms,1800000);assert.equal(budget.value.admission,false);assert.equal(ownerDigest(),beforeBudget,'budget lookup creates no run/claim/BEGIN/publication/spool or owner metadata');
    const malformedBudget=await cli('prepare-budget',['--input',input],{expect:1,env:{...process.env,FORGE_NATIVE_HOST_EXE_VERSION:'2.1.322',BASH_MAX_TIMEOUT_MS:'unknown'}});assert.equal(JSON.parse(malformedBudget.stderr.toString().trim()).code,'native-host-prepare-bash-timeout-invalid');assert.equal(ownerDigest(),beforeBudget);
    // No genuine SessionStart OS bootstrap exists in this isolated fixture.
    const noBootstrap=await cli('prepare',['--input',input],{expect:1});
    assert.equal(JSON.parse(noBootstrap.stderr.toString().trim()).code,'native-host-original-bootstrap-required');
    // Brand forgery and legacy BEGIN refusal are exercised through production CLI, not injected callbacks.
    const legacy=require('./forge-native-host-request.test').createOwnerFixture({root,legacy:true});
    const legacyInput=path.join(root,'legacy-input.json');put(legacyInput,legacy.input);
    const refused=await cli('prepare',['--input',legacyInput,'--host-observation',observationFile],{expect:1});
    assert.match(refused.stderr.toString(),/native-host-workflow-binding-unavailable/);legacy.cleanup();
    const realUnknown=path.join(root,'unknown-real-host.json');put(realUnknown,{...observation,profile_id:'claude-agent-foreground-v1',provenance:'observed-host'});
    const unsupported=await cli('prepare',['--input',input,'--host-observation',realUnknown],{expect:1});
    assert.match(unsupported.stderr.toString(),/native-host-foreground-join-schema-unknown/,'version/schema JSON cannot assert real Claude join support');
    const prepared=await cli('prepare',['--input',input,'--host-observation',observationFile]);ownerReference=prepared.value;
    assert.equal(prepared.value.kind,'prepared');assert.equal(prepared.value.reference.invocation_sha256.length,64);
    const ref=prepared.value.reference,sealed=JSON.parse(fs.readFileSync(prepared.value.arguments_file,'utf8'));
    assert(sealed.arguments.prompt.includes('\nISOLATION: worktree\nBRANCH: '+primaryBranch+'\nCODE_DIR: '+primary.path+'\n'),'actual sealed prompt carries the observed primary worktree branch');

    // Actual providerless CLI stdout is checked against the ORIGINAL owner
    // callback's immutable checkpoint before starting the fixture Agent.
    const initialCheckpoints=fs.readdirSync(ref.directory).filter(n=>/^checkpoint-\d{2}\.json$/.test(n)).map(n=>JSON.parse(fs.readFileSync(path.join(ref.directory,n),'utf8'))),originalPrepared=initialCheckpoints.find(r=>r.phase==='awaiting_host');assert(originalPrepared);assert.equal(prepared.stdout.length,originalPrepared.details.prepared_stdout_bytes);assert.equal(hash(prepared.stdout),originalPrepared.details.prepared_stdout_sha256);
    const postData={hook_event_name:'PostToolUse',tool_name:'Bash',tool_use_id:'fixture-data-original-prepare',tool_response:{stdout:prepared.stdout.toString('utf8'),stderr:'',interrupted:false,isImage:false}},normalizers=readonlyBridgeData();assert.equal(normalizers.validateInitialPreparePost(postData,prepared.stdout,originalPrepared.details.prepared_stdout_sha256),'fixture-data-original-prepare');
    // Synthetic Bash DATA negatives, never a forged genuine factory witness.

    const observedOptional=structuredClone(postData);observedOptional.tool_response.stdout=observedOptional.tool_response.stdout.slice(0,-1);observedOptional.tool_response.noOutputExpected=false;assert.equal(normalizers.validateInitialPreparePost(observedOptional,prepared.stdout,originalPrepared.details.prepared_stdout_sha256),'fixture-data-original-prepare');const wrongOptional=structuredClone(observedOptional);wrongOptional.tool_response.noOutputExpected='false';assert.throws(()=>normalizers.validateInitialPreparePost(wrongOptional,prepared.stdout,originalPrepared.details.prepared_stdout_sha256),e=>e.code==='native-host-original-prepare-post-schema');const unknownResponse=structuredClone(observedOptional);unknownResponse.tool_response.unobserved=true;assert.throws(()=>normalizers.validateInitialPreparePost(unknownResponse,prepared.stdout,originalPrepared.details.prepared_stdout_sha256),e=>e.code==='native-host-original-prepare-post-schema');

    const failedSecond=structuredClone(postData);failedSecond.tool_response.stdout='';failedSecond.tool_response.stderr='native-host-owner-refused';assert.throws(()=>normalizers.validateInitialPreparePost(failedSecond,prepared.stdout,originalPrepared.details.prepared_stdout_sha256),e=>e.code==='native-host-original-prepare-output-mismatch');
    const interrupted=structuredClone(postData);interrupted.tool_response.interrupted=true;assert.throws(()=>normalizers.validateInitialPreparePost(interrupted,prepared.stdout,originalPrepared.details.prepared_stdout_sha256),e=>e.code==='native-host-original-prepare-post-incomplete');
    const truncated=structuredClone(postData);truncated.tool_response.stdout=truncated.tool_response.stdout.slice(0,-64);assert.throws(()=>normalizers.validateInitialPreparePost(truncated,prepared.stdout,originalPrepared.details.prepared_stdout_sha256),e=>e.code==='native-host-original-prepare-output-mismatch');
    const foreign=structuredClone(postData),foreignPayload=structuredClone(prepared.value);foreignPayload.reference.attempt_id='different-prepare';foreign.tool_response.stdout=JSON.stringify(foreignPayload)+'\n';assert.throws(()=>normalizers.validateInitialPreparePost(foreign,prepared.stdout,originalPrepared.details.prepared_stdout_sha256),e=>e.code==='native-host-original-prepare-output-mismatch');

    const initialMarker=fs.readFileSync(path.join(f.base,'S01-PLAN.md'));
    const noCapturedReturn=await cli('accept',['--attempt',prepared.value.reference_file],{expect:1});
    assert.equal(JSON.parse(noCapturedReturn.stderr.toString().trim()).code,'native-host-live-capture-not-ready','data-only accept cannot manufacture a retained live return');
    assert.equal((await cli('status',['--attempt',prepared.value.reference_file])).value.ready,false);
    assert.equal(sealed.invocation_sha256,sealed.binding.invocation_sha256,'original callback witness owns native invocation digest');
    // The endpoint is live and still awaiting a host; this reaches real binding validation.
    const foreignFile=path.join(root,'foreign-attempt.json');put(foreignFile,{...ref,attempt_id:'foreign'});
    const hold=holdAdmission(ref);await hold.admitted;
    try{
      const bad=await cli('status',['--attempt',foreignFile],{expect:1});
      assert.equal(JSON.parse(bad.stderr.toString().trim()).code,'native-host-header-binding');
      const busy=await cli('status',['--attempt',prepared.value.reference_file],{expect:1});
      assert.equal(JSON.parse(busy.stderr.toString().trim()).code,'native-host-ingress-busy','rejected socket cannot release another socket admission');
    }finally{hold.socket.end();await hold.closed;}
    assert.equal((await cli('status',['--attempt',prepared.value.reference_file])).value.ready,false);
    const unframed=path.join(root,'unframed-candidate.json');put(unframed,{status:'done',joined:true,provider_called:true});
    const invalidCandidate=await cli('accept',['--attempt',prepared.value.reference_file,'--candidate',unframed],{expect:1});
    assert.match(invalidCandidate.stderr.toString(),/native-host-candidate-contract/);
    assert.equal((await cli('status',['--attempt',prepared.value.reference_file])).value.ready,false);
    const capturedPrompt=sealed.arguments.prompt;assert(capturedPrompt.includes('File-only captured-original-tool-return:')&&capturedPrompt.includes('ORIGINAL Agent tool response')&&capturedPrompt.includes('the owner runs plan checks after the original tool return.'),'genuine original CLI sealed prompt uses captured return and owner checks');
    assert(!capturedPrompt.includes('Write the response only to this validated TEMP result path:'),'genuine captured worker is never ordered to Write the external spool');
    assert.equal(sealed.tool,'Agent');assert.equal(sealed.arguments.model,'sonnet');assert.equal(sealed.arguments.effort,'high');
    assert.equal(Object.hasOwn(sealed.arguments,'run_in_background'),false,'genuine prepare seals no run_in_background (absent from the 2.1.333 Agent schema)');assert.equal(sealed.arguments.subagent_type,'forge-executor');
    const saved=JSON.parse(fs.readFileSync(path.join(ref.directory,'native-result.manifest.json'),'utf8')),request=saved.request;
    assertLiveDataRegressions(ref,request);
    assert.equal(request.scope,'milestone');assert.equal(request.unitType,'execute-task');assert.equal(request.workflowId,f.workflow);
    assert.equal(request.route.worker_mode,'native');assert.equal(request.route.host_runtime,'claude');assert.equal(request.route.model_resolved,'claude-sonnet-5-5');
    assert.equal(request.route.effort,'high');assert.equal(request.gates.security,'not-applicable');assert(!Object.hasOwn(request,'securityFile'));
    assert.equal(request.execution_contract.code_roots.length,2);assert(saved.inputs.some(r=>r.file===f.planFile));
    assert(saved.inputs.some(r=>r.file===request.contextFile));assert(saved.inputs.every(r=>r.file!==undefined));
    const side=require('./forge-unit-sidecar'),locations=side.locations(request),inventory=require('./forge-delivery').inventoryPlan(fs.readFileSync(f.planFile,'utf8'),f.planFile,locations.rules[locations.delivery.input].unit);
    const result={status:'done',summary:'Private CLI fixture completed both roots.',files_changed:f.contract.code_roots.map(r=>r.id+'::same.txt'),
      must_haves_status:inventory.criteria.map(c=>({kind:c.origin,index:c.index,item:c.text,note:'Observed by real verification.',status:'met',
        root_id:c.origin==='artifact'?require('./forge-code-roots').resolvePath(f.contract,c.artifact_path).root_id:'',
        evidence:c.origin==='artifact'?[]:f.contract.code_roots.map(r=>({root_id:r.id,check:'node check.cjs',stdout_line:'PASS native463 claimed root content'}))}))};
    const raw='---GSD-WORKER-RESULT---\nstatus: done\nresult_json: '+JSON.stringify(result)+'\n---END-RESULT---\n';
    assert(require('./forge-worker-result').parseJsonEnvelope(raw).ok);
    const jobFile=path.join(root,'fixture-job.json'),job={root,partial_publication:partialPublication,job_file:jobFile,attempt_file:prepared.value.reference_file,reference:ref,code_roots:f.contract.code_roots,raw_result:raw};put(jobFile,job);
    const host=await start(__filename,['--fixture-host',jobFile]).closed;hostClose=host;assert.equal(host.code,0,'fixture host CLI chain; stderr SHA '+hash(host.stderr));assert(host.closed);
    if(partialPublication){
      let pending;
      for(let i=0;i<200;i++){
        pending=(await cli('status',['--attempt',prepared.value.reference_file])).value;
        if(pending.phase==='publication_pending'&&pending.error?.code==='fixture-publication-ack-lost')break;
        assert.notEqual(pending.phase,'failed');await new Promise(resolve=>setTimeout(resolve,50));
      }
      assert.equal(pending.phase,'publication_pending');assert.equal(pending.error?.code,'fixture-publication-ack-lost');assert.equal(pending.ready,false);
      const markerFile=path.join(f.base,'S01-PLAN.md'),after=fs.readFileSync(markerFile);
      assert(after.toString('utf8').includes('[x]'),'real publisher wrote PLAN before acknowledgement failed');
      const checkpoints=fs.readdirSync(ref.directory).filter(n=>/^checkpoint-\d{2}\.json$/.test(n)).sort().map(n=>JSON.parse(fs.readFileSync(path.join(ref.directory,n),'utf8')));
      const readyPointer=checkpoints.findLast(row=>row.phase==='publication_pending'&&row.details?.receipt).details.receipt;
      const record=JSON.parse(fs.readFileSync(readyPointer.file)),marker=record.artifacts.find(a=>path.resolve(f.owner,a.path)===markerFile);
      assert(marker);const before=initialMarker;
      assert.equal(hash(before),marker.before,'fixture exact original marker preimage');
      const foreign=path.join(f.owner,'.gsd','native-pending-foreign.txt');let createdForeign=false;
      try{
        fs.writeFileSync(foreign,'foreign',{flag:'wx'});createdForeign=true;
        const refusal=await cli('status',['--attempt',prepared.value.reference_file],{expect:1});
        assert.equal(JSON.parse(refusal.stderr.toString().trim()).code,'native-host-publication-owner-changed');
      }finally{if(createdForeign)fs.unlinkSync(foreign);}
      try{
        assert.equal(after.length,before.length,'genuine checkbox publication preserves the retained byte bound');
        const sameSizeForeign=Buffer.from(before);sameSizeForeign[0]^=1;
        assert.equal(sameSizeForeign.length,Math.max(before.length,after.length));
        assert.notEqual(hash(sameSizeForeign),hash(before));assert.notEqual(hash(sameSizeForeign),hash(after));
        fs.writeFileSync(markerFile,sameSizeForeign);
        const changed=await cli('status',['--attempt',prepared.value.reference_file],{expect:1});
        assert.equal(JSON.parse(changed.stderr.toString().trim()).code,'native-publication-artifact-changed','in-bound third-state bytes reach the artifact guard');
        fs.writeFileSync(markerFile,after);
        fs.appendFileSync(markerFile,'third state');
        assert(fs.statSync(markerFile).size>Math.max(before.length,after.length),'original appended state exceeds the exact retained read bound');
        const refusal=await cli('status',['--attempt',prepared.value.reference_file],{expect:1});
        assert.equal(JSON.parse(refusal.stderr.toString().trim()).code,'native-publication-read-source_too_large');
        fs.writeFileSync(markerFile,before);
        assert.equal((await cli('status',['--attempt',prepared.value.reference_file])).value.ready,false,'exact BEFORE with other artifacts AFTER remains only pending');
      }finally{fs.writeFileSync(markerFile,after);}
      await cli('replay',['--attempt',prepared.value.reference_file]);
    }
    const ready=await waitReady(prepared.value.reference_file);
    if(partialPublication)assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'replay-window-checks.json'),'utf8')),{checks:5,original_runtime:true,synchronous:true});
    assert.equal(ready.ready,true);assert.notEqual(ready.historical,true);assert.equal(ready.completion_receipt.kind,'native-host-ready');assert.equal(ready.completion_receipt.origin,'fixture-origin');assert.equal(ready.completion_receipt.request_sha256,require('./forge-code-roots').digest(request));assert.equal(ready.completion_receipt.activity,'settled');assert.equal(ready.completion_receipt.readback,'verified');if(!partialPublication){const cut=JSON.parse(fs.readFileSync(path.join(root,'ack-observer-cut.json'),'utf8'));assert.equal(cut.ready_received,false);assert.equal(cut.socket_close_observed,true);}
    for(const r of f.contract.code_roots)assert.equal(fs.readFileSync(path.join(r.path,'same.txt'),'utf8'),'after\n');
    const checkpoints=fs.readdirSync(ref.directory).filter(n=>/^checkpoint-\d{2}\.json$/.test(n)).sort().map(n=>JSON.parse(fs.readFileSync(path.join(ref.directory,n),'utf8')));
    const final=checkpoints.at(-1);assert.equal(final.phase,'ready');assert.equal(final.details.kind,partialPublication?'replay-ready':'execution-ready');
    const retainedReady=checkpoints.findLast(r=>r.phase==='publication_pending'&&r.details?.receipt);assert(retainedReady);
    const receiptBytes=fs.readFileSync(retainedReady.details.receipt.file);assert.equal(hash(receiptBytes),retainedReady.details.receipt.sha256);
    const receipt=JSON.parse(receiptBytes);
    assert.equal(receipt.phase,'ready');assert.equal(receipt.dispatch_id,ref.dispatch_id);assert.equal(ready.completion_receipt.receipt_sha256,retainedReady.details.receipt.sha256);assert.equal(ready.completion_receipt.manifest_sha256,hash(fs.readFileSync(path.join(ref.directory,'native-result.manifest.json'))));
    const recovery=require('./forge-attempt-recovery'),roots=require('./forge-code-roots');
    assert.equal(receipt.recovery_identity_sha256,roots.digest(recovery.requestIdentity(recovery.canonicalRequest(request))),'native producer insertion order, not sorted protocol hash');
    assert(receipt.artifacts.length>0);for(const a of receipt.artifacts)assert.equal(fs.readFileSync(path.join(f.owner,a.path),'utf8'),a.content);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,'host-process-closed-writer.json'))).provider_called,'unknown');
    console.log('PASS native bridge CLI fixture: genuine BEGIN/request, captured return, all known fixture writers closed, actual verification and publication; provider unknown');
  }finally{
    // The prepare CLI relinquishes its child handle. Endpoint disappearance is not
    // that child's close event. Retain the lab rather than infer OS join or delete it.
    const ownerExit=manifestOwnerExitVerified?'manifest owner exit and coordination release verified':'owner OS process close not observed by this test';
    console.log('RETAIN private bridge evidence; '+ownerExit+'; host child close '+String(hostClose?.closed===true));
    for(const k of Object.keys(process.env))if(!Object.hasOwn(old,k))delete process.env[k];Object.assign(process.env,old);
  }
}
function selectBridgeCohort(argv){
  if(argv.length===0)return null;
  const fail=code=>{throw Object.assign(new Error(code),{code});};
  if(argv.filter(arg=>typeof arg==='string'&&arg.startsWith('--bridge-cohort')).length>1)fail('native463-fixture-cohort-duplicate');
  if(argv.length!==2||argv[0]!=='--bridge-cohort'||!['full','partial'].includes(argv[1]))fail('native463-fixture-cohort-invalid');
  return argv[1];
}
function assertBridgeCohortSelectors(){
  assert.equal(selectBridgeCohort([]),null);
  assert.equal(selectBridgeCohort(['--bridge-cohort','full']),'full');
  assert.equal(selectBridgeCohort(['--bridge-cohort','partial']),'partial');
  for(const argv of [['--bridge-cohort'],['--bridge-cohort','unknown'],['--bridge-cohort=full'],['--bridge-cohort','full','extra'],['--unknown'],['--bridge-cohort','full','--bridge-cohort','partial']])assert.throws(()=>selectBridgeCohort(argv),e=>/^native463-fixture-cohort-(invalid|duplicate)$/.test(e.code));
  assert.throws(()=>selectBridgeCohort(['--bridge-cohort','full','--bridge-cohort','partial']),e=>e.code==='native463-fixture-cohort-duplicate');
  const units=require('./forge-ci-units').unitsForSuite('forge-native-host-bridge.test.js');
  assert.deepEqual(units.map(row=>row.args),[['--bridge-cohort','full'],['--bridge-cohort','partial']]);
  assert.equal(new Set(units.map(row=>row.id)).size,2);assert(units.every(row=>row.divisor===1));
}
async function runBridgeCohort(argv){
  const cohort=selectBridgeCohort(argv);
  if(cohort===null)return main().then(()=>main({partialPublication:true}));
  return main({partialPublication:cohort==='partial'});
}
module.exports={main};
function provisionWindowsPowerShellFixtureModules(){
 if(process.platform!=='win32')return null;
 // This isolated TEST process calls the fixed WindowsPowerShell5.1 observer.
 // Do not inherit an unrelated pwsh7/user module search path into its children.
 const directory=path.join(process.env.SystemRoot||'C:\\Windows','System32/WindowsPowerShell/v1.0/Modules'),st=fs.lstatSync(directory);assert(st.isDirectory()&&!st.isSymbolicLink());const physical=fs.realpathSync.native(directory);
 for(const key of Object.keys(process.env))if(key.toLowerCase()==='psmodulepath')delete process.env[key];
 process.env.PSModulePath=physical;return physical;
}
if(require.main===module){
  provisionWindowsPowerShellFixtureModules();
  const kind=process.argv[2],file=process.argv[3];
  if(kind==='--fixture-worker')fixtureWorker(JSON.parse(fs.readFileSync(file,'utf8')));
  else if(kind==='--manifest-spool-only')assertManifestSpoolBounds().then(()=>main({manifestOnly:true})).catch(e=>{console.error(e.code||e.message);process.exitCode=1;});
  else if(kind==='--owner-locator-phases-only')assertOwnerLocatorHookPhases().catch(e=>{const d=fixtureOSDiagnostic(e),s=fixtureTestSourceError(e);console.error(JSON.stringify({code:typeof e.code==='string'&&/^[A-Za-z0-9_.-]{1,160}$/.test(e.code)?e.code:'owner-locator-fixture-failed',...(d?{os_diagnostic:d}:{}),...(s?{test_source_error:s}:{})}));process.exitCode=1;});
  else if(kind==='--channel-acl-failure-only')assertAgentMaterializationData().then(()=>assertChannelACLAndPrimaryFailure()).catch(e=>{const osDiagnostic=fixtureOSDiagnostic(e);console.error(JSON.stringify({code:typeof e.code==='string'&&/^[A-Za-z0-9_.-]{1,160}$/.test(e.code)?e.code:'channel-acl-fixture-failed',...(osDiagnostic?{os_diagnostic:osDiagnostic}:{})}));process.exitCode=1;});
  else if(kind==='--owner-unsealed-failure-fixture')main({osFailureOnly:true,unsealedFailure:true}).catch(e=>{console.error(e.code||'canonical-owner-unsealed-fixture-failed');process.exitCode=1;});
  else if(kind==='--owner-os-failure-fixture')main({osFailureOnly:true}).catch(e=>{console.error(e.code||'canonical-owner-failure-fixture-failed');process.exitCode=1;});
  else if(kind==='--agent-materialization-data-only')assertAgentMaterializationData().catch(e=>{console.error(e.code||e.message);process.exitCode=1;});
  else if(kind==='--prepare-budget-only')assertPrepareBudgetRegressions();
  else if(kind==='--synchronous-prelude-only')assertSynchronousPreludeWiring().then(()=>assertPreAckBindingAndWindowData()).then(()=>assertOwnerLocatorHookPhases({schemaOnly:true})).catch(e=>{const d=fixtureOSDiagnostic(e),s=fixtureTestSourceError(e);console.error(JSON.stringify({code:typeof e.code==='string'&&/^[A-Za-z0-9_.-]{1,160}$/.test(e.code)?e.code:'prelude-data-failed',...(d?{os_diagnostic:d}:{}),...(s?{test_source_error:s}:{})}));process.exitCode=1;});
  else if(kind==='--fixture-host')fixtureHost(JSON.parse(fs.readFileSync(file,'utf8'))).catch(e=>{console.error(e.code||e.message);process.exitCode=1;});
  else runBridgeCohort(process.argv.slice(2)).catch(e=>{const code=typeof e.code==='string'&&/^[A-Za-z0-9_.-]{1,160}$/.test(e.code)?e.code:'native463-fixture-failed';const testSourceError=fixtureTestSourceError(e),osDiagnostic=fixtureOSDiagnostic(e);console.error(JSON.stringify({code,...(osDiagnostic?{os_diagnostic:osDiagnostic}:{}),...(testSourceError?{test_source_error:testSourceError}:{}),...(e.native463_diagnostic?{diagnostic:e.native463_diagnostic}:{})}));process.exitCode=1;});
}
