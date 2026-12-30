'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path');
const lab = require('./forge-code-roots.test'), roots = require('./forge-code-roots');
const wrapper = require('./forge-native-execution'), native = require('./forge-native-invocation');
const crypto = require('crypto'), delivery = require('./forge-native-recovery-delivery');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const heldPathSpelling = 'Held-After-Join.txt';
function fixture({ sharedOwner = false, secondTruth = false, vcs = 'git', runId = 'native-milestone-fixture', singleRoot = false } = {}) {
  const f = lab.fixture(vcs), oldEnv = { ...process.env };
  if (sharedOwner) {
    f.owner = f.a;
    f.contract = roots.validateContract({ ...f.contract, owner: f.owner });
  }
  if (singleRoot) {
    f.contract = roots.validateContract({ ...f.contract, code_roots: [f.contract.code_roots[0]] });
  }
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const home = path.join(f.dir, 'home'), forge = path.join(home, 'forge');
  Object.assign(process.env, { HOME: home, USERPROFILE: home, FORGE_HOME: forge });
  const source = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'shared/forge-procedures.json'), 'utf8'));
  for (const rel of ['shared/forge-procedures.json', ...manifest.modules.filter(row => row.status === 'ready').map(row => row.path)])
    put(path.join(forge, rel), fs.readFileSync(path.join(source, rel)));
  put(path.join(f.owner, '.gsd/forge-prefs.jsonc'), JSON.stringify({ tier_models: { standard: ['gpt-5.6-sol'] }, effort: { 'execute-task': 'high' } }));
  const base = path.join(f.owner, '.gsd/milestones/M901/slices/S01');
  const planFile = path.join(base, 'tasks/T01/T01-PLAN.md');
  const heldAlias = singleRoot && process.platform === 'win32';
  const basePlan = heldAlias ? lab.plan(f.contract).replace('expected_output:', "  - 'alpha::" + heldPathSpelling + "'\nexpected_output:")
    : lab.plan(f.contract);
  const planWithTruths = secondTruth ? basePlan.replace('  artifacts:\n', "    - 'Both roots expose a named regression witness.'\n  artifacts:\n") : basePlan;
  const plan = planWithTruths.replace('id: T-roots', 'id: T01').replace('effort: medium', 'effort: high')
    .replace('must_haves:', 'verify:\n  - node check.cjs\nmust_haves:');
  put(planFile, plan); put(path.join(base, 'S01-PLAN.md'), '# Slice\n- [ ] **T01** — fixture\n');
  const roadmapFile = path.join(f.owner, '.gsd/milestones/M901/M901-ROADMAP.md');
  put(roadmapFile, '# Roadmap\n- [ ] **S01: Native** `depends:[]`\n');
  for (const root of f.contract.code_roots) put(path.join(root.path, 'check.cjs'),
    "require('assert').equal(require('fs').readFileSync('same.txt','utf8'),'after\\n');console.log('PASS claimed root content');");
  const runs = require('./forge-runs'), claims = require('./forge-write-claim'), controller = require('./forge-unit-controller');
  runs.add(f.owner, { id: runId, kind: 'milestone', session_id: 'fixture-native', host_runtime: 'codex' });
  const claim = claims.recordClaim(f.owner, runId, { schema_version: 2, source: 'plan-writes', unit: 'execute-task/T01',
    execution_contract: f.contract, paths: roots.validatePlan(plan, f.contract).writes.map(roots.wire) });
  require('./forge-state').write(f.owner, { milestone: 'M901', phase: 'idle', active_slice: 'S01', active_task: '—', auto_mode: 'on' });
  controller.begin(f.owner, { milestone: 'M901', unit: 'execute-task/T01', slice: 'S01', host_runtime: 'codex',
    owner_token: 'fixture-owner', idempotency_key: 'fresh-native-begin', ttl_ms: 300000 });
  const begin = controller.lookupRecord(f.owner, 'transaction', 'fresh-native-begin');
  const assertBoundary = () => {
    assert.equal(roots.digest(controller.lookupRecord(f.owner, 'transaction', 'fresh-native-begin')), roots.digest(begin));
    const pending = require('./forge-orchestrate').validatePending({ cwd: f.owner, milestone: 'M901', host_runtime: 'codex', owner_token: 'fixture-owner' },
      { unit: begin.unit, details: { transaction: { idempotency_key: begin.idempotency_key, begin_checksum: require('./forge-orchestrate').checksum(begin) } } });
    assert.equal(pending.ok, true, JSON.stringify(pending));
  };
  const route = require('./forge-dispatch-resolve').resolveDispatch({ cwd: f.owner, unitType: 'execute-task', unitId: 'T01',
    milestoneId: 'M901', scope: 'milestone', phase: 'execute', hostRuntime: 'codex', planPath: planFile, roadmapPath: roadmapFile });
  assert.equal(route.worker_mode, 'native'); assert.equal(route.dispatch_allowed, true);
  const request = { unitType: 'execute-task', scope: 'milestone', phase: 'execute', milestoneId: 'M901', sliceId: 'S01', taskId: 'T01',
    cwd: f.a, contextRoot: f.owner, planFile, roadmapFile, execution_contract: f.contract, claim, runId, route,
    gates: { plan: 'skipped', planSkipReason: 'interactive-off', claim: 'proceed', security: 'passed' },
    contextFile: path.join(base, 'S01-CONTEXT.md'), researchFile: path.join(base, 'S01-RESEARCH.md'),
    securityFile: planFile.replace('-PLAN.md', '-SECURITY.md'), workflowId: 'fresh-native-fixture', dispatchId: 'fresh-native-attempt',
    resultFile: path.join(f.dir, 'durable-native-result.json'), prompt: 'Change only both claimed fixture files.',
    constraints: { auto_commit: false, deploy: false },
    verification: { commandTimeoutMs: 30000, commandsByRoot: Object.fromEntries(f.contract.code_roots.map(row => [row.id, ['node check.cjs']])) } };
  const requiredInputs = new Map([[request.contextFile, 'NATIVE_CONTEXT_EVIDENCE: preserve the scoped implementation.\n'],
    [request.researchFile, 'NATIVE_RESEARCH_EVIDENCE: both original files contain before.\n'],
    [request.securityFile, 'NATIVE_SECURITY_EVIDENCE: preserve claims and owner metadata.\n']]);
  for (const [file, content] of requiredInputs) put(file, content);
  require('./fixtures/issues-434-436/execution-fixtures.cjs').declareBindings(request);
  const invocationOptions = { hostRuntime: 'codex', resolvedDispatch: route, agentType: 'forge-executor',
    activeCapabilities: { available: true, tool: 'spawn_agent', source: 'observed-fixture-tool',
      models: ['gpt-5.6-sol'], reasoning_efforts: ['high'], fork_turns: ['none'] },
    prompt: request.prompt, forkTurns: 'none', taskName: 'fresh_native_milestone' };
  const result = () => ({ status: 'done', summary: 'Both claimed outputs changed.',
    files_changed: f.contract.code_roots.map(row => row.id + '::same.txt'), must_haves_status:
      require('./forge-delivery').inventoryPlan(plan, planFile, { type: 'task', milestone: 'M901', slice: 'S01', id: 'T01' }).criteria.map(c => ({
        kind: c.origin, index: c.index, item: c.text, note: 'Observed fixture assertion.', status: 'met',
        root_id: c.origin === 'artifact' ? roots.resolvePath(f.contract, c.artifact_path).root_id : '',
        evidence: c.origin === 'artifact' ? [] : f.contract.code_roots.map(row => ({ root_id: row.id, check: 'node check.cjs', stdout_line: 'PASS claimed root content' })),
      })) });
  let calls = 0; const receipts = [];
  const options = { request, invocationOptions, nativeInvocation: native.buildNativeInvocation(invocationOptions), assertBoundary, assertAuthority: assertBoundary,
    persistDeliveryReceipt: receipt => receipts.push(receipt), invokeNative: async args => {
      assert(args.message.includes('forge-procedure:execution'));
      for (const module of ['core', 'verification', 'execution'])
        assert.equal(args.message.split('<!-- forge-procedure:' + module + ' -->').length, 2, 'mandatory module occurs once: ' + module);
      assert(args.message.includes('## Plan') && args.message.includes('## Security'));
      assert.equal(args.message.split(plan).length, 2, 'complete task plan occurs once');
      for (const content of requiredInputs.values()) assert.equal(args.message.split(content).length, 2, 'complete required input occurs once');
      assert(!args.message.includes('Otherwise write T##-SUMMARY.md'));
      assert(!args.message.includes('Capture gate/verifier JSON in v1'));
      assert(args.message.includes(request.resultFile));
      calls++; for (const root of f.contract.code_roots) put(path.join(root.path, 'same.txt'), 'after\n'); return result();
    } };
  return { ...f, request, options, result, put, receipts, calls: () => calls,
    cleanup() { process.env = oldEnv; f.cleanup(); } };
}
async function autoGateCase() {
    const f = fixture();
    try {
      Object.assign(f.request.gates, { plan: 'skipped', planSkipReason: 'auto-defer', authorizationReference: 'conversation:fixture-auto-choice' });
      await assert.rejects(wrapper.run(f.options), /execution.*gate/); assert.equal(f.calls(), 0);
      assert(!fs.existsSync(f.request.resultFile + '.manifest.json'));
      await assert.rejects(wrapper.run({ ...f.options, executionPlanGate: {} }), /execution-auto-gate-adapter-required/);
      let attestations = 0;
      const expectedWorkflow = f.request.workflowId, expectedDispatch = f.request.dispatchId,
        expectedReference = f.request.gates.authorizationReference;
      const adapter = require('./forge-task-execution').createAutoPlanGateAdapter(scope => {
        attestations++;
        return { authorized: scope.reference === expectedReference && scope.workflowId === expectedWorkflow
          && scope.dispatchId === expectedDispatch && scope.taskId === 'T01', mode: 'auto', reference: expectedReference };
      });
      f.request.workflowId = 'foreign-workflow';
      await assert.rejects(wrapper.run({ ...f.options, executionPlanGate: adapter }), /execution-auto-gate-not-attested/);
      f.request.workflowId = expectedWorkflow;
      assert.equal(f.calls(), 0); assert(!fs.existsSync(f.request.resultFile + '.manifest.json'));
      const value = await wrapper.run({ ...f.options, executionPlanGate: adapter });
      assert.equal(value.published, true); assert(attestations > 1); assert.equal(f.calls(), 1);
      await assert.rejects(wrapper.run({ ...f.options, executionPlanGate: adapter }), /fresh-native-attempt-exists/);
      assert.equal(f.calls(), 1);
      console.log('PASS fresh native auto-defer: no inferred approval, real opaque exact-scope host adapter reattested through publication');
    } finally { f.cleanup(); }
}
async function fileBackedPrompt() {
  const f = fixture();
  try {
    f.request.nativePromptFile = f.request.resultFile + '.prompt.txt';
    await assert.rejects(wrapper.run({ ...f.options, assertAuthority: () => {
      f.options.assertAuthority();
      if (fs.existsSync(f.request.nativePromptFile)) throw Error('fixture preparation stopped');
    } }), /fixture preparation stopped/);
    assert(!fs.existsSync(f.request.resultFile + '.manifest.json'));
    const savedPrompt = fs.readFileSync(f.request.nativePromptFile);
    const original = f.options.invokeNative;
    const result = await wrapper.run({ ...f.options, invokeNative: async (args, ...rest) => {
      const text = fs.readFileSync(f.request.nativePromptFile, 'utf8');
      assert(args.message.includes(JSON.stringify(f.request.nativePromptFile)));
      assert(args.message.includes(sha(text)));
      assert(!args.message.includes('NATIVE_CONTEXT_EVIDENCE:'));
      return original({ ...args, message: text }, ...rest);
    } });
    assert.equal(result.published, true);
    assert.equal(f.calls(), 1);
    assert(fs.readFileSync(f.request.nativePromptFile).equals(savedPrompt));
  } finally { f.cleanup(); }

  const tampered = fixture();
  try {
    tampered.request.nativePromptFile = tampered.request.resultFile + '.prompt.txt';
    const invocationOptions = { ...tampered.options.invocationOptions, assertInvocation(stage) {
      if (stage === 'packaged') fs.appendFileSync(tampered.request.nativePromptFile, '\nforeign prompt');
    } };
    const refused = await wrapper.run({ ...tampered.options, invocationOptions });
    assert.equal(refused.published, false);
    assert.equal(refused.outcome.reason_code, 'native-prompt-file-changed');
    assert.equal(refused.outcome.provider_called, false);
    assert.equal(tampered.calls(), 0);
  } finally { tampered.cleanup(); }
  const afterReadback = fixture();
  try {
    afterReadback.request.nativePromptFile = afterReadback.request.resultFile + '.prompt.txt';
    const invocationOptions = { ...afterReadback.options.invocationOptions, assertInvocation(stage) {
      if (stage === 'after-readback') fs.appendFileSync(afterReadback.request.nativePromptFile, '\nforeign prompt');
    } };
    const original = afterReadback.options.invokeNative;
    await assert.rejects(wrapper.run({ ...afterReadback.options, invocationOptions,
      invokeNative: async (args, ...rest) => original({ ...args, message: fs.readFileSync(afterReadback.request.nativePromptFile, 'utf8') }, ...rest),
    }), error => error.code === 'native-prompt-file-changed' && error.provider_called === true);
    assert.equal(afterReadback.calls(), 1);
    assert.equal(afterReadback.receipts.length, 0);
  } finally { afterReadback.cleanup(); }
  console.log('PASS fresh Codex native file prompt supports identical preparation retry and pins bytes before launch and publication');
}

function leaseRenewalSharedOwner() {
  const f = fixture({ sharedOwner: true });
  try {
    const lease = require('./forge-unit-lease');
    const { request, nativeInvocation, assertBoundary, assertAuthority, persistDeliveryReceipt } = f.options;
    const options = { request, nativeInvocation, assertBoundary, assertAuthority, persistDeliveryReceipt };
    const original = delivery.prepare(options);
    const { manifest_file: savedManifestFile } = original.start();
    const savedManifest = original.manifest();
    const leaseFile = lease.leaseFile(f.owner, 'execute-task/T01');
    const originalLeaseBytes = fs.readFileSync(leaseFile);
    const { unit, owner_token: ownerToken, generation } = JSON.parse(originalLeaseBytes);
    for (const root of f.contract.code_roots) f.put(path.join(root.path, 'same.txt'), 'after\n');
    assert(lease.heartbeat(f.owner, unit, ownerToken, generation, { ttlMs: 600000 }).ok);
    const leaseRenewal = delivery.createLeaseRenewalReconciliation({ savedManifestFile, originalLeaseBytes,
      ownerToken, generation, attestStoppedWriter: () => true, assertAuthority });
    const resumed = delivery.prepare({ ...options, savedManifest, leaseRenewal });
    const foreign = path.join(f.b, '.gsd/unrelated.md');
    f.put(foreign, 'unrelated code root metadata');
    assert.throws(() => resumed.start(), /execution-protected-metadata/);
    fs.unlinkSync(foreign);
    fs.rmdirSync(path.dirname(foreign));
    resumed.start();
    const result = f.result();
    resumed.returned(result);
    assert.equal(resumed.verify(result).capture.passed, true);
    assert.equal(resumed.publish(result).phase, 'ready');
    assert.equal(f.calls(), 0);
    console.log('PASS native lease renewal with shared owner and primary root preserves the baseline and rejects foreign metadata');
  } finally { f.cleanup(); }
}
async function retainedStderrVerification({ aggregateOnly = false } = {}) {
  const f=fixture({ secondTruth: aggregateOnly });
  try {
    const {request,assertAuthority,assertBoundary,persistDeliveryReceipt,invokeNative}=f.options;
    for(const root of f.contract.code_roots){
      const summary=aggregateOnly ? "console.log('all tests passed');console.error('2 tests passed');" : '';
      f.put(path.join(root.path,'check.cjs'),
        "require('assert').equal(require('fs').readFileSync('same.txt','utf8'),'after\\n');console.error('      PASS claimed root content');"+summary);
    }
    await assert.rejects(wrapper.run({...f.options,invokeNative:async (...args)=>{
      const result=await invokeNative(...args);
      const artifact = result.must_haves_status.find(item => item.kind === 'artifact');
      artifact.evidence = [{ root_id: artifact.root_id, check: 'Local artifact inspection', stdout_line: 'Observed fixture file' }];
      if(aggregateOnly){
        const criterion=result.must_haves_status.find(row=>row.kind==='truth'&&row.index===0);
        criterion.evidence=criterion.evidence.flatMap(row=>[
          {...row,stdout_line:'all tests passed'},{...row,stdout_line:'2 tests passed'},
        ]);
      }
      return result;
    }}),{code:'criterion-unobserved-evidence'});
    assert.equal(f.calls(),1);
    const dir=path.dirname(request.resultFile),manifest=JSON.parse(fs.readFileSync(request.resultFile+'.manifest.json','utf8'));
    assert.equal(f.receipts.length,1);
    const returnedReceiptFile=f.receipts[0].file,receipt=JSON.parse(fs.readFileSync(returnedReceiptFile,'utf8'));
    const captureFile=path.join(dir,fs.readdirSync(dir).find(name=>name.startsWith('forge-verification-')));
    const original=fs.readFileSync(captureFile),capture=JSON.parse(original);
    assert.equal(capture.capture.passed,true);
    assert.equal(receipt.result.must_haves_status.find(item => item.kind === 'artifact').evidence[0].check, 'Local artifact inspection');
    const options={request,returnedReceiptFile,captureFile,assertAuthority,attestStoppedWriter:()=>true,
      attestCapture:facts=>facts.capture_sha256===sha(original)&&facts.receipt_sha256===f.receipts[0].sha256};
    assert.throws(()=>delivery.createRetainedVerificationOutput({...options,attestCapture:()=>false}),/output-attestation/);
    const retainedVerificationOutput=delivery.createRetainedVerificationOutput(options);
    const invocation=native.buildNativeInvocation(f.options.invocationOptions);
    const resume={request,nativeInvocation:invocation,savedManifest:manifest,assertAuthority,assertBoundary,persistDeliveryReceipt};
    assert.throws(()=>delivery.prepare({...resume,retainedVerificationOutput:{}}),/output-capability-required/);
    const session=delivery.prepare({...resume,retainedVerificationOutput,
      onCheck:()=>assert.fail('retained verification should not execute a check again')});
    session.start();
    assert.throws(()=>session.returned(receipt.result),/output-replay-only/);
    const changed=Buffer.concat([original,Buffer.from(' ')]);fs.writeFileSync(captureFile,changed);
    assert.throws(()=>session.verify(receipt.result),/output-changed/);
    fs.writeFileSync(captureFile,original);
    if(aggregateOnly){
      assert.throws(()=>session.verify(receipt.result),{code:'criterion-observed-evidence-required'});
      assert.throws(()=>session.publish(receipt.result),{code:'verified-result-required'});
      assert.equal(f.receipts.length,1);
      assert.deepEqual(fs.readFileSync(captureFile),original);
      assert.equal(f.calls(),1);
      console.log('PASS retained native verification requires named proof when both streams contain aggregates');
      return;
    }
    session.verify(receipt.result);
    const ready=session.publish(receipt.result);
    assert.equal(ready.phase,'ready');
    assert.equal(ready.verification_output_reconciliation.capture_sha256,sha(original));
    assert(ready.verification_output_reconciliation.stderr.every(row=>row.observed_line==='      PASS claimed root content'));
    assert.deepEqual(ready.result,receipt.result);
    assert.deepEqual(fs.readFileSync(captureFile),original);
    assert.throws(()=>session.replayReady(ready),/output-ready-replay-unsupported/);
    assert.equal(f.calls(),1);
    console.log('PASS retained native stderr evidence with exact successful captures and no new invocation');
  } finally { f.cleanup(); }
}
async function partialPauseCase({ unclaimedDrift = false } = {}) {
  const f = fixture({ sharedOwner: true, vcs: 'svn', runId: 'M901', singleRoot: unclaimedDrift });
  try {
    const adapter = require('./forge-long-workflow-adapter');
    const controller = require('./forge-unit-controller');
    const planValidation = require('./forge-plan-validation');
    const lease = require('./forge-unit-lease');
    const recovery = require('./forge-attempt-recovery');
    const runs = require('./forge-runs');
    const request = f.request;
    process.env.CODEX_THREAD_ID = 'fixture-native';
    runs.update(f.owner, request.runId, { owner_session_source: 'CODEX_THREAD_ID' });
    const begin = controller.lookupRecord(f.owner, 'transaction', 'fresh-native-begin');
    const beginChecksum = controller.recordChecksum(begin);
    const primary = path.join(f.a, 'same.txt');
    const pending = { id: 'missing-scope', question: 'How should the remaining fixture work be scoped?', status: 'pending' };
    const resolved = { id: 'format', question: 'Which format was chosen?', status: 'resolved', answer: 'plain text' };
    request.pending_questions = [resolved];
    let worker;
    const returned = await wrapper.run({ ...f.options, invokeNative: async () => {
      // Only the native provider is simulated. The writer is a joined local
      // process and the original wrapper writes the real durable receipt.
      worker = require('child_process').spawnSync(process.execPath, ['-e',
        'require("fs").writeFileSync(process.argv[1], "after\\n")', primary], { windowsHide: true });
      assert.equal(worker.status, 0, worker.error?.message);
      const result = f.result();
      return { ...result, status: 'partial', summary: 'Primary output updated; the other criterion needs additional scope.',
        files_changed: ['alpha::same.txt'], must_haves_status: result.must_haves_status.map(criterion => ({
          ...criterion, status: 'unknown', note: 'No verification was performed.', evidence: [],
        })) };
    } });
    assert.deepEqual([returned.status, returned.published], ['partial', false]);
    assert.equal(f.receipts.length, 1);
    const receiptPath = f.receipts[0].file;
    const receiptBytes = fs.readFileSync(receiptPath);
    const receipt = JSON.parse(receiptBytes);
    assert.equal(receiptPath, request.resultFile + '.receipt.json.' + sha(receiptBytes) + '.json');
    assert.deepEqual([receipt.kind, receipt.phase, receipt.result.status], ['milestone-native-continuation', 'executed', 'partial']);
    const manifestPath = request.resultFile + '.manifest.json';
    const manifestBytes = fs.readFileSync(manifestPath);
    const context = { request, receipt_path: receiptPath, begin_key: begin.idempotency_key, begin_checksum: beginChecksum,
      roots: request.execution_contract.code_roots.map(root => ({ root_id: root.id, path: root.path })),
      pending_questions: [pending, { id: resolved.id, question: resolved.question }] };
    let live = {
      inspectAttempt: () => context,
      processProbe: () => worker?.status === 0 && worker.signal === null ? 'stopped' : 'unknown',
      reconcileRoots: ({ root }) => ({ root_id: root.root_id, process_stopped: true, reconciled: true }),
    };
    const claimBefore = runs.get(f.owner, request.runId).write_claim;
    const pause = (options = live) => adapter.invoke('codex', 'auto', 'pause', {
      cwd: f.owner, milestone: begin.milestone, owner_token: 'fixture-owner', workflow_id: request.workflowId,
      result: receipt.result, pause_current: { unit: begin.unit, transaction: {
        idempotency_key: begin.idempotency_key, begin_checksum: beginChecksum, generation: begin.lease_generation,
        unit: begin.unit.key, milestone: begin.milestone, host_runtime: begin.host_runtime, owner_digest: begin.owner_digest,
      } },
    }, null, options).result;
    const admit = () => planValidation.beginOwnerPlanMutation(f.owner, {
      operation: 'add-task', milestone: begin.milestone, slice: request.sliceId, changedTaskIds: ['T02'],
      ownerBinding: { owner: f.owner },
    });
    const assertUnpaused = () => {
      assert.equal(controller.lookupRecord(f.owner, 'transaction', controller.dispatchPauseKey(begin)), null);
      assert.equal(lease.observe(f.owner, begin.unit.key).lease.generation, begin.lease_generation);
    };
    assert.throws(admit, error => error.code === 'plan-mutation-boundary-deferred' && error.cause_code === 'begin-open');
    assert.throws(() => controller.verifyCompletedAttempt(f.owner, begin, live), { code: 'settled-result-required' });
    assert.equal(pause({ ...live, processProbe: () => 'unknown' }).reason_code, 'process-not-stopped');
    assertUnpaused();
    const nonreconciled = pause({ ...live, reconcileRoots: ({ root }) =>
      ({ root_id: root.root_id, process_stopped: true, reconciled: root.root_id !== 'alpha' }) });
    assert.equal(nonreconciled.reason_code, 'roots-unreconciled');
    assertUnpaused();
    try {
      runs.update(f.owner, request.runId, { active: false });
      assert.equal(pause().reason_code, 'attempt-evidence-changed');
      assertUnpaused();
    } finally { runs.update(f.owner, request.runId, { active: true }); }
    try {
      fs.appendFileSync(manifestPath, '\n');
      assert.equal(pause().reason_code, 'attempt-evidence-changed');
      assertUnpaused();
    } finally { fs.writeFileSync(manifestPath, manifestBytes); }
    try {
      fs.writeFileSync(primary, 'changed after worker stopped\n');
      assert.equal(pause().reason_code, 'attempt-evidence-changed');
      assertUnpaused();
    } finally { fs.writeFileSync(primary, 'after\n'); }
    let acceptedDelta;
    const ownerFile = path.join(f.a, 'owner-after-join.txt');
    if (unclaimedDrift) {
      fs.writeFileSync(ownerFile, 'owner product change\n');
      assert.equal(pause().reason_code, 'attempt-evidence-changed');
      assert.equal(pause({ ...live, attestNativePartialChanges: () => true }).reason_code, 'attempt-evidence-changed');
      assertUnpaused();
      live = { ...live, attestNativePartialChanges: challenge => {
        assert.equal(challenge.begin_key, begin.idempotency_key);
        assert.equal(challenge.receipt_sha256, sha(receiptBytes));
        assert.deepEqual(challenge.changes.map(({ path, before, after }) => ({ path, before, after })), [
          { path: 'owner-after-join.txt', before: null, after: sha('owner product change\n') },
        ]);
        acceptedDelta = challenge.delta_sha256;
        return acceptedDelta;
      } };
      fs.writeFileSync(primary, 'late claimed change\n');
      assert.equal(pause().reason_code, 'attempt-evidence-changed');
      assertUnpaused();
      fs.writeFileSync(primary, 'after\n');
      if (process.platform === 'win32') {
        const held = path.join(f.a, heldPathSpelling.toLowerCase());
        fs.writeFileSync(held, 'held path\n');
        try {
          let requested = false;
          const refused = pause({ ...live, attestNativePartialChanges: value => {
            requested = true;
            return value.delta_sha256;
          } });
          assert.equal(refused.reason_code, 'attempt-evidence-changed');
          assert.equal(requested, false, 'alternate spelling of a held path has no owner delta to attest');
          assertUnpaused();
        } finally { fs.unlinkSync(held); }
      }
      const svn = (file, ...args) => require('child_process').execFileSync('svn',
        [...args, '--', file], { cwd: f.a, windowsHide: true, stdio: 'pipe' });
      svn(primary, 'propset', 'forge:fixture', 'changed');
      try {
        assert.equal(pause().reason_code, 'attempt-evidence-changed');
        assertUnpaused();
      } finally { svn(primary, 'propdel', 'forge:fixture'); }
      svn(ownerFile, 'add');
      try {
        assert.equal(pause().reason_code, 'attempt-evidence-changed');
        assertUnpaused();
      } finally { svn(ownerFile, 'revert'); }
      assert.equal(fs.readFileSync(ownerFile, 'utf8'), 'owner product change\n');
      let observedPropertyChange = false;
      try {
        const refused = pause({ ...live, attestNativePartialChanges: value => {
          svn(primary, 'propset', 'forge:fixture', 'changed after census');
          observedPropertyChange = true;
          return value.delta_sha256;
        } });
        assert.equal(refused.reason_code, 'attempt-evidence-changed');
        assert.equal(observedPropertyChange, true);
        assertUnpaused();
      } finally { if (observedPropertyChange) svn(primary, 'propdel', 'forge:fixture'); }
      const inspected = delivery.inspectReturnedPartial({
        request, identity: recovery.requestIdentity(recovery.canonicalRequest(request)), receiptFile: receiptPath,
        receiptSha: sha(receiptBytes), checkInputs: true,
        attestUnclaimedChanges: value => live.attestNativePartialChanges({ ...value, begin_key: begin.idempotency_key }),
      });
      assert.equal(inspected.result.status, 'partial');
    }
    const paused = pause();
    assert.equal(paused.lifecycle, 'paused', JSON.stringify(paused));
    assert.deepEqual(paused.snapshot.pending_questions, [resolved, pending]);
    const terminal = controller.lookupRecord(f.owner, 'transaction', controller.dispatchPauseKey(begin));
    const partial = terminal.result.output.partial_attempt;
    assert.deepEqual([terminal.phase, terminal.action, terminal.result.status], ['committed', 'pause', 'cancelled']);
    assert.deepEqual([partial.begin_checksum, partial.receipt_sha256, partial.request_sha256, partial.claim_sha256, partial.status],
      [beginChecksum, sha(receiptBytes), recovery.callerRequestHash(request), roots.digest(claimBefore), 'partial']);
    assert.equal(partial.native_unclaimed_delta_sha256, acceptedDelta);
    assert.equal(lease.observe(f.owner, begin.unit.key).lease, null);
    assert.equal(admit().status, 'begun');
    const inspectPaused = () => controller.inspectPausedAttempt(f.owner, runs.get(f.owner, request.runId), live);
    assert.deepEqual(inspectPaused(), { unit: begin.unit.key, receipt_sha256: partial.receipt_sha256,
      request_sha256: partial.request_sha256 });
    runs.update(f.owner, request.runId, { active: false });
    const runFile = runs.runFile(f.owner, request.runId), inactiveBytes = fs.readFileSync(runFile);
    const resumeOwner = (options = live) => runs.resumeOwner(f.owner, request.runId, {
      ...options, hostRuntime: 'codex', expectedRecordSha256: sha(inactiveBytes), confirmWorkspaceQuiescent: true,
    });
    assert.throws(() => resumeOwner({ ...live, processProbe: () => 'unknown' }), { code: 'process-not-stopped' });
    assert(fs.readFileSync(runFile).equals(inactiveBytes));
    if (unclaimedDrift) {
      fs.appendFileSync(ownerFile, 'another change\n');
      assert.throws(() => resumeOwner({ ...live, attestNativePartialChanges: value => value.delta_sha256 }),
        { code: 'attempt-evidence-changed' });
      assert(fs.readFileSync(runFile).equals(inactiveBytes));
      fs.writeFileSync(ownerFile, 'owner product change\n');
    }
    const resumed = resumeOwner();
    assert.equal(resumed.status, 'reactivated');
    assert.deepEqual(resumed.record.write_claim, claimBefore);
    assert(fs.readFileSync(receiptPath).equals(receiptBytes));
    assert(fs.readFileSync(manifestPath).equals(manifestBytes));
    assert.equal(fs.readFileSync(primary, 'utf8'), 'after\n');
    assert.equal(fs.readFileSync(path.join(f.b, 'same.txt'), 'utf8'), 'before\n');
    assert.equal(controller.incompleteUnits(f.owner, begin.milestone).length, 1);
    for (const suffix of ['SUMMARY.md', 'DELIVERY.json'])
      assert(!fs.existsSync(request.planFile.replace('PLAN.md', suffix)));
    if (unclaimedDrift) assert.equal(fs.readFileSync(ownerFile, 'utf8'), 'owner product change\n');
    console.log(unclaimedDrift ? 'PASS native SVN partial: attested outside-claim drift survives pause and remains pinned on resume'
      : 'PASS native SVN partial receipt: stopped and reconciled pause admits owner mutation without completing the task');
  } finally { f.cleanup(); }
}
async function main() {
  if (process.argv.includes('--retained-stderr-only')) {
    await retainedStderrVerification();
    return retainedStderrVerification({ aggregateOnly: true });
  }
  if (process.argv.includes('--shared-owner-lease-only')) return leaseRenewalSharedOwner();
  if (process.argv.includes('--file-prompt-only')) return fileBackedPrompt();
  if (process.argv.includes('--auto-gate-only')) return autoGateCase();
  if (process.argv.includes('--bounded-inputs-only')) return boundedInputs();
  if (process.argv.includes('--partial-pause-only')) return partialPauseCase();
  if (process.argv.includes('--partial-drift-only')) return partialPauseCase({ unclaimedDrift: true });
  leaseRenewalSharedOwner();
  await retainedStderrVerification();
  await retainedStderrVerification({ aggregateOnly: true });
  await fileBackedPrompt();
  const positive = fixture();
  try {
    positive.request.workflowId = 'M902';
    const questions = require('./forge-pending-questions');
    const decision = questions.openQuestions({ cwd: positive.owner, unit: 'execute-task/T01',
      milestone: 'M901', slice: 'S01', task: 'T01', workflow_id: 'M902', decision_set: 'fixture-native-execution',
      questions: [{ id: 'owner-format', question: 'Which format should the fixture use?' }] });
    questions.answer({ cwd: positive.owner, identity: decision.identity_sha256,
      answers: [{ id: 'owner-format', answer: 'FRESH_NATIVE_OWNER_ANSWER_638', source: 'user-text' }] });
    const rendered = require('./forge-prompt').renderPrompt({ unitType: 'execute-task', cwd: positive.owner,
      codeDir: positive.a, milestoneId: 'M901', sliceId: 'S01', taskId: 'T01', isolationMode: 'worktree',
      branch: 'fixture-native', autoCommit: false, unitEffort: 'high', standards: {}, workflowId: 'M902',
      templateDir: path.resolve(__dirname, '../shared/templates/dispatch'), forgeHome: process.env.FORGE_HOME });
    const sentinel = 'SENTINEL_PRIVATE_NATIVE_PROMPT_62584';
    positive.request.prompt = rendered.prompt + '\n' + sentinel; positive.request.procedure_context = rendered.procedure_context;
    positive.options.invocationOptions.resolvedDispatch = structuredClone(positive.request.route);
    positive.options.invocationOptions.prompt = positive.request.prompt;
    positive.options.nativeInvocation = native.buildNativeInvocation(positive.options.invocationOptions);
    const actualInvoke = positive.options.invokeNative;
    let effectivePrompt, invocationHash;
    positive.options.invokeNative = async (...args) => {
      const prompt = args[0].message;
      effectivePrompt = prompt; invocationHash = sha(JSON.stringify(args[1]));
      assert.equal(prompt.split('FRESH_NATIVE_OWNER_ANSWER_638').length, 2, 'only the final canonical owner packet is included');
      assert(prompt.includes(sentinel), 'actual worker still receives the exact required prompt');
      assert(prompt.includes('## Worker instructions'));
      assert(/^DELIVERY_MODE: owner-managed-worker-result$/m.test(prompt));
      assert(prompt.includes('The worker must not create or modify owner .gsd files'));
      assert(prompt.includes('[DATA FROM "owner-publication-reference"'));
      const workerInstructions = prompt.split('## Worker instructions')[1].split('## Owner publication reference')[0];
      assert(!/Capture gate|forge-delivery\.js|write T\d+-SUMMARY|DELIVERY-INPUT\.json/.test(workerInstructions));
      assert(prompt.includes(`--cwd "${positive.a}" --gsd-dir "${positive.owner}/.gsd"`));
      const role = fs.readFileSync(path.resolve(__dirname, '../agents/forge-executor.md'), 'utf8');
      assert(role.includes('`DELIVERY_MODE: owner-managed-worker-result`'));
      assert(role.includes('`Owner (parent publication only)`'));
      const standaloneTransport = require('./forge-xllm').buildExecutePrompt('Standalone plan fixture.', {});
      assert(standaloneTransport.includes('HARD PROHIBITIONS'));
      assert(standaloneTransport.includes('NEVER create or modify anything under `.gsd/`'));
      assert(role.includes('`HARD PROHIBITIONS` assigning `.gsd/` exclusively to the orchestrator'));
      const workerBranch = role.slice(role.indexOf('### Modern worker-result workflow'), role.indexOf('### Legacy artifact-owner workflow'));
      assert(workerBranch.includes('Do not follow the artifact-owner Process, Summary Format or Verification publication steps'));
      assert(role.includes('**Artifact-owner workflow only.**'));
      assert(role.includes('Modern workers do not append owner events.'));
      assert(role.includes('**Artifact-owner evidence section only.**'));
      return actualInvoke(...args);
    };
    const value = await wrapper.run(positive.options);
    assert.equal(value.published, true, JSON.stringify({ reason: value.outcome?.reason_code, diagnostic: value.outcome?.diagnostic })); assert.equal(value.status, 'done'); assert.equal(positive.calls(), 1);
    assert.equal(positive.receipts.length, 2); assert.equal(value.delivery.phase, 'ready');
    const diagnosticBytes = fs.readFileSync(value.outcome_file, 'utf8'), diagnostic = JSON.parse(diagnosticBytes);
    assert(!diagnosticBytes.includes(sentinel)); assert(!diagnosticBytes.includes('Worker instructions'));
    assert(!('args' in diagnostic) && !('message' in diagnostic.invocation));
    assert.equal(diagnostic.prompt.sha256, sha(effectivePrompt));
    assert.equal(diagnostic.prompt.bytes, Buffer.byteLength(effectivePrompt));
    assert.equal(diagnostic.invocation.sha256, invocationHash);
    assert.equal(diagnostic.final_evidence.context.sha256, sha(effectivePrompt));
    assert.equal(diagnostic.provider_called, true); assert.equal(diagnostic.result.worker_status, 'done');
    assert.equal(diagnostic.result.sha256, sha(JSON.stringify(value.outcome.result)));
    assert.deepEqual(JSON.parse(fs.readFileSync(value.returned_file)).result, value.outcome.result);
    assert(fs.existsSync(path.join(positive.owner, '.gsd/milestones/M901/slices/S01/tasks/T01/T01-DELIVERY.json')));
    await assert.rejects(wrapper.run(positive.options), { code: 'fresh-native-attempt-exists' });
    assert.equal(positive.calls(), 1, 'fresh entry must not infer over retained evidence');
    const manifest = JSON.parse(fs.readFileSync(positive.request.resultFile + '.manifest.json'));
    const session = wrapper.prepare({ ...positive.options, savedManifest: manifest });
    const replay = session.replayReady(value.delivery); assert.equal(replay.phase, 'ready');
    assert.equal(positive.calls(), 1, 'ready publication replay invokes no provider');
  } finally { positive.cleanup(); }
  if (process.argv.includes('--positive-only')) {
    console.log('PASS fresh native cloned route and precomposed canonical prompt: one module, root publication and replay'); return;
  }
  await partialPauseCase();
  await partialPauseCase({ unclaimedDrift: true });
  const bad = fixture();
  try {
    const options = { ...bad.options, invocationOptions: { ...bad.options.invocationOptions,
      activeCapabilities: { ...bad.options.invocationOptions.activeCapabilities, models: [] } } };
    await assert.rejects(wrapper.run(options), /native-model-unsupported/); assert.equal(bad.calls(), 0);
    assert(!fs.existsSync(bad.request.resultFile + '.manifest.json'));
  } finally { bad.cleanup(); }
  const protectedOwner = fixture();
  try {
    const invoke = protectedOwner.options.invokeNative;
    const value = await wrapper.run({ ...protectedOwner.options, invokeNative: async (...args) => {
      const result = await invoke(...args); fs.appendFileSync(protectedOwner.request.contextFile, 'unauthorized'); return result;
    } });
    assert.equal(value.status, 'failed'); assert.equal(value.published, false);
    assert.match(value.outcome.reason_code, /execution-protected-metadata|milestone-input-changed/);
    assert.equal(JSON.parse(fs.readFileSync(value.returned_file, 'utf8')).accepted, false);
    assert(!fs.existsSync(path.join(protectedOwner.owner, '.gsd/milestones/M901/slices/S01/tasks/T01/T01-DELIVERY.json')));
  } finally { protectedOwner.cleanup(); }
  const failing = fixture();
  try {
    await assert.rejects(wrapper.run({ ...failing.options, invokeNative: async () => failing.result() }), error => {
      assert.match(error.message, /verification/); assert.equal(error.provider_called, true);
      assert(fs.existsSync(error.native_outcome_file) && fs.existsSync(error.native_returned_file)); return true;
    });
    const verification = fs.readdirSync(failing.dir).filter(name => name.startsWith('forge-verification-'));
    assert.equal(verification.length, 1, 'failed real command evidence is retained');
    assert(!fs.existsSync(path.join(failing.owner, '.gsd/milestones/M901/slices/S01/tasks/T01/T01-DELIVERY.json')));
  } finally { failing.cleanup(); }
  await autoGateCase();
  await boundedInputs();
  console.log('PASS fresh milestone native: owner gates, actual root checks/publication, partial retention, binding refusal, owner mutation refusal and ready replay without reinference');
}
async function boundedInputs() {
  const size = fixture();
  try {
    const bytes = Buffer.concat([Buffer.from('\uFEFF'), Buffer.alloc(1024 * 1024 + 37, 0x61)]);
    size.put(size.request.contextFile, bytes);
    assert.equal(delivery.INPUT_MAX_BYTES, 2 * 1024 * 1024);
    assert(delivery.readInput(size.request.contextFile).equals(bytes), '1–2MiB UTF8/BOM source bytes preserved exactly');
    assert.equal(sha(delivery.readInput(size.request.contextFile)), sha(bytes));
    size.put(size.request.contextFile, Buffer.alloc(delivery.INPUT_MAX_BYTES + 1));
    assert.throws(() => delivery.readInput(size.request.contextFile), /execution-input-source_too_large/);
  } finally { size.cleanup(); }
  // Guard every real public milestone observation against accidental fallback
  // to readFileSync. The streaming protected tree census remains independent.
  for (const mode of ['overlimit', 'growth', 'substitution', 'late-growth', 'unbounded-reread']) {
    const f = fixture(), original = { openSync: fs.openSync, readSync: fs.readSync, readFileSync: fs.readFileSync };
    let armed = false, changed = false, reads = 0;
    const inputs = new Set([f.request.planFile, f.request.contextFile, f.request.securityFile, f.request.researchFile].map(file => path.resolve(file)));
    const descriptors = new Map();
    try {
      if (mode === 'overlimit') fs.appendFileSync(f.request.planFile, Buffer.alloc(delivery.INPUT_MAX_BYTES + 1));
      fs.openSync = function(file, ...args) {
        const fd = original.openSync.call(fs, file, ...args);
        if (typeof file === 'string') descriptors.set(fd, { file: path.resolve(file), observed: false }); return fd;
      };
      fs.readFileSync = function(file, ...args) {
        if (typeof file === 'string' && inputs.has(path.resolve(file))) throw Error('unbounded mandatory input reread');
        return original.readFileSync.call(fs, file, ...args);
      };
      fs.readSync = function(fd, buffer, offset, length, position) {
        const descriptor = descriptors.get(fd), file = descriptor?.file;
        // Only the fixed-buffer input reader, not the separate 64KiB census.
        if (file === path.resolve(f.request.contextFile) && buffer.length === delivery.INPUT_MAX_BYTES + 1 && !descriptor.observed) {
          descriptor.observed = true;
          reads++;
          const trigger = mode === 'late-growth' ? reads === 2 : reads === 1;
          if (armed && trigger && !changed && ['growth', 'late-growth', 'substitution'].includes(mode)) {
            changed = true;
            if (mode === 'substitution') {
              fs.renameSync(file, file + '.old'); fs.writeFileSync(file, 'replacement scoped context\n');
            } else fs.appendFileSync(file, Buffer.alloc(delivery.INPUT_MAX_BYTES + 1));
          }
        }
        return original.readSync.call(fs, fd, buffer, offset, length, position);
      };
      armed = true;
      if (mode === 'unbounded-reread') {
        const value = await wrapper.run(f.options); assert.equal(value.published, true); assert.equal(f.calls(), 1);
      } else {
        await assert.rejects(wrapper.run(f.options), /execution-input-source_(too_large|changed_during_read)/);
        assert.equal(f.calls(), 0); assert(!fs.existsSync(f.request.resultFile + '.manifest.json'));
        if (mode !== 'overlimit') assert(changed, 'actual descriptor observation exercised ' + mode);
      }
    } finally { Object.assign(fs, original); f.cleanup(); }
  }
  for (const provider of [false, 'unknown']) {
    const f = fixture();
    try {
      let calls = 0;
      const options = { ...f.options, invokeNative: async () => { calls++; throw Error('private host error text'); } };
      if (provider === false) options.invocationOptions = { ...options.invocationOptions,
        assertInvocation: () => { throw Object.assign(Error('private pre-tool diagnostic'), { code: 'fixture-pre-tool-refusal' }); } };
      const value = await wrapper.run(options), saved = JSON.parse(fs.readFileSync(value.outcome_file));
      assert.equal(value.published, false); assert.equal(saved.provider_called, provider);
      assert.equal(value.outcome.provider_called, provider); assert.equal(calls, provider === false ? 0 : 1);
      assert(!fs.readFileSync(value.outcome_file, 'utf8').includes('private host error text'));
    } finally { f.cleanup(); }
  }
  console.log('PASS bounded native inputs: descriptor growth/substitution, downstream rereads, no-inference refusal and sanitized true/false/unknown diagnostics');
}
module.exports = { fixture, main };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
