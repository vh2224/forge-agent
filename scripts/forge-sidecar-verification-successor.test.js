'use strict';
const assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const side=require('./forge-unit-sidecar'),successor=require('./forge-sidecar-verification-successor');
const roots=require('./forge-code-roots'),xllm=require('./forge-xllm');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
async function main(){
  const f=await require('./forge-native-recovery-delivery.test').fixture();
  const original=xllm.runExecute,previousThread=process.env.CODEX_THREAD_ID;
  try{
    process.env.CODEX_THREAD_ID='fixture-sidecar-verification-owner';
    require('./forge-runs').update(f.owner,f.request.runId,{session_id:process.env.CODEX_THREAD_ID,host_runtime:'codex',owner_session_source:'CODEX_THREAD_ID'});
    const r=f.request;fs.unlinkSync(f.receiptFile);
    const recovery=require('./forge-attempt-recovery'),abandon=require('./forge-attempt-abandon');
    r.recoveryStateFile=path.join(path.dirname(r.resultFile),'retained-recovery.json');
    r.verification.commandTimeoutMs=1000;
    const originalVerification=structuredClone(r.verification);
    for(const row of f.contract.code_roots)fs.writeFileSync(path.join(row.path,'check.cjs'),
      "setTimeout(()=>{require('assert').equal(require('fs').readFileSync('same.txt','utf8'),'after\\n');console.log('PASS claimed root content')},2000)");
    let calls=0;xllm.runExecute=async()=>{calls++;for(const row of f.contract.code_roots)fs.writeFileSync(path.join(row.path,'same.txt'),'after\n');return f.result();};
    const observations=[];
    const earlier={...r,dispatchId:'earlier-fixture-dispatch',resultFile:r.resultFile+'.earlier'};
    recovery.captureFailure({stateFile:r.recoveryStateFile,unit:'execute-task/T01',contract:f.contract,request:earlier,
      route:r.route,receiptFile:earlier.resultFile+'.receipt.json',layer:'transport-adapter',error:{code:'sidecar-timeout',provider_called:'unknown'}});
    await assert.rejects(side.runUnitSidecar(r,{onVerificationCheck:row=>observations.push(row)}),{code:'execution-verification-failed'});
    // Model another verified failure in the same receipt's existing history.
    // The actual replay below still uses the production metadata refusal path.
    recovery.captureFailure({stateFile:r.recoveryStateFile,unit:'execute-task/T01',contract:f.contract,request:r,
      route:r.route,receiptFile:f.receiptFile,layer:'publication',error:{code:'execution-verification-failed',provider_called:false}});
    const parentBytes=fs.readFileSync(f.receiptFile),outputBytes=fs.readFileSync(r.resultFile),parent=JSON.parse(parentBytes);
    assert.equal(calls,1);assert.equal(parent.phase,'executed');assert.equal(parent.result.status,'done');
    const capturedLeaseFile=require('./forge-unit-lease').leaseFile(f.owner,'execute-task/T01');
    assert.equal(parent.milestone_delivery.protected_owner[path.relative(f.owner,capturedLeaseFile).replace(/\\/g,'/')],hash(fs.readFileSync(capturedLeaseFile)),
      'owned failure events preserve the exact lease already captured with the executed delivery');
    assert.equal(parent.delivery_capture.passed,false);
    const check=parent.delivery_capture.gate.roots[0].result.checks[0];
    assert.equal(check.exitCode,124);
    if(process.platform==='win32'){
      assert(check.cleanup,'actual Windows process cleanup retained');
      assert.equal(check.cleanup.status,'joined');assert.equal(check.cleanup.active_processes,0);
    }else{
      assert.match(check.stderr,/timeout after 1000ms/,'actual synchronous POSIX timeout retained');
    }
    assert(observations.some(row=>row.state==='finished'&&row.exit_code===124&&row.index===1));
    console.log('PASS failed sidecar verification retains actual capture, stdout and platform timeout diagnostics before publication refusal');
    // Reproduce an owner diagnostic caller that omitted its external sink.
    // Keep its real append; only a closed, live-attested surface may reconcile.
    const eventsFile=path.join(f.owner,'.gsd/forge/events.jsonl'),beforeEvents=fs.readFileSync(eventsFile);
    const diagnostic=require('./forge-verify').runRootVerification(f.contract,{commandsByRoot:r.verification.commandsByRoot,commandTimeoutMs:10000});
    assert.equal(diagnostic.passed,true);
    const appendedEvents=fs.readFileSync(eventsFile).subarray(beforeEvents.length);
    const eventProof={originalBytes:beforeEvents,appendedBytes:appendedEvents,attestAppend:challenge=>{
      assert.equal(challenge.appended_sha256,hash(appendedEvents));assert.equal(challenge.event_count,2);
      return {observed:diagnostic.passed,reference:'fixture:actual-owner-diagnostic'};
    }};
    const create=overrides=>successor.create({request:r,timeoutMs:10000,reference:'conversation:fixture-verification-timeout',
      assertAuthority:f.assertBoundary,assertBoundary:f.assertBoundary,attestStoppedWriter:()=>true,
      ownerVerificationEvents:eventProof,
      attestFailure:challenge=>({observed:true,reason_code:'execution-verification-failed',exit_code:124,timed_out:true,
        reference:'fixture:actual-gate',root_id:'alpha',check_index:0,command_sha256:challenge.roots[0].command_sha256[0]}),...overrides});
    assert.throws(()=>create({assertAuthority:undefined}),/live-authority-required/);
    assert.throws(()=>create({attestStoppedWriter:()=>false}),/writer-not-stopped/);
    assert.throws(()=>create({timeoutMs:1000}),/increase-required/);
    assert.throws(()=>create({attestFailure:()=>({observed:true})}),/observation-required/);
    assert.throws(()=>create({ownerVerificationEvents:undefined}),/events-proof-required/);
    assert.throws(()=>create({ownerVerificationEvents:{...eventProof,attestAppend:()=>({observed:false})}}),/events-attestation-required/);
    assert.throws(()=>create({ownerVerificationEvents:{...eventProof,appendedBytes:Buffer.from('{}\n')}}),/events-proof-required/);
    {
      const line=Buffer.from(JSON.stringify({event:'attempt-replay-refused',unit:'execute-task/T01',dispatch_id:r.dispatchId,
        reason_code:'replay-refusal-retained-output',record_sha256:'a'.repeat(64)})+'\n');
      fs.writeFileSync(eventsFile,Buffer.concat([beforeEvents,appendedEvents,line]));
      assert.throws(()=>create({ownerVerificationEvents:{...eventProof,appendedBytes:Buffer.concat([appendedEvents,line])}}),/events-invalid/,
        'replay refusal event without a replayed output');
      fs.writeFileSync(eventsFile,Buffer.concat([beforeEvents,appendedEvents]));
    }
    assert.throws(()=>create({request:{...r,linked_begin_key:'unsupported'}}),/scope-unsupported/);
    // A real replay refused by the owner leaves the prior receipt intact and
    // appends its failure to the designated history (including earlier attempts).
    {
      const recoveryFile=r.recoveryStateFile,recoveryBytes=fs.readFileSync(recoveryFile);
      const recordFile=r.resultFile+'.abandon.jsonl';
      const beforeRefusal=Buffer.concat([beforeEvents,appendedEvents]);
      try {
        await assert.rejects(side.runUnitSidecar(r),{code:'execution-protected-metadata'});
        assert.equal(calls,1);
        assert(fs.readFileSync(f.receiptFile).equals(parentBytes));
        assert(fs.readFileSync(eventsFile).equals(beforeRefusal));
        const replayed=fs.readFileSync(r.resultFile),historyBytes=fs.readFileSync(recoveryFile);
        const originalHistory=JSON.parse(historyBytes);
        assert.deepEqual(originalHistory.attempts.map(row=>row.reason_code),['sidecar-timeout','execution-verification-failed','execution-verification-failed','execution-protected-metadata']);
        assert(successor.read(create(),r));
        const refusal=require('./forge-replay-refusal');
        const classification=refusal.classifyReplayRefusal({version:refusal.REFUSAL_SET_VERSION,receipt:parent,
          inspection:{phase:'executed',receipt_sha256:hash(parentBytes),receipt_checked:true,process_stopped:true,retained_output:true,valid_saved_response:false,incomplete_execution:false},
          replay:{attempted:true,refused:true,reason_code:'execution-protected-metadata',provider_called:false},
          facts:{identity_matches:true,claim_matches:true,pending_questions:[],authority_present:true,failure_class:'unknown'}});
        const adapter=abandon.createAbandonmentAdapter({attestWriter:()=>null,attestRoot:()=>null,revalidateAttribution:()=>null});
        const recorded=await abandon.recordRefusal({request:r,adapter,classification,emitEvents:true});
        assert.equal(recorded.owner_event,'appended',JSON.stringify(recorded));
        const events=fs.readFileSync(eventsFile),suffix=events.subarray(beforeEvents.length);
        const withRefusal=bytes=>({...eventProof,appendedBytes:bytes,attestAppend:()=>({observed:true,reference:'fixture:replay-refusal-event'})});
        const observed=create({ownerVerificationEvents:withRefusal(events.subarray(beforeEvents.length))});
        assert(successor.read(observed,r));
        fs.writeFileSync(eventsFile,Buffer.concat([beforeRefusal,suffix,Buffer.from('{"other":true}\n')]));
        assert.throws(()=>create({ownerVerificationEvents:withRefusal(fs.readFileSync(eventsFile).subarray(beforeEvents.length))}),/events-invalid/);
        fs.writeFileSync(eventsFile,events);
        const journalBytes=fs.readFileSync(recordFile);
        fs.unlinkSync(recordFile);
        assert.throws(()=>create({ownerVerificationEvents:withRefusal(events.subarray(beforeEvents.length))}),/events-invalid/);
        fs.writeFileSync(recordFile,journalBytes);
        fs.writeFileSync(eventsFile,beforeRefusal);
        for (const mutate of [
          state => { state.attempts.splice(1,2); },
          state => { state.attempts.at(-1).result += '.foreign'; },
          state => { state.attempts.at(-1).reason_code = 'sidecar-unit-failed'; },
        ]) {
          const invalid=JSON.parse(historyBytes);mutate(invalid);fs.writeFileSync(recoveryFile,JSON.stringify(invalid));
          assert.throws(()=>create(),/parent-binding/);
        }
        fs.writeFileSync(recoveryFile,historyBytes);
        const pinned=create();
        fs.appendFileSync(recoveryFile,'\n');
        assert.throws(()=>successor.read(pinned,r),/source-changed/);
        fs.unlinkSync(recoveryFile);
        assert.throws(()=>create(),/parent-binding/);
        assert(fs.readFileSync(r.resultFile).equals(replayed));
      } finally {
        fs.writeFileSync(r.resultFile,outputBytes);
        fs.writeFileSync(recoveryFile,recoveryBytes);
        fs.writeFileSync(eventsFile,beforeRefusal);
        if(fs.existsSync(recordFile))fs.unlinkSync(recordFile);
      }
      console.log('PASS successor binds actual replay failure, canonical state and owner append to the same retained attempt');
    }
    await assert.rejects(side.runUnitSidecar(r,{verificationSuccessor:{}}),/capability-required/);
    const cap=create(),view=successor.read(cap,r);
    const stateFile=parent.recovery_baseline.state_file,stateBytes=fs.readFileSync(stateFile);
    fs.writeFileSync(stateFile,JSON.stringify({...JSON.parse(stateBytes),attempt:'foreign'}));
    assert.throws(()=>create(),/baseline-binding/);assert.throws(()=>successor.read(cap,r),/source-changed/);
    fs.writeFileSync(stateFile,stateBytes);
    await assert.rejects(side.runUnitSidecar(r,{verificationSuccessor:cap,verification:{}}),/policy-mixing/);
    assert.throws(()=>successor.read(cap,{...r,route:{...r.route,effort:'low'}}),/capability-required/);
    const old=fs.readFileSync(path.join(f.a,'same.txt'));fs.appendFileSync(path.join(f.a,'same.txt'),'drift');
    assert.throws(()=>successor.read(cap,r),/source-changed/);fs.writeFileSync(path.join(f.a,'same.txt'),old);
    const claim=require('./forge-runs').get(f.owner,r.runId).write_claim;
    require('./forge-runs').update(f.owner,r.runId,{write_claim:{...claim,generation:'foreign'}});
    assert.throws(()=>successor.read(cap,r),/claim|source-changed/);
    require('./forge-runs').update(f.owner,r.runId,{write_claim:claim});
    for(const [file,bytes] of [[f.receiptFile,parentBytes],[r.resultFile,outputBytes]]){
      fs.writeFileSync(file,JSON.stringify({...JSON.parse(bytes),summary:'tampered'}));
      assert.throws(()=>successor.read(cap,r),/source-changed/);fs.writeFileSync(file,bytes);
    }
    for(const field of ['kind','result','verification_seal','milestone_delivery']){
      assert.throws(()=>view.assertRecord({...parent,verification_successor:view.info,verification_seal:view.seal,[field]:{forged:true}}),/record-changed/);
    }
    const leaseApi=require('./forge-unit-lease'),leaseFile=leaseApi.leaseFile(f.owner,'execute-task/T01');
    const originalLease=fs.readFileSync(leaseFile),savedLease=JSON.parse(originalLease);
    fs.writeFileSync(leaseFile,JSON.stringify({...savedLease,heartbeat_at:Date.now(),expires_at:savedLease.expires_at+60000}));
    assert.throws(()=>successor.read(cap,r),/source-changed/);
    assert.throws(()=>create(),/original-lease-required/);
    assert.throws(()=>create({lease:{originalBytes:originalLease,ownerToken:'foreign',generation:savedLease.generation}}),/lease-binding/);
    const clockCap=create({lease:{originalBytes:originalLease,ownerToken:savedLease.owner_token,generation:savedLease.generation}});
    const clock=successor.read(clockCap,r);
    const clockParent={...parent,verification_successor:clock.info,verification_seal:clock.seal};
    assert.notDeepEqual(clock.expectedOwner(clockParent,parent.milestone_delivery.protected_owner),parent.milestone_delivery.protected_owner);
    fs.writeFileSync(leaseFile,originalLease);
    console.log('PASS successor refuses JSON authority, active writers, unchanged budget, wrong observation, changed request, source and claim');
    // An imported ready record cannot make a successor skip its actual gate.
    const imported=create(),importView=successor.read(imported,r);
    fs.writeFileSync(importView.receiptFile,JSON.stringify({...parent,phase:'ready',kind:'review-fix'}));
    await assert.rejects(side.runUnitSidecar(r,{verificationSuccessor:imported}),/already-used/);
    const published=await side.runUnitSidecar(r,{verificationSuccessor:cap});
    assert.equal(published.status,'done');assert.equal(calls,1,'no second provider inference');
    const next=JSON.parse(fs.readFileSync(view.receiptFile));
    await assert.rejects(side.publishReadyRecord(r,next),/capability-required/);
    assert.throws(()=>side.materialize(r,next),/capability-required/);
    await assert.rejects(side.publishReadyRecord(r,next,undefined,undefined,{verificationSuccessor:cap}),/live-ready-required/);
    assert.equal(next.phase,'ready');assert.equal(next.delivery_capture.passed,true);
    assert.equal(next.verification_successor.provider_called,false);
    assert.equal(next.verification_successor.owner_event_reconciliation.event_count,2);
    assert.deepEqual(fs.readFileSync(eventsFile),Buffer.concat([beforeEvents,appendedEvents]));
    assert.equal(next.verification_seal.command_timeout_ms,10000);
    assert.deepEqual(next.verification_seal.roots,parent.verification_seal.roots);
    assert.deepEqual(next.result,parent.result);assert.deepEqual(fs.readFileSync(f.receiptFile),parentBytes);
    assert.deepEqual(fs.readFileSync(r.resultFile),outputBytes);
    assert(fs.readFileSync(path.join(f.owner,'.gsd/milestones/M901/slices/S01/S01-PLAN.md'),'utf8').includes('[x]'));
    await assert.rejects(side.runUnitSidecar(r,{verificationSuccessor:cap}),/already-used|protected|source-changed/);
    console.log('PASS actual verification-only successor publishes identical worker result after fresh checks without changing original receipt, result, seal or command order');
    assert.equal(hash(parentBytes),next.verification_successor.parent_receipt_sha256);
    assert.equal(roots.digest(r.verification),roots.digest(originalVerification));
  }finally{if(previousThread===undefined)delete process.env.CODEX_THREAD_ID;else process.env.CODEX_THREAD_ID=previousThread;xllm.runExecute=original;f.cleanup();}
  await require('./forge-sidecar-raw-request-recovery-cases.cjs').main();
}
module.exports={main};if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
