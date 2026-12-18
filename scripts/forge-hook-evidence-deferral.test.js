'use strict';
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),crypto=require('crypto');

function createNativeFileLockHookDataRunner() {
 const vm=require('node:vm'),Module=require('node:module'),hookFile=path.join(__dirname,'forge-hook.js'),source=fs.readFileSync(hookFile,'utf8'),begin=source.indexOf('      let nativeFileLockDeferred=false;'),mark=source.indexOf('Command-rewrite branch',begin),end=source.lastIndexOf('\n',mark);assert(begin>=0&&end>begin);
 // Import the actual canonical read-only resolver. The Hook's require.main guard
 // prevents stdin listeners or ordinary hook execution in this private Module.
 const copy=new Module(hookFile+'#owner-resolver-data',module);copy.filename=hookFile;copy.paths=Module._nodeModulePaths(path.dirname(hookFile));copy._compile(source.replace(/^#![^\n]*\n/,''),hookFile);assert.equal(typeof copy.exports.resolveOwnerDir,'function');
 // The real exit2 block must send its existing diagnostic on stderr, without
 // treating this DATA stdout/stderr carrier as a genuine SDK invocation.
 const terminalBegin=source.indexOf('      if (blockMessage) {'),terminalEnd=source.indexOf('\n      }',terminalBegin)+8;assert(terminalBegin>=0&&terminalEnd>terminalBegin);const terminal=vm.compileFunction(source.slice(terminalBegin,terminalEnd),['blockMessage','process']),sentinel=new Error('TEST-exit2'),stderr=[],stdout=[];assert.throws(()=>terminal('[forge-hook] Bloqueado: TEST-closed-reason',{stderr:{write:s=>stderr.push(s)},stdout:{write:s=>stdout.push(s)},exit:code=>{assert.equal(code,2);throw sentinel;}}),e=>e===sentinel);assert.equal(stderr.join(''),'[forge-hook] Bloqueado: TEST-closed-reason\n');assert.equal(stdout.length,0);
 const body=source.slice(begin,end)+'\nreturn {blockMessage,nativeFileLockDeferred};';
 const execute=vm.compileFunction(body,['blockMessage','toolName','toolInput','data','cwd','filelock','runs','sessionId','readFileLocksEnabled','loadCoreModule','resolveRunForSession','path','__filename','resolveOwnerDir'],{filename:'TEST-actual-ordinary-filelock-branch.js'});
 return ({owner,data,bridge,filelock,runs,runId,hook,enabled=true})=>{
  let ordinaryCalls=0,resolverCalls=0,resolvedOwner;const handles=[],guarded={...filelock,acquireFileLock(...args){ordinaryCalls++;const result=filelock.acquireFileLock(...args);if(result.acquired)handles.push(result);return result;},touchFileLock(...args){ordinaryCalls++;return filelock.touchFileLock(...args);}};
  const actualCwd=data.cwd||owner,resolve=(cwd,sid)=>{resolverCalls++;assert.equal(cwd,actualCwd);assert.equal(sid,data.session_id);resolvedOwner=copy.exports.resolveOwnerDir(cwd,sid);return resolvedOwner;};
  const result=execute(null,data.tool_name,data.tool_input,data,actualCwd,guarded,runs,data.session_id,()=>enabled,name=>{assert.equal(name,'forge-native-host-bridge.js');return bridge;},()=>runs.get(owner,runId),path,hook,resolve);
  return {...result,ordinaryCalls,handles,caller_cwd:actualCwd,resolver_calls:resolverCalls,resolved_owner:resolvedOwner};
 };
}

async function assertAgentHookOutputData(){
 // Execute the actual selected native-live branch with private input/output
 // and explicit resolver/window/Bridge DATA facades; no OS/owner authority.
 const vm=require('vm'),{EventEmitter}=require('events'),source=fs.readFileSync(path.join(__dirname,'forge-hook.js'),'utf8'),start=source.indexOf("if (phase === 'native-live') {"),end=source.indexOf("if (phase === '--native-host-relay')",start);assert(start>=0&&end>start);const selected=source.slice(start,end);
 async function run({owner=true,window=true,wire=true,typed=false,brand=true,bytes=20000,limit=1048576}={}){
  const stdin=new EventEmitter(),output=[],errors=[];let brandCalls=0,relayCalls=0,timers=[];
  const proc={argv:['node','hook','native-live','pre'],stdin,stdout:{write:b=>output.push(b)},stderr:{write:b=>errors.push(b)},exitCode:0};
  const hook_output=typed?{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow',updatedInput:{prompt:'x'.repeat(bytes)}}}:{padding:'x'.repeat(bytes)};
  // This DATA Bridge has no owner locator. Owner/window policy is delegated here;
  // real routing/claim/window/OS/HMAC authority is covered by separate fixtures.
  const bridge={async relayCurrentHostHook(packet){relayCalls++;assert.equal(packet.owner,owner?__dirname:null);assert.equal(packet.phase,'pre');assert.deepEqual(packet.routing,{cwd:__dirname,session_id:'TEST-only'});if(!owner||!window)return{exit_code:wire?2:0,hook_output:{}};return{exit_code:0,hook_output};},agentInputOutputLimit(){brandCalls++;if(!brand)throw Object.assign(Error('unproved'),{code:'native-host-agent-input-output-unproved'});return limit;}};
  vm.compileFunction(selected,['phase','process','Buffer','path','resolveOwnerDir','loadCoreModule','__filename','setTimeout','clearTimeout'],{filename:'TEST-selected-native-live.js'})('native-live',proc,Buffer,path,()=>owner?__dirname:null,name=>name==='forge-owner-transport-window.js'?{observed:()=>window?{binding:{native_host_relay:{}}}:null}:bridge,path.join(__dirname,'forge-hook.js'),fn=>{timers.push(fn);return fn;},()=>{});
  const raw={cwd:__dirname,session_id:'TEST-only',hook_event_name:'PreToolUse',tool_name:'Agent',tool_input:{prompt:wire?'forge-native-agent-input:v1:'+'a'.repeat(64):'legacy-full'}};stdin.emit('data',Buffer.from(JSON.stringify(raw)));stdin.emit('end');await new Promise(resolve=>setImmediate(resolve));return{proc,output,errors,brandCalls,relayCalls};
 }
 let r=await run({typed:true});assert.equal(r.proc.exitCode,0);assert.equal(r.brandCalls,1);assert(Buffer.byteLength(r.output.join(''))>16384);
 for(const options of [{typed:false},{typed:true,brand:false},{typed:true,bytes:1048577},{typed:true,limit:2097152}]){r=await run(options);assert.notEqual(r.proc.exitCode,0);assert(!r.output.join('').includes('updatedInput'));}
 for(const options of [{owner:false},{window:false}]){r=await run(options);assert.notEqual(r.proc.exitCode,0);assert.equal(r.relayCalls,1);assert.equal(r.brandCalls,0);}
 r=await run({wire:false,window:false});assert.equal(r.output.join(''),'{}\n');assert.equal(r.proc.exitCode,0);assert.equal(r.relayCalls,1);assert.equal(r.brandCalls,0);
 console.log('PASS Agent hook typed-output DATA: default16KiB/typed1MiB/brand and delegated Bridge owner/window refusal; not Native admission');
}
if(process.argv[2]==='--agent-materialization-data-only'){assert.deepEqual(process.argv.slice(2),['--agent-materialization-data-only']);assertAgentHookOutputData().catch(e=>{console.error(e.code||e.message);process.exitCode=1;});return;}

// Real proposed functions; OS/version/require.main are explicit TEST facades.
// No Claude, PowerShell, provider or real owner authority is invoked.
function assertOriginalBootstrapResumeData(){
// One small DATA fixture: real proposed producer/publisher functions, OS/version
// observations are explicit local facades. No Claude/PowerShell/provider spawn.
const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto'),Module=require('module'),vm=require('vm'),assert=require('assert/strict'),h=b=>crypto.createHash('sha256').update(b).digest('hex'),start=Date.now(),cases=[];
const scripts=__dirname,bridgeFile=path.join(scripts,'forge-native-host-bridge.js'),bridgePost=fs.readFileSync(bridgeFile,'utf8'),hookPost=fs.readFileSync(path.join(scripts,'forge-hook.js'),'utf8');
const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-500-resume-'))),marker=crypto.randomBytes(16).toString('hex'),exe=path.join(root,'claude.exe'),otherExe=path.join(root,'claude-other.exe'),hook=path.join(root,'forge-hook.js'),otherHook=path.join(root,'foreign-hook.js'),session='11111111-1111-4111-8111-111111111111';
fs.writeFileSync(path.join(root,'OWNED'),marker);for(const [f,b]of [[exe,'TEST_BUILD_A'],[otherExe,'TEST_BUILD_B'],[hook,hookPost],[otherHook,'TEST_FOREIGN_HOOK']])fs.writeFileSync(f,b);
const savedActualEnv={...process.env};
for(const key of ['HOME','USERPROFILE','CODEX_HOME','CLAUDE_CONFIG_DIR','FORGE_HOME','APPDATA']){process.env[key]=path.join(root,'private-'+key.toLowerCase());fs.mkdirSync(process.env[key]);}
const observed={platform:'win32',pid:23,ppid:22,execPath:exe,execArgv:[],argv:[exe,hook,'session-start'],env:{SystemRoot:'C:/Windows',PATH:'TEST_ONLY'}};
let parent={pid:22,ppid:1,started:'1000',exe,sid:'TEST_SID',argv:[exe,'--session-id',session]},selfSID='TEST_SID',selfPPID=null,version='3.2.41 (Claude Code)\n',osCalls=0,versionCalls=0,stderr='';
let priorMode='absent',signalChecks=0,lastReturn;observed.kill=(pid,signal)=>{assert.equal(signal,0);signalChecks++;if(pid===22&&priorMode==='absent')throw Object.assign(Error('TEST_ABSENT'),{code:'ESRCH'});if(pid===22&&priorMode==='unknown')throw Object.assign(Error('TEST_UNKNOWN'),{code:'EPERM'});if(pid===22&&priorMode==='false')return false;return true;};
const quoted=args=>args.map(s=>'"'+s.replace(/"/g,'\\"')+'"').join(' ');
const runner=(command,args,options)=>{
 if(command===parent.exe&&args.length===1&&args[0]==='--version'){versionCalls++;return{status:0,signal:null,stdout:version,stderr:''};}
 assert.equal(options.timeout,10000);assert.equal(options.maxBuffer,16384);assert.equal(options.windowsHide,true);assert.deepEqual(args.slice(0,3),['-NoProfile','-NonInteractive','-EncodedCommand']);osCalls++;
 const packet=JSON.parse(options.input);if(packet.action==='process'&&packet.pid===22&&priorMode==='query-unknown')return{status:2,signal:null,stdout:JSON.stringify({error:'native-host-os-observation-refused',exception_type:'System.Management.ManagementException',hresult:-1}),stderr:''};const value=item=>{assert.equal(item.action,'process');if(item.pid===observed.pid)return{pid:observed.pid,ppid:selfPPID??observed.ppid,started:'2000',exe:observed.execPath,command_line:quoted(observed.argv),sid:selfSID};if(item.pid===22&&parent.pid!==22)return{pid:22,ppid:1,started:priorMode==='alive'?'1000':'9000',exe:otherExe,command_line:quoted([otherExe]),sid:'TEST_REUSED_SID'};assert.equal(item.pid,parent.pid);return{pid:parent.pid,ppid:parent.ppid,started:parent.started,exe:parent.exe,command_line:quoted(parent.argv),sid:parent.sid};};
 const result=packet.action==='pair'?{kind:'native-host-os-pair-v1',items:packet.items.map((item,index)=>({index,action:item.action,subject:item.pid,value:value(item)}))}:value(packet);return{status:0,signal:null,stdout:JSON.stringify(result),stderr:''};
};
const real=Module.createRequire(bridgeFile),mod={exports:{}};function req(name){if(name==='node:child_process'||name==='child_process')return{spawnSync:runner};if(name==='./forge-home')return{resolveRuntimeHome:()=>root};if(name==='node:os'||name==='os')return{...os,tmpdir:()=>root};return real(name);}req.main={filename:hook};
vm.compileFunction(bridgePost.replace(/^#![^\n]*(?:\n|$)/,'')+'\nmodule.exports.__TEST={originalHookBootstrap};',['require','module','exports','__filename','__dirname','process'],{filename:bridgeFile})(req,mod,mod.exports,bridgeFile,scripts,observed);const bridge=mod.exports;
const at=hookPost.indexOf('function publishClaudeOwnerEnvironment(data) {'),end=hookPost.indexOf('\n}\n',at)+2;assert(at>=0&&end>at);const publisherText=hookPost.slice(at,end),profile=real('./forge-native-host-profile'),hookProcess={...observed,env:{},stderr:{write(line){stderr+=line;}}};
const publish=vm.compileFunction(hookPost.slice(hookPost.indexOf("let bootstrapSessionNotice = ''"),at)+'\nreturn ('+publisherText+');',['fs','path','process','Buffer','loadCoreModule','__filename'],{filename:'TEST-publisher-selected.js'})(fs,path,hookProcess,Buffer,name=>name==='forge-native-host-bridge.js'?bridge:name==='forge-native-host-profile.js'?profile:assert.fail('unexpected module'),hook);
const collect=()=>bridge.collectOriginalHookBootstrap({hookSource:hook});
const check=(name,fn)=>{fn();cases.push(name);};const refuse=(code,fn)=>assert.throws(fn,e=>e.code===code);
const begin=(file,id=session)=>{hookProcess.env.CLAUDE_ENV_FILE=file;stderr='';lastReturn=publish({hook_event_name:'SessionStart',session_id:id});assert([true,false].includes(lastReturn));return fs.readFileSync(file,'utf8');};
const baseline=path.join(root,'baseline.sh');let original;
try{
 check('ten fields unchanged, no argv/JSON authority fields',()=>{assert.deepEqual(Object.keys(collect()),['schema_version','kind','pid','started','exe','exe_sha256','exe_version','hook_source','hook_sha256','config_dir']);});
 check('fresh patched hook publishes exact11 exports',()=>{original=begin(baseline);assert.equal(stderr,'');assert.equal((original.match(/^export /gm)||[]).length,11);assert.equal((original.match(/^export FORGE_NATIVE_HOST_/gm)||[]).length,9);assert(original.includes("FORGE_NATIVE_HOST_PID='22'"));});
 check('identical repeat is byte-idempotent',()=>{assert.equal(begin(baseline),original);assert.equal(stderr,'');});
 const newGeneration=()=>{parent={...parent,pid:44,started:'3000',argv:[exe,'--session-id',session]};observed.pid=45;observed.ppid=44;};newGeneration();
 check('differentPID/start without literal resume remains refused',()=>{const value=begin(baseline);assert(value.startsWith(original));assert.equal((value.match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,1);assert.equal(JSON.parse(stderr).code,'native-host-resume-bootstrap-required');});
 parent.argv=[exe,'--resume',session];
 check('genuine private producer sameUUID resume appends current generation',()=>{const prior=fs.readFileSync(baseline,'utf8'),value=begin(baseline);assert.equal(stderr,'');assert(value.startsWith(prior));assert.equal((value.match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,2);assert(value.endsWith(original.replace("PID='22'","PID='44'").replace("STARTED='1000'","STARTED='3000'")));});
 check('new generation repeated is byte-idempotent',()=>{const prior=fs.readFileSync(baseline,'utf8');assert.equal(begin(baseline),prior);assert.equal(stderr,'');});
 check('same PID new start with genuine resume appends a new generation',()=>{parent.started='4000';const prior=fs.readFileSync(baseline,'utf8'),value=begin(baseline);assert.equal(stderr,'');assert(value.startsWith(prior));assert.equal((value.match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,3);});
 check('JSON clone cannot supply private producer provenance',()=>{const boot=collect();refuse('native-host-resume-bootstrap-required',()=>bridge.assertOriginalHookResumeBootstrap(JSON.parse(JSON.stringify(boot)),{sessionId:session,previousProcess:{pid:22,started:'1000'}}));});
 check('JSON source field cannot supply private producer provenance',()=>{const boot={...collect(),source:'resume'};refuse('native-host-resume-bootstrap-required',()=>bridge.assertOriginalHookResumeBootstrap(boot,{sessionId:session,previousProcess:{pid:22,started:'1000'}}));});
 check('mutated real object refused without getter execution',()=>{const boot=collect();Object.defineProperty(boot,'pid',{enumerable:true,get(){assert.fail('getter');}});refuse('native-host-resume-bootstrap-changed',()=>bridge.assertOriginalHookResumeBootstrap(boot,{sessionId:session,previousProcess:{pid:22,started:'1000'}}));});
 check('private attestation is one-use and freshly reobserved',()=>{const boot=collect(),count=osCalls;assert.equal(bridge.assertOriginalHookResumeBootstrap(boot,{sessionId:session,previousProcess:{pid:22,started:'1000'}}),true);assert(osCalls>count);refuse('native-host-resume-bootstrap-required',()=>bridge.assertOriginalHookResumeBootstrap(boot,{sessionId:session,previousProcess:{pid:22,started:'1000'}}));});
 check('resume UUID mismatch refuses',()=>{parent.argv=[exe,'--resume',session+'-foreign'];refuse('native-host-resume-bootstrap-required',()=>bridge.assertOriginalHookResumeBootstrap(collect(),{sessionId:session,previousProcess:{pid:22,started:'1000'}}));parent.argv=[exe,'--resume',session];});
 for(const argv of [[exe,'--resume='+session],[exe,'--resume',session,'--fork-session'],[exe,'--resume',session,'--fork-session=true'],[exe,'--resume',session,'--resume',session]])check('nonliteral/fork/duplicate resume refuses '+cases.length,()=>{parent.argv=argv;refuse('native-host-resume-bootstrap-required',()=>bridge.assertOriginalHookResumeBootstrap(collect(),{sessionId:session,previousProcess:{pid:22,started:'1000'}}));parent.argv=[exe,'--resume',session];});
 check('explicit different active session selector refuses',()=>{parent.argv=[exe,'--resume',session,'--session-id',session+'-other'];refuse('native-host-live-hook-binding',()=>bridge.assertOriginalHookResumeBootstrap(collect(),{sessionId:session,previousProcess:{pid:22,started:'1000'}}));parent.argv=[exe,'--resume',session];});
 check('producer SID drift refuses',()=>{const boot=collect();parent.sid='FOREIGN_SID';refuse('native-host-hook-process-unproved',()=>bridge.assertOriginalHookResumeBootstrap(boot,{sessionId:session,previousProcess:{pid:22,started:'1000'}}));parent.sid='TEST_SID';});
 check('producer parent lineage drift refuses',()=>{const boot=collect();selfPPID=999;refuse('native-host-hook-process-unproved',()=>bridge.assertOriginalHookResumeBootstrap(boot,{sessionId:session,previousProcess:{pid:22,started:'1000'}}));selfPPID=null;});
 check('producer hook path drift refuses',()=>{const boot=collect();observed.argv=[exe,otherHook,'session-start'];refuse('native-host-original-hook-required',()=>bridge.assertOriginalHookResumeBootstrap(boot,{sessionId:session,previousProcess:{pid:22,started:'1000'}}));observed.argv=[exe,hook,'session-start'];});
 check('producer executable drift refuses',()=>{const boot=collect();parent.exe=otherExe;parent.argv=[otherExe,'--resume',session];refuse('native-host-resume-bootstrap-changed',()=>bridge.assertOriginalHookResumeBootstrap(boot,{sessionId:session,previousProcess:{pid:22,started:'1000'}}));parent.exe=exe;parent.argv=[exe,'--resume',session];});
 const foreignCases=[['unknown Native name',original+"export FORGE_NATIVE_HOST_UNKNOWN='x'\n"],['partial block',original.replace(/export FORGE_NATIVE_HOST_EXE_VERSION=.*\n/, '')],['foreign carrier UUID',original.replaceAll(session,session+'-foreign')]];
 for(const [name,contents]of foreignCases)check(name+' stays refused',()=>{const file=path.join(root,'bad-'+cases.length+'.sh');fs.writeFileSync(file,contents);const value=begin(file);assert(value.startsWith(contents));assert.equal(JSON.parse(stderr).code,'native-host-session-pin-conflict');assert.equal((value.match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,1);});
 check('changed hook SHA is NOT migrated',()=>{const file=path.join(root,'old-hook-carrier.sh');fs.writeFileSync(file,original);fs.appendFileSync(hook,'\n// TEST changed hook\n');try{const value=begin(file);assert(value.startsWith(original));assert.equal(JSON.parse(stderr).code,'native-host-session-pin-conflict');assert.equal((value.match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,1);}finally{fs.writeFileSync(hook,hookPost);}});
 check('current UUID mismatch does not rewrite foreign carrier',()=>{const file=path.join(root,'other-id.sh');fs.writeFileSync(file,original);const value=begin(file,session+'-other');assert(value.startsWith(original));assert.equal(JSON.parse(stderr).code,'native-host-session-pin-conflict');});
 check('old exact alive refuses and preserves entire carrier',()=>{priorMode='alive';const file=path.join(root,'prior-alive.sh');fs.writeFileSync(file,original);assert.equal(begin(file),original);assert.equal(lastReturn,false);assert.equal(JSON.parse(stderr).code,'native-host-resume-prior-alive');});
 check('old absent ESRCH accepts sameUUID resume without signal',()=>{priorMode='absent';const file=path.join(root,'prior-absent.sh');fs.writeFileSync(file,original);const count=signalChecks,value=begin(file);assert.equal(stderr,'');assert.equal(lastReturn,true);assert(value.startsWith(original));assert.equal((value.match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,2);assert(signalChecks>count);});
 check('old reused PID with different started accepts without acting on replacement',()=>{priorMode='reused';const file=path.join(root,'prior-reused.sh');fs.writeFileSync(file,original);const value=begin(file);assert.equal(stderr,'');assert.equal(lastReturn,true);assert(value.startsWith(original));assert.equal((value.match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,2);});
 for(const mode of ['unknown','query-unknown','false'])check('old unknown '+mode+' refuses and preserves entire carrier',()=>{priorMode=mode;const file=path.join(root,'prior-'+mode+'.sh');fs.writeFileSync(file,original);assert.equal(begin(file),original);assert.equal(lastReturn,false);assert.equal(JSON.parse(stderr).code,'native-host-resume-prior-unknown');});
 priorMode='absent';
 for(const previous of [{pid:0,started:'1000'},{pid:'22',started:'1000'},{pid:22,started:'01000'},{pid:22,started:'1000',extra:true}])check('noncanonical prior DATA refuses '+cases.length,()=>{refuse('native-host-resume-prior-invalid',()=>bridge.assertOriginalHookResumeBootstrap(collect(),{sessionId:session,previousProcess:previous}));});
 assert.equal(h(fs.readFileSync(bridgeFile)),h(bridgePost));assert.equal(h(fs.readFileSync(path.join(scripts,'forge-hook.js'))),h(hookPost));
 const result={ok:true,elapsed_ms:Date.now()-start,cases:cases.length,case_names:cases,Source_unchanged:true,bootstrap_fields:10,exports:11,real:['proposed originalHook/bootstrap private producer and exact argv selection','proposed publisher with real owned file descriptors/canonical block matching'],facades:['OS process/version runner only TEST DATA, no PowerShell or Claude','observed process/require.main only TEST identity; no real capability admission'],limits:['No Root walk, Original/CLI/model, owner/GSD mutation or Source apply.','Applies only to fresh carrier created with the patched same hook; changed hook SHA remains refused.','No owner/BEGIN/claim transfer or old-channel HMAC/replay rebind.','Generic UI/absolute-history/equals resume are intentionally unsupported.']};
 console.log('PASS #500 original bootstrap resume: '+result.cases+' DATA cases; private producer provenance, prior identity ended, current re-observation and unchanged Source; not LIVE');return result;
}catch(error){throw error;}
finally{process.env=savedActualEnv;assert.equal(fs.readFileSync(path.join(root,'OWNED'),'utf8'),marker);assert(!fs.lstatSync(root).isSymbolicLink());assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});}

}
if(process.argv[2]==='--bootstrap-resume-data-only'){assert.deepEqual(process.argv.slice(2),['--bootstrap-resume-data-only']);module.exports.bootstrapResumeDataResult=assertOriginalBootstrapResumeData();return;}
const agentInputData=cp.spawnSync(process.execPath,[__filename,'--agent-materialization-data-only'],{cwd:__dirname,encoding:'utf8',windowsHide:true,timeout:20000,maxBuffer:4096});
assert.equal(agentInputData.error,undefined);assert.equal(agentInputData.signal,null);assert.equal(agentInputData.status,0,'Agent typed-output DATA child joined');assert.equal(agentInputData.stderr,'');console.log(agentInputData.stdout.trimEnd());
const resumeData = cp.spawnSync(process.execPath,[__filename,'--bootstrap-resume-data-only'],{
  cwd:__dirname,encoding:'utf8',windowsHide:true,timeout:20000,maxBuffer:4096
});
assert.equal(resumeData.error,undefined,'isolated bootstrap DATA child starts');
assert.equal(resumeData.signal,null,'isolated bootstrap DATA child is not signalled');
assert.equal(resumeData.status,0,'isolated bootstrap DATA child joined successfully');
assert.equal(resumeData.stderr,'','isolated bootstrap DATA child stderr');
assert.equal(resumeData.stdout.trimEnd(),'PASS #500 original bootstrap resume: 36 DATA cases; private producer provenance, prior identity ended, current re-observation and unchanged Source; not LIVE');
console.log(resumeData.stdout.trimEnd());
const lab=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-hook-window-'))),owner=path.join(lab,'owner');
fs.mkdirSync(path.join(owner,'.gsd','tasks'),{recursive:true});
// Set private homes before the first Forge module import in this fixture.
for(const [key,value] of Object.entries({HOME:lab,USERPROFILE:lab,CODEX_HOME:path.join(lab,'codex'),CLAUDE_CONFIG_DIR:path.join(lab,'claude'),FORGE_HOME:path.join(lab,'home')}))process.env[key]=value;
const windows=require('./forge-owner-transport-window'),execution=require('./forge-task-execution'),runs=require('./forge-runs');
const session='hook-window-fixture-'+process.pid;
runs.add(owner,{id:'T-20261115000000-hook',kind:'task',host_runtime:'claude',session_id:session});
const legacyState=path.join(owner,'.gsd','STATE.md'),legacyBackup=path.join(owner,'.gsd','STATE.pre-compact.md');
const legacySignal=path.join(owner,'.gsd','forge','compact-signal.json');
const scopedSignal=path.join(owner,'.gsd','forge',`compact-signal-${session}.json`);
fs.writeFileSync(legacyState,'# Original STATE\n');
const compactEnv={...process.env,FORGE_CLAUDE_OWNER_SOURCE:'claude-sessionstart-env-v1',FORGE_CLAUDE_OWNER_SESSION_ID:session};
const compactHook=(phase, directory=owner)=>{
 const hook=cp.spawnSync(process.execPath,[path.join(__dirname,'forge-hook.js'),phase],{cwd:directory,
  input:JSON.stringify({cwd:directory,session_id:session}),env:compactEnv,encoding:'utf8',windowsHide:true,timeout:20000});
 assert.equal(hook.status,0,hook.error?.message||hook.stderr);
};
const compactCli=(mode,identity,value,env=compactEnv)=>{
 const args=[path.join(__dirname,'forge-owner-transport-window.js'),mode,owner,identity];
 if(value!==undefined)args.push(value);
 const child=cp.spawnSync(process.execPath,args,{env,encoding:'utf8',windowsHide:true,timeout:20000});
 assert.ifError(child.error);
 return {status:child.status,result:JSON.parse(child.stdout)};
};
const peek=()=>compactCli('--peek-compact',session).result;
const ack=sha=>compactCli('--ack-compact',session,sha);
const evidenceHook=()=>{
 const fired=cp.spawnSync(process.execPath,[path.join(__dirname,'forge-hook.js'),'post'],{cwd:owner,input:JSON.stringify({
  cwd:owner,session_id:session,tool_name:'Bash',tool_input:{command:'echo synthetic'},tool_response:{success:true},
 }),encoding:'utf8',windowsHide:true,timeout:20000,env:{...compactEnv,APPDATA:path.join(lab,'appdata')}});
 assert.equal(fired.status,0,fired.error?.message||fired.stderr);
};
const before=execution.protectedSnapshot(owner),cap=windows.open(owner,{kind:'artifact-preparation',task_id:'T-20261115000000-hook',dispatch_id:'hook-fixture',request_sha256:'a'.repeat(64)});
try{
 const seen=windows.observed(owner);
 evidenceHook();
 assert.deepEqual(execution.protectedSnapshot(owner),before);
 const dir=path.join(windows.controlRoot(owner),'hook-evidence',seen.sha256),names=fs.readdirSync(dir);
 assert.equal(names.length,1);const row=JSON.parse(fs.readFileSync(path.join(dir,names[0]),'utf8').trim());assert.equal(row.tool,'Bash');
 assert.equal(windows.observed(owner).sha256,seen.sha256,'hook cannot release or change window');
 assert.throws(()=>windows.appendHookEvidence(owner,'../escape.jsonl','{}'),/hook-evidence-path-invalid/);
 assert.throws(()=>windows.appendHookEvidence(owner,names[0],'{}\n{}'),/hook-evidence-record-invalid/);
 compactHook('pre-compact');compactHook('post-compact');
 assert.deepEqual(execution.protectedSnapshot(owner),before,'both compact hooks leave the protected owner unchanged');
 const privateCompaction=path.join(windows.controlRoot(owner),'hook-compaction',crypto.createHash('sha256').update(JSON.stringify(session)).digest('hex'));
 assert.deepEqual(fs.readFileSync(path.join(privateCompaction,'STATE.pre-compact.md')),fs.readFileSync(legacyState));
 const firstCompact=peek();
 assert.equal(firstCompact.signal.session_id,session);
 const wrongOwner=compactCli('--ack-compact',session+'-other',firstCompact.sha256);
 assert.equal(wrongOwner.status,1);assert.equal(wrongOwner.result.reason_code,'compact-channel-session-unobserved');
 assert.equal(windows.recordCompactSignal(owner,{...firstCompact.signal,worker:'newer-in-the-same-tick'}).deferred,true);
 const secondCompact=peek();
 assert.notEqual(secondCompact.sha256,firstCompact.sha256);
 assert.equal(secondCompact.signal.worker,'newer-in-the-same-tick');
 assert.deepEqual(ack(firstCompact.sha256).result,{acknowledged:false});
 assert.equal(peek().sha256,secondCompact.sha256);
 assert.deepEqual(ack(secondCompact.sha256).result,{acknowledged:true});
 assert.equal(peek(),null);
 assert.deepEqual(execution.protectedSnapshot(owner),before);
 const rogue=path.join(owner,'.gsd','rogue.txt');fs.writeFileSync(rogue,'unauthorized');
 assert.throws(()=>execution.assertProtected(owner,before),/execution-protected-metadata/);fs.unlinkSync(rogue);
 windows.close(cap,c=>({challenge_sha256:crypto.createHash('sha256').update(JSON.stringify(c)).digest('hex'),joined:true,possible_writers:0,reference:'actual hook process closed; synchronous fixture has no remaining writers'}));
 assert.equal(windows.observed(owner),null);assert(fs.existsSync(path.join(dir,names[0])),'private observation survives settlement without owner replay');
 windows.open(owner,{kind:'artifact-preparation',task_id:'T-20261115000000-hook',dispatch_id:'hook-recover-fixture',request_sha256:'b'.repeat(64)});
 const orphan=windows.observed(owner);
 const joined=challenge=>({challenge_sha256:crypto.createHash('sha256').update(JSON.stringify(challenge)).digest('hex'),
  joined:true,possible_writers:0,reference:'synchronous fixture has no remaining writers'});
 const preparationOwner = path.join(lab, 'preparation-owner');
 const preparationId = 'T-20261115110000-read-only';
 fs.mkdirSync(path.join(preparationOwner, '.gsd', 'tasks'), { recursive: true });
 fs.writeFileSync(path.join(preparationOwner, '.gsd', 'STATE.md'), '# Preparation fixture\n');
 runs.add(preparationOwner, { id: preparationId, kind: 'task', host_runtime: 'claude', session_id: session });
 const preparationRequest = { cwd: preparationOwner, contextRoot: preparationOwner, taskId: preparationId,
  dispatchId: 'preparation-read-only-fixture', hostRuntime: 'claude' };
 const savedSession = process.env.FORGE_CLAUDE_OWNER_SESSION_ID, savedSource = process.env.FORGE_CLAUDE_OWNER_SOURCE;
 let preparation;
 try {
  process.env.FORGE_CLAUDE_OWNER_SESSION_ID = session;
  process.env.FORGE_CLAUDE_OWNER_SOURCE = compactEnv.FORGE_CLAUDE_OWNER_SOURCE;
  preparation = windows.coordinatePreparation(preparationRequest, 'c'.repeat(64), { operation: 'start' });
 } finally {
  if (savedSession === undefined) delete process.env.FORGE_CLAUDE_OWNER_SESSION_ID;
  else process.env.FORGE_CLAUDE_OWNER_SESSION_ID = savedSession;
  if (savedSource === undefined) delete process.env.FORGE_CLAUDE_OWNER_SOURCE;
  else process.env.FORGE_CLAUDE_OWNER_SOURCE = savedSource;
 }
 assert(preparation);
 const invokePre = (tool, file) => cp.spawnSync(process.execPath, [path.join(__dirname, 'forge-hook.js'), 'pre'], {
  cwd: preparationOwner, env: compactEnv, encoding: 'utf8', windowsHide: true, timeout: 20000,
  input: JSON.stringify({ cwd: preparationOwner, session_id: session, hook_event_name: 'PreToolUse', tool_name: tool,
   tool_input: { file_path: file, ...(tool === 'Write' ? { content: 'fixture' } : {}) } })
 });
 const external = path.join(lab, 'external-preparation-target.md');
 const preparationBefore = execution.protectedSnapshot(preparationOwner);
 try {
  for (const tool of ['Write', 'Edit']) for (const target of [external, path.join(preparationOwner, 'draft.md')]) {
   const result = invokePre(tool, target);
   assert.ifError(result.error);
   assert.equal(result.status, 2, result.stderr);
   assert.match(result.stderr, /preparation-read-only/);
   assert.equal(result.stdout, '');
   assert.deepEqual(execution.protectedSnapshot(preparationOwner), preparationBefore);
  }
  assert.equal(invokePre('Read', external).status, 0);
 } finally { windows.close(preparation, joined); }
 const ordinaryFileLock = invokePre('Write', external);
 assert.equal(ordinaryFileLock.status, 0, ordinaryFileLock.stderr);
 assert(require('./forge-filelock').checkFileLock(preparationOwner, external).held, 'ordinary external files retain their coordination');
 console.log('PASS exact live Claude preparation refuses Write and Edit before host lock metadata; ordinary external locking stays enabled');
 const {lock:publication}=require('./forge-artifact-reconciliation'),guard=publication({owner});
 try{
  assert.throws(()=>windows.withPublicationContext(owner,{},()=>windows.recover(owner,orphan,joined)),
   {code:'reconciliation-lock-handle-required'});
  assert.equal(windows.observed(owner).sha256,orphan.sha256);
  assert.equal(windows.withPublicationContext(owner,guard,()=>windows.recover(owner,orphan,joined)).recovered,true);
  assert.equal(windows.observed(owner),null);
  publication.assertGuard(owner,guard);
  compactHook('pre-compact');compactHook('post-compact');
  const fenced=peek();assert(fenced,'a live publication fence also defers without a logical window');
  assert.equal(windows.recordCompactSignal(owner,fenced.signal,guard).deferred,true);
  assert.throws(()=>windows.recordCompactSignal(owner,fenced.signal,{}),{code:'reconciliation-lock-handle-required'});
  assert.deepEqual(ack(peek().sha256).result,{acknowledged:true});
  assert.deepEqual(execution.protectedSnapshot(owner),before);
 }finally{guard.release();}
 const opening=require('./forge-lock').acquireSync(windows.controlRoot(owner),'owner-transport-window',
  {allowStaleRecovery:false,retries:1});
 try{
  assert.throws(()=>windows.observed(owner),{code:'owner-window-unmeasured'});
  const updatedState=Buffer.from('# STATE during window opening\n');
  fs.writeFileSync(legacyState,updatedState);
  try{
   const duringOpening=execution.protectedSnapshot(owner);
   compactHook('pre-compact');compactHook('post-compact');
   assert.deepEqual(execution.protectedSnapshot(owner),duringOpening);
   assert.deepEqual(fs.readFileSync(path.join(privateCompaction,'STATE.pre-compact.md')),updatedState);
   const pending=peek();assert(pending,'the compact signal survives an incomplete window');
   assert.equal(pending.signal.session_id,session);
   assert.deepEqual(ack(pending.sha256).result,{acknowledged:true});
  }finally{fs.writeFileSync(legacyState,'# Original STATE\n');}
 }finally{opening.release();}
 const codexEnv={...compactEnv,CODEX_THREAD_ID:session,FORGE_CLAUDE_OWNER_SOURCE:'',FORGE_CLAUDE_OWNER_SESSION_ID:''};
 assert.deepEqual(compactCli('--peek-compact',session,undefined,codexEnv),{status:0,result:null});
 const otherCodex=compactCli('--peek-compact',session+'-other',undefined,codexEnv);
 assert.equal(otherCodex.status,1);assert.equal(otherCodex.result.reason_code,'compact-channel-session-unobserved');
 const openRetainedWindow=dispatch=>windows.open(owner,{kind:'unit-execution',coordination:'observed-host-session-v1',task_id:'M001',
  dispatch_id:dispatch,request_sha256:'a'.repeat(64),unit_key:'execute-task/T01',
  lease_generation:'fixture-held-generation',owner_token_sha256:'b'.repeat(64),lease_deadline_at:Date.now()+60000});
 openRetainedWindow('retained-recovery-fixture');
 const retained=windows.observed(owner), scope={operation_id:'c'.repeat(64),binding_sha256:retained.sha256};
 const marker=path.join(windows.controlRoot(owner),'retained-sidecar-recovery.json');
 const foreign={...scope,operation_id:'d'.repeat(64)};
 const mismatch={code:'retained-sidecar-recovery-marker-conflict'};
 let markerBytes;
 const withPublication=work=>{
  const acquired=publication({owner});
  try{return work(acquired);}finally{acquired.release();}
 };
 withPublication(acquired=>{
  assert.throws(()=>windows.markRetainedSidecarRecovery(owner,scope,{}),{code:'reconciliation-lock-handle-required'});
  assert.throws(()=>windows.markRetainedSidecarRecovery(owner,{...scope,binding_sha256:'f'.repeat(64)},acquired),
   {code:'retained-sidecar-recovery-marker-window-mismatch'});
  assert(!fs.existsSync(marker));
  assert.deepEqual(windows.markRetainedSidecarRecovery(owner,scope,acquired),{marked:true,existing:false});
  markerBytes=fs.readFileSync(marker);
  assert.deepEqual(windows.readRetainedSidecarRecovery(owner,acquired),scope);
  assert.throws(()=>windows.markRetainedSidecarRecovery(owner,foreign,acquired),mismatch);
  assert.deepEqual(fs.readFileSync(marker),markerBytes);
  assert.equal(windows.withPublicationContext(owner,acquired,()=>windows.recover(owner,retained,joined)).recovered,true);
 });
 assert.equal(windows.observed(owner),null);
 compactHook('pre-compact');compactHook('post-compact');evidenceHook();
 assert.deepEqual(execution.protectedSnapshot(owner),before);
 assert(fs.readdirSync(path.join(windows.controlRoot(owner),'hook-evidence',retained.sha256)).includes(names[0]));
 assert.deepEqual(ack(peek().sha256).result,{acknowledged:true});
 assert.equal(windows.withMutation(owner,()=>true),true,'a hook deferral marker is not a mutation gate');
 withPublication(acquired=>{
  assert.deepEqual(windows.markRetainedSidecarRecovery(owner,scope,acquired),{marked:true,existing:true});
  assert.throws(()=>windows.clearRetainedSidecarRecovery(owner,foreign,acquired),mismatch);
  assert.deepEqual(fs.readFileSync(marker),markerBytes);
  assert.deepEqual(windows.clearRetainedSidecarRecovery(owner,scope,acquired),{cleared:true});
  assert.equal(windows.readRetainedSidecarRecovery(owner,acquired),null);
  assert.throws(()=>windows.markRetainedSidecarRecovery(owner,scope,acquired),
   {code:'retained-sidecar-recovery-marker-window-mismatch'});
  fs.writeFileSync(marker,'{"incomplete":');
  assert.throws(()=>windows.clearRetainedSidecarRecovery(owner,scope,acquired),{code:'retained-sidecar-recovery-marker-invalid'});
 });
 compactHook('pre-compact');compactHook('post-compact');evidenceHook();
 assert.deepEqual(execution.protectedSnapshot(owner),before);
 assert(fs.readdirSync(path.join(windows.controlRoot(owner),'hook-evidence','retained-sidecar-recovery-unmeasured')).includes(names[0]));
 assert.deepEqual(ack(peek().sha256).result,{acknowledged:true});
 assert.equal(fs.readFileSync(marker,'utf8'),'{"incomplete":');
 withPublication(()=>fs.unlinkSync(marker));
 const newCap=openRetainedWindow('retained-recovery-next-fixture');
 const nextScope={...foreign,binding_sha256:windows.observed(owner).sha256};
 withPublication(acquired=>{
  assert.deepEqual(windows.markRetainedSidecarRecovery(owner,nextScope,acquired),{marked:true,existing:false});
  assert.throws(()=>windows.clearRetainedSidecarRecovery(owner,scope,acquired),mismatch);
  assert.deepEqual(windows.readRetainedSidecarRecovery(owner,acquired),nextScope);
  assert.deepEqual(windows.clearRetainedSidecarRecovery(owner,nextScope,acquired),{cleared:true});
 });
 windows.close(newCap,joined);
 console.log('PASS retained Sidecar marker independently defers compact and evidence hooks after original window retirement');
 compactHook('pre-compact');compactHook('post-compact');
 assert.deepEqual(fs.readFileSync(legacyBackup),fs.readFileSync(legacyState));
 assert.deepEqual(fs.readFileSync(scopedSignal),fs.readFileSync(legacySignal));
 const normal=peek();assert.equal(normal.signal.session_id,session);
 assert.deepEqual(compactCli('--peek-compact',session,undefined,codexEnv),{status:0,result:normal});
 assert.deepEqual(compactCli('--ack-compact',session,normal.sha256,codexEnv),{status:0,result:{acknowledged:true}});
 assert.equal(peek(),null);
 assert(!fs.existsSync(scopedSignal));assert(!fs.existsSync(legacySignal));
 const legacyOwner=path.join(lab,'legacy-owner'),legacyForge=path.join(legacyOwner,'.gsd','forge');
 fs.mkdirSync(legacyForge,{recursive:true});
 fs.writeFileSync(path.join(legacyOwner,'.gsd','STATE.md'),'# Legacy project\n');
 fs.writeFileSync(path.join(legacyForge,'auto-mode.json'),JSON.stringify({active:true,worker:'legacy-worker'}));
 compactHook('post-compact',legacyOwner);
 const legacyBytes=fs.readFileSync(path.join(legacyForge,'compact-signal.json'));
 assert.deepEqual(fs.readFileSync(path.join(legacyForge,`compact-signal-${session}.json`)),legacyBytes);
 const legacyPayload=JSON.parse(legacyBytes);
 assert.deepEqual(legacyPayload,{recovered_at:legacyPayload.recovered_at,milestone:null,worker:'legacy-worker',session_id:session});
 console.log('PASS compact hooks defer under actual fences and acknowledge exact same-session signals without losing the legacy channel');
 console.log('PASS actual PostToolUse hook defers private telemetry, preserves protected owner/join, rejects unrelated writes and invalid paths');

 // Routing-only transport controls. The copied Core doubles return no live
 // capability: these cases prove no real host/HMAC admission, join or publication.
 const installed=path.join(lab,'hook-transport','scripts'),captureFile=path.join(lab,'retained-transport-input');
 fs.mkdirSync(installed,{recursive:true});
 const installedHook=path.join(installed,'forge-hook.js');fs.copyFileSync(path.join(__dirname,'forge-hook.js'),installedHook);
 fs.writeFileSync(path.join(installed,'forge-workspace.js'),"exports.resolveOwner=()=>process.env.TEST_TRANSPORT_OWNER||null;exports.isProject=()=>true;");
 fs.writeFileSync(path.join(installed,'forge-owner-transport-window.js'),"exports.observed=()=>process.env.TEST_TRANSPORT_WINDOW==='live'?{binding:{native_host_relay:{protocol_version:1}}}:null;");
 fs.writeFileSync(path.join(installed,'forge-native-host-bridge.js'),String.raw`
 const fs=require('fs'),assert=require('assert/strict');
 exports.relayCurrentHostHook=async function(input){
  const raw=JSON.parse(input.capture);assert.deepEqual(input.routing,{cwd:raw.cwd,session_id:raw.session_id});
  fs.writeFileSync(process.env.TEST_CAPTURE,input.capture);
  // TEST DATA has no locator or authority. The Hook delegates; this Bridge facade owns no-window policy.
  if(!input.owner||process.env.TEST_TRANSPORT_WINDOW!=='live'){
   if(raw.tool_name==='Agent'&&typeof raw.tool_input?.prompt==='string'&&raw.tool_input.prompt.startsWith('forge-native-agent-input:v1:'))throw Object.assign(Error('TEST unbound wire'),{code:'native-host-agent-wire-unbound'});
   return{exit_code:0,hook_output:{}};
  }
  const mode=process.env.TEST_IPC_DIAGNOSTIC;
  if(mode){
   const marker='PRIVATE_DIAGNOSTIC_MUST_NOT_ESCAPE',error=Object.assign(Error(marker),{code:mode==='other-code'?'native-host-test-other':'native-host-live-ipc-cap'}),touch=()=>{fs.writeFileSync(process.env.TEST_GETTER_CAPTURE,'getter-read');throw Error(marker);};
   let diagnostic={schema_version:1,stage:mode==='queued'?'envelope-queued':'envelope-not-queued'};
   if(mode.startsWith('new-'))diagnostic={schema_version:1,stage:mode==='new-queued'?'envelope-queued':'envelope-not-queued',connected:mode!=='new-not-connected',header_written:mode!=='new-not-connected',challenge_verified:mode==='new-queued'};
   if(mode==='new-bad-type')diagnostic.connected='true';
   if(mode==='new-missing')delete diagnostic.header_written;
   for(const key of ['connected','header_written','challenge_verified'])if(mode==='new-'+key+'-getter')Object.defineProperty(diagnostic,key,{enumerable:true,get:touch});
   if(mode==='extra')diagnostic.raw=marker;
   if(mode==='unknown-stage')diagnostic.stage=marker;
   if(mode==='bad-schema')diagnostic.schema_version=2;
   if(mode==='array')diagnostic=[];
   if(mode==='symbol')diagnostic[Symbol('private')]=marker;
   if(mode==='stage-getter')Object.defineProperty(diagnostic,'stage',{enumerable:true,get:touch});
   if(mode==='schema-getter')Object.defineProperty(diagnostic,'schema_version',{enumerable:true,get:touch});
   if(mode==='inherited-stage')diagnostic=Object.create({stage:'envelope-queued'},{schema_version:{value:1,enumerable:true}});
   if(mode==='projection-throw')diagnostic=new Proxy(diagnostic,{ownKeys:touch});
   if(mode==='property-getter')Object.defineProperty(error,'ipc_diagnostic',{get:touch});
   else if(mode==='inherited-property')Object.setPrototypeOf(error,{ipc_diagnostic:diagnostic});
   else error.ipc_diagnostic=diagnostic;
   if(mode==='write-throw'){const write=process.stderr.write;process.stderr.write=function(value,...args){if(String(value).startsWith('{"schema_version":1,"kind":"forge-native-live-ipc-timeout"'))throw Object.assign(Error(marker),{code:'EPIPE'});return write.call(this,value,...args);};}
   throw error;
  }
  if(process.env.TEST_REPLY==='bad')return{exit_code:0,hook_output:[]};return{exit_code:Number(process.env.TEST_REPLY||0),hook_output:{}};
 };
 exports.collectOriginalHookBootstrap=function(){
  const mode=process.env.TEST_BOOTSTRAP;
  if(mode==='original-hook')throw Object.assign(Error('PRIVATE_BOOTSTRAP_MUST_NOT_ESCAPE'),{code:'native-host-original-hook-required'});
  if(mode==='throw'||mode==='pair-item')throw Object.assign(Error('fixture unavailable'),{code:'native-host-os-observation-refused',os_diagnostic:{action:'process',status:2,spawn_code:null,signal:null,typed_error:'native-host-os-observation-refused',exception_type:'System.InvalidOperationException',hresult:-1,stderr_captured_bytes:0,stderr_captured_sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',stderr_may_be_truncated:false,...(mode==='pair-item'?{item_index:1}:{}),unexpected_field:{unsupported:true}}});
  const value={schema_version:1,kind:'claude-hook-bootstrap',pid:mode==='ok'?process.pid:321,started:mode==='ok'?"fixture-start'quoted":'123456789012345678',exe:process.execPath,exe_sha256:'a'.repeat(64),exe_version:'3.2.41',hook_source:__filename,hook_sha256:'b'.repeat(64),config_dir:process.env.CLAUDE_CONFIG_DIR};
  if(mode==='other-pid')value.pid=322;
  if(mode==='other-started')value.started='123456789012345679';
  if(mode==='other-sha')value.exe_sha256='c'.repeat(64);
  if(mode==='other-hook-sha')value.hook_sha256='d'.repeat(64);
  if(mode==='other-version')value.exe_version='3.2.42';
  if(mode==='other-exe')value.exe=require('path').join(require('path').dirname(process.execPath),'fixture-other.exe');
  if(mode==='other-config')value.config_dir=require('path').join(process.env.CLAUDE_CONFIG_DIR,'other');
  if(mode==='bad-version')value.exe_version='03.2.41';
  if(mode==='extra-field')value.raw='PRIVATE_BOOTSTRAP_MUST_NOT_ESCAPE';
  if(mode==='missing-version')delete value.exe_version;
  if(mode==='digest-object')value.exe_sha256={get toString(){fs.writeFileSync(process.env.TEST_GETTER_CAPTURE,'getter-read');return()=> 'a'.repeat(64);}};
  return value;
 };
 `);
 // Delegate the syntax operation to the actual shared Bridge parser; no copied
 // parser, fake enrollment, capability or lifecycle producer is introduced.
 const actualBridge=fs.realpathSync.native(path.join(__dirname,'forge-native-host-bridge.js'));
 fs.writeFileSync(path.join(installed,'forge-native-host-profile.js'), "if(process.env.TEST_PROFILE_UNAVAILABLE==='1')throw Error('fixture unavailable');module.exports=require("+JSON.stringify(path.join(__dirname,'forge-native-host-profile.js'))+");\n");
 fs.appendFileSync(path.join(installed,'forge-native-host-bridge.js'), '\nexports.validateInitialPrepareCommand=require('+JSON.stringify(actualBridge)+').validateInitialPrepareCommand;\n');
 const transportEnv={...process.env,TEST_TRANSPORT_OWNER:owner,TEST_TRANSPORT_WINDOW:'live',TEST_CAPTURE:captureFile};
 const payload={hook_event_name:'PreToolUse',cwd:owner,session_id:session,tool_name:'Read',tool_input:{file_path:'seed'}};
 const exact=Buffer.from(JSON.stringify(payload,null,2)+'\n');
 function transport(input=exact,extra={},args=['native-live','pre']){
   if(fs.existsSync(captureFile))fs.unlinkSync(captureFile);
   return cp.spawnSync(process.execPath,[installedHook,...args],{cwd:owner,input,encoding:'utf8',timeout:20000,windowsHide:true,maxBuffer:128*1024,env:{...transportEnv,...extra}});
 }
 for(const exit of [0,2]){const r=transport(exact,{TEST_REPLY:String(exit)});assert.equal(r.status,exit,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{});assert(fs.readFileSync(captureFile).equals(exact),'original capture forwarded byte-exact');}
 for(const [input,code] of [[Buffer.from('null'),'native-host-hook-routing'],[Buffer.from('{'),'native-host-hook-json'],[Buffer.from([0xff]),'native-host-hook-utf8'],[Buffer.alloc(2*1024*1024+1,32),'native-host-hook-input-limit']]){
   const r=transport(input);assert.equal(r.status,2);assert(r.stderr.includes(code));assert(!fs.existsSync(captureFile),'invalid capture never invokes relay');assert.deepEqual(JSON.parse(r.stdout),{});
 }
 const inert=transport(exact,{TEST_TRANSPORT_WINDOW:'none',TEST_REPLY:'2'});assert.equal(inert.status,0);assert.deepEqual(JSON.parse(inert.stdout),{});assert(fs.readFileSync(captureFile).equals(exact),'ordinary no-window capture is delegated byte-exact to Bridge DATA, not admitted');
 const unboundWirePayload=Buffer.from(JSON.stringify({...payload,tool_name:'Agent',tool_input:{prompt:'forge-native-agent-input:v1:'+'a'.repeat(64)}})),unboundWire=transport(unboundWirePayload,{TEST_TRANSPORT_WINDOW:'none'});assert.equal(unboundWire.status,2);assert.match(unboundWire.stderr,/native-host-agent-wire-unbound/);assert.deepEqual(JSON.parse(unboundWire.stdout),{});assert(fs.readFileSync(captureFile).equals(unboundWirePayload),'unbound Agent WIRE reaches Bridge DATA refusal, not typed output');
 const literal=value=>'"'+value.split(path.sep).join('/')+'"';
 const inputFile=path.join(lab,'initial-owner-input.json');fs.writeFileSync(inputFile,'{}');
 const prepareCommand=literal(fs.realpathSync.native(process.execPath))+' '+literal(actualBridge)+' prepare --input '+literal(inputFile);
 function noWindowPre(command){return transport(Buffer.from(JSON.stringify({...payload,tool_name:'Bash',tool_input:{command}})),{TEST_TRANSPORT_OWNER:'',TEST_TRANSPORT_WINDOW:'none'});}
 const validPrepare=noWindowPre(prepareCommand);assert.equal(validPrepare.status,0,validPrepare.stderr);assert.deepEqual(JSON.parse(validPrepare.stdout),{});assert.deepEqual(JSON.parse(fs.readFileSync(captureFile)),{...payload,tool_name:'Bash',tool_input:{command:prepareCommand}},'pure syntax acceptance delegates custody to Bridge DATA; it grants no preparation authority');
 const ordinary=noWindowPre('echo ordinary-non-native');assert.equal(ordinary.status,0,ordinary.stderr);assert.deepEqual(JSON.parse(ordinary.stdout),{});assert.deepEqual(JSON.parse(fs.readFileSync(captureFile)),{...payload,tool_name:'Bash',tool_input:{command:'echo ordinary-non-native'}},'ordinary no-owner/no-window data is delegated and inert');
 for(const command of [prepareCommand.replace(/"/g,"'"),'env X=1 '+prepareCommand,prepareCommand+'; echo suffix',prepareCommand+' && echo suffix',prepareCommand+' | cat',prepareCommand+' > redirected',prepareCommand+' --extra yes',prepareCommand.replace(literal(inputFile),'"relative-input.json"')]){
   const denied=noWindowPre(command);assert.equal(denied.status,2,command);assert.match(denied.stderr,/native-host-initial-prepare-command/);assert(!fs.existsSync(captureFile));assert.deepEqual(JSON.parse(denied.stdout),{});
 }
 // Typed client-local stage propagation; no LIVE/SDK capability is supplied.
 const getterCapture=path.join(lab,'diagnostic-getter-read');
 for(const [mode,stage]of [['before','envelope-not-queued'],['queued','envelope-queued']]){
   const r=transport(exact,{TEST_IPC_DIAGNOSTIC:mode,TEST_GETTER_CAPTURE:getterCapture});assert.equal(r.status,2);assert.equal(r.stdout,'{}\n');const lines=r.stderr.trimEnd().split('\n');assert.equal(lines[0],'native-host-live-ipc-cap');assert.equal(lines.length,2);assert.deepEqual(JSON.parse(lines[1]),{schema_version:1,kind:'forge-native-live-ipc-timeout',stage});assert(fs.readFileSync(captureFile).equals(exact));assert(!r.stderr.includes('PRIVATE_DIAGNOSTIC_MUST_NOT_ESCAPE'));
 }
 for(const [mode,flags]of [['new-not-connected',{connected:false,header_written:false,challenge_verified:false}],['new-header',{connected:true,header_written:true,challenge_verified:false}],['new-queued',{connected:true,header_written:true,challenge_verified:true}]]){const r=transport(exact,{TEST_IPC_DIAGNOSTIC:mode,TEST_GETTER_CAPTURE:getterCapture});assert.equal(r.status,2);assert.equal(r.stdout,'{}\n');const lines=r.stderr.trimEnd().split('\n');assert.equal(lines[0],'native-host-live-ipc-cap');assert.equal(lines.length,2);assert.deepEqual(JSON.parse(lines[1]),{schema_version:1,kind:'forge-native-live-ipc-timeout',stage:mode==='new-queued'?'envelope-queued':'envelope-not-queued',...flags});assert(!fs.existsSync(getterCapture));assert(!r.stderr.includes('PRIVATE_DIAGNOSTIC_MUST_NOT_ESCAPE'));}
 for(const mode of ['new-bad-type','new-missing','new-connected-getter','new-header_written-getter','new-challenge_verified-getter','extra','unknown-stage','bad-schema','array','symbol','stage-getter','schema-getter','inherited-stage','property-getter','inherited-property','other-code','write-throw']){
   const r=transport(exact,{TEST_IPC_DIAGNOSTIC:mode,TEST_GETTER_CAPTURE:getterCapture});assert.equal(r.status,2);assert.equal(r.stdout,'{}\n');assert.equal(r.stderr,(mode==='other-code'?'native-host-test-other':'native-host-live-ipc-cap')+'\n');assert(!fs.existsSync(getterCapture),'Diagnostic accessors are never invoked');assert(!r.stderr.includes('PRIVATE_DIAGNOSTIC_MUST_NOT_ESCAPE'));
 }
 // Projection may throw through a Proxy trap; it still cannot replace the refusal.
 const projection=transport(exact,{TEST_IPC_DIAGNOSTIC:'projection-throw',TEST_GETTER_CAPTURE:getterCapture});assert.equal(projection.status,2);assert.equal(projection.stdout,'{}\n');assert.equal(projection.stderr,'native-host-live-ipc-cap\n');assert(fs.existsSync(getterCapture));fs.unlinkSync(getterCapture);
 console.log('PASS native-live IPC diagnostics: legacy2/new5 local facts, original refusal, closed stages/schema, no getters/raw and ignored projection/write errors');

 const badReply=transport(exact,{TEST_REPLY:'bad'});assert.equal(badReply.status,2);assert.match(badReply.stderr,/native-host-live-relay-response/);
 // Real private child; only its stdin error/end interleaving is instrumented.
 // No Source module or retained hook bytes are patched by this test.
 if(fs.existsSync(captureFile))fs.unlinkSync(captureFile);
 const runner="process.argv=[process.execPath,process.argv[1],'native-live','pre'];require('module')._load(process.argv[1],null,true);process.stdin.emit('data',Buffer.from(process.env.TEST_INPUT));process.stdin.emit('error',Object.assign(Error('fixture'),{code:'native-host-test-stdin'}));process.stdin.emit('end');";
 const interrupted=cp.spawnSync(process.execPath,['-e',runner,installedHook],{cwd:owner,encoding:'utf8',timeout:20000,windowsHide:true,env:{...transportEnv,TEST_INPUT:exact.toString()}});
 assert.equal(interrupted.status,2);assert.match(interrupted.stderr,/native-host-test-stdin/);assert.deepEqual(JSON.parse(interrupted.stdout),{});assert(!fs.existsSync(captureFile),'stdin fatal forbids later end dispatch');
 for(const unavailable of [false,true]){
   const envFile=path.join(lab,'session-env-'+unavailable);fs.writeFileSync(envFile,'# preexisting\n');
   const r=transport(Buffer.from(JSON.stringify({hook_event_name:'SessionStart',cwd:lab,session_id:session})),{CLAUDE_ENV_FILE:envFile,TEST_BOOTSTRAP:unavailable?'throw':'ok'},['session-start']);
   assert.equal(r.status,0,r.stderr);const env=fs.readFileSync(envFile,'utf8');assert(env.startsWith('# preexisting\n'));assert(env.includes("export FORGE_CLAUDE_OWNER_SESSION_ID='"+session+"'"));
   assert.equal(env.includes('FORGE_NATIVE_HOST_PID='),!unavailable,'bootstrap failure leaves ordinary identity');
   if(unavailable){
     assert(Buffer.byteLength(r.stderr)<=2048);const diagnostic=JSON.parse(r.stderr.trim());
     assert.equal(diagnostic.kind,'forge-native-bootstrap-refused');assert.equal(diagnostic.code,'native-host-os-observation-refused');assert.equal(diagnostic.provider_called,'unknown');
     assert.equal(diagnostic.os_diagnostic.action,'process');assert.equal(diagnostic.os_diagnostic.status,2);assert.equal(diagnostic.os_diagnostic.exception_type,'System.InvalidOperationException');
     assert(!Object.hasOwn(diagnostic,'message'));assert(!Object.hasOwn(diagnostic.os_diagnostic,'unexpected_field'));
     assert.deepEqual(Object.keys(diagnostic.os_diagnostic).sort(),['action','exception_type','hresult','signal','spawn_code','stderr_captured_bytes','stderr_captured_sha256','stderr_may_be_truncated','status','typed_error'].sort());
   }
   if(!unavailable){assert(env.includes("'fixture-start'\"'\"'quoted'"),'bootstrap shell data is quoted');assert(env.includes("FORGE_NATIVE_HOST_BOOTSTRAP_SOURCE='claude-sessionstart-process-v1'"));}
 }
 // Exactly one visible SessionStart JSON, even alongside a schema warning.
 const noticeEnv=path.join(lab,'notice-env');fs.writeFileSync(noticeEnv,'');
 const noticePayload=Buffer.from(JSON.stringify({hook_event_name:'SessionStart',cwd:lab,session_id:session}));
 const notice=transport(noticePayload,{CLAUDE_ENV_FILE:noticeEnv,TEST_BOOTSTRAP:'original-hook'},['session-start']);assert.equal(notice.status,0);const visible=JSON.parse(notice.stdout);assert.equal(visible.hookSpecificOutput.hookEventName,'SessionStart');assert.match(visible.hookSpecificOutput.additionalContext,/native-host-original-hook-required/);assert.match(visible.hookSpecificOutput.additionalContext,/--hooks-only/);assert(!notice.stdout.includes('PRIVATE_BOOTSTRAP_MUST_NOT_ESCAPE'));assert(!notice.stdout.includes(noticeEnv));assert(fs.readFileSync(noticeEnv,'utf8').includes('FORGE_CLAUDE_OWNER_SESSION_ID'));assert(!fs.readFileSync(noticeEnv,'utf8').includes('FORGE_NATIVE_HOST_PID'));
 fs.mkdirSync(path.join(lab,'.gsd'));fs.writeFileSync(path.join(installed,'forge-doctor.js'),"exports.checkSchema=()=>({ok:false,actual:'old-fixture',expected:'new-fixture'});");
 const combined=transport(noticePayload,{CLAUDE_ENV_FILE:noticeEnv,TEST_BOOTSTRAP:'original-hook'},['session-start']);assert.equal(combined.status,0);const both=JSON.parse(combined.stdout).hookSpecificOutput.additionalContext;assert.match(both,/native-host-original-hook-required/);assert.match(both,/old-fixture/);assert.match(both,/new-fixture/);assert(!combined.stdout.includes('PRIVATE_BOOTSTRAP_MUST_NOT_ESCAPE'));
 fs.rmSync(path.join(lab,'.gsd'),{recursive:true});fs.unlinkSync(path.join(installed,'forge-doctor.js'));
 const invalidCarrier=transport(noticePayload,{CLAUDE_ENV_FILE:'relative-private'},['session-start']);assert.equal(invalidCarrier.status,0);assert.match(JSON.parse(invalidCarrier.stdout).hookSpecificOutput.additionalContext,/native-host-bootstrap-unavailable/);assert(!invalidCarrier.stdout.includes('relative-private'));
 console.log('PASS SessionStart named sanitized notice, combined single JSON and invalid-carrier early return; no settings repair or host authority');
 // Actual installed hook/canonical bridge DATA coherence; no LIVE capability.
 const Module=require('module'),bridgeRaw=fs.readFileSync(actualBridge),bridgeCopy=new Module(actualBridge+'#carrier-data',module);
 bridgeCopy.filename=actualBridge;bridgeCopy.paths=Module._nodeModulePaths(path.dirname(actualBridge));
 bridgeCopy._compile(bridgeRaw.toString('utf8')+'\nmodule.exports.__carrier={canonicalPrepareSessionExports,parseObservedPrepareBody};\n',actualBridge);
 const carrierData=bridgeCopy.exports.__carrier,canonicalBootstrap={pid:321,started:'123456789012345678',exe:process.execPath,exe_sha256:'a'.repeat(64),exe_version:'3.2.41',hook:path.join(installed,'forge-native-host-bridge.js'),hook_sha256:'b'.repeat(64),config:process.env.CLAUDE_CONFIG_DIR};
 const canonicalExports=carrierData.canonicalPrepareSessionExports({hostRuntime:'claude',sessionId:session},canonicalBootstrap),nativeBlock='\n'+canonicalExports.replace(/\n:$/,'\n');
 function startSession(file,mode='canonical',id=session,extra={}){
  return transport(Buffer.from(JSON.stringify({hook_event_name:'SessionStart',cwd:lab,session_id:id})),{CLAUDE_ENV_FILE:file,TEST_BOOTSTRAP:mode,...extra},['session-start']);
 }
 function freshEnv(name,contents=''){const file=path.join(lab,name);fs.writeFileSync(file,contents,{flag:'wx'});return file;}
 const coherent=freshEnv('carrier-coherence'),first=startSession(coherent);assert.equal(first.status,0,first.stderr);assert.equal(fs.readFileSync(coherent,'utf8'),nativeBlock);assert.equal(first.stderr,'');assert.equal(first.stdout,'');
 const repeated=startSession(coherent);assert.equal(repeated.status,0,repeated.stderr);assert.equal(repeated.stderr,'');assert.equal(fs.readFileSync(coherent,'utf8'),nativeBlock,'identical SessionStart appends nothing');
 if(process.platform==='win32'){
  const body="source /c/fixture/shell-snapshots/snapshot-bash-1234567890123-Abc123.sh 2>/dev/null || true && export TEMP='C:/fixture/tmp' TMP='C:/fixture/tmp' && "+canonicalExports+" && shopt -u extglob 2>/dev/null || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && eval '"+prepareCommand+"' < /dev/null && pwd -P >| /c/fixture/tmp/claude-ab12-cwd";
  assert.equal(carrierData.parseObservedPrepareBody(body,{input:inputFile,node_exe:fs.realpathSync.native(process.execPath),session_exports:canonicalExports}).session_exports_sha256,crypto.createHash('sha256').update(canonicalExports).digest('hex'));
 }
 // These transport doubles carry no original-producer resume provenance.
 // Their PID/start divergence remains a conflict; the real-function DATA cases above cover an attested ended-generation resume.
 for(const mode of ['other-pid','other-started','other-sha','other-hook-sha','other-version','other-exe','other-config','other-session']){
  const file=freshEnv('conflict-'+mode);assert.equal(startSession(file).status,0);const original=fs.readFileSync(file,'utf8');
  const result=startSession(file,mode==='other-session'?'canonical':mode,mode==='other-session'?session+'-other':session);assert.equal(result.status,0,result.stderr);
  const after=fs.readFileSync(file,'utf8');assert(after.startsWith(original));assert.equal((after.match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,1);
  const diagnostic=JSON.parse(result.stderr.trim());assert.equal(diagnostic.code,'native-host-session-pin-conflict');assert(!result.stderr.includes(file));assert(!result.stderr.includes(process.execPath));
  const context=JSON.parse(result.stdout).hookSpecificOutput.additionalContext;assert.match(context,/sessão NOVA/);assert.match(context,/sem --resume nem --fork-session/);assert.match(context,/Não apague nem reescreva o carrier/);assert(!context.includes('--hooks-only'));assert(!context.includes(file));assert(!context.includes(process.execPath));assert(!context.includes('PRIVATE_BOOTSTRAP_MUST_NOT_ESCAPE'));
  if(mode==='other-sha'){fs.mkdirSync(path.join(lab,'.gsd'));fs.writeFileSync(path.join(installed,'forge-doctor.js'),"exports.checkSchema=()=>({ok:false,actual:'old-pin-schema',expected:'new-pin-schema'});");try{const combined=startSession(file,mode);assert.equal(combined.status,0);const one=JSON.parse(combined.stdout).hookSpecificOutput.additionalContext;assert.match(one,/native-host-session-pin-conflict/);assert.match(one,/sessão NOVA/);assert.match(one,/old-pin-schema/);assert.match(one,/new-pin-schema/);assert(!combined.stdout.includes(file));assert(!combined.stdout.includes('PRIVATE_BOOTSTRAP_MUST_NOT_ESCAPE'));}finally{fs.rmSync(path.join(lab,'.gsd'),{recursive:true});fs.unlinkSync(path.join(installed,'forge-doctor.js'));}}

 }
 for(const contents of ["export FORGE_NATIVE_HOST_UNKNOWN='private'\n","export FORGE_NATIVE_HOST_UNKNOWN='private'\n"+nativeBlock]){
  const file=freshEnv('foreign-native-'+crypto.randomBytes(4).toString('hex'),contents),result=startSession(file);assert.equal(result.status,0);assert.equal(JSON.parse(result.stderr.trim()).code,'native-host-session-pin-conflict');assert.equal((fs.readFileSync(file,'utf8').match(/export FORGE_NATIVE_HOST_PID=/g)||[]).length,contents.includes('FORGE_NATIVE_HOST_PID=')?1:0);
 }
 const newSession=freshEnv('new-session-own-pin'),own=startSession(newSession,'other-version',session+'-new');assert.equal(own.status,0,own.stderr);assert(fs.readFileSync(newSession,'utf8').includes("FORGE_NATIVE_HOST_EXE_VERSION='3.2.42'"));
 for(const mode of ['bad-version','extra-field','missing-version','digest-object']){
  const file=freshEnv('shape-'+mode),result=startSession(file,mode,session,{TEST_GETTER_CAPTURE:getterCapture});assert.equal(result.status,0);assert(!fs.readFileSync(file,'utf8').includes('FORGE_NATIVE_HOST_PID='));assert(fs.readFileSync(file,'utf8').includes('FORGE_CLAUDE_OWNER_SESSION_ID='));assert.equal(JSON.parse(result.stderr.trim()).kind,'forge-native-bootstrap-refused');assert(!fs.existsSync(getterCapture),'non-string digest never coerces a getter');assert(!result.stderr.includes('PRIVATE_BOOTSTRAP_MUST_NOT_ESCAPE'));
 }
 const unavailableFile=freshEnv('profile-unavailable'),unavailable=startSession(unavailableFile,'canonical',session,{TEST_PROFILE_UNAVAILABLE:'1'});assert.equal(unavailable.status,0);assert(!fs.readFileSync(unavailableFile,'utf8').includes('FORGE_NATIVE_HOST_PID='));assert.equal(JSON.parse(unavailable.stderr.trim()).kind,'forge-native-bootstrap-refused');
 const pairFile=freshEnv('pair-diagnostic'),pairResult=startSession(pairFile,'pair-item');assert.equal(pairResult.status,0);const pairDiagnostic=JSON.parse(pairResult.stderr.trim());assert.equal(pairDiagnostic.os_diagnostic.action,'process');assert.equal(pairDiagnostic.os_diagnostic.item_index,1);assert(!Object.hasOwn(pairDiagnostic.os_diagnostic,'unexpected_field'));
 assert.equal(crypto.createHash('sha256').update(fs.readFileSync(actualBridge)).digest('hex'),crypto.createHash('sha256').update(bridgeRaw).digest('hex'));
 console.log('PASS original installed SessionStart: version shape/profile, canonical carrier/parser, identical repetition, pin conflicts, fresh session, getter refusal and closed pair diagnostic; DATA only');
 console.log('PASS hook-only LIVE bounds, replies, stdin fatal/end, byte custody and optional bootstrap; no live authority assertion');
}finally{assert.equal(path.dirname(lab),fs.realpathSync.native(os.tmpdir()));fs.rmSync(lab,{recursive:true,force:true});}
