'use strict';
// Issue 562: a retained live Bridge owner that outlives its Claude host must
// release ONLY the coordination window, and only after it observed the exact
// host identity and every observed descendant gone. Pure decision + activity
// proof checks; no live host, provider or operator project is touched.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const saved={...process.env},root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'forge-host-exit-')));
for(const key of ['HOME','USERPROFILE','CODEX_HOME','CLAUDE_CONFIG_DIR','FORGE_HOME']){process.env[key]=path.join(root,key.toLowerCase());fs.mkdirSync(process.env[key],{recursive:true});}
const bridge=require('./forge-native-host-bridge'),activity=require('./forge-protected-owner-activity'),roots=require('./forge-code-roots');
const {hostExitStep,checkedHostExitCensus,hostExitProof,releaseOnHostExit,startHostExitSupervisor,HOST_EXIT_MIN_SPAN_MS}=bridge.hostExitInternals;
const census=(host_present,descendants=[])=>({kind:'native-host-exit-census-v1',host_present,descendants});
const session='00000000-0000-4000-8000-0000000000a1',bootstrap={pid:4242,started:'134406299326633580'};
function fakeRow(extra={}){return{dispatch:'native-dispatch-a',directory:path.join(root,'spool-missing'),enrollment:{live:true,bootstrap,observation:{host_session:session}},...extra};}
async function main(){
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
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{process.env=saved;fs.rmSync(root,{recursive:true,force:true});});
