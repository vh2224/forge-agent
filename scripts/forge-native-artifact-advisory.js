'use strict';
// Narrow semantic disposition for retained, independently reviewed artifacts.
// Imported reports are evidence, never authority. Only live owner/review adapters
// can issue an opaque capability; the original source and flags stay unchanged.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),Module=require('module');
const roots=require('./forge-code-roots'),execution=require('./forge-task-execution');
const side=require('./forge-unit-sidecar'),delivery=require('./forge-delivery');
const records=new WeakMap(),hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const INSPECT=Symbol('read-only-review-input');
const MANIFEST_MAX_BYTES=16*1024*1024;
const MAX_REVIEWED_TESTS=32;
const VITEST_TEST_PATH=/^(?:\.\/)?[A-Za-z0-9_./@-]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const LOCAL_VITEST='node_modules/vitest/vitest.mjs';
const LOCAL_CROSS_ENV='node_modules/cross-env/src/bin/cross-env.js';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const text=x=>typeof x==='string'&&x.trim().length>0;
// Lazy call avoids a module-initialization cycle and shares the exact legacy
// summary/TAP rejection policy with direct-execution advisory bindings.
const generic=line=>require('./forge-native-recovery-delivery').isGlobalEvidenceLine(line);
function vitestAssertion(line) {
  if (!text(line) || /[\r\n\0]/.test(line) || Buffer.byteLength(line)>2048) return null;
  const clean=line.replace(/\x1b\[[0-9;]*m/g,'').trim();
  if(generic(clean))return null;
  const match=/^✓\s+([^>]+?)\s+>\s+(.+?)(?:\s+\d+(?:\.\d+)?(?:ms|s))?$/.exec(clean);
  if(!match)return null;
  const file=match[1].trim().replace(/:\d+:\d+$/,'').replace(/\\/g,'/').replace(/^\.\//,'');
  const name=match[2].trim();
  if(!VITEST_TEST_PATH.test(file)||!name||generic(name))return null;
  return {file,name};
}
function literalProjectPath(value) {
  return value.length>0&&value.split('/').every(part=>/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(part)&&!part.endsWith('.'));
}
function vitestTestPath(command,file) {
  if(typeof command!=='string'||command.length>2048||/[\r\n\0]/.test(command))return false;
  let launch;
  try{launch=require('./forge-verification-process').leadingEnvironment(command,{});}
  catch{return false;}
  if(Object.keys(launch.env).some(key=>!/^VITE_[A-Z0-9_]+$/.test(key)&&key!=='NODE_ENV'))return false;
  const args=launch.command.trim().split(/[ \t]+/);
  const runner=args.slice(0,3).join(' ');
  const nested=args[0]==='node'&&/^(.+)\/node_modules\/cross-env\/src\/bin\/cross-env\.js$/.exec(args[1]||'');
  const project=nested?nested[1]:'';
  if(nested){
    if(!literalProjectPath(project))return false;
    args.splice(0,2);
    const assignments=new Set(Object.keys(launch.env));
    const inherited=assignments.size;
    while(/^(?:VITE_[A-Z0-9_]+|NODE_ENV)=[A-Za-z0-9_.-]+$/.test(args[0]||'')){
      const key=args.shift().split('=')[0];
      if(assignments.has(key))return false;
      assignments.add(key);
    }
    if(assignments.size===inherited||args[0]!=='node'||args[1]!==`${project}/${LOCAL_VITEST}`)return false;
    args.splice(0,2);
  }else if(runner==='npx --no-install vitest'||runner==='npm exec vitest')args.splice(0,3);
  else if(args.slice(0,4).join(' ')==='npm exec -- vitest')args.splice(0,4);
  else if(['npx vitest','node ./node_modules/vitest/vitest.mjs','node node_modules/vitest/vitest.mjs'].includes(args.slice(0,2).join(' ')))args.splice(0,2);
  else return false;
  if(args[0]==='--'){
    if(nested)return false;
    args.shift();
  }
  if(args.shift()!=='run')return false;
  let verbose=false;
  let explicitRoot=false;
  const files=[];
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(arg==='--reporter=verbose'||(arg==='--reporter'&&args[i+1]==='verbose')){
      if(verbose)return false;
      verbose=true;
      if(arg==='--reporter')i++;
    }else if(nested&&arg==='--root'){
      if(explicitRoot||args[++i]!==project)return false;
      explicitRoot=true;
    }else if(VITEST_TEST_PATH.test(arg))files.push(arg.replace(/^\.\//,''));
    else return false;
  }
  if(!verbose||!files.includes(file))return false;
  if(!nested)return {testPath:file,project:null};
  return explicitRoot&&files.every(literalProjectPath)&&new Set(files).size===files.length
    ?{testPath:`${project}/${file}`,project}:false;
}
function nestedVitestRuntime(contract,root,project,read){
  const physical=(relative,directory)=>{
    const file=roots.resolvePath(contract,{root_id:root.id,path:relative}).absolute;
    const stat=fs.lstatSync(file,{bigint:true});
    if((directory?!stat.isDirectory():!stat.isFile()||stat.nlink!==1n)
      ||roots.key(fs.realpathSync.native(file))!==roots.key(file))fail('artifact-advisory-vitest-evidence-required');
    return {path:relative,dev:String(stat.dev),ino:String(stat.ino),born:String(stat.birthtimeNs),
      ...(directory?{}:{sha256:hash(read(file,1048576))})};
  };
  return roots.digest({root:root.identity_sha256,project:physical(project,true),
    launcher:physical(`${project}/${LOCAL_CROSS_ENV}`,false),runner:physical(`${project}/${LOCAL_VITEST}`,false)});
}
// Inspect a deliberately small set of literal test declarations and imports.
// Strings, templates and comments cannot supply API use or a test declaration.
const JS_TOKEN=/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[A-Za-z_$][\w$]*|=>|\S/g;
const IDENTIFIER=/^[A-Za-z_$][\w$]*$/;
const testTokens=source=>(source.match(JS_TOKEN)||[]).filter(token=>!token.startsWith('//')&&!token.startsWith('/*'));
function literal(token) {
  return /^(?:"[^"\\\r\n]*"|'[^'\\\r\n]*')$/.test(token||'')?token.slice(1,-1):null;
}
function matchingBrace(tokens,start) {
  let depth=0;
  for(let i=start;i<tokens.length;i++){
    if(tokens[i]==='{')depth++;
    else if(tokens[i]==='}'&&--depth===0)return i;
  }
  return -1;
}
function namedCase(tokens, name) {
  const cases=[];
  for(let i=0;i<tokens.length-7;i++){
    if(tokens[i-1]==='.'||tokens[i-1]==='function')continue;
    if(!['it','test'].includes(tokens[i])||tokens[i+1]!=='('||literal(tokens[i+2])!==name||tokens[i+3]!==',')continue;
    let offset=i+4;
    if(tokens[offset]==='async')offset++;
    if(tokens.slice(offset,offset+4).join(' ')!=='( ) => {')continue;
    const end=matchingBrace(tokens,offset+3);
    if(end>offset)cases.push({start:i,body:tokens.slice(offset+4,end)});
  }
  return cases;
}
function bindingNames(parts) {
  return parts.filter((token,index)=>IDENTIFIER.test(token)&&token!=='as'&&parts[index+1]!=='as'&&parts[index+1]!==':');
}
function importedBindings(test, artifact, tokens) {
  const resolved=Module.createRequire(test.file);
  const bindsArtifact=specifier=>{
    if(!specifier||!/^\.{1,2}\//.test(specifier))return false;
    try{return roots.key(resolved.resolve(specifier))===roots.key(artifact.file);}
    catch{return false;}
  };
  const bindings=[];
  let depth=0;
  for(let i=0;i<tokens.length;i++){
    const token=tokens[i];
    if(token==='{')depth++;
    else if(token==='}')depth--;
    if(depth!==0)continue;
    if(token==='import'){
      const tail=tokens.slice(i+1,i+33), index=tail.indexOf('from');
      if(index>0&&bindsArtifact(literal(tail[index+1])))bindings.push(...bindingNames(tail.slice(0,index)));
    }else if(token==='const'){
      const tail=tokens.slice(i+1,i+33), end=tail.indexOf('=');
      if(end>0&&tail[end+1]==='require'&&tail[end+2]==='('&&tail[end+4]===')'
        &&bindsArtifact(literal(tail[end+3])))bindings.push(...bindingNames(tail.slice(0,end)));
    }
  }
  return bindings;
}
function shadowsBinding(tokens, name) {
  return tokens.some((token,index)=>{
    if(['const','let','var','function','class'].includes(token)){
      const start=tokens[index+1];
      if(start===name)return true;
      if(start==='{'){
        const end=matchingBrace(tokens,index+1);
        return end>index&&bindingNames(tokens.slice(index+2,end)).includes(name);
      }
    }
    if(token==='=>'&&tokens[index-1]===name)return true;
    if((token==='=>'||token==='{')&&tokens[index-1]===')'){
      let depth=1, start=index-2;
      while(start>=0&&depth){
        if(tokens[start]===')')depth++;
        if(tokens[start]==='(')depth--;
        if(depth)start--;
      }
      return start>=0&&tokens.slice(start+1,index-1).includes(name)
        &&(token==='=>'||tokens[start-1]==='catch'||tokens[start-2]==='function');
    }
    return false;
  });
}
function exercisesBinding(tokens, name, isConstructor) {
  if(shadowsBinding(tokens,name))return false;
  return tokens.some((token,i)=>{
    if(token!==name||tokens[i-1]==='.')return false;
    if(isConstructor)return tokens[i-1]==='new'&&tokens[i+1]==='('
      ||tokens.slice(i-4,i).join(' ')==='Object . create ('
        &&tokens.slice(i+1,i+3).join(' ')==='. prototype';
    return tokens[i+1]==='('||tokens[i+1]==='.'
      &&IDENTIFIER.test(tokens[i+2]||'')&&tokens[i+3]==='(';
  });
}
function reviewedCase(test,artifact,name,constructorName) {
  const tokens=testTokens(test.text), titles=name.split(' > ');
  const cases=titles.flatMap((_,i)=>namedCase(tokens,titles.slice(i).join(' > ')));
  const selected=cases.length===1?cases[0]:null;
  if(!selected||!selected.body.some((token,i)=>
    (token==='expect'&&selected.body[i+1]==='(')||(token==='assert'&&['.','('].includes(selected.body[i+1]))))return false;
  if(constructorName)return roots.key(test.file)===roots.key(artifact.file)&&exercisesBinding(selected.body,constructorName,true);
  return importedBindings(test,artifact,tokens.slice(0,selected.start)).some(binding=>exercisesBinding(selected.body,binding,false));
}
function intentionalNoop(artifact,flags) {
  if(flags.length!==1)return false;
  const line=artifact.text.split(/\r?\n/)[flags[0].line_number-1]||'';
  const noop=/^\s*const\s+([a-zA-Z_$][\w$]*)\s*=\s*\(\s*\)\s*=>\s*\{\s*\};?\s*$/.exec(line);
  if(!noop||!/no_?op/i.test(noop[1]))return false;
  return testTokens(artifact.text).some((token,i,all)=>token===noop[1]&&['return',':','='].includes(all[i-1]));
}
function sameWorkspace(gate, artifact) {
  return gate&&gate.revision===artifact.revision&&roots.digest(gate.workspace)===roots.digest(artifact.workspace)
    &&roots.digest(gate.workspace_projection??null)===roots.digest(artifact.workspace_projection??null);
}
function observedVitestLine(evidence, lines) {
  const expected=vitestAssertion(evidence.stdout_line);
  if(!expected)return undefined;
  const matches=[...new Set(lines)].filter(line=>{
    const observed=vitestAssertion(line);
    return observed?.name===expected.name&&observed.file===expected.file;
  });
  return matches.length===1?matches[0]:undefined;
}
function completeCapturedLines(check) {
  const lines=typeof check?.stdout==='string'?check.stdout.split(/\r?\n/):[];
  // The generic display limit slices bytes inside a line before adding this marker.
  if(lines.at(-1)==='…[truncated]')lines.splice(-2);
  const native=require('./forge-native-recovery-delivery');
  const retained=Array.isArray(check?.observed_stdout_lines)
    ?check.observed_stdout_lines.filter(line=>native.isObservedTestLine(check,line)):[];
  return [...lines,...retained];
}
function create({request,returnedReceiptFile,captureFile,assertAuthority,attestStoppedWriter,attestCapture,attestReview,attestGeneration,
  reviewedTestEvidence=[]}={},mode){
  if([assertAuthority,attestStoppedWriter,attestCapture,attestReview].some(fn=>typeof fn!=='function'))fail('artifact-advisory-live-authority-required');
  if(!Array.isArray(reviewedTestEvidence)||reviewedTestEvidence.length>MAX_REVIEWED_TESTS||reviewedTestEvidence.some(row=>
    !row||Object.keys(row).sort().join(',')!=='command,criterion_id,root_id,stdout_line,test_path'
    ||!Object.values(row).every(value=>text(value)&&value.length<=2048)))fail('artifact-advisory-test-selection-invalid');
  reviewedTestEvidence=structuredClone(reviewedTestEvidence);
  request=structuredClone(request);
  if(request.scope!=='milestone'||request.unitType!=='execute-task'||request.linked_begin_key)fail('artifact-advisory-scope-unsupported');
  const manifestFile=request.resultFile+'.manifest.json';
  for(const file of [manifestFile,captureFile,returnedReceiptFile]){
    for(const root of [request.contextRoot,...request.execution_contract.code_roots.map(row=>row.path)]){
      require('./forge-xllm').validateResultFileTarget(file,root);
    }
  }
  const read=(file,max)=>{
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>max)fail('artifact-advisory-file-invalid');
    const result=require('./forge-autonomy-sources').readBoundedStableFile(file,max,{expectedReal:fs.realpathSync.native(file)});
    if(result.error||result.stat.nlink!==1||result.stat.dev!==stat.dev||result.stat.ino!==stat.ino)fail('artifact-advisory-file-unstable');
    return result.buffer;
  };
  const manifestBytes=read(manifestFile,MANIFEST_MAX_BYTES),manifest=JSON.parse(manifestBytes),receiptBytes=read(returnedReceiptFile,8388608),receipt=JSON.parse(receiptBytes);
  if(roots.digest(manifest.request)!==roots.digest(request)||receipt.kind!=='milestone-native-continuation'||receipt.phase!=='executed'||receipt.result?.status!=='done'
    ||receipt.dispatch_id!==request.dispatchId||receipt.manifest_sha256!==hash(manifestBytes)||receipt.fingerprint!==side.artifactFingerprint(request)
    ||receipt.recovery_identity_sha256!==roots.digest(require('./forge-attempt-recovery').requestIdentity(require('./forge-attempt-recovery').canonicalRequest(request)))
    ||path.resolve(returnedReceiptFile)!==path.resolve(request.resultFile+'.receipt.json.'+hash(receiptBytes)+'.json'))fail('artifact-advisory-returned-binding');
  const captureBytes=read(captureFile,16777216),captured=JSON.parse(captureBytes),capture=captured.capture;
  if(path.resolve(captureFile)!==path.resolve(path.dirname(request.resultFile),'forge-verification-'+hash(captureBytes)+'.json')
    ||captured.kind!=='native-verification-capture'||captured.dispatch_id!==request.dispatchId||captured.manifest_sha256!==hash(manifestBytes)
    ||captured.result_sha256!==hash(JSON.stringify(receipt.result))||capture?.passed!==true)fail('artifact-advisory-capture-binding');
  const watched=new Map(),sourceCache=new Map(),generationChecks=[],vitestChecks=new Map();let sourceBytes=0;
  const source=qualified=>{
    const q=roots.resolvePath(request.execution_contract,qualified,{legacy:request.execution_contract.code_roots.length===1}),root=request.execution_contract.code_roots.find(r=>r.id===q.root_id),file=path.resolve(root.path,q.path);
    if(sourceCache.has(file))return sourceCache.get(file);
    if(roots.key(fs.realpathSync.native(file))!==roots.key(file))fail('artifact-advisory-source-link');
    const bytes=read(file,1048576),sha256=hash(bytes);sourceBytes+=bytes.length;if(watched.size>=32||sourceBytes>8388608)fail('artifact-advisory-source-budget');watched.set(file,sha256);const result={q,file,bytes,text:bytes.toString('utf8'),sha256};sourceCache.set(file,result);return result;
  };
  const loc=side.locations(request),unit=loc.rules[loc.delivery.input].unit,plan=read(request.planFile,1048576);
  const inventory=delivery.inventoryPlan(plan.toString('utf8'),request.planFile,unit),unitKey=delivery.unitKey(unit),dossiers=[];
  for(const item of receipt.result.must_haves_status||[]){
    if(item.kind!=='artifact'||item.status!=='met')continue;
    const criterion_id=unitKey+':artifact:'+item.index,criterion=inventory.criteria.find(c=>c.id===criterion_id);
    if(!criterion)fail('artifact-advisory-criterion-foreign');
    const artifact=source(criterion.artifact_path),envelope=capture.artifacts.find(e=>e.root_id===artifact.q.root_id),row=envelope?.result.rows.find(r=>r.path===roots.qualified(artifact.q));
    if(row?.substantive!==false)continue;
    if(row.exists!==true||!row.flags?.length||row.flags.length>16||(item.evidence||[]).length>32||dossiers.length>=16)fail('artifact-advisory-ineligible');
    const generated=row.flags.length===1&&row.flags[0].level==='substantive'&&row.flags[0].reason==='below_min_lines';
    let generation=null,generatorFile=null,classification='intentional-callback-initializer';
    if(generated){
      const flag=row.flags[0],declared=require('./forge-must-haves').parseMustHaves(plan.toString('utf8')).artifacts[item.index];
      if(typeof attestGeneration!=='function'||!artifact.q.path.endsWith('.md')||!artifact.text.trim()
        ||flag.regex_name!==undefined||flag.actual!==artifact.text.split('\n').length||flag.expected!==declared?.min_lines
        ||!Number.isSafeInteger(flag.expected)||flag.actual>=flag.expected)fail('artifact-advisory-generated-proof-required');
      // This secondary inspection checks other substantive conditions only;
      // the original plan, below-min-lines flag and expected value stay intact.
      const other=require('./forge-verifier').verifyArtifact({truths:[],artifacts:[{...declared,path:artifact.q.path,min_lines:0}],key_links:[]},[],{cwd:request.execution_contract.code_roots.find(r=>r.id===artifact.q.root_id).path});
      if(other.rows?.length!==1||other.rows[0].exists!==true||other.rows[0].substantive!==true)fail('artifact-advisory-generated-other-flags');
      const scope={criterion_id,artifact_path:roots.qualified(artifact.q),artifact_sha256:artifact.sha256};
      const observed=attestGeneration(Object.freeze({...scope}));
      if(!observed||!text(observed.reference)||typeof observed.content!=='string'||Buffer.byteLength(observed.content)>1048576
        ||!Buffer.from(observed.content).equals(artifact.bytes)||!Array.isArray(observed.sources)||observed.sources.length<2||observed.sources.length>8
        ||observed.sources.some(s=>!s||!['generator','input'].includes(s.role)||!s.path)
        ||observed.sources.filter(s=>s.role==='generator').length!==1||!observed.sources.some(s=>s.role==='input'))fail('artifact-advisory-generated-proof-required');
      const observedSources=structuredClone(observed.sources);
      const inputs=observedSources.map(s=>{const actual=source(s.path);if(actual.q.root_id!==artifact.q.root_id)fail('artifact-advisory-generated-root');return{path:roots.qualified(actual.q),role:s.role,sha256:actual.sha256};});
      if(new Set(inputs.map(s=>s.path)).size!==inputs.length||inputs.some(s=>s.path===scope.artifact_path))fail('artifact-advisory-generated-proof-required');
      generatorFile=source(inputs.find(s=>s.role==='generator').path).file;
      if(!/\.[cm]?js$/.test(generatorFile))fail('artifact-advisory-generated-proof-required');
      generation={reference:observed.reference,content_sha256:artifact.sha256,sources:inputs};
      generationChecks.push(()=>{const fresh=attestGeneration(Object.freeze({...scope}));if(!fresh||fresh.reference!==generation.reference
        ||typeof fresh.content!=='string'||!Buffer.from(fresh.content).equals(artifact.bytes)||!Array.isArray(fresh.sources)
        ||roots.digest(fresh.sources)!==roots.digest(observedSources))fail('artifact-advisory-generation-changed');});
    }else if(row.flags.some(f=>f.level!=='substantive'||f.regex_name!=='empty_function_body'||f.reason!==undefined||!Number.isInteger(f.line_number)))fail('artifact-advisory-ineligible');
    const selections=reviewedTestEvidence.filter(candidate=>candidate.criterion_id===criterion_id);
    const lines=artifact.text.split(/\r?\n/);
    if(row.flags.some(flag=>typeof flag.matched_text==='string'&&
      !lines[flag.line_number-1]?.includes(flag.matched_text)))fail('artifact-advisory-source-changed');
    const sharedNoop=!generated&&selections.length>0&&intentionalNoop(artifact,row.flags);
    const fixtureConstructor=!generated&&selections.length>0&&VITEST_TEST_PATH.test(artifact.q.path)&&row.flags.length===1
      ? /^\s*function\s+([A-Z][\w$]*)\s*\(\s*\)\s*\{\s*\}\s*$/.exec(lines[row.flags[0].line_number-1]||'')?.[1] : null;
    if(generated)classification='generated-content-equality';
    else if(sharedNoop)classification='intentional-reused-noop';
    else if(fixtureConstructor)classification='intentional-test-fixture-constructor';
    for(const flag of generated||sharedNoop||fixtureConstructor?[]:row.flags){
      const initial=/^\s*let\s+([A-Za-z_$][\w$]*)\s*=\s*\(\s*\)\s*=>\s*\{\s*\};?\s*$/.exec(lines[flag.line_number-1]||'');
      if(!initial||!new RegExp('(?:^|\\n)[ \\t]*'+initial[1].replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'[ \\t]*=[ \\t]*\\([^\\n]*\\)[ \\t]*=>[ \\t]*\\{\\s*[A-Za-z_$]').test(lines.slice(flag.line_number).join('\n')))fail('artifact-advisory-initializer-required');
    }
    const gate=capture.gate.roots.find(e=>e.root_id===artifact.q.root_id);
    if(!sameWorkspace(gate,envelope))fail('artifact-advisory-capture-stale');
    const candidates=[];
    for(const evidence of sharedNoop||fixtureConstructor?[]:item.evidence||[]){
      const match=/^node ([A-Za-z0-9_./-]+\.[cm]?js)$/.exec(evidence.check||'');
      if(evidence.root_id!==artifact.q.root_id||!match||!text(evidence.stdout_line)||generic(evidence.stdout_line))continue;
      const check=gate.result.checks.find(c=>c.command===evidence.check);
      if(!check||check.exitCode!==0||check.skipped||!require('./forge-native-recovery-delivery').isObservedTestLine(check,evidence.stdout_line))continue;
      const test=source({root_id:artifact.q.root_id,path:match[1]});let imported=false;
      for(const found of test.text.matchAll(/\brequire\(\s*['"](\.[^'"\r\n]+)['"]\s*\)/g)){
        try{if(roots.key(Module.createRequire(test.file).resolve(found[1]))===roots.key(generatorFile||artifact.file))imported=true;}catch{/* unrelated imports are not evidence */}
      }
      if(imported)candidates.push({root_id:artifact.q.root_id,command:evidence.check,stdout_line:evidence.stdout_line,test_path:roots.qualified(test.q),test_sha256:test.sha256});
    }
    for(const evidence of selections){
      const {root_id,command,stdout_line,test_path}=evidence,observed=vitestAssertion(stdout_line);
      const invocation=observed&&vitestTestPath(command,observed.file);
      if(generated||root_id!==artifact.q.root_id||!invocation||invocation.testPath!==test_path){
        fail('artifact-advisory-vitest-evidence-required');
      }
      const seal=manifest.verification_seal;
      const sealedRoot=seal?.roots?.find(root=>root.root_id===root_id);
      const root=request.execution_contract.code_roots.find(root=>root.id===root_id);
      if(!seal?.sha256||capture.verification_policy_sha256!==seal.sha256
        ||gate.verification_policy_sha256!==seal.sha256||envelope.verification_policy_sha256!==seal.sha256
        ||!sealedRoot?.commands?.includes(command)
        ||gate.root_identity_sha256!==envelope.root_identity_sha256
        ||gate.root_identity_sha256!==root?.identity_sha256){
        fail('artifact-advisory-capture-stale');
      }
      const checks=gate.result.checks.filter(check=>check.command===command);
      const stdout=completeCapturedLines(checks[0]);
      if(checks.length!==1||checks[0].exitCode!==0||checks[0].skipped
        ||!stdout.includes(stdout_line)
        ||observedVitestLine(evidence,stdout)!==stdout_line)fail('artifact-advisory-vitest-evidence-required');
      const test=source({root_id,path:test_path});
      if(!reviewedCase(test,artifact,observed.name,fixtureConstructor))fail('artifact-advisory-direct-api-evidence-required');
      let runtime;
      if(invocation.project){
        const key=`${root_id}::${invocation.project}`;
        if(!vitestChecks.has(key)){
          const measure=()=>nestedVitestRuntime(request.execution_contract,root,invocation.project,read);
          try{vitestChecks.set(key,{measure,sha256:measure()});}
          catch{fail('artifact-advisory-vitest-evidence-required');}
        }
        runtime=vitestChecks.get(key).sha256;
      }
      candidates.push({root_id,command,stdout_line,test_path:roots.qualified(test.q),test_sha256:test.sha256,vitest_case:observed.name,
        ...(runtime?{vitest_runtime_sha256:runtime}:{})});
    }
    if(!candidates.length)fail('artifact-advisory-direct-api-evidence-required');
    dossiers.push({criterion_id,artifact_path:roots.qualified(artifact.q),artifact_sha256:artifact.sha256,flags:structuredClone(row.flags),flags_sha256:roots.digest(row.flags),candidate_checks:candidates,
      classification,...(generation?{generation}: {})});
  }
  if(reviewedTestEvidence.some(row=>!dossiers.some(dossier=>dossier.criterion_id===row.criterion_id)))fail('artifact-advisory-test-selection-invalid');
  if(!dossiers.length)fail('artifact-advisory-no-eligible-artifact');
  const challenge={manifest_sha256:hash(manifestBytes),receipt_sha256:hash(receiptBytes),result_sha256:hash(JSON.stringify(receipt.result)),capture_sha256:hash(captureBytes),criteria:dossiers};
  const check=()=>{
    assertAuthority();if(attestStoppedWriter()!==true)fail('artifact-advisory-writer-not-stopped');
    for(const generationCheck of generationChecks)generationCheck();
    for(const {measure,sha256} of vitestChecks.values()){
      let current;
      try{current=measure();}catch{fail('artifact-advisory-source-changed');}
      if(current!==sha256)fail('artifact-advisory-source-changed');
    }
    if(hash(read(manifestFile,MANIFEST_MAX_BYTES))!==challenge.manifest_sha256||hash(read(returnedReceiptFile,8388608))!==challenge.receipt_sha256||hash(read(captureFile,16777216))!==challenge.capture_sha256
      ||hash(read(request.planFile,1048576))!==manifest.plan_sha256||hash(read(request.contextFile,1048576))!==manifest.context_sha256
      ||roots.digest(execution.replayState(request.cwd,request.execution_contract))!==roots.digest(receipt.code_state)
      ||[...watched].some(([file,sha])=>hash(read(file,1048576))!==sha))fail('artifact-advisory-source-changed');
  };
  check();if(attestCapture({file:captureFile,sha256:challenge.capture_sha256,dispatch_id:request.dispatchId})!==true)fail('artifact-advisory-capture-authority-required');
  if(mode===INSPECT)return structuredClone(challenge);
  const review=attestReview(structuredClone(challenge));
  if(!text(review?.reference)||!text(review.reviewer)||!text(review.producer)||review.reviewer===review.producer||review.pending_questions?.length
    ||['manifest_sha256','receipt_sha256','result_sha256','capture_sha256'].some(k=>review[k]!==challenge[k])||!Array.isArray(review.criteria)||review.criteria.length!==dossiers.length)fail('artifact-advisory-independent-review-required');
  for(const dossier of dossiers){
    const matches=review.criteria.filter(c=>c.criterion_id===dossier.criterion_id),row=matches[0];
    if(matches.length!==1||row.artifact_sha256!==dossier.artifact_sha256||row.flags_sha256!==dossier.flags_sha256||row.classification!==dossier.classification||!text(row.rationale)
      ||!Array.isArray(row.checks)||!row.checks.length||row.checks.some(c=>!dossier.candidate_checks.some(x=>roots.digest(x)===roots.digest(c))))fail('artifact-advisory-review-binding');
  }
  check();const evidence={schema_version:1,...challenge,review:structuredClone(review)};
  const capability=Object.freeze({});records.set(capability,{request_digest:roots.digest(request),manifest_digest:roots.digest(manifest),result_digest:roots.digest(receipt.result),check,evidence});return capability;
}
function read(capability,{request,manifest}={}){
  const record=records.get(capability);if(!record||request&&record.request_digest!==roots.digest(request)||manifest&&record.manifest_digest!==roots.digest(manifest))fail('artifact-advisory-capability-required');
  record.check();
  const reviewedVitest=record.evidence.review.criteria.flatMap(criterion=>criterion.checks).filter(evidence=>evidence.vitest_case);
  return {manifest_digest:record.manifest_digest,result_digest:record.result_digest,evidence:structuredClone(record.evidence),check:record.check,
    ...(reviewedVitest.length?{retainReviewedTestLines(rootId,command,lines){
      return reviewedVitest.filter(evidence=>evidence.root_id===rootId&&evidence.command===command)
        .map(evidence=>observedVitestLine(evidence,lines)).filter(Boolean);
    }}:{}),
    bindings(criterion_id,item,match,qualified,envelope,capture){
      record.check();const reviewed=record.evidence.review.criteria.find(c=>c.criterion_id===criterion_id),dossier=record.evidence.criteria.find(c=>c.criterion_id===criterion_id);
      if(!reviewed)return null;
      if(dossier.artifact_path!==roots.qualified(qualified)||roots.digest(match.row.flags)!==dossier.flags_sha256||match.row.exists!==true)fail('artifact-advisory-current-artifact-changed');
      const gate=capture.gate.roots.find(e=>e.root_id===item.root_id);
      if(!sameWorkspace(gate,envelope))fail('artifact-advisory-current-capture-stale');
      const generated=dossier.classification==='generated-content-equality';
      const vitest=reviewed.checks.some(evidence=>evidence.vitest_case);
      const limit=generated?'Original line-count advisory retained; fresh generated-content equality and named generator API assertions independently reviewed. No remote CI or UAT claim.'
        :vitest?'Original empty-body advisory retained. The named Vitest case and its relationship to the artifact were independently reviewed. Evidence is limited to local verification.'
          :'Intentional initializer independently reviewed; named local API assertions only. No remote CI or UAT claim.';
      const disposition={state:'advisory-retained',scope:generated?'independently-reviewed-generated-content':vitest?'independently-reviewed-vitest-behavior':'independently-reviewed-helper-api-tests',flags:structuredClone(dossier.flags),review_reference:record.evidence.review.reference,reviewer:record.evidence.review.reviewer,artifact_sha256:dossier.artifact_sha256,
        ...(generated?{generation:structuredClone(dossier.generation)}:{}),...(vitest?{classification:dossier.classification}:{}),limit};
      const bindings=reviewed.checks.map(evidence=>{
        const index=gate.result.checks.findIndex(c=>c.command===evidence.command),check=gate.result.checks[index];
        const line=evidence.vitest_case
          ?observedVitestLine(evidence,completeCapturedLines(check))
          :evidence.stdout_line;
        if(index<0||check.exitCode!==0||check.skipped||!require('./forge-native-recovery-delivery').isObservedTestLine(check,line)||generic(line))fail('artifact-advisory-current-check-unobserved');
        const evidence_limit=generated?'Named local generator API assertions, fresh-content equality and independent source review; no remote CI or UAT claim.'
          :vitest?'Named Vitest case with independently reviewed artifact behavior. Evidence is limited to local verification.'
            :'Named local assertions plus independent review of their direct-import API relationship; no coverage, remote CI or UAT claim.';
        return {criterion_id,root_id:item.root_id,coverage:'behavioral',source:{kind:'verification',check_index:index},observed_test_lines:[line],evidence_limit,advisory_disposition:structuredClone(disposition)};
      });
      bindings.push({criterion_id,root_id:item.root_id,coverage:'structural',source:{kind:'artifact',row_index:match.index,property:'exists'},advisory_disposition:structuredClone(disposition)});return bindings;
    }};
}
const inspect=options=>create({...options,attestReview:()=>{throw new Error('inspection-does-not-mint');}},INSPECT);
module.exports={create,read,inspect};
