'use strict';
// Explicit lifecycle primitives. Import is inert. No provider invocation or route override.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const api = name => require('./' + name);
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const fail=c=>{throw Object.assign(new Error(c),{code:c});};
const nonEmpty=value=>typeof value==='string'&&value.trim().length>0;
function isObservedTestLine(check,line){
  if(typeof line!=='string'||!line)return false;
  if(typeof check?.stdout==='string'&&check.stdout.split(/\r?\n/).includes(line))return true;
  if(isGlobalEvidenceLine(line))return false;
  return check?.stdout_truncated===true&&Array.isArray(check.observed_stdout_lines)
    &&check.observed_stdout_lines.length<=64
    &&check.observed_stdout_lines.every(value=>typeof value==='string'&&value&& !/[\r\n\0]/.test(value)&&Buffer.byteLength(value,'utf8')<=2048)
    &&check.observed_stdout_lines.includes(line);
}
function evidenceRequests(result, seal){
  const requests=Object.create(null);
  const sealedCommands = new Map(seal.roots.map(({ root_id, commands }) => [root_id, commands]));
  for(const item of result.must_haves_status||[])for(const row of item.evidence||[]){
    // Structural artifacts are verified from the local artifact envelope. An
    // unsealed inspection note is not a request to retain a verification line.
    if (item.kind === 'artifact' && !sealedCommands.get(row.root_id)?.includes(row.check)) continue;
    // Retention is supplemental: an otherwise valid legacy witness in the
    // ordinary stdout view must not acquire a stricter size/count requirement.
    if(typeof row.stdout_line!=='string'||!row.stdout_line||/[\r\n\0]/.test(row.stdout_line)
      ||Buffer.byteLength(row.stdout_line,'utf8')>2048)continue;
    const commands=requests[row.root_id]||(requests[row.root_id]=Object.create(null));
    const lines=commands[row.check]||(commands[row.check]=[]);
    if(lines.length<64&&!lines.includes(row.stdout_line))lines.push(row.stdout_line);
  }
  return requests;
}
// A verification-only continuation never changes the original request, result,
// manifest or seal. Authority is process-local; a serialized receipt is evidence.
const verificationContinuations=new WeakMap();
function createVerificationContinuation({request,returnedReceiptFile,verification,reference,assertAuthority,attestStoppedWriter}={}){
  if(typeof assertAuthority!=='function'||typeof attestStoppedWriter!=='function'||!nonEmpty(reference))fail('verification-continuation-live-authority-required');
  request=structuredClone(request);
  if(request.linked_begin_key)fail('verification-continuation-linked-unsupported');
  const roots=api('forge-code-roots'),execution=api('forge-task-execution'),side=api('forge-unit-sidecar');
  const manifestFile=request.resultFile+'.manifest.json',manifestBytes=fs.readFileSync(manifestFile),manifest=JSON.parse(manifestBytes);
  const receiptBytes=fs.readFileSync(returnedReceiptFile),record=JSON.parse(receiptBytes);
  if(path.resolve(returnedReceiptFile)!==path.resolve(request.resultFile+'.receipt.json.'+hash(receiptBytes)+'.json')
    ||record.kind!==(request.scope==='standalone-task'?'standalone-native-continuation':'milestone-native-continuation')
    ||record.recovery_identity_sha256!==roots.digest(requestIdentity(request))
    ||record.phase!=='executed'||record.result?.status!=='done'||!resultContract.validate(record.result).ok
    ||record.manifest_sha256!==hash(manifestBytes)||record.dispatch_id!==request.dispatchId
    ||record.fingerprint!==side.artifactFingerprint(request)||roots.digest(manifest.request)!==roots.digest(request))fail('verification-continuation-returned-binding');
  const plan=fs.readFileSync(request.planFile,'utf8'),original=verificationPolicy(request,plan);
  if(roots.digest(original.seal)!==roots.digest(manifest.verification_seal))fail('verification-continuation-original-seal');
  // normalizeExecutionVerification enforces prefix-only extension and unchanged
  // timeouts. Check effective commands too: no implicit plan/default is lost.
  const seal=api('forge-verify').normalizeExecutionVerification(request.execution_contract,plan,request.verification||{},verification,original.identity);
  if(seal.command_timeout_ms!==original.seal.command_timeout_ms)fail('verification-continuation-timeout-replacement');
  let added=0;
  for(const before of original.seal.roots){
    const after=seal.roots.find(row=>row.root_id===before.root_id);
    if(!after||before.commands.some((command,i)=>after.commands[i]!==command))fail('verification-continuation-command-replacement');
    added+=after.commands.length-before.commands.length;
  }
  if(!added)fail('verification-continuation-append-required');
  const check=()=>{
    assertAuthority();if(attestStoppedWriter()!==true)fail('verification-continuation-writer-not-stopped');
    if(hash(fs.readFileSync(manifestFile))!==hash(manifestBytes)||hash(fs.readFileSync(returnedReceiptFile))!==hash(receiptBytes)
      ||hash(fs.readFileSync(request.planFile))!==manifest.plan_sha256||hash(fs.readFileSync(request.contextFile))!==manifest.context_sha256
      ||roots.digest(execution.replayState(request.cwd,request.execution_contract))!==roots.digest(record.code_state))fail('verification-continuation-state-changed');
  };
  check();
  const evidence={schema_version:1,reference,manifest_sha256:hash(manifestBytes),receipt_sha256:hash(receiptBytes),result_sha256:hash(JSON.stringify(record.result)),original_seal_sha256:original.seal.sha256,verification_seal:seal};
  const capability=Object.freeze({});verificationContinuations.set(capability,{check,evidence,request_digest:roots.digest(request),manifest_digest:roots.digest(manifest),result_digest:roots.digest(record.result)});return capability;
}
// Diagnostics identify bounded positional checks, never copy root names,
// commands, output, paths or worker-controlled error text into the exception.
function verificationFailure(capture) {
  const rows=[], limit=32;
  const add=row=>{if(rows.length<limit)rows.push(row);};
  const gates=Array.isArray(capture?.gate?.roots)?capture.gate.roots:[];
  const artifacts=Array.isArray(capture?.artifacts)?capture.artifacts:[];
  let truncated=gates.length>16||artifacts.length>16;
  gates.slice(0,16).forEach((envelope,root_index)=>{
    const result=envelope?.result,checks=Array.isArray(result?.checks)?result.checks:[];
    if(result?.skipped||!checks.length)add({category:'root-unverified',root_index});
    else {
      truncated ||= checks.length>32;
      checks.slice(0,32).forEach((check,check_index)=>{
        if(check?.exitCode!==0)add({category:'command-failed',root_index,check_index,
          exit_code:Number.isSafeInteger(check?.exitCode)?check.exitCode:null});
      });
      if(result?.passed!==true&&!checks.slice(0,32).some(check=>check?.exitCode!==0))add({category:'root-failed',root_index});
    }
  });
  artifacts.slice(0,16).forEach((envelope,root_index)=>{
    const result=envelope?.result;
    if(result?.passed!==true)add({category:Array.isArray(result?.missing)&&result.missing.length?'expected-output-missing':'artifact-failed',root_index});
  });
  // The list is a bounded sample, not a claim of complete failure enumeration.
  if(rows.length===limit)truncated=true;
  const error=Object.assign(new Error('verification-failed'),{code:'verification-failed',
    diagnostic:{schema_version:1,stage:'verification',failures:rows.length?rows:[{category:'capture-failed'}],truncated}});
  throw error;
}
// Match sidecar validation defaults without rewriting durable request/manifest bytes.
const wireProjection=request=>{
  const {linkedEntryBinding:ignored,...wire}=request;
  return wire;
};
const requestIdentity=(request,linkedEntryOptions)=>{
  const recovery=api('forge-attempt-recovery');
  // Durable requests contain locators only. Reattest through the live adapter;
  // a capability created inside another validator's clone does not bind this one.
  const wire=wireProjection(request);
  return recovery.requestIdentity(recovery.canonicalRequest(wire.linked_begin_key
    ? recovery.bindLinkedRequest(wire,linkedEntryOptions):wire));
};
const leaseRenewals=new WeakMap();
const documentaryContinuations=new WeakMap();
const retainedVerificationOutputs=new WeakMap();
// Keep the original response and both captured streams intact. Only the live
// owner can reconcile a named witness reported on the wrong output stream.
function createRetainedVerificationOutput({request,returnedReceiptFile,captureFile,
  assertAuthority,attestStoppedWriter,attestCapture}={}) {
  if(request?.scope!=='milestone'||request.phase!=='execute'||request.linked_begin_key
    ||request.pending_questions?.length||[assertAuthority,attestStoppedWriter,attestCapture].some(fn=>typeof fn!=='function'))
    fail('retained-verification-output-live-authority-required');
  const roots=api('forge-code-roots'),side=api('forge-unit-sidecar');
  request=structuredClone(request);
  const manifestFile=request.resultFile+'.manifest.json';
  for(const file of [manifestFile,returnedReceiptFile,captureFile]){
    for(const root of [request.contextRoot,...request.execution_contract.code_roots.map(row=>row.path)])
      api('forge-xllm').validateResultFileTarget(file,root);
  }
  const files=[manifestFile,returnedReceiptFile,captureFile];
  const read=()=>files.map(file=>publicationRead(file,16*1024*1024));
  const [manifestBytes,receiptBytes,captureBytes]=read();
  const [manifest,receipt,saved]=[manifestBytes,receiptBytes,captureBytes].map(bytes=>JSON.parse(bytes));
  const facts={dispatch_id:request.dispatchId,manifest_sha256:hash(manifestBytes),
    receipt_sha256:hash(receiptBytes),capture_sha256:hash(captureBytes),result_sha256:roots.digest(receipt.result)};
  if(path.resolve(returnedReceiptFile)!==path.resolve(request.resultFile+'.receipt.json.'+facts.receipt_sha256+'.json')
    ||path.resolve(captureFile)!==path.join(path.dirname(path.resolve(request.resultFile)),'forge-verification-'+facts.capture_sha256+'.json')
    ||roots.digest(manifest.request)!==roots.digest(request)||receipt.kind!=='milestone-native-continuation'||receipt.phase!=='executed'
    ||receipt.fingerprint!==side.artifactFingerprint(request)||receipt.recovery_identity_sha256!==roots.digest(requestIdentity(request))
    ||!resultContract.validate(receipt.result).ok||receipt.result.status!=='done'||receipt.dispatch_id!==facts.dispatch_id
    ||receipt.manifest_sha256!==facts.manifest_sha256||saved.manifest_sha256!==facts.manifest_sha256
    ||saved.result_sha256!==facts.result_sha256||saved.dispatch_id!==facts.dispatch_id
    ||saved.schema_version!==1||saved.kind!=='native-verification-capture'||saved.capture?.passed!==true
    ||saved.verification_continuation||saved.artifact_advisory_review||!Array.isArray(receipt.code_state))
    fail('retained-verification-output-binding');
  const capture=saved.capture, sealed=manifest.verification_seal?.roots, observed=capture.gate?.roots;
  if(!Array.isArray(sealed)||!Array.isArray(observed)||sealed.length!==observed.length||!sealed.every(row=>{
    const checks=observed.find(root=>root.root_id===row.root_id)?.result?.checks;
    return Array.isArray(checks)&&checks.length===row.commands.length&&checks.every((check,i)=>check.command===row.commands[i]&&check.exitCode===0);
  }))fail('retained-verification-output-command-binding');
  const stderr=new Map();
  for(const item of receipt.result.must_haves_status.filter(row=>row.kind!=='artifact'))for(const evidence of item.evidence){
    const checks=observed.find(root=>root.root_id===evidence.root_id)?.result.checks;
    const check=checks?.find(row=>row.command===evidence.check);
    if(isObservedTestLine(check,evidence.stdout_line))continue;
    const output=check?.stderr;
    if(typeof output!=='string'||/^\[\.\.\.\d+ bytes elided\.\.\.\]$/m.test(output))
      fail('retained-verification-output-unobserved');
    const rows=output.split(/\r?\n/).filter(line=>line===evidence.stdout_line||line==='      '+evidence.stdout_line);
    if(rows.length!==1)fail('retained-verification-output-unobserved');
    stderr.set(roots.digest(evidence),{...evidence,stream:'stderr',observed_line:rows[0],summary:isGlobalEvidenceLine(evidence.stdout_line)});
  }
  if(!stderr.size)fail('retained-verification-output-no-correction');
  const check=()=>{
    assertAuthority();
    if(attestStoppedWriter()!==true||attestCapture(structuredClone(facts))!==true)fail('retained-verification-output-attestation');
    const current=read();
    if(current.some((bytes,i)=>hash(bytes)!==[facts.manifest_sha256,facts.receipt_sha256,facts.capture_sha256][i]))
      fail('retained-verification-output-changed');
  };
  check();
  const handle=Object.freeze({});
  retainedVerificationOutputs.set(handle,{facts,manifest_digest:roots.digest(manifest),request_digest:roots.digest(request),
    check,capture,stderr,code_state:receipt.code_state,evidence:{...facts,stderr:[...stderr.values()]}});
  return handle;
}
// Creates authority, never deserializes it. The new preparation owns its claim
// and protected metadata; the old manifest and executed partial remain evidence.
function createDocumentaryContinuation({originalManifestFile,originalResultFile,originalReceiptFile,
  request,documents,attestReview,attestStoppedWriter,assertAuthority,continuationManifestFile}={}) {
  if(typeof attestReview!=='function'||typeof attestStoppedWriter!=='function'||typeof assertAuthority!=='function')fail('documentary-live-authority-required');
  const roots=api('forge-code-roots'), reset=api('forge-surgical-reset');
  const files=[originalManifestFile,originalResultFile,originalReceiptFile];
  const bytes=files.map(file=>fs.readFileSync(file)), original=JSON.parse(bytes[0]), result=JSON.parse(bytes[1]), receipt=JSON.parse(bytes[2]);
  if(!resultContract.validate(result).ok||result.status!=='partial'||receipt.phase!=='executed'
    ||receipt.manifest_sha256!==hash(bytes[0])||roots.digest(receipt.result)!==roots.digest(result)
    ||receipt.dispatch_id!==original.request.dispatchId)fail('documentary-original-binding');
  if(request.dispatchId===original.request.dispatchId||request.resultFile===original.request.resultFile
    ||roots.digest(request.execution_contract)!==roots.digest(original.request.execution_contract)
    ||hash(fs.readFileSync(request.planFile))!==original.plan_sha256
    ||request.milestoneId!==original.request.milestoneId||request.sliceId!==original.request.sliceId
    ||request.taskId!==original.request.taskId)fail('documentary-continuation-identity');
  const originalCensus=svnCensusReferences(original.prepared.snapshots,original.request.resultFile);
  if(originalCensus.length&&path.resolve(originalManifestFile)!==path.resolve(original.request.resultFile+'.manifest.json'))
    fail('documentary-original-binding');
  for(const ref of originalCensus)for(const root of [request.contextRoot,...request.execution_contract.code_roots.map(row=>row.path)])
    api('forge-xllm').validateResultFileTarget(ref.file,root);
  assertSvnCensusReferences(originalCensus);
  const plan=fs.readFileSync(request.planFile,'utf8'), loc=api('forge-unit-sidecar').locations(request);
  const inventory=api('forge-delivery').inventoryPlan(plan,request.planFile,loc.rules[loc.delivery.input].unit);
  const writes=roots.validatePlan(plan,request.execution_contract).writes;
  if(!Array.isArray(documents)||documents.length!==writes.length)fail('documentary-documents-required');
  const preserved=documents.map(doc=>{
    const qualified=roots.resolvePath(request.execution_contract,doc.path,{legacy:request.execution_contract.code_roots.length===1});
    if(!writes.some(row=>row.root_id===qualified.root_id&&row.path===qualified.path))fail('documentary-document-unclaimed');
    const content=fs.readFileSync(doc.file);
    if(hash(content)!==doc.sha256)fail('documentary-document-hash');
    const state=receipt.code_state?.find(row=>row.root_id===qualified.root_id);
    const dirty=state?.pre_dirty?.find(row=>row.path===qualified.path);
    const vcsHash=state?.vcs==='svn'?hash(content):crypto.createHash('sha1').update(Buffer.concat([Buffer.from('blob '+content.length+'\0'),content])).digest('hex');
    if(!dirty||dirty.hash!==vcsHash)fail('documentary-returned-bytes-mismatch');
    return {...qualified,path:roots.qualified(qualified),file:doc.file,sha256:doc.sha256,content};
  });
  if(new Set(preserved.map(row=>row.path)).size!==writes.length)fail('documentary-documents-duplicate');
  const review=attestReview({plan,inventory:structuredClone(inventory),documents:preserved.map(({content,...row})=>row)});
  if(!review||!review.reviewer||!review.producer||review.reviewer===review.producer||!review.reference
    ||!Array.isArray(review.criteria)||review.pending_questions?.length)fail('documentary-independent-review-required');
  const required=inventory.criteria.filter(row=>row.origin!=='artifact');
  if(new Set(review.criteria.map(row=>row.criterion_id)).size!==required.length
    ||new Set(review.criteria.map(row=>row.criterion_id+'::'+row.root_id)).size!==review.criteria.length
    ||required.some(c=>!review.criteria.some(row=>row.criterion_id===c.id)))fail('documentary-review-coverage');
  for(const row of review.criteria){
    const criterion=required.find(c=>c.id===row.criterion_id);
    if(!criterion||row.text!==criterion.text||row.eligibility!=='documentary'||row.status!=='met'
      ||!nonEmpty(row.rationale)||!nonEmpty(row.evidence)||!Array.isArray(row.documents)||!row.documents.length
      ||row.documents.some(doc=>!preserved.some(p=>p.path===doc.path&&p.sha256===doc.sha256&&p.root_id===row.root_id)))fail('documentary-review-criterion');
  }
  // Reconciliation proof is the actual restored pre-write tree, not an imported
  // reset-success flag. Metadata may legitimately change between attempts.
  const assertReconciled=()=>{for(const snapshot of original.prepared.snapshots){
    const root=request.execution_contract.code_roots.find(row=>row.id===snapshot.root_id);
    const live=reset.captureAttemptSnapshot(root.path);
    if(live.start_sha!==snapshot.start_sha||roots.digest(live.pre_dirty)!==roots.digest(snapshot.pre_dirty))fail('documentary-original-not-reconciled');
  }};
  const evidence={schema_version:1,original_manifest_sha256:hash(bytes[0]),original_result_sha256:hash(bytes[1]),
    original_receipt_sha256:hash(bytes[2]),review_reference:review.reference,reviewer:review.reviewer,
    producer:review.producer,criteria:structuredClone(review.criteria)};
  evidence.fingerprint=api('forge-delivery').fingerprint(evidence);
  const resumedBytes=continuationManifestFile?fs.readFileSync(continuationManifestFile):null;
  const resumed=resumedBytes?JSON.parse(resumedBytes):null;
  if(resumed&&(path.resolve(continuationManifestFile)!==path.resolve(request.resultFile+'.manifest.json')
    ||roots.digest(wireProjection(resumed.request))!==roots.digest(wireProjection(request))
    ||roots.digest(resumed.documentary_continuation)!==roots.digest(evidence)
    ||roots.digest(resumed.prepared.snapshots.map(snapshotCensusBinding))!==roots.digest(original.prepared.snapshots.map(snapshotCensusBinding))))
    fail('documentary-resume-binding');
  const assertRestored=()=>{
    for(const snapshot of original.prepared.snapshots){
      const root=request.execution_contract.code_roots.find(row=>row.id===snapshot.root_id);
      const live=reset.captureAttemptSnapshot(root.path);
      const expected=new Map(snapshot.pre_dirty.map(row=>[row.path,row.hash]));
      for(const doc of preserved.filter(row=>row.root_id===root.id)){
        const q=roots.resolvePath(request.execution_contract,doc.path);
        if(hash(fs.readFileSync(q.absolute))!==doc.sha256)fail('documentary-reviewed-bytes-changed');
        const state=receipt.code_state.find(row=>row.root_id===root.id);
        expected.set(q.path,state.pre_dirty.find(row=>row.path===q.path).hash);
      }
      if(live.start_sha!==snapshot.start_sha||roots.digest([...expected].sort())!==roots.digest(live.pre_dirty.map(row=>[row.path,row.hash]).sort()))fail('documentary-restored-tree-changed');
    }
  };
  if(resumed)assertRestored();else assertReconciled();
  const derived=structuredClone(result);derived.status='done';
  for(const item of derived.must_haves_status){
    if(item.kind==='artifact'){if(item.status!=='met')fail('documentary-artifact-not-met');continue;}
    const row=review.criteria.find(row=>row.criterion_id===api('forge-delivery').unitKey(loc.rules[loc.delivery.input].unit)+':'+item.kind+':'+item.index);
    if(!row||item.status==='unmet')fail('documentary-negative-result');
    item.status='met';item.note=row.evidence;item.evidence=[];
  }
  const check=()=>{
    assertAuthority();if(attestStoppedWriter()!==true)fail('documentary-writer-not-stopped');
    if(files.some((file,index)=>hash(fs.readFileSync(file))!==hash(bytes[index]))
      ||preserved.some(doc=>hash(fs.readFileSync(doc.file))!==doc.sha256)
      ||resumedBytes&&hash(fs.readFileSync(continuationManifestFile))!==hash(resumedBytes))fail('documentary-original-changed');
  };
  check();const handle=Object.freeze({});
  documentaryContinuations.set(handle,{request_digest:roots.digest(wireProjection(request)),evidence,derived,preserved,check,assertReconciled,assertRestored,
    resumed_manifest_digest:resumed?roots.digest(resumed):null});return handle;
}
// Trusted host capability: imported receipts never authorize metadata changes.
// The original lease preimage must match the immutable prewrite snapshot.
function createLeaseRenewalReconciliation({savedManifestFile,originalLeaseBytes,ownerToken,generation,
  attestStoppedWriter,assertAuthority}={}) {
  if(!Buffer.isBuffer(originalLeaseBytes)||typeof attestStoppedWriter!=='function'||typeof assertAuthority!=='function')fail('lease-renewal-live-authority-required');
  const bytes=fs.readFileSync(savedManifestFile),manifest=JSON.parse(bytes),r=manifest.request;
  if(path.resolve(savedManifestFile)!==path.resolve(r.resultFile+'.manifest.json'))fail('lease-renewal-manifest-path');
  const lease=api('forge-unit-lease'),roots=api('forge-code-roots'),execution=api('forge-task-execution');
  const unit=r.unitType+'/'+r.taskId,file=lease.leaseFile(r.contextRoot,unit),relative=path.relative(r.contextRoot,file).replace(/\\/g,'/');
  if(hash(originalLeaseBytes)!==manifest.prepared.protected_owner[relative])fail('lease-renewal-original-hash');
  const original=JSON.parse(originalLeaseBytes),currentBytes=fs.readFileSync(file),current=JSON.parse(currentBytes);
  if(!lease.validRecord(original,unit)||!lease.validRecord(current,unit)
    ||!ownerToken||!generation||original.owner_token!==ownerToken||current.owner_token!==ownerToken
    ||original.generation!==generation||current.generation!==generation)fail('lease-renewal-owner-mismatch');
  const nonClock=value=>Object.fromEntries(Object.entries(value).filter(([key])=>!['heartbeat_at','expires_at'].includes(key)));
  if(roots.digest(nonClock(original))!==roots.digest(nonClock(current))
    ||current.heartbeat_at<original.heartbeat_at||current.expires_at<original.expires_at
    ||current.heartbeat_at>Date.now())fail('lease-renewal-fields-invalid');
  const expected={...manifest.prepared.protected_owner,[relative]:hash(currentBytes)};
  const check=publishing=>{
    assertAuthority();if(attestStoppedWriter()!==true)fail('lease-renewal-writer-not-stopped');
    if(hash(fs.readFileSync(savedManifestFile))!==hash(bytes)||hash(fs.readFileSync(file))!==hash(currentBytes))fail('lease-renewal-evidence-changed');
    if(lease.observe(r.contextRoot,unit).reason!=='lease-active')fail('lease-renewal-not-active');
    if(!publishing&&roots.digest(Object.entries(execution.protectedSnapshot(r.contextRoot)).sort())!==roots.digest(Object.entries(expected).sort()))fail('lease-renewal-unproved-metadata');
  };
  check(false);
  const handle=Object.freeze({}),evidence={kind:'trusted-parent-lease-renewal',manifest_sha256:hash(bytes),
    path:relative,original_sha256:hash(originalLeaseBytes),renewed_sha256:hash(currentBytes),
    allowed_fields:['heartbeat_at','expires_at'],writer_stopped:true};
  leaseRenewals.set(handle,{manifest_digest:roots.digest(manifest),check,evidence,manifest,relative,renewed_hash:hash(currentBytes)});return handle;
}
function reconcileLeaseRenewalSurface(handle,record,expected) {
  const renewal=leaseRenewals.get(handle),roots=api('forge-code-roots');
  if(!renewal||record.kind!=='native-execute-task'||record.manifest_sha256!==renewal.evidence.manifest_sha256
    ||record.dispatch_id!==renewal.manifest.request.dispatchId
    ||roots.digest(record.lease_reconciliation)!==roots.digest(renewal.evidence)
    ||roots.digest(record.milestone_delivery?.protected_owner)!==roots.digest(renewal.manifest.prepared.protected_owner)
    ||expected[renewal.relative]!==renewal.evidence.original_sha256)fail('lease-renewal-publication-binding');
  renewal.check(true);return {...expected,[renewal.relative]:renewal.renewed_hash};
}

const string = { type: 'string' };
const object = properties => ({ type: 'object', additionalProperties: false,
  required: Object.keys(properties), properties });
const array = items => ({ type: 'array', items });
const resultContract = api('forge-worker-result-contract').contract('milestone-recovery', object({
  status: { ...string, enum: ['done', 'partial', 'blocked'] }, summary: { ...string, minLength: 1 },
  files_changed: array(string), must_haves_status: array(object({
    item: string, status: { ...string, enum: ['met', 'unmet', 'unknown'] }, note: string,
    kind: { ...string, enum: ['truth', 'artifact', 'key_link'] }, index: { type: 'integer', minimum: 0 },
    root_id: string, evidence: array(object({ root_id: string, check: string, stdout_line: { ...string, minLength: 1 } })),
  })),
}));
function packagePrompt(request, prompt, options = {}) {
  const milestoneExecute = request.scope !== 'standalone-task' && request.unitType === 'execute-task';
  const promptApi = milestoneExecute ? api('forge-prompt') : null;
  // A string/flag cannot select the file-only captured channel. The same live,
  // request-bound WeakMap admission used by actual writers must be current.
  const captured = options.nativeHostAdmission !== undefined;
  if (captured) api('forge-native-host-bridge').assertNativeAdmission(options.nativeHostAdmission,request);
  if (promptApi && typeof prompt === 'string') prompt = promptApi.stripExecutionQuestionContext(prompt);
  if(captured){
    const checks='Claimed CODE_DIR product edits only; run plan checks.';
    if(typeof prompt!=='string'||prompt.split(checks).length!==2)fail('native-host-file-worker-prompt-shape');
    prompt=prompt.replace(checks,()=> 'Claimed CODE_DIR product edits only; the owner runs plan checks after the original tool return.');
    prompt='File-only captured-original-tool-return: use only admitted Read/Write. Do not run commands or claim they ran. Command names and stdout_line entries in must_haves_status.evidence are EXPECTED owner-verification selectors, not proof of execution. State that limitation explicitly in each relevant note; the owner must execute the exact checks and match actual retained output before any behavioral criterion passes.\n\n'+prompt;
  }
  const roots = api('forge-code-roots');
  const contract = roots.validateContract(request.execution_contract, { owner: request.contextRoot, revalidate: true });
  for (const root of [contract.owner, ...contract.code_roots.map(row => row.path)])
    api('forge-xllm').validateResultFileTarget(request.resultFile, root);
  const standalone = request.scope === 'standalone-task';
  const execution = standalone ? api('forge-task-execution').prepare({ ...request, nativeInvocation: options.nativeInvocation }, request.contextRoot || request.cwd, request.cwd) : null;
  const sections = standalone ? [] : inputSections(request);
  const inputs = sections.map(([label, file]) => {
    if (!file) fail('milestone-payload-input-required');
    const text = readInput(file).toString('utf8');
    return '\n## ' + label + '\n' + (promptApi ? promptApi.escapeExecutionQuestionFrames(text) : text);
  }).join('\n');
  const plan = readInput(request.planFile).toString('utf8');
  const checked = roots.validatePlan(plan, contract);
  requireExplicitVerify(plan,request);
  if (execution) {
    const procedure = api('forge-procedure-context').loadProcedureContext({ cwd: request.cwd,
      phase: 'execute-loose-task', forgeHome: process.env.FORGE_HOME || path.resolve(__dirname, '..') });
    prompt = api('forge-xllm').buildExecutePrompt(plan, { capability: api('forge-must-haves').resolveCapability(plan).capability,
      constraints: request.constraints, securityText: execution.securityText, contextText: execution.contextText,
      procedure, outputChannel: 'json-only' });
    const recovery = api('forge-procedure-context').loadProcedureContext({ cwd: request.cwd,
      phase: 'recovery', forgeHome: process.env.FORGE_HOME || path.resolve(__dirname, '..') });
    const present = new Set(procedure.modules.map(row => row.id));
    prompt += '\n\n' + recovery.content.split(/(?=<!-- forge-procedure:)/)
      .filter(segment => segment.trim() && !present.has(/^<!-- forge-procedure:([^>]+) -->/.exec(segment)?.[1])).join('');
  }
  const packaged = prompt + '\n## Execution boundaries\nPhysical CODE_DIR: ' + request.cwd
    + '\nOwner (parent publication only): ' + contract.owner + '\nDeclared writes: ' + JSON.stringify(checked.writes)
    + (captured ? '\nDo not edit owner metadata or write any TEMP/spool response file. Return the exact native result envelope through the ORIGINAL Agent tool response. The owner retains the original capture and writes its already-admitted spool; only the owner verifies commands and publishes.' : '\nDo not edit owner metadata. Write the response only to this validated TEMP result path: ' + request.resultFile)
    + '\nVerification policy: ' + JSON.stringify(verificationPolicy(request, plan).seal) + inputs + '\n' + resultContract.instruction();
  if (!promptApi) return packaged;
  return promptApi.appendExecutionQuestionContext(packaged, promptApi.executionQuestionContext({
    cwd: contract.owner, milestoneId: request.milestoneId, sliceId: request.sliceId,
    taskId: request.taskId, workflowId: request.workflowId,
  }));
}
function inputSections(request) {
  const sections = [['Plan', request.planFile], ['Context', request.contextFile]];
  if (request.securityFile || request.gates?.security !== 'not-applicable') sections.push(['Security', request.securityFile]);
  const research = request.researchFile || path.join(request.contextRoot, '.gsd', 'milestones', request.milestoneId,
    'slices', request.sliceId, request.sliceId + '-RESEARCH.md');
  if (fs.existsSync(research)) sections.push(['Research', research]);
  return sections;
}
// Every mandatory native input observation uses a descriptor-bounded stable
// read, including packaging, preparation and later lifecycle revalidation.
const INPUT_MAX_BYTES = api('forge-unit-sidecar').EXECUTION_INPUT_MAX_BYTES;
function readInput(file) {
  return api('forge-unit-sidecar').readExecutionInput(file);
}
function verificationPolicy(request, plan) {
  const identity = {dispatch_id:request.dispatchId,unit_type:request.unitType,milestone_id:request.milestoneId,
    slice_id:request.sliceId,task_id:request.taskId,request_sha256:api('forge-code-roots').digest(wireProjection(request))};
  const seal = api('forge-verify').normalizeExecutionVerification(request.execution_contract,plan,request.verification||{},{},identity);
  return {identity,seal};
}

function requireExplicitVerify(text,request){
  const commands=api('forge-verify').parsePlanVerify(text);
  if(!commands?.length){
    const declared=request?.verification;
    if(declared&&(declared.preferenceCommands?.length||Object.values(declared.commandsByRoot||{}).some(list=>list?.length))){verificationPolicy(request,text);return declared;}
    fail('milestone-explicit-verify-required');
  }
  return typeof commands==='string'?[commands]:commands;
}
// Issue 284: a flagged executable artifact is proved only by named lines of its
// own local execution plus structural existence. Eligibility is a closed list of
// heuristic false positives; the disposition comes from the trusted envelope,
// never from the worker note. Everything else keeps the substantive binding.
const ADVISORY_REGEX_NAMES=new Set(['empty_function_body']);
const GLOBAL_SUMMARY_LINES=[
  /^(?:ℹ|#)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/i,
  /\ball\s+(?:the\s+)?(?:tests?|scenarios?|checks?|suites?|cases?|assertions?|specs?)\s+(?:have\s+)?(?:passed|pass|ok|green|succeeded)\b/i,
  /\btodos\s+os\s+(?:testes|cen[aá]rios|checks|casos)\s+(?:passaram|ok|verdes)\b/i,
  /^(?:pass(?:ed)?|fail(?:ed)?|ok|tests?|passing|failing)\s*[:=]?\s*\d+\b/i,
  /^\d+\s*(?:\/\s*\d+\s*)?(?:tests?|checks?|scenarios?|passing|passed|ok|testes?|cen[aá]rios?)\b/i,
  /^(?:[✓✔✅]\s*)?(?:pass(?:ed)?|ok|success|succeeded|done|green|tudo\s+ok|sucesso|passou)[.!]?$/i,
  /^tests?\s+(?:passed|ok|completed)\b/i,
  // Suite footers of any prefix length/suffix metadata: "<anything> tests passed (...)", "N checks passed; ...".
  /\b(?:tests?|scenarios?|checks?|suites?|cases?|specs?|assertions?)\s+(?:have\s+)?(?:passed|pass|ok|green|succeeded|completed)\b/i,
  /^1\.\.\d+$/,
];
const ADVISORY_LIMIT='Flags heurísticas mantidas visíveis; comportamento provado só por linhas nomeadas da execução local do próprio artefato, sem alegação de CI remoto ou UAT.';
const isGlobalEvidenceLine=line=>GLOBAL_SUMMARY_LINES.some(pattern=>pattern.test(String(line).trim()));
function advisoryArtifactBindings(item,criterion_id,match,qualified,artifactEnvelope,capture){
  const {row,index:row_index}=match,flags=Array.isArray(row.flags)?row.flags:[];
  if(row.exists!==true||row.substantive!==false||!flags.length||flags.some(flag=>!flag||typeof flag!=='object'||flag.level!=='substantive'
    ||!ADVISORY_REGEX_NAMES.has(flag.regex_name)||flag.reason!==undefined||!Number.isInteger(flag.line_number)))fail('artifact-advisory-ineligible');
  const command='node '+qualified.path,roots=api('forge-code-roots');
  const verification=capture.gate.roots.find(root=>root.root_id===item.root_id);
  const advisory_disposition={state:'advisory-retained',scope:'named-lines-from-executed-artifact',command,
    flags:flags.map(({level,regex_name,line_number})=>({level,regex_name,line_number})),limit:ADVISORY_LIMIT};
  const bindings=[];
  for(const evidence of item.evidence){
    if(evidence.root_id!==item.root_id)fail('artifact-evidence-root-mismatch');
    const check_index=evidence.check===command?(verification?.result.checks.findIndex(check=>check.command===command)??-1):-1;
    if(check_index<0)fail('artifact-evidence-not-executed');
    const check=verification.result.checks[check_index];
    if(check.exitCode!==0||check.skipped)fail('artifact-evidence-negative');
    if(artifactEnvelope.revision!==verification.revision||roots.digest(artifactEnvelope.workspace)!==roots.digest(verification.workspace)
      ||roots.digest(artifactEnvelope.workspace_projection??null)!==roots.digest(verification.workspace_projection??null))fail('artifact-evidence-stale');
    const line=evidence.stdout_line;
    if(!nonEmpty(line))fail('artifact-evidence-line-empty');
    if(isGlobalEvidenceLine(line))fail('artifact-evidence-global-summary');
    if(!isObservedTestLine(check,line))fail('criterion-unobserved-evidence');
    bindings.push({criterion_id,root_id:item.root_id,coverage:'behavioral',source:{kind:'verification',check_index},observed_test_lines:[line],
      evidence_limit:'Named assertion observed in actual local execution of the artifact itself; no remote CI or UAT claim.',advisory_disposition:structuredClone(advisory_disposition)});
  }
  bindings.push({criterion_id,root_id:item.root_id,coverage:'structural',source:{kind:'artifact',row_index,property:'exists'},advisory_disposition:structuredClone(advisory_disposition)});
  return bindings;
}
function criterionBindings(result,capture,unitKey,{inventory,contract,documentary,coveragePolicy,artifactAdvisoryReview,retainedVerificationOutput}={}){
  const bindings=[];
  const retainedOutput=retainedVerificationOutputs.get(retainedVerificationOutput);
  if(retainedVerificationOutput!==undefined&&(!retainedOutput||hash(JSON.stringify(result))!==retainedOutput.facts.result_sha256
    ||hash(JSON.stringify(capture))!==hash(JSON.stringify(retainedOutput.capture))))fail('retained-verification-output-binding');
  const artifactReview=artifactAdvisoryReview===undefined?null:api('forge-native-artifact-advisory').read(artifactAdvisoryReview);
  if(artifactReview&&api('forge-code-roots').digest(result)!==artifactReview.result_digest)fail('artifact-advisory-result-changed');
  if(!capture?.passed||!result.must_haves_status?.length)fail('criterion-evidence-required');
  if(!inventory?.structured||inventory.diagnostics.length||!inventory.criteria.length)fail('criterion-inventory-required');
  const expected=new Map(inventory.criteria.map(c=>[c.id,c]));
  const seen=new Set();
  for(const item of result.must_haves_status){
    if(item.status!=='met'||!['truth','artifact','key_link'].includes(item.kind)||!Number.isInteger(item.index)||item.index<0)fail('criterion-unmet-or-invalid');
    const criterion_id=unitKey+':'+item.kind+':'+item.index;
    // kind/index identify the canonical inventory; item is the worker's display
    // label, whose public schema permits paraphrases. Keep that original result
    // intact while bindings use the canonical criterion ID and observed evidence.
    if(!expected.has(criterion_id)||typeof item.item!=='string'||!item.item.trim()||typeof item.note!=='string')fail('criterion-foreign-or-schema-invalid');
    if(seen.has(criterion_id))fail('criterion-duplicate');seen.add(criterion_id);
    if(item.kind==='artifact'){
      if(!item.root_id)fail('artifact-root-required');
      const qualified=api('forge-code-roots').resolvePath(contract,expected.get(criterion_id).artifact_path,{legacy:contract.code_roots.length===1});
      if(qualified.root_id!==item.root_id)fail('artifact-root-mismatch');
      const envelope=capture.artifacts.find(root=>root.root_id===item.root_id);
      const rowPath=api('forge-code-roots').qualified(qualified);
      const matches=(envelope?.result.rows||[]).map((row,index)=>({row,index})).filter(x=>x.row.path===rowPath);
      if(matches.length!==1)fail('artifact-row-missing-or-ambiguous');
      const reviewed=matches[0].row.substantive===false
        ?artifactReview?.bindings(criterion_id,item,matches[0],qualified,envelope,capture):null;
      if(reviewed){bindings.push(...reviewed);continue;}
      if(matches[0].row.substantive===true||!item.evidence?.length){
        bindings.push({criterion_id,root_id:item.root_id,coverage:'structural',source:{kind:'artifact',row_index:matches[0].index,property:'substantive'}});continue;
      }
      bindings.push(...advisoryArtifactBindings(item,criterion_id,matches[0],qualified,envelope,capture));continue;
    }
    const policy=coveragePolicy?.criteria.find(row=>row.criterion_id===criterion_id);
    const reviewed=documentary?.criteria.filter(row=>row.criterion_id===criterion_id);
    if(reviewed?.length){for(const row of reviewed)bindings.push({criterion_id,root_id:row.root_id,coverage:'documentary',source:{kind:'artifact',property:'documentary'}});
      if(!policy||!policy.requirements.some(row=>row.coverage==='behavioral'))continue;}
    if(!item.evidence?.length)fail('criterion-observed-evidence-required');
    const before=bindings.length;
    for(const evidence of item.evidence){
      const envelope=capture.gate.roots.find(root=>root.root_id===evidence.root_id);
      const index=envelope?.result.checks.findIndex(check=>check.command===evidence.check)??-1;
      const stderr=retainedOutput?.stderr.get(api('forge-code-roots').digest(evidence));
      if(index<0||!isObservedTestLine(envelope.result.checks[index],evidence.stdout_line)&&!stderr)fail('criterion-unobserved-evidence');
      // An aggregate footer may corroborate a command's success, but cannot
      // alone bind a criterion when recovering a witness from another stream.
      if(retainedOutput&&isGlobalEvidenceLine(evidence.stdout_line))continue;
      bindings.push({criterion_id,root_id:evidence.root_id,coverage:'behavioral',source:{kind:'verification',check_index:index},
        observed_test_lines:[stderr?.observed_line||evidence.stdout_line],evidence_limit:stderr
          ?'Named output observed on stderr of the retained successful local check.'
          :'Named assertion observed in actual local verification output; no remote CI or UAT claim.'});
    }
    if(bindings.length===before)fail('criterion-observed-evidence-required');
  }
  if(seen.size!==expected.size||[...expected.keys()].some(id=>!seen.has(id)))fail('criterion-coverage-incomplete');
  for(const policy of coveragePolicy?.criteria||[]){
    const rows=bindings.filter(row=>row.criterion_id===policy.criterion_id);
    for(const requirement of policy.requirements){
      if(!rows.some(row=>row.root_id===requirement.root_id&&row.coverage===requirement.coverage))fail('criterion-required-coverage-missing');
    }
    for(const row of rows)row.required_coverages=structuredClone(policy.requirements);
  }
  return bindings;
}
function readDocumentarySource(source,contract,budget){
  const file=source.external===true?source.path:api('forge-code-roots').resolvePath(contract,source.path,{legacy:contract.code_roots.length===1}).absolute;
  const checked=api('forge-empirical-sources').checkedPath(file);
  const read=api('forge-autonomy-sources').readBoundedStableFile(checked,1048576,{expectedReal:checked});
  if(read.error)fail('documentary-source-'+read.error);
  if(!budget.paths.has(checked)){budget.paths.add(checked);budget.bytes+=read.buffer.length;}
  if(budget.bytes>8388608)fail('documentary-sources-total-bytes');
  const sha256=hash(read.buffer);
  if(source.external===true&&source.sha256!==sha256)fail('documentary-source-hash-changed');
  return {...source,sha256};
}
function validateCoveragePolicy(policy,inventory,contract){
  if(policy===undefined)return null;
  const roots=api('forge-code-roots');
  if(!policy||policy.schema_version!==1||!Array.isArray(policy.criteria)||!policy.criteria.length
    ||policy.criteria.length>inventory.criteria.length)fail('documentary-policy-invalid');
  const seen=new Set();
  const budget={paths:new Set(),bytes:0};
  for(const row of policy.criteria){
    const criterion=inventory.criteria.find(c=>c.id===row.criterion_id&&c.origin!=='artifact');
    if(!criterion||criterion.aspects.length!==1||!['default','declared-link'].includes(criterion.aspects[0])||seen.has(row.criterion_id)||row.text!==criterion.text||!Array.isArray(row.requirements)
      ||!row.requirements.length||row.requirements.length>64||!Array.isArray(row.sources)||!row.sources.length||row.sources.length>64)fail('documentary-policy-invalid');
    seen.add(row.criterion_id);
    const keys=new Set();
    for(const req of row.requirements){
      const key=JSON.stringify([req.aspect,req.root_id,req.coverage]);
      if(Object.keys(req).sort().join(',')!=='aspect,coverage,root_id'||!criterion.aspects.includes(req.aspect)
        ||!contract.code_roots.some(r=>r.id===req.root_id)||!['behavioral','documentary'].includes(req.coverage)||keys.has(key))fail('documentary-policy-invalid');
      keys.add(key);
    }
    if(!row.requirements.some(req=>req.coverage==='documentary'))fail('documentary-policy-invalid');
    for(const source of row.sources){
      if(!contract.code_roots.some(r=>r.id===source.root_id)||typeof source.path!=='string')fail('documentary-policy-source-invalid');
      // Explicit external read-only sources are sealed as paths, never added to writes.
      if(source.external===true){
        if(!path.isAbsolute(source.path)||!/^[a-f0-9]{64}$/.test(source.sha256||''))fail('documentary-policy-source-invalid');
        readDocumentarySource(source,contract,budget);
      }
      else if(roots.resolvePath(contract,source.path,{legacy:contract.code_roots.length===1}).root_id!==source.root_id)fail('documentary-policy-source-invalid');
    }
  }
  return structuredClone(policy);
}
// Caller supplies the exact saved output of its single canonical resolver call,
// already-held claim/gates, and real native binding. Never resolves or changes route.
// Phase and per-check observers are synchronous and best-effort: closed records,
// no durable write, and an observer error never changes a result or refusal.
function phaseNotifier(onPhase,r){
  if(typeof onPhase!=='function')return()=>{};
  return phase=>{try{onPhase(Object.freeze({schema_version:1,phase,dispatch_id:r.dispatchId,unit:r.unitType+'/'+r.taskId,
    worker_mode:'native',at:new Date().toISOString()}));}catch{/* observer errors never affect delivery */}};
}
const publicationAttempts=new WeakMap(),publicationResults=new WeakMap(),publicationWitnesses=new WeakMap(),attemptWitnesses=new WeakMap();
function publicationRead(file,maxBytes){
  if(typeof file!=='string'||!path.isAbsolute(file)||path.resolve(file)!==file)fail('native-publication-path');
  const physical=()=>{let cursor=path.parse(file).root;
    const parts=file.slice(cursor.length).split(path.sep).filter(Boolean);
    for(let i=0;i<parts.length;i++){
      cursor=path.join(cursor,parts[i]);const stat=fs.lstatSync(cursor);
      if(stat.isSymbolicLink()||(i<parts.length-1?!stat.isDirectory():!stat.isFile()||stat.nlink!==1))fail('native-publication-path-type');
    }
  };physical();
  const observed=api('forge-autonomy-sources').readBoundedStableFile(file,maxBytes,{expectedReal:file});
  if(observed.error)fail('native-publication-read-'+observed.error);
  if(observed.stat.nlink!==1)fail('native-publication-path-type');physical();
  return observed.buffer;
}

// Only ordinary SVN files outside the retained claim may carry later changes into a pause.
function inspectUnclaimedPartialChanges(contract, claim, returned, observed) {
  const roots = api('forge-code-roots');
  if (contract.code_roots.length !== 1 || returned.length !== 1 || observed.length !== 1)
    fail('native-partial-code-changed');
  const [before] = returned, [after] = observed, [root] = contract.code_roots;
  if (before.vcs !== 'svn' || after.vcs !== 'svn' || root.vcs !== 'svn'
      || before.root_id !== root.id || after.root_id !== root.id
      || before.identity_sha256 !== root.identity_sha256 || after.identity_sha256 !== root.identity_sha256
      || before.start_sha !== after.start_sha) fail('native-partial-code-changed');

  const census = rows => {
    const entries = new Map();
    for (const row of rows) {
      const key = roots.key(row.path);
      if (entries.has(key)) fail('native-partial-code-changed');
      entries.set(key, row);
    }
    return entries;
  };
  const original = census(before.pre_dirty), current = census(after.pre_dirty);
  const changes = [];
  for (const key of [...new Set([...original.keys(), ...current.keys()])].sort()) {
    const old = original.get(key), now = current.get(key);
    if (roots.digest(old || null) === roots.digest(now || null)) continue;
    if (!now || old && old.path !== now.path || !/^[a-f0-9]{64}$/.test(now.hash)
        || old && !/^[a-f0-9]{64}$/.test(old.hash)) fail('native-partial-code-changed');
    const entry = roots.resolvePath(contract, { root_id: root.id, path: now.path });
    const occupied = claim.paths.some(held => {
      if (held.root_id !== root.id) return false;
      const heldPath = roots.key(held.path);
      return roots.covers({ root_id: root.id, path: heldPath }, { root_id: root.id, path: key })
        || heldPath.startsWith(key + '/');
    });
    const stat = fs.lstatSync(entry.absolute);
    if (occupied || !stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink()
        || hash(readInput(entry.absolute)) !== now.hash) fail('native-partial-code-changed');
    changes.push({ path: entry.path, before: old?.hash ?? null, after: now.hash,
      before_entry_sha256: old ? roots.digest(old) : null, after_entry_sha256: roots.digest(now) });
  }
  if (!changes.length) fail('native-partial-code-changed');
  return changes;
}

function capturePartialSvnEvidence(root, observed) {
  const roots = api('forge-code-roots');
  const snapshot = api('forge-surgical-reset').captureAttemptSnapshot(root.path);
  if (snapshot.vcs !== 'svn' || snapshot.start_sha !== observed.start_sha
      || roots.digest(snapshot.pre_dirty) !== roots.digest(observed.pre_dirty))
    fail('native-partial-code-changed');
  return snapshot.svn_state;
}

function samePartialSvnBaseline(original, current) {
  const roots = api('forge-code-roots');
  return original.baseline.fingerprint === current.baseline.fingerprint
    && roots.digest(original.baseline.local_nodes) === roots.digest(current.baseline.local_nodes);
}

function assertPartialSvnMetadata(original, current) {
  const roots = api('forge-code-roots');
  if (!api('forge-vcs').validateSvnStrictSnapshot(original)
      || original.coverage.scope !== 'all-local-descendants'
      || !samePartialSvnBaseline(original, current))
    fail('native-partial-code-changed');
  // The executed receipt records content. Require the original property bytes
  // for the drift exception because an older result cannot prove later props.
  const empty = hash('[]');
  const properties = snapshot => snapshot.entries
    .filter(entry => entry.properties_hash !== empty)
    .map(entry => [roots.key(entry.path), entry.properties_hash]).sort((a, b) => a[0].localeCompare(b[0]));
  if (roots.digest(properties(original)) !== roots.digest(properties(current)))
    fail('native-partial-code-changed');
}

// The controller supplies the original BEGIN-bound request and freshly reconciles
// the stopped writer. This checks its returned evidence without running verification.
function inspectReturnedPartial({ request, identity, receiptFile, receiptSha, checkInputs, reactivatingOwner,
  attestUnclaimedChanges }) {
  const roots = api('forge-code-roots');
  const execution = api('forge-task-execution');
  const recovery = api('forge-attempt-recovery');
  const custody = api('forge-write-claim');
  const { claim, execution_contract: contract, resultFile } = request;
  const held = request.runId && api('forge-runs').get(request.contextRoot || request.cwd, request.runId);
  if (claim?.schema_version !== 2 || !claim.generation || claim.unit !== 'execute-task/' + identity.task_id
      || !held || held.kind !== 'milestone' || held.batch_locator
      || (held.active !== true && !(reactivatingOwner && held.active === false))
      || !custody.isHeld(held.write_claim) || roots.digest(held.write_claim) !== roots.digest(claim)
      || !custody.ordinaryRetainedProjection(held, contract)) fail('execution-claim-generation-stale');
  roots.claimGroups(claim);
  if (typeof resultFile !== 'string' || !path.isAbsolute(resultFile)
      || path.resolve(receiptFile) !== path.resolve(resultFile + '.receipt.json.' + receiptSha + '.json'))
    fail('native-partial-receipt-path');
  const manifestFile = path.resolve(resultFile + '.manifest.json');
  const read = file => {
    const resolved = path.resolve(file);
    recovery.validateStateTarget(resolved, request, contract);
    return publicationRead(resolved, 16 * 1024 * 1024);
  };
  const receiptBytes = read(receiptFile);
  if (hash(receiptBytes) !== receiptSha) fail('native-partial-receipt-changed');
  const receipt = JSON.parse(receiptBytes);
  const manifestBytes = read(manifestFile);
  if (hash(manifestBytes) !== receipt.manifest_sha256) fail('native-partial-manifest-changed');
  const manifest = JSON.parse(manifestBytes);
  if (receipt.kind !== 'milestone-native-continuation' || receipt.phase !== 'executed'
      || receipt.result?.status !== 'partial' || !resultContract.validate(receipt.result).ok
      || receipt.dispatch_id !== request.dispatchId || receipt.recovery_identity_sha256 !== roots.digest(identity)
      || roots.digest(receipt.route) !== roots.digest(request.route)
      || roots.digest(manifest.request) !== roots.digest(wireProjection(request))
      || roots.digest(manifest.prepared?.execution_contract) !== roots.digest(contract))
    fail('native-partial-binding');
  const writes = manifest.prepared.claims;
  if (!Array.isArray(writes) || !writes.length
      || (roots.digest(claim.execution_contract) !== roots.digest(contract)
        || writes.some(write => !claim.paths.some(heldPath => roots.covers(heldPath, write))))
      && !custody.coversRetainedExecution(held, contract, writes)) fail('execution-held-claim-mismatch');
  assertSvnCensusReferences(svnCensusReferences(manifest.prepared.snapshots, resultFile));
  if (checkInputs) {
    const plan = readInput(request.planFile);
    if (hash(plan) !== manifest.plan_sha256 || hash(readInput(request.contextFile)) !== manifest.context_sha256
        || manifest.inputs.some(input => hash(readInput(input.file)) !== input.sha256)
        || roots.digest(roots.validatePlan(plan.toString('utf8'), contract).writes) !== roots.digest(writes))
      fail('native-partial-input-changed');
  }
  const currentState = execution.replayState(request.cwd, contract);
  if (roots.digest(currentState) !== roots.digest(receipt.code_state)) {
    if (typeof attestUnclaimedChanges !== 'function') fail('native-partial-code-changed');
    const changes = inspectUnclaimedPartialChanges(contract, claim, receipt.code_state, currentState);
    const root = contract.code_roots[0];
    const current = capturePartialSvnEvidence(root, currentState[0]);
    assertPartialSvnMetadata(readSnapshotSvnState(resultFile, manifest.prepared.snapshots[0]), current);
    const codeEvidence = execution.svnCodeEvidence(root, current);
    // Validate original worker attribution before considering the later delta.
    execution.verifyRetainedPartialResult(request.cwd, manifest.prepared, receipt.result, receipt.code_state[0]);
    const challenge = { root_id: contract.primary_root_id, receipt_sha256: receiptSha,
      claim_sha256: roots.digest(claim), changes };
    const digest = roots.digest(challenge);
    if (attestUnclaimedChanges({ ...structuredClone(challenge), delta_sha256: digest }) !== digest)
      fail('native-partial-unclaimed-unattested');
    const recheck = capturePartialSvnEvidence(root, currentState[0]);
    if (!samePartialSvnBaseline(current, recheck)
        || roots.digest(execution.svnCodeEvidence(root, recheck)) !== roots.digest(codeEvidence))
      fail('native-partial-code-changed');
  } else {
    execution.verifyResult(request.cwd, manifest.prepared, receipt.result);
  }
  if (hash(read(manifestFile)) !== receipt.manifest_sha256 || hash(read(receiptFile)) !== receiptSha)
    fail('native-partial-evidence-changed');
  return receipt;
}
function artifactTarget(owner,relative){
  if(typeof relative!=='string'||!relative.startsWith('.gsd/')||relative.includes('\\')
      ||path.posix.normalize(relative)!==relative||relative.split('/').some(part=>!part||part==='.'||part==='..'))fail('native-publication-artifact-path');
  const target=path.resolve(owner,...relative.split('/')),rel=path.relative(owner,target);
  if(rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))fail('native-publication-artifact-path');
  return target;
}
function absentPublicationTarget(file){
  let cursor=path.parse(file).root;
  for(const part of file.slice(cursor.length).split(path.sep).filter(Boolean)){
    cursor=path.join(cursor,part);let stat;
    try{stat=fs.lstatSync(cursor);}catch(error){if(error.code==='ENOENT')return true;throw error;}
    if(stat.isSymbolicLink()||!stat.isDirectory()&&cursor!==file)fail('native-publication-path-type');
  }
  return false;
}
function publicationFacts(entry,request,complete){
  const roots=api('forge-code-roots');
  if(!request||roots.digest(request)!==entry.facts.request_sha256
      ||roots.digest(entry.liveRequest)!==entry.facts.request_sha256||roots.digest(entry.record)!==entry.record_sha256)fail('native-original-publication-required');
  if(!publicationRead(entry.facts.manifest.file,entry.manifestBytes.length).equals(entry.manifestBytes)
      ||!publicationRead(entry.facts.receipt.file,entry.receiptBytes.length).equals(entry.receiptBytes))fail('native-publication-evidence-changed');
  for(const artifact of entry.artifacts){
    if(absentPublicationTarget(artifact.file)){
      if(complete||artifact.before!==null)fail('native-publication-artifact-changed');
      continue;
    }
    const bytes=publicationRead(artifact.file,Math.max(artifact.afterBytes.length,artifact.beforeBytes?.length||INPUT_MAX_BYTES));
    const after=bytes.equals(artifact.afterBytes),before=artifact.before!==null&&hash(bytes)===artifact.before;
    if(!after&&(complete||!before))fail('native-publication-artifact-changed');
  }
  for(const input of entry.inputs){
    const artifact=entry.artifacts.find(a=>a.file===input.file);
    if(artifact&&artifact.before===input.sha256)continue; // Exactly measured publication transition only.
    if(hash(readInput(input.file))!==input.sha256)fail('native-publication-input-changed');
  }
  const facts=structuredClone(entry.facts);
  Object.freeze(facts.manifest);Object.freeze(facts.receipt);facts.artifacts.forEach(Object.freeze);Object.freeze(facts.artifacts);
  return Object.freeze(facts);
}
function getPublicationWitness(actualResult,{request}={}){
  const witness=actualResult&&publicationResults.get(actualResult);
  if(!witness)fail('native-original-publication-required');assertOriginalPublicationWitness(witness,{request});return witness;
}
function assertOriginalPublicationWitness(witness,{request}={}){
  const entry=witness&&publicationWitnesses.get(witness);if(!entry)fail('native-original-publication-required');
  return publicationFacts(entry,request,true);
}
function getPublicationAttemptWitness(originalPointer,{request}={}){
  const witness=originalPointer&&publicationAttempts.get(originalPointer);
  if(!witness)fail('native-original-publication-attempt-required');assertOriginalPublicationAttemptWitness(witness,{request});return witness;
}
function assertOriginalPublicationAttemptWitness(witness,{request}={}){
  const entry=witness&&attemptWitnesses.get(witness);if(!entry)fail('native-original-publication-attempt-required');
  return publicationFacts(entry,request,false);
}
function writeAttemptSpool(request,handle,role,file,bytes,options){
  if(handle===undefined)return fs.writeFileSync(file,bytes,options);
  const admission=api('forge-native-host-bridge').assertNativeAdmission(handle,request);
  return admission.writeImmutable(role,file,Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes));
}
// A strict SVN census inventories and hashes every path (183k rows, ~60 MB in a
// real working copy), which no bounded manifest can carry. The manifest keeps
// {sha256, bytes} of the exact census bytes; the census lives in an immutable,
// content-addressed sibling of the result file. Legacy embedded snapshots stay valid.
const svnCensusLimits=api('forge-native-host-bridge').LIMIT;
const SVN_STATE_MAX_BYTES=svnCensusLimits.snapshot;
function svnStateFile(resultFile,sha256){return resultFile+'.svn-state.'+sha256+'.json';}
function externalizeSvnStates(snapshots,resultFile){
  const pending=new Map();let total=0;
  const out=snapshots.map(snapshot=>{
    if(!Object.hasOwn(snapshot,'svn_state'))return snapshot;
    const bytes=Buffer.from(JSON.stringify(snapshot.svn_state));
    if(bytes.length>SVN_STATE_MAX_BYTES)fail('native-svn-state-bound');
    const sha256=hash(bytes),{svn_state,...rest}=snapshot;
    if(!pending.has(sha256)){
      total+=bytes.length;
      if(total>svnCensusLimits.snapshotAggregate)fail('native-svn-state-aggregate');
      pending.set(sha256,{file:svnStateFile(resultFile,sha256),bytes});
    }
    return {...rest,svn_state_ref:{sha256,bytes:bytes.length}};
  });
  return {snapshots:out,pending:[...pending.values()]};
}
function svnStateRef(snapshot){
  const ref=snapshot?.svn_state_ref;
  if(!ref||typeof ref!=='object'||Array.isArray(ref)||Object.keys(ref).sort().join(',')!=='bytes,sha256'
    ||typeof ref.sha256!=='string'||!/^[a-f0-9]{64}$/.test(ref.sha256)||!Number.isSafeInteger(ref.bytes)||ref.bytes<1||ref.bytes>SVN_STATE_MAX_BYTES
    ||Object.hasOwn(snapshot,'svn_state'))fail('native-svn-state-ref-invalid');
  return ref;
}
function snapshotCensusBinding(snapshot){
  if(!Object.hasOwn(snapshot,'svn_state'))return snapshot;
  const {svn_state,...rest}=snapshot,bytes=Buffer.from(JSON.stringify(svn_state));
  return {...rest,svn_state_ref:{sha256:hash(bytes),bytes:bytes.length}};
}
// Returns the exact census bound by a manifest snapshot, embedded or external.
function readSnapshotSvnState(resultFile,snapshot){
  if(!Object.hasOwn(snapshot||{},'svn_state_ref'))return snapshot?.svn_state;
  const ref=svnStateRef(snapshot),file=svnStateFile(resultFile,ref.sha256);
  const bytes=api('forge-native-host-bridge').readNativeSvnCensusEvidence(file,ref,true);
  try{return JSON.parse(bytes);}catch{fail('native-svn-state-changed');}
}
function svnCensusReferences(snapshots,resultFile){
  const references=new Map();let total=0;
  for(const snapshot of snapshots){
    if(!Object.hasOwn(snapshot,'svn_state_ref'))continue;
    const ref=svnStateRef(snapshot),previous=references.get(ref.sha256);
    if(previous){if(previous.bytes!==ref.bytes)fail('native-svn-state-ref-invalid');continue;}
    total+=ref.bytes;
    if(total>svnCensusLimits.snapshotAggregate)fail('native-svn-state-aggregate');
    references.set(ref.sha256,{...ref,file:svnStateFile(resultFile,ref.sha256)});
  }
  return [...references.values()];
}
function assertSvnCensusReferences(references){
  for(const ref of references)api('forge-native-host-bridge').readNativeSvnCensusEvidence(ref.file,ref);
}
function prepare({request,nativeInvocation,assertBoundary,assertAuthority,linkedEntryOptions,savedManifest,persistDeliveryReceipt,leaseRenewal,documentaryContinuation,coveragePolicy,supplementalCoverage,verificationContinuation,artifactAdvisoryReview,retainedVerificationOutput,onPhase,onCheck,nativeHostAdmission}={}){
  if(typeof assertBoundary!=='function'||typeof assertAuthority!=='function')fail('live-controller-boundary-required');
  if(nativeHostAdmission!==undefined)api('forge-native-host-bridge').assertNativeAdmission(nativeHostAdmission,request);
  let r=structuredClone(request);
  const phase=phaseNotifier(onPhase,r);
  delete r.linkedEntryBinding;
  const wireRequest=structuredClone(r);
  const effectiveIdentity=api('forge-attempt-recovery').canonicalRequest(r);
  if(r.unitType!=='execute-task'||!['milestone','standalone-task'].includes(effectiveIdentity.scope)||effectiveIdentity.phase!=='execute'||r.route?.worker_mode!=='native'||r.route.dispatch_allowed!==true||!r.execution_contract||!r.claim||!r.runId)fail('milestone-native-request-required');
  if(!nativeInvocation?.ok)fail('native-binding-required');
  assertBoundary();
  const side=api('forge-unit-sidecar'),execution=api('forge-task-execution'),roots=api('forge-code-roots'),verify=api('forge-verify');
  const documentary=documentaryContinuation===undefined?null:documentaryContinuations.get(documentaryContinuation);
  if(documentaryContinuation!==undefined&&(!documentary||documentary.request_digest!==roots.digest(wireProjection(request))
    ||(savedManifest?documentary.resumed_manifest_digest!==roots.digest(savedManifest):documentary.resumed_manifest_digest!==null)))fail('documentary-capability-required');
  if(documentary){if(savedManifest)documentary.assertRestored();else documentary.assertReconciled();}
  const renewal=leaseRenewal===undefined?null:leaseRenewals.get(leaseRenewal);
  if(leaseRenewal!==undefined&&(!renewal||!savedManifest||renewal.manifest_digest!==roots.digest(savedManifest)))fail('lease-renewal-capability-required');
  const retainedOutput=retainedVerificationOutput===undefined?null:retainedVerificationOutputs.get(retainedVerificationOutput);
  if(retainedVerificationOutput!==undefined&&(!retainedOutput||!savedManifest||documentary||coveragePolicy||supplementalCoverage
    ||verificationContinuation||artifactAdvisoryReview||nativeHostAdmission!==undefined
    ||retainedOutput.request_digest!==roots.digest(wireRequest)||retainedOutput.manifest_digest!==roots.digest(savedManifest)))
    fail('retained-verification-output-capability-required');
  side.validateRecoveryRequest(r,{nativeInvocation,linkedEntryOptions});
  if(r.linked_begin_key)r=api('forge-attempt-recovery').bindLinkedRequest(wireRequest,linkedEntryOptions);
  const preparedRecoveryIdentity=roots.digest(requestIdentity(r,linkedEntryOptions));
  const plan=readInput(r.planFile).toString('utf8'),context=readInput(r.contextFile);
  requireExplicitVerify(plan,r);
  const checked=roots.validatePlan(plan,r.execution_contract);
  const standalone=r.scope==='standalone-task';
  const taskPreparation=standalone?execution.prepare({...r,nativeInvocation},r.contextRoot || r.cwd,r.cwd):null;
  let svnStatePending=[];
  const prepared=savedManifest?.prepared || {execution_contract:r.execution_contract,claims:checked.writes,
    snapshots:taskPreparation?.snapshots || r.execution_contract.code_roots.map(root=>({...api('forge-surgical-reset').captureAttemptSnapshot(root.path),root_id:root.id})),
    protected_owner:execution.protectedSnapshot(r.contextRoot),
    protected_roots:r.execution_contract.code_roots.map(root=>({root_id:root.id,path:root.path,snapshot:execution.protectedSnapshot(root.path)}))};
  if(!savedManifest){const external=externalizeSvnStates(prepared.snapshots,r.resultFile);prepared.snapshots=external.snapshots;svnStatePending=external.pending;}
  const planHash=hash(plan),contextHash=hash(context);
  const inputs = savedManifest?.inputs || (taskPreparation ? Object.keys(taskPreparation.inputs).map(file=>['Task input',file]) : inputSections(r)).map(([label,file]) => ({label,file,sha256:hash(readInput(file))}));
  const {identity:verificationIdentity,seal}=verificationPolicy(r,plan);
  const verificationExtra=verificationContinuation===undefined?null:verificationContinuations.get(verificationContinuation);
  if(verificationContinuation!==undefined&&(!verificationExtra||!savedManifest||documentary||coveragePolicy||supplementalCoverage
    ||verificationExtra.request_digest!==roots.digest(wireRequest)||verificationExtra.manifest_digest!==roots.digest(savedManifest)))fail('verification-continuation-capability-required');
  if(artifactAdvisoryReview!==undefined&&(!savedManifest||documentary||coveragePolicy||supplementalCoverage||verificationExtra))fail('artifact-advisory-capability-required');
  const artifactReview=artifactAdvisoryReview===undefined?null:api('forge-native-artifact-advisory').read(artifactAdvisoryReview,{request:wireRequest,manifest:savedManifest});
  const loc=side.locations(r),inventory=api('forge-delivery').inventoryPlan(plan,r.planFile,loc.rules[loc.delivery.input].unit);
  // Same derivation as the sidecar helpers: validated IDs only, never worker paths.
  const markerPath=standalone?null:loc.slice+'/'+r.sliceId+'-PLAN.md';
  if(supplementalCoverage&&(!savedManifest||savedManifest.coverage_policy||coveragePolicy!==undefined||documentary
    ||typeof supplementalCoverage.attestEligibility!=='function'||typeof supplementalCoverage.attestStoppedWriter!=='function'))fail('supplemental-live-authority-required');
  const policy=validateCoveragePolicy(supplementalCoverage?supplementalCoverage.policy:coveragePolicy===undefined?savedManifest?.coverage_policy:coveragePolicy,inventory,r.execution_contract);
  let supplement=null;
  if(supplementalCoverage){
    if(!policy)fail('supplemental-policy-required');
    const file=supplementalCoverage.returnedReceiptFile,bytes=fs.readFileSync(file),record=JSON.parse(bytes);
    if(path.resolve(file)!==path.resolve(r.resultFile+'.receipt.json.'+hash(bytes)+'.json')
      ||record.phase!=='executed'||record.result?.status!=='partial'||!resultContract.validate(record.result).ok
      ||record.manifest_sha256!==hash(fs.readFileSync(r.resultFile+'.manifest.json'))
      ||record.dispatch_id!==r.dispatchId||record.fingerprint!==side.artifactFingerprint(r)
      ||record.recovery_identity_sha256!==roots.digest(requestIdentity(r,linkedEntryOptions)))fail('supplemental-returned-binding');
    for(const row of policy.criteria){
      const item=record.result.must_haves_status.find(item=>api('forge-delivery').unitKey(loc.rules[loc.delivery.input].unit)+':'+item.kind+':'+item.index===row.criterion_id);
      if(!item||item.kind==='artifact'||item.status!=='unknown')fail('supplemental-unknown-only');
      for(const evidence of item.evidence||[]){
        if(!row.requirements.some(req=>req.coverage==='behavioral'&&req.root_id===evidence.root_id))fail('supplemental-behavior-required');
      }
    }
    const challenge={manifest_sha256:record.manifest_sha256,receipt_sha256:hash(bytes),policy:structuredClone(policy)};
    const check=()=>{
      assertAuthority();assertBoundary();
      if(supplementalCoverage.attestStoppedWriter()!==true)fail('supplemental-writer-not-stopped');
      if(hash(fs.readFileSync(file))!==hash(bytes)||hash(fs.readFileSync(r.resultFile+'.manifest.json'))!==record.manifest_sha256
        ||roots.digest(execution.replayState(r.cwd,r.execution_contract))!==roots.digest(record.code_state))fail('supplemental-returned-state-changed');
    };
    check();
    const attestation=supplementalCoverage.attestEligibility(structuredClone(challenge));
    if(!nonEmpty(attestation?.reference)||!nonEmpty(attestation?.reviewer)||!nonEmpty(attestation?.producer)
      ||attestation.reviewer===attestation.producer||attestation.pending_questions?.length
      ||attestation.manifest_sha256!==challenge.manifest_sha256||attestation.receipt_sha256!==challenge.receipt_sha256
      ||attestation.policy_sha256!==roots.digest(policy)||!nonEmpty(attestation.rationale))fail('supplemental-independent-eligibility-required');
    supplement={check,file,evidence:{...challenge,eligibility:structuredClone(attestation)}};
  }
  if(policy&&documentary)fail('documentary-policy-continuation-conflict');
  let initialReview=null;
  function guard(publishing=false){
    if(retainedOutput)retainedOutput.check();
    if(verificationExtra)verificationExtra.check();
    if(verificationExtra&&roots.digest(manifest)!==verificationExtra.manifest_digest)fail('verification-continuation-manifest-changed');
    if(artifactReview){artifactReview.check();if(roots.digest(manifest)!==artifactReview.manifest_digest)fail('artifact-advisory-manifest-changed');}
    if(supplement)supplement.check();
    if(policy&&fs.existsSync(manifestFile)&&roots.digest(JSON.parse(fs.readFileSync(manifestFile,'utf8')))!==roots.digest(manifest))fail('documentary-manifest-changed');
    if(documentary)documentary.check();
    if(initialReview)initialReview.check();
    assertAuthority();assertBoundary();
    // A capability attests one observation, not future answers/authority.
    // Rebind the wire locator at every lifecycle boundary, even when the host's
    // other callbacks validate only claims, leases or a controller boundary.
    if(wireRequest.linked_begin_key)r=api('forge-attempt-recovery').bindLinkedRequest(wireRequest,linkedEntryOptions);
    side.validateRecoveryRequest(r,{nativeInvocation,linkedEntryOptions});
    if(hash(readInput(r.planFile))!==planHash||hash(readInput(r.contextFile))!==contextHash)fail('milestone-input-changed');
    if(inputs.some(row=>hash(readInput(row.file))!==row.sha256))fail('milestone-input-changed');
    if(renewal)renewal.check(publishing);
    else if (!publishing) execution.assertProtected(r.contextRoot,prepared.protected_owner);
    for(const root of prepared.protected_roots){
      let expected=root.snapshot;
      if(renewal&&roots.key(root.path)===roots.key(r.contextRoot)){
        // The SVN owner can also be the primary code root. Both snapshots bind the same lease preimage.
        if(expected[renewal.relative]!==renewal.evidence.original_sha256)fail('lease-renewal-root-preimage');
        expected={...expected,[renewal.relative]:renewal.renewed_hash};
      }
      execution.assertProtected(root.path,expected);
    }
  }
  let verified=null;
  const manifest={request:wireRequest,prepared,plan_sha256:planHash,context_sha256:contextHash,inputs,verification_seal:seal};
  if(documentary)manifest.documentary_continuation=documentary.evidence;
  if(policy&&!supplement)manifest.coverage_policy=policy;
  if(savedManifest && roots.digest(manifest)!==roots.digest(savedManifest))fail('milestone-manifest-changed');
  const manifestFile=r.resultFile+'.manifest.json', receiptFile=r.resultFile+'.receipt.json';
  const svnReferences=svnCensusReferences(prepared.snapshots,r.resultFile);
  for(const file of [manifestFile,receiptFile,...svnReferences.map(ref=>ref.file)])for(const root of [r.contextRoot,...r.execution_contract.code_roots.map(row=>row.path)])
    api('forge-xllm').validateResultFileTarget(file,root);
  const assertSvnStateRefs=()=>assertSvnCensusReferences(svnReferences);
  if(savedManifest)assertSvnStateRefs();
  const attemptByRecord=new WeakMap();
  const mintAttempt=(record,pointer,bytes)=>{
    if(record.phase!=='ready')return;
    if(record.dispatch_id!==r.dispatchId||record.recovery_identity_sha256!==preparedRecoveryIdentity
        ||record.fingerprint!==side.artifactFingerprint(r)||roots.digest(record.route)!==roots.digest(r.route)
        ||record.manifest_sha256!==hash(JSON.stringify(manifest))||!resultContract.validate(record.result).ok)fail('native-publication-record-binding');
    if(!Array.isArray(record.artifacts)||!record.artifacts.length)fail('native-publication-artifact-shape');
    const artifacts=record.artifacts.map(artifact=>{
      if(!artifact||Object.keys(artifact).sort().join(',')!=='before,content,path'||typeof artifact.content!=='string'
          ||artifact.before!==null&&!/^[a-f0-9]{64}$/.test(artifact.before||''))fail('native-publication-artifact-shape');
      const file=artifactTarget(r.contextRoot,artifact.path),afterBytes=Buffer.from(artifact.content);
      // Bound BEFORE reads by the existing prepared preimage; no guessed preimage.
      let beforeBytes=null;
      if(artifact.before!==null&&!absentPublicationTarget(file)){
        const now=readInput(file);if(hash(now)===artifact.before)beforeBytes=Buffer.from(now);
      }
      return{path:artifact.path,file,before:artifact.before,beforeBytes,afterBytes};
    });
    if(new Set(artifacts.map(a=>a.path)).size!==artifacts.length)fail('native-publication-artifact-shape');
    const entry={liveRequest:request,record,record_sha256:roots.digest(record),manifestBytes:Buffer.from(JSON.stringify(manifest)),
      receiptBytes:Buffer.from(bytes),inputs:structuredClone(inputs),artifacts,
      facts:{dispatch_id:r.dispatchId,request_sha256:roots.digest(request),result_sha256:roots.digest(record.result),
        unit_type:r.unitType,scope:effectiveIdentity.scope,milestone_id:r.milestoneId||null,slice_id:r.sliceId||null,task_id:r.taskId,
        route_sha256:roots.digest(r.route),manifest:{file:manifestFile,sha256:record.manifest_sha256},receipt:{file:pointer.file,sha256:pointer.sha256},
        artifacts:artifacts.map(a=>({path:a.path,before:a.before,after_sha256:hash(a.afterBytes)}))}};
    publicationFacts(entry,request,false);
    const witness=Object.freeze(Object.create(null));attemptWitnesses.set(witness,entry);
    publicationAttempts.set(pointer,witness);attemptByRecord.set(record,entry);
  };
  const mintPublished=record=>{
    let entry=attemptByRecord.get(record);
    if(!entry){const bytes=JSON.stringify(record),pointer={file:receiptFile+'.'+hash(bytes)+'.json',sha256:hash(bytes)};mintAttempt(record,pointer,bytes);entry=attemptByRecord.get(record);}
    publicationFacts(entry,request,true);
    const existing=publicationResults.get(record);if(existing){assertOriginalPublicationWitness(existing,{request});return record;}
    const witness=Object.freeze(Object.create(null));publicationWitnesses.set(witness,entry);publicationResults.set(record,witness);return record;
  };
  const persist=record=>{
    if(typeof persistDeliveryReceipt!=='function')fail('milestone-receipt-persistence-required');
    if(record.phase==='ready')assertSvnStateRefs();
    const bytes=JSON.stringify(record), sha256=hash(bytes), file=receiptFile+'.'+sha256+'.json';
    for(const root of [r.contextRoot,...r.execution_contract.code_roots.map(row=>row.path)])api('forge-xllm').validateResultFileTarget(file,root);
    try {writeAttemptSpool(request,nativeHostAdmission,'native-receipt',file,bytes,{flag:'wx'});}catch(error){
      if(error.code!=='EEXIST'||fs.readFileSync(file,'utf8')!==bytes)throw error;
    }
    const pointer={file,sha256};mintAttempt(record,pointer,bytes);
    persistDeliveryReceipt(pointer);
    return pointer;
  };
  // Private diagnostic retention of a contract-valid done result refused by the
  // integrity guard. Never a receipt, publication, acceptance or replay source;
  // any retention error is swallowed so the original refusal propagates as is.
  const retainRefusedReturn=(result,error)=>{
    try{
      if(error?.code!=='execution-protected-metadata'||result?.status!=='done'||!resultContract.validate(result).ok)return;
      const envelope={schema_version:1,kind:'native-returned-response-retained',accepted:false,
        trust:'worker-normalized; integrity-refused; not accepted; no receipt, publication or replay authority',
        refusal:{reason_code:error.code},dispatch_id:r.dispatchId,fingerprint:side.artifactFingerprint(r),
        recovery_identity_sha256:preparedRecoveryIdentity,route:r.route,manifest_sha256:hash(fs.readFileSync(manifestFile)),result};
      const bytes=JSON.stringify(envelope)+'\n',file=path.join(path.dirname(r.resultFile),'forge-returned-'+hash(bytes)+'.json');
      for(const root of [r.contextRoot,...r.execution_contract.code_roots.map(row=>row.path)])api('forge-xllm').validateResultFileTarget(file,root);
      try{writeAttemptSpool(request,nativeHostAdmission,'native-refused-return',file,bytes,{flag:'wx',mode:0o600});}
      catch(writeError){if(writeError.code!=='EEXIST'||!fs.lstatSync(file).isFile()||fs.lstatSync(file).isSymbolicLink()
        ||fs.readFileSync(file,'utf8')!==bytes)throw writeError;}
    }catch{/* retention never replaces the original refusal */}
  };
  let refusedClosure=null;
  const open=()=>{if(refusedClosure)fail('native-refusal-closed');};
  const guardPublication=()=>{guard(true);assertSvnStateRefs();};
  return {
    reviewDocumentary({returnedReceiptFile,attestReview,attestStoppedWriter}={}){
      guard(true);
      if(supplement&&path.resolve(returnedReceiptFile)!==path.resolve(supplement.file))fail('supplemental-returned-binding');
      if(!policy||typeof attestReview!=='function'||typeof attestStoppedWriter!=='function')fail('documentary-live-authority-required');
      const originalBytes=fs.readFileSync(returnedReceiptFile),record=JSON.parse(originalBytes);
      if(path.resolve(returnedReceiptFile)!==path.resolve(receiptFile+'.'+hash(originalBytes)+'.json')
        ||record.kind!==(standalone?'standalone-native-continuation':'milestone-native-continuation')||record.phase!=='executed'||record.dispatch_id!==r.dispatchId||record.manifest_sha256!==hash(fs.readFileSync(manifestFile))
        ||record.fingerprint!==side.artifactFingerprint(r)||record.recovery_identity_sha256!==roots.digest(requestIdentity(r,linkedEntryOptions))
        ||!resultContract.validate(record.result).ok||!['done','partial'].includes(record.result.status))fail('documentary-returned-binding');
      const readSources=()=>{const budget={paths:new Set(),bytes:0};return policy.criteria.flatMap(row=>row.sources.map(source=>readDocumentarySource(source,r.execution_contract,budget)));};
      const sources=readSources();
      const check=()=>{
        assertAuthority();if(attestStoppedWriter()!==true)fail('documentary-writer-not-stopped');
        if(hash(fs.readFileSync(returnedReceiptFile))!==hash(originalBytes)
          ||roots.digest(execution.replayState(r.cwd,r.execution_contract))!==roots.digest(record.code_state)
          ||roots.digest(readSources())!==roots.digest(sources))fail('documentary-returned-state-changed');
      };
      check();
      const review=attestReview({manifest:structuredClone(manifest),result:structuredClone(record.result),policy:structuredClone(policy),sources:structuredClone(sources)});
      if(!review?.reference||!review.reviewer||!review.producer||review.reviewer===review.producer||review.pending_questions?.length
        ||!Array.isArray(review.criteria))fail('documentary-independent-review-required');
      const expected=policy.criteria.flatMap(row=>row.requirements.filter(req=>req.coverage==='documentary').map(req=>({row,req})));
      if(review.criteria.length!==expected.length)fail('documentary-review-coverage');
      for(const {row,req} of expected){
        const matches=review.criteria.filter(c=>c.criterion_id===row.criterion_id&&c.root_id===req.root_id);
        if(matches.length!==1)fail('documentary-review-coverage');
        const c=matches[0];
        if(c.text!==row.text||c.status!=='met'||c.eligibility!=='documentary'||!nonEmpty(c.rationale)||!nonEmpty(c.evidence)
          ||!Array.isArray(c.documents)||!c.documents.length||c.documents.some(doc=>!row.sources.some(s=>s.path===doc.path&&s.root_id===req.root_id)
            ||!sources.some(s=>s.path===doc.path&&s.root_id===req.root_id&&s.sha256===doc.sha256)))fail('documentary-review-criterion');
      }
      const derived=structuredClone(record.result);
      for(const item of derived.must_haves_status){
        if(item.status==='unmet')fail('documentary-negative-result');
        const id=api('forge-delivery').unitKey(loc.rules[loc.delivery.input].unit)+':'+item.kind+':'+item.index;
        if(item.status!=='met'){if(!policy.criteria.some(row=>row.criterion_id===id))fail('documentary-unreviewed-result');item.status='met';}
      }
      derived.status='done';
      const evidence={schema_version:1,original_manifest_sha256:record.manifest_sha256,original_result_sha256:hash(JSON.stringify(record.result)),
        ...(supplement?{supplemental_coverage:structuredClone(supplement.evidence)}:{}),
        original_receipt_sha256:hash(originalBytes),review_reference:review.reference,reviewer:review.reviewer,producer:review.producer,criteria:structuredClone(review.criteria)};
      evidence.fingerprint=api('forge-delivery').fingerprint(evidence);
      check();initialReview={check,evidence,derived};
      const reviewFile=r.resultFile+'.documentary-review.'+evidence.fingerprint+'.json',bytes=JSON.stringify({evidence,derived,returned_receipt:returnedReceiptFile});
      for(const root of [r.contextRoot,...r.execution_contract.code_roots.map(row=>row.path)])api('forge-xllm').validateResultFileTarget(reviewFile,root);
      try{writeAttemptSpool(request,nativeHostAdmission,'native-review',reviewFile,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST'||fs.readFileSync(reviewFile,'utf8')!==bytes)throw error;}
      return {result:structuredClone(derived),review_file:reviewFile,provider_called:false};
    },
    restoreDocumentary(){
      if(!documentary)fail('documentary-capability-required');guard();
      if(!fs.existsSync(manifestFile))fail('documentary-manifest-required');
      if(savedManifest){documentary.assertRestored();return structuredClone(documentary.derived);}
      documentary.assertReconciled();
      for(const doc of documentary.preserved){
        const resolved=roots.resolvePath(r.execution_contract,doc.path);
        const root=r.execution_contract.code_roots.find(row=>row.id===resolved.root_id);
        const target=path.join(root.path,resolved.path);
        if(nativeHostAdmission!==undefined)api('forge-native-host-bridge').assertNativeAdmission(nativeHostAdmission,request).assertCurrent();
        fs.mkdirSync(path.dirname(target),{recursive:true});
        roots.resolvePath(r.execution_contract,doc.path);
        if(nativeHostAdmission!==undefined)api('forge-native-host-bridge').assertNativeAdmission(nativeHostAdmission,request).assertCurrent();
        fs.writeFileSync(target,doc.content);
      }
      guard();return structuredClone(documentary.derived);
    },
    manifest(){return structuredClone(manifest);},
    start(){
      open();guard();
      // The census precedes the manifest: a published manifest never names a missing census.
      for(const row of svnStatePending){
        try {writeAttemptSpool(request,nativeHostAdmission,'native-snapshot',row.file,row.bytes,{flag:'wx',mode:0o600});}catch(error){
          if(error.code!=='EEXIST')throw error;
        }
      }
      assertSvnStateRefs();
      const bytes=JSON.stringify(manifest);
      try {writeAttemptSpool(request,nativeHostAdmission,'native-manifest',manifestFile,bytes,{flag:'wx'});}catch(error){
        if(error.code!=='EEXIST'||fs.readFileSync(manifestFile,'utf8')!==bytes)throw error;
      }
      svnStatePending=[];
      phase('executing');
      return {manifest_file:manifestFile,manifest_sha256:hash(bytes),receipt_file:receiptFile};
    },
    // Owner closure for a started first native attempt whose host callback never
    // ran. Only the exact process-local invokeNative outcome carries the witness;
    // serialized flags, saved results or a worker identity never mint a failure.
    // Cleanup checks ownership and integrity only: budget readmission would be
    // refused by the very cap that closed this attempt. Claim and lease remain
    // for the existing consume-failure/reentry protocol.
    refuseNotInvoked(outcome){
      if(verificationExtra||artifactReview||supplement||documentary||policy||renewal||savedManifest)fail('native-refusal-first-attempt-only');
      const witness=api('forge-native-invocation').notInvokedWitness(outcome);
      if(!witness||outcome.ok!==false||outcome.provider_called!==false||outcome.result!=null||outcome.host_identity
        ||outcome.lifecycle?.host_identity||outcome.reason_code!==witness.reason_code||witness.provider_called!==false||witness.host_callbacks!==0
        ||witness.invocation_sha256!==roots.digest(JSON.stringify(nativeInvocation))||witness.request_sha256!==roots.digest(wireRequest))fail('native-refusal-witness-required');
      guard();
      const manifestBytes=fs.existsSync(manifestFile)?fs.readFileSync(manifestFile,'utf8'):null;
      if(manifestBytes!==JSON.stringify(manifest))fail('native-refusal-manifest-required');
      const held=api('forge-runs').get(r.contextRoot,r.runId);
      if(!held||held.active!==true||!api('forge-write-claim').isHeld(held.write_claim)||roots.digest(held.write_claim)!==roots.digest(r.claim))fail('native-refusal-claim-changed');
      // Preexisting dirty bytes are part of the original baseline; any delta is not.
      for(const snapshot of prepared.snapshots){
        const root=r.execution_contract.code_roots.find(row=>row.id===snapshot.root_id);
        if(!root)fail('native-refusal-code-changed');
        const live=api('forge-surgical-reset').captureAttemptSnapshot(root.path);
        if(live.start_sha!==snapshot.start_sha||roots.digest(live.pre_dirty)!==roots.digest(snapshot.pre_dirty))fail('native-refusal-code-changed');
      }
      const record={kind:standalone?'standalone-native-continuation':'milestone-native-continuation',phase:'failed',dispatch_id:r.dispatchId,
        fingerprint:side.artifactFingerprint(r),recovery_identity_sha256:roots.digest(requestIdentity(r,linkedEntryOptions)),
        route:r.route,manifest_sha256:hash(manifestBytes),invocation_sha256:witness.invocation_sha256,
        failure:{status:'not-invoked',reason_code:witness.reason_code,layer:witness.layer,provider_called:false,possible_writes:false,
          reconciliation_required:false,host_callbacks:0,witness:'process-local-invocation-guard'},
        code_state:execution.replayState(r.cwd,r.execution_contract)};
      const bytes=JSON.stringify(record),dir=path.dirname(receiptFile),prefix=path.basename(receiptFile)+'.';
      if(fs.existsSync(r.resultFile))fail('native-refusal-saved-result');
      const names=fs.readdirSync(dir).filter(name=>name.startsWith(prefix)&&name.endsWith('.json'));
      if(names.length>64)fail('native-refusal-receipt-limit');
      for(const file of [receiptFile,...names.map(name=>path.join(dir,name))]){
        if(!fs.existsSync(file))continue;
        if(fs.lstatSync(file).isSymbolicLink()||fs.statSync(file).size>1024*1024)fail('native-refusal-receipt-conflict');
        const existing=fs.readFileSync(file,'utf8');
        if(existing===bytes)continue;
        let parsed=null;try{parsed=JSON.parse(existing);}catch{}
        fail(['executed','ready'].includes(parsed?.phase)?'native-refusal-saved-result':'native-refusal-receipt-conflict');
      }
      const persisted=persist(record);
      refusedClosure={...persisted,record};
      return {receipt_file:persisted.file,receipt_sha256:persisted.sha256,record:structuredClone(record),provider_called:false};
    },
    returned(result){
      open();
      if(retainedOutput)fail('retained-verification-output-replay-only');
      if(verificationExtra)fail('verification-continuation-replay-only');
      if(artifactReview)fail('artifact-advisory-replay-only');
      if(supplement)fail('supplemental-replay-only');
      try{guard();}catch(error){retainRefusedReturn(result,error);throw error;}
      if(!resultContract.validate(result).ok)fail('native-result-invalid');
      persist({kind:standalone?'standalone-native-continuation':'milestone-native-continuation',phase:'executed',dispatch_id:r.dispatchId,
        ...(renewal?{lease_reconciliation:renewal.evidence}:{}),
        fingerprint:side.artifactFingerprint(r),recovery_identity_sha256:roots.digest(requestIdentity(r,linkedEntryOptions)),
        route:r.route,manifest_sha256:hash(fs.readFileSync(manifestFile)),result,
        code_state:execution.replayState(r.cwd,r.execution_contract)});
    },
    verify(result){
      open();guard();if(!resultContract.validate(result).ok||result.status!=='done')fail('native-result-not-done');
      if(retainedOutput&&(roots.digest(result)!==retainedOutput.facts.result_sha256
        ||roots.digest(execution.replayState(r.cwd,r.execution_contract))!==roots.digest(retainedOutput.code_state)))
        fail('retained-verification-output-state-changed');
      if(verificationExtra&&roots.digest(result)!==verificationExtra.result_digest)fail('verification-continuation-result-changed');
      if(artifactReview&&roots.digest(result)!==artifactReview.result_digest)fail('artifact-advisory-result-changed');
      if(policy&&(!initialReview||roots.digest(result)!==roots.digest(initialReview.derived)))fail('documentary-review-required');
      if(documentary&&roots.digest(result)!==roots.digest(documentary.derived))fail('documentary-result-changed');
      const delta=execution.verifyResult(r.cwd,prepared,result),loc=side.locations(r),resourceEvents=[];
      phase('verifying');
      const effectiveSeal = verificationExtra?.evidence.verification_seal || seal;
      const capture=retainedOutput?structuredClone(retainedOutput.capture):verify.captureRootDelivery(r.execution_contract,plan,{...r.verification,unit:loc.rules[loc.delivery.input].unit,
        evidenceRequests:evidenceRequests(result, effectiveSeal),
        ...(artifactReview?{retainReviewedTestLines:artifactReview.retainReviewedTestLines}:{}),
        verificationSeal:effectiveSeal,verificationIdentity,resourceEventSink:line=>resourceEvents.push(line),
        ...(typeof onCheck==='function'?{onCheck}:{})});
      // Retain actual command results before guards or criterion binding can
      // refuse. This private evidence is neither a ready receipt nor authority
      // to replay/skip verification. Its digest binds the original result and
      // exact manifest; failed attempts remain failed.
      const captured={schema_version:1,kind:'native-verification-capture',dispatch_id:r.dispatchId,
        ...(verificationExtra?{verification_continuation:structuredClone(verificationExtra.evidence)}:{}),
        ...(artifactReview?{artifact_advisory_review:structuredClone(artifactReview.evidence)}:{}),
        manifest_sha256:hash(fs.readFileSync(manifestFile)),result_sha256:hash(JSON.stringify(result)),capture};
      const captureBytes=JSON.stringify(captured)+'\n',retained=path.join(path.dirname(r.resultFile),'forge-verification-'+hash(captureBytes)+'.json');
      for(const root of [r.contextRoot,...r.execution_contract.code_roots.map(row=>row.path)])api('forge-xllm').validateResultFileTarget(retained,root);
      try{writeAttemptSpool(request,nativeHostAdmission,'native-verification',retained,captureBytes,{flag:'wx',mode:0o600});}
      catch(error){if(error.code!=='EEXIST'||!fs.lstatSync(retained).isFile()||fs.lstatSync(retained).isSymbolicLink()
        ||fs.readFileSync(retained,'utf8')!==captureBytes)throw error;}
      guard();if(!capture.passed)verificationFailure(capture);
      if(documentary||initialReview){
        if(documentary){
        for(const doc of documentary.preserved){const q=roots.resolvePath(r.execution_contract,doc.path);const root=r.execution_contract.code_roots.find(row=>row.id===q.root_id);
          if(hash(fs.readFileSync(path.join(root.path,q.path)))!==doc.sha256)fail('documentary-reviewed-bytes-changed');}
        }
        for(const envelope of capture.artifacts)envelope.documentary=structuredClone((documentary||initialReview).evidence);
      }
      const unit=loc.rules[loc.delivery.input].unit;
      const inventory=api('forge-delivery').inventoryPlan(plan,r.planFile,unit);
      const bindings=criterionBindings(result,capture,api('forge-delivery').unitKey(unit),{inventory,contract:r.execution_contract,documentary:(documentary||initialReview)?.evidence,coveragePolicy:policy,...(artifactReview?{artifactAdvisoryReview}:{}),retainedVerificationOutput});
      // Canonical delivery validates coverage, criterion identity and actual captures.
      const publicationRequest={...r,verification:{...(r.verification||{}),bindings}};
      const artifacts=side.executeDeliveryArtifacts(publicationRequest,loc,result,r.contextRoot,r.cwd,capture);
      const generated=artifacts.map(a=>{try{return JSON.parse(a.content);}catch{return null;}}).filter(value=>value?.generated_by==='forge-delivery');
      if(generated.length!==1||generated[0].diagnostics.length||generated[0].criteria.length!==inventory.criteria.length
          ||generated[0].criteria.some(criterion=>criterion.status!=='verificado'||criterion.pending.length))fail('canonical-delivery-not-fully-verified');
      verified={result:structuredClone(result),resultHash:roots.digest(result),capture,delta,resourceEvents,publicationRequest,artifacts};
      return structuredClone({capture,delta,resourceEvents,bindings});
    },
    publish(result){
      if(nativeHostAdmission!==undefined)api('forge-native-host-bridge').assertNativeAdmission(nativeHostAdmission,request).assertTerminalAdmission();
      open();
      if(!verified||verified.resultHash!==roots.digest(result))fail('verified-result-required');
      guard();execution.verifyResult(r.cwd,prepared,result);
      for(const envelope of verified.capture.artifacts){
        const root=r.execution_contract.code_roots.find(root=>root.id===envelope.root_id);
        const live=api('forge-surgical-reset').captureAttemptSnapshot(root.path);
        if(live.start_sha!==envelope.revision||roots.digest(live.pre_dirty)!==roots.digest(envelope.workspace))fail('verified-code-changed');
      }
      const artifacts=verified.artifacts.map(a=>({...a,before:fs.existsSync(path.join(r.contextRoot,a.path))?hash(fs.readFileSync(path.join(r.contextRoot,a.path))):null}));
      // Issue 282: owner marker last, CAS on the prepared preimage, never recaptured.
      if(markerPath){const marker=side.createTaskMarker(r,r.contextRoot,prepared.protected_owner[markerPath]);if(marker)artifacts.push(marker);}
      const record={kind:'native-execute-task',phase:'ready',dispatch_id:r.dispatchId,result,artifacts,route:r.route,response_sha256:hash(JSON.stringify(result)),
        ...(retainedOutput?{verification_output_reconciliation:structuredClone(retainedOutput.evidence)}:{}),
        ...(verificationExtra?{verification_continuation:structuredClone(verificationExtra.evidence)}:{}),
        ...(artifactReview?{artifact_advisory_review:structuredClone(artifactReview.evidence)}:{}),
        ...(supplement?{supplemental_coverage:structuredClone(supplement.evidence)}:{}),
        ...(renewal?{lease_reconciliation:renewal.evidence}:{}),
        fingerprint:side.artifactFingerprint(r),recovery_identity_sha256:roots.digest(requestIdentity(r,linkedEntryOptions)),
        manifest_sha256:hash(fs.readFileSync(manifestFile)),
        // Legacy carrier name retained; task identity remains explicitly standalone.
        milestone_delivery:{...(standalone?{scope:'standalone-task'}:{}),plan_sha256:planHash,protected_owner:prepared.protected_owner,protected_roots:prepared.protected_roots,code_state:execution.replayState(r.cwd,r.execution_contract)}};
      phase('publishing');
      persist(record);
      side.materialize(verified.publicationRequest,record,guardPublication,undefined,renewal?{leaseRenewal}:undefined);
      for(const artifact of artifacts)if(fs.readFileSync(path.join(r.contextRoot,artifact.path),'utf8')!==artifact.content)fail('publication-readback-mismatch');
      phase('completed');
      return mintPublished(record);
    },
    replayReady(record){
      if(nativeHostAdmission!==undefined)api('forge-native-host-bridge').assertNativeAdmission(nativeHostAdmission,request).assertTerminalAdmission();
      open();guardPublication();
      if(retainedOutput||record.verification_output_reconciliation)fail('retained-verification-output-ready-replay-unsupported');
      if(Boolean(record.verification_continuation)!==Boolean(verificationExtra)
        ||verificationExtra&&roots.digest(record.verification_continuation)!==roots.digest(verificationExtra.evidence))fail('verification-continuation-replay-authority-required');
      if(verificationExtra){
        if(roots.digest(record.result)!==verificationExtra.result_digest||record.manifest_sha256!==verificationExtra.evidence.manifest_sha256)fail('verification-continuation-ready-binding');
        const bytes=JSON.stringify(record),file=receiptFile+'.'+hash(bytes)+'.json';
        if(!fs.existsSync(file)||fs.readFileSync(file,'utf8')!==bytes)fail('verification-continuation-ready-receipt-required');
      }
      if(Boolean(record.artifact_advisory_review)!==Boolean(artifactReview)||artifactReview&&roots.digest(record.artifact_advisory_review)!==roots.digest(artifactReview.evidence))fail('artifact-advisory-replay-authority-required');
      if(artifactReview){
        if(roots.digest(record.result)!==artifactReview.result_digest||record.manifest_sha256!==artifactReview.evidence.manifest_sha256)fail('artifact-advisory-ready-binding');
        const bytes=JSON.stringify(record),file=receiptFile+'.'+hash(bytes)+'.json';
        if(!fs.existsSync(file)||fs.readFileSync(file,'utf8')!==bytes)fail('artifact-advisory-ready-receipt-required');
      }
      if(Boolean(record.supplemental_coverage)!==Boolean(supplement)
        ||supplement&&roots.digest(record.supplemental_coverage)!==roots.digest(supplement.evidence))fail('supplemental-replay-authority-required');
      for(const artifact of record.artifacts||[]){
        let parsed;try{parsed=JSON.parse(artifact.content);}catch{continue;}
        if(parsed?.documentary?.supplemental_coverage&&(!supplement||roots.digest(parsed.documentary.supplemental_coverage)!==roots.digest(supplement.evidence)))fail('supplemental-replay-authority-required');
      }
      const loc=side.locations(r);
      // The trusted marker is split from delivery before both checks below;
      // only its derived path, last position and recorded preimage are accepted.
      const listed=Array.isArray(record.artifacts)?record.artifacts:[];
      const markers=listed.filter(row=>markerPath&&row?.path===markerPath);
      if(markers.length>1||markers.length&&listed.at(-1)!==markers[0])fail('milestone-ready-receipt-invalid');
      if(markers.length)side.verifyTaskMarker(r,markers[0],prepared.protected_owner[markerPath]);
      const deliveryArtifacts=listed.filter(row=>!markers.includes(row));
      if(deliveryArtifacts.some(row=>!loc.allowed.includes(row?.path)))fail('milestone-ready-receipt-invalid');
      if(policy&&!initialReview)fail('documentary-review-required');
      if(documentary||initialReview){
        if(documentary)documentary.assertRestored();
        const reviewed=documentary||initialReview;
        if(roots.digest(record.result)!==roots.digest(reviewed.derived)
          ||record.manifest_sha256!==hash(fs.readFileSync(manifestFile)))fail('documentary-ready-binding');
        // Recompose the canonical saved captures without running commands again.
        // A ready record is historical evidence, not a new live capability.
        const envelopes=loc.delivery.rootSources.map(source=>{
          const matches=deliveryArtifacts.filter(row=>row.path===source.path);
          if(matches?.length!==1)fail('documentary-ready-capture-missing');
          const envelope=JSON.parse(matches[0].content);
          if(envelope.kind!==source.kind||envelope.root_id!==source.root_id
            ||source.kind==='artifact'&&roots.digest(envelope.documentary)!==roots.digest(reviewed.evidence))fail('documentary-ready-capture-changed');
          return envelope;
        });
        const captured={passed:true,gate:{roots:envelopes.filter(row=>row.kind==='verification')},artifacts:envelopes.filter(row=>row.kind==='artifact')};
        const unit=loc.rules[loc.delivery.input].unit;
        const inventory=api('forge-delivery').inventoryPlan(plan,r.planFile,unit);
        const bindings=criterionBindings(record.result,captured,api('forge-delivery').unitKey(unit),{inventory,contract:r.execution_contract,documentary:reviewed.evidence,coveragePolicy:policy});
        const recomposed=side.executeDeliveryArtifacts({...r,verification:{...r.verification,bindings}},loc,record.result,r.contextRoot,r.cwd,captured);
        if(roots.digest(deliveryArtifacts.map(({path,content})=>({path,content})))!==roots.digest(recomposed))fail('documentary-ready-artifacts-changed');
      }
      if(record.kind!=='native-execute-task'||record.phase!=='ready'||!record.milestone_delivery
          ||standalone&&record.milestone_delivery.scope!=='standalone-task'
          ||record.response_sha256!==hash(JSON.stringify(record.result))
          ||roots.digest(record.milestone_delivery.protected_owner)!==roots.digest(prepared.protected_owner)
          ||roots.digest(record.milestone_delivery.protected_roots)!==roots.digest(prepared.protected_roots)
          ||!Array.isArray(record.artifacts)||record.artifacts.some(row=>
            Object.keys(row).sort().join(',')!=='before,content,path'||row.before!==null&&!/^[a-f0-9]{64}$/.test(row.before||''))
          ||!side.validateArtifacts({status:'done',summary:record.result.summary,questions:[],artifacts:deliveryArtifacts.map(({path,content})=>({path,content}))},
            loc.allowed,loc.required,Infinity,loc.rules))fail('milestone-ready-receipt-invalid');
      execution.verifyResult(r.cwd,prepared,record.result);
      phase('publishing');
      side.materialize(r,record,guardPublication,undefined,renewal?{leaseRenewal}:undefined);
      phase('completed');
      return mintPublished(record);
    },
  };
}
// A returned continuation may only replay under fresh host authority and a live
// stopped-writer census. It never reserves or invokes another model.
async function replay({request,recovery,runtime,nativeOptions}) {
  // This retained-state path writes a separate atomic recovery state/lock, not
  // the warm original Bridge session. Until its writer owns staging admission,
  // never silently ignore a genuine (or forged) native-host handle here.
  if(runtime?.nativeHostAdmission!==undefined){
    api('forge-native-host-bridge').assertNativeAdmission(runtime.nativeHostAdmission,request);
    fail('native-host-recovery-state-admission-required');
  }
  const roots=api('forge-code-roots'), recoveryApi=api('forge-attempt-recovery');
  let stateBytes=fs.readFileSync(recovery.stateFile);
  const state=JSON.parse(stateBytes);
  const binding=state.continuation?.delivery;
  if(!binding || !['dispatch-possible','returned'].includes(state.continuation.status))return null;
  recoveryApi.validateStateTarget(recovery.stateFile,request,request.execution_contract);
  const originalReceiptHash=hash(fs.readFileSync(recovery.receiptFile));
  if(originalReceiptHash!==binding.original_receipt_sha256)fail('milestone-replay-original-receipt-changed');
  const reservation=state.reservations.at(-1);
  if(roots.digest(reservation)!==recovery.resumeReservation?.sha256
      || state.continuation.reservation_sha256!==recovery.resumeReservation.sha256
      || state.request_identity_sha256!==roots.digest(requestIdentity(request,runtime.linkedEntryOptions))
      || state.pending_questions.some(q=>q.status==='pending'))fail('milestone-replay-state-binding');
  const expected=request.resultFile+'.recovery-'+recovery.resumeReservation.sha256+'.json';
  if(binding.manifest_file!==expected+'.manifest.json'||binding.receipt_file!==expected+'.receipt.json')fail('milestone-replay-path-binding');
  if(!binding.receipt)return null;
  if(!/^[a-f0-9]{64}$/.test(binding.receipt.sha256||'')
      || binding.receipt.file!==binding.receipt_file+'.'+binding.receipt.sha256+'.json')fail('milestone-replay-receipt-path');
  const savedReceiptFile=binding.receipt.file;
  for(const file of [binding.manifest_file,savedReceiptFile])recoveryApi.validateStateTarget(file,request,request.execution_contract);
  const manifestBytes=fs.readFileSync(binding.manifest_file), receiptBytes=fs.readFileSync(savedReceiptFile);
  if(hash(receiptBytes)!==binding.receipt.sha256)fail('milestone-replay-receipt-hash');
  if(hash(manifestBytes)!==binding.manifest_sha256)fail('milestone-replay-manifest-binding');
  const manifest=JSON.parse(manifestBytes), record=JSON.parse(receiptBytes), wireRequest=manifest.request;
  const r=wireRequest.linked_begin_key?recoveryApi.bindLinkedRequest(wireRequest,runtime.linkedEntryOptions):wireRequest;
  // Issue 328: rebuild the same projected successor that finalRequest produced.
  const expectedRequest=api('forge-unit-sidecar').projectTransportOptions({...request,route:r.route,recoveryStateFile:recovery.stateFile,
    dispatchId:api('forge-recovery-dispatch-id').recoveryDispatchId(request.dispatchId,recovery.resumeReservation.sha256),resultFile:expected},request);
  delete expectedRequest.linkedEntryBinding;
  if(roots.digest(wireRequest)!==roots.digest(expectedRequest)||record.manifest_sha256!==binding.manifest_sha256
      || record.dispatch_id!==r.dispatchId||record.fingerprint!==api('forge-unit-sidecar').artifactFingerprint(r)
      || record.recovery_identity_sha256!==roots.digest(requestIdentity(r,runtime.linkedEntryOptions))
      || !resultContract.validate(record.result).ok||!['executed','ready'].includes(record.phase))fail('milestone-replay-receipt-binding');
  const replayOptions=nativeOptions(r.route,{fileBacked:state.continuation.packaging_reason==='uninvoked-native-file-repackage'});
  replayOptions.assertReplay?.();
  const invocation=api('forge-native-invocation').buildNativeInvocation(replayOptions);
  if(!invocation.ok||roots.digest(invocation)!==state.continuation.invocation_sha256)fail('milestone-replay-invocation-binding');
  const assertAuthority=()=>{
    replayOptions.assertReplay?.();
    if(hash(fs.readFileSync(recovery.stateFile))!==hash(stateBytes)
        ||hash(fs.readFileSync(recovery.receiptFile))!==originalReceiptHash
        ||hash(fs.readFileSync(binding.manifest_file))!==binding.manifest_sha256)fail('milestone-replay-authority-changed');
    if(!runtime.recoveryAuthorization||runtime.recoveryAuthorization.reference!==state.authorization_reference)fail('milestone-replay-authorization-required');
    runtime.recoveryAuthorization.adapter.readStandingAuthorization(state.authorization_reference);
    runtime.assertBoundary();
  };
  const inspect=()=>{assertAuthority();if(hash(fs.readFileSync(savedReceiptFile))!==hash(receiptBytes))fail('milestone-replay-receipt-changed');};
  const writer=await api('forge-recovery-transition').observeStoppedWriter(runtime.writerObservationAdapter,
    {receiptFile:savedReceiptFile,request:r,contract:r.execution_contract,processProbe:runtime.processProbe,assertUnchanged:inspect});
  api('forge-recovery-transition').assertWriterObservation(writer);
  // Issue 288: the validated successor gets its own fresh exact auto gate per
  // operation through the host adapter; without one the existing gates decide.
  const successor=action=>runtime.executionPlanGate===undefined||r.gates?.plan!=='skipped'||r.gates?.planSkipReason!=='auto-defer'
    ?action():api('forge-task-execution').withAutoPlanGateAdapterSync(runtime.executionPlanGate,r,action);
  const session=successor(()=>prepare({request:r,nativeInvocation:invocation,assertBoundary:runtime.assertBoundary,assertAuthority,
    supplementalCoverage:runtime.supplementalCoverage,leaseRenewal:runtime.leaseRenewal,onPhase:runtime.onPhase,onCheck:runtime.onVerificationCheck,
    artifactAdvisoryReview:runtime.artifactAdvisoryReview,
    linkedEntryOptions:runtime.linkedEntryOptions,savedManifest:manifest,persistDeliveryReceipt:receipt=>{
      inspect();
      const lock=api('forge-lock'),lockRoot=path.join(require('os').tmpdir(),'forge-recovery-'+roots.digest(path.resolve(recovery.stateFile)));
      fs.mkdirSync(path.join(lockRoot,'.gsd'),{recursive:true});
      const held=lock.tryAcquireSync(lockRoot,'state',{allowStaleRecovery:false});
      if(!held)fail('recovery-state-busy');
      try {
        inspect();
        if(!lock.assertOwned(held))fail('recovery-state-lock-lost');
        state.continuation.delivery.receipt=receipt;
        api('forge-xllm-state').saveRecovery(recovery.stateFile,state);
        stateBytes=fs.readFileSync(recovery.stateFile);
      }finally{held.release();}
    }}));
  if(record.supplemental_coverage&&!runtime.supplementalCoverage)fail('supplemental-replay-authority-required');
  let effectiveResult=record.result;
  if(runtime.supplementalCoverage){
    if(!runtime.documentaryReview)fail('documentary-live-authority-required');
    effectiveResult=successor(()=>session.reviewDocumentary(runtime.documentaryReview)).result;
  }
  if(effectiveResult.status!=='done')return {action:'replay',provider_called:false,result:effectiveResult};
  if(record.phase==='ready')return {action:'replay',provider_called:false,result:{published:successor(()=>session.replayReady(record))}};
  if(roots.digest(record.code_state)!==roots.digest(api('forge-task-execution').replayState(r.cwd,r.execution_contract)))fail('milestone-replay-code-changed');
  const verified=successor(()=>session.verify(effectiveResult)),published=successor(()=>session.publish(effectiveResult));
  return {action:'replay',provider_called:false,result:{verified,published}};
}
module.exports={prepare,replay,inspectReturnedPartial,readSnapshotSvnState,SVN_STATE_MAX_BYTES,getPublicationWitness,assertOriginalPublicationWitness,getPublicationAttemptWitness,assertOriginalPublicationAttemptWitness,requireExplicitVerify,criterionBindings,resultContract,packagePrompt,readInput,INPUT_MAX_BYTES,createLeaseRenewalReconciliation,reconcileLeaseRenewalSurface,createDocumentaryContinuation,createVerificationContinuation,isGlobalEvidenceLine,isObservedTestLine,createRetainedVerificationOutput};
