'use strict';
// A new local kernel epoch is a distinct coordination proof, never Native join.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process');
const roots=require('./forge-code-roots'),digest=roots.digest,DOMAIN='forge-native-boot-anchor-v1',MARGIN_MS=2000;
const enrollments=new WeakMap(),admissions=new WeakMap(),witnesses=new WeakMap();
function fail(code){throw Object.assign(new Error(code),{code});}
function check(ok,code){if(!ok)fail(code);}
function sha(b){return crypto.createHash('sha256').update(b).digest('hex');}
function closed(value,keys,code){check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===keys.slice().sort().join(','),code);}
const OS_SCRIPT=String.raw`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$p=[Console]::In.ReadToEnd()|ConvertFrom-Json
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class ForgeBootClock { [DllImport("kernel32.dll")] public static extern ulong GetTickCount64(); }'
Add-Type -AssemblyName System.Security
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
function Physical([string]$file){$cursor=[IO.Path]::GetFullPath($file);while($null -ne $cursor){if(([int][IO.File]::GetAttributes($cursor)-band 0x400)-ne 0){throw 'reparse'};$parent=[IO.Directory]::GetParent($cursor);$cursor=if($null-eq$parent){$null}else{$parent.FullName}}}
function PrivateAcl([string]$file,[bool]$directory){Physical $file;$acl=Get-Acl -LiteralPath $file;$owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]);if($owner.Value-cne$sid.Value){throw 'owner'};if($directory-and-not$acl.AreAccessRulesProtected){throw 'inheritance'};$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));if($rules.Count-eq 0){throw 'empty-acl'};foreach($rule in $rules){if($rule.IdentityReference.Value-cne$sid.Value-or$rule.AccessControlType-cne[Security.AccessControl.AccessControlType]::Allow){throw 'acl'}}}
if($p.op-ceq 'key'){
 $base=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData);Physical $base
 $dir=[IO.Path]::Combine($base,'ForgeAgentNativeBoot-v1')
 if(-not[IO.Directory]::Exists($dir)){if(-not$p.create){throw 'key-missing'};[IO.Directory]::CreateDirectory($dir)|Out-Null;$acl=[Security.AccessControl.DirectorySecurity]::new();$acl.SetOwner($sid);$acl.SetAccessRuleProtection($true,$false);$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'));[IO.Directory]::SetAccessControl($dir,$acl)}
 PrivateAcl $dir $true;$file=[IO.Path]::Combine($dir,'key.dpapi')
 if(-not[IO.File]::Exists($file)){if(-not$p.create){throw 'key-missing'};$key=[byte[]]::new(32);$rng=[Security.Cryptography.RandomNumberGenerator]::Create();try{$rng.GetBytes($key)}finally{$rng.Dispose()};$blob=[Security.Cryptography.ProtectedData]::Protect($key,$null,[Security.Cryptography.DataProtectionScope]::LocalMachine);$stream=[IO.File]::Open($file,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$stream.Write($blob,0,$blob.Length);$stream.Flush($true)}finally{$stream.Dispose()};[Array]::Clear($key,0,$key.Length)}
 PrivateAcl $file $false;$info=Get-Item -LiteralPath $file;if($info.Length-le 0-or$info.Length-gt 16384){throw 'key-size'};$blob=[IO.File]::ReadAllBytes($file);$key=[Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[Security.Cryptography.DataProtectionScope]::LocalMachine);if($key.Length-ne 32){throw 'key-size'};try{[Console]::Out.Write((@{key=[Convert]::ToBase64String($key);sid=$sid.Value;directory=$dir}|ConvertTo-Json -Compress))}finally{[Array]::Clear($key,0,$key.Length)};exit 0
}
if($p.op-cne 'observe'){throw 'action'}
$hklm=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryView]::Registry64)
$reg=$hklm.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters')
try{if($null-eq$reg-or$reg.GetValueKind('BootId')-ne[Microsoft.Win32.RegistryValueKind]::DWord){throw 'boot-id'};$boot1=[uint32]$reg.GetValue('BootId');$tick1=[ForgeBootClock]::GetTickCount64()
 $m=Get-CimInstance -ClassName Win32_ComputerSystemProduct -Property UUID
 $d=@(Get-CimInstance -ClassName Win32_LogicalDisk -Property DeviceID,DriveType,VolumeSerialNumber,FileSystem|ForEach-Object{@{drive=$_.DeviceID;type=[int]$_.DriveType;serial=$_.VolumeSerialNumber;filesystem=$_.FileSystem}})
 $r=@(foreach($item in $p.paths){$value=[IO.Path]::GetFullPath([string]$item);$a=[Collections.Generic.List[object]]::new();$cursor=$value;while($null-ne$cursor){$a.Add(@{path=$cursor;attributes=[int][IO.File]::GetAttributes($cursor)});$parent=[IO.Directory]::GetParent($cursor);$cursor=if($null-eq$parent){$null}else{$parent.FullName}};@{path=$value;ancestors=$a.ToArray()}})
 $ps=@(foreach($pidValue in @($p.host_pid,$p.owner_pid)|Select-Object -Unique){if([int]$pidValue-gt 0){$v=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$pidValue);if($null-eq$v){throw 'process'};$s=Invoke-CimMethod -InputObject $v -MethodName GetOwnerSid;if($s.ReturnValue-ne 0){throw 'process-owner'};@{pid=[int]$v.ProcessId;started=$v.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString();sid=[string]$s.Sid}}})
 $tick2=[ForgeBootClock]::GetTickCount64();$boot2=[uint32]$reg.GetValue('BootId')
 [Console]::Out.Write((@{boot_before=$boot1;boot_after=$boot2;uptime_before=$tick1.ToString();uptime_after=$tick2.ToString();machine=$m.UUID;sid=$sid.Value;drives=$d;roots=$r;processes=$ps}|ConvertTo-Json -Compress -Depth 8))
}finally{if($null-ne$reg){$reg.Dispose()};$hklm.Dispose()}`;
function trustedWindowsRuntime(){
 check(process.platform==='win32'&&['x64','arm64'].includes(process.arch)&&process.report&&typeof process.report.getReport==='function','native-boot-system-runtime-unmeasured');
 check(process.execArgv.length===0&&!Object.entries(process.env).some(([k,v])=>['node_options','node_path'].includes(k.toLowerCase())&&v),'native-boot-source-runtime-overridden');
 // The OS loader's mapped KnownDLLs locate the actual system directory. No
 // caller environment, PATH, FORGE_HOME or imported JSON chooses this binary.
 const loaded=process.report.getReport().sharedObjects;check(Array.isArray(loaded),'native-boot-system-runtime-unmeasured');
 const find=name=>{const matches=loaded.filter(p=>typeof p==='string'&&path.isAbsolute(p)&&path.basename(p).toLowerCase()===name);check(matches.length===1,'native-boot-system-runtime-unmeasured');return matches[0];},kernel=find('kernel32.dll'),nt=find('ntdll.dll'),system=path.dirname(kernel);
 check(path.basename(system).toLowerCase()==='system32'&&path.dirname(nt).toLowerCase()===system.toLowerCase(),'native-boot-system-runtime-unmeasured');
 const root=path.dirname(system),exe=path.join(system,'WindowsPowerShell/v1.0/powershell.exe');for(const target of [kernel,nt,exe]){let cursor=path.parse(target).root;for(const part of target.slice(cursor.length).split(path.sep)){cursor=path.join(cursor,part);check(!fs.lstatSync(cursor).isSymbolicLink(),'native-boot-system-runtime-link');}check(fs.lstatSync(target).isFile(),'native-boot-system-runtime-unmeasured');}
 const env={};for(const[k,v]of Object.entries(process.env))if(!['psmodulepath','systemroot','windir'].includes(k.toLowerCase()))env[k]=v;env.SystemRoot=root;env.windir=root;env.PSModulePath=path.join(system,'WindowsPowerShell/v1.0/Modules');return{exe,env};
}
function osCall(packet){
 check(process.platform==='win32','native-boot-platform-unsupported');
 const {exe,env}=trustedWindowsRuntime();
 const result=cp.spawnSync(exe,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(OS_SCRIPT,'utf16le').toString('base64')],{cwd:path.dirname(exe),input:JSON.stringify(packet),encoding:'utf8',env,stdio:['pipe','pipe','pipe'],timeout:20000,maxBuffer:1024*1024,windowsHide:true});
 check(!result.error&&result.status===0&&!result.signal,'native-boot-os-observation-required');let value;try{value=JSON.parse(result.stdout.replace(/^\uFEFF/,''));}catch{fail('native-boot-os-observation-invalid');}return value;
}
function rootScope(owner,request,directory){const contract=roots.validateContract(request.execution_contract,{owner,revalidate:true});check(typeof directory==='string'&&path.isAbsolute(directory),'native-boot-relay-directory-required');return{owner,code_states:[...contract.code_roots.map(r=>({path:r.path})),{path:directory}],contract};}
function observe(scope,hostPID=0){
 const policy=require('./forge-legacy-preparation-retirement')._policy,paths=policy.rootPaths(scope),raw=osCall({op:'observe',paths,host_pid:hostPID,owner_pid:process.pid});
 closed(raw,['boot_before','boot_after','uptime_before','uptime_after','machine','sid','drives','roots','processes'],'native-boot-os-observation-invalid');
 check(Number.isInteger(raw.boot_before)&&raw.boot_before>0&&raw.boot_before<=0xffffffff&&raw.boot_before===raw.boot_after,'native-boot-epoch-ambiguous');
 check(/^\d{1,20}$/.test(raw.uptime_before)&&/^\d{1,20}$/.test(raw.uptime_after)&&BigInt(raw.uptime_after)>=BigInt(raw.uptime_before),'native-boot-uptime-unmeasured');
 check(typeof raw.machine==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(raw.machine)&&!/^(?:0|-)+$|^(?:f|-)+$/i.test(raw.machine),'native-boot-machine-unmeasured');
 check(typeof raw.sid==='string'&&/^S-1-\d+(?:-\d+)+$/.test(raw.sid),'native-boot-user-unmeasured');
 const drives=raw.drives.map(v=>({drive:String(v.drive).toUpperCase(),type:v.type,volume_sha256:typeof v.serial==='string'&&v.serial.trim()?sha(v.serial):null,filesystem:typeof v.filesystem==='string'?v.filesystem.toUpperCase():null}));
 const measured=policy.measureLocalRoots(scope,{drives,roots:raw.roots});
 return{machine_sha256:sha(raw.machine.toLowerCase()),sid_sha256:sha(raw.sid),boot_id:raw.boot_before,uptime_ms:raw.uptime_before,root_identity_sha256:digest(measured),processes:raw.processes};
}
function key(create,sid){const raw=osCall({op:'key',create});closed(raw,['key','sid','directory'],'native-boot-key-invalid');check(sha(raw.sid)===sid&&typeof raw.key==='string','native-boot-key-user-mismatch');const value=Buffer.from(raw.key,'base64');check(value.length===32&&value.toString('base64')===raw.key,'native-boot-key-invalid');return value;}
function mac(secret,payload){return crypto.createHmac('sha256',secret).update(JSON.stringify({domain:DOMAIN,payload})).digest('hex');}
function processFact(facts,pid){const found=facts.processes.filter(v=>v.pid===pid);check(found.length===1&&typeof found[0].started==='string'&&/^\d+$/.test(found[0].started)&&sha(found[0].sid)===facts.sid_sha256,'native-boot-process-unmeasured');return found[0];}
function createEnrollment(profileHandle,request){
 const profile=require('./forge-native-host-profile'),admitted=profile.assertActivityAdmission(profileHandle,request);
 if(admitted.profile_id!=='claude-agent-files-foreground-v1')return null;
 check(admitted.live_relay_reference&&request.route?.host_runtime==='claude'&&request.route?.worker_mode==='native','native-boot-enrollment-required');
 const owner=roots.realDirectory(request.contextRoot),scope=rootScope(owner,request,admitted.live_relay_reference.directory),hostPID=Number(process.env.FORGE_NATIVE_HOST_PID),facts=observe(scope,hostPID),host=processFact(facts,hostPID),self=processFact(facts,process.pid);
 check(host.started===process.env.FORGE_NATIVE_HOST_STARTED,'native-boot-original-host-changed');profile.assertActivityAdmission(profileHandle,request);
 const handle=Object.freeze({});enrollments.set(handle,{profileHandle,request:structuredClone(request),owner,scope,facts,host,self,relay:structuredClone(admitted.live_relay_reference)});return handle;
}
// Admission (profile, live relay, process facts) runs under the owner mutation guard but BEFORE
// the window lock exists: the profile read prelude re-enters withMutation, and a lock directory
// without its binding.json is an unmeasured window. Sealing after the lock is pure.
function admitEnrollment(handle,{owner,binding}){
 const entry=enrollments.get(handle);check(entry&&entry.owner===roots.realDirectory(owner),'native-boot-enrollment-required');enrollments.delete(handle);
 const guard=require('./forge-owner-transport-window').currentPublicationGuard(owner,true);
 require('./forge-artifact-reconciliation').lock.assertGuard(owner,guard);
 const admitted=require('./forge-native-host-profile').assertActivityAdmission(entry.profileHandle,entry.request);
 check(digest(admitted.live_relay_reference)===digest(entry.relay)&&binding.kind==='unit-execution'&&binding.coordination==='native-host-profile-v1'&&binding.request_sha256===digest(entry.request)&&binding.dispatch_id===entry.request.dispatchId&&digest(binding.native_host_relay)===digest(entry.relay),'native-boot-enrollment-binding');
 const facts=observe(entry.scope,entry.host.pid),host=processFact(facts,entry.host.pid),self=processFact(facts,process.pid);
 check(facts.boot_id===entry.facts.boot_id&&facts.machine_sha256===entry.facts.machine_sha256&&facts.root_identity_sha256===entry.facts.root_identity_sha256&&host.started===entry.host.started&&self.started===entry.self.started,'native-boot-enrollment-changed');
 const admission=Object.freeze({});admissions.set(admission,{entry,facts,host,self,guard,binding_sha256:digest(binding)});return admission;
}
function sealEnrollment(handle,options){
 const row=admissions.get(handle);admissions.delete(handle);
 check(row&&options&&typeof options==='object'&&!Array.isArray(options),'native-boot-enrollment-required');
 const {owner,binding,lock}=options;
 check(row&&row.entry.owner===roots.realDirectory(owner)&&row.binding_sha256===digest(binding),'native-boot-enrollment-required');
 const windows=require('./forge-owner-transport-window'),guard=windows.currentPublicationGuard(owner,true);
 check(guard&&guard===row.guard,'native-boot-enrollment-guard');
 require('./forge-artifact-reconciliation').lock.assertHeld(owner,guard);
 const metadata=require('./forge-lock').ownedMetadata(lock,windows.controlRoot(owner),'owner-transport-window');
 check(require('./forge-native-host-profile').assertCapabilityAdmission(row.entry.profileHandle).profile_id==='claude-agent-files-foreground-v1','native-boot-enrollment-required');
 const {entry,facts,host,self}=row;
 const payload={domain:DOMAIN,nonce:crypto.randomBytes(32).toString('hex'),owner:entry.owner,machine_sha256:facts.machine_sha256,sid_sha256:facts.sid_sha256,boot_id:facts.boot_id,uptime_ms:facts.uptime_ms,root_identity_sha256:facts.root_identity_sha256,host_pid:host.pid,host_started:host.started,relay_pid:self.pid,relay_started:self.started,window_generation:metadata.generation,window_owner_token_sha256:sha(metadata.owner_token),binding_sha256:digest(binding),request_sha256:digest(entry.request),source_sha256:sha(fs.readFileSync(__filename))};
 const secret=key(true,facts.sid_sha256);try{return{schema_version:1,kind:DOMAIN,key_id:sha(secret),payload,mac:mac(secret,payload)};}finally{secret.fill(0);}
}
function readAnchor(seen,metadata,owner,requestSHA,facts){
 const anchor=seen.binding.native_boot_anchor;check(anchor,'native-boot-legacy-anchor-required');closed(anchor,['schema_version','kind','key_id','payload','mac'],'native-boot-anchor-invalid');check(anchor.schema_version===1&&anchor.kind===DOMAIN,'native-boot-anchor-invalid');const p=anchor.payload;check(p&&p.domain===DOMAIN&&p.owner===owner&&typeof requestSHA==='string'&&p.request_sha256===requestSHA&&requestSHA===seen.binding.request_sha256,'native-boot-anchor-scope');
 const secret=key(false,facts.sid_sha256);try{check(anchor.key_id===sha(secret)&&typeof anchor.mac==='string'&&/^[a-f0-9]{64}$/.test(anchor.mac)&&crypto.timingSafeEqual(Buffer.from(anchor.mac,'hex'),Buffer.from(mac(secret,p),'hex')),'native-boot-anchor-authentication');}finally{secret.fill(0);}
 const draft={...seen.binding};delete draft.native_boot_anchor;
 check(p.binding_sha256===digest(draft)&&p.relay_pid===metadata.holder_pid&&p.window_generation===metadata.generation&&p.window_owner_token_sha256===sha(metadata.owner_token),'native-boot-anchor-window-changed');
 check(p.machine_sha256===facts.machine_sha256&&p.sid_sha256===facts.sid_sha256&&p.root_identity_sha256===facts.root_identity_sha256,'native-boot-machine-or-roots-changed');
 check(Number.isInteger(p.boot_id)&&p.boot_id>0&&facts.boot_id>p.boot_id,'native-boot-later-epoch-required');
 check(typeof p.uptime_ms==='string'&&/^\d{1,20}$/.test(p.uptime_ms)&&BigInt(facts.uptime_ms)+BigInt(MARGIN_MS)<BigInt(p.uptime_ms),'native-boot-uptime-not-regressed');
 return anchor;
}
// A pre-seal failure can retain the window before any channel persists the
// request (the manifest write itself may be what failed). The anchor already
// binds the request digest through binding_sha256 and the code roots through
// root_identity_sha256, so recovery may then measure the run's held claim
// contract instead — only while the channel proves no seal, pointer, attempt,
// result, manifest, receipt or retained request was ever written.
const RESULT_SUFFIXES=['','.receipt.json','.returned.json','.manifest.json','.request.json','.receipt.json.response-anchor.json','.process-tree.jsonl','.process-tree.custody.jsonl'];
function assertNeverPersisted(owner,binding){
 const relay=binding.native_host_relay;check(relay&&typeof relay.directory==='string'&&path.isAbsolute(relay.directory),'native-boot-relay-directory-required');
 const directory=roots.realDirectory(relay.directory),names=fs.readdirSync(directory),resultFile=path.join(relay.directory,'native-result');
 check(digest(path.resolve(resultFile))===binding.result_file_sha256,'native-boot-unpersisted-result-unmatched');
 check(!names.some(name=>['attempt.json','agent-input-pointer.json','sealed-invocation.json'].includes(name)||name.startsWith('native-result')),'native-boot-request-persisted');
 for(const suffix of RESULT_SUFFIXES){let present=true;try{fs.lstatSync(resultFile+suffix);}catch(error){if(error.code!=='ENOENT')throw error;present=false;}check(!present,'native-boot-request-persisted');}
 return{directory,names:names.sort()};
}
function unpersistedScope(owner,binding){
 const run=require('./forge-runs').get(owner,binding.task_id),claim=run?.write_claim;
 check(run&&run.id===binding.task_id&&run.active===true&&claim&&claim.unit===binding.unit_key&&claim.execution_contract,'native-boot-unpersisted-claim-required');
 return rootScope(owner,{execution_contract:claim.execution_contract},binding.native_host_relay?.directory);
}
function prepareRecovery({owner,request,unpersisted}){
 owner=roots.realDirectory(owner);const windows=require('./forge-owner-transport-window'),seen=windows.observed(owner);if(!seen)return{absent:true};
 check(seen.binding.kind==='unit-execution'&&seen.binding.coordination==='native-host-profile-v1','native-boot-window-unsupported');check(seen.binding.native_boot_anchor,'native-boot-legacy-anchor-required');
 check(unpersisted===undefined||unpersisted===true,'native-boot-unpersisted-mode-invalid');
 if(unpersisted){check(request===undefined,'native-boot-unpersisted-request-forbidden');assertNeverPersisted(owner,seen.binding);}
 else check(request&&digest(request)===seen.binding.request_sha256,'native-boot-original-request-required');
 const requestSHA=unpersisted?seen.binding.request_sha256:digest(request);
 const metadata=require('./forge-lock').status(windows.controlRoot(owner),'owner-transport-window').metadata;check(metadata&&typeof metadata.owner_token==='string'&&typeof metadata.generation==='string','native-boot-window-unmeasured');const scope=unpersisted?unpersistedScope(owner,seen.binding):rootScope(owner,request,seen.binding.native_host_relay?.directory),facts=observe(scope),anchor=readAnchor(seen,metadata,owner,requestSHA,facts),handle=Object.freeze({}),entry={owner,request:unpersisted?undefined:structuredClone(request),unpersisted:!!unpersisted,requestSHA,seen,metadata,scope,facts,anchor,phase:'measuring',scope_sha256:null};witnesses.set(handle,entry);
 try{const measured=unpersisted?require('./forge-owner-window-recovery').captureUnpersistedNative({owner,contract:scope.contract,bootWitness:handle}):require('./forge-owner-window-recovery').capture({owner,request,bootWitness:handle});entry.scope_sha256=measured.observation_sha256;entry.phase='prepared';return{witness:handle,seen,scope_sha256:entry.scope_sha256};}catch(error){witnesses.delete(handle);throw error;}
}
function assertMeasurementWitness(handle,{owner,binding}){const e=witnesses.get(handle);check(e&&e.owner===owner&&['measuring','prepared','consuming'].includes(e.phase)&&digest(binding)===digest(e.seen.binding),'native-boot-witness-required');return{host_pid:e.anchor.payload.host_pid,host_started:e.anchor.payload.host_started};}
function measureBootChannel(handle,{owner,binding,metadata}){
 const e=witnesses.get(handle);assertMeasurementWitness(handle,{owner,binding});check(e&&metadata.generation===e.metadata.generation,'native-boot-witness-required');
 const directory=roots.realDirectory(binding.native_host_relay.directory),{LIMIT:limit,measureNativeSvnCensusSpool}=require('./forge-native-host-bridge'),names=fs.readdirSync(directory).sort(),reader=require('./forge-owner-window-recovery').readEvidence;
 check(names.length<=limit.evidence+limit.checkpoints+limit.candidates+limit.returns+16,'native-boot-channel-bound');
 let total=0,snapshotTotal=0;
 const channels=names.map(name=>{
  const file=path.join(directory,name),st=fs.lstatSync(file);
  if(process.platform!=='win32'&&name==='owner.sock'&&st.isSocket()&&!st.isSymbolicLink())return{file,kind:'socket',identity_sha256:digest({dev:st.dev,ino:st.ino})};
  check(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1,'native-boot-channel-link');
  const snapshot=measureNativeSvnCensusSpool(file,limit.snapshotAggregate-snapshotTotal);
  if(snapshot){snapshotTotal+=snapshot.bytes;return snapshot;}
  const bytes=reader(file,limit.aggregate);total+=bytes.length;
  check(total<=limit.aggregate,'native-boot-channel-bound');
  return{file,kind:'file',sha256:digest(bytes),bytes:bytes.length};
 });
 check(digest(fs.readdirSync(directory).sort())===digest(names),'native-boot-channel-changed');
 return{directory,reference_sha256:digest(binding.native_host_relay),host_pid:e.anchor.payload.host_pid,host_started:e.anchor.payload.host_started,relay_owner_pid:metadata.holder_pid,relay_lock_generation:metadata.generation,channels,required_file_presence:Object.fromEntries(['attempt.json','agent-input-pointer.json','sealed-invocation.json'].map(name=>[name,names.includes(name)])),authority:'boot-anchor-and-epoch-only',artifacts_accepted:false};
}
function consumeFencedWitness(handle,{owner,seen,metadata}){
 const e=witnesses.get(handle);check(e&&e.phase==='prepared'&&e.owner===owner&&seen.sha256===e.seen.sha256&&metadata.generation===e.metadata.generation&&metadata.owner_token===e.metadata.owner_token,'native-boot-witness-required');e.phase='consuming';
 try{const facts=observe(e.scope);readAnchor(seen,metadata,owner,e.requestSHA,facts);if(e.unpersisted)assertNeverPersisted(owner,seen.binding);check(facts.boot_id===e.facts.boot_id&&facts.machine_sha256===e.facts.machine_sha256,'native-boot-current-epoch-changed');const current=e.unpersisted?require('./forge-owner-window-recovery').captureUnpersistedNative({owner,contract:e.scope.contract,bootWitness:handle}):require('./forge-owner-window-recovery').capture({owner,request:e.request,bootWitness:handle});check(current.observation_sha256===e.scope_sha256,'native-boot-recovery-conflict');return{reference:'authenticated previous-local-kernel-epoch-ended/'+(e.unpersisted?'request-never-persisted/':'')+e.scope_sha256,request_persisted:!e.unpersisted,scope_sha256:e.scope_sha256,proof_kind:'previous-local-kernel-epoch-ended',historical_join:'not-observed',artifacts_accepted:false,code_completed:false};}finally{witnesses.delete(handle);}
}
function recover(options){const prepared=prepareRecovery(options);if(prepared.absent)return{status:'already-absent',recovered:false};const result=require('./forge-owner-transport-window').recover(options.owner,prepared.seen,prepared.witness);return{...result,status:'recovered',proof_kind:'previous-local-kernel-epoch-ended',request_persisted:options.unpersisted!==true,historical_join:'not-observed',run_transferred:false,artifacts_accepted:false,code_completed:false};}

const SIDECAR_DOMAIN='forge-sidecar-boot-origin-v1';
function sidecarBootScope(owner,request){
 const contract=roots.validateContract(request.execution_contract,{owner,revalidate:true});
 const run=require('./forge-runs').get(owner,request.runId);
 const census=require('./forge-owner-recovery-roots').measure({owner,contract,run});
 const stateFile=path.resolve(request.recoveryStateFile||request.resultFile+'.recovery.json');
 require('./forge-attempt-recovery').validateStateTarget(stateFile,request,contract);
 const external=[require('./forge-owner-transport-window').controlRoot(owner),path.dirname(request.resultFile),path.dirname(stateFile)];
 return{owner,code_states:[...census.roots,...external.map(directory=>({path:roots.realDirectory(directory)}))]};
}
function sidecarRequestBinding(owner,request,binding){
 check(binding.kind==='unit-execution'&&binding.coordination==='observed-host-session-v1'&&binding.host_runtime==='codex'
  &&request.scope==='milestone'&&request.phase==='execute'&&request.unitType==='execute-task'&&request.route?.host_runtime==='codex'
  &&request.route?.worker_mode==='sidecar'&&request.runId===binding.task_id&&request.dispatchId===binding.dispatch_id
  &&binding.unit_key===`execute-task/${request.taskId}`&&roots.realDirectory(request.contextRoot)===owner,'sidecar-retirement-origin-scope');
 return require('./forge-attempt-recovery').callerRequestHash(request);
}
function sealSidecarBootOrigin({owner,request,binding,lock}){
 const requestSHA=sidecarRequestBinding(owner,request,binding),windows=require('./forge-owner-transport-window');
 const guard=windows.currentPublicationGuard(owner,true);
 require('./forge-artifact-reconciliation').lock.assertHeld(owner,guard);
 const metadata=require('./forge-lock').ownedMetadata(lock,windows.controlRoot(owner),'owner-transport-window');
 check(metadata.holder_pid===process.pid,'sidecar-retirement-origin-coordinator');
 const facts=observe(sidecarBootScope(owner,request)),coordinator=processFact(facts,process.pid);
 const payload={domain:SIDECAR_DOMAIN,owner,request_sha256:requestSHA,dispatch_id:binding.dispatch_id,binding_sha256:digest(binding),
  lock_generation:metadata.generation,lock_token_sha256:digest(metadata.owner_token),lock_acquired_at:metadata.acquired_at,
  coordinator_pid:metadata.holder_pid,coordinator_started:coordinator.started,
  machine_sha256:facts.machine_sha256,sid_sha256:facts.sid_sha256,root_identity_sha256:facts.root_identity_sha256,
  boot_id:facts.boot_id,uptime_ms:facts.uptime_ms};
 const secret=key(true,facts.sid_sha256);
 try{return{schema_version:1,kind:SIDECAR_DOMAIN,key_id:sha(secret),payload,mac:mac(secret,payload)};}finally{secret.fill(0);}
}
function verifySidecarBootOrigin({owner,request,binding,metadata}){
 const anchor=binding.sidecar_boot_anchor;
 check(anchor,'sidecar-retirement-preboot-anchor-required');
 closed(anchor,['schema_version','kind','key_id','payload','mac'],'sidecar-retirement-origin-invalid');
 const p=anchor.payload,requestSHA=sidecarRequestBinding(owner,request,binding);
 check(anchor.schema_version===1&&anchor.kind===SIDECAR_DOMAIN&&p?.domain===SIDECAR_DOMAIN&&p.owner===owner
   &&p.request_sha256===requestSHA&&p.dispatch_id===binding.dispatch_id,'sidecar-retirement-origin-scope');
 const observed=observe(sidecarBootScope(owner,request)),secret=key(false,observed.sid_sha256);
 try{check(anchor.key_id===sha(secret)&&typeof anchor.mac==='string'&&/^[a-f0-9]{64}$/.test(anchor.mac)
   &&crypto.timingSafeEqual(Buffer.from(anchor.mac,'hex'),Buffer.from(mac(secret,p),'hex')),'sidecar-retirement-origin-authentication');}
 finally{secret.fill(0);}
 const draft={...binding};delete draft.sidecar_boot_anchor;
 check(p.binding_sha256===digest(draft)&&p.lock_generation===metadata.generation&&p.lock_token_sha256===digest(metadata.owner_token)
   &&Number.isSafeInteger(p.lock_acquired_at)&&p.lock_acquired_at===metadata.acquired_at
   &&p.coordinator_pid===metadata.holder_pid&&typeof p.coordinator_started==='string'&&/^\d+$/.test(p.coordinator_started),'sidecar-retirement-origin-coordinator');
 check(p.machine_sha256===observed.machine_sha256&&p.sid_sha256===observed.sid_sha256&&p.root_identity_sha256===observed.root_identity_sha256,'sidecar-retirement-origin-machine-or-roots');
 check(Number.isInteger(p.boot_id)&&p.boot_id>0&&observed.boot_id>p.boot_id&&typeof p.uptime_ms==='string'&&/^\d{1,20}$/.test(p.uptime_ms)
   &&BigInt(observed.uptime_ms)+BigInt(MARGIN_MS)<BigInt(p.uptime_ms),'sidecar-retirement-later-boot-required');
 return{kind:SIDECAR_DOMAIN,evidence_sha256:digest(anchor),previous_boot_id:p.boot_id,current_boot_id:observed.boot_id,
  machine_sha256:observed.machine_sha256,root_identity_sha256:observed.root_identity_sha256};
}
module.exports={createEnrollment,admitEnrollment,sealEnrollment,prepareRecovery,assertMeasurementWitness,measureBootChannel,consumeFencedWitness,recover,trustedWindowsRuntime,
 sidecarBootScope,sealSidecarBootOrigin,verifySidecarBootOrigin};
