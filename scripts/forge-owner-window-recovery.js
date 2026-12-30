'use strict';

// Owner-side recovery only. Files are evidence, never writer/decision authority.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const roots=require('./forge-code-roots'),windows=require('./forge-owner-transport-window'),runs=require('./forge-runs');
const adapters=new WeakMap(),digest=roots.digest;
const REJECTED_PREPARATION = 'rejected-readonly-preparation-coordination-v1';
const NESTED_SVN_PLAN = 'nested-svn-plan-rejection-v1';
function fail(code){throw Object.assign(new Error(code),{code});}
function read(file,limit=65536,optional=false){
 try{
  let cursor=path.parse(path.resolve(file)).root;
  for(const part of path.resolve(file).slice(cursor.length).split(path.sep)){cursor=path.join(cursor,part);if(fs.lstatSync(cursor).isSymbolicLink())fail('owner-window-evidence-link');}
  const stat=fs.lstatSync(file);if(!stat.isFile()||stat.size>limit)fail('owner-window-evidence-unmeasured');
  const result=require('./forge-autonomy-sources').readBoundedStableFile(file,limit,{expectedReal:fs.realpathSync.native(file)});
  if(result.error)fail('owner-window-evidence-changed');return result.buffer;
 }catch(error){if(optional&&error.code==='ENOENT')return null;throw error;}
}
function identity(directory){const stat=fs.statSync(directory,{bigint:true});return digest({path:roots.key(directory),dev:String(stat.dev),ino:String(stat.ino),birth:String(stat.birthtimeNs)});}
function gitIndexState(directory){
 const ownership=require('./forge-isolation').batchIndexIdentity(directory);if(!ownership)fail('owner-window-index-unmeasured');
 const git=require('./forge-git-process').git,options={encoding:'buffer',maxBuffer:32*1024*1024,env:{GIT_OPTIONAL_LOCKS:'0'}};
 const main=read(ownership.path,32*1024*1024,true),shared=git(directory,['-c','core.fsmonitor=false','rev-parse','--shared-index-path'],options).toString('utf8').trim();
 const sharedFile=shared?path.resolve(directory,shared):null,sharedBytes=sharedFile?read(sharedFile,32*1024*1024):null;
 const entries=git(directory,['-c','core.fsmonitor=false','ls-files','--stage','-z'],options);
 return{ownership,index_sha256:main?digest(main):'absent',shared_index_sha256:sharedBytes?digest(sharedBytes):'absent',entries_sha256:digest(entries)};
}
function pathMetadata(directory,relative){
 const absolute=path.resolve(directory,relative);if(!roots.within(directory,absolute))fail('owner-window-path-unmeasured');
 const parts=path.relative(directory,absolute).split(path.sep);let cursor=directory;
 for(let i=0;i<parts.length;i++){
  cursor=path.join(cursor,parts[i]);let stat;
  try{stat=fs.lstatSync(cursor);}catch(error){if(error.code==='ENOENT')return{path:relative,kind:'absent'};throw error;}
  const last=i===parts.length-1,kind=stat.isSymbolicLink()?'symlink':stat.isDirectory()?'directory':stat.isFile()?'file':'other';
  const row={path:relative,kind,mode:stat.mode&0o777,...(kind==='symlink'?{link_sha256:digest(fs.readlinkSync(cursor))}:{})};
  if(last)return row;
  if(kind!=='directory')return{...row,kind:'blocked-'+kind,ancestor:path.relative(directory,cursor)};
 }
 fail('owner-window-path-unmeasured');
}
function stableSnapshot(root){
 const snapshot=require('./forge-surgical-reset').captureAttemptSnapshot(root.path);
 let index=null;if(snapshot.vcs==='git'){
  index=gitIndexState(root.path);if(digest(index)!==digest(gitIndexState(root.path)))fail('owner-window-index-unstable');
 }
 return{root_id:root.id,path:root.path,identity_sha256:root.identity_sha256,vcs:snapshot.vcs,start_sha:snapshot.start_sha,
  pre_dirty:[...snapshot.pre_dirty].sort((a,b)=>a.path.localeCompare(b.path)),
  worktree_metadata:snapshot.pre_dirty.map(entry=>pathMetadata(root.path,entry.path)).sort((a,b)=>a.path.localeCompare(b.path)),
  ...(index?{git_index:index}:{}),...(snapshot.svn_state?{svn_state_sha256:digest(snapshot.svn_state)}:{})};
}
// DATA measurement only; never enrollment, ownership transfer or a writer proof.
function measurePreparationCodeState({owner,request}){
 owner=roots.realDirectory(owner);const q=require('./forge-task-preparation').validateRequest(request);
 if(roots.key(roots.realDirectory(q.contextRoot||q.cwd))!==roots.key(owner))fail('owner-window-request-mismatch');
 const run=JSON.parse(read(runs.runFile(owner,q.taskId)));
 if(run.id!==q.taskId||run.kind!=='task'||!['claude','codex'].includes(run.host_runtime)||typeof run.session_id!=='string')fail('owner-window-run-binding-mismatch');
 const contract=q.execution_contract||roots.singleContract(owner,q.cwd);roots.validateContract(contract,{revalidate:true});
 const census=require('./forge-owner-recovery-roots').measure({owner,contract,run});
 return{execution_contract_sha256:digest(contract),worktree_bindings:census.bindings,
  code_states:census.roots.map(root=>stableSnapshot(root)).sort((a,b)=>a.root_id.localeCompare(b.root_id))};
}

function rejectedReadOnlyPlan(q, receipt, ownerSurface) {
 const failure=receipt?.failure, reference=receipt?.provisional_terminal, final=receipt?.final_evidence;
 if(q.phase!=='plan'||receipt?.phase!=='failed'||receipt.route?.worker_mode!=='sidecar'
  ||receipt.route?.resolved_worker_engine!=='claude'||failure?.reason_code!=='claude-invalid-result'
  ||failure.diagnostic?.reason!=='typed-standalone-preparation-structured-fields'
  ||failure.diagnostic.observation?.process_exit_observed!==true||reference?.state!=='unvalidated'
  ||reference.audit!=='closed-success-unjoined'||final?.transport!=='claude-cli'
  ||!receipt.preparation_surface||ownerSurface!==digest(receipt.preparation_surface)
  ||['result','returned','saved_result','saved_candidate','candidate'].some(key=>receipt[key]!=null))return null;
 const task=require('./forge-task-preparation'),artifact=task.requiredArtifact(q);
 if(receipt.before_state?.[artifact]!==null||fs.existsSync(path.resolve(q.contextRoot||q.cwd,artifact)))return null;
 try{
  const {payload,close_sha256}=require('./forge-claude-provisional').inspectClosedTerminal(reference);
  const {binding,terminal,metadata,pid}=payload,value=terminal.structured_output,tools=metadata.observation?.tool_activity;
  const subagents=terminal.subagent_stats;
  if(!Number.isSafeInteger(pid)||pid<=0||binding.dispatch_id!==q.dispatchId||binding.phase!==q.phase
   ||binding.request_sha256!==final.request?.sha256||binding.context_sha256!==final.context?.sha256
   ||binding.model!==final.model_sent||binding.effort!==final.effort||payload.original_reason!==failure.reason_code
   ||terminal.subtype!=='success'||terminal.is_error!==false||tools?.write!==0||tools?.shell!==0
   ||subagents?.spawned!==0||subagents.started_in_background!==0
   ||value?.status!=='done'||value.questions?.length!==0||value.artifacts?.length!==1||value.artifacts[0].path!==artifact
   ||task.inspectPhaseContent('plan',q.taskId,value.artifacts[0].content).reason!=='structured-fields')return null;
  return{worker_pid:pid,terminal_sha256:reference.sha256,close_sha256};
 }catch{return null;}
}

function measureNestedSvnPlanRejection(owner, request, receipt, prep) {
 const failure = receipt?.failure;
 const final = receipt?.final_evidence;
 const candidate = receipt?.saved_candidate;
 const returned = candidate?.result;
 if (request.phase !== 'plan' || request.execution_contract || receipt?.phase !== 'failed'
     || failure?.reason_code !== 'root-checkout-required' || failure.provider_called !== true
     || failure.recovery !== 'operator-required' || receipt.route?.worker_mode !== 'sidecar'
     || receipt.route.resolved_worker_engine !== 'claude' || receipt.route.host_runtime !== request.hostRuntime
     || final?.stage !== 'returned' || final.provider_called !== true || final.transport !== 'claude-cli'
     || final.scope !== request.scope || final.phase !== 'plan' || final.unit_type !== 'plan-milestone'
     || final.dispatch_id !== request.dispatchId || final.host !== request.hostRuntime || final.worker !== 'claude'
     || !/^[a-f0-9]{64}$/.test(final.request?.sha256 || '')
     || returned?.status !== 'done' || returned.questions?.length !== 0 || returned.artifacts?.length !== 1
     || candidate.plan_sha256 != null || candidate.sha256 !== digest(returned)) return null;
 const artifact = prep.requiredArtifact(request);
 if (returned.artifacts[0].path !== artifact || receipt.before_state?.[artifact] !== null
     || Object.keys(receipt.before_state).length !== 1 || fs.existsSync(path.resolve(owner, artifact))
     || !prep.inspectPhaseContent('plan', request.taskId, returned.artifacts[0].content).ok) return null;
 const cwd = roots.realDirectory(request.cwd);
 if (roots.key(cwd) !== roots.key(owner)) return null;
 const svn = require('child_process').spawnSync('svn', ['info', '--show-item', 'wc-root', '--', cwd + '@'], {
   cwd, encoding: 'utf8', windowsHide: true, timeout: 15000,
 });
 if (svn.status !== 0 || !svn.stdout.trim()) return null;
 const checkout = roots.realDirectory(svn.stdout.trim());
 if (roots.key(checkout) === roots.key(cwd) || !roots.within(checkout, cwd)) return null;
 // This is only the checkout census for coordination recovery. The original
 // request and its failed candidate retain their original execution scope.
 return {
   contract: roots.singleContract(owner, checkout),
   retained: { candidate_sha256: candidate.sha256, returned_request_sha256: final.request.sha256 },
 };
}

function measureTask({owner,request,receiptCopy,svnSnapshotLimits}){
 owner=roots.realDirectory(owner);const prep=require('./forge-task-preparation'),q=prep.validateRequest(request),fingerprint=prep.preparationRequestFingerprint(q);
 if(roots.key(roots.realDirectory(q.contextRoot||q.cwd))!==roots.key(owner))fail('owner-window-request-mismatch');
 const runBytes=read(runs.runFile(owner,q.taskId)),run=JSON.parse(runBytes);
 if(run.id!==q.taskId||run.kind!=='task'||!['claude','codex'].includes(run.host_runtime)||typeof run.session_id!=='string')fail('owner-window-run-binding-mismatch');
 const evidence=require('./forge-owner-recovery-receipt').measure({owner,request:q,fingerprint,receiptCopy,read}),receipt=evidence.receipt;
 let contract = q.execution_contract, nested = null;
 if (!contract) {
  try { contract = roots.singleContract(owner, q.cwd); }
  catch (error) {
   if (error.code !== 'root-checkout-required') throw error;
   nested = measureNestedSvnPlanRejection(owner, q, receipt, prep);
   if (!nested) throw error;
   contract = nested.contract;
  }
 }
 if (svnSnapshotLimits !== undefined && !nested) fail('owner-window-svn-snapshot-policy-unsupported');
 roots.validateContract(contract,{revalidate:true});
 const census=require('./forge-owner-recovery-roots').measure({owner,contract,run});
 const custody=require('./forge-preparation-custody-profile');
 const channels=custody.eligible(receipt)?custody.inspectChannels({request:q,read}):null,limited=channels!==null&&!channels.candidate;
 const ownerSurface = limited ? null : digest(require('./forge-task-execution').protectedSnapshot(owner));
 if (nested && (!receipt.preparation_surface || ownerSurface !== digest(receipt.preparation_surface))) fail('owner-window-surface-drift');
 const surface=limited?custody.measure({owner,request:q,receipt,census,read}):{
  owner_surface_sha256:ownerSurface,
  code_states:nested?executionCodeStates(census,svnSnapshotLimits,false,NESTED_SVN_PLAN):census.roots.map(root=>stableSnapshot(root)).sort((a,b)=>a.root_id.localeCompare(b.root_id))};
 const rejected=limited?null:rejectedReadOnlyPlan(q,receipt,surface.owner_surface_sha256);
 const scope={schema_version:limited?2:1,owner,task_id:q.taskId,dispatch_id:q.dispatchId,previous_host_runtime:run.host_runtime,previous_host_session_sha256:digest(run.session_id),owner_identity_sha256:identity(owner),run_sha256:digest(runBytes),request_sha256:fingerprint,
  receipt:evidence.reference,worktree_bindings:census.bindings,
  ...surface,...(channels?.candidate?{retained_candidate_channels:channels}:{}),
  ...(rejected?{measurement_profile:REJECTED_PREPARATION,rejected_terminal:rejected}:{}),
  ...(nested ? { measurement_profile: NESTED_SVN_PLAN, retained_plan: nested.retained,
    ...(svnSnapshotLimits ? { svn_snapshot_limits: svnSnapshotLimits } : {}) } : {})};
 return{owner,run,request:q,receipt,scope};
}
// Execution recovery is a separate measurement, not a preparation waiver. It
// can release only the external coordination fence; all execution evidence,
// lease/claim authority and pending questions remain exactly as observed.
// Native orphan measurement is coordination data, never Native admission or join proof.
function measureNativeRelay(binding,q,contract,metadata,exactRead){
 // The bridge writes these attempt/pointer digests with its own key-sorted
 // digest (bridgeDigest), not roots.digest: compare each in the producer's form.
 const ref=binding.native_host_relay,{LIMIT:limit,measureNativeSvnCensusSpool,bridgeDigest:stable}=require('./forge-native-host-bridge');
 if(!ref||ref.protocol_version!==1||ref.kind!=='native-host-live-relay'||ref.profile_id!=='claude-agent-files-foreground-v1'
   ||typeof ref.directory!=='string'||!path.isAbsolute(ref.directory)||typeof ref.endpoint!=='string'||ref.endpoint.length>4096
   ||ref.dispatch_id!==q.dispatchId||ref.request_sha256!==digest(q)||ref.host_session_sha256!==binding.host_session_sha256
   ||typeof ref.attempt_id!=='string'||!/^[A-Za-z0-9._-]{1,160}$/.test(ref.attempt_id)
   ||!Number.isSafeInteger(metadata?.holder_pid)||metadata.holder_pid<=0||typeof metadata.generation!=='string')fail('owner-window-native-relay-mismatch');
 const parseNative=(name,max)=>{const file=path.join(ref.directory,name),bytes=exactRead(file,max,true);if(bytes===null)fail('owner-window-native-evidence-required');let value;try{value=JSON.parse(bytes);}catch{fail('owner-window-native-evidence-invalid');}if(!value||typeof value!=='object'||Array.isArray(value))fail('owner-window-native-evidence-invalid');return{file,bytes,value};};
 // Read through the ORIGINAL path first: read rejects every linked ancestor.
 const attempt=parseNative('attempt.json',limit.header),directory=roots.realDirectory(ref.directory),stat=fs.statSync(directory),directoryIdentity=identity(directory),pointer=parseNative('agent-input-pointer.json',limit.header),sealed=parseNative('sealed-invocation.json',limit.body),p=pointer.value,t=attempt.value,v=sealed.value;
 if(t.schema_version!==1||path.resolve(t.directory||'')!==path.resolve(ref.directory)||t.endpoint!==ref.endpoint
   ||t.attempt_id!==ref.attempt_id||t.dispatch_id!==q.dispatchId||t.request_sha256!==digest(q)||t.run_id!==q.runId
   ||t.host_session_sha256!==binding.host_session_sha256||t.execution_contract_sha256!==stable(contract)
   ||t.claim_generation!==q.claim.generation||t.begin_checksum!==binding.begin_sha256||t.lease_generation!==binding.lease_generation
   ||t.channel_identity_sha256!==stable({directory:ref.directory,dev:stat.dev,ino:stat.ino,attempt_id:ref.attempt_id}))fail('owner-window-native-attempt-mismatch');
 if(p.schema_version!==1||p.kind!=='native-host-agent-input-pointer-v1'||typeof p.nonce!=='string'||!/^[a-f0-9]{64}$/.test(p.nonce)
   ||p.attempt_id!==ref.attempt_id||p.dispatch_id!==q.dispatchId||p.request_sha256!==digest(q)||p.host_session_sha256!==binding.host_session_sha256
   ||p.claim_generation!==q.claim.generation||p.begin_checksum!==binding.begin_sha256||p.lease_generation!==binding.lease_generation
   ||!Number.isSafeInteger(p.host_pid)||p.host_pid<=0||typeof p.host_started!=='string'||!/^[A-Za-z0-9_.:-]{1,160}$/.test(p.host_started)
   ||typeof p.source_sha256!=='string'||!/^[a-f0-9]{64}$/.test(p.source_sha256)||p.sealed_file!=='sealed-invocation.json'
   ||p.sealed_bytes!==sealed.bytes.length||p.sealed_sha256!==digest(sealed.bytes))fail('owner-window-native-pointer-mismatch');
 if(v.schema_version!==1||v.dispatch_id!==q.dispatchId||v.tool!=='Agent'||!v.arguments||typeof v.arguments!=='object'||Array.isArray(v.arguments)
   ||v.invocation_sha256!==t.invocation_sha256||v.binding?.invocation_sha256!==v.invocation_sha256
   ||v.binding?.dispatch_id!==q.dispatchId||v.binding?.request_sha256!==digest(q)||v.binding?.arguments_sha256!==digest(v.arguments)
   ||p.effective_arguments_sha256!==stable(v.arguments)||p.raw_arguments_sha256!==stable({...v.arguments,prompt:'forge-native-agent-input:v1:'+p.nonce}))fail('owner-window-native-seal-mismatch');
 const names=fs.readdirSync(directory).sort();if(names.length>limit.evidence+limit.checkpoints+limit.candidates+limit.returns+16)fail('owner-window-native-channel-bound');
 let total=0,snapshotTotal=0;
 const channels=names.map(name=>{
  const file=path.join(directory,name),st=fs.lstatSync(file);
  if(process.platform!=='win32'&&name==='owner.sock'&&st.isSocket()&&!st.isSymbolicLink())return{file,kind:'socket',identity_sha256:digest({dev:st.dev,ino:st.ino})};
  const snapshot=measureNativeSvnCensusSpool(file,limit.snapshotAggregate-snapshotTotal);
  if(snapshot){snapshotTotal+=snapshot.bytes;return snapshot;}
  const bytes=exactRead(file,limit.aggregate);total+=bytes.length;
  if(total>limit.aggregate)fail('owner-window-native-channel-bound');
  return{file,kind:'file',sha256:digest(bytes),bytes:bytes.length};
 });
 if(digest(fs.readdirSync(directory).sort())!==digest(names)||identity(directory)!==directoryIdentity||identity(roots.realDirectory(ref.directory))!==directoryIdentity)fail('owner-window-native-evidence-changed');
 for(const row of [attempt,pointer,sealed])if(channels.find(c=>c.file===path.join(directory,path.basename(row.file)))?.sha256!==digest(row.bytes))fail('owner-window-native-evidence-changed');
 return{directory,directory_identity_sha256:identity(directory),reference_sha256:digest(ref),attempt_sha256:digest(attempt.bytes),pointer_sha256:digest(pointer.bytes),sealed_sha256:digest(sealed.bytes),host_pid:p.host_pid,host_started:p.host_started,relay_owner_pid:metadata.holder_pid,relay_lock_generation:metadata.generation,channels};
}
function readSvnSnapshotLimits(value){
 if(value===undefined)return undefined;
 const {SVN_STRICT_POLICY,SVN_COORDINATION_MAX_TIMEOUT_MS}=require('./forge-vcs');
 if(!value||typeof value!=='object'||Array.isArray(value))fail('svn-snapshot-policy-invalid');
 const entries=Object.entries(value);
 if(!entries.length||entries.some(([name,limit])=>!Number.isSafeInteger(limit)||limit<1
   ||(name==='timeoutMs'?limit>SVN_COORDINATION_MAX_TIMEOUT_MS:!Object.hasOwn(SVN_STRICT_POLICY,name))))fail('svn-snapshot-policy-invalid');
 return Object.fromEntries(entries.sort(([a],[b])=>a.localeCompare(b)));
}
function executionCodeStates(census,limits,native,measurementProfile='milestone-execution-coordination-v1'){
 return census.roots.map(root=>{
  if(native||root.vcs!=='svn')return stableSnapshot(root);
  try{
   const snapshot=require('./forge-surgical-reset').captureSvnCoordinationSnapshot(root.path,limits);
   return{root_id:root.id,path:root.path,identity_sha256:root.identity_sha256,vcs:'svn',
    start_sha:snapshot.start_sha,svn_state_sha256:digest(snapshot.svn_state)};
  }
  catch(error){
   if(['svn-snapshot-limit','svn-snapshot-timeout'].includes(error.code)&&error.diagnostic){
    error.ownerWindowSnapshot={measurement_profile:measurementProfile,root_id:root.id,snapshot_diagnostic:error.diagnostic};
   }
   throw error;
  }
 }).sort((a,b)=>a.root_id.localeCompare(b.root_id));
}
function measureExecution({owner,request,receiptCopy,binding,metadata,bootWitness,svnSnapshotLimits}){
 if(receiptCopy!==undefined)fail('owner-window-execution-receipt-copy-unsupported');
 const attempt=require('./forge-attempt-recovery'),side=require('./forge-unit-sidecar'),controller=require('./forge-unit-controller'),lease=require('./forge-unit-lease');
 const q=attempt.canonicalRequest(request),unit=`execute-task/${q.taskId}`,native=binding.coordination==='native-host-profile-v1';
 if(request.scope!=='milestone'||request.phase!=='execute'||q.unitType!=='execute-task'||!/^T\d+(?:\.\d+)?$/.test(q.taskId||'')
   ||!/^S\d{2,}$/.test(q.sliceId||'')||!require('./forge-ids').isValid(q.milestoneId)||q.runId!==q.milestoneId
   ||q.ownerBroker||q.memberHandle!==undefined||q.batch_id!==undefined||(!native&&q.route?.worker_mode!=='sidecar')
   ||(native&&(q.route?.worker_mode!=='native'||q.route?.host_runtime!=='claude'||q.route?.resolved_worker_engine!=='claude'||q.route?.dispatch_allowed!==true||binding.host_runtime!=='claude'))
   ||roots.key(roots.realDirectory(q.contextRoot))!==roots.key(owner)||!q.execution_contract)fail('owner-window-execution-scope-mismatch');
 const exactRead=(file,limit=65536,optional=false)=>{const bytes=read(file,limit,optional);if(bytes&&fs.lstatSync(file).nlink!==1)fail('owner-window-evidence-link');return bytes;};
 const runBytes=exactRead(runs.runFile(owner,q.runId)),run=JSON.parse(runBytes),contract=roots.validateContract(q.execution_contract,{owner,revalidate:true});
 if(run.id!==binding.task_id||run.id!==q.runId||run.kind!=='milestone'||run.active!==true
   ||run.host_runtime!==binding.host_runtime||q.route?.host_runtime!==binding.host_runtime
   ||digest(run.session_id||'')!==binding.host_session_sha256||run.batch_locator)fail('owner-window-run-binding-mismatch');
 if(digest(run.write_claim)!==digest(q.claim))fail('owner-window-execution-claim-mismatch');
 require('./forge-write-claim').validateHeldClaim(run.write_claim);
 if(q.claim?.schema_version!==2||!q.claim.generation||!q.claim.paths.length||q.claim.unit!==unit
   ||digest(q.claim.execution_contract)!==digest(contract))fail('owner-window-execution-claim-mismatch');
 if(!native)side.validateRecoveryRequest(q);
 const plan=exactRead(q.planFile,2*1024*1024),planHash=digest(plan);
 if(native){
  // Validate retained coordination, not a new Native launch. The ordinary
  // Sidecar validator's executionCapability requires a live Native invocation
  // witness, which an orphan reader must never fabricate or recreate.
  const checked=roots.validatePlan(plan.toString('utf8'),contract),custody=require('./forge-write-claim');
  roots.claimGroups(q.claim);
  if(!custody.ordinaryRetainedProjection(run,contract)
    ||(checked.writes.some(p=>!q.claim.paths.some(c=>roots.covers(c,p)))&&!custody.coversRetainedExecution(run,contract,checked.writes)))fail('owner-window-native-claim-mismatch');
  const gateBytes=exactRead(q.planFile.replace(/-PLAN\.md$/,'-PLAN-GATE.md'),2*1024*1024,true),gate=gateBytes?.toString('utf8')||'';
  if(!/^status:\s*approved\s*$/m.test(gate)&&!(q.gates?.plan==='skipped'&&q.gates?.planSkipReason==='interactive-off')&&!require('./forge-task-execution').autoGateAllowed(q))fail('owner-window-native-plan-gate-required');
  const approvedHash=gate.match(/^plan_sha256:\s*([a-f0-9]{64})\s*$/m)?.[1];if(approvedHash&&approvedHash!==planHash)fail('owner-window-native-plan-gate-stale');
  if(q.gates?.claim!=='proceed'||!['passed','not-applicable'].includes(q.gates?.security))fail('owner-window-native-gates-required');
  if(q.gates.security==='passed'&&(!q.securityFile||!exactRead(q.securityFile,2*1024*1024).toString('utf8').trim()))fail('owner-window-native-security-required');
 }
 const leaseFile=lease.leaseFile(owner,unit),leaseBytes=exactRead(leaseFile),held=JSON.parse(leaseBytes);
 const begin=controller.lookupRecord(owner,'transaction',binding.begin_key);
 if(!lease.validRecord(held,unit)||held.generation!==binding.lease_generation||digest(held.owner_token)!==binding.owner_token_sha256
   ||held.request_id!==binding.begin_key||held.host_runtime!==binding.host_runtime
   ||!begin||begin.action!=='begin'||begin.phase!=='committed'||begin.unit?.key!==unit||begin.milestone!==q.milestoneId
   ||begin.after?.state?.active_slice!==q.sliceId||begin.host_runtime!==held.host_runtime||begin.lease_generation!==held.generation
   ||begin.owner_digest!=='sha256:'+digest(held.owner_token)||controller.recordChecksum(begin)!==binding.begin_sha256
   ||!controller.incompleteUnits(owner,q.milestoneId).some(row=>row.idempotency_key===begin.idempotency_key))fail('owner-window-execution-lineage-mismatch');
 const published=controller.readEvents(controller.eventsFile(owner,q.milestoneId)).filter(row=>row.idempotency_key===begin.idempotency_key);
 const event=published.length===1?{...published[0]}:null;if(event)delete event.sequence;
 if(!event||!Number.isSafeInteger(published[0].sequence)||published[0].sequence<1||digest(event)!==digest(begin.event)
   ||controller.pendingTransactions(owner).length)fail('owner-window-execution-lineage-mismatch');
 const fingerprint=side.artifactFingerprint(q),recoveryIdentity=digest(attempt.requestIdentity(q));
 const requestHash=native?digest(q):digest({owner,run:q.runId,unit,generation:held.generation,dispatch:q.dispatchId,workflow:q.workflowId,contract:q.execution_contract,plan:planHash,claim:digest(run.write_claim)});
 if(binding.unit_key!==unit||binding.dispatch_id!==q.dispatchId||binding.request_sha256!==requestHash||binding.request_fingerprint!==fingerprint
   ||binding.recovery_identity_sha256!==recoveryIdentity||binding.result_file_sha256!==digest(path.resolve(q.resultFile)))fail('owner-window-request-mismatch');
 const census=require('./forge-owner-recovery-roots').measure({owner,contract,run});
 const suffixes=['','.receipt.json','.returned.json','.manifest.json','.request.json','.receipt.json.response-anchor.json','.process-tree.jsonl','.process-tree.custody.jsonl'];
 const channels=suffixes.map(suffix=>{
  const file=path.resolve(q.resultFile+suffix);for(const root of [owner,...census.roots.map(row=>row.path)])require('./forge-xllm').validateResultFileTarget(file,root);
  const bytes=exactRead(file,8*1024*1024,true);return{file,present:bytes!==null,sha256:bytes?digest(bytes):null,bytes:bytes?.length||0};
 });
 const receiptChannel=channels.find(row=>row.file===path.resolve(q.resultFile+'.receipt.json'));
 let receipt=null;if(receiptChannel.present){
  const bytes=exactRead(receiptChannel.file,8*1024*1024);if(digest(bytes)!==receiptChannel.sha256)fail('owner-window-evidence-changed');
  try{receipt=JSON.parse(bytes);}catch{fail('owner-window-receipt-mismatch');}
  if(receipt.dispatch_id!==q.dispatchId||receipt.fingerprint!==fingerprint
    ||receipt.recovery_identity_sha256!==recoveryIdentity)fail('owner-window-receipt-mismatch');
  if(receipt.retained_request)require('./forge-request-retention').assertForReceipt(q,receipt);
 }
 for(const suffix of ['', '.returned.json','.manifest.json']){
  const channel=channels.find(row=>row.file===path.resolve(q.resultFile+suffix));if(!channel.present)continue;
  const bytes=exactRead(channel.file,8*1024*1024);if(digest(bytes)!==channel.sha256)fail('owner-window-evidence-changed');
  // Malformed output remains retained data, not a result we accept. Any present
  // identity header, however, must describe this exact attempt.
  let value;try{value=JSON.parse(bytes);}catch{continue;}
  for(const[key,wanted]of [['dispatch_id',q.dispatchId],['fingerprint',fingerprint],['request_fingerprint',fingerprint],['recovery_identity_sha256',recoveryIdentity]]){
   if(value?.[key]!==undefined&&value[key]!==null&&value[key]!==wanted)fail('owner-window-execution-channel-mismatch');
  }
  if(suffix==='.manifest.json'&&value?.request){
   if(side.artifactFingerprint(attempt.canonicalRequest(value.request))!==fingerprint
     ||digest(path.resolve(value.request.resultFile||''))!==binding.result_file_sha256)fail('owner-window-execution-channel-mismatch');
  }
 }
 for(const[key,suffix]of [['manifest_sha256','.manifest.json'],['returned_response','.returned.json']]){
  const wanted=key==='returned_response'?receipt?.returned_response?.sha256:receipt?.[key];
  if(wanted!==undefined&&wanted!==null&&wanted!==channels.find(row=>row.file===path.resolve(q.resultFile+suffix)).sha256)fail('owner-window-execution-channel-mismatch');
 }
 const nativeRelay=native?(bootWitness?require('./forge-native-boot-recovery').measureBootChannel(bootWitness,{owner,binding,metadata}):measureNativeRelay(binding,q,contract,metadata,exactRead)):null;
 const scope={schema_version:3,measurement_profile:native?(bootWitness?'native-execution-boot-coordination-v1':'native-execution-orphan-coordination-v1'):'milestone-execution-coordination-v1',...(native?{native_relay:nativeRelay}:{}),owner,task_id:q.runId,milestone_id:q.milestoneId,
  slice_id:q.sliceId,unit,dispatch_id:q.dispatchId,previous_host_runtime:run.host_runtime,previous_host_session_sha256:digest(run.session_id),
  owner_identity_sha256:identity(owner),run_sha256:digest(runBytes),request_sha256:requestHash,request_fingerprint:fingerprint,recovery_identity_sha256:recoveryIdentity,
  plan_sha256:planHash,claim_sha256:digest(run.write_claim),claim_generation:q.claim.generation,begin_key:begin.idempotency_key,
  begin_sha256:controller.recordChecksum(begin),lease_sha256:digest(leaseBytes),lease_generation:held.generation,execution_contract_sha256:digest(contract),
  receipt:{file:receiptChannel.file,sha256:receiptChannel.sha256,phase:receipt?.phase||'missing'},retained_channels:channels,worktree_bindings:census.bindings,
  coverage:{authority:'coordination-only',artifacts_accepted:false,code_completed:false,writer_proof:'live-host-joins-required'},
  owner_surface_sha256:digest(require('./forge-task-execution').protectedSnapshot(owner)),
  ...(svnSnapshotLimits?{svn_snapshot_limits:svnSnapshotLimits}:{}),code_states:executionCodeStates(census,svnSnapshotLimits,native)};
 return{owner,run,request:q,receipt,scope};
}
function capture({owner,request,receiptCopy,bootWitness,svnSnapshotLimits}){
 if(receiptCopy!==undefined&&!request)fail('owner-window-request-required');
 owner=roots.realDirectory(owner);const seen=windows.observed(owner);if(!seen)return{owner,seen:null};
 const metadata=require('./forge-lock').status(windows.controlRoot(owner),'owner-transport-window').metadata;
 return captureObserved({owner,request,receiptCopy,bootWitness,svnSnapshotLimits,seen,metadata});
}
function captureObserved({owner,request,receiptCopy,bootWitness,svnSnapshotLimits,seen,metadata}){
 const binding=seen.binding;if(bootWitness!==undefined)require('./forge-native-boot-recovery').assertMeasurementWitness(bootWitness,{owner,binding});
 const native=binding.kind==='unit-execution'&&binding.coordination==='native-host-profile-v1'&&binding.host_runtime==='claude';
 if(!['artifact-preparation','unit-execution'].includes(binding.kind)||(!native&&binding.coordination!=='observed-host-session-v1')
   ||!['codex','claude'].includes(binding.host_runtime)||!/^[a-f0-9]{64}$/.test(binding.host_session_sha256||''))fail('owner-window-binding-unsupported');
 const sidecar=binding.kind==='unit-execution'&&!native;
 if(svnSnapshotLimits!==undefined&&(!request||binding.kind==='unit-execution'&&!sidecar))fail('owner-window-svn-snapshot-policy-unsupported');
 if(!metadata?.owner_token||!metadata.generation)fail('owner-window-unmeasured');
 const runFile=runs.runFile(owner,binding.task_id),runBytes=read(runFile),run=JSON.parse(runBytes);
 if(run.id!==binding.task_id||run.kind!==(binding.kind==='unit-execution'?'milestone':'task')||run.host_runtime!==binding.host_runtime||digest(run.session_id||'')!==binding.host_session_sha256)fail('owner-window-run-binding-mismatch');
 if(!request)return{owner,seen,run,metadata};
 const limits=readSvnSnapshotLimits(svnSnapshotLimits);
 const measured=binding.kind==='unit-execution'?measureExecution({owner,request,receiptCopy,binding,metadata,bootWitness,svnSnapshotLimits:limits}):measureTask({owner,request,receiptCopy,svnSnapshotLimits:limits}),q=measured.request;
 if((binding.kind==='unit-execution'?q.runId:q.taskId)!==binding.task_id||q.dispatchId!==binding.dispatch_id||(binding.kind==='unit-execution'?q.route?.host_runtime:q.hostRuntime)!==binding.host_runtime
   ||measured.scope.request_sha256!==binding.request_sha256||measured.scope.run_sha256!==digest(runBytes))fail('owner-window-request-mismatch');
 const scope={...measured.scope,binding_sha256:seen.sha256,binding,custody:{owner_token:metadata.owner_token,generation:metadata.generation,
  ...(sidecar||[REJECTED_PREPARATION,NESTED_SVN_PLAN].includes(measured.scope.measurement_profile)?{holder_pid:metadata.holder_pid}:{})}};
 return{...measured,seen,metadata,scope,observation_sha256:digest(scope)};
}
function inspect(options){
 let current;
 try{current=capture(options);}
 catch(error){
  if(!error.ownerWindowSnapshot)throw error;
  return{status:'held',recovered:false,recovery:'blocked',reason_code:error.code,
   measurement_profile:'milestone-execution-coordination-v1',observation_sha256:null,
   ...error.ownerWindowSnapshot,
   message:'Medição SVN incompleta. Confira a etapa e os limites da raiz indicada. Preserve a tentativa original e faça uma medição integral antes de recuperar a janela.'};
 }
 if(!current.seen)return{status:'absent',recovered:false};
 let holder='unknown';try{const pid=current.metadata.holder_pid;if(Number.isSafeInteger(pid)&&pid>0){try{process.kill(pid,0);holder='present';}catch(error){if(error.code==='ESRCH')holder='absent';}}}catch{}
 return{status:'held',task_id:current.seen.binding.task_id,dispatch_id:current.seen.binding.dispatch_id,host_runtime:current.seen.binding.host_runtime,
  binding_sha256:current.seen.sha256,holder_state:holder,process_observation_is_join_proof:false,
  observation_sha256:current.observation_sha256||null,receipt_phase:current.scope?.receipt.phase||'unmeasured',
  ...(current.scope?.measurement_profile?{measurement_profile:current.scope.measurement_profile,coverage:current.scope.coverage}:{}),
  recovery:'conditional',reason_code:current.scope?'owner-window-live-host-required':'owner-window-request-required',
  required_evidence:['sessão atual observada do host','join do owner anterior e de todos os escritores possíveis','reconciliação exata do owner, código e recibo']};
}
function observe(hostRuntime){const actor=runs.observeHostSession(hostRuntime,process.env.FORGE_CLAUDE_OWNER_SESSION_ID);if(!actor)fail('owner-window-host-session-required');return actor;}
function actorWire(actor){return{host_runtime:actor.hostRuntime,session_sha256:digest(actor.sessionId),source:actor.source};}
function createHostAdapter({hostRuntime,observeWriters,reconcile,observeDecision}={}){
 if(!['codex','claude'].includes(hostRuntime)||typeof observeWriters!=='function'||typeof reconcile!=='function')fail('owner-window-live-host-required');
 const adapter=Object.freeze({});adapters.set(adapter,Object.freeze({actor:Object.freeze({...observe(hostRuntime)}),observeWriters,reconcile,observeDecision}));return adapter;
}
function createObservedHostAdapter({hostRuntime,observeWriters,reconcile,observeDecision}={}){
 if(typeof observeWriters!=='function'||typeof reconcile!=='function')fail('owner-window-live-host-required');
 // The trusted host supplies live functions, never an imported observation
 // file. Bind their observations here so an operator need not implement the
 // low-level challenge/nonce protocol. External tool semantics remain the
 // host's obligation, not something these object fields can establish.
 return createHostAdapter({hostRuntime,
  observeWriters:async challenge=>{const facts=await observeWriters(challenge);return{...facts,challenge_sha256:digest(challenge),scope_sha256:challenge.scope_sha256,observation_kind:'live-host-writer-census'};},
  reconcile:async challenge=>{const facts=await reconcile(challenge);return{...facts,scope_sha256:challenge.scope_sha256};},
  ...(typeof observeDecision==='function'?{observeDecision:async challenge=>{const answer=await observeDecision(challenge);return{...answer,challenge_sha256:digest(challenge)};}}:{})});
}
function assertAdapter(adapter){
 const entry=adapter&&adapters.get(adapter);if(!entry)fail('owner-window-live-host-required');
 const actor=observe(entry.actor.hostRuntime);if(digest(actorWire(actor))!==digest(actorWire(entry.actor)))fail('owner-window-host-session-changed');return entry;
}
function freeze(value){if(value&&typeof value==='object'){for(const item of Object.values(value))freeze(item);Object.freeze(value);}return value;}
async function observeStopped(adapter,challenge,{requirePreviousOwnerStopped=true}={}){
 const entry=assertAdapter(adapter),proof=await entry.observeWriters(freeze(challenge));assertAdapter(adapter);
 if(!proof||proof.challenge_sha256!==digest(challenge)||proof.scope_sha256!==challenge.scope_sha256||proof.observation_kind!=='live-host-writer-census'
   ||proof.coverage_complete!==true||proof.previous_session_sha256!==challenge.scope.previous_host_session_sha256
   ||!Array.isArray(proof.writers)||proof.writers.length>1024||proof.writers.some(row=>!row||row.state!=='joined'||typeof row.reference!=='string'||!row.reference.trim()||row.reference.length>2048)
   ||(requirePreviousOwnerStopped&&proof.previous_owner_stopped!==true)||proof.joined!==true||proof.possible_writers!==0
   ||typeof proof.reference!=='string'||!proof.reference.trim()||proof.reference.length>2048)fail('owner-window-writer-unproven');
 const previous=challenge.previous_coordinator,coordinator=proof.previous_coordinator;
 if(previous&&(coordinator?.state!=='joined'||coordinator.pid!==previous.pid||coordinator.lock_generation!==previous.lock_generation
   ||typeof coordinator.reference!=='string'||!coordinator.reference.trim()||coordinator.reference.length>2048))fail('owner-window-previous-coordinator-unproven');
 let closedSidecarReference, closedSidecar;
 if(challenge.scope.measurement_profile===REJECTED_PREPARATION){
  const terminal=challenge.scope.rejected_terminal,worker=proof.closed_sidecar;
  if(worker?.state!=='joined'||worker.pid!==terminal.worker_pid||worker.close_sha256!==terminal.close_sha256
   ||typeof worker.reference!=='string'||!worker.reference.trim()||worker.reference.length>2048)fail('owner-window-writer-unproven');
  closedSidecarReference=worker.reference;
 }
 if (challenge.scope.measurement_profile === NESTED_SVN_PLAN) {
  const worker = proof.closed_sidecar;
  const retained = challenge.scope.retained_plan;
  if (!previous || worker?.state !== 'joined' || !Number.isSafeInteger(worker.pid) || worker.pid <= 0
      || worker.pid === previous.pid || worker.pid === process.pid
      || worker.dispatch_id !== challenge.scope.dispatch_id || worker.returned_request_sha256 !== retained.returned_request_sha256
      || typeof worker.reference !== 'string' || !worker.reference.trim() || worker.reference.length > 2048) fail('owner-window-writer-unproven');
  closedSidecarReference = worker.reference;
  closedSidecar = { pid: worker.pid, dispatch_id: worker.dispatch_id, returned_request_sha256: worker.returned_request_sha256 };
 }
 if(challenge.scope.measurement_profile==='native-execution-orphan-coordination-v1'){
  const scope=challenge.scope.native_relay,host=proof.native_host_process,relay=proof.native_relay_process,joined=value=>value&&value.state==='joined'&&typeof value.reference==='string'&&value.reference.trim()&&value.reference.length<=2048;
  if(!joined(host)||host.pid!==scope.host_pid||host.started!==scope.host_started||!joined(relay)||relay.pid!==scope.relay_owner_pid
    ||typeof relay.started!=='string'||!relay.started.trim()||relay.started.length>160||relay.lock_generation!==scope.relay_lock_generation
    ||proof.native_descendants_joined!==true)fail('owner-window-native-writers-unproven');
 }
 require('./forge-preparation-custody-profile').assertLiveProof(challenge.scope,proof);
 const reconciliation=await entry.reconcile(challenge);assertAdapter(adapter);
 if(reconciliation?.scope_sha256!==challenge.scope_sha256||reconciliation.reconciled!==true||typeof reconciliation.reference!=='string'
   ||!reconciliation.reference.trim()||reconciliation.reference.length>2048)fail('owner-window-reconciliation-required');
 return{writer_reference:proof.reference,reconciliation_reference:reconciliation.reference,
  ...(previous?{previous_coordinator_reference:coordinator.reference}:{}),
  ...(closedSidecarReference?{closed_sidecar_reference:closedSidecarReference}:{}),
  ...(closedSidecar?{closed_sidecar:closedSidecar}:{})};
}
function auditFile(owner,scopeSha,nonce){
 const base=windows.controlRoot(owner),directory=path.join(base,'owner-window-recovery');
 if(fs.existsSync(directory)){if(!fs.lstatSync(directory).isDirectory()||fs.lstatSync(directory).isSymbolicLink())fail('owner-window-audit-path');}
 else fs.mkdirSync(directory,{mode:0o700});
 if(!roots.within(fs.realpathSync.native(base),fs.realpathSync.native(directory)))fail('owner-window-audit-path');
 return path.join(directory,scopeSha+'.'+nonce+'.json');
}
async function recover({owner,request,receiptCopy,expected,adapter,svnSnapshotLimits}={}){
 const entry=assertAdapter(adapter),options={owner,request,receiptCopy,svnSnapshotLimits:readSvnSnapshotLimits(svnSnapshotLimits)},current=capture(options);
 if(!current.seen)return{status:'already-absent',recovered:false};
 if(!current.scope||typeof expected!=='string'||current.observation_sha256!==expected)fail('owner-window-recovery-conflict');
 if(entry.actor.hostRuntime!==current.seen.binding.host_runtime)fail('owner-window-cross-host-unsupported');
 const sameSession=digest(entry.actor.sessionId)===current.seen.binding.host_session_sha256;
 const rejectedPreparation=[REJECTED_PREPARATION,NESTED_SVN_PLAN].includes(current.scope.measurement_profile);
 if(sameSession&&!rejectedPreparation&&current.scope.measurement_profile!=='milestone-execution-coordination-v1')fail('owner-window-current-session-use-settle');
 const nonce=crypto.randomBytes(16).toString('hex'),challenge={operation:'recover-orphan-owner-window',nonce,actor:actorWire(entry.actor),scope_sha256:expected,scope:current.scope};
 if(sameSession||current.scope.measurement_profile===NESTED_SVN_PLAN){
  const {holder_pid:pid,generation:lock_generation}=current.scope.custody;
  if(!Number.isSafeInteger(pid)||pid<=0||pid===process.pid)fail('owner-window-previous-coordinator-unproven');
  challenge.previous_coordinator={pid,lock_generation};
 }
 const proof=await observeStopped(adapter,challenge,{requirePreviousOwnerStopped: !sameSession||!rejectedPreparation});
 if(capture(options).observation_sha256!==expected)fail('owner-window-recovery-conflict');
 const file=auditFile(current.owner,expected,nonce),audit={schema_version:1,outcome:'authorized',actor:actorWire(entry.actor),scope:current.scope,...proof,at:new Date().toISOString()};
 try{fs.writeFileSync(file,JSON.stringify(audit,null,2)+'\n',{flag:'wx',mode:0o600});}
 catch(error){throw Object.assign(new Error('owner-window-audit-write-failed'),{code:'owner-window-audit-write-failed',layer:'owner-window-audit',cause_code:error.code||'unknown'});}
 const result=windows.recover(current.owner,current.seen,low=>{
  assertAdapter(adapter);
  if(low.binding_sha256!==current.scope.binding_sha256||capture(options).observation_sha256!==expected)fail('owner-window-recovery-conflict');
  return{challenge_sha256:digest(low),joined:true,possible_writers:0,reference:proof.writer_reference};
 });
 audit.outcome='recovered';let auditSaved=true;try{fs.writeFileSync(file,JSON.stringify(audit,null,2)+'\n',{mode:0o600});}catch{auditSaved=false;}
 return{status:'recovered',recovered:result.recovered,audit_file:file,audit_saved:auditSaved,binding_sha256:current.seen.sha256};
}
const administrativeAdapters=new WeakMap(),administrativePermits=new WeakMap();
const RETIREMENT='sidecar-milestone-window-retirement-v1';
const ref=value=>typeof value==='string'&&value.trim().length>0&&value.length<=2048;

function createAdministrativeAdapter({withQuiescedWriters,observeCurrentWriters,reconcile,authorize}={}){
 const actor=actorWire(observe('codex'));
 if([withQuiescedWriters,observeCurrentWriters,reconcile,authorize].some(callback=>typeof callback!=='function'))fail('sidecar-retirement-live-host-required');
 const adapter=Object.freeze({});
 administrativeAdapters.set(adapter,{actor,withQuiescedWriters,observeCurrentWriters,reconcile,authorize});
 return adapter;
}

function administrativeActor(adapter){
 const host=administrativeAdapters.get(adapter);
 if(!host)fail('sidecar-retirement-live-host-required');
 if(digest(host.actor)!==digest(actorWire(observe('codex'))))fail('owner-window-host-session-changed');
 return host;
}

function captureAdministrative(options){
 const archived=windows.pendingSidecarArchive(options.owner,options.request?.dispatchId);
 const input=options.readBindingOnly?{owner:options.owner}:options;
 return archived?{...captureObserved({...input,...archived}),archived:true}:capture(input);
}

function administrativeSeed(owner,request,host){
 const current=captureAdministrative({owner,request:{dispatchId:request?.dispatchId},readBindingOnly:true});
 const q=require('./forge-attempt-recovery').canonicalRequest(request),binding=current.seen?.binding;
 if(!binding||binding.kind!=='unit-execution'||binding.coordination!=='observed-host-session-v1'||binding.host_runtime!=='codex'
   ||binding.host_session_sha256!==host.actor.session_sha256||q.scope!=='milestone'||q.phase!=='execute'
   ||q.unitType!=='execute-task'||q.route?.worker_mode!=='sidecar'||q.route?.host_runtime!=='codex'||q.dispatchId!==binding.dispatch_id
   ||q.runId!==binding.task_id||q.ownerBroker||q.memberHandle!==undefined||q.batch_id!==undefined)fail('sidecar-retirement-window-ineligible');
 const stateFile=path.resolve(q.recoveryStateFile||q.resultFile+'.recovery.json');
 const osScope=require('./forge-native-boot-recovery').sidecarBootScope(current.owner,q);
 const target={owner:current.owner,dispatch_id:q.dispatchId,binding_sha256:current.seen.sha256,lock_generation:current.metadata.generation,
  coordinator_pid:current.metadata.holder_pid,request_sha256:binding.request_sha256,lease_generation:binding.lease_generation};
 if(!Number.isSafeInteger(target.coordinator_pid)||target.coordinator_pid<1||typeof target.lock_generation!=='string')fail('sidecar-retirement-lock-unmeasured');
 return{current,q,osScope,target,stateFile};
}

function measureAdministrativeState(options,seed){
 const current=captureAdministrative(options),scope=current.scope;
 if(!scope||scope.binding_sha256!==seed.target.binding_sha256||scope.custody.generation!==seed.target.lock_generation
   ||scope.custody.holder_pid!==seed.target.coordinator_pid||scope.measurement_profile!=='milestone-execution-coordination-v1'
   ||scope.receipt.phase!=='started'||current.receipt.provider_called===true)fail('sidecar-retirement-attempt-ineligible');
 if(Object.hasOwn(current.receipt,'saved_candidate')||Object.hasOwn(current.receipt,'returned_response'))fail('sidecar-retirement-output-retained');
 const output=['','.returned.json','.manifest.json','.receipt.json.response-anchor.json'];
 if(scope.retained_channels.some(channel=>channel.present&&output.some(suffix=>channel.file===path.resolve(current.request.resultFile+suffix))))fail('sidecar-retirement-output-retained');
 const boundaryFile=file=>{
  require('./forge-attempt-recovery').validateStateTarget(file,current.request,current.request.execution_contract);
  const bytes=read(file,8*1024*1024,true);
  if(bytes&&fs.lstatSync(file).nlink!==1)fail('owner-window-evidence-link');
  return bytes;
 };
 const stateBytes=boundaryFile(seed.stateFile);
 let reservationSha=null;
 if(stateBytes){
  let state;
  try{state=require('./forge-attempt-recovery').validateState(JSON.parse(stateBytes));}catch{fail('sidecar-retirement-reservation-unmeasured');}
  if(state.unit!==scope.unit||state.request_identity_sha256!==scope.recovery_identity_sha256
    ||(state.reservations!==undefined&&!Array.isArray(state.reservations)))fail('sidecar-retirement-reservation-unmeasured');
  if(state.reservations?.length)reservationSha=digest(state.reservations.at(-1));
 }
 const resetFile=path.resolve(current.request.resultFile+'.reset-state.json'),reset=boundaryFile(resetFile);
 // The controller's original BEGIN/lease reservation is always measured by capture.
 // When an attempt recovery reservation exists, bind its original file and bytes too.
 const reservation={begin_sha256:scope.begin_sha256,lease_sha256:scope.lease_sha256,state_file:seed.stateFile,
  state_sha256:stateBytes?digest(stateBytes):null,reservation_sha256:reservationSha};
 const measurement={window_sha256:current.observation_sha256,reservation,reset_state:{file:resetFile,sha256:reset?digest(reset):null}};
 return{current,measurement,scope_sha256:digest(measurement)};
}

async function administrativeObservation(options,seed,expectedOS){
 const origin=require('./forge-native-boot-recovery').verifySidecarBootOrigin({owner:options.owner,request:seed.q,
  binding:seed.current.seen.binding,metadata:seed.current.metadata});
 const osRuntime=require('./forge-legacy-preparation-retirement');
 const os=await osRuntime.observeLocalWindows(seed.osScope);
 if(expectedOS)osRuntime._policy.sameEpoch(expectedOS,os);
 administrativeActor(options.adapter);
 if(origin.machine_sha256!==os.machine_sha256||origin.root_identity_sha256!==os.physical_roots_sha256
   ||!Number.isSafeInteger(seed.current.metadata.renewed_at)||seed.current.metadata.renewed_at>=os.boot_ms-5000
   ||os.processes.some(process=>process.pid===seed.target.coordinator_pid))fail('sidecar-retirement-epoch-unproven');
 return{os,origin};
}

async function prepareAdministrativeRetirement(raw){
 const options={owner:roots.realDirectory(raw.owner),request:structuredClone(raw.request),adapter:raw.adapter,svnSnapshotLimits:readSvnSnapshotLimits(raw.svnSnapshotLimits)};
 const host=administrativeActor(options.adapter),seed=administrativeSeed(options.owner,options.request,host);
 // Collect historical eligibility before scanning potentially very large SVN roots.
 const observed=await administrativeObservation(options,seed);
 const measured=measureAdministrativeState(options,seed);
 const challenge=freeze({operation:RETIREMENT,actor:host.actor,target:seed.target,scope_sha256:measured.scope_sha256,
  scope:measured.current.scope,measurement:measured.measurement,boot_ms:observed.os.boot_ms,origin:observed.origin});
 return{options,seed,host,observed,challenge};
}

async function inspectAdministrativeRetirement(options){
 const prepared=await prepareAdministrativeRetirement(options);
 return{status:'held',eligible_for_live_checks:true,scope_sha256:prepared.challenge.scope_sha256,historical_join:'not-observed',
  binding_sha256:prepared.challenge.target.binding_sha256};
}

async function retireAdministrativeSidecarWindow(options){
 const prepared=await prepareAdministrativeRetirement(options),{challenge,host}=prepared;
 if(options.expected!==challenge.scope_sha256)fail('sidecar-retirement-observation-changed');
 const decision=await host.authorize(challenge);
 administrativeActor(prepared.options.adapter);
 if(!decision||!['user-text','tool-answer'].includes(decision.source)||decision.challenge_sha256!==digest(challenge)
   ||decision.outcome!=='retire-coordination'||!ref(decision.reference))fail('sidecar-retirement-decision-required');
 const permit=Object.freeze({});
 administrativePermits.set(permit,{...prepared,decision:{source:decision.source,reference:decision.reference}});
 try{return await windows.archiveAdministrativeSidecarWindow(prepared.options.owner,permit);}
 finally{administrativePermits.delete(permit);}
}

// Only the owner transport calls this while holding its publication fence.
async function withAdministrativePermit(owner,permit,guard,commit){
 const entry=administrativePermits.get(permit);
 if(!entry||entry.options.owner!==owner)fail('sidecar-retirement-permit-required');
 require('./forge-artifact-reconciliation').lock.assertHeld(owner,guard);
 administrativePermits.delete(permit);
 const {options,seed,host,challenge,observed,decision}=entry;
 let started=false,open=true,result;
 try{await host.withQuiescedWriters(challenge,async()=>{
  if(!open||started)fail('sidecar-retirement-writer-fence-required');started=true;
  const reconciliation=await host.reconcile(challenge);
  administrativeActor(options.adapter);
  if(reconciliation?.scope_sha256!==challenge.scope_sha256||reconciliation.reconciled!==true||!ref(reconciliation.reference))fail('owner-window-reconciliation-required');
  const fresh=await administrativeObservation(options,seed,observed.os);
  if(digest(fresh.origin)!==digest(observed.origin))fail('sidecar-retirement-origin-changed');
  const processes_sha256=digest(fresh.os.processes);
  const writers=await host.observeCurrentWriters(challenge,freeze({processes:fresh.os.processes,processes_sha256,boot_ms:fresh.os.boot_ms}));
  if(!open||writers?.processes_sha256!==processes_sha256)fail('sidecar-retirement-current-writers-unproven');
  const census=require('./forge-legacy-preparation-retirement')._policy.checkWriters(challenge,fresh.os,writers);
  administrativeActor(options.adapter);
  require('./forge-artifact-reconciliation').lock.assertHeld(owner,guard);
  const measured=measureAdministrativeState(options,seed);
  if(measured.scope_sha256!==challenge.scope_sha256||digest(measured.current.metadata)!==digest(seed.current.metadata))fail('sidecar-retirement-observation-changed');
  result=commit({binding:measured.current.seen,metadata:measured.current.metadata,archived:measured.current.archived===true,audit:{operation:RETIREMENT,schema_version:1,
   target:challenge.target,scope_sha256:challenge.scope_sha256,measurement:challenge.measurement,decision,boot_ms:fresh.os.boot_ms,
   machine_sha256:fresh.os.machine_sha256,physical_roots_sha256:fresh.os.physical_roots_sha256,origin:fresh.origin,census,processes_sha256,
   reconciliation_reference:reconciliation.reference,historical_join:'not-observed',original_provider_called:'unknown',
   artifacts_accepted:false,code_completed:false,recorded_at:new Date().toISOString()}});
 });}finally{open=false;}
 if(!result)fail('sidecar-retirement-writer-fence-required');
 return result;
}

module.exports={inspect,recover,createHostAdapter,createObservedHostAdapter,capture,measureTask,measurePreparationCodeState,assertAdapter,observeStopped,actorWire,readEvidence:read,freezeChallenge:freeze,
 createAdministrativeAdapter,inspectAdministrativeRetirement,retireAdministrativeSidecarWindow,withAdministrativePermit};
