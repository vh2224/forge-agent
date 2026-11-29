#!/usr/bin/env node
'use strict';
// Only the external Claude process/account are simulated. Resolver, CLI adapter,
// VCS safety, delivery validation, publication and replay run production code.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process'), crypto = require('crypto');
const { createFixtureHarness } = require('./fixtures/issues-434-436/execution-fixtures.cjs');
const harness = createFixtureHarness();
const { root, base, fixtureMarker, saved, accounts, originalLookup, provider, setup, stageProcedures, write, git, id } = harness;
const unit = require('./forge-unit-sidecar'), execution = require('./forge-task-execution'), delivery = require('./forge-delivery');
const { capability } = require('./forge-transport-capabilities');
const { resolveDispatch } = require('./forge-dispatch-resolve');
async function rejects(r, code) { await assert.rejects(() => unit.runUnitSidecar(r), e => { assert.strictEqual(e.code, code, e.stack); return true; }); }
function withFs(overrides, run) {
  const originals = Object.fromEntries(Object.keys(overrides).map(key => [key, fs[key]]));
  Object.assign(fs, overrides);
  try { return run(); } finally { Object.assign(fs, originals); }
}
// FS-only regressions. Private module inspection never creates Forge authority.
async function protectedFsRegressions(){
 const Module=require('module'),vm=require('vm'),{EventEmitter}=require('events'),{Worker}=require('worker_threads');
 const taskFile=require.resolve('./forge-task-execution'),helperFile=require.resolve('./forge-protected-snapshot-fs'),readerFile=require.resolve('./forge-protected-snapshot-reader'),taskRaw=fs.readFileSync(taskFile,'utf8'),helperRaw=fs.readFileSync(helperFile,'utf8'),readerRaw=fs.readFileSync(readerFile,'utf8'),lab=path.join(root,'protected-fs-parallel');fs.mkdirSync(lab);
 function clone(file,raw,extra,facade){const m=new Module(file+'#private-FS-DATA',module);m.filename=file;m.paths=Module._nodeModulePaths(path.dirname(file));const real=m.require.bind(m);if(facade)m.require=name=>name==='fs'?facade:real(name);m._compile(raw.replace(/^#![^\n]*(?:\n|$)/,'')+'\nmodule.exports.__FS_TEST={'+extra+'};\n',file);return m.exports.__FS_TEST;}
 const t=clone(taskFile,taskRaw,'protectedSnapshotSerial,protectedFsReply,protectedFsEligible,PROTECTED_FS_PINS'),h=clone(helperFile,helperRaw,'parallelSnapshot,validateValues,stopReaders,statData');
 function owner(name){const dir=path.join(lab,name);fs.mkdirSync(path.join(dir,'.gsd','a'),{recursive:true});write(path.join(dir,'.gsd','a','first'),'initial');write(path.join(dir,'.gsd','z'),'last');return dir;}
 const good=owner('equal'),state={workers:[],phase:'starting',cancelled:false},expected=t.protectedSnapshotSerial(good);assert.deepStrictEqual(await h.parallelSnapshot(good,Worker,state),expected);assert(state.workers.every(w=>w.exit_seen&&w.code===0));assert.deepStrictEqual(execution.protectedSnapshot(good),expected,'small tree keeps fresh serial behavior');
 for(const mode of ['rewrite','replace','remove','late-addition','link']){const dir=owner(mode),gsd=path.join(dir,'.gsd'),target=path.join(gsd,'a','first');let observations=0,changed=false;const facade={...fs,lstatSync(file,opts){if(file===gsd&&++observations===2){changed=true;if(mode==='rewrite')write(target,'changed');else if(mode==='replace'){fs.renameSync(target,path.join(dir,'saved'));write(target,'initial');}else if(mode==='remove')fs.unlinkSync(target);else if(mode==='late-addition')write(path.join(gsd,'new'),'new');else{fs.unlinkSync(target);fs.symlinkSync(dir,target,process.platform==='win32'?'junction':'dir');}}return fs.lstatSync(file,opts);}},copy=clone(helperFile,helperRaw,'parallelSnapshot',facade),s={workers:[],phase:'starting',cancelled:false};await assert.rejects(()=>copy.parallelSnapshot(dir,Worker,s),e=>/execution-(protected-snapshot-unstable|path-link)/.test(e.code));assert(changed,mode+' actually mutates after global first-pass barrier');assert(s.workers.every(w=>w.exit_seen),'all readers exited on '+mode);}
 const late=owner('directory-after-prepass2-check'),watched=path.join(late,'.gsd','a');let scans=0,lateChanged=false;const lateFacade={...fs,readdirSync(file,...args){const names=fs.readdirSync(file,...args);if(file===watched&&++scans===2){lateChanged=true;write(path.join(watched,'late'),'new');}return names;}},lateCopy=clone(helperFile,helperRaw,'parallelSnapshot',lateFacade),lateState={workers:[],phase:'starting',cancelled:false};await assert.rejects(()=>lateCopy.parallelSnapshot(late,Worker,lateState),e=>e.code==='execution-protected-snapshot-unstable');assert(lateChanged);assert(lateState.workers.every(w=>w.exit_seen),'late directory mutation still joins all readers');
 const jobs=[{index:0},{index:1}],a='1'.repeat(64),b='2'.repeat(64);for(const phase of [1,2]){assert.deepStrictEqual(h.validateValues({pass:phase,values:[[0,a],[1,b]]},phase,jobs),[[0,a],[1,b]]);for(const values of [[[0,a]],[[0,a],[0,b]],[[0,a],[9,undefined]],[[0,a],[1,undefined]],[[0,a],[1,b,'extra']],[[0,a],[1,b],[2,a]]])assert.throws(()=>h.validateValues({pass:phase,values},phase,jobs));assert.throws(()=>h.validateValues({pass:phase===1?2:1,values:[[0,a],[1,b]]},phase,jobs));}
 const request={schema_version:1,kind:'forge-protected-fs-request-v1',nonce:'a'.repeat(64),root:good,helper_sha256:t.PROTECTED_FS_PINS.helper,reader_sha256:t.PROTECTED_FS_PINS.reader},baseReply={schema_version:1,kind:'forge-protected-fs-result-v1',nonce:request.nonce,root:good,helper_sha256:request.helper_sha256,reader_sha256:request.reader_sha256},encoded=value=>Buffer.from(JSON.stringify(value)+'\n'),ok={...baseReply,status:'ok',entries:Object.entries(expected)};
 assert.deepStrictEqual(t.protectedFsReply(encoded(ok),request,0),expected);assert.strictEqual(t.protectedFsReply(encoded({...baseReply,status:'unavailable',reason:'worker-threads-unavailable'}),request,0),null);assert.strictEqual(t.protectedFsReply(encoded({...baseReply,status:'unavailable',reason:'output-transport-bound'}),request,0),null);
 for(const edit of [v=>v.nonce='b'.repeat(64),v=>v.root=lab,v=>v.helper_sha256='0'.repeat(64),v=>v.reader_sha256='0'.repeat(64),v=>v.extra=true,v=>v.entries.push(v.entries[0]),v=>v.entries[1]=['.gsd/../foreign',a],v=>v.entries[1][1]='notdigest']){const bad=structuredClone(ok);edit(bad);assert.throws(()=>t.protectedFsReply(encoded(bad),request,0));}assert.throws(()=>t.protectedFsReply(Buffer.concat([encoded(ok),encoded(ok)]),request,0));assert.throws(()=>t.protectedFsReply(Buffer.from('{}\n'),request,0));assert.throws(()=>t.protectedFsReply(encoded({...baseReply,status:'error',code:'execution-path-link'}),request,2),e=>e.code==='execution-path-link');
 const eligibility=t.protectedFsEligible.toString(),normal={release:{name:'node'},versions:{},permission:undefined,execArgv:[],env:{}};assert.strictEqual(vm.runInNewContext('('+eligibility+')()',{process:normal}),true);for(const bad of [{...normal,execArgv:['--inspect']},{...normal,env:{NODE_OPTIONS:''}},{...normal,env:{NODE_PATH:'private'}},{...normal,versions:{electron:'TEST'}},{...normal,release:{name:'electron'}},{...normal,permission:{}}])assert.strictEqual(vm.runInNewContext('('+eligibility+')()',{process:bad}),false);
 // Reproduce the reviewed source-check-before-success invariant without
 // modifying any production Source or minting an enrollment capability.
 const p=new EventEmitter(),messages=[];let closed=0,sourceReads=0;p.postMessage=v=>messages.push(v);p.close=()=>closed++;const file=path.join(good,'.gsd','z'),fakeProcess={exitCode:0},readerFacade={...fs,lstatSync(f,opts){if(f===readerFile&&++sourceReads===3)throw Object.assign(Error('TEST final Source pin failure'),{code:'execution-protected-helper-source'});return fs.lstatSync(f,opts);}},workerData={kind:'forge-protected-fs-reader-v1',root:good,source_sha256:t.PROTECTED_FS_PINS.reader,jobs:[{index:0,file,stat:h.statData(fs.lstatSync(file,{bigint:true}))}]},real=Module.createRequire(readerFile),req=name=>name==='worker_threads'?{parentPort:p,workerData}:name==='fs'?readerFacade:real(name);
 vm.compileFunction(readerRaw,['require','__filename','process'],{filename:readerFile})(req,readerFile,fakeProcess);p.emit('message',{pass:1});p.emit('message',{pass:2});assert.strictEqual(messages.filter(v=>v.pass===2&&Object.hasOwn(v,'values')).length,0);assert.strictEqual(messages.filter(v=>v.pass===2&&v.error?.code==='execution-protected-helper-source').length,1);assert.strictEqual(fakeProcess.exitCode,2);assert.strictEqual(closed,1);
 // The real private stdout pipe is the parent-liveness channel. Closing it
 // must end this owned FS child, never create a process-lifetime reader pool.
 const child=cp.spawn(process.execPath,[helperFile],{env:{SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP},windowsHide:true,stdio:['pipe','pipe','pipe']}),closedChild=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(Error('TEST helper pipe-close did not join'));},10000);child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('close',(code,signal)=>{clearTimeout(timer);resolve({code,signal});});});child.stderr.resume();await new Promise((resolve,reject)=>{child.stdout.once('data',()=>{child.stdout.destroy();resolve();});child.once('error',reject);child.stdin.end(JSON.stringify(request));});const end=await closedChild;assert([0,2].includes(end.code));assert.strictEqual(end.signal,null);
 const bad=cp.spawnSync(process.execPath,[helperFile],{input:'{}',env:{SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP},windowsHide:true,maxBuffer:9*1024*1024});assert.strictEqual(bad.status,2);assert.strictEqual(bad.signal,null);
 // One owned real tree crosses old20k and the reader's old global index bound.
 const boundRoot=path.join(lab,'entry-bound-32768'),boundGsd=path.join(boundRoot,'.gsd');fs.mkdirSync(boundGsd,{recursive:true});for(let i=0;i<20001;i++)fs.writeFileSync(path.join(boundGsd,'f-'+String(i).padStart(5,'0')),'');
 const serialBound=t.protectedSnapshotSerial(boundRoot);assert.strictEqual(Object.keys(serialBound).length,20002);assert(Object.hasOwn(serialBound,'.gsd/f-20000'));
 const boundRequest={...request,root:boundRoot},actual=cp.spawnSync(process.execPath,[helperFile],{input:JSON.stringify(boundRequest),env:{SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP},windowsHide:true,maxBuffer:9*1024*1024,timeout:120000});assert.strictEqual(actual.status,0);assert.strictEqual(actual.signal,null);assert.strictEqual(actual.stderr.length,0);assert.deepStrictEqual(t.protectedFsReply(actual.stdout,boundRequest,actual.status),serialBound,'actual helper CLI/parallel and serial membership plus digests match above old20k');
 // Count-only directory facade proves32769 refuses before ANY reader creation.
 const overflowRoot=path.join(lab,'entry-overflow-32769'),overflowGsd=path.join(overflowRoot,'.gsd');fs.mkdirSync(overflowGsd,{recursive:true});const virtualNames=Array.from({length:32768},(_,i)=>'d-'+String(i).padStart(5,'0')),boundFacade={...fs,lstatSync(file,opts){return file===overflowGsd||path.dirname(file)===overflowGsd?fs.lstatSync(overflowGsd,opts):fs.lstatSync(file,opts);},readdirSync(file,...args){if(file===overflowGsd)return virtualNames.slice();if(path.dirname(file)===overflowGsd)return[];return fs.readdirSync(file,...args);}};
 let readerCreates=0;class NeverReader{constructor(){readerCreates++;throw Error('TEST overflow must precede reader creation');}}const overflowState={workers:[],phase:'starting',cancelled:false},overflowHelper=clone(helperFile,helperRaw,'parallelSnapshot',boundFacade),overflowSerial=clone(taskFile,taskRaw,'protectedSnapshotSerial',boundFacade);await assert.rejects(()=>overflowHelper.parallelSnapshot(overflowRoot,NeverReader,overflowState),e=>e.code==='execution-protected-snapshot-limit');assert.strictEqual(readerCreates,0);assert.strictEqual(overflowState.workers.length,0);assert.throws(()=>overflowSerial.protectedSnapshotSerial(overflowRoot),e=>e.code==='execution-protected-snapshot-limit');
 const maximumRows=[['.gsd/','directory'],...Array.from({length:32767},(_,i)=>['.gsd/d-'+String(i).padStart(5,'0')+'/','directory'])],maximumReply={...baseReply,status:'ok',entries:maximumRows};assert.strictEqual(Object.keys(t.protectedFsReply(encoded(maximumReply),request,0)).length,32768);assert.throws(()=>t.protectedFsReply(encoded({...maximumReply,entries:[...maximumRows,['.gsd/overflow/','directory']]}),request,0),e=>e.code==='execution-protected-helper-envelope');
 const tooLargeLine=Buffer.concat([Buffer.from('{}'),Buffer.alloc(8*1024*1024-2,32),Buffer.from([10])]);assert.throws(()=>t.protectedFsReply(tooLargeLine,request,0),e=>e.code==='execution-protected-helper-output-bound');
 const boundaryLeaf=path.join(boundGsd,'f-00000'),jobStat=h.statData(fs.lstatSync(boundaryLeaf,{bigint:true}));function readerBoundary(jobs,passes){const port=new EventEmitter(),received=[],proc={exitCode:0};let closed=0,leafOpens=0;port.postMessage=v=>received.push(v);port.close=()=>closed++;const facade={...fs,openSync(file,...args){if(file===boundaryLeaf)leafOpens++;return fs.openSync(file,...args);}},data={kind:'forge-protected-fs-reader-v1',root:boundRoot,source_sha256:t.PROTECTED_FS_PINS.reader,jobs},real=Module.createRequire(readerFile),req=name=>name==='worker_threads'?{parentPort:port,workerData:data}:name==='fs'?facade:real(name);vm.compileFunction(readerRaw,['require','__filename','process'],{filename:readerFile})(req,readerFile,proc);for(const pass of passes)port.emit('message',{pass});return{received,proc,closed,leafOpens};}
 const high=readerBoundary([{index:32767,file:boundaryLeaf,stat:jobStat}],[1,2]);assert.strictEqual(high.proc.exitCode,0);assert.strictEqual(high.closed,1);assert.deepStrictEqual(high.received.map(v=>v.values[0][0]),[32767,32767]);assert.strictEqual(high.received[0].values[0][1],serialBound['.gsd/f-00000']);assert.strictEqual(high.received[1].values[0][1],serialBound['.gsd/f-00000']);
 for(const jobs of [[{index:32768,file:boundaryLeaf,stat:jobStat}],Array(32769).fill(null)]){const refused=readerBoundary(jobs,[]);assert.strictEqual(refused.proc.exitCode,2);assert.strictEqual(refused.closed,1);assert.strictEqual(refused.leafOpens,0);assert.strictEqual(refused.received.length,1);assert.strictEqual(refused.received[0].error.code,'execution-protected-reader-envelope');}
 console.log(JSON.stringify({protected_fs_entry_bound:true,real_owned_empty_files:20001,parallel_serial_entries:20002,old_global_index20000_exercised:true,parent_max_entries:32768,overflow_entries:32769,overflow_readers_created:readerCreates,reader_global_max32767_passes:true,reader_index32768_and_length32769_refuse:true,output8MiB_retained:true,Root_GSD_read:false,NativeSDK:false,I6:false}));
 assert.strictEqual(fs.readFileSync(taskFile,'utf8'),taskRaw);assert.strictEqual(fs.readFileSync(helperFile,'utf8'),helperRaw);assert.strictEqual(fs.readFileSync(readerFile,'utf8'),readerRaw);console.log('protected FS helper: exact maps, global-barrier mutation/refusal, exact membership, Source pin before success, bounded envelope, host restrictions, fresh serial and owned pipe-close cleanup passed; no Native authority');
}

function snapshotRegressions() {
  const lab = path.join(root, 'protected-snapshots');
  fs.mkdirSync(lab);
  function owner(name) { const dir = path.join(lab, name); fs.mkdirSync(path.join(dir, '.gsd'), { recursive: true }); return dir; }
  function payload(file, size) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const buffer = Buffer.alloc(1024 * 1024, 0x61), digest = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'w');
    try {
      while (size > 0) {
        const bytes = buffer.subarray(0, Math.min(buffer.length, size));
        assert.strictEqual(fs.writeSync(fd, bytes), bytes.length);
        digest.update(bytes); size -= bytes.length;
      }
    } finally { fs.closeSync(fd); }
    return digest.digest('hex');
  }
  const large = owner('large'), archive = path.join(large, '.gsd/archive/large.bin');
  const expected = payload(archive, 64 * 1024 * 1024 + 17);
  const originalRead = fs.readSync;
  let largestRead = 0, reads = 0;
  const snapshot = withFs({
    readFileSync() { assert.fail('protected census must never buffer an entire file'); },
    readSync(fd, buffer, offset, length, position) {
      assert(buffer.length <= 64 * 1024); assert(length <= buffer.length);
      largestRead = Math.max(largestRead, length); reads++;
      return originalRead(fd, buffer, offset, length, position);
    },
  }, () => execution.protectedSnapshot(large));
  assert.deepStrictEqual(snapshot, { '.gsd/': 'directory', '.gsd/archive/': 'directory', '.gsd/archive/large.bin': expected });
  assert.strictEqual(largestRead, 64 * 1024); assert(reads > 1024);
  // Mutate beyond the old 64 MiB cutoff: archives are still fully protected.
  const fd = fs.openSync(archive, 'r+');
  try { fs.writeSync(fd, Buffer.from('!'), 0, 1, 64 * 1024 * 1024 + 16); }
  finally { fs.closeSync(fd); }
  assert.throws(() => execution.assertProtected(large, snapshot), /execution-protected-metadata/);
  const aggregate = owner('aggregate'), expectedFiles = { '.gsd/': 'directory', '.gsd/archive/': 'directory' };
  for (const name of ['a.bin', 'b.bin', 'c.bin']) {
    expectedFiles[`.gsd/archive/${name}`] = payload(path.join(aggregate, '.gsd/archive', name), 24 * 1024 * 1024);
  }
  assert.deepStrictEqual(execution.protectedSnapshot(aggregate), expectedFiles);
  const small = owner('changes'), file = path.join(small, '.gsd/file.md');
  write(file, 'before'); const before = execution.protectedSnapshot(small);
  write(file, 'after'); assert.throws(() => execution.assertProtected(small, before), /execution-protected-metadata/);
  write(file, 'before'); write(path.join(small, '.gsd/added.md'), 'added');
  assert.throws(() => execution.assertProtected(small, before), /execution-protected-metadata/);
  fs.unlinkSync(path.join(small, '.gsd/added.md')); fs.unlinkSync(file);
  assert.throws(() => execution.assertProtected(small, before), /execution-protected-metadata/);
  write(file, 'before');
  const events = path.join(small, '.gsd/forge/events.jsonl');
  write(events, 'first\n'); assert.throws(() => execution.assertProtected(small, before), /protected-metadata/);
  const eventsBefore = execution.protectedSnapshot(small);
  fs.appendFileSync(events, 'second\n'); assert.throws(() => execution.assertProtected(small, eventsBefore), /protected-metadata/);
  fs.unlinkSync(events); assert.throws(() => execution.assertProtected(small, eventsBefore), /protected-metadata/);
  // Event content/creation/removal are protected during the census;
  // replacement with a link or directory must still fail closed.
  for (const mode of ['create', 'remove', 'directory', 'link', 'create-directory', 'create-link']) {
    const dir = owner(`concurrent-event-${mode}`), eventFile = path.join(dir, '.gsd/forge/events.jsonl');
    fs.mkdirSync(path.dirname(eventFile));
    if (!mode.startsWith('create')) write(eventFile, 'old event');
    write(path.join(dir, '.gsd/z.md'), 'trigger');
    let changed = false;
    withFs({ readSync(...args) {
      const count = originalRead(...args);
      if (!changed) {
        changed = true;
        if (mode === 'create') write(eventFile, 'new event');
        else {
          if (!mode.startsWith('create')) fs.unlinkSync(eventFile);
          if (mode.endsWith('directory')) fs.mkdirSync(eventFile);
          if (mode.endsWith('link')) fs.symlinkSync(dir, eventFile, process.platform === 'win32' ? 'junction' : 'dir');
        }
      }
      return count;
    } }, () => {
      if (mode.endsWith('link')) assert.throws(() => execution.protectedSnapshot(dir), /execution-path-link|execution-protected-snapshot-unstable/);
      else if (mode.endsWith('directory')) assert.throws(() => execution.protectedSnapshot(dir), /execution-protected-snapshot-unstable/);
      else assert.throws(() => execution.protectedSnapshot(dir), /execution-protected-snapshot-unstable/);
    });
    assert(changed);
  }
  assert.deepStrictEqual(execution.protectedSnapshot(path.join(lab, 'no-gsd')), {});
  const cases = [
    ['same-size-rewrite', ({ first }) => {
      const stat = fs.statSync(first); fs.writeFileSync(first, 'changed'); fs.utimesSync(first, stat.atime, stat.mtime);
    }],
    ['append', ({ first }) => fs.appendFileSync(first, 'growth')],
    ['truncate', ({ first }) => fs.truncateSync(first, 0)],
    ['replace-during-read', ({ first, dir }) => { fs.renameSync(first, path.join(dir, 'saved')); write(first, 'initial'); }],
    ['delete-during-read', ({ first }) => fs.unlinkSync(first)],
    ['late-rewrite', ({ first }) => write(first, 'changed'), true],
    ['late-rewrite-coarse-timestamps', ({ first }) => write(first, 'changed'), true],
    ['late-addition', ({ first }) => write(path.join(path.dirname(first), 'added.md'), 'new'), true],
    ['late-deletion', ({ first }) => fs.unlinkSync(first), true],
    ['late-directory-replacement', ({ first, dir }) => {
      fs.renameSync(path.dirname(first), path.join(dir, 'saved-dir')); write(first, 'initial');
    }, true],
  ];
  for (const [name, mutate, late] of cases) {
    const dir = owner(name), first = path.join(dir, '.gsd/a/first.md'), last = path.join(dir, '.gsd/z.md');
    write(first, 'initial'); write(last, 'last');
    const opened = new Map(), open = fs.openSync, close = fs.closeSync;
    const lstat = fs.lstatSync, fstat = fs.fstatSync;
    const coarse = stat => name === 'late-rewrite-coarse-timestamps'
      ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mtimeNs: 0n, ctimeNs: 0n }) : stat;
    let changed = false;
    withFs({
      lstatSync(...args) { return coarse(lstat(...args)); },
      fstatSync(...args) { return coarse(fstat(...args)); },
      openSync(...args) { const descriptor = open(...args); opened.set(descriptor, args[0]); return descriptor; },
      closeSync(descriptor) { try { return close(descriptor); } finally { opened.delete(descriptor); } },
      readSync(...args) {
        const count = originalRead(...args);
        if (!changed && opened.get(args[0]) === (late ? last : first)) { changed = true; mutate({ first, dir }); }
        return count;
      },
    }, () => assert.throws(() => execution.protectedSnapshot(dir), /execution-protected-snapshot-unstable/, name));
    assert(changed, name); assert.strictEqual(opened.size, 0, `${name}: leaked descriptor`);
  }
  for (const name of ['replace-before-open', 'read-error', 'early-eof']) {
    const dir = owner(name), target = path.join(dir, '.gsd/target'); write(target, 'initial');
    const open = fs.openSync, close = fs.closeSync;
    const opened = new Set();
    let replaced = false, attemptedReads = 0;
    withFs({
      openSync(...args) {
        if (name === 'replace-before-open' && !replaced && args[0] === target) {
          replaced = true; fs.renameSync(target, path.join(dir, 'saved')); write(target, 'initial');
        }
        const descriptor = open(...args); opened.add(descriptor); return descriptor;
      },
      closeSync(value) { try { return close(value); } finally { opened.delete(value); } },
      readSync() { attemptedReads++; if (name === 'read-error') throw new Error('fixture-read-error'); return 0; },
    }, () => assert.throws(() => execution.protectedSnapshot(dir), name === 'read-error' ? /fixture-read-error/ : /execution-protected-snapshot-unstable/));
    assert.strictEqual(opened.size, 0, `${name}: leaked descriptor`);
    if (name === 'replace-before-open') assert.strictEqual(attemptedReads, 0, 'reject replacement before reading it');
  }
  for (const name of ['directory-link', 'dangling-link', 'root-link']) {
    const dir = owner(name), outside = path.join(dir, 'outside');
    if (name !== 'dangling-link') fs.mkdirSync(outside);
    const link = name === 'root-link' ? path.join(dir, '.gsd') : path.join(dir, '.gsd/linked');
    if (name === 'root-link') fs.rmdirSync(link);
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => execution.protectedSnapshot(dir), /execution-path-link/, name);
  }
  const unsafe = owner('unsafe-type'), unsafeFile = path.join(unsafe, '.gsd/file'); write(unsafeFile, 'data');
  const lstat = fs.lstatSync;
  withFs({ lstatSync(...args) {
    const stat = lstat(...args);
    if (args[0] === unsafeFile) { stat.isFile = () => false; stat.isDirectory = () => false; }
    return stat;
  } }, () => assert.throws(() => execution.protectedSnapshot(unsafe), /execution-protected-file-type/));
  const limit = owner('entry-limit');
  // Real empty files keep this boundary test independent of census internals.
  for (let i = 0; i < 32767; i++) fs.writeFileSync(path.join(limit, '.gsd', String(i)), '');
  assert.strictEqual(Object.keys(execution.protectedSnapshot(limit)).length, 32768);
  write(path.join(limit, '.gsd/overflow'), '');
  assert.throws(() => execution.protectedSnapshot(limit), /execution-protected-snapshot-limit/);
  console.log('protected snapshot: >64 MiB file, 72 MiB aggregate, bounded reads, mutations, races, descriptor cleanup, links/types and 32768-entry limit passed');
}
// Issue 288: an explicit host adapter opens fresh exact scopes for requests the
// host creates later. The handle grants nothing by itself and never revives a
// closed scope; every run asks the live host callback again.
async function autoPlanGateAdapterContracts(original) {
  const { AsyncResource } = require('async_hooks');
  const successor = { ...original, dispatchId: `${original.dispatchId}-recovery-successor` };
  let revoked = false, attestations = 0;
  const adapter = execution.createAutoPlanGateAdapter(scope => {
    attestations++;
    return { authorized: !revoked, mode: 'auto', reference: scope.reference };
  });
  assert(Object.isFrozen(adapter)); assert.deepStrictEqual(Object.keys(adapter), []);
  assert.throws(() => execution.createAutoPlanGateAdapter({ authorized: true }), /execution-auto-gate-host-required/);
  const key = require.resolve('./forge-task-execution'), current = require.cache[key];
  delete require.cache[key];
  const otherInstance = require('./forge-task-execution');
  require.cache[key] = current;
  assert.notStrictEqual(otherInstance, execution);
  const foreignModule = otherInstance.createAutoPlanGateAdapter(scope => ({ authorized: true, mode: 'auto', reference: scope.reference }));
  for (const forged of [JSON.parse(JSON.stringify(adapter)), {}, Object.freeze({}), foreignModule, null, undefined, 'adapter']) {
    await assert.rejects(() => execution.withAutoPlanGateAdapter(forged, successor, () => 'reached'), /execution-auto-gate-adapter-required/);
    assert.throws(() => execution.withAutoPlanGateAdapterSync(forged, successor, () => 'reached'), /execution-auto-gate-adapter-required/);
  }
  console.log('PASS issue288 adapter handle: opaque process-local handle; serialized, look-alike, null and other-module-instance handles refused');
  const before = attestations;
  const value = await execution.withAutoPlanGateAdapter(adapter, successor, async () => {
    assert.strictEqual(execution.autoGateAllowed(successor), true);
    assert.throws(() => execution.autoGateAllowed(original), /execution-auto-gate-binding-mismatch/, 'successor scope never covers the original');
    for (const changed of [{ ...successor, workflowId: 'foreign-workflow' }, { ...successor, route: { ...successor.route, host_runtime: 'foreign-host' } },
      { ...successor, gates: { ...successor.gates, authorizationReference: 'foreign-reference' } }, { ...successor, dispatchId: 'foreign-dispatch' }]) {
      assert.throws(() => execution.autoGateAllowed(changed), /execution-auto-gate-binding-mismatch/);
    }
    // Transitive original check: a fresh exact original scope inside the successor scope.
    const inner = execution.withAutoPlanGateAdapterSync(adapter, original, () => {
      assert.strictEqual(execution.autoGateAllowed(original), true);
      assert.throws(() => execution.autoGateAllowed(successor), /execution-auto-gate-binding-mismatch/);
      return 'original-validated';
    });
    assert.strictEqual(inner, 'original-validated');
    assert.strictEqual(execution.autoGateAllowed(successor), true, 'successor scope restored after the original scope closed');
    return 'successor-done';
  });
  assert.strictEqual(value, 'successor-done');
  assert(attestations - before >= 4, 'each scope and check re-reads the live host callback');
  assert.strictEqual(execution.autoGateAllowed(successor), false, 'no scope outside the runner');
  console.log('PASS issue288 adapter scopes: fresh exact successor scope, nested synchronous original scope restores the successor, exact matcher unchanged');
  const sentinel = Object.freeze({ sync: true });
  assert.strictEqual(execution.withAutoPlanGateAdapterSync(adapter, original, () => sentinel), sentinel, 'synchronous value preserved');
  const failure = Object.assign(new Error('fixture-sync-error'), { code: 'fixture-sync-error' });
  assert.throws(() => execution.withAutoPlanGateAdapterSync(adapter, original, () => { throw failure; }), error => error === failure);
  let captured;
  assert.throws(() => execution.withAutoPlanGateAdapterSync(adapter, original, () => {
    captured = AsyncResource.bind(() => execution.autoGateAllowed(original));
    assert.strictEqual(captured(), true);
    return Promise.resolve('late');
  }), /execution-auto-gate-sync-required/);
  assert.throws(() => execution.withAutoPlanGateAdapterSync(adapter, original, () => ({ then() {} })), /execution-auto-gate-sync-required/);
  assert.strictEqual(captured(), false, 'captured context is inactive after the synchronous scope');
  let asyncCaptured;
  await execution.withAutoPlanGateAdapter(adapter, successor, async () => { asyncCaptured = AsyncResource.bind(() => execution.autoGateAllowed(successor)); });
  assert.strictEqual(asyncCaptured(), false, 'captured async scope is inactive after closing');
  console.log('PASS issue288 sync runner: preserves synchronous values and errors, refuses thenables after closing the scope, captured contexts stay inactive');
  revoked = true;
  await assert.rejects(() => execution.withAutoPlanGateAdapter(adapter, successor, () => 'reached'), /execution-auto-gate-not-attested/);
  assert.throws(() => execution.withAutoPlanGateAdapterSync(adapter, original, () => 'reached'), /execution-auto-gate-not-attested/);
  revoked = false;
  await execution.withAutoPlanGateAdapter(adapter, successor, async () => {
    revoked = true;
    assert.throws(() => execution.autoGateAllowed(successor), /execution-auto-gate-not-attested/, 'revocation inside a live scope refuses at the next check');
    revoked = false;
  });
  await assert.rejects(() => execution.withAutoPlanGateAdapter(adapter, { ...successor, gates: { ...successor.gates, planSkipReason: 'interactive-off' } }, () => 'reached'),
    /execution-auto-gate-required/, 'manual gate decisions never become automatic');
  console.log('PASS issue288 revocation: revoked host authorization refuses new and live scopes; manual gates are not converted');
}
async function main() {
  const automatic = setup();
  const marker = path.join(automatic.task, `${id}-PLAN-GATE.md`);
  fs.unlinkSync(marker);
  automatic.r.gates = { ...automatic.r.gates, plan: 'skipped', planSkipReason: 'auto-defer', authorizationReference: 'conversation:fixture-auto' };
  const attest = scope => ({ authorized: true, mode: 'auto', reference: scope.reference });
  // Imported flags/references and serialized callback-shaped data grant nothing.
  await rejects(JSON.parse(JSON.stringify(automatic.r)), 'execution-plan-gate-required');
  await assert.rejects(() => execution.withAutoPlanGate(automatic.r, {}, () => {}), /execution-auto-gate-host-required/);
  await assert.rejects(() => execution.withAutoPlanGate(automatic.r, () => ({ authorized: true, mode: 'interactive', reference: 'conversation:fixture-auto' }), () => {}), /execution-auto-gate-not-attested/);
  await execution.withAutoPlanGate(automatic.r, attest, async () => {
    await rejects({ ...automatic.r, dispatchId: 'foreign-attempt' }, 'execution-auto-gate-binding-mismatch');
    for (const changed of [
      { ...automatic.r, workflowId: 'foreign-workflow' },
      { ...automatic.r, route: { ...automatic.r.route, host_runtime: 'foreign-host' } },
      { ...automatic.r, gates: { ...automatic.r.gates, authorizationReference: 'foreign-reference' } },
    ]) assert.throws(() => execution.autoGateAllowed(changed), /execution-auto-gate-binding-mismatch/);
    assert.throws(() => execution.autoGateAllowed({ ...automatic.r, phase: 'plan' }), /execution-phase-unit-mismatch/);

    const originalPlan = fs.readFileSync(automatic.r.planFile, 'utf8');
    fs.appendFileSync(automatic.r.planFile, '\nChanged after authorization.\n');
    await rejects(automatic.r, 'execution-auto-gate-binding-mismatch');
    fs.writeFileSync(automatic.r.planFile, originalPlan);
  });
  let stillAuthorized = true;
  await execution.withAutoPlanGate(automatic.r, scope => ({ ...attest(scope), authorized: stillAuthorized }), async () => {
    stillAuthorized = false;
    await rejects(automatic.r, 'execution-auto-gate-not-attested');
  });
  let detached;
  await execution.withAutoPlanGate(automatic.r, attest, async () => {
    detached = new Promise((resolve, reject) => setTimeout(() => rejects(automatic.r, 'execution-plan-gate-required').then(resolve, reject), 0));
  });
  await detached;
  assert(!fs.existsSync(automatic.control.calls), 'gate refusals must precede provider');
  const autoResult = await execution.withAutoPlanGate(automatic.r, attest, () => unit.runUnitSidecar(automatic.r));
  assert.strictEqual(autoResult.status, 'done');
  assert(!fs.existsSync(marker), 'auto mode must not manufacture human approval');
  assert.strictEqual(fs.readFileSync(automatic.control.calls, 'utf8'), 'spawn\n');
  console.log('standalone execute: live auto gate, binding, revocation and closed async scope passed');
  await autoPlanGateAdapterContracts(automatic.r);
  // Production milestone -> xllm -> Claude adapter contract, with only inference
  // substituted by the local process fixture above.
  const multi = setup(), second = path.join(multi.dir, 'second');
  fs.mkdirSync(second);
  git(second, ['init', '-q']);
  for (const cwd of [multi.cwd, second]) {
    write(path.join(cwd, 'same.txt'), 'before\n');
    git(cwd, ['add', 'same.txt']);
    git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'multi baseline']);
  }
  const contract = require('./forge-code-roots').validateContract({ schema_version: 2, owner: multi.owner,
    primary_root_id: 'alpha', code_roots: [{ id: 'alpha', path: multi.cwd }, { id: 'beta', path: second }] });
  const planFile = path.join(multi.owner, '.gsd/milestones/M001/slices/S01/tasks/T01/T01-PLAN.md');
  write(planFile, require('./forge-code-roots.test').plan(contract));
  write(path.join(path.dirname(path.dirname(path.dirname(planFile))), 'S01-PLAN.md'), '# Slice fixture\n');
  const claim = { schema_version: 2, generation: crypto.randomUUID(), execution_contract: contract,
    paths: ['alpha', 'beta'].map(root_id => ({ root_id, path: 'same.txt' })) };
  require('./forge-runs').add(multi.owner, { id: 'multi-run', kind: 'milestone', session_id: 'fixture', write_claim: claim });
  const milestoneRoute = resolveDispatch({ cwd: multi.owner, unitType: 'execute-task', milestoneId: 'M001', unitId: 'T01', planPath: planFile, hostRuntime: 'codex' });
  const request = { ...multi.r, route: milestoneRoute, scope: 'milestone', milestoneId: 'M001', sliceId: 'S01', taskId: 'T01',
    runId: 'multi-run', claim, execution_contract: contract, planFile,
    gates: { plan: 'skipped', planSkipReason: 'interactive-off', claim: 'proceed', security: 'not-applicable' },
    verification: { preferenceCommands: ['node -e "require(\'fs\').accessSync(\'same.txt\')"'] } };
  multi.control.writes = { [path.join(multi.cwd, 'same.txt')]: 'alpha after\n', [path.join(second, 'same.txt')]: 'beta after\n' };
  require('./fixtures/issues-434-436/execution-fixtures.cjs').declareBindings(request);
  write(multi.controlFile, multi.control);
  const multiResult = await unit.runUnitSidecar(request);
  assert.deepStrictEqual(multiResult.files_changed.map(row => row.root_id).sort(), ['alpha', 'beta']);
  const multiReceipt = JSON.parse(fs.readFileSync(request.resultFile + '.receipt.json'));
  assert.strictEqual(multiReceipt.final_evidence.stage, 'returned');
  assert.strictEqual(multiReceipt.final_evidence.provider_called, true);
  assert(Number.isFinite(multiReceipt.final_evidence.duration_ms));
  assert.strictEqual(multiReceipt.final_evidence.model_observed, milestoneRoute.model_resolved);
  assert.strictEqual(fs.readFileSync(multi.control.calls, 'utf8'), 'spawn\n');
  await protectedFsRegressions();
  snapshotRegressions();
  assert(capability('claude', 'execute-task', { scope: 'standalone-task', phase: 'execute' }).supported);
  assert(!capability('claude', 'execute-task', { scope: 'standalone-task', phase: 'plan' }).supported);
  for (const change of [{ phase: 'plan' }, { phase: undefined }, { milestoneId: 'M001' }, { sliceId: 'S01' }, { taskId: '../bad' }]) {
    assert.throws(() => unit.locations({ scope: 'standalone-task', phase: 'execute', unitType: 'execute-task', taskId: id, ...change }));
  }
  assert.throws(() => unit.locations({ unitType: 'execute-task', taskId: id }), /invalid-milestone/);
  const aliasFixture = setup(), alias = path.join(aliasFixture.dir, 'owner-alias');
  fs.symlinkSync(aliasFixture.owner, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasedPlan = path.join(alias, '.gsd/tasks', id, id + '-PLAN.md');
  const preparedAlias = execution.prepare({ ...aliasFixture.r, planFile: aliasedPlan }, fs.realpathSync.native(aliasFixture.owner), aliasFixture.cwd);
  assert(preparedAlias.plan_hash, 'owner aliases preserve plan identity');
  assert.throws(() => execution.prepare({ ...aliasFixture.r, planFile: path.join(alias, 'elsewhere.md') }, aliasFixture.owner, aliasFixture.cwd), /execution-plan-path-mismatch/);
  const taskAlias = path.join(aliasFixture.owner, '.gsd/tasks', id + '-alias');
  fs.symlinkSync(aliasFixture.task, taskAlias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => execution.prepare({ ...aliasFixture.r, planFile: path.join(taskAlias, id + '-PLAN.md') }, aliasFixture.owner, aliasFixture.cwd), /execution-plan-path-mismatch/);
  const f = setup();
  assert.strictEqual(f.r.route.model, 'claude-opus-5-5'); assert.strictEqual(f.r.route.effort, 'high');
  assert.strictEqual(f.r.route.resolved_worker_engine, 'claude');
  const result = await unit.runUnitSidecar(f.r);
  assert.strictEqual(result.status, 'done');
  assert.deepStrictEqual(result.files_changed.map(x => x.path), ['src.js']);
  assert.strictEqual(fs.readFileSync(path.join(f.cwd, 'dirty.txt'), 'utf8'), 'user dirty\n');
  const loc = unit.locations(f.r);
  for (const file of loc.required) assert(fs.existsSync(path.join(f.owner, file)), file);
  assert(!fs.existsSync(path.join(f.owner, '.gsd/milestones')));
  const output = JSON.parse(fs.readFileSync(path.join(f.owner, loc.delivery.output)));
  assert.deepStrictEqual(output.unit, { type: 'task', id });
  assert(output.criteria.every(c => c.status !== 'verificado'), 'no fabricated verification');
  const args = JSON.parse(fs.readFileSync(f.control.args));
  const prompt = fs.readFileSync(f.control.prompt, 'utf8');
  const procedure = require('./forge-procedure-context').loadProcedureContext({ cwd: f.cwd,
    forgeHome: process.env.FORGE_HOME, phase: 'execute-loose-task' });
  assert(prompt.includes(procedure.content));
  assert.deepStrictEqual(result.appserver.procedure_context.modules, procedure.modules);
  for (const module of procedure.modules) assert.strictEqual(prompt.split('<!-- forge-procedure:' + module.id + ' -->').length - 1, 1);
  assert(prompt.includes('RESEARCH_END')); assert(prompt.includes('Mandatory security checklist'));
  assert(prompt.includes('auto_commit')); assert(prompt.includes('deploy')); assert(prompt.includes(f.cwd));
  assert.strictEqual(args[args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.strictEqual(args[args.indexOf('--effort') + 1], 'high');
  assert(result.appserver.packaged_context.bytes > 16000);
  assert.strictEqual(result.appserver.packaged_context.budgets.coding_standards, 32);
  await unit.runUnitSidecar(f.r);
  assert.strictEqual(fs.readFileSync(f.control.calls, 'utf8'), 'spawn\n');
  for (const failure of ['pending', 'missing', 'hash']) {
    const q = setup();
    stageProcedures(q.cwd);
    const manifestPath = path.join(q.cwd, 'shared/forge-procedures.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath));
    const module = manifest.modules.find(item => item.id === 'execution');
    if (failure === 'pending') { module.status = 'pending'; write(manifestPath, manifest); }
    if (failure === 'missing') fs.unlinkSync(path.join(q.cwd, module.path));
    if (failure === 'hash') fs.appendFileSync(path.join(q.cwd, module.path), '\nchanged');
    assert.throws(() => execution.prepare(q.r, q.owner, q.cwd), error => /^procedure-/.test(error.code));
    assert(!fs.existsSync(q.control.calls));
    assert(!fs.existsSync(q.r.resultFile + '.receipt.json'));
  }
  write(path.join(f.cwd, 'src.js'), 'later change');
  await rejects(f.r, 'execution-replay-code-changed');
  assert.strictEqual(fs.readFileSync(f.control.calls, 'utf8'), 'spawn\n');
  for (const [change, code] of [
    [{ planFile: path.join(f.owner, 'elsewhere.md') }, 'execution-plan-path-mismatch'],
    [{ gates: { plan: 'approved', security: 'passed', claim: 'blocked' } }, 'execution-gates-required'],
    [{ constraints: { auto_commit: false, deploy: true } }, 'execution-constraints-required'],
    [{ contextFile: path.join(f.owner, '.gsd/CODING-STANDARDS.md') }, 'execution-path-outside-scope'],
  ]) {
    const q = setup(); await rejects({ ...q.r, ...change }, code); assert(!fs.existsSync(q.control.calls));
  }
  const bad = setup(); write(bad.r.planFile, fs.readFileSync(bad.r.planFile, 'utf8').replace(/src.js/g, '../outside.js'));
  await rejects(bad.r, 'root-path-invalid'); assert(!fs.existsSync(bad.control.calls));
  const failed = setup(); failed.control.failure = true; write(failed.controlFile, failed.control);
  await assert.rejects(() => unit.runUnitSidecar(failed.r));
  const failure = JSON.parse(fs.readFileSync(failed.r.resultFile));
  assert.strictEqual(failure.reconciliation_required, true); assert(fs.existsSync(failure.reset_state_file));
  assert.strictEqual(fs.readFileSync(path.join(failed.cwd, 'src.js'), 'utf8'), 'after\n');
  await assert.rejects(() => unit.runUnitSidecar(failed.r));
  assert.strictEqual(fs.readFileSync(failed.control.calls, 'utf8'), 'spawn\n');
  assert.strictEqual(require('./forge-surgical-reset').resetFromState(failure.reset_state_file).result.abort, 'reset-provenance-required');
  const reset = require('./forge-surgical-reset').reconcileFailedAttempt(failure.reset_state_file, { failed: true, processStopped: true, verifyOwnership: row => row.path === 'src.js' });
  assert.strictEqual(reset.ok, true, JSON.stringify(reset));
  assert.strictEqual(fs.readFileSync(path.join(failed.cwd, 'src.js'), 'utf8'), 'before\n');
  assert.strictEqual(fs.readFileSync(path.join(failed.cwd, 'dirty.txt'), 'utf8'), 'user dirty\n');
  const outside = setup(); outside.control.writes[path.join(outside.cwd, 'dirty.txt')] = 'invalid edit'; write(outside.controlFile, outside.control);
  await rejects(outside.r, 'execution-outside-claim');
  const overlap = require('./forge-surgical-reset').resetFromState(outside.r.resultFile + '.reset-state.json');
  assert.strictEqual(overlap.result.abort, 'reset-provenance-required', 'unproved ownership must abort reset');
  assert.strictEqual(fs.readFileSync(path.join(outside.cwd, 'src.js'), 'utf8'), 'after\n', 'abort resets nothing');
  const restored = setup(); restored.control.writes[path.join(restored.cwd, 'dirty.txt')] = 'before\n'; write(restored.controlFile, restored.control);
  await rejects(restored.r, 'execution-outside-claim');
  assert(!fs.existsSync(path.join(restored.task, `${id}-SUMMARY.md`)), 'restoring pre-dirty to HEAD must not publish');
  const deletedDirty = setup(); write(path.join(deletedDirty.cwd, 'user-new.txt'), 'user work');
  deletedDirty.control.deletes = [path.join(deletedDirty.cwd, 'user-new.txt')]; write(deletedDirty.controlFile, deletedDirty.control);
  await rejects(deletedDirty.r, 'execution-outside-claim');
  const expectedOutput = setup();
  write(expectedOutput.r.planFile, fs.readFileSync(expectedOutput.r.planFile, 'utf8').replace('expected_output: [src.js]', 'expected_output: [generated.js]'));
  expectedOutput.control.writes[path.join(expectedOutput.cwd, 'generated.js')] = 'generated'; write(expectedOutput.controlFile, expectedOutput.control);
  await rejects(expectedOutput.r, 'execution-output-outside-writes');
  assert(!fs.existsSync(expectedOutput.control.calls));
  const protectedCase = setup(); protectedCase.control.writes[path.join(protectedCase.task, `${id}-RESEARCH.md`)] = 'tampered'; write(protectedCase.controlFile, protectedCase.control);
  await rejects(protectedCase.r, 'execution-protected-metadata');
  const noModel = setup(); noModel.r.route.model = null; noModel.r.route.model_resolved = null;
  await rejects(noModel.r, 'route-model-identity-mismatch'); assert(!fs.existsSync(noModel.control.calls));
  const noGate = setup(); write(path.join(noGate.task, `${id}-PLAN-GATE.md`), 'status: rejected');
  await rejects(noGate.r, 'execution-plan-gate-required'); assert(!fs.existsSync(noGate.control.calls));
  const staleGate = setup(); write(path.join(staleGate.task, `${id}-PLAN-GATE.md`), 'status: approved\nplan_sha256: ' + '0'.repeat(64));
  await rejects(staleGate.r, 'execution-plan-gate-stale');
  const linked = setup();
  fs.mkdirSync(path.join(linked.dir, 'outside'));
  fs.symlinkSync(path.join(linked.dir, 'outside'), path.join(linked.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  write(linked.r.planFile, fs.readFileSync(linked.r.planFile, 'utf8').replace(/src.js/g, 'linked/outside.js'));
  await rejects(linked.r, 'root-path-link'); assert(!fs.existsSync(linked.control.calls));
  const artifact = setup(); artifact.control.extraArtifact = true; write(artifact.controlFile, artifact.control);
  await rejects(artifact.r, 'claude-invalid-result');
  const pub = setup(), build = delivery.buildDelivery;
  delivery.buildDelivery = () => { throw Object.assign(new Error('simulated delivery failure'), { code: 'fixture-publication' }); };
  try { await rejects(pub.r, 'fixture-publication'); } finally { delivery.buildDelivery = build; }
  assert.strictEqual(JSON.parse(fs.readFileSync(pub.r.resultFile + '.receipt.json')).phase, 'executed');
  await unit.runUnitSidecar(pub.r); await unit.runUnitSidecar(pub.r);
  assert.strictEqual(fs.readFileSync(pub.control.calls, 'utf8'), 'spawn\n');
  const conflict = setup();
  await unit.runUnitSidecar(conflict.r);
  const summary = path.join(conflict.task, `${id}-SUMMARY.md`);
  write(summary, 'concurrent owner edit');
  await rejects(conflict.r, 'execution-protected-metadata');
  assert.strictEqual(fs.readFileSync(summary, 'utf8'), 'concurrent owner edit');
  assert.strictEqual(fs.readFileSync(conflict.control.calls, 'utf8'), 'spawn\n');
  const partial = setup(); partial.control.status = 'partial'; write(partial.controlFile, partial.control);
  assert.strictEqual((await unit.runUnitSidecar(partial.r)).status, 'partial');
  assert(!fs.existsSync(path.join(partial.task, `${id}-SUMMARY.md`)));
  // Exercise the distribution procedure in owned temporary homes, never the
  // operator installation. The same request then runs through installed code.
  const installedRoot = path.join(root, 'installed');
  const forgeHome = path.join(installedRoot, 'forge'), codexHome = path.join(installedRoot, 'codex');
  const report = require('./forge-installer').install({ repo: path.resolve(__dirname, '..'), runtime: 'both',
    forgeHome, codexHome, claudeHome: path.join(installedRoot, 'claude'), projectRoot: path.join(installedRoot, 'project'),
    userHome: installedRoot, noModelProbe: true, skipCapabilityCheck: true,
    env: { ...process.env, HOME: installedRoot, USERPROFILE: installedRoot } });
  assert.strictEqual(report.ok, true);
  stageProcedures(forgeHome);
  const installedSkill = fs.readFileSync(path.join(codexHome, 'skills/forge-task/SKILL.md'), 'utf8');
  assert(installedSkill.includes('--scope standalone-task --phase execute'));
  assert(installedSkill.includes('**Branch Claude — sidecar'));
  assert(installedSkill.includes('--host-runtime codex'));
  assert(fs.existsSync(path.join(forgeHome, 'scripts/forge-task-execution.js')));
  require(path.join(forgeHome, 'scripts/forge-accounts.js')).resolveLaunch = accounts.resolveLaunch;
  const installedUnit = require(path.join(forgeHome, 'scripts/forge-unit-sidecar.js'));
  const installedCase = setup();
  assert.strictEqual((await installedUnit.runUnitSidecar(installedCase.r)).status, 'done');
  await installedUnit.runUnitSidecar(installedCase.r);
  assert.strictEqual(fs.readFileSync(installedCase.control.calls, 'utf8'), 'spawn\n');
  if (cp.spawnSync('svnadmin', ['--version', '--quiet'], { windowsHide: true }).status === 0) {
    const svnCase = setup('svn');
    const svnResult = await unit.runUnitSidecar(svnCase.r);
    assert.strictEqual(svnResult.vcs, 'svn'); assert.strictEqual(svnResult.status, 'done');
    assert.deepStrictEqual(svnResult.files_changed.map(x => x.path), ['src.js']);
    await unit.runUnitSidecar(svnCase.r);
    assert.strictEqual(fs.readFileSync(svnCase.control.calls, 'utf8'), 'spawn\n');
    console.log('standalone execute: local SVN external CODE_DIR and replay passed');
  } else console.log('standalone execute: SVN fixture skipped (svnadmin unavailable)');
  console.log('standalone execute: resolver, simulated Claude CLI, external CODE_DIR, guards, delivery and replay passed');
}
let completed = false;
Promise.resolve().then(() => { const selected = process.argv[2] === '--protected-snapshot-fs-only'; if (selected && process.argv.length !== 3) throw Error('protected FS selector arity'); return selected ? protectedFsRegressions() : main(); }).then(() => { completed = true; }).catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  accounts.resolveLaunch = originalLookup;
  for (const key of ['FORGE_HOME', 'FORGE_XLLM_CLAUDE_BIN', 'TEMP', 'TMP', 'TMPDIR', 'GIT_CEILING_DIRECTORIES']) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  // Preserve failures for diagnosis; cleanup only this physical, owned fixture.
  if (!completed) { console.error(`Preserved failed fixture: ${root}`); return; }
  assert(!fs.lstatSync(root).isSymbolicLink());
  assert.strictEqual(path.dirname(fs.realpathSync.native(root)), fs.realpathSync.native(base));
  assert.strictEqual(fs.readFileSync(path.join(root, '.fixture-owner'), 'utf8'), fixtureMarker);
  fs.rmSync(root, { recursive: true, force: true });
});
