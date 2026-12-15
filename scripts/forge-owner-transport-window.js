'use strict';
// Exact owner coordination, separate from consent, native evidence and artifacts.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),{AsyncLocalStorage}=require('async_hooks');
const roots=require('./forge-code-roots'),locks=require('./forge-lock'),context=new AsyncLocalStorage(),caps=new WeakMap(),adapters=new WeakMap();
const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),digest=value=>sha(JSON.stringify(value));
function error(code){return Object.assign(new Error(code),{code});}
function ownerOf(owner){return roots.realDirectory(owner);}
function controlRoot(owner){return path.join(require('os').tmpdir(),'forge-artifact-owner-'+roots.digest(roots.key(ownerOf(owner))));}
function windowFile(owner){return path.join(locks.lockPath(controlRoot(owner),'owner-transport-window'),'binding.json');}
function observed(owner){const dir=locks.lockPath(controlRoot(owner),'owner-transport-window');if(!fs.existsSync(dir))return null;try{const file=windowFile(owner),stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw error('owner-window-unmeasured');const bytes=fs.readFileSync(file),binding=JSON.parse(bytes);if(binding.owner!==ownerOf(owner))throw error('owner-window-unmeasured');return{binding,sha256:sha(bytes)};}catch{throw error('owner-window-unmeasured');}}
// Hook observations are telemetry, never authority. During a protected turn keep
// them in its external control journal, rather than mutating the owner snapshot.
// This journal is deliberately not replayed as an authorized owner append.
function appendHookEvidence(owner,fileSlug,line){
 owner=ownerOf(owner);
 if(typeof fileSlug!=='string'||path.basename(fileSlug)!==fileSlug||!/^evidence[-~][A-Za-z0-9_.~-]+\.jsonl$/.test(fileSlug))throw error('hook-evidence-path-invalid');
 if(typeof line!=='string'||Buffer.byteLength(line)>2048||/[\r\n]/.test(line))throw error('hook-evidence-record-invalid');
 JSON.parse(line);
 function append(deferral) {
  const dir=deferral?hookControlDirectory(owner,['hook-evidence',deferral.channel],true):path.join(owner,'.gsd','forge');
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,fileSlug);
  if(fs.existsSync(file)&&(!fs.lstatSync(file).isFile()||fs.lstatSync(file).isSymbolicLink()))throw error('hook-evidence-path-invalid');
  fs.appendFileSync(file,line+'\n',{encoding:'utf8',mode:0o600});
  return{deferred:!!deferral,file,binding_sha256:deferral?.binding_sha256||null};
 }
 const pending=retainedSidecarHookDeferral(owner);
 if(pending)return append(pending);
 const seen=observed(owner);
 if(seen){
  if(observed(owner)?.sha256!==seen.sha256)throw error('owner-window-binding-changed');
  return append({channel:seen.sha256,binding_sha256:seen.sha256});
 }
 // Recheck under the same owner mutation serialization when no window exists:
 // a newly starting preparation or recovery marker cannot race an ordinary append.
 try{return withMutation(owner,()=>append(retainedSidecarHookDeferral(owner)));}
 catch(cause){
  if(['LOCK_BUSY','owner-window-busy'].includes(cause.code)){
   const current=retainedSidecarHookDeferral(owner);
   if(current)return append(current);
  }
  throw cause;
 }
}
function held(cap){const entry=cap&&caps.get(cap);if(!entry||!locks.assertOwned(entry.lock))throw error('owner-window-capability-required');const seen=observed(entry.owner);if(!seen||seen.sha256!==entry.binding_sha256)throw error('owner-window-binding-changed');assertNoSidecarRetirementIntent(entry.owner);return entry;}
function assertMutationAllowed(owner){owner=ownerOf(owner);const seen=observed(owner);if(!seen){if(present(sidecarPending(owner)))throw error('sidecar-retirement-readback-pending');return true;}const cap=context.getStore()?.cap,entry=cap&&caps.get(cap);if(!entry||entry.owner!==owner)throw error('owner-window-busy');held(cap);return true;}
function currentPublicationGuard(owner,mutationOnly=false){const live=context.getStore();return live?.owner===ownerOf(owner)&&(!mutationOnly||live.mutation===true)?live.guard:undefined;}
function withPublicationContext(owner,guard,action){const live=context.getStore();return context.run({owner:ownerOf(owner),guard,cap:live?.cap},action);}
function withMutation(owner,action,acquisitionBudget){
 owner=ownerOf(owner);if(typeof action!=='function'||action.constructor?.name==='AsyncFunction')throw error('owner-mutation-sync-required');
 const recon=require('./forge-artifact-reconciliation'),current=currentPublicationGuard(owner);
 if(current){recon.lock.assertGuard(owner,current);if(present(sidecarPending(owner)))throw error('sidecar-retirement-readback-pending');return context.run({...context.getStore(),mutation:true,acquisitionBudget},()=>action(current,acquisitionBudget));}
 assertMutationAllowed(owner);
 const guard=recon.lock({owner},acquisitionBudget);
 try{return withPublicationContext(owner,guard,()=>context.run({...context.getStore(),acquisitionBudget,mutation:true},()=>{recon.lock.assertGuard(owner,guard);assertMutationAllowed(owner);return action(guard,acquisitionBudget);}));}finally{guard.release();}
}

const COMPACT_SIGNAL_FILE = 'compact-signal.json';
const COMPACT_BACKUP_FILE = 'STATE.pre-compact.md';
const COMPACT_SIGNAL_LIMIT = 4096;
const COMPACT_BACKUP_LIMIT = 8 * 1024 * 1024;
const RETAINED_SIDECAR_RECOVERY = 'retained-sidecar-recovery.json';

function compactDirectory(base, components, create = false) {
  let directory = base;
  for (const component of components) {
    directory = path.join(directory, component);
    let stat;
    try { stat = fs.lstatSync(directory); }
    catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
      if (!create) return null;
      try { fs.mkdirSync(directory, { mode: 0o700 }); }
      catch (collision) { if (collision.code !== 'EEXIST') throw collision; }
      stat = fs.lstatSync(directory);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()
        || roots.key(fs.realpathSync.native(directory)) !== roots.key(directory)) throw error('compact-channel-path-invalid');
  }
  return directory;
}
function compactRead(dir, name, limit = COMPACT_SIGNAL_LIMIT) {
  if (!dir) return null;
  const file = path.join(dir, name);
  let before;
  try { before = fs.lstatSync(file); }
  catch (cause) { if (cause.code === 'ENOENT') return null; throw cause; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit) throw error('compact-channel-path-invalid');
  const read = require('./forge-autonomy-sources').readBoundedStableFile(file, before.size);
  if (read.error || read.stat.nlink !== 1 || read.stat.ino !== before.ino || read.stat.dev !== before.dev
      || read.stat.mtimeMs !== before.mtimeMs || read.stat.ctimeMs !== before.ctimeMs) throw error('compact-channel-read-changed');
  return { bytes: read.buffer, mtime: read.stat.mtimeMs,
    identity: digest([sha(read.buffer), read.stat.dev, read.stat.ino, read.stat.mtimeMs, read.stat.ctimeMs]) };
}
function hookControlDirectory(owner, parts, create) {
  const base = fs.realpathSync.native(require('node:os').tmpdir());
  const control = path.basename(controlRoot(owner));
  if (roots.within(owner, path.join(base, control))) throw error('compact-channel-path-invalid');
  return compactDirectory(base, [control, ...parts], create);
}
function retainedSidecarRecoveryScope(value) {
  if (!value || !Object.hasOwn(value, 'operation_id') || !Object.hasOwn(value, 'binding_sha256')
      || !['operation_id', 'binding_sha256'].every(key => typeof value[key] === 'string' && /^[a-f0-9]{64}$/.test(value[key]))) {
    throw error('retained-sidecar-recovery-marker-invalid');
  }
  return { operation_id: value.operation_id, binding_sha256: value.binding_sha256 };
}
function retainedSidecarRecoveryBytes(owner, scope) {
  return Buffer.from(JSON.stringify({ schema_version: 1, owner, ...scope }) + '\n');
}
function retainedSidecarRecoveryMarker(owner, directory) {
  const read = compactRead(directory, RETAINED_SIDECAR_RECOVERY);
  if (!read) return null;
  let scope;
  try { scope = retainedSidecarRecoveryScope(JSON.parse(read.bytes)); }
  catch { throw error('retained-sidecar-recovery-marker-invalid'); }
  if (!read.bytes.equals(retainedSidecarRecoveryBytes(owner, scope))) throw error('retained-sidecar-recovery-marker-invalid');
  return scope;
}
function retainedSidecarHookDeferral(owner) {
  try {
    const marker = retainedSidecarRecoveryMarker(owner, hookControlDirectory(owner, [], false));
    return marker ? { channel: marker.binding_sha256, binding_sha256: marker.binding_sha256 } : null;
  } catch {
    return { channel: 'retained-sidecar-recovery-unmeasured', binding_sha256: null };
  }
}
function readRetainedSidecarRecovery(owner, guard) {
  owner = ownerOf(owner);
  require('./forge-artifact-reconciliation').lock.assertHeld(owner, guard);
  return retainedSidecarRecoveryMarker(owner, hookControlDirectory(owner, [], false));
}
function markRetainedSidecarRecovery(owner, value, guard) {
  owner = ownerOf(owner);
  const { lock } = require('./forge-artifact-reconciliation');
  lock.assertHeld(owner, guard);
  const scope = retainedSidecarRecoveryScope(value);
  const directory = hookControlDirectory(owner, [], false);
  const existing = retainedSidecarRecoveryMarker(owner, directory);
  const seen = observed(owner);
  if (existing) {
    if (digest(existing) !== digest(scope) || seen && seen.sha256 !== scope.binding_sha256) {
      throw error('retained-sidecar-recovery-marker-conflict');
    }
    return { marked: true, existing: true };
  }
  if (!directory || !seen || seen.sha256 !== scope.binding_sha256 || seen.binding.kind !== 'unit-execution'
      || seen.binding.coordination !== 'observed-host-session-v1') throw error('retained-sidecar-recovery-marker-window-mismatch');
  lock.assertHeld(owner, guard);
  const descriptor = fs.openSync(path.join(directory, RETAINED_SIDECAR_RECOVERY), 'wx', 0o600);
  try { fs.writeFileSync(descriptor, retainedSidecarRecoveryBytes(owner, scope)); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  return { marked: true, existing: false };
}
function clearRetainedSidecarRecovery(owner, value, guard) {
  owner = ownerOf(owner);
  const { lock } = require('./forge-artifact-reconciliation');
  lock.assertHeld(owner, guard);
  const scope = retainedSidecarRecoveryScope(value);
  const directory = hookControlDirectory(owner, [], false);
  const existing = retainedSidecarRecoveryMarker(owner, directory);
  if (!existing) return { cleared: false };
  if (digest(existing) !== digest(scope)) throw error('retained-sidecar-recovery-marker-conflict');
  lock.assertHeld(owner, guard);
  fs.unlinkSync(path.join(directory, RETAINED_SIDECAR_RECOVERY));
  return { cleared: true };
}
function compactWrite(dir, name, bytes) {
  compactRead(dir, name, name === COMPACT_BACKUP_FILE ? COMPACT_BACKUP_LIMIT : COMPACT_SIGNAL_LIMIT);
  const temp = path.join(dir, `.compact-${crypto.randomUUID()}.tmp`);
  const descriptor = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(descriptor, bytes); } finally { fs.closeSync(descriptor); }
    fs.renameSync(temp, path.join(dir, name));
  } finally {
    try { fs.unlinkSync(temp); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
  }
}
function compactSession(sessionId) {
  if (sessionId === '' || sessionId === null) return null;
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(sessionId)) throw error('compact-channel-session-invalid');
  return sessionId;
}
function compactPrivate(owner, sessionId, create) {
  return hookControlDirectory(owner, ['hook-compaction', digest(sessionId)], create);
}
function compactSignal(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Number.isSafeInteger(raw.recovered_at)
      || raw.recovered_at < 1 || ![raw.milestone, raw.worker].every(value => value == null || typeof value === 'string')) {
    throw error('compact-channel-signal-invalid');
  }
  return { recovered_at: raw.recovered_at, milestone: raw.milestone ?? null, worker: raw.worker ?? null,
    session_id: compactSession(raw.session_id ?? null) };
}
function compactOwnerWrite(owner, allowed, deferred, suppliedGuard) {
  const guard = suppliedGuard === undefined ? currentPublicationGuard(owner) : suppliedGuard;
  if (guard !== undefined) {
    require('./forge-artifact-reconciliation').lock.assertHeld(owner, guard);
    return deferred();
  }
  let entered = false;
  try {
    if (!retainedSidecarHookDeferral(owner) && !observed(owner)) {
      return withMutation(owner, () => {
        entered = true;
        return retainedSidecarHookDeferral(owner) ? deferred() : allowed();
      });
    }
  } catch (cause) {
    if (entered || !['LOCK_BUSY', 'owner-window-busy', 'owner-window-unmeasured', 'sidecar-retirement-readback-pending'].includes(cause.code)) {
      throw cause;
    }
  }
  return deferred();
}
function withCompactSession(owner, sessionId, callback) {
  const dir = compactPrivate(owner, sessionId, true);
  const lock = locks.acquireProcessSync(owner, 'compaction', { processDirectory: dir, retries: 20, backoffMin: 10, backoffMax: 20 });
  try { return callback(dir); } finally { lock.release(); }
}
function recordCompactSignal(owner, value, guard) {
  owner = ownerOf(owner);
  if (!compactDirectory(owner, ['.gsd'])) throw error('compact-channel-path-invalid');
  const signal = compactSignal(value), session = signal.session_id;
  const bytes = Buffer.from(JSON.stringify(signal), 'utf8');
  if (bytes.length > COMPACT_SIGNAL_LIMIT) throw error('compact-channel-signal-invalid');
  return withCompactSession(owner, session, privateDir => compactOwnerWrite(owner, () => {
    const dir = compactDirectory(owner, ['.gsd', 'forge'], true);
    if (session) compactWrite(dir, compactSignalName(session), bytes);
    compactWrite(dir, COMPACT_SIGNAL_FILE, bytes);
    return { deferred: false };
  }, () => {
    compactWrite(privateDir, COMPACT_SIGNAL_FILE, bytes);
    return { deferred: true };
  }, guard));
}
function compactSignalName(session) {
  return 'compact-signal-' + session.replace(/[^\w.\-]/g, '_') + '.json';
}
function backupCompactState(owner, sessionId, guard) {
  owner = ownerOf(owner);
  const session = compactSession(sessionId);
  const gsd = compactDirectory(owner, ['.gsd']);
  if (!gsd) return { backed_up: false };
  const backup = directory => {
    const state = compactRead(gsd, 'STATE.md', COMPACT_BACKUP_LIMIT);
    if (!state) return { backed_up: false };
    compactWrite(directory, COMPACT_BACKUP_FILE, state.bytes);
    return { backed_up: true, deferred: directory !== gsd };
  };
  return compactOwnerWrite(owner, () => backup(gsd), () => backup(compactPrivate(owner, session, true)), guard);
}
function observedCompactSession(sessionId) {
  const session = compactSession(sessionId);
  const { observeHostSession } = require('./forge-runs');
  if (!session || (!observeHostSession('claude', session) && observeHostSession('codex')?.sessionId !== session)) {
    throw error('compact-channel-session-unobserved');
  }
  return session;
}
function compactPending(owner, session, privateDir) {
  const legacy = compactDirectory(owner, ['.gsd', 'forge']);
  const acknowledgement = compactRead(privateDir, 'ack.json');
  const processed = acknowledgement ? JSON.parse(acknowledgement.bytes) : [];
  if (!Array.isArray(processed) || processed.length > 3 || !processed.every(identity => /^[a-f0-9]{64}$/.test(identity))) {
    throw error('compact-channel-ack-invalid');
  }
  const signals = [
    [privateDir, COMPACT_SIGNAL_FILE, false],
    [legacy, compactSignalName(session), true],
    [legacy, COMPACT_SIGNAL_FILE, true],
  ].flatMap(([dir, name, legacyFile]) => {
    const read = compactRead(dir, name);
    if (!read) return [];
    const signal = compactSignal(JSON.parse(read.bytes));
    if (signal.session_id !== session && (signal.session_id !== null || !legacyFile || name !== COMPACT_SIGNAL_FILE)) return [];
    return [{ ...read, signal, dir, name, legacyFile }];
  });
  const pending = signals.filter(row => !processed.includes(row.identity)).sort((a, b) =>
    b.signal.recovered_at - a.signal.recovered_at || b.mtime - a.mtime);
  if (!pending.length) return null;
  const identities = signals.map(row => row.identity);
  return { signals, identities, signal: pending[0].signal, sha256: digest([session, pending[0].identity, identities]) };
}
function peekCompactSignal(owner, sessionId) {
  owner = ownerOf(owner);
  const session = observedCompactSession(sessionId);
  const pending = compactPending(owner, session, compactPrivate(owner, session, false));
  return pending ? { sha256: pending.sha256, signal: pending.signal } : null;
}
function acknowledgeCompactSignal(owner, sessionId, expectedSha256) {
  owner = ownerOf(owner);
  const session = observedCompactSession(sessionId);
  if (!/^[a-f0-9]{64}$/.test(expectedSha256 || '')) throw error('compact-channel-ack-invalid');
  return withCompactSession(owner, session, privateDir => {
    const pending = compactPending(owner, session, privateDir);
    if (!pending || pending.sha256 !== expectedSha256) return { acknowledged: false };
    compactWrite(privateDir, 'ack.json', Buffer.from(JSON.stringify(pending.identities)));
    // Active fences leave the canonical copies intact. The external ACK is
    // enough to consume the exact signal on the next loop iteration.
    compactOwnerWrite(owner, () => {
      for (const row of pending.signals.filter(item => item.legacyFile)) {
        if (compactRead(row.dir, row.name)?.identity === row.identity) fs.unlinkSync(path.join(row.dir, row.name));
      }
    }, () => {});
    return { acknowledged: true };
  });
}
function open(owner,binding,bootEnrollment,sidecarBootRequest){
 owner=ownerOf(owner);
 if(binding&&Object.hasOwn(binding,'native_boot_anchor'))throw error('native-boot-anchor-input-forbidden');
 if(binding&&Object.hasOwn(binding,'sidecar_boot_anchor'))throw error('sidecar-boot-anchor-input-forbidden');
 if(bootEnrollment&&sidecarBootRequest)throw error('owner-window-boot-profile-conflict');
 if(!binding||!['artifact-preparation','unit-execution'].includes(binding.kind)||typeof binding.task_id!=='string'||!binding.task_id||typeof binding.dispatch_id!=='string'||!/^[a-f0-9]{64}$/.test(binding.request_sha256))throw error('owner-window-scope-required');
 if(binding.kind==='unit-execution'&&(!/^execute-task\/T\d+(?:\.\d+)?$/.test(binding.unit_key||'')||typeof binding.lease_generation!=='string'||!binding.lease_generation||!/^[a-f0-9]{64}$/.test(binding.owner_token_sha256||'')||!Number.isSafeInteger(binding.lease_deadline_at)))throw error('owner-window-scope-required');
 return withMutation(owner,()=>{
  if(binding.kind==='unit-execution')assertSidecarDispatchOpen(owner,binding.dispatch_id);
  const boot=bootEnrollment||sidecarBootRequest?require('./forge-native-boot-recovery'):null;
  const admission=bootEnrollment?boot.admitEnrollment(bootEnrollment,{owner,binding:{...binding,owner}}):null;
  const lock=locks.acquireSync(controlRoot(owner),'owner-transport-window',{allowStaleRecovery:false,retries:1});
  try{
   const value={...binding,owner};
   if(admission)value.native_boot_anchor=boot.sealEnrollment(admission,{owner,binding:value,lock});
   if(sidecarBootRequest)value.sidecar_boot_anchor=boot.sealSidecarBootOrigin({owner,request:sidecarBootRequest,binding:value,lock});
   const bytes=Buffer.from(JSON.stringify(value)+'\n');fs.writeFileSync(windowFile(owner),bytes,{flag:'wx',mode:0o600});
   const cap=Object.freeze({});caps.set(cap,{owner,binding:value,binding_sha256:sha(bytes),lock});return cap;
  }catch(e){lock.release();throw e;}
 });
}
function withWindow(cap,action){const entry=held(cap),live=context.getStore();return context.run({owner:entry.owner,cap,guard:live?.owner===entry.owner?live.guard:undefined,mutation:live?.owner===entry.owner&&live.mutation===true,acquisitionBudget:live?.owner===entry.owner?live.acquisitionBudget:undefined},action);}
function attestJoined(challenge,attest){if(typeof attest!=='function')throw error('owner-window-join-attestation-required');let proof;try{proof=attest(challenge);}catch{throw error('owner-window-writer-unproven');}if(!proof||proof.then||proof.challenge_sha256!==digest(challenge)||proof.joined!==true||proof.possible_writers!==0||typeof proof.reference!=='string'||!proof.reference.trim())throw error('owner-window-writer-unproven');return proof.reference;}
function releaseBinding(owner,release){const file=windowFile(owner),bytes=fs.readFileSync(file);fs.unlinkSync(file);try{if(release()!==true)throw error('owner-window-close-conflict');}catch(e){fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});throw e;}}
function close(cap,attest){const entry=held(cap);return withWindow(cap,()=>withMutation(entry.owner,()=>{const challenge={operation:'close-owner-window',owner:entry.owner,binding:entry.binding,binding_sha256:entry.binding_sha256};const reference=attestJoined(challenge,attest);held(cap);releaseBinding(entry.owner,()=>entry.lock.release().ok);caps.delete(cap);return{closed:true,reference};}));}
function recover(owner, expected, attest) {
  owner = ownerOf(owner);
  const { lock } = require('./forge-artifact-reconciliation');
  const inherited = currentPublicationGuard(owner);
  const guard = inherited === undefined ? lock({ owner }) : inherited;
  try {
    // Validate handle ownership first. The orphan window still denies normal
    // owner mutations until its exact retirement proof is consumed below.
    lock.assertHeld(owner, guard);
    assertNoSidecarRetirementIntent(owner);
    const seen = observed(owner);
    if (!seen || seen.sha256 !== expected.sha256) throw error('owner-window-recovery-conflict');
    const meta = locks.status(controlRoot(owner), 'owner-transport-window');
    const row = meta.metadata || meta;
    const challenge = { operation: 'recover-owner-window', owner, binding: seen.binding, binding_sha256: seen.sha256, metadata: meta };
    const reference = typeof attest === 'function' ? attestJoined(challenge, attest)
      : require('./forge-native-boot-recovery').consumeFencedWitness(attest, { owner, seen, metadata: row }).reference;
    lock.assertHeld(owner, guard);
    if (observed(owner)?.sha256 !== seen.sha256) throw error('owner-window-recovery-conflict');
    releaseBinding(owner, () => locks.releaseSync(controlRoot(owner), 'owner-transport-window', row.owner_token, row.generation));
    lock.assertGuard(owner, guard);
    return { recovered: true, reference };
  } finally {
    if (inherited === undefined) guard.release();
  }
}

const SIDECAR_INTENT='sidecar-retirement-intent.json';
function present(file){try{return fs.lstatSync(file);}catch(cause){if(cause.code==='ENOENT')return null;throw cause;}}
function sidecarArchive(owner,dispatchId){return locks.lockPath(controlRoot(owner),'sidecar-retired-'+digest(dispatchId));}
function sidecarPending(owner){return locks.lockPath(controlRoot(owner),'sidecar-retirement-pending.json');}
function assertNoPendingSidecarRetirement(owner){
 if(present(sidecarPending(owner)))throw error('sidecar-retirement-readback-pending');
}
function assertSidecarDispatchOpen(owner,dispatchId){
 if(typeof dispatchId==='string'&&present(sidecarArchive(owner,dispatchId)))throw error('sidecar-retirement-dispatch-retired');
}
function assertNoSidecarRetirementIntent(owner){
 if(present(path.join(path.dirname(windowFile(owner)),SIDECAR_INTENT)))throw error('sidecar-retirement-intent-held');
}
function strictSidecarLockDirectory(directory,metadata,hasIntent){
 const names=['binding.json','metadata.json',...(hasIntent?[SIDECAR_INTENT]:[])];
 if(!locks.matchesDirectoryLayout(directory,metadata.owner_token,names))throw error('sidecar-retirement-lock-unmeasured');
}
function archiveEvidence(file){
 const bytes=require('./forge-owner-window-recovery').readEvidence(file,256*1024);
 if(fs.lstatSync(file).nlink!==1)throw error('sidecar-retirement-lock-unmeasured');
 return bytes;
}
function writeRetirementRecord(file,value){
 const fd=fs.openSync(file,'wx',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function readSidecarArchive(owner,pending){
 const archive=sidecarArchive(owner,pending.dispatch_id),auditFile=path.join(archive,SIDECAR_INTENT);
 const metadata=archiveEvidence(locks.metaPath(archive)),binding=archiveEvidence(path.join(archive,'binding.json')),intent=archiveEvidence(auditFile);
 strictSidecarLockDirectory(archive,JSON.parse(metadata),true);
 if(present(path.dirname(windowFile(owner)))||sha(intent)!==pending.intent_sha256||sha(binding)!==pending.binding_sha256
   ||sha(metadata)!==pending.lock_metadata_sha256)throw error('sidecar-retirement-readback-unmeasured');
 const audit=JSON.parse(intent),view=JSON.parse(binding);
 const actor=require('./forge-runs').observeHostSession('codex');
 if(audit.operation!=='sidecar-milestone-window-retirement-v1'||audit.scope_sha256!==pending.scope_sha256
   ||audit.target?.owner!==owner||view.owner!==owner||view.dispatch_id!==pending.dispatch_id||!actor
   ||roots.digest(actor.sessionId)!==view.host_session_sha256)throw error('sidecar-retirement-readback-unmeasured');
 return{seen:{binding:view,sha256:pending.binding_sha256},metadata:JSON.parse(metadata),audit,auditFile};
}
function finishSidecarArchive(owner,pending){
 const {auditFile}=readSidecarArchive(owner,pending);
 fs.unlinkSync(sidecarPending(owner));
 return{status:'retired',coordination_retired:true,historical_join:'not-observed',original_provider_called:'unknown',audit_file:auditFile,
  binding_sha256:pending.binding_sha256,artifacts_accepted:false,code_completed:false};
}
function pendingSidecarArchive(owner,dispatchId){
 owner=ownerOf(owner);
 if(observed(owner)||!present(sidecarPending(owner)))return null;
 const pending=JSON.parse(archiveEvidence(sidecarPending(owner)));
 if(pending.dispatch_id!==dispatchId)throw error('sidecar-retirement-readback-pending');
 return readSidecarArchive(owner,pending);
}
async function archiveAdministrativeSidecarWindow(owner,permit){
 owner=ownerOf(owner);
 const guard=require('./forge-artifact-reconciliation').lock({owner});
 try{
  return await require('./forge-owner-window-recovery').withAdministrativePermit(owner,permit,guard,({binding,metadata,audit,archived})=>{
  if(archived){
   const pending=JSON.parse(archiveEvidence(sidecarPending(owner)));
   const prior=readSidecarArchive(owner,pending).audit;
   if(prior.scope_sha256!==audit.scope_sha256||prior.boot_ms!==audit.boot_ms||digest(prior.origin)!==digest(audit.origin))throw error('sidecar-retirement-intent-conflict');
   return finishSidecarArchive(owner,pending);
  }
  const lockDir=path.dirname(windowFile(owner)),archive=sidecarArchive(owner,binding.binding.dispatch_id);
  const intent=path.join(lockDir,SIDECAR_INTENT),retained=present(intent);
  strictSidecarLockDirectory(lockDir,metadata,!!retained);
  const bindingBytes=archiveEvidence(windowFile(owner)),metadataBytes=archiveEvidence(locks.metaPath(lockDir));
  if(present(archive)||sha(bindingBytes)!==binding.sha256||digest(JSON.parse(metadataBytes))!==digest(metadata))throw error('sidecar-retirement-observation-changed');
  const journal={...audit,binding_sha256:sha(bindingBytes),lock_metadata_sha256:sha(metadataBytes)};
  if(retained){
   const prior=JSON.parse(archiveEvidence(intent));
   if(prior.operation!==journal.operation||prior.scope_sha256!==journal.scope_sha256||prior.boot_ms!==journal.boot_ms
     ||prior.binding_sha256!==journal.binding_sha256||prior.lock_metadata_sha256!==journal.lock_metadata_sha256
     ||digest(prior.origin)!==digest(journal.origin)||prior.historical_join!=='not-observed')throw error('sidecar-retirement-intent-conflict');
  }else writeRetirementRecord(intent,journal);
  const intentBytes=archiveEvidence(intent);
  const pending={dispatch_id:binding.binding.dispatch_id,scope_sha256:audit.scope_sha256,intent_sha256:sha(intentBytes),
   binding_sha256:sha(bindingBytes),lock_metadata_sha256:sha(metadataBytes)};
  if(present(sidecarPending(owner))){
   if(digest(JSON.parse(archiveEvidence(sidecarPending(owner))))!==digest(pending))throw error('sidecar-retirement-intent-conflict');
  }else writeRetirementRecord(sidecarPending(owner),pending);
  // The journal and original lock move together on the same volume. A durable
  // reader gate covers the interval between the move and verified readback.
  fs.renameSync(lockDir,archive);
  return finishSidecarArchive(owner,pending);
  });
 }finally{guard.release();}
}
// Insert in forge-owner-transport-window.js and add ONLY retireLegacyCoordination to exports.
// Existing recover/close/attestJoined and their join semantics stay byte-identical.
async function retireLegacyCoordination({owner,expected,permit}){
 owner=ownerOf(owner);const recon=require('./forge-artifact-reconciliation'),legacy=require('./forge-legacy-preparation-retirement'),guard=recon.lock({owner});let cap;
 try{
  const proof=await legacy.revalidatePermit(permit,{owner,expected}),seen=observed(owner);if(!seen||seen.sha256!==proof.challenge.scope.binding_sha256)throw error('owner-window-recovery-conflict');const meta=locks.status(controlRoot(owner),'owner-transport-window').metadata;if(!meta?.owner_token||!meta.generation)throw error('owner-window-unmeasured');
  const lock={lockDir:locks.lockPath(controlRoot(owner),'owner-transport-window'),ownerToken:meta.owner_token,generation:meta.generation,release:()=>({ok:locks.releaseSync(controlRoot(owner),'owner-transport-window',meta.owner_token,meta.generation)})};if(!locks.assertOwned(lock))throw error('owner-window-unmeasured');
  // Private capability remains scoped to the existing exact binding/token/generation.
  cap=Object.freeze({});caps.set(cap,{owner,binding:seen.binding,binding_sha256:seen.sha256,lock});const folder=path.join(controlRoot(owner),'legacy-coordination-retirement');if(fs.existsSync(folder)){const s=fs.lstatSync(folder);if(!s.isDirectory()||s.isSymbolicLink())throw error('owner-window-audit-path');}else fs.mkdirSync(folder,{mode:0o700});if(!roots.within(fs.realpathSync.native(controlRoot(owner)),fs.realpathSync.native(folder)))throw error('owner-window-audit-path');
  const auditFile=path.join(folder,proof.challenge.nonce+'.json'),audit={schema_version:1,kind:proof.kind,status:'authorized-current-observation',proof,original_receipt_unchanged:true,code_contents:'unmeasured',historical_join:'not-observed',artifacts_accepted:false,code_completed:false};fs.writeFileSync(auditFile,JSON.stringify(audit,null,2)+'\n',{flag:'wx',mode:0o600});
  const publication=withWindow(cap,()=>withPublicationContext(owner,guard,()=>withMutation(owner,()=>legacy.publishAuthorized(permit,proof))));let coordinationStage='post-publication-check';
  // This primitive restores binding bytes on failure, not a partially removed marker/metadata.
  // Never promote a published cancellation into successful coordination retirement.
  try{held(cap);if(observed(owner)?.sha256!==seen.sha256)throw error('owner-window-recovery-conflict');coordinationStage='coordination-release';releaseBinding(owner,()=>locks.releaseSync(controlRoot(owner),'owner-transport-window',meta.owner_token,meta.generation));}
  catch(error){let disposition='unknown';try{if(observed(owner)?.sha256===seen.sha256)disposition=false;}catch{}audit.status='partial';audit.cancellation_published=true;audit.coordination_retired=disposition;audit.publication=publication;audit.release_diagnostic={stage:coordinationStage,reason_code:'legacy-retirement-release-partial',cause_code:/^[A-Za-z0-9_-]{1,120}$/.test(error.code||'')?error.code:'unknown',automatic_retry_supported:false};let saved=true;try{fs.writeFileSync(auditFile,JSON.stringify(audit,null,2)+'\n',{mode:0o600});}catch{saved=false;}
   return{...publication,status:'partial',closed:false,task_closed:true,cancellation_published:true,coordination_retired:disposition,reason_code:'legacy-retirement-release-partial',release_diagnostic:audit.release_diagnostic,proof_kind:proof.kind,audit_file:auditFile,audit_saved:saved,historical_join:'not-observed',artifacts_accepted:false,code_completed:false,worktree_disposition:'retained'};}
  caps.delete(cap);audit.status='retired';audit.cancellation_published=true;audit.coordination_retired=true;audit.publication=publication;let auditSaved=true;try{fs.writeFileSync(auditFile,JSON.stringify(audit,null,2)+'\n',{mode:0o600});}catch{auditSaved=false;}
  return{...publication,status:'retired',coordination_retired:true,cancellation_published:true,task_closed:true,proof_kind:proof.kind,audit_file:auditFile,audit_saved:auditSaved,historical_join:'not-observed',artifacts_accepted:false,code_completed:false,worktree_disposition:'retained'};
 }finally{if(cap)caps.delete(cap);guard.release();}
}

function metadataOwner(file){
 const parent=path.dirname(path.resolve(file)),forge=path.basename(parent)==='runs'?path.dirname(parent):parent,gsd=path.dirname(forge);
 if(path.basename(forge)!=='forge'||path.basename(gsd)!=='.gsd'||(parent!==forge&&path.basename(parent)!=='runs'))throw error('owner-metadata-path-required');
 return ownerOf(path.dirname(gsd));
}
// Reattachment grants coordination only. All original receipt/input/native
// acceptance validation still runs, and neither accept nor ready releases it.
function coordinatePreparation(request,requestSha,{create=true,operation='accept'}={}){
 const owner=ownerOf(request.contextRoot||request.cwd),active=context.getStore()?.cap;
 if(active){const row=held(active);if(row.owner!==owner||row.binding.task_id!==request.taskId||row.binding.dispatch_id!==request.dispatchId)throw error('owner-window-scope-conflict');return active;}
 const seen=observed(owner),runs=require('./forge-runs'),record=runs.get(owner,request.taskId),actor=runs.observeHostSession(request.hostRuntime,process.env.FORGE_CLAUDE_OWNER_SESSION_ID);
 if(record?.task_retirement)throw error('run-retired');
 if(actor&&record?.host_runtime&&record?.session_id&&(record.host_runtime!==actor.hostRuntime||record.session_id!==actor.sessionId))throw error('owner-window-foreign-owner');
 if(!actor||!record||record.kind!=='task'||record.host_runtime!==actor.hostRuntime||record.session_id!==actor.sessionId){assertMutationAllowed(owner);return null;}
 const scope={kind:'artifact-preparation',coordination:'observed-host-session-v1',task_id:request.taskId,dispatch_id:request.dispatchId,request_sha256:requestSha,host_runtime:actor.hostRuntime,host_session_sha256:sha(actor.sessionId),run_owner_sha256:sha(JSON.stringify({id:record.id,kind:record.kind,host_runtime:record.host_runtime,session_sha256:sha(record.session_id)})),run_record_sha256:sha(fs.readFileSync(runs.runFile(owner,request.taskId)))};
 if(!seen){if(!create)return null;return open(owner,scope);}
 // The raw run hash is initial evidence, not the ownership identity. Volatile
 // heartbeat/PID/continuation updates never become request or artifact authority.
 for(const[key,value]of Object.entries(scope))if(key!=='run_record_sha256'&&seen.binding[key]!==value)throw error('owner-window-coordination-mismatch');
 if(operation==='start'){
  let phase;try{phase=JSON.parse(fs.readFileSync(require('./forge-unit-sidecar').artifactAttemptFiles(request).receiptFile,'utf8')).phase;}catch{}
  if(!['ready','failed'].includes(phase))throw error('owner-window-attempt-in-progress');
 }
 const status=locks.status(controlRoot(owner),'owner-transport-window'),meta=status.metadata;
 if(!meta||!meta.owner_token||!meta.generation)throw error('owner-window-unmeasured');
 const lock={lockDir:locks.lockPath(controlRoot(owner),'owner-transport-window'),ownerToken:meta.owner_token,generation:meta.generation,release:()=>({ok:locks.releaseSync(controlRoot(owner),'owner-transport-window',meta.owner_token,meta.generation)})};
 if(!locks.assertOwned(lock))throw error('owner-window-unmeasured');
 const cap=Object.freeze({});caps.set(cap,{owner,binding:seen.binding,binding_sha256:seen.sha256,lock});return cap;
}
function coordinationResult(cap,result){const row=held(cap);return row.binding.coordination==='observed-host-session-v1'?{...result,owner_window:{status:'held',binding_sha256:row.binding_sha256,settlement:'live-host-join-required'}}:result;}
// The window this very call opened, for a start refused before any attempt:
// no receipt means no started attempt, so no provider, sidecar or native child
// was launched and this process is the only writer, now returning. Anything
// else (a receipt, a reattached window, a provider call) keeps the live-host
// settlement.
function releasePreAttemptRefusal(cap,receiptFile,result){
 const row=held(cap);
 if(row.binding.coordination!=='observed-host-session-v1'||result?.ok===true||result?.provider_called!==false||fs.existsSync(receiptFile))return null;
 const reason=String(result.reason_code||'unknown').slice(0,200);
 return close(cap,challenge=>{if(fs.existsSync(receiptFile))throw error('owner-window-receipt-changed');return{challenge_sha256:digest(challenge),joined:true,possible_writers:0,reference:'pre-attempt-refusal:'+reason+':receipt-absent:same-process'};});
}
function createTransportAdapter(attestStopped){if(typeof attestStopped!=='function')throw error('owner-window-live-host-required');const handle=Object.freeze({});adapters.set(handle,attestStopped);return handle;}
function createObservedPreparationAdapter({hostRuntime,observeWriters,reconcile}={}){
 const runs=require('./forge-runs'),actor=()=>runs.observeHostSession(hostRuntime,process.env.FORGE_CLAUDE_OWNER_SESSION_ID),initial=actor();
 if(!initial||typeof observeWriters!=='function'||typeof reconcile!=='function')throw error('owner-window-live-host-required');
 const unchanged=()=>{if(digest(actor())!==digest(initial))throw error('owner-window-host-session-changed');};
 return createTransportAdapter(challenge=>{
  unchanged();const facts=observeWriters(challenge),checked=reconcile(challenge);unchanged();
  if(!facts||facts.then||checked?.then||facts.coverage_complete!==true||!Array.isArray(facts.writers)||facts.writers.length>1024
   ||facts.writers.some(row=>row?.state!=='joined'||typeof row.reference!=='string'||!row.reference.trim()||row.reference.length>2048))throw error('owner-window-writer-unproven');
  return{...facts,challenge_sha256:digest(challenge),reconciled:checked?.reconciled===true,reconciliation_reference:checked?.reference};
 });
}
async function protectPreparation(request,adapter,action){
 const attest=adapters.get(adapter);if(!attest)throw error('owner-window-live-host-required');
 const owner=ownerOf(request.contextRoot||request.cwd),current=context.getStore()?.cap;
 if(current){const existing=held(current);if(existing.owner!==owner||existing.binding.task_id!==request.taskId||existing.binding.dispatch_id!==request.dispatchId)throw error('owner-window-scope-conflict');return action();}
 const binding={kind:'artifact-preparation',task_id:request.taskId,dispatch_id:request.dispatchId,request_sha256:sha(JSON.stringify(request))},cap=open(owner,binding);
 const settle=()=>close(cap,attest);
 const execute=async callback=>{try{const result=await withWindow(cap,callback);settle();return result;}catch(e){if(caps.has(cap)){try{settle();}catch(secondary){e.owner_window={status:'held',reason_code:secondary.code||'owner-window-writer-unproven',binding_sha256:held(cap).binding_sha256};}}throw e;}};
 try{
  const result=await withWindow(cap,action);
  if(result?.ok===true&&['invoke-native','invoke-sidecar'].includes(result.action)){
   const invoke=result.invoke;let consumed=false;
   return{...result,invoke:callback=>{if(consumed)throw error('owner-window-handoff-consumed');consumed=true;return execute(()=>typeof invoke==='function'?invoke(callback):callback(result.delivery_request));}};
  }
  settle();return result;
 }catch(e){if(caps.has(cap)){try{settle();}catch(secondary){e.owner_window={status:'held',reason_code:secondary.code||'owner-window-writer-unproven',binding_sha256:held(cap).binding_sha256};}}throw e;}
}
// CLI custody is observed here; host tools still require a real live bridge.
// Only this current observed-session cap can seal the first before-provider state.
// The receipt carries DATA; the existing opaque cap/binding retains its digest.
function retainPreparationCodeState(request){
 const cap=context.getStore()?.cap;if(!cap||request.scope!=='standalone-task'||request.route?.worker_mode!=='native')return null;
 const entry=held(cap);if(entry.binding.coordination!=='observed-host-session-v1')return null;
 const requestSha=request.preparationRequestFingerprint;
 if(entry.owner!==ownerOf(request.contextRoot||request.cwd)||entry.binding.kind!=='artifact-preparation'
  ||entry.binding.task_id!==request.taskId||entry.binding.dispatch_id!==request.dispatchId
  ||typeof requestSha!=='string'||entry.binding.request_sha256!==requestSha)throw error('owner-window-coordination-mismatch');
 const receiptFile=require('./forge-unit-sidecar').artifactAttemptFiles(request).receiptFile;
 if(fs.existsSync(receiptFile)||Object.hasOwn(entry.binding,'preparation_code_state_sha256'))throw error('owner-window-code-state-already-sealed');
 const generation=entry.lock.generation;if(typeof generation!=='string'||!generation)throw error('owner-window-unmeasured');
 const before={schema_version:1,kind:'preparation-code-state-v1',original_binding_sha256:entry.binding_sha256,
  request_sha256:requestSha,dispatch_id:request.dispatchId,generation,
  state:require('./forge-owner-window-recovery').measurePreparationCodeState({owner:entry.owner,request})};
 const beforeSha=roots.digest(before),next={...entry.binding,preparation_code_state_sha256:beforeSha},bytes=Buffer.from(JSON.stringify(next)+'\n');
 return withMutation(entry.owner,()=>{
  held(cap);if(fs.existsSync(receiptFile)||Object.hasOwn(entry.binding,'preparation_code_state_sha256'))throw error('owner-window-code-state-already-sealed');
  const file=windowFile(entry.owner),temp=file+'.'+crypto.randomUUID()+'.next';
  fs.writeFileSync(temp,bytes,{flag:'wx',mode:0o600});
  try{held(cap);if(fs.existsSync(receiptFile))throw error('owner-window-code-state-already-sealed');fs.renameSync(temp,file);}
  catch(e){try{if(fs.existsSync(temp)&&sha(fs.readFileSync(temp))===sha(bytes))fs.unlinkSync(temp);}catch{}throw e;}
  // Same opaque cap and same token/generation; all following held() calls see
  // exactly the binding just written. No imported JSON can create this seal.
  entry.binding=next;entry.binding_sha256=sha(bytes);held(cap);return before;
 });
}
function assertPreparationCodeState(entry,request,before){
 if(!before||typeof before!=='object'||Array.isArray(before)
  ||Object.keys(before).sort().join(',')!=='dispatch_id,generation,kind,original_binding_sha256,request_sha256,schema_version,state'
  ||before.schema_version!==1||before.kind!=='preparation-code-state-v1'
  ||before.request_sha256!==entry.binding.request_sha256||before.dispatch_id!==entry.binding.dispatch_id
  ||before.generation!==entry.lock.generation||roots.digest(before)!==entry.binding.preparation_code_state_sha256)throw error('owner-window-code-roots-unmeasured');
 const {preparation_code_state_sha256:_seal,...original}=entry.binding;
 if(before.original_binding_sha256!==sha(Buffer.from(JSON.stringify(original)+'\n')))throw error('owner-window-code-roots-unmeasured');
 const current=require('./forge-owner-window-recovery').measurePreparationCodeState({owner:entry.owner,request});
 if(roots.digest(current)!==roots.digest(before.state))throw error('owner-window-code-roots-drift');
 return{before_sha256:roots.digest(before),current_state_sha256:roots.digest(current),state:current,generation:entry.lock.generation};
}

async function settlePreparationInside(rawRequest,adapter,cliJoins){
 const attest=adapters.get(adapter);if(!attest)throw error('owner-window-live-host-required');
 const prep=require('./forge-task-preparation'),request=prep.validateRequest(rawRequest),fingerprint=prep.preparationRequestFingerprint(request);
 const cap=coordinatePreparation(request,fingerprint,{create:false,operation:'settle'});
 if(!cap)throw error('owner-window-coordination-required');
 const entry=held(cap);if(entry.binding.coordination!=='observed-host-session-v1'||entry.binding.request_sha256!==fingerprint)throw error('owner-window-coordination-mismatch');
 const file=require('./forge-unit-sidecar').artifactAttemptFiles(request).receiptFile;
 const read=()=>{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw error('owner-window-receipt-untrusted');return fs.readFileSync(file);};
 // A start refused before its attempt existed (e.g. an invalid continuation)
 // never created a receipt. Without this branch the window stayed held with no
 // same-session exit: settle needed a receipt and recover refers back to settle.
 // The live host still has to attest that every possible writer has joined.
 if(!fs.existsSync(file)){
  const absent={file,state:'absent'};
  attestJoined({operation:'join-cli-settlement-no-attempt',owner:entry.owner,binding_sha256:entry.binding_sha256,request_sha256:fingerprint,receipt:absent,cli_joins:cliJoins},attest);
  return close(cap,challenge=>{
   if(fs.existsSync(file))throw error('owner-window-receipt-changed');
   const reference=attestJoined({...challenge,operation:'settle-cli-preparation-no-attempt',request_sha256:fingerprint,receipt:absent,cli_joins:cliJoins},attest);
   if(fs.existsSync(file))throw error('owner-window-receipt-changed');
   return{challenge_sha256:digest(challenge),joined:true,possible_writers:0,reference};
  });
 }
 const bytes=read(),receipt=JSON.parse(bytes);
 if(receipt.phase==='failed'&&require('./forge-preparation-custody-profile').eligible(receipt)){
  const recovery=require('./forge-owner-window-recovery'),current=recovery.capture({owner:entry.owner,request:rawRequest});
  if(!current.scope||current.scope.request_sha256!==fingerprint)throw error('owner-window-coordination-mismatch');
  if(current.scope.measurement_profile!==require('./forge-preparation-custody-profile').PROFILE)throw error('owner-window-saved-candidate-retained');
  const bound={operation:'settle-cli-preparation-failure',owner:entry.owner,binding_sha256:entry.binding_sha256,request_sha256:fingerprint,
   receipt_sha256:sha(bytes),scope_sha256:current.observation_sha256,scope:current.scope,cli_joins:cliJoins};
  const proof=attest(freezeTree(bound));
  require('./forge-preparation-custody-profile').assertLiveProof(current.scope,proof);
  const reference=attestJoined(bound,()=>proof);
  if(proof.reconciled!==true||typeof proof.reconciliation_reference!=='string'||!proof.reconciliation_reference.trim()||proof.reconciliation_reference.length>2048)throw error('owner-window-reconciliation-required');
  const unchanged=()=>{if(!read().equals(bytes)||recovery.capture({owner:entry.owner,request:rawRequest}).observation_sha256!==current.observation_sha256)throw error('owner-window-recovery-conflict');};
  unchanged();
  return close(cap,challenge=>{
   unchanged();
   return{challenge_sha256:digest(challenge),joined:true,possible_writers:0,reference};
  });
 }
 // A native preparation whose worker ran but whose result the owner refused
 // (receipt failed, operator-required) had no same-session exit: settle needed
 // a ready receipt and recover refers back to settle. Release only when no
 // candidate is retained, the declared artifacts and the protected owner surface
 // still match the pre-attempt snapshot, and the live host proves the join and
 // reconciliation of every possible writer.
 if(receipt.phase==='failed'&&receipt.failure?.provider_called===true&&receipt.failure.recovery==='operator-required'){
  if(receipt.request_fingerprint!==fingerprint||receipt.dispatch_id!==request.dispatchId)throw error('owner-window-coordination-mismatch');
  if(['result','returned','saved_result','saved_candidate','candidate','provisional_terminal'].some(key=>receipt[key]!==undefined&&receipt[key]!==null))throw error('owner-window-saved-candidate-retained');
  // No legacy backfill: only a before-provider seal in this same cap/generation
  // permits equality checks of explicit or implicit code roots.
  const codeState=assertPreparationCodeState(entry,request,receipt.preparation_code_state);
  if(!receipt.preparation_surface||!receipt.before_state||typeof receipt.before_state!=='object')throw error('owner-window-writer-unproven');
  if(receipt.preparation_surface_drift)throw error('owner-window-surface-drift');
  const root=fs.realpathSync.native(request.contextRoot||request.cwd);
  const untouched=()=>{
   assertPreparationCodeState(entry,request,receipt.preparation_code_state);
   for(const[relative,before]of Object.entries(receipt.before_state)){
    const target=path.resolve(root,relative);if(path.isAbsolute(relative)||!roots.within(root,target))throw error('owner-window-writer-unproven');
    const now=fs.existsSync(target)?sha(fs.readFileSync(target)):null;
    if((before===null)!==(now===null)||(before!==null&&before.hash!==now))throw error('owner-window-surface-drift');
   }
   if(JSON.stringify(require('./forge-task-execution').protectedSnapshot(root))!==JSON.stringify(receipt.preparation_surface))throw error('owner-window-surface-drift');
   if(!read().equals(bytes))throw error('owner-window-receipt-changed');
  };
  untouched();
  const bound={operation:'settle-cli-preparation-refused-attempt',owner:entry.owner,binding_sha256:entry.binding_sha256,request_sha256:fingerprint,
   receipt_sha256:sha(bytes),reason_code:receipt.failure.reason_code||null,code_state:codeState,cli_joins:cliJoins};
  const proof=attest(freezeTree(bound));
  const reference=attestJoined(bound,()=>proof);
  if(proof.reconciled!==true||typeof proof.reconciliation_reference!=='string'||!proof.reconciliation_reference.trim()||proof.reconciliation_reference.length>2048)throw error('owner-window-reconciliation-required');
  untouched();
  return close(cap,challenge=>{
   untouched();
   return{challenge_sha256:digest(challenge),joined:true,possible_writers:0,reference};
  });
 }
 if(receipt.phase!=='ready'||receipt.request_fingerprint!==fingerprint||receipt.dispatch_id!==request.dispatchId)throw error('owner-window-terminal-receipt-required');
 // A ready flag cannot authorize release. Reuse canonical replay validation,
 // then obtain a live proof bound to request, exact receipt and CLI closes.
 attestJoined({operation:'join-cli-settlement',owner:entry.owner,binding_sha256:entry.binding_sha256,request_sha256:fingerprint,receipt_sha256:sha(bytes),cli_joins:cliJoins},attest);
 const replay=await withWindow(cap,()=>prep.startStandaloneTaskPreparation(rawRequest));
 if(replay.ok!==true||replay.action!=='complete')throw error(replay.reason_code||'owner-window-replay-refused');
 if(!read().equals(bytes))throw error('owner-window-receipt-changed');
 return close(cap,challenge=>{
  const bound={...challenge,operation:'settle-cli-preparation',request_sha256:fingerprint,receipt:{file,sha256:sha(bytes),phase:receipt.phase},cli_joins:cliJoins};
  const reference=attestJoined(bound,attest);
  if(!read().equals(bytes))throw error('owner-window-receipt-changed');
  return{challenge_sha256:digest(challenge),joined:true,possible_writers:0,reference};
 });
}
async function settlePreparation(rawRequest,adapter){return settlePreparationInside(rawRequest,adapter,[]);}
async function settleFailedPreparation(rawRequest,adapter,cliJoins=[]){
 const request=require('./forge-task-preparation').validateRequest(rawRequest),file=require('./forge-unit-sidecar').artifactAttemptFiles(request).receiptFile;
 const receipt=JSON.parse(require('./forge-owner-window-recovery').readEvidence(file,8*1024*1024));
 if(!require('./forge-preparation-custody-profile').eligible(receipt))throw error('owner-window-no-invocation-scope-required');
 return settlePreparationInside(rawRequest,adapter,cliJoins);
}
function freezeTree(value){if(value&&typeof value==='object'){for(const nested of Object.values(value))freezeTree(nested);Object.freeze(value);}return value;}
async function runCliPreparation(requestFile,{acceptanceFile,invokeNative,ownerTransportAdapter}={}){
 const attest=adapters.get(ownerTransportAdapter);
 // Refuse before opening a window if this host cannot supply actual callbacks.
 if(!attest||typeof invokeNative!=='function')throw error('owner-window-live-host-required');
 const prep=require('./forge-task-preparation'),source=fs.readFileSync(requestFile),raw=JSON.parse(source),request=prep.validateRequest(raw),owner=ownerOf(request.contextRoot||request.cwd);
 const codeRoots=request.execution_contract?.code_roots||[{id:'primary',path:request.cwd}],xllm=require('./forge-xllm');
 for(const root of [owner,...codeRoots.map(row=>row.path)])xllm.validateResultFileTarget(acceptanceFile,root);
 if(fs.existsSync(acceptanceFile))throw error('owner-window-acceptance-exists');
 const unchanged=()=>{if(!fs.readFileSync(requestFile).equals(source))throw error('owner-window-request-changed');};
 const cliJoins=[];
 const cli=args=>new Promise((resolve,reject)=>{
  unchanged();const child=require('child_process').spawn(process.execPath,[path.join(__dirname,'forge-task-preparation.js'),...args],{env:{...process.env},stdio:['ignore','pipe','pipe'],windowsHide:true});let stdout='',stderr='',spawnError;
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',bytes=>{stdout+=bytes;});child.stderr.on('data',bytes=>{stderr+=bytes;});child.once('error',e=>{spawnError=e;});
  child.once('close',(status,signal)=>{try{unchanged();cliJoins.push({mode:args[0],pid:child.pid,status,signal,closed:true,stdout_sha256:sha(stdout),stderr_sha256:sha(stderr)});if(spawnError)throw spawnError;const result=JSON.parse(stdout.trim());resolve({status,result});}catch(e){reject(e);}});
 });
 const first=await cli(['--start',requestFile]),started=first.result;
 const settleFailure=async result=>{
  if(!observed(owner))return result;
  try{const settlement=await settleFailedPreparation(raw,ownerTransportAdapter,cliJoins);return{...result,owner_window:{status:'closed',reference:settlement.reference}};}
  catch(e){return{...result,owner_window:{status:'held',reason_code:e.code||'owner-window-writer-unproven',settlement:'live-host-join-required'}};}
 };
 if(first.status!==0||started.ok!==true)return settleFailure(started);
 if(started.action==='complete'){
  const settlement=observed(owner)?await settlePreparationInside(raw,ownerTransportAdapter,cliJoins):null;
  return{...started,...(settlement?{owner_window:{status:'closed',reference:settlement.reference}}:{})};
 }
 if(started.action!=='invoke-native')throw error('owner-window-use-canonical-sidecar-continuation');
 const invocation=freezeTree(started.invocation),guard=require('./forge-native-readonly-guard');
 const baseline=request.hostRuntime==='codex'?guard.captureBaseline({owner,codeRoots,mode:'code-only'}):null;
 let packet;
 if(baseline&&baseline.ok!==true){
  packet={route:started.route,nativeFailure:{reason_code:baseline.reason,provider_called:false}};
 }else try{const outcome=await invokeNative(invocation);if(outcome?.providerCalled!==true||!Object.prototype.hasOwnProperty.call(outcome,'rawResult'))throw error('native-host-provider-start-unproven');packet={route:started.route,rawResult:outcome.rawResult,invocationTelemetry:invocation.telemetry,providerCalled:true};}
 catch(e){const called=[true,false,'unknown'].includes(e.provider_called)?e.provider_called:'unknown';packet={route:started.route,nativeFailure:{reason_code:/^[a-z0-9-]{1,80}$/.test(e.code||'')?e.code:'native-host-invocation-failed',provider_called:called,...(called===true?{telemetry:invocation.telemetry}:{})}};}
 unchanged();
 // Callback completion and receipt state are insufficient. The opaque adapter
 // must attest all possible writers, including the actual native descendants.
 attestJoined({operation:'join-cli-native-preparation',owner,task_id:request.taskId,dispatch_id:request.dispatchId,request_sha256:prep.preparationRequestFingerprint(request),invocation_sha256:digest(invocation),cli_joins:cliJoins},attest);
 if(baseline?.ok===true){const check=guard.verifyBaseline(baseline.baseline,{writerStopped:true});if(check.ok!==true)packet={route:started.route,nativeFailure:{reason_code:check.reason||'native-readonly-surface-changed',provider_called:true,telemetry:invocation.telemetry}};}
 for(const root of [owner,...codeRoots.map(row=>row.path)])xllm.validateResultFileTarget(acceptanceFile,root);
 fs.writeFileSync(acceptanceFile,JSON.stringify(packet)+'\n',{flag:'wx',mode:0o600});
 const second=await cli(['--accept-native',requestFile,acceptanceFile]);
 if(second.status!==0||second.result.ok!==true)return settleFailure(second.result);
 const settlement=observed(owner)?await settlePreparationInside(raw,ownerTransportAdapter,cliJoins):null;
 return{...second.result,...(settlement?{owner_window:{status:'closed',reference:settlement.reference}}:{})};
}

function ensureTask(owner,taskId){const ids=require('./forge-ids');if(!ids.isValid(taskId)||ids.entityKind(taskId)!=='task'||/[\\/\0]/.test(taskId))throw error('owner-task-id-required');return withMutation(owner,()=>{let directory=ownerOf(owner);for(const part of ['.gsd','tasks',taskId]){directory=path.join(directory,part);if(fs.existsSync(directory)){const stat=fs.lstatSync(directory);if(stat.isSymbolicLink()||!stat.isDirectory())throw error('owner-task-path-untrusted');}else{if(part==='.gsd')throw error('owner-project-required');fs.mkdirSync(directory);}}return{directory,created:true};});}
function writeBrief(owner,taskId,bytes){return withMutation(owner,()=>{const ensured=ensureTask(owner,taskId),file=path.join(ensured.directory,taskId+'-BRIEF.md');if(fs.existsSync(file)){const stat=fs.lstatSync(file);if(stat.isSymbolicLink()||!stat.isFile())throw error('owner-task-path-untrusted');if(!fs.readFileSync(file).equals(bytes))throw error('owner-brief-exists');return{file,unchanged:true};}fs.writeFileSync(file,bytes,{flag:'wx'});return{file,created:true};});}
module.exports={retireLegacyCoordination,open,withWindow,withMutation,assertMutationAllowed,currentPublicationGuard,withPublicationContext,close,recover,observed,controlRoot,metadataOwner,coordinatePreparation,coordinationResult,releasePreAttemptRefusal,createTransportAdapter,createObservedPreparationAdapter,protectPreparation,retainPreparationCodeState,settlePreparation,settleFailedPreparation,runCliPreparation,ensureTask,writeBrief,appendHookEvidence,archiveAdministrativeSidecarWindow,pendingSidecarArchive,assertSidecarDispatchOpen,assertNoPendingSidecarRetirement};
Object.assign(module.exports, { recordCompactSignal, backupCompactState, peekCompactSignal, acknowledgeCompactSignal,
  markRetainedSidecarRecovery, readRetainedSidecarRecovery, clearRetainedSidecarRecovery });
if (require.main === module) {
  try {
    const [mode, owner, identity, value, extra] = process.argv.slice(2);
    let result;
    if (mode === '--ensure-task' && !value) result = ensureTask(owner, identity);
    else if (mode === '--write-brief' && value) result = writeBrief(owner, identity, fs.readFileSync(value));
    else if (mode === '--peek-compact' && !value) result = peekCompactSignal(owner, identity);
    else if (mode === '--ack-compact' && value && !extra) result = acknowledgeCompactSignal(owner, identity, value);
    else throw error('owner-window-usage');
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, reason_code: e.code || 'owner-window-failed', provider_called: false }) + '\n');
    process.exitCode = 1;
  }
}
