'use strict';

// Standalone execution is a writing contract, not a preparation phase. The
// owner supplies gate decisions; this module does not select work or grant them.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const ids = require('./forge-ids');
const parallel = require('./forge-parallelism');
const roots = require('./forge-code-roots');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function fail(code, offendingPath) { throw Object.assign(new Error(code), { code,
  ...(offendingPath ? { offending_path: offendingPath } : {}) }); }
const autoPlanGate = new AsyncLocalStorage();
// Shared with the milestone adapter: identical canonical/legacy selection,
// conflict, supplied-path and no-link rules. No dependency back to the adapter.
function milestonePlanFile(r) {
  if (!/^(?:M\d+|M-\d{14}-[a-z0-9-]+)$/i.test(r.milestoneId || '')) fail('invalid-milestone');
  if (!/^S\d+$/.test(r.sliceId || '')) fail('invalid-slice');
  if (!/^T\d+(?:\.\d+)?$/.test(r.taskId || '')) fail('invalid-task');
  const root = r.contextRoot || r.cwd;
  const prefix = `.gsd/milestones/${r.milestoneId}/slices/${r.sliceId}/tasks`;
  function target(relative) {
    let current = root;
    for (const part of relative.split('/')) {
      current = path.join(current, part);
      try { if (fs.lstatSync(current).isSymbolicLink()) fail('artifact-link-refused'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return current;
  }
  const canonical = target(`${prefix}/${r.taskId}/${r.taskId}-PLAN.md`);
  const legacy = target(`${prefix}/${r.taskId}-PLAN.md`);
  if (fs.existsSync(canonical) && fs.existsSync(legacy)) fail('legacy-task-plan-conflict');
  const selected = fs.existsSync(canonical) ? canonical : legacy;
  if (!fs.existsSync(selected)) fail('execution-plan-required');
  if (r.planFile && path.resolve(r.planFile) !== path.resolve(selected)) fail('execution-plan-path-mismatch');
  return selected;
}
function autoGateScope(r) {
  if (r.phase !== 'execute' || r.unitType !== 'execute-task') fail('execution-phase-unit-mismatch');
  if (r.scope !== 'milestone') locations(r);
  const owner = fs.realpathSync(r.contextRoot || r.cwd);
  const plan = r.scope === 'milestone' ? milestonePlanFile(r)
    : path.join(owner, '.gsd/tasks', r.taskId, `${r.taskId}-PLAN.md`);
  physical(owner, plan);
  if (!r.planFile || roots.key(fs.realpathSync(r.planFile)) !== roots.key(fs.realpathSync(plan))) fail('execution-plan-path-mismatch');
  physical(owner, r.planFile);
  const reference = r.gates?.authorizationReference;
  if (typeof reference !== 'string' || !reference.trim() || !r.workflowId || !r.dispatchId || !r.route?.host_runtime) fail('execution-auto-gate-binding-required');
  const contract = r.execution_contract
    ? roots.validateContract(r.execution_contract, { owner, revalidate: true }) : roots.singleContract(owner, r.cwd);
  return Object.freeze({ scope: r.scope, phase: r.phase, unitType: r.unitType,
    milestoneId: r.milestoneId || null, sliceId: r.sliceId || null,
    taskId: r.taskId, workflowId: r.workflowId, dispatchId: r.dispatchId,
    host: r.route.host_runtime, owner, codeDir: fs.realpathSync(r.cwd),
    planFile: fs.realpathSync(plan), planSha256: hash(read(plan)),
    executionContractSha256: roots.digest(contract), reference });
}
function autoGateAllowed(r) {
  const live = autoPlanGate.getStore();
  if (!live?.active || r.gates?.plan !== 'skipped' || r.gates?.planSkipReason !== 'auto-defer') return false;
  const scope = autoGateScope(r);
  if (JSON.stringify(scope) !== JSON.stringify(live.scope)) fail('execution-auto-gate-binding-mismatch');
  const observed = live.attest(scope);
  if (observed?.authorized !== true || observed.mode !== 'auto' || observed.reference !== scope.reference) fail('execution-auto-gate-not-attested');
  return true;
}
// Host-only seam: imported JSON cannot supply this live callback or its async
// scope. The host attests an observed authorization, never a prompt assertion.
// A new invocation/restart must re-attest; no human approval marker is written.
async function withAutoPlanGate(request, attest, action) {
  if (typeof attest !== 'function' || typeof action !== 'function') fail('execution-auto-gate-host-required');
  const live = { scope: autoGateScope(request), attest, active: true };
  return autoPlanGate.run(live, async () => {
    try {
      if (!autoGateAllowed(request)) fail('execution-auto-gate-required');
      return await action();
    } finally { live.active = false; }
  });
}
// Explicit host adapter for requests the host creates later (recovery successors).
// The handle is opaque and process-local: it holds no scope or approval, only the
// host's live attestation callback, which every run calls again for the exact
// current scope. Serialized copies, look-alikes and other module instances fail.
const autoGateAdapters = new WeakMap();
function createAutoPlanGateAdapter(attest) {
  if (typeof attest !== 'function') fail('execution-auto-gate-host-required');
  const adapter = Object.freeze({});
  autoGateAdapters.set(adapter, attest);
  return adapter;
}
function adapterAttest(adapter) {
  const attest = adapter !== null && typeof adapter === 'object' ? autoGateAdapters.get(adapter) : undefined;
  if (typeof attest !== 'function') fail('execution-auto-gate-adapter-required');
  return attest;
}
async function withAutoPlanGateAdapter(adapter, request, action) {
  return withAutoPlanGate(request, adapterAttest(adapter), action);
}
// Same storage, scope, matcher and live attestation for synchronous guards; the
// fresh scope closes in finally and the surrounding scope is restored. A thenable
// would outlive the scope, so it is refused after the scope is already inactive.
function withAutoPlanGateAdapterSync(adapter, request, action) {
  const attest = adapterAttest(adapter);
  if (typeof action !== 'function') fail('execution-auto-gate-host-required');
  const live = { scope: autoGateScope(request), attest, active: true };
  return autoPlanGate.run(live, () => {
    let value;
    try {
      if (!autoGateAllowed(request)) fail('execution-auto-gate-required');
      value = action();
    } finally { live.active = false; }
    if (value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') {
      Promise.resolve(value).catch(() => { /* the refusal below is the outcome */ });
      fail('execution-auto-gate-sync-required');
    }
    return value;
  });
}

function locations(r) {
  if (r.scope !== 'standalone-task' || r.phase !== 'execute' || r.unitType !== 'execute-task') fail('execution-phase-unit-mismatch');
  if (r.milestoneId !== undefined || r.sliceId !== undefined) fail('standalone-task-scope-invalid');
  if (!ids.isValid(r.taskId) || ids.entityKind(r.taskId) !== 'task') fail('invalid-task');
  const task = `.gsd/tasks/${r.taskId}`, prefix = `${task}/${r.taskId}`;
  const unit = { type: 'task', id: r.taskId };
  const delivery = { input: `${prefix}-DELIVERY-INPUT.json`, output: `${prefix}-DELIVERY.json`,
    verification: `${prefix}-VERIFY-ENVELOPE.json`, artifact: `${prefix}-ARTIFACT-ENVELOPE.json` };
  const required = [`${prefix}-SUMMARY.md`, delivery.input, delivery.output];
  const rootSources = (r.execution_contract?.code_roots || []).flatMap(root => {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(root.id)) fail('root-id-invalid');
    return ['verification', 'artifact'].map(kind => ({ path: `${prefix}-${kind.toUpperCase()}-${root.id}-ENVELOPE.json`, kind, root_id: root.id }));
  });
  delivery.rootSources = rootSources;
  return { task, milestone: null, slice: null, execution: true, delivery, required,
    allowed: [...required, delivery.verification, delivery.artifact, ...rootSources.map(row => row.path)], rules: {
      [delivery.input]: { kind: 'input', unit }, [delivery.output]: { kind: 'delivery', unit },
      [delivery.verification]: { kind: 'verification', unit }, [delivery.artifact]: { kind: 'artifact', unit },
      ...Object.fromEntries(rootSources.map(row => [row.path, { kind: row.kind, unit }])),
    } };
}
function relative(root, file) {
  const rel = path.relative(root, file).replace(/\\/g, '/');
  if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) fail('execution-path-outside-scope');
  return rel;
}
function physical(root, file) {
  const rel = relative(root, path.resolve(file));
  let current = root;
  for (const part of rel.split('/')) {
    current = path.join(current, part);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('execution-path-link');
  }
  return file;
}
function read(file) { return fs.readFileSync(file, 'utf8'); }
function prepare(r, root, cwd) {
  const member = r.memberHandle ? require('./forge-execution-batch').resolveMemberExecution(r.memberHandle, r) : null;
  if (!member && (r.batch_id || r.claim?.batch_roots)) fail('execution-member-handle-required');
  const memberPlan = member ? milestonePlanFile(r) : null;
  const loc = member ? { task: relative(root, path.dirname(memberPlan)) } : locations(r);
  if (r.writableRoots?.length && !r.execution_contract) fail('standalone-execution-multiple-code-roots');
  const contract = member ? member.execution_contract : r.execution_contract
    ? roots.validateContract(r.execution_contract, { owner: root }) : roots.singleContract(root, cwd);
  const primary = contract.code_roots.find(entry => entry.id === contract.primary_root_id);
  if (roots.key(fs.realpathSync.native(cwd)) !== roots.key(primary.path)) fail('execution-primary-root-mismatch');
  const extras = contract.code_roots.filter(entry => entry.id !== contract.primary_root_id).map(entry => entry.path);
  if (r.writableRoots?.some(p => !extras.some(e => roots.key(e) === roots.key(fs.realpathSync.native(p))))) fail('execution-extra-root-undeclared');
  const planFile = memberPlan || path.join(root, loc.task, `${r.taskId}-PLAN.md`);
  physical(root, planFile);
  if (!r.planFile) fail('execution-plan-path-mismatch');
  const suppliedPlan = path.resolve(r.planFile);
  // Canonicalize only the owner prefix; physical() rejects links inside it.
  const suppliedOwner = path.resolve(path.dirname(suppliedPlan), '../../..');
  if (member ? roots.key(suppliedPlan) !== roots.key(memberPlan)
    : roots.key(path.join(suppliedOwner, loc.task, r.taskId + '-PLAN.md')) !== roots.key(suppliedPlan)
      || roots.key(fs.realpathSync.native(suppliedOwner)) !== roots.key(fs.realpathSync.native(root))) fail('execution-plan-path-mismatch');
  const plan = read(planFile);
  // Preserve the existing plan gate's off/skip policy, but require the caller to
  // carry that actual decision. An approved marker never causes a new question.
  const gateFile = path.join(root, loc.task, `${r.taskId}-PLAN-GATE.md`);
  physical(root, gateFile);
  const gate = fs.existsSync(gateFile) ? read(gateFile) : '';
  if (!/^status:\s*approved\s*$/m.test(gate)
      && !(r.gates?.plan === 'skipped' && r.gates?.planSkipReason === 'interactive-off')
      && !autoGateAllowed(r)) fail('execution-plan-gate-required');
  const approvedHash = gate.match(/^plan_sha256:\s*([a-f0-9]{64})\s*$/m)?.[1];
  if (approvedHash && approvedHash !== hash(plan)) fail('execution-plan-gate-stale');
  if (r.gates?.claim !== 'proceed' || !['passed', 'not-applicable'].includes(r.gates?.security)) fail('execution-gates-required');
  if (!r.constraints || typeof r.constraints.auto_commit !== 'boolean' || r.constraints.deploy !== false) fail('execution-constraints-required');
  const validated = member ? member.runtime_view.checked_runtime_plan : roots.validatePlan(plan, contract);
  const claims = validated.writes;
  if (r.execution_contract) {
    const claim = r.claim;
    if (!claim || claim.schema_version !== 2 || claim.released || !claim.generation) fail('execution-held-claim-required');
    const held = r.runId && require('./forge-runs').get(root, r.runId);
    if (!held || held.active !== true || held.write_claim?.generation !== claim.generation || held.write_claim.released
        || roots.digest(held.write_claim) !== roots.digest(claim)) fail('execution-claim-generation-stale');
    roots.claimGroups(claim);
    if (!member && held.batch_locator) fail('execution-member-handle-required');
    if (!member && !require('./forge-write-claim').ordinaryRetainedProjection(held,contract)) fail('execution-member-handle-required');
    if (!member && (roots.digest(claim.execution_contract) !== roots.digest(contract)
        || claims.some(p => !claim.paths.some(c => roots.covers(c, p))))
        && !require('./forge-write-claim').coversRetainedExecution(held, contract, claims)) fail('execution-held-claim-mismatch');
    const capability = require('./forge-transport-capabilities').executionCapability(r.route, contract, { nativeInvocation: r.nativeInvocation });
    if (!capability.supported) fail(capability.reason_code);
    if (r.plan_contract && (r.plan_contract.plan_sha256 !== (member ? member.runtime_view.canonical_plan_sha256 : validated.plan_sha256)
        || r.plan_contract.contract_sha256 !== validated.contract_sha256
        || r.plan_contract.capabilities_sha256 !== roots.digest(capability))) fail('execution-preflight-stale');
  }
  const procedure = require('./forge-procedure-context').loadProcedureContext({ cwd,
    phase: member ? 'execute-task' : 'execute-loose-task', forgeHome: process.env.FORGE_HOME || path.resolve(__dirname, '..') });
  const { content: procedureText, ...procedure_context } = procedure;
  const context = [];
  const inputs = { [planFile]: hash(plan), ...(gate ? { [gateFile]: hash(gate) } : {}) };
  for (const suffix of ['BRAINSTORM', 'CONTEXT', 'RESEARCH']) {
    const file = physical(root, path.join(root, loc.task, `${r.taskId}-${suffix}.md`));
    if (fs.existsSync(file)) { const text = read(file); inputs[file] = hash(text); context.push(`## ${suffix}\n${text}`); }
  }
  if (r.contextFile) {
    const file = physical(path.join(root, loc.task), path.resolve(r.contextFile));
    const text = read(file); inputs[file] = hash(text);
    context.push(require('./forge-prompt').separateProcedurePrompt(text, procedure, r.procedure_context));
  }
  const securityFile = path.join(root, loc.task, `${r.taskId}-SECURITY.md`);
  if (r.securityFile && path.resolve(r.securityFile) !== securityFile) fail('execution-security-path-mismatch');
  physical(root, securityFile);
  const securityText = fs.existsSync(securityFile) ? read(securityFile) : '';
  if (r.gates.security === 'passed' && !securityText.trim()) fail('execution-security-required');
  if (securityText) inputs[securityFile] = hash(securityText);
  const prefs = require('./forge-prefs').readPrefs(root);
  if (!prefs.ok) fail('execution-prefs-invalid');
  const standardsTokens = prefs.prefs?.token_budget?.coding_standards ?? 3000;
  if (!Number.isFinite(standardsTokens) || standardsTokens < 0) fail('execution-budget-invalid');
  const standardsFile = physical(root, path.join(root, '.gsd/CODING-STANDARDS.md'));
  if (fs.existsSync(standardsFile)) {
    const text = read(standardsFile); inputs[standardsFile] = hash(text);
    context.push(require('./forge-prompt')._private.truncateChars(text, Math.floor(standardsTokens * 4), { source: standardsFile }));
    context.push(`Full coding standards: ${standardsFile}`);
  }
  context.unshift(`CODE_DIR: ${cwd}\nARTIFACT_OWNER: ${root}\nExecution contract: ${JSON.stringify(contract)}\nClaimed paths (only writes allowed): ${JSON.stringify(claims)}`);
  if (member) context.unshift('Batch member execution: the operational roots above are exclusive to this member. Canonical plan root paths describe the integration origin; all product writes use the validated member runtime view.');
  if (r.prompt) require('./forge-prompt').composeProcedurePrompt(r.prompt, procedure, r.procedure_context);
  const snapshotApi = require('./forge-surgical-reset');
  const ordered = [primary, ...contract.code_roots.filter(entry => entry.id !== primary.id)];
  const snapshots = (ordered.length > 1 ? snapshotApi.captureMultiAttemptSnapshot(ordered.map(entry => entry.path), { attemptId: r.dispatchId })
    : [snapshotApi.captureAttemptSnapshot(cwd, { attemptId: r.dispatchId })]).map((snapshot, i) => ({ ...snapshot, root_id: ordered[i].id }));
  const prepared = { claims, execution_contract: contract, writableRoots: extras, snapshots, inputs, contextText: context.join('\n\n'), securityText,
    procedureText, procedure_context,
    budgets: { coding_standards: standardsTokens }, plan_hash: hash(plan), ...(member ? { runtime_view: member.runtime_view } : {}) };
  if (member) Object.defineProperties(prepared, { memberHandle: { value: r.memberHandle }, memberRequest: { value: r } });
  return prepared;
}

// Content census of the owner's control tree, including ignored files. Memory
// is bounded by the entry limit and one shared read buffer, not archive sizes.
// Event streams are protected too; only the trusted broker may prove appends.
// No provider output or
// source content is stored here. Symlink coverage is refused, never assumed.
// Closed FS acceleration. The API stays synchronous; no authority/owner
// callback runs while the private child reads. No content is cached.
const PROTECTED_FS_PINS={helper:'442870db20f7b4c3c6af617b27f4a7f2fd2696568c9ee05cee9ae6751d735bed',reader:'bbe5d922a98228c82397c1e87b24360ccb6bb17011d4ff48f7bcbbba9e1edd6c'};
function protectedFsCode(file,expected){let at=path.parse(path.resolve(file)).root;for(const part of path.resolve(file).slice(at.length).split(path.sep)){at=path.join(at,part);if(fs.lstatSync(at).isSymbolicLink())fail('execution-protected-helper-source');}const before=fs.lstatSync(file,{bigint:true});if(!before.isFile()||before.nlink!==1n||before.size>65536n)fail('execution-protected-helper-source');const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));try{const opened=fs.fstatSync(fd,{bigint:true});for(const k of ['dev','ino','mode','birthtimeNs','size','mtimeNs','ctimeNs','nlink'])if(before[k]!==opened[k])fail('execution-protected-helper-source');const bytes=fs.readFileSync(fd),after=fs.lstatSync(file,{bigint:true});for(const k of ['dev','ino','mode','birthtimeNs','size','mtimeNs','ctimeNs','nlink'])if(before[k]!==after[k])fail('execution-protected-helper-source');if(hash(bytes)!==expected)fail('execution-protected-helper-source');}finally{fs.closeSync(fd);}}
function protectedFsLarge(root){let count=0;function visit(file){let stat;try{stat=fs.lstatSync(file);}catch(e){if(['ENOENT','ENOTDIR'].includes(e.code))fail('execution-protected-snapshot-unstable');throw e;}if(stat.isSymbolicLink())fail('execution-path-link');if(!stat.isDirectory()&&!stat.isFile())fail('execution-protected-file-type');if(++count>=1024)return true;if(stat.isDirectory())for(const name of fs.readdirSync(file).sort())if(visit(path.join(file,name)))return true;return false;}const gsd=path.join(root,'.gsd');try{fs.lstatSync(gsd);}catch(e){if(e.code==='ENOENT')return false;throw e;}return visit(gsd);}
function protectedFsReply(bytes,request,status){if(!Buffer.isBuffer(bytes)||bytes.length>9*1024*1024)fail('execution-protected-helper-output-bound');const text=bytes.toString('utf8');if(!Buffer.from(text).equals(bytes)||!text.endsWith('\n'))fail('execution-protected-helper-envelope');const lines=text.slice(0,-1).split('\n');if(!lines.length||lines.length>4097)fail('execution-protected-helper-envelope');let result,progressBytes=0;
 const exact=(value,keys)=>{if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).sort().join(',')!==keys.slice().sort().join(','))fail('execution-protected-helper-envelope');};
 for(const line of lines){let value;try{value=JSON.parse(line);}catch(_){fail('execution-protected-helper-envelope');}if(result)fail('execution-protected-helper-envelope');if(value?.kind==='forge-protected-fs-progress-v1'){exact(value,['kind','nonce','phase']);if(value.nonce!==request.nonce||!['starting','first','second'].includes(value.phase)||Buffer.byteLength(line)>256||(progressBytes+=Buffer.byteLength(line)+1)>1024*1024)fail('execution-protected-helper-envelope');continue;}
  if(Buffer.byteLength(line)+1>8*1024*1024)fail('execution-protected-helper-output-bound');const fields=['schema_version','kind','nonce','root','helper_sha256','reader_sha256','status'];exact(value,[...fields,...(value.status==='ok'?['entries']:value.status==='unavailable'?['reason']:value.status==='error'?['code']:[])]);if(value.schema_version!==1||value.kind!=='forge-protected-fs-result-v1'||value.nonce!==request.nonce||value.root!==request.root||value.helper_sha256!==request.helper_sha256||value.reader_sha256!==request.reader_sha256)fail('execution-protected-helper-envelope');result=value;
 }
 if(!result)fail('execution-protected-helper-envelope');if(result.status==='error'){if(status!==2||typeof result.code!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(result.code))fail('execution-protected-helper-envelope');fail(result.code);}if(status!==0)fail('execution-protected-helper-exit');if(result.status==='unavailable'){if(!['worker-threads-unavailable','output-transport-bound'].includes(result.reason))fail('execution-protected-helper-envelope');return null;}
 if(result.status!=='ok'||!Array.isArray(result.entries)||result.entries.length>32768)fail('execution-protected-helper-envelope');const map={},seen=new Set();for(const row of result.entries){if(!Array.isArray(row)||row.length!==2||typeof row[0]!=='string'||!row[0].startsWith('.gsd/')||row[0].includes('\0')||seen.has(row[0])||typeof row[1]!=='string'||(row[1]!=='directory'&&!/^[a-f0-9]{64}$/.test(row[1]))||(row[0].endsWith('/')!==(row[1]==='directory')))fail('execution-protected-helper-envelope');const parts=row[0].split('/');if((row[1]==='directory'?parts.slice(0,-1):parts).some(p=>!p||p==='.'||p==='..'))fail('execution-protected-helper-envelope');seen.add(row[0]);map[row[0]]=row[1];}if(result.entries.length&&map['.gsd/']!=='directory')fail('execution-protected-helper-envelope');return map;
}
function protectedFsEligible(){return process.release?.name==='node'&&!process.versions.electron&&process.permission===undefined&&process.execArgv.length===0&&!Object.hasOwn(process.env,'NODE_OPTIONS')&&!Object.hasOwn(process.env,'NODE_PATH');}
function protectedSnapshot(root){
 // A Node permission/policy context is not recreated by a new interpreter.
 // Keep its original serial API rather than bypassing that host boundary.
 if(!protectedFsEligible()||!protectedFsLarge(root))return protectedSnapshotSerial(root);
 const helper=path.join(__dirname,'forge-protected-snapshot-fs.js'),reader=path.join(__dirname,'forge-protected-snapshot-reader.js'),request={schema_version:1,kind:'forge-protected-fs-request-v1',nonce:crypto.randomBytes(32).toString('hex'),root:path.resolve(root),helper_sha256:PROTECTED_FS_PINS.helper,reader_sha256:PROTECTED_FS_PINS.reader},input=Buffer.from(JSON.stringify(request));if(input.length>16384)return protectedSnapshotSerial(root);protectedFsCode(helper,PROTECTED_FS_PINS.helper);protectedFsCode(reader,PROTECTED_FS_PINS.reader);
 const env={};for(const k of ['SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP'])if(typeof process.env[k]==='string')env[k]=process.env[k];const reply=require('child_process').spawnSync(process.execPath,[helper],{input,env,stdio:['pipe','pipe','pipe'],windowsHide:true,maxBuffer:9*1024*1024});protectedFsCode(helper,PROTECTED_FS_PINS.helper);protectedFsCode(reader,PROTECTED_FS_PINS.reader);
 if(reply.error){if(reply.error.code==='ENOSYS'&&!reply.pid)return protectedSnapshotSerial(root);fail('execution-protected-helper-spawn');}if(reply.signal||!Buffer.isBuffer(reply.stderr)||reply.stderr.length)fail('execution-protected-helper-exit');const result=protectedFsReply(reply.stdout,request,reply.status);return result===null?protectedSnapshotSerial(root):result;
}

function protectedSnapshotSerial(root) {
  const result = {}, observed = [], buffer = Buffer.allocUnsafe(64 * 1024);
  let entries = 0;
  function statAt(file) {
    try { return fs.lstatSync(file, { bigint: true }); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) fail('execution-protected-snapshot-unstable');
      throw error;
    }
  }
  function checkType(stat) {
    if (stat.isSymbolicLink()) fail('execution-path-link');
    if (!stat.isFile() && !stat.isDirectory()) fail('execution-protected-file-type');
  }
  function sameStat(before, after) {
    const fields = ['dev', 'ino', 'mode', 'birthtimeNs'];
    if (before.isFile()) fields.push('size', 'mtimeNs', 'ctimeNs', 'nlink');
    if (fields.some(key => before[key] !== after[key])) fail('execution-protected-snapshot-unstable');
  }
  function visit(file, rel, initial) {
    if (++entries > 32768) fail('execution-protected-snapshot-limit');
    const stat = initial || statAt(file);
    checkType(stat);
    if (stat.isDirectory()) {
      result[`${rel}/`] = 'directory';
      const names = fs.readdirSync(file).sort();
      observed.push({ file, rel, stat, names });
      for (const name of names) visit(path.join(file, name), `${rel}/${name}`);
      return;
    }
    observed.push({ file, rel, stat });
    result[rel] = fileDigest(file, stat);
  }
  function fileDigest(file, stat) {
    const digest = crypto.createHash('sha256');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      sameStat(stat, fs.fstatSync(fd, { bigint: true }));
      // Stop at the observed size even if another process keeps appending.
      let remaining = stat.size;
      while (remaining > 0n) {
        const length = Number(remaining < BigInt(buffer.length) ? remaining : BigInt(buffer.length));
        const count = fs.readSync(fd, buffer, 0, length, null);
        if (!count) fail('execution-protected-snapshot-unstable');
        digest.update(buffer.subarray(0, count));
        remaining -= BigInt(count);
      }
      sameStat(stat, fs.fstatSync(fd, { bigint: true }));
      sameStat(stat, statAt(file));
      return digest.digest('hex');
    } finally { fs.closeSync(fd); }
  }
  const gsd = path.join(root, '.gsd');
  let initial;
  try { initial = fs.lstatSync(gsd, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return result; throw error; }
  visit(gsd, '.gsd', initial);
  // Recheck earlier files and directories: a late read must not hide a change
  // behind the traversal. Compare directory identities and the complete name
  // set, including event creation/removal, as well as every file's bytes.
  for (const { file, rel, stat, names } of observed) {
    const current = statAt(file);
    checkType(current);
    sameStat(stat, current);
    if (names) {
      const currentNames = fs.readdirSync(file).sort();
      if (JSON.stringify(names) !== JSON.stringify(currentNames)) {
        fail('execution-protected-snapshot-unstable');
      }
    } else if (fileDigest(file, current) !== result[rel]) fail('execution-protected-snapshot-unstable');
  }
  return result;
}
function assertProtected(root, before) {
  const activity = require('./forge-protected-owner-activity');
  if (activity.assertNativeProtectedOwner(root, before)) return;
  const expected = activity.expectedProtectedOwner(root, before);
  const current = protectedSnapshot(root);
  if (roots.digest(Object.entries(current).sort()) === roots.digest(Object.entries(expected).sort())) return;
  // Same code and message always. Only a live managed-surfaces-v1 context adds
  // a sanitized, named diagnostic; without one the throw is exactly the legacy one.
  let managed = null;
  try { managed = require('./forge-managed-attribution').describeMismatch(root, expected, current, before); } catch { managed = null; }
  if (!managed) fail('execution-protected-metadata');
  try { fail('execution-protected-metadata'); } catch (error) { error.managed_surfaces = managed; throw error; }
}
function verifyResultAgainst(cwd, prepared, result, observeSnapshot) {
  if (prepared.runtime_view) {
    const member = require('./forge-execution-batch').resolveMemberExecution(prepared.memberHandle, prepared.memberRequest);
    if (member.runtime_view.runtime_view_sha256 !== prepared.runtime_view.runtime_view_sha256
        || roots.digest(member.execution_contract) !== roots.digest(prepared.execution_contract)
        || roots.digest(member.claims) !== roots.digest(prepared.claims)) fail('execution-member-view-stale');
  }
  const files = {};
  roots.validateContract(prepared.execution_contract, { revalidate: true });
  for (const entry of result.files_changed || []) {
    const multiple = prepared.execution_contract.code_roots.length > 1;
    if (multiple && (typeof entry === 'string' ? !entry.includes('::') : !entry.root_id)) fail('execution-result-root-required');
    const resolved = roots.resolvePath(prepared.execution_contract, typeof entry === 'string' ? entry
      : { root_id: entry.root_id || prepared.execution_contract.primary_root_id, path: entry.path }, { legacy: !multiple });
    if (!prepared.claims.some(claim => roots.covers(claim, resolved))
        || prepared.continuation_paths && !prepared.continuation_paths.includes(roots.qualified(resolved))) fail('execution-outside-claim', roots.wire(resolved));
    files[roots.qualified(resolved)] = fs.existsSync(resolved.absolute) ? hash(fs.readFileSync(resolved.absolute)) : null;
  }
  // Independently inspect every checkout; a caller's files_changed is never the
  // authoritative census, including deletion, rename and omitted new files.
  for (const snapshot of prepared.snapshots) {
    const now = observeSnapshot(snapshot);
    if (now.start_sha !== snapshot.start_sha || now.vcs !== snapshot.vcs) fail('execution-baseline-changed');
    const before = new Map(snapshot.pre_dirty.map(p => [p.path, p.hash]));
    const after = new Map(now.pre_dirty.map(p => [p.path, p.hash]));
    for (const rel of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(rel) === after.get(rel)) continue;
      // An empty unversioned directory's sentinel can appear/disappear when its
      // first/last leaf changes. Ignore only a proved surviving container whose
      // prior directory identity is present; never file/directory replacement.
      const container = path.resolve(snapshot.code_dir, rel);
      if ((before.get(rel) === 'dir' && !after.has(rel)
          || after.get(rel) === 'dir' && !before.has(rel) && [...before.keys()].some(p => p.startsWith(rel + '/')))
          && fs.existsSync(container) && fs.lstatSync(container).isDirectory() && !fs.lstatSync(container).isSymbolicLink()) continue;
      const resolved = roots.resolvePath(prepared.execution_contract, { root_id: snapshot.root_id, path: rel });
      if (!prepared.claims.some(claim => roots.covers(claim, resolved))
          || prepared.continuation_paths && !prepared.continuation_paths.includes(roots.qualified(resolved))) fail('execution-outside-claim', roots.wire(resolved));
      const q = roots.qualified(resolved);
      const observed = fs.existsSync(resolved.absolute) ? hash(fs.readFileSync(resolved.absolute)) : null;
      if (!(q in files)) fail('execution-result-omitted-delta', roots.wire(resolved));
      if (files[q] !== observed) fail('execution-result-raced');
    }
  }
  return files;
}
function verifyResult(cwd, prepared, result) {
  return verifyResultAgainst(cwd, prepared, result,
    snapshot => require('./forge-surgical-reset').captureAttemptSnapshot(snapshot.code_dir));
}

// The native pause inspector first binds the executed receipt and independently
// proves that its claimed bytes are still current. Check worker attribution
// against the returned census, not against owner changes made after join.
function verifyRetainedPartialResult(cwd, prepared, result, returned) {
  if (prepared.snapshots.length !== 1 || returned.vcs !== 'svn'
      || returned.root_id !== prepared.snapshots[0].root_id) fail('execution-retained-partial-root');
  return verifyResultAgainst(cwd, prepared, result, () => returned);
}
function assertReplay(r, record) {
  if (r.memberHandle) {
    const member = require('./forge-execution-batch').resolveMemberExecution(r.memberHandle, r);
    if (!record.execution.runtime_view || member.runtime_view.runtime_view_sha256 !== record.execution.runtime_view.runtime_view_sha256
        || roots.digest(member.execution_contract) !== roots.digest(record.execution.execution_contract)) fail('execution-member-view-stale');
  } else if (record.execution.runtime_view || r.batch_id || r.claim?.batch_roots) fail('execution-member-handle-required');
  if (r.execution_contract) {
    const held = r.runId && require('./forge-runs').get(r.contextRoot || r.cwd, r.runId);
    if (!held || !held.active || !r.claim?.generation || held.write_claim?.released
        || roots.digest(held.write_claim) !== roots.digest(r.claim)) fail('execution-claim-generation-stale');
    roots.claimGroups(held.write_claim);
    if (!r.memberHandle && held.batch_locator) fail('execution-member-handle-required');
  }
  for (const [file, expected] of Object.entries(record.execution.inputs)) {
    if (!fs.existsSync(file) || hash(fs.readFileSync(file)) !== expected) fail('execution-input-changed');
  }
  for (const [rel, expected] of Object.entries(record.execution.verified_files)) {
    const contract = record.execution.execution_contract;
    if (contract) roots.validateContract(contract, { revalidate: true });
    const file = contract ? roots.resolvePath(contract, rel).absolute : physical(fs.realpathSync.native(r.cwd), path.resolve(r.cwd, rel));
    const current = fs.existsSync(file) ? hash(fs.readFileSync(file)) : null;
    if (current !== expected) fail('execution-replay-code-changed');
  }
  if (JSON.stringify(replayState(r.cwd, record.execution.execution_contract)) !== JSON.stringify(record.execution.code_state)) fail('execution-replay-baseline-changed');
}
function svnCodeEvidence(root, snapshot, entries = snapshot.entries) {
  if (snapshot.coverage?.scope !== 'all-local-descendants' || !snapshot.baseline?.fingerprint)
    fail('execution-svn-evidence-unavailable');
  // The owner journal and lease can advance after execution. Their separate
  // protected-metadata proof covers unversioned .gsd paths. Keep all tracked
  // entries in the source census, including their SVN property evidence.
  const metadata = /^\.gsd(?:\/|$)/;
  const trackedMetadata = new Set(snapshot.baseline.inventory.filter(row => metadata.test(roots.key(row.path))).map(row => roots.key(row.path)));
  const codeEntries = entries.filter(row => !metadata.test(roots.key(row.path)) || trackedMetadata.has(roots.key(row.path)));
  return { root_id: root.id, root_identity_sha256: root.identity_sha256,
    entries_sha256: roots.digest(codeEntries), baseline_sha256: snapshot.baseline.fingerprint };
}
function replayState(cwd, contract, { onSvnEvidence } = {}) {
  const project = state => ({ start_sha: state.start_sha, pre_dirty: state.pre_dirty, vcs: state.vcs });
  const capture = require('./forge-surgical-reset').captureAttemptSnapshot;
  if (!contract) return project(capture(cwd));
  roots.validateContract(contract, { revalidate: true });
  return contract.code_roots.map(root => {
    const state = capture(root.path);
    if (onSvnEvidence && state.vcs === 'svn') onSvnEvidence(svnCodeEvidence(root, state.svn_state));
    return { root_id: root.id, identity_sha256: root.identity_sha256, ...project(state) };
  });
}
module.exports = { locations, prepare, protectedSnapshot, assertProtected, verifyResult, verifyRetainedPartialResult, assertReplay, replayState, withAutoPlanGate,
  createAutoPlanGateAdapter, withAutoPlanGateAdapter, withAutoPlanGateAdapterSync, autoGateAllowed, milestonePlanFile, svnCodeEvidence };
