'use strict';

// Process-family proof for the supervised transport spawn (issue 440, S02/T02).
//
// Only CUSTODY_METHOD can ever answer `stopped`. On win32 the module spawns a
// fixed native supervisor (System32 Windows PowerShell hosting an assembly that
// is compiled once per process by the runtime csc and kept only in memory). The
// supervisor creates a named Job Object with KILL_ON_JOB_CLOSE and no breakaway,
// creates the transport root already INSIDE it (atomic PROC_THREAD_ATTRIBUTE_JOB_LIST,
// suspended, PROC_THREAD_ATTRIBUTE_HANDLE_LIST limited to the three stdio ends),
// journals `custody-established` and only then resumes the root. Membership is
// kept by the kernel from creation; it never depends on samples.
//
// A `stopped` answer additionally needs the LIVE origin registered in this process
// by startAttemptTree (the real ChildProcess and the supervisor lines received on
// a private pipe that only that supervisor holds) plus a current native kernel
// observation. A record or journal read from disk, a PID, a hash or a claimed
// KILL_ON_JOB_CLOSE never prove anything alone. Across coordinator processes a
// fresh proof requires the originally enrolled native peer, still retaining
// its Job Object. CENSUS_METHOD (sampled process table) is diagnostic only and yields
// `alive` or `unknown`. This is not an OS sandbox: processes started by system
// intermediaries (WMI, services, scheduler, COM activation) are not descendants,
// and an actor in control of the host can duplicate handles.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const CUSTODY_METHOD = 'process-tree-custody-v1';
const CENSUS_METHOD = 'process-tree-census-v1';
const RECORD_VERSION = 'process-tree-record-v1';
const REASON_CODES = Object.freeze([
  'process-tree-unavailable', 'process-tree-record-missing', 'process-tree-record-invalid',
  'process-tree-binding-mismatch', 'process-tree-root-unbound', 'process-tree-survivors',
  'process-tree-custody-unavailable', 'process-tree-custody-failed', 'process-tree-custody-unproved',
  'process-tree-census-only',
]);
const LIMITS = Object.freeze({
  record_bytes: 256 * 1024, journal_bytes: 64 * 1024, line_bytes: 4096, part_chars: 30000,
  packet_chars: 1024 * 1024, command_line_chars: 32766, cwd_chars: 259, identities: 64, samples: 32,
  observe_timeout_ms: 15000, snapshot_timeout_ms: 15000, snapshot_bytes: 8 * 1024 * 1024,
  snapshot_rows: 65536, compile_timeout_ms: 30000, probe_timeout_ms: 20000, ctrl_wait_ms: 3000,
});
const DEFAULT_SAMPLE_INTERVAL_MS = 30000;
const RESERVED_EXIT = 1179669571;
const JOB_FLAGS = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE only: no BREAKAWAY_OK/SILENT_BREAKAWAY_OK
const ZERO = '0'.repeat(64);
const HEX64 = /^[a-f0-9]{64}$/;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const digest = value => sha(JSON.stringify(value));

class ProcessTreeError extends Error {
  constructor(code) { super(code); this.name = 'ProcessTreeError'; this.code = code; }
}
function fail(code) {
  if (!REASON_CODES.includes(code)) code = 'process-tree-record-invalid';
  throw new ProcessTreeError(code);
}
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// ── Embedded native supervisor ──────────────────────────────────────────────
// C# 5 only (the .NET Framework csc); references are fixed to mscorlib/System.
const CSHARP = String.raw`using System;
using System.Collections.Generic;
using System.Text;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
public static class ForgeProcessTree {
 public const int Reserved=1179669571;
 public class Result { public int Code; public string Output; }
 class Failure : Exception { public string Stage; public int Error; public Failure(string stage,int error){Stage=stage;Error=error;} }
 [StructLayout(LayoutKind.Sequential)] struct BASIC { public long a,b; public uint flags; public UIntPtr min,max; public uint count; public UIntPtr affinity; public uint priority,scheduling; }
 [StructLayout(LayoutKind.Sequential)] struct IOC { public ulong a,b,c,d,e,f; }
 [StructLayout(LayoutKind.Sequential)] struct EXT { public BASIC basic; public IOC io; public UIntPtr a,b,c,d; }
 [StructLayout(LayoutKind.Sequential)] struct ACCOUNT { public long a,b,c,d; public uint faults,total,active,terminated; }
 [StructLayout(LayoutKind.Sequential)] struct START { public int cb; public IntPtr reserved,desktop,title; public uint x,y,xs,ys,xc,yc,fill,flags; public ushort show,cbReserved2; public IntPtr lpReserved2,stdin,stdout,stderr; }
 [StructLayout(LayoutKind.Sequential)] struct STARTEX { public START start; public IntPtr list; }
 [StructLayout(LayoutKind.Sequential)] struct PROCESS { public IntPtr process,thread; public uint pid,tid; }
 [StructLayout(LayoutKind.Sequential)] struct FILEINFO { public uint attributes,c1,c2,a1,a2,w1,w2,serial,sizeHigh,sizeLow,links,indexHigh,indexLow; }
 [StructLayout(LayoutKind.Sequential)] struct IO_STATUS { public IntPtr status, information; }
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct PROCESS_ENTRY {
  public uint size,usage,pid;public UIntPtr heap;public uint module,threads,parent;public int priority;public uint flags;
  [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string executable;
 }
 delegate bool CtrlHandler(uint kind);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr sa,string name);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr OpenJobObjectW(uint access,bool inherit,string name);
 [DllImport("ntdll.dll")] static extern int NtSetInformationFile(IntPtr file,out IO_STATUS status,IntPtr info,uint size,int type);
 [DllImport("ntdll.dll")] static extern uint RtlNtStatusToDosError(int status);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref EXT data,uint size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out EXT data,uint size,IntPtr returned);
 [DllImport("kernel32.dll",EntryPoint="QueryInformationJobObject",SetLastError=true)] static extern bool QueryAccount(IntPtr job,int kind,out ACCOUNT data,uint size,IntPtr returned);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool result);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr bytes);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr key,IntPtr value,IntPtr bytes,IntPtr previous,IntPtr returned);
 [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref STARTEX start,out PROCESS process);
 [DllImport("kernel32.dll",EntryPoint="CreateProcessW",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreatePlain(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref START start,out PROCESS process);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForMultipleObjects(uint count,IntPtr[] handles,bool all,uint ms);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,out long created,out long exited,out long kernel,out long user);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint pid);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Process32FirstW(IntPtr snapshot,ref PROCESS_ENTRY row);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Process32NextW(IntPtr snapshot,ref PROCESS_ENTRY row);
 [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool ProcessIdToSessionId(uint pid,out uint session);
 [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
 [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetTokenInformation(IntPtr token,int kind,out uint value,uint size,out uint returned);
 [DllImport("advapi32.dll",EntryPoint="GetTokenInformation",SetLastError=true)] static extern bool GetTokenBuffer(IntPtr token,int kind,IntPtr value,uint size,out uint returned);
 [DllImport("advapi32.dll",SetLastError=true)] static extern bool EqualSid(IntPtr first,IntPtr second);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetHandleInformation(IntPtr handle,out uint flags);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern void GetStartupInfoW(out START info);
 [DllImport("kernel32.dll")] static extern bool SetStdHandle(int which,IntPtr handle);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFileW(string file,uint access,uint share,IntPtr sa,uint creation,uint flags,IntPtr template);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr file,out FILEINFO info);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool WriteFile(IntPtr file,byte[] buffer,uint count,out uint written,IntPtr overlapped);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool ReadFile(IntPtr file,byte[] buffer,uint count,out uint read,IntPtr overlapped);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateNamedPipeW(string name,uint access,uint mode,uint count,uint output,uint input,uint timeout,IntPtr security);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool ConnectNamedPipe(IntPtr pipe,IntPtr overlapped);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool DisconnectNamedPipe(IntPtr pipe);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe,out uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetNamedPipeClientProcessId(IntPtr pipe,out uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool FlushFileBuffers(IntPtr file);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetConsoleCtrlHandler(CtrlHandler handler,bool add);
 static readonly CtrlHandler Ignore=new CtrlHandler(IgnoreEvent);
 static bool IgnoreEvent(uint kind){return true;}
 static uint ExtSize{get{return (uint)Marshal.SizeOf(typeof(EXT));}}
 static uint AccountSize{get{return (uint)Marshal.SizeOf(typeof(ACCOUNT));}}
 static bool Valid(IntPtr h){return h!=IntPtr.Zero&&h!=new IntPtr(-1);}
 static Failure Fail(string stage){return new Failure(stage,Marshal.GetLastWin32Error());}
 static string HexString(byte[] bytes){StringBuilder s=new StringBuilder(bytes.Length*2);foreach(byte x in bytes)s.Append(x.ToString("x2"));return s.ToString();}
 static string Sha(byte[] bytes){using(SHA256 h=SHA256.Create()){return HexString(h.ComputeHash(bytes));}}
 static bool Hex(string value,int length){if(value==null||value.Length!=length)return false;foreach(char c in value)if(!((c>='0'&&c<='9')||(c>='a'&&c<='f')))return false;return true;}
 static long Created(IntPtr process){long c,e,k,u;return GetProcessTimes(process,out c,out e,out k,out u)?c:0;}
 static long SessionOf(uint pid){uint s;return ProcessIdToSessionId(pid,out s)?(long)s:-1;}
 static uint ParentPid(uint pid){
  IntPtr snapshot=CreateToolhelp32Snapshot(2,0);
  if(!Valid(snapshot))return 0;
  try{
   PROCESS_ENTRY row=new PROCESS_ENTRY();row.size=(uint)Marshal.SizeOf(typeof(PROCESS_ENTRY));
   for(bool ok=Process32FirstW(snapshot,ref row);ok;ok=Process32NextW(snapshot,ref row))if(row.pid==pid)return row.parent;
   return 0;
  }finally{CloseHandle(snapshot);}
 }
 static IntPtr ProcessUser(IntPtr process){
  IntPtr token;
  if(!OpenProcessToken(process,8,out token))return IntPtr.Zero;
  try{
   uint count;
   GetTokenBuffer(token,1,IntPtr.Zero,0,out count);
   if(count<16||count>4096)return IntPtr.Zero;
   IntPtr data=Marshal.AllocHGlobal((int)count);
   if(GetTokenBuffer(token,1,data,count,out count))return data;
   Marshal.FreeHGlobal(data);return IntPtr.Zero;
  }finally{CloseHandle(token);}
 }
 static bool SameUser(IntPtr subject){
  IntPtr first=ProcessUser(GetCurrentProcess()),other=ProcessUser(subject);
  try{return Valid(first)&&Valid(other)&&EqualSid(Marshal.ReadIntPtr(first),Marshal.ReadIntPtr(other));}
  finally{if(Valid(first))Marshal.FreeHGlobal(first);if(Valid(other))Marshal.FreeHGlobal(other);}
 }
 static int AppContainer(){IntPtr t;if(!OpenProcessToken(GetCurrentProcess(),8,out t))return -1;try{uint v,r;return GetTokenInformation(t,29,out v,4,out r)?(v!=0?1:0):-1;}finally{CloseHandle(t);}}
 static uint Active(IntPtr job){ACCOUNT a;return QueryAccount(job,1,out a,AccountSize,IntPtr.Zero)?a.active:uint.MaxValue;}
 static bool Join(IntPtr job,int limit){Stopwatch w=Stopwatch.StartNew();do{if(Active(job)==0)return true;System.Threading.Thread.Sleep(10);}while(w.ElapsedMilliseconds<limit);return false;}
 static IntPtr[] Fds(START si){
  if(si.cbReserved2<4||si.lpReserved2==IntPtr.Zero)return new IntPtr[0];
  int count=Marshal.ReadInt32(si.lpReserved2);
  if(count<0||count>64||4+count+count*IntPtr.Size>si.cbReserved2)return new IntPtr[0];
  IntPtr[] r=new IntPtr[count];
  for(int i=0;i<count;i++)r[i]=Marshal.ReadIntPtr(si.lpReserved2,4+count+i*IntPtr.Size);
  return r;
 }
 class Attr {
  public IntPtr List,Jobs,Handles;bool init;
  public void Build(IntPtr job,IntPtr[] inherit){
   IntPtr size=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);
   List=Marshal.AllocHGlobal(size);
   if(!InitializeProcThreadAttributeList(List,2,0,ref size))throw Fail("attributes");init=true;
   Jobs=Marshal.AllocHGlobal(IntPtr.Size);Marshal.WriteIntPtr(Jobs,job);
   if(!UpdateProcThreadAttribute(List,0,(IntPtr)0x2000D,Jobs,(IntPtr)IntPtr.Size,IntPtr.Zero,IntPtr.Zero))throw Fail("atomic-job-list");
   Handles=Marshal.AllocHGlobal(inherit.Length*IntPtr.Size);
   for(int i=0;i<inherit.Length;i++)Marshal.WriteIntPtr(Handles,i*IntPtr.Size,inherit[i]);
   if(!UpdateProcThreadAttribute(List,0,(IntPtr)0x20002,Handles,(IntPtr)(inherit.Length*IntPtr.Size),IntPtr.Zero,IntPtr.Zero))throw Fail("stdio-handle-list");
  }
  public void Free(){if(init)DeleteProcThreadAttributeList(List);init=false;if(List!=IntPtr.Zero)Marshal.FreeHGlobal(List);if(Jobs!=IntPtr.Zero)Marshal.FreeHGlobal(Jobs);if(Handles!=IntPtr.Zero)Marshal.FreeHGlobal(Handles);List=Jobs=Handles=IntPtr.Zero;}
 }
 class Journal {
  IntPtr file=IntPtr.Zero,ctrl;int seq;string prev=new string('0',64);public bool Failed,DiskFailed;
  System.IO.MemoryStream committed=new System.IO.MemoryStream();
  public Journal(IntPtr control){ctrl=control;}
  public int Open(string path){
   IntPtr h=CreateFileW(path,0x40000000,1,IntPtr.Zero,1,0x80,IntPtr.Zero);
   if(!Valid(h)){int e=Marshal.GetLastWin32Error();return e==0?1:e;}
   FILEINFO info;
   if(!GetFileInformationByHandle(h,out info)||info.links!=1||(info.attributes&0x400)!=0){CloseHandle(h);return 1;}
   file=h;return 0;
  }
  public void Write(string body){
   byte[] b=Encoding.UTF8.GetBytes("{\"seq\":"+seq+",\"prev\":\""+prev+"\","+body+"}\n");uint n;
   if(Valid(file)&&WriteFile(file,b,(uint)b.Length,out n,IntPtr.Zero)&&n==(uint)b.Length&&FlushFileBuffers(file)){committed.Write(b,0,b.Length);}
   else{DiskFailed=true;Failed=true;}
   if(Valid(ctrl)){if(!WriteFile(ctrl,b,(uint)b.Length,out n,IntPtr.Zero)||n!=(uint)b.Length)Failed=true;}else Failed=true;
   prev=Sha(b);seq++;
  }
  public string Digest(){return !DiskFailed?Sha(committed.ToArray()):null;}
  public void Close(){if(Valid(file))CloseHandle(file);file=IntPtr.Zero;if(Valid(ctrl))CloseHandle(ctrl);ctrl=IntPtr.Zero;}
 }
 static string RetainedPipe(string nonce){return @"\\.\pipe\ForgeSidecarOrigin-"+nonce;}
 sealed class RetainedPeer {
  const uint ReadRights=0x101000;
  const int KeepAfterExitMs=180000;
  const int MaximumPublicationRetentionMs=3600000;
  const uint MaximumProducerHoldMs=30000;
  const int MaximumEpochs=8;
  const string Domain="forge-interrupted-sidecar-custody-v1";
  static readonly string Zero=new string('0',64);
  IntPtr pipe=IntPtr.Zero;
  public IntPtr Coordinator=IntPtr.Zero;
  IntPtr job;byte[] key,producerKey;string scope,header;volatile string terminal;volatile bool stop,armed;
  string reconciliation,publication;
  string attempt=Zero,anchor=Zero,result=Zero,headRow=Zero,headJournal=Zero,pendingTransition=Zero;
  string pendingFrame,lastFrame,pendingRelease;
  int sequence,releaseSequence;
  string epochOperation,epochActor;
  sealed class EpochOwner {
   public int Epoch;
   public uint Pid;
   public long Created,Session;
   public IntPtr Process;
   public readonly Dictionary<string,string> MutexPins=new Dictionary<string,string>();
   public string Wire(){return Epoch+" "+Pid+" "+Created+" "+Session;}
  }
  EpochOwner publisher,predecessor,sealedPublisher;
  readonly List<EpochOwner> writers=new List<EpochOwner>();
  readonly bool holdForProducer;
  volatile bool waitingForProducer,startupRefused;
  bool producerStopRequested;
  readonly System.Threading.ManualResetEvent acknowledged=new System.Threading.ManualResetEvent(false);
  readonly System.Threading.ManualResetEvent publisherClaimed=new System.Threading.ManualResetEvent(false);
  readonly System.Threading.ManualResetEvent released=new System.Threading.ManualResetEvent(false);
  System.Threading.Thread thread;
  bool threadStarted;
  public RetainedPeer(string nonce,string binding,string pid,string creation,string secret,string producerSecret,bool hold,IntPtr originalJob,PROCESS root,long rootCreated){
   uint coordinatorPid;
   long coordinatorCreated;
   if(!Hex(binding,64)||!Hex(secret,64)||(producerSecret!=null&&!Hex(producerSecret,64))||(hold&&producerSecret==null)
      ||!uint.TryParse(pid,out coordinatorPid)||!long.TryParse(creation,out coordinatorCreated))
    throw new Failure("retained-origin",0);
   job=originalJob;scope=binding;holdForProducer=hold;
   Coordinator=OpenProcess(ReadRights,false,coordinatorPid);
   try{
    uint self=GetCurrentProcessId();
    if(!Valid(Coordinator)||Created(Coordinator)!=coordinatorCreated||WaitForSingleObject(Coordinator,0)!=258||
       SessionOf(coordinatorPid)<0||SessionOf(coordinatorPid)!=SessionOf(self))throw new Failure("retained-origin",0);
    header=binding+" "+self+" "+Created(GetCurrentProcess())+" "+SessionOf(self)+" "+root.pid+" "+rootCreated+" "+pid+" "+creation;
    key=KeyBytes(secret);
    if(producerSecret!=null)producerKey=KeyBytes(producerSecret);
    // First instance only, local clients only, nonblocking bounded byte protocol.
    pipe=CreateNamedPipeW(RetainedPipe(nonce),0x80003,0x09,1,4096,4096,0,IntPtr.Zero);
    if(!Valid(pipe))throw Fail("retained-origin");
    thread=new System.Threading.Thread(Serve);thread.IsBackground=true;
    if(!holdForProducer){thread.Start();threadStarted=true;}
   }catch{Close();throw;}
  }
  public void Arm(){armed=true;}
  public bool CoordinatorStopped(){return WaitForSingleObject(Coordinator,0)==0;}
  public string WaitForProducer(){
   waitingForProducer=true;
   thread.Start();threadStarted=true;
   uint status=WaitForMultipleObjects(2,new IntPtr[]{Coordinator,released.SafeWaitHandle.DangerousGetHandle()},false,MaximumProducerHoldMs);
   waitingForProducer=false;
   if(status==1&&WaitForSingleObject(Coordinator,0)==258)return null;
   startupRefused=true;
   return status==258?"startup-timeout":CoordinatorStopped()?"coordinator-stopped":"release-unproved";
  }
  public void Retain(string journal){
   if(journal==null)return;
   Stopwatch retention=Stopwatch.StartNew();
   terminal=journal;
   if(System.Threading.WaitHandle.WaitAny(new System.Threading.WaitHandle[]{acknowledged,publisherClaimed},KeepAfterExitMs)==1){
    int remaining=(int)Math.Max(0,MaximumPublicationRetentionMs-retention.ElapsedMilliseconds);
    acknowledged.WaitOne(remaining);
   }
  }
  static byte[] KeyBytes(string secret){
   byte[] bytes=new byte[32];
   for(int i=0;i<bytes.Length;i++)bytes[i]=Convert.ToByte(secret.Substring(i*2,2),16);
   return bytes;
  }
  static string Mac(byte[] credential,string message){
   using(HMACSHA256 h=new HMACSHA256(credential)){return HexString(h.ComputeHash(Encoding.ASCII.GetBytes(message)));}
  }
  static bool Same(string a,string b){
   if(a.Length!=b.Length)return false;
   int difference=0;
   for(int i=0;i<a.Length;i++)difference|=a[i]^b[i];
   return difference==0;
  }
  string UsePin(string operation,string purpose,string value,string state,out string pinned){
   pinned=Zero;
   if(operation=="observe"&&purpose=="-"&&value==Zero)return "observed";
   if((purpose!="reconciliation"&&purpose!="publication")||state!="stopped")return "refused";
   if(producerKey!=null&&(operation=="pin"||operation=="ack")&&(attempt==Zero||pendingFrame!=null))return "refused";
   string current=purpose=="reconciliation"?reconciliation:publication;
   if(operation=="read"&&value==Zero){pinned=current??Zero;return current==null?"unassigned":"pinned";}
   if(operation=="pin"&&value!=Zero){
    if(current!=null&&!Same(current,value)){pinned=current;return "conflict";}
    if(purpose=="reconciliation")reconciliation=value;
    else{
     if(reconciliation==null)return "refused";
     if(current==null&&publisher!=null){
      EpochOwner author=ObservePublisher(publisher.Pid.ToString(),publisher.Created.ToString());
      if(author==null)return "refused";
      author.Epoch=publisher.Epoch;
      sealedPublisher=author;
     }
     publication=value;
    }
    pinned=value;return "pinned";
   }
   if(operation=="ack"&&purpose=="publication"&&reconciliation!=null&&current!=null&&Same(current,value)){
    pinned=current;return "acknowledged";
   }
   return "refused";
  }
  bool ValidProducer(string[] request,out int next){
   next=0;
   if(request.Length!=12)return false;
   for(int i=2;i<=10;i++)if(i!=5&&!Hex(request[i],64))return false;
   return int.TryParse(request[5],out next)&&next>=0&&next.ToString()==request[5]&&Hex(request[11],64);
  }
  EpochOwner ObservePublisher(string pidCell,string bornCell){
   uint pid,client;
   long born;
   if(!uint.TryParse(pidCell,out pid)||pid==0||pidCell!=pid.ToString()||!long.TryParse(bornCell,out born)||born<=0
      ||bornCell!=born.ToString()||!GetNamedPipeClientProcessId(pipe,out client)||client==pid)return null;
   long session=SessionOf(pid);
   if(session<0||session!=SessionOf(GetCurrentProcessId())||SessionOf(client)!=session)return null;
   IntPtr caller=OpenProcess(ReadRights,false,client),observed=OpenProcess(ReadRights,false,pid);
   try{
    if(!Valid(caller)||!Valid(observed)||Created(observed)!=born||Created(caller)<born||ParentPid(client)!=pid
       ||WaitForSingleObject(caller,0)!=258||WaitForSingleObject(observed,0)!=258||!SameUser(caller)||!SameUser(observed))return null;
    EpochOwner result=new EpochOwner{Pid=pid,Created=born,Session=session,Process=observed};
    observed=IntPtr.Zero;
    return result;
   }finally{if(Valid(caller))CloseHandle(caller);if(Valid(observed))CloseHandle(observed);}
  }
  string UseEpoch(string[] request,string state,out string exact){
   exact="0 0 0 0 0 0 0 0 0 0 0 0 none";
   if(state!="stopped")return "refused";
   string operation=request[2],actor=request[3];
   if(operation==Zero||actor==Zero||epochOperation!=null&&(!Same(operation,epochOperation)||!Same(actor,epochActor)))return "binding-mismatch";
   EpochOwner claimant=ObservePublisher(request[4],request[5]);
   if(claimant==null)return "identity-unproved";
   try{
    uint current=publisher==null?0:WaitForSingleObject(publisher.Process,0);
    bool matches=publisher!=null&&publisher.Pid==claimant.Pid&&publisher.Created==claimant.Created&&publisher.Session==claimant.Session;
    if(current==258&&!matches)return "occupied";
    if(current!=0&&current!=258)return "identity-unproved";
    if(!matches){
     if(request[1]!="epoch-claim")return "refused";
     if(publisher!=null&&publisher.Epoch==MaximumEpochs)return "limit";
     if(WaitForSingleObject(claimant.Process,0)!=258)return "identity-unproved";
     claimant.Epoch=publisher==null?1:publisher.Epoch+1;
     predecessor=publisher;
     publisher=claimant;claimant=null;
     writers.Add(publisher);
     epochOperation=operation;epochActor=actor;
    }
    if(WaitForSingleObject(publisher.Process,0)!=258)return "identity-unproved";
    uint sealedState=sealedPublisher==null?0:WaitForSingleObject(sealedPublisher.Process,0);
    if(sealedState!=0&&sealedState!=258)return "identity-unproved";
    exact=publisher.Wire()+" "+(predecessor==null?"0 0 0 0":predecessor.Wire())
      +" "+(sealedPublisher==null?"0 0 0 0 none":sealedPublisher.Wire()+" "+(sealedState==258?"live":"stopped"));
    if(request[1]=="epoch-claim")publisherClaimed.Set();
    return "claimed";
   }finally{if(claimant!=null)CloseHandle(claimant.Process);}
  }
  static bool IsPublicationMutexRole(string role){
   return role=="controller"||role=="registry"||role=="lease-preflight"||role=="lease-terminal"||role=="lease-record";
  }
  static string PublicationEntryIdentity(FILEINFO info,bool directory){
   ulong file=((ulong)info.indexHigh<<32)|info.indexLow,ticks=((ulong)info.c2<<32)|info.c1;
   const ulong UnixEpoch=116444736000000000UL;
   if((info.attributes&0x410)!=(directory?0x10u:0u)||!directory&&info.links!=1
      ||file==0||ticks<=UnixEpoch||ticks-UnixEpoch>ulong.MaxValue/100)return null;
   return info.serial+":"+file+":"+((ticks-UnixEpoch)*100);
  }
  static bool ValidMutexIdentity(string[] fields,int start){
   if(fields.Length!=start+3)return false;
   ulong item;
   for(int i=start;i<fields.Length;i++)
    if(!ulong.TryParse(fields[i],out item)||fields[i]!=item.ToString()||(i>start&&item==0))return false;
   return true;
  }
  string UseMutex(string[] request,string state,out string pins){
   pins="-";
   string role=request[6],value=request[7],exact;
   string[] fields=value.Split(':');
   if(!IsPublicationMutexRole(role)||!Hex(fields[0],64)||fields.Length!=1&&!ValidMutexIdentity(fields,1))return "refused";
   if(UseEpoch(request,state,out exact)!="claimed")return "refused";
   bool pin=request[1]=="mutex-pin";
   if(pin&&fields[0]==Zero||!pin&&value!=Zero)return "refused";
   string old;
   if(pin&&publisher.MutexPins.TryGetValue(role,out old)&&!Same(old,value))return "conflict";
   if(pin)publisher.MutexPins[role]=value;
   List<string> entries=new List<string>();
   foreach(EpochOwner writer in writers){
    string digest;
    if(!writer.MutexPins.TryGetValue(role,out digest))continue;
    uint process=WaitForSingleObject(writer.Process,0);
    if(writer==publisher?process!=258:process!=0)return "refused";
    entries.Add(writer.Epoch+":"+writer.Pid+":"+writer.Created+":"+writer.Session+":"+(process==258?"live":"stopped")+":"+digest.Split(':')[0]);
   }
   if(entries.Count>0)pins=string.Join(",",entries.ToArray());
   return pin?"pinned":"observed";
  }
  static string DecodeMutexPath(string encoded){
   if(encoded.Length==0||encoded.Length>1700)return null;
   foreach(char cell in encoded)
    if(!(cell>='A'&&cell<='Z'||cell>='a'&&cell<='z'||cell>='0'&&cell<='9'||cell=='-'||cell=='_'))return null;
   string base64=encoded.Replace('-','+').Replace('_','/');
   try{
    string file=new UTF8Encoding(false,true).GetString(Convert.FromBase64String(base64.PadRight((base64.Length+3)/4*4,'=')));
    return file.StartsWith(@"\\?\",StringComparison.Ordinal)&&file.IndexOf('\0')<0?file:null;
   }catch(ArgumentException){return null;}catch(FormatException){return null;}
  }
  string MovePublicationMutex(string[] request,string state,out uint error){
   error=0;
   string role=request[6],value=request[7],phase=request[10],exact;
   bool stash=phase=="lease-stash";
   if(!IsPublicationMutexRole(role)||!Hex(value,64)||value==Zero
      ||(phase!="publish"&&phase!="release"&&phase!="archive"&&!stash)||stash!=(role=="lease-record")
      ||UseEpoch(request,state,out exact)!="claimed")return "refused";
   string source=DecodeMutexPath(request[8]),destination=DecodeMutexPath(request[9]);
   if(source==null||destination==null||string.Equals(source,destination,StringComparison.OrdinalIgnoreCase))return "refused";
   bool archive=phase=="archive";
   EpochOwner matched=null;
   string identity=null;
   foreach(EpochOwner writer in writers){
    string digest;
    if(!(archive?writer!=publisher:writer==publisher)||!writer.MutexPins.TryGetValue(role,out digest)
       ||!digest.StartsWith(value+":",StringComparison.Ordinal)||WaitForSingleObject(writer.Process,0)!=(archive?0u:258u))continue;
    if(matched!=null)return "refused";
    matched=writer;identity=digest.Substring(65);
   }
   if(matched==null||!ValidMutexIdentity(request[11].Split(':'),0))return "refused";
   if(stash){
    int tail=source.LastIndexOf('\\');
    if(tail<4||tail+70!=source.Length||!Hex(source.Substring(tail+1,64),64)||!source.EndsWith(".json",StringComparison.Ordinal)
       ||!destination.EndsWith("\\retained-unit-leases\\"+request[2]+source.Substring(tail),StringComparison.OrdinalIgnoreCase))return "refused";
    return RenamePublicationEntry(source,destination,identity,request[11],value,out error);
   }
   bool publish=phase=="publish";
   string escrow=publish?source:destination;
   string slot=role=="lease-preflight"?"lease-1":role=="lease-terminal"?"lease-2":role+"-1";
   string suffix="\\"+request[2]+"\\"+matched.Epoch+"\\"+slot+(publish?".prepared":".retired");
   if(!escrow.EndsWith(suffix,StringComparison.OrdinalIgnoreCase))return "refused";
   return RenamePublicationEntry(source,destination,identity,request[11],null,out error);
  }
  string RenamePublicationEntry(string source,string destination,string identity,string targetIdentity,string fileSha,out uint error){
   error=0;
   bool directory=fileSha==null;
   int separator=destination.LastIndexOf('\\');
   if(separator<4||separator==destination.Length-1)return "refused";
   const uint OpenDirectory=0x02200000,ReadAttributes=0x80,Delete=0x10000,ShareReadWrite=3,OpenExisting=3;
   IntPtr folder=CreateFileW(source,ReadAttributes|Delete|(directory?0u:1u),directory?ShareReadWrite:1u,IntPtr.Zero,OpenExisting,OpenDirectory,IntPtr.Zero);
   if(!Valid(folder)){error=(uint)Marshal.GetLastWin32Error();return "move-failed";}
   IntPtr target=CreateFileW(destination.Substring(0,separator),ReadAttributes|(directory?4u:2u),ShareReadWrite,IntPtr.Zero,OpenExisting,OpenDirectory,IntPtr.Zero);
   try{
    FILEINFO from,to;
    if(!Valid(target)||!GetFileInformationByHandle(folder,out from)||!GetFileInformationByHandle(target,out to)
       ||!Same(PublicationEntryIdentity(from,directory)??"",identity)||!Same(PublicationEntryIdentity(to,true)??"",targetIdentity)
       ||from.serial!=to.serial)return "refused";
    if(!directory){
     if(from.sizeHigh!=0||from.sizeLow==0||from.sizeLow>16384)return "refused";
     uint count;byte[] bytes=new byte[from.sizeLow];
     if(!ReadFile(folder,bytes,from.sizeLow,out count,IntPtr.Zero)||count!=from.sizeLow||!Same(Sha(bytes),fileSha))return "refused";
    }
    byte[] leaf=Encoding.Unicode.GetBytes(destination.Substring(separator+1)+"\0");
    int fileNameOffset=2*IntPtr.Size+4;
    byte[] info=new byte[fileNameOffset+leaf.Length];
    IntPtr buffer=Marshal.AllocHGlobal(info.Length);
    try{
     Buffer.BlockCopy(leaf,0,info,fileNameOffset,leaf.Length);
     Marshal.Copy(info,0,buffer,info.Length);
     Marshal.WriteIntPtr(buffer,IntPtr.Size,target);
     Marshal.WriteInt32(buffer,2*IntPtr.Size,leaf.Length-2);
     // The exact source and target directory stay open across the no-replace move.
     // Serve serializes the move and every epoch claim on the same keeper.
     if(WaitForSingleObject(publisher.Process,0)!=258)return "refused";
     IO_STATUS io;
     int status=NtSetInformationFile(folder,out io,buffer,(uint)info.Length,10);
     if(status==0)return "moved";
     error=RtlNtStatusToDosError(status);
     return "move-failed";
    }finally{Marshal.FreeHGlobal(buffer);}
   }finally{if(Valid(target))CloseHandle(target);CloseHandle(folder);}
  }
  string UseProducer(string[] request,int next,string state,bool measured,uint active){
   string operation=request[1],attemptHash=request[2],anchorHash=request[3],resultHash=request[4];
   string previousRow=request[6],row=request[7],previousJournal=request[8],journal=request[9],transition=request[10];
   bool emptyHead=next==0&&previousRow==Zero&&row==Zero&&previousJournal==Zero&&journal==Zero;
   bool empty=emptyHead&&transition==Zero;
   if(producerKey==null)return "refused";
   if(operation=="producer-read"){
    if(state!="stopped"||!empty||attemptHash!=Zero||anchorHash!=Zero||resultHash!=Zero)return "refused";
    return attempt==Zero?"uninitialized":pendingFrame!=null?"pending":"confirmed";
   }
   if(startupRefused||WaitForSingleObject(Coordinator,0)!=258||attemptHash==Zero||anchorHash==Zero||resultHash==Zero)return "refused";
   if(operation=="producer-init"&&empty){
    if(attempt!=Zero&&(!Same(attemptHash,attempt)||!Same(anchorHash,anchor)||!Same(resultHash,result)))return "conflict";
    attempt=attemptHash;anchor=anchorHash;result=resultHash;return "initialized";
   }
   if(operation=="producer-stop"){
    if(!holdForProducer||!armed||!measured||!empty||attempt==Zero||!Same(attemptHash,attempt)
       ||!Same(anchorHash,anchor)||!Same(resultHash,result))return "refused";
    if(active==0&&terminal!=null)return "already-joined";
    // Keep the authenticating supervisor and its journal alive. The handle was
    // bound at suspended creation and no process address comes from the caller.
    if(!producerStopRequested&&active!=0&&!TerminateJobObject(job,1)&&Active(job)!=0)return "stop-unproved";
    producerStopRequested=true;
    return "stop-requested";
   }
   if(operation=="producer-release"||operation=="producer-release-confirm"||operation=="producer-release-observed"){
    if(!holdForProducer||!emptyHead||transition==Zero||attempt==Zero||!Same(attemptHash,attempt)||!Same(anchorHash,anchor)||!Same(resultHash,result)
       ||pendingFrame!=null)return "refused";
    if(operation=="producer-release"&&waitingForProducer&&!released.WaitOne(0)){
     if(pendingRelease!=null&&!Same(transition,pendingRelease))return "refused";
     pendingRelease=transition;releaseSequence=sequence;return "release-authorized";
    }
    if(pendingRelease==null||!Same(transition,pendingRelease)||sequence!=releaseSequence)return "refused";
    if(operation=="producer-release-observed")return armed?"released":"waiting";
    return operation=="producer-release-confirm"&&waitingForProducer&&!released.WaitOne(0)?"release-committed":"refused";
   }
   if(attempt==Zero||!Same(attemptHash,attempt)||!Same(anchorHash,anchor)||!Same(resultHash,result)
      ||row==Zero||journal==Zero||transition==Zero)return "conflict";
   string template=string.Join(" ",request,2,9);
   if(operation=="producer-confirm"&&pendingFrame==null&&lastFrame!=null&&Same(lastFrame,template))return "confirmed";
   if(sequence==int.MaxValue||next!=sequence+1||!Same(previousRow,headRow)||!Same(previousJournal,headJournal))return "conflict";
   if(operation=="producer-prepare"){
    if(pendingFrame!=null)return Same(pendingFrame,template)?"reserved":"conflict";
    pendingFrame=template;pendingTransition=transition;return "reserved";
   }
   if(operation=="producer-confirm"&&pendingFrame!=null&&Same(pendingFrame,template)){
    sequence=next;headRow=row;headJournal=journal;lastFrame=pendingFrame;pendingTransition=Zero;pendingFrame=null;
    return "confirmed";
   }
   return "conflict";
  }
  bool ReadBounded(byte[] bytes,out uint count,int time){
   count=0;
   Stopwatch clock=Stopwatch.StartNew();
   while(!stop&&clock.ElapsedMilliseconds<time){
    if(ReadFile(pipe,bytes,(uint)bytes.Length,out count,IntPtr.Zero))return count>0&&count<bytes.Length;
    if(Marshal.GetLastWin32Error()!=232)break;
    System.Threading.Thread.Sleep(10);
   }
   return false;
  }
  void Serve(){
   while(!stop){
    if(!ConnectNamedPipe(pipe,IntPtr.Zero)){
     int error=Marshal.GetLastWin32Error();
     if(error!=535){
      if(error==232)DisconnectNamedPipe(pipe);
      System.Threading.Thread.Sleep(15);continue;
     }
    }
    try{
     byte[] bytes=new byte[4096];uint count;
     if(!ReadBounded(bytes,out count,300))continue;
     string[] request=Encoding.ASCII.GetString(bytes,0,(int)count).Split(' ');
     if(request.Length<2||!Hex(request[0],64))continue;
     string nonce=request[0],operation=request[1];
     bool producer=operation=="producer-init"||operation=="producer-prepare"||operation=="producer-confirm"||operation=="producer-read"||operation=="producer-stop"
       ||operation=="producer-release"||operation=="producer-release-confirm"||operation=="producer-release-observed";
     bool epoch=operation=="epoch-claim"||operation=="epoch-assert";
     bool mutex=operation=="mutex-pin"||operation=="mutex-read";
     bool mutexMove=operation=="mutex-move";
     int next=0;
     byte[] credential=key;
     if(producer){
      if(!ValidProducer(request,out next))continue;
      if(operation!="producer-read")credential=producerKey;
      if(credential==null||!Same(request[11],Mac(credential,Domain+"/producer-request/"+nonce+"/"+scope+"/"+string.Join("/",request,1,10))))continue;
     }else if(epoch||mutex||mutexMove){
      int last=mutexMove?12:mutex?8:6;
      if(request.Length!=last+1||!Hex(request[2],64)||!Hex(request[3],64)||!Hex(request[last],64)
         ||!Same(request[last],Mac(key,Domain+"/epoch-request/"+nonce+"/"+scope+"/"+string.Join("/",request,1,last-1))))continue;
     }else if(request.Length!=5||!Hex(request[3],64)||!Hex(request[4],64)
        ||!Same(request[4],Mac(key,Domain+"/request/"+nonce+"/"+scope+"/"+operation+"/"+request[2]+"/"+request[3])))continue;
     uint active=Active(job);EXT flags;
     bool measured=active!=uint.MaxValue&&QueryInformationJobObject(job,9,out flags,ExtSize,IntPtr.Zero)&&flags.basic.flags==0x2000;
     string journal=terminal;
     string state=measured&&active>0&&waitingForProducer&&!released.WaitOne(0)&&WaitForSingleObject(Coordinator,0)==258?"suspended"
       :armed&&measured&&active>0?"alive":measured&&active==0&&journal!=null&&CoordinatorStopped()?"stopped":"unknown";
     string applied,payload=header+" "+state+" "+active+" "+(state=="stopped"?journal:Zero)+" "+operation+" ";
     if(producer){
      applied=UseProducer(request,next,state,measured,active);
      payload+=applied+" "+attempt+" "+anchor+" "+result+" "+sequence+" "+headRow+" "+headJournal+" "+pendingTransition+" "+request[10];
     }else if(mutexMove){
      uint error;
      applied=MovePublicationMutex(request,state,out error);
      payload+=applied+" "+request[2]+" "+request[3]+" "+request[6]+" "+error;
     }else if(mutex){
      string pins;
      applied=UseMutex(request,state,out pins);
      payload+=applied+" "+request[2]+" "+request[3]+" "+request[6]+" "+pins;
     }else if(epoch){
      string exact;
      applied=UseEpoch(request,state,out exact);
      payload+=applied+" "+request[2]+" "+request[3]+" "+exact;
     }else{
      string pinned;
      applied=UsePin(operation,request[2],request[3],state,out pinned);
      payload+=request[2]+" "+applied+" "+pinned;
     }
     string mac=Mac(credential,Domain+"/"+nonce+"/"+payload);
     byte[] answer=Encoding.ASCII.GetBytes(payload+" "+mac);
     uint written;
     bool sent=WriteFile(pipe,answer,(uint)answer.Length,out written,IntPtr.Zero)&&written==answer.Length;
     if(sent&&(applied=="acknowledged"||applied=="release-committed")){
      // The verified reader must receive the exact reply before the original
      // keeper is retired. A missing confirmation leaves the lease bounded.
      byte[] confirmation=new byte[65];
      if(ReadBounded(confirmation,out count,750)&&count==64&&Same(Sha(answer),Encoding.ASCII.GetString(confirmation,0,(int)count))){
       if(applied=="acknowledged")acknowledged.Set();
       else if(waitingForProducer&&WaitForSingleObject(Coordinator,0)==258)released.Set();
      }
     }else if(sent){
      // Leave the short response queued long enough for the connected reader.
      System.Threading.Thread.Sleep(80);
     }
    }catch{}finally{DisconnectNamedPipe(pipe);}
   }
  }
  public void Close(){
   stop=true;
   if(threadStarted)thread.Join(600);
   if(Valid(pipe))CloseHandle(pipe);
   if(Valid(Coordinator))CloseHandle(Coordinator);
   if(key!=null)Array.Clear(key,0,key.Length);
   if(producerKey!=null)Array.Clear(producerKey,0,producerKey.Length);
   foreach(EpochOwner writer in writers)if(Valid(writer.Process))CloseHandle(writer.Process);
   if(sealedPublisher!=null&&Valid(sealedPublisher.Process))CloseHandle(sealedPublisher.Process);
   acknowledged.Dispose();
   publisherClaimed.Dispose();
   released.Dispose();
  }
 }
 static string ObserveRetained(string name,string command,string expectedPid,string expectedCreated,string expectedSession,bool startupHello){
  if(!Hex(name,32)||command.Length==0||command.Length>4095)return null;
  // Even an impostor listening at the old path cannot impersonate this client.
  const uint QosIdentification=0x00110000;
  IntPtr pipe;
  Stopwatch wait=Stopwatch.StartNew();
  do{
   pipe=CreateFileW(RetainedPipe(name),0xC0000000,0,IntPtr.Zero,3,QosIdentification,IntPtr.Zero);
   int error=Marshal.GetLastWin32Error();
   if(Valid(pipe)||!startupHello||(error!=2&&error!=231)||wait.ElapsedMilliseconds>=2500)break;
   System.Threading.Thread.Sleep(20);
  }while(true);
  if(!Valid(pipe))return null;
  IntPtr peer=IntPtr.Zero;
  try{
   uint pid;
   if(!GetNamedPipeServerProcessId(pipe,out pid))return null;
   peer=OpenProcess(0x101000,false,pid);
   long created=Valid(peer)?Created(peer):0,session=SessionOf(pid);
   if(created<=0||session<0||session!=SessionOf(GetCurrentProcessId())||WaitForSingleObject(peer,0)!=258)return null;
   if(expectedPid!=null&&(pid.ToString()!=expectedPid||created.ToString()!=expectedCreated||session.ToString()!=expectedSession))return null;
   uint count;byte[] challenge=Encoding.ASCII.GetBytes(command),answer=new byte[1024];
   if(!WriteFile(pipe,challenge,(uint)challenge.Length,out count,IntPtr.Zero)||count!=challenge.Length)return null;
   if(!ReadFile(pipe,answer,(uint)answer.Length,out count,IntPtr.Zero)||count==0||count>=answer.Length)return null;
   uint after;
   if(!GetNamedPipeServerProcessId(pipe,out after)||after!=pid||Created(peer)!=created||WaitForSingleObject(peer,0)!=258)return null;
   string response=Encoding.ASCII.GetString(answer,0,(int)count);
   string[] cells=response.Split(' ');
   if((cells.Length==16&&cells[13]=="acknowledged")||(cells.Length==22&&cells[11]=="producer-release-confirm"&&cells[12]=="release-committed")){
    byte[] acknowledgement=new byte[count];
    Array.Copy(answer,acknowledgement,(int)count);
    byte[] received=Encoding.ASCII.GetBytes(Sha(acknowledgement));
    if(!WriteFile(pipe,received,(uint)received.Length,out count,IntPtr.Zero)||count!=received.Length)return null;
   }
   return pid+" "+created+" "+session+" "+response;
  }finally{if(Valid(peer))CloseHandle(peer);CloseHandle(pipe);}
 }
 static string FailedBody(string stage,int error){return "\"event\":\"custody-failed\",\"stage\":\""+stage+"\",\"native_error\":"+error+",\"root_started\":0";}
 static STARTEX Startup(IntPtr list,IntPtr input,IntPtr output,IntPtr error,bool hide){
  STARTEX s=new STARTEX();s.start.cb=Marshal.SizeOf(typeof(STARTEX));s.start.flags=0x101;s.start.show=(ushort)(hide?0:10);
  s.start.stdin=input;s.start.stdout=output;s.start.stderr=error;s.list=list;return s;
 }
 public static Result Entry(string packet){
  Result r=new Result();r.Code=Reserved;
  string[] parts=packet.Split('.');string[] f=new string[parts.Length];
  for(int i=0;i<parts.Length;i++)f[i]=Encoding.UTF8.GetString(Convert.FromBase64String(parts[i]));
  if(f.Length<2||f[0]!="1")return r;
  if((f[1]=="supervise"&&f.Length==11)||(f[1]=="supervise-retained"&&(f.Length==15||f.Length==16||(f.Length==17&&f[16]=="hold")))){
   r.Code=Supervise(f,Sha(Encoding.UTF8.GetBytes(packet)));return r;
  }
  if((f[1]=="observe-retained"&&(f.Length==4||f.Length==7))||(f[1]=="observe-retained-hello"&&f.Length==4)){
   r.Output=ObserveRetained(f[2],f[3],f.Length==7?f[4]:null,f.Length==7?f[5]:null,f.Length==7?f[6]:null,f[1]=="observe-retained-hello");r.Code=0;return r;
  }
  if(f[1]=="observe"&&f.Length==4){r.Output=Observe(f[2],f[3]);r.Code=0;return r;}
  if(f[1]=="probe"&&f.Length==3){r.Output=Probe(f[2]);r.Code=0;return r;}
  if(f[1]=="breakaway"&&f.Length==4){r.Output=Breakaway(f[2],f[3]);r.Code=0;return r;}
  return r;
 }
 static int Supervise(string[] f,string packetSha){
  string nonce=f[2],jobName=f[3],journalPath=f[4],app=f[5],command=f[6],cwd=f[7],env=f[8],flags=f[9],bindingSha=f[10];
  START si;GetStartupInfoW(out si);IntPtr[] fds=Fds(si);
  Journal j=new Journal(fds.Length>3?fds[3]:IntPtr.Zero);
  bool retains=f.Length>=15;
  if(!Hex(nonce,32)||!Hex(bindingSha,64)||jobName!="Local\\ForgeProcessTree-"+nonce||flags.Length!=4
    ||fds.Length<6||(retains&&(fds.Length<7||!Valid(fds[6])))){j.Write(FailedBody("packet",0));j.Close();return Reserved;}
  SetConsoleCtrlHandler(Ignore,true);
  uint self=GetCurrentProcessId();
  int opened=j.Open(journalPath);
  if(opened!=0){j.Write(FailedBody("journal",opened));j.Close();return Reserved;}
  j.Write("\"event\":\"supervisor-started\",\"nonce\":\""+nonce+"\",\"packet_sha256\":\""+packetSha+"\",\"binding_sha256\":\""+bindingSha+"\",\"supervisor_pid\":"+self+",\"supervisor_created\":\""+Created(GetCurrentProcess())+"\",\"session\":"+SessionOf(self)+",\"appcontainer\":"+AppContainer());
  bool hide=flags[0]=='h';
  IntPtr input=fds[0],output=flags[2]=='p'?fds[4]:fds[1],error=flags[3]=='p'?fds[5]:fds[2];
  IntPtr job=IntPtr.Zero,envBlock=IntPtr.Zero;PROCESS p=new PROCESS();Attr attr=new Attr();RetainedPeer retained=null;bool resumed=false;int code=Reserved;
  try{
   job=CreateJobObjectW(IntPtr.Zero,jobName);int err=Marshal.GetLastWin32Error();
   if(!Valid(job)){job=IntPtr.Zero;throw new Failure("job-create",err);}
   if(err==183)throw new Failure("job-collision",183);
   EXT limits=new EXT();limits.basic.flags=0x2000;
   if(!SetInformationJobObject(job,9,ref limits,ExtSize))throw Fail("job-limit");
   EXT back;if(!QueryInformationJobObject(job,9,out back,ExtSize,IntPtr.Zero))throw Fail("job-reread");
   if(back.basic.flags!=0x2000)throw new Failure("job-limit-mismatch",0);
   uint hf;if(!GetHandleInformation(job,out hf))throw Fail("job-handle");
   if((hf&1)!=0)throw new Failure("job-handle-inheritable",0);
   IntPtr[] std=new IntPtr[]{input,output,error};
   foreach(IntPtr h in std){if(!Valid(h))throw new Failure("stdio",6);if(!SetHandleInformation(h,1,1))throw Fail("stdio");}
   attr.Build(job,std);
   envBlock=Marshal.StringToHGlobalUni(env.Length==0?"\0":env);
   STARTEX start=Startup(attr.List,input,output,error,hide);
   uint create=0x4|0x80000|0x400|(hide?0x08000000u:0u);
   if(!CreateProcessW(app,new StringBuilder(command,command.Length+1),IntPtr.Zero,IntPtr.Zero,true,create,envBlock,cwd,ref start,out p))throw Fail("root-create");
   bool inJob;if(!IsProcessInJob(p.process,job,out inJob))throw Fail("in-job");
   if(!inJob)throw new Failure("in-job",0);
   long rootCreated=Created(p.process);if(rootCreated==0)throw Fail("root-identity");
   if(retains)retained=new RetainedPeer(nonce,f[11],f[12],f[13],f[14],f.Length>=16?f[15]:null,f.Length==17,job,p,rootCreated);
   uint active=Active(job);
   j.Write("\"event\":\"custody-established\",\"job_flags\":"+back.basic.flags+",\"job_handle_inheritable\":0,\"root_pid\":"+p.pid+",\"root_created\":\""+rootCreated+"\",\"in_job\":1,\"active\":"+active);
   if(j.Failed)throw new Failure("journal",0);
   // The supervisor keeps no copy of the transport ends: EOF and broken-pipe
   // semantics belong to the root and its members alone.
   CloseHandle(fds[0]);SetStdHandle(-10,IntPtr.Zero);
   if(flags[2]=='p')CloseHandle(fds[4]);
   if(flags[3]=='p')CloseHandle(fds[5]);
   uint exit=unchecked((uint)Reserved);
   string unreleased=f.Length==17?retained.WaitForProducer():null;
   if(unreleased!=null){
    if(!TerminateProcess(p.process,exit)||WaitForSingleObject(p.process,10000)!=0)throw Fail("retained-origin");
    j.Write("\"event\":\"root-not-released\",\"reason\":\""+unreleased+"\"");
   }else{
    if(ResumeThread(p.thread)==0xFFFFFFFF)throw Fail("resume");
    resumed=true;
    bool interrupted=false;
    if(retained!=null){
     retained.Arm();
     uint signalled=WaitForMultipleObjects(2,new IntPtr[]{retained.Coordinator,p.process},false,0xFFFFFFFF);
     if(signalled>1)throw Fail("retained-origin");
     interrupted=signalled==0;
     if(interrupted&&Active(job)>0)TerminateJobObject(job,1);
    }else WaitForSingleObject(p.process,0xFFFFFFFF);
    if(interrupted&&WaitForSingleObject(p.process,10000)!=0)throw Fail("retained-origin");
    GetExitCodeProcess(p.process,out exit);
    j.Write("\"event\":\"root-exited\",\"exit_code\":"+exit);
   }
   uint survivors=Active(job);
   if(survivors>0&&survivors!=uint.MaxValue)TerminateJobObject(job,1);
   bool empty=Join(job,10000);ACCOUNT acc;bool counted=QueryAccount(job,1,out acc,AccountSize,IntPtr.Zero);
   j.Write("\"event\":\""+(empty&&counted?"family-empty":"family-unproved")+"\",\"active\":"+(counted?acc.active:0)+",\"total\":"+(counted?acc.total:0)+",\"terminated\":"+(counted?acc.terminated:0)+",\"survivors\":"+(survivors==uint.MaxValue?0:survivors));
   code=unchecked((int)exit);
   if(retained!=null&&empty&&counted){
    string retainedJournal=j.Digest();
    j.Close();
    uint written;
    WriteFile(fds[6],BitConverter.GetBytes(code),4,out written,IntPtr.Zero);
    CloseHandle(fds[6]);fds[6]=IntPtr.Zero;
    retained.Retain(retainedJournal);
   }
  }catch(Exception x){
   Failure failure=x as Failure;string stage=failure!=null?failure.Stage:"internal";int native=failure!=null?failure.Error:0;
   if(resumed){if(Valid(job))TerminateJobObject(job,1);j.Write("\"event\":\"family-unproved\",\"active\":0,\"total\":0,\"terminated\":0,\"survivors\":0");}
   else{if(Valid(p.process)){TerminateProcess(p.process,unchecked((uint)Reserved));WaitForSingleObject(p.process,5000);}j.Write(FailedBody(stage,native));}
   code=Reserved;
  }finally{
   if(retained!=null)retained.Close();
   if(retains&&Valid(fds[6]))CloseHandle(fds[6]);
   attr.Free();if(envBlock!=IntPtr.Zero)Marshal.FreeHGlobal(envBlock);
   if(Valid(p.thread))CloseHandle(p.thread);if(Valid(p.process))CloseHandle(p.process);
   if(Valid(job))CloseHandle(job);j.Close();
  }
  return code;
 }
 // Immediate exit with the exact code: the CLR shutdown path of Environment.Exit
 // costs seconds in Windows PowerShell and could still touch host streams.
 public static void Quit(int code){TerminateProcess(GetCurrentProcess(),unchecked((uint)code));}
 public static IntPtr OpenQuery(string name){IntPtr h=OpenJobObjectW(4,false,name);return Valid(h)?h:IntPtr.Zero;}
 public static void Release(IntPtr handle){if(Valid(handle))CloseHandle(handle);}
 static string Observe(string name,string ids){
  uint self=GetCurrentProcessId();StringBuilder o=new StringBuilder();IntPtr job=IntPtr.Zero;
  o.Append("{\"session\":").Append(SessionOf(self)).Append(",\"appcontainer\":").Append(AppContainer());
  try{
   if(name.Length>0){
    job=OpenJobObjectW(4,false,name);int err=Marshal.GetLastWin32Error();
    if(!Valid(job)){job=IntPtr.Zero;o.Append(",\"job\":\"").Append(err==2?"absent":err==5?"denied":"error").Append("\",\"job_error\":").Append(err);}
    else{ACCOUNT a;EXT e;
     if(QueryAccount(job,1,out a,AccountSize,IntPtr.Zero)&&QueryInformationJobObject(job,9,out e,ExtSize,IntPtr.Zero))o.Append(",\"job\":\"open\",\"active\":").Append(a.active).Append(",\"total\":").Append(a.total).Append(",\"terminated\":").Append(a.terminated).Append(",\"flags\":").Append(e.basic.flags);
     else o.Append(",\"job\":\"error\",\"job_error\":").Append(Marshal.GetLastWin32Error());}
   }else o.Append(",\"job\":\"none\"");
   o.Append(",\"ids\":[");string[] rows=ids.Length>0?ids.Split(';'):new string[0];int written=0;
   for(int i=0;i<rows.Length&&i<256;i++){
    string[] kv=rows[i].Split(':');uint pid;long expected;
    if(kv.Length!=2||!uint.TryParse(kv[0],out pid)||!long.TryParse(kv[1],out expected))continue;
    IntPtr h=OpenProcess(0x1000|0x100000,false,pid);int err=Marshal.GetLastWin32Error();string state;long actual=0;int member=-1;
    if(!Valid(h))state=err==87?"absent":err==5?"denied":"error";
    else{try{actual=Created(h);
     if(actual==0)state="error";else if(expected!=0&&actual!=expected)state="reused";
     else{state=WaitForSingleObject(h,0)==0?"exited":"alive";if(Valid(job)){bool b;member=IsProcessInJob(h,job,out b)?(b?1:0):-1;}}
    }finally{CloseHandle(h);}}
    if(written++>0)o.Append(',');
    o.Append("{\"pid\":").Append(pid).Append(",\"state\":\"").Append(state).Append("\",\"created\":\"").Append(actual).Append("\",\"in_job\":").Append(member).Append('}');
   }
   o.Append("]}");
  }finally{if(Valid(job))CloseHandle(job);}
  return o.ToString();
 }
 static string Probe(string name){
  Stopwatch w=Stopwatch.StartNew();IntPtr job=IntPtr.Zero,nul=IntPtr.Zero;PROCESS p=new PROCESS();Attr attr=new Attr();
  try{
   job=CreateJobObjectW(IntPtr.Zero,name);int err=Marshal.GetLastWin32Error();
   if(!Valid(job)){job=IntPtr.Zero;throw new Failure("job-create",err);}
   if(err==183)throw new Failure("job-collision",183);
   EXT limits=new EXT();limits.basic.flags=0x2000;
   if(!SetInformationJobObject(job,9,ref limits,ExtSize))throw Fail("job-limit");
   EXT back;if(!QueryInformationJobObject(job,9,out back,ExtSize,IntPtr.Zero))throw Fail("job-reread");
   if(back.basic.flags!=0x2000)throw new Failure("job-limit-mismatch",0);
   uint hf;if(!GetHandleInformation(job,out hf))throw Fail("job-handle");
   if((hf&1)!=0)throw new Failure("job-handle-inheritable",0);
   nul=CreateFileW("NUL",0xC0000000,3,IntPtr.Zero,3,0,IntPtr.Zero);if(!Valid(nul)){nul=IntPtr.Zero;throw Fail("stdio");}
   if(!SetHandleInformation(nul,1,1))throw Fail("stdio");
   attr.Build(job,new IntPtr[]{nul});
   string app=System.IO.Path.Combine(Environment.SystemDirectory,"cmd.exe");STARTEX s=Startup(attr.List,nul,nul,nul,true);
   if(!CreateProcessW(app,new StringBuilder("\""+app+"\" /d /c exit 0"),IntPtr.Zero,IntPtr.Zero,true,0x4|0x80000|0x400|0x08000000,IntPtr.Zero,Environment.SystemDirectory,ref s,out p))throw Fail("root-create");
   bool inJob;if(!IsProcessInJob(p.process,job,out inJob))throw Fail("in-job");
   if(!inJob)throw new Failure("in-job",0);
   TerminateProcess(p.process,0);WaitForSingleObject(p.process,5000);
   if(!Join(job,5000))throw new Failure("job-join",0);
   CloseHandle(p.thread);CloseHandle(p.process);p=new PROCESS();
   CloseHandle(job);job=IntPtr.Zero;
   IntPtr again=OpenJobObjectW(4,false,name);err=Marshal.GetLastWin32Error();
   if(Valid(again)){CloseHandle(again);throw new Failure("name-retained",0);}
   if(err!=2)throw new Failure("name-check",err);
   return "{\"ok\":1,\"ms\":"+w.ElapsedMilliseconds+"}";
  }catch(Exception x){Failure failure=x as Failure;return "{\"ok\":0,\"stage\":\""+(failure!=null?failure.Stage:"internal")+"\",\"native_error\":"+(failure!=null?failure.Error:0)+"}";}
  finally{if(Valid(p.process)){TerminateProcess(p.process,0);CloseHandle(p.process);}if(Valid(p.thread))CloseHandle(p.thread);attr.Free();if(Valid(nul))CloseHandle(nul);if(Valid(job))CloseHandle(job);}
 }
 // Diagnostic primitive: a member asking CREATE_BREAKAWAY_FROM_JOB must be refused.
 static string Breakaway(string app,string command){
  START s=new START();s.cb=Marshal.SizeOf(typeof(START));PROCESS p;
  if(!CreatePlain(app,new StringBuilder(command,command.Length+1),IntPtr.Zero,IntPtr.Zero,false,0x4|0x01000000|0x08000000,IntPtr.Zero,null,ref s,out p))return "{\"created\":0,\"native_error\":"+Marshal.GetLastWin32Error()+"}";
  bool any;bool asked=IsProcessInJob(p.process,IntPtr.Zero,out any);
  TerminateProcess(p.process,0);CloseHandle(p.thread);CloseHandle(p.process);
  return "{\"created\":1,\"in_any_job\":"+(asked?(any?1:0):-1)+"}";
 }
}
`;

// Fixed PowerShell bootstraps. The variable packet only ever travels in the
// supervisor's environment; the command line is constant and pinned.
const SUPERVISOR_BOOTSTRAP = [
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';$code=1179669571",
  "$probeDiag=[Environment]::GetEnvironmentVariable('FORGE_PROCESS_TREE_PROBE_DIAGNOSTIC') -eq '1';[Environment]::SetEnvironmentVariable('FORGE_PROCESS_TREE_PROBE_DIAGNOSTIC',$null);if($probeDiag){[Console]::Error.WriteLine('forge-probe:bootstrap')}",
  "try{$n=[int][Environment]::GetEnvironmentVariable('FORGE_PROCESS_TREE_PARTS');[Environment]::SetEnvironmentVariable('FORGE_PROCESS_TREE_PARTS',$null)",
  "if($n -lt 1 -or $n -gt 256){throw 'parts'}",
  "if($probeDiag){[Console]::Error.WriteLine('forge-probe:parts-read')}",
  "$s=[Text.StringBuilder]::new()",
  "if($probeDiag){[Console]::Error.WriteLine('forge-probe:builder-ready')}",
  "for($i=0;$i -lt $n;$i++){$k='FORGE_PROCESS_TREE_'+$i;[void]$s.Append([Environment]::GetEnvironmentVariable($k));[Environment]::SetEnvironmentVariable($k,$null)}",
  "$t=$s.ToString();$d=$t.IndexOf(':');if($d -lt 1){throw 'packet'}",
  "if($probeDiag){[Console]::Error.WriteLine('forge-probe:packet-ready')}",
  "if($probeDiag){[Console]::Error.WriteLine('forge-probe:assembly-load')}",
  '[void][Reflection.Assembly]::Load([Convert]::FromBase64String($t.Substring(0,$d)))',
  "if($probeDiag){[Console]::Error.WriteLine('forge-probe:native-entry')}",
  '$r=[ForgeProcessTree]::Entry($t.Substring($d+1))',
  "if($probeDiag){[Console]::Error.WriteLine('forge-probe:native-return')}",
  'if($null -ne $r.Output){$o=[Console]::OpenStandardOutput();$b=([Text.UTF8Encoding]::new($false)).GetBytes($r.Output);$o.Write($b,0,$b.Length);$o.Flush()}',
  '$code=$r.Code;[ForgeProcessTree]::Quit($code)}catch{}',
  'exit $code',
].join('\n');
// Compile pattern of forge-verification-job.ps1 (runtime csc, /noconfig, fixed
// references, no CodeDom, private build directory removed only after join).
const COMPILE_BOOTSTRAP = [
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'",
  'try{',
  "$n=[int][Environment]::GetEnvironmentVariable('FORGE_PROCESS_TREE_PARTS');if($n -lt 1 -or $n -gt 256){throw 'parts'}",
  '$s=New-Object Text.StringBuilder',
  "for($i=0;$i -lt $n;$i++){[void]$s.Append([Environment]::GetEnvironmentVariable('FORGE_PROCESS_TREE_'+$i))}",
  '$program=(New-Object Text.UTF8Encoding($false)).GetString([Convert]::FromBase64String($s.ToString()))',
  '$runtime=[Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()',
  "$compilerPath=[IO.Path]::Combine($runtime,'csc.exe');$coreReference=[IO.Path]::Combine($runtime,'mscorlib.dll');$systemReference=[IO.Path]::Combine($runtime,'System.dll')",
  "foreach($trusted in @($compilerPath,$coreReference,$systemReference)){if(-not [IO.File]::Exists($trusted) -or $trusted.Contains('\"') -or $trusted.Contains([char]0)){throw 'compiler-runtime-unavailable'}}",
  "$buildRoot=[IO.Path]::Combine([IO.Path]::GetTempPath(),'forge-process-tree-build-'+[Guid]::NewGuid().ToString('N'))",
  '[void][IO.Directory]::CreateDirectory($buildRoot)',
  "$sourceFile=[IO.Path]::Combine($buildRoot,'supervisor.cs');$assemblyFile=[IO.Path]::Combine($buildRoot,'supervisor.dll')",
  '$compiler=$null;$compileStarted=$false;$compileJoined=$true;$assembly=$null',
  'try{',
  "if($sourceFile.Contains('\"') -or $assemblyFile.Contains('\"')){throw 'compiler-path-invalid'}",
  '[IO.File]::WriteAllText($sourceFile,$program,(New-Object Text.UTF8Encoding($false)))',
  '$start=New-Object Diagnostics.ProcessStartInfo;$start.FileName=$compilerPath',
  "$start.Arguments=('/noconfig /nologo /target:library /optimize+ /nostdlib+ /reference:\"{0}\" /reference:\"{1}\" /out:\"{2}\" \"{3}\"' -f $coreReference,$systemReference,$assemblyFile,$sourceFile)",
  '$start.WorkingDirectory=$buildRoot;$start.UseShellExecute=$false;$start.CreateNoWindow=$true;$start.RedirectStandardOutput=$true;$start.RedirectStandardError=$true',
  "$compiler=New-Object Diagnostics.Process;$compiler.StartInfo=$start;if(-not $compiler.Start()){throw 'compiler-start-failed'}",
  '$compileStarted=$true;$compileJoined=$false',
  '$readers=@(@{stream=$compiler.StandardOutput.BaseStream;buffer=(New-Object byte[] 4096);read=$null;bytes=0},@{stream=$compiler.StandardError.BaseStream;buffer=(New-Object byte[] 4096);read=$null;bytes=0})',
  'foreach($reader in $readers){$reader.read=$reader.stream.ReadAsync($reader.buffer,0,$reader.buffer.Length)}',
  '$watch=[Diagnostics.Stopwatch]::StartNew()',
  'while($true){',
  'foreach($reader in $readers){if($null -ne $reader.read -and $reader.read.IsCompleted){$count=$reader.read.GetAwaiter().GetResult();if($count -eq 0){$reader.read=$null}else{$reader.bytes+=$count;if($reader.bytes -gt 1048576){throw \'compiler-output-limit\'};$reader.read=$reader.stream.ReadAsync($reader.buffer,0,$reader.buffer.Length)}}}',
  'if($compiler.HasExited -and @($readers|Where-Object{$null -ne $_.read}).Count -eq 0){break}',
  "if($watch.ElapsedMilliseconds -ge 20000){throw 'compiler-timeout'}",
  '[Threading.Thread]::Sleep(5)}',
  '$compileJoined=$compiler.WaitForExit(2000)',
  "if(-not $compileJoined -or $compiler.ExitCode -ne 0 -or -not [IO.File]::Exists($assemblyFile)){throw 'compile-failed'}",
  '$assembly=[Convert]::ToBase64String([IO.File]::ReadAllBytes($assemblyFile))',
  '}finally{',
  'if($null -ne $compiler){if($compileStarted -and -not $compileJoined){try{if(-not $compiler.HasExited){$compiler.Kill()};$compileJoined=$compiler.WaitForExit(2000)}catch{$compileJoined=$false}};$compiler.Dispose()}',
  "if(-not $compileJoined){throw 'compiler-join-unproved'}",
  '$expected=[IO.Path]::GetFullPath($buildRoot)',
  "if($expected.StartsWith([IO.Path]::GetFullPath([IO.Path]::GetTempPath()),[StringComparison]::OrdinalIgnoreCase) -and ([IO.Path]::GetFileName($expected) -match '^forge-process-tree-build-[a-f0-9]{32}$')){foreach($item in [IO.Directory]::GetFiles($expected)){[IO.File]::Delete($item)};[IO.Directory]::Delete($expected)}",
  '}',
  "$o=[Console]::OpenStandardOutput();$b=(New-Object Text.UTF8Encoding($false)).GetBytes('{\"schema\":1,\"assembly\":\"'+$assembly+'\"}');$o.Write($b,0,$b.Length);$o.Flush();exit 0",
  "}catch{$o=[Console]::OpenStandardOutput();$b=(New-Object Text.UTF8Encoding($false)).GetBytes('{\"schema\":1,\"error\":\"compile-failed\"}');$o.Write($b,0,$b.Length);$o.Flush();exit 1}",
].join('\n');
const encoded = script => Buffer.from(script, 'utf16le').toString('base64');
const NATIVE_SOURCE = Object.freeze({ csharp: CSHARP, supervisor: SUPERVISOR_BOOTSTRAP, compile: COMPILE_BOOTSTRAP });
const NATIVE_SHA256 = sha(JSON.stringify([CSHARP, SUPERVISOR_BOOTSTRAP, COMPILE_BOOTSTRAP]));
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const PS_ARGS = script => ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(script)];
const SUPERVISOR_ARGS = Object.freeze(PS_ARGS(SUPERVISOR_BOOTSTRAP));
const NEUTRAL_CWD = path.dirname(POWERSHELL);
function chunkEnv(text) {
  const env = {}, parts = Math.ceil(text.length / LIMITS.part_chars) || 1;
  for (let i = 0; i < parts; i++) env[`FORGE_PROCESS_TREE_${i}`] = text.slice(i * LIMITS.part_chars, (i + 1) * LIMITS.part_chars);
  env.FORGE_PROCESS_TREE_PARTS = String(parts);
  return env;
}
const b64 = text => Buffer.from(String(text), 'utf8').toString('base64');

// ── Capability: compile once + probe once per process (memory only) ────────
const preparations = new WeakMap();
let defaultPreparation = null;
function collect(command, args, options, timeoutMs) {
  return new Promise(resolve => {
    let child, out = [], err = [], size = 0, errSize = 0, done = false, timer, grace;
    let spawned = false, exited = false, closed = false, timedOut = false, killRequested = false, spawnError = null;
    const outHash = crypto.createHash('sha256'), errHash = crypto.createHash('sha256');
    const errorCode = error => ['ENOENT', 'EACCES', 'EPERM', 'EINVAL', 'E2BIG'].includes(error?.code) ? error.code : 'other';
    const finish = status => {
      if (done) return;
      done = true; clearTimeout(timer); clearTimeout(grace);
      resolve({ status: timedOut ? null : status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
        timedOut, spawned, exited, closed, child_joined: closed, kill_requested: killRequested, spawn_error_code: spawnError,
        stdout_bytes: size, stderr_bytes: errSize, stdout_sha256: outHash.digest('hex'), stderr_sha256: errHash.digest('hex') });
    };
    timer = setTimeout(() => {
      timedOut = true;
      try { killRequested = child?.kill() === true; } catch { /* no observed termination */ }
      // A request to kill is not proof of exit. Keep the captured bytes and wait
      // briefly for the actual close; report unknown child join when absent.
      grace = setTimeout(() => finish(null), 1000);
    }, timeoutMs);
    timer.unref?.();
    try { child = cp.spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false }); }
    catch (error) { spawnError = errorCode(error); finish(null); return; }
    child.on('spawn', () => { spawned = true; });
    child.on('error', error => { spawnError = errorCode(error); });
    child.on('exit', () => { exited = true; });
    child.stdout.on('data', chunk => {
      if (done) return;
      outHash.update(chunk); const remaining = Math.max(0, 4 * 1024 * 1024 - size);
      if (remaining) out.push(chunk.subarray(0, remaining)); size += chunk.length;
    });
    child.stderr.on('data', chunk => {
      if (done) return;
      errHash.update(chunk); const remaining = Math.max(0, 16384 - errSize);
      if (remaining) err.push(chunk.subarray(0, remaining)); errSize += chunk.length;
    });
    child.on('close', status => { closed = true; finish(status); });
  });
}
function probeDiagnostic(result, probe) {
  const stages = ['job-create', 'job-collision', 'job-limit', 'job-reread', 'job-limit-mismatch', 'job-handle',
    'job-handle-inheritable', 'stdio', 'attributes', 'atomic-job-list', 'stdio-handle-list', 'root-create',
    'in-job', 'job-join', 'name-retained', 'name-check', 'internal'];
  const markers = String(result.stderr || '').split(/\r?\n/)
    .filter(line => /^forge-probe:(bootstrap|parts-read|builder-ready|packet-ready|assembly-load|native-entry|native-return)$/.test(line)).slice(0, 16);
  // Closed diagnostics only: never expose assembly, environment or raw streams.
  return Object.freeze({ schema_version: 1, timed_out: result.timedOut === true,
    status: Number.isInteger(result.status) ? result.status : null,
    spawn_observed: result.spawned === true, exit_observed: result.exited === true, close_observed: result.closed === true,
    child_joined: result.child_joined === true, descendants_joined: 'not-observed',
    kill_requested: result.kill_requested === true, spawn_error_code: result.spawn_error_code || null,
    stdout_bytes: result.stdout_bytes, stderr_bytes: result.stderr_bytes,
    stdout_sha256: result.stdout_sha256, stderr_sha256: result.stderr_sha256, markers: Object.freeze(markers),
    native_ok: probe?.ok === 1 ? 1 : probe?.ok === 0 ? 0 : null,
    native_stage: stages.includes(probe?.stage) ? probe.stage : null,
    native_error: Number.isInteger(probe?.native_error) ? probe.native_error : null });
}
function nativePacket(assembly, fields) { return `${assembly}:${fields.map(b64).join('.')}`; }
async function prepareFresh(options) {
  const started = Date.now(), timings = {};
  const unavailable = (stage, diagnostic) => Object.freeze({ available: false, reason_code: 'process-tree-custody-unavailable', stage,
    ...(diagnostic ? { probe_diagnostic: diagnostic } : {}),
    timings: Object.freeze({ ...timings, total_ms: Date.now() - started }) });
  if (process.platform !== 'win32') return unavailable('platform');
  try { if (!fs.statSync(POWERSHELL).isFile()) return unavailable('powershell'); } catch { return unavailable('powershell'); }
  const inject = options.inject || null;
  if (inject === 'powershell') return unavailable('powershell');
  const compileEnv = { ...(options.compileEnv || process.env), ...chunkEnv(b64(inject === 'compile' ? CSHARP.replace('public static class ForgeProcessTree {', 'public static class ForgeProcessTree @ {') : CSHARP)) };
  if (typeof options.temp === 'string') Object.assign(compileEnv, { TEMP: options.temp, TMP: options.temp });
  const compileStart = Date.now();
  const compiled = await collect(POWERSHELL, PS_ARGS(COMPILE_BOOTSTRAP), { cwd: NEUTRAL_CWD, env: compileEnv }, LIMITS.compile_timeout_ms);
  timings.compile_ms = Date.now() - compileStart;
  let packet = null;
  try { packet = JSON.parse(compiled.stdout); } catch { packet = null; }
  if (compiled.status !== 0 || packet?.schema !== 1 || typeof packet.assembly !== 'string'
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(packet.assembly) || packet.assembly.length > 2 * 1024 * 1024) return unavailable('compile');
  const assembly = packet.assembly;
  if (inject === 'probe') return unavailable('probe');
  const probeStart = Date.now(), probeJob = `Local\\ForgeProcessTree-probe-${crypto.randomBytes(16).toString('hex')}`;
  const probed = await collect(POWERSHELL, SUPERVISOR_ARGS, { cwd: NEUTRAL_CWD,
    env: { ...options.systemEnv, ...chunkEnv(nativePacket(assembly, ['1', 'probe', probeJob])), FORGE_PROCESS_TREE_PROBE_DIAGNOSTIC: '1' } }, LIMITS.probe_timeout_ms);
  timings.probe_ms = Date.now() - probeStart;
  let probe = null;
  try { probe = JSON.parse(probed.stdout); } catch { probe = null; }
  if (probed.status !== 0 || probed.timedOut || !probed.closed || probe?.ok !== 1) return unavailable('probe', probeDiagnostic(probed, probe));
  timings.probe_native_ms = probe.ms;
  const status = Object.freeze({ available: true, reason_code: null, stage: 'ready',
    assembly_sha256: sha(Buffer.from(assembly, 'base64')), assembly_bytes: Buffer.from(assembly, 'base64').length,
    native_sha256: NATIVE_SHA256, timings: Object.freeze({ ...timings, total_ms: Date.now() - started }) });
  return { status, assembly };
}
// Asynchronous warm-up, called by the protected activity before its synchronous
// spawn path. Default preparation is cached in memory for the process lifetime;
// options only ever DEGRADE (failure injection) or move the compiler TEMP.
let defaultHandle = null;
async function prepareCustody(options = {}) {
  const custom = options.inject !== undefined || options.temp !== undefined || options.fresh === true;
  if (!custom && defaultPreparation) return defaultPreparation;
  const run = (async () => {
    let result;
    try { result = await prepareFresh(options); } catch { result = { status: Object.freeze({ available: false, reason_code: 'process-tree-custody-unavailable', stage: 'internal', timings: Object.freeze({}) }) }; }
    if (!result.status) result = { status: result };
    const handle = Object.freeze({ kind: 'process-tree-preparation' });
    preparations.set(handle, { status: result.status, assembly: result.assembly || null, fixtureRoot: options.temp || null });
    if (!custom) defaultHandle = handle;
    return handle;
  })();
  if (!custom) defaultPreparation = run;
  return run;
}
function preparationStatus(handle) {
  const value = preparations.get(handle);
  return value ? value.status : Object.freeze({ available: false, reason_code: 'process-tree-custody-unavailable', stage: 'not-prepared', timings: Object.freeze({}) });
}
function currentPreparation(handle) {
  if (handle !== undefined) return preparations.get(handle) || null;
  return defaultHandle ? preparations.get(defaultHandle) : null;
}
function nativeAssembly(handle) { const value = currentPreparation(handle); return value?.assembly || null; }
function supportsRetainedCustodyLab(handle) {
  const prepared = handle && preparations.get(handle);
  return process.platform === 'win32' && !!prepared?.assembly && typeof prepared.fixtureRoot === 'string';
}

async function prepareRetainedCustody() {
  const { exe, env } = require('./forge-native-boot-recovery').trustedWindowsRuntime();
  const { key } = require('./forge-code-roots');
  if (key(POWERSHELL) !== key(exe)) fail('process-tree-custody-unavailable');
  const systemEnv = Object.freeze({ SystemRoot: env.SystemRoot, windir: env.windir, PSModulePath: env.PSModulePath });
  const standard = await prepareFresh({ compileEnv: env, systemEnv });
  const vault = standard?.assembly && require('./forge-interrupted-sidecar-custody').locateVault();
  if (!vault) fail('process-tree-custody-unavailable');
  const handle = Object.freeze({ kind: 'process-tree-preparation' });
  preparations.set(handle, { ...standard, retainedVault: vault, systemEnv });
  return handle;
}

function supportsRetainedCustody(handle) {
  return supportsRetainedCustodyLab(handle) || !!preparations.get(handle)?.retainedVault;
}

function retainedCustodyVault(handle) {
  if (!supportsRetainedCustody(handle)) fail('process-tree-custody-unproved');
  const codeRoots = require('./forge-code-roots');
  const prepared = preparations.get(handle);
  if (prepared.retainedVault) return prepared.retainedVault;
  const vault = path.join(codeRoots.realDirectory(prepared.fixtureRoot), 'ForgeInterruptedSidecar-v1');
  try {
    const existing = fs.lstatSync(vault);
    if (!existing.isDirectory() || existing.isSymbolicLink()
        || codeRoots.key(codeRoots.realDirectory(vault)) !== codeRoots.key(vault)) fail('process-tree-record-invalid');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return vault;
}

// ── libuv parity tables (pure; every platform) ──────────────────────────────
// quote_cmd_arg of libuv src/win/process.c.
function quoteArgument(source) {
  if (source.length === 0) return '""';
  if (!/[ \t"]/.test(source)) return source;
  if (!/["\\]/.test(source)) return `"${source}"`;
  let out = '', quoteHit = true;
  for (let i = source.length; i > 0; --i) {
    const c = source[i - 1];
    out += c;
    if (quoteHit && c === '\\') out += '\\';
    else if (c === '"') { quoteHit = true; out += '\\'; }
    else quoteHit = false;
  }
  return `"${out.split('').reverse().join('')}"`;
}
function commandLine(argv) { return argv.map(quoteArgument).join(' '); }
const REQUIRED_VARS = Object.freeze(['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR']);
function upperName(pair) { return pair.slice(0, pair.indexOf('=')).toUpperCase(); }
function compareNames(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
// Node normalizeSpawnArguments (win32 dedupe) + libuv make_program_env (sorted,
// required variables copied from the parent when absent). null = unsupported form.
function effectiveEnvironment(env, parent = process.env) {
  const source = env || parent, keys = [];
  const coverage = env && parent.NODE_V8_COVERAGE && !Object.prototype.hasOwnProperty.call(env, 'NODE_V8_COVERAGE') ? parent.NODE_V8_COVERAGE : undefined;
  for (const key in source) keys.push(key);
  if (coverage !== undefined && !keys.includes('NODE_V8_COVERAGE')) keys.push('NODE_V8_COVERAGE');
  const seen = new Set(), pairs = [];
  for (const key of keys.sort()) {
    const upper = key.toUpperCase();
    if (seen.has(upper)) continue;
    seen.add(upper);
    const value = key === 'NODE_V8_COVERAGE' && coverage !== undefined ? coverage : source[key];
    if (value === undefined) continue;
    const text = `${value}`;
    if (!key || key.includes('=') || /[^\x20-\x7e]/.test(key) || key.includes('\0') || text.includes('\0')) return null;
    pairs.push(`${key}=${text}`);
  }
  const names = new Set(pairs.map(upperName));
  // GetEnvironmentVariableW of the parent is case-insensitive.
  const parentKeys = Object.keys(parent);
  for (const name of REQUIRED_VARS) {
    if (names.has(name)) continue;
    const key = parentKeys.find(candidate => candidate.toUpperCase() === name);
    const value = key === undefined ? undefined : parent[key];
    if (typeof value === 'string' && value.length) pairs.push(`${name}=${value}`);
  }
  return pairs.sort((a, b) => compareNames(upperName(a), upperName(b)));
}
function envValue(pairs, name) {
  const row = pairs.find(pair => upperName(pair) === name);
  return row === undefined ? undefined : row.slice(row.indexOf('=') + 1);
}
function isFileAt(file, stat) {
  try { const s = stat(file); return s.isFile(); } catch { return false; }
}
// search_path of libuv: cwd first (unless NoDefaultCurrentDirectoryInExePath),
// then PATH of the EFFECTIVE environment; literal (only with an extension), .com, .exe.
function resolveExecutable(file, cwd, pathValue, options = {}) {
  const stat = options.stat || fs.statSync, parent = options.parent || process.env;
  if (typeof file !== 'string' || !file || file === '.' || file.includes('\0') || !path.win32.isAbsolute(cwd)) return null;
  let start = file.length;
  while (start > 0 && !['\\', '/', ':'].includes(file[start - 1])) start--;
  const name = file.slice(start), hasDir = start !== 0;
  const dot = name.indexOf('.'), hasExt = dot >= 0 && dot < name.length - 1;
  const walk = dir => {
    if (/^[A-Za-z]:$/.test(dir) || /^[A-Za-z]:[^\\/]/.test(dir)) return null;
    for (const ext of [...(hasExt ? [''] : []), '.com', '.exe']) {
      const candidate = path.win32.resolve(cwd, dir, `${hasDir ? file : name}${ext}`);
      if (isFileAt(candidate, stat)) return candidate;
    }
    return null;
  };
  if (hasDir) {
    if (/^[A-Za-z]:[^\\/]/.test(file)) return null;
    for (const ext of [...(hasExt ? [''] : []), '.com', '.exe']) {
      const candidate = path.win32.resolve(cwd, `${file}${ext}`);
      if (isFileAt(candidate, stat)) return candidate;
    }
    return null;
  }
  if (parent.NoDefaultCurrentDirectoryInExePath === undefined) {
    const found = walk('');
    if (found) return found;
  }
  for (let rest = typeof pathValue === 'string' ? pathValue : ''; rest.length;) {
    let dir;
    if (rest[0] === '"' || rest[0] === "'") {
      const close = rest.indexOf(rest[0], 1), end = rest.indexOf(';', close < 0 ? 1 : close);
      dir = rest.slice(0, end < 0 ? rest.length : end); rest = end < 0 ? '' : rest.slice(end + 1);
    } else {
      const end = rest.indexOf(';');
      dir = rest.slice(0, end < 0 ? rest.length : end); rest = end < 0 ? '' : rest.slice(end + 1);
    }
    if (!dir) continue;
    if (dir[0] === '"' || dir[0] === "'") dir = dir.slice(1);
    if (dir.endsWith('"') || dir.endsWith("'")) dir = dir.slice(0, -1);
    if (!dir) continue;
    const found = walk(dir);
    if (found) return found;
  }
  return null;
}
function stdioModes(stdio) {
  const list = stdio === undefined || stdio === null ? ['pipe', 'pipe', 'pipe']
    : typeof stdio === 'string' ? [stdio, stdio, stdio] : Array.isArray(stdio) ? [...stdio] : null;
  if (!list || list.length > 3) return null;
  while (list.length < 3) list.push(undefined);
  const modes = list.map(mode => mode === undefined || mode === null ? 'pipe' : mode);
  return modes.every(mode => mode === 'pipe' || mode === 'ignore') ? modes : null;
}
// Decide BEFORE any spawn whether the supervisor reproduces this request with
// fidelity. Anything else keeps the plain spawn (and can never prove stopped).
function planCustody(command, args, options = {}, parent = process.env) {
  const refuse = reason => Object.freeze({ supported: false, reason });
  if (typeof command !== 'string' || !command || command.includes('\0')) return refuse('command');
  if (args !== undefined && !Array.isArray(args)) return refuse('args');
  const argv = [command, ...(args || [])];
  if (argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) return refuse('args');
  if (!options || typeof options !== 'object') return refuse('options');
  for (const key of ['shell', 'detached', 'windowsVerbatimArguments']) if (options[key]) return refuse(key);
  for (const key of ['argv0', 'uid', 'gid', 'signal', 'timeout', 'serialization']) if (options[key] !== undefined) return refuse(key);
  const modes = stdioModes(options.stdio);
  if (!modes) return refuse('stdio');
  const cwd = options.cwd === undefined || options.cwd === null ? process.cwd() : options.cwd;
  if (typeof cwd !== 'string' || !path.win32.isAbsolute(cwd) || cwd.length > LIMITS.cwd_chars || cwd.includes('\0')) return refuse('cwd');
  try { if (!fs.statSync(cwd).isDirectory()) return refuse('cwd'); } catch { return refuse('cwd'); }
  const env = effectiveEnvironment(options.env, parent);
  if (!env) return refuse('env');
  const app = resolveExecutable(command, cwd, envValue(env, 'PATH'), { parent });
  if (!app) return refuse('unresolved');
  if (!/\.(exe|com)$/i.test(app)) return refuse('extension');
  try {
    if (fs.lstatSync(app).isSymbolicLink()) return refuse('link');
    const fd = fs.openSync(app, 'r'), head = Buffer.alloc(2);
    try { if (fs.readSync(fd, head, 0, 2, 0) !== 2 || head.toString('latin1') !== 'MZ') return refuse('image'); } finally { fs.closeSync(fd); }
  } catch { return refuse('image'); }
  const line = commandLine(argv);
  if (line.length > LIMITS.command_line_chars) return refuse('command-line');
  const envBlock = env.length ? `${env.join('\0')}\0` : '';
  return Object.freeze({ supported: true, reason: null, app, commandLine: line, cwd, envBlock, modes: Object.freeze(modes),
    hide: options.windowsHide === true, env_entries: env.length, env_chars: envBlock.length });
}

// ── Census (diagnostic only) ────────────────────────────────────────────────
const CENSUS_SCRIPT = [
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'",
  '$epoch=New-Object DateTime(1970,1,1,0,0,0,[DateTimeKind]::Utc);$w=New-Object Text.StringBuilder',
  "foreach($p in Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate){$c=0;if($null -ne $p.CreationDate){$c=[long][Math]::Floor(($p.CreationDate.ToUniversalTime()-$epoch).TotalMilliseconds)};[void]$w.Append([string]$p.ProcessId+' '+[string]$p.ParentProcessId+' '+[string]$c+\"`n\")}",
  '$o=[Console]::OpenStandardOutput();$b=(New-Object Text.UTF8Encoding($false)).GetBytes($w.ToString());$o.Write($b,0,$b.Length);$o.Flush()',
].join('\n');
function censusCommand(platform) {
  if (platform === 'win32') return { command: POWERSHELL, args: PS_ARGS(CENSUS_SCRIPT) };
  if (platform === 'darwin') return { command: 'ps', args: ['-A', '-o', 'pid=,ppid=,lstart='] };
  return null;
}
function parseCensus(text, platform) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (rows.length >= LIMITS.snapshot_rows) return null;
    const parts = line.trim().split(/\s+/);
    let pid, ppid, started;
    if (platform === 'darwin') {
      [pid, ppid] = parts.map(Number); started = Date.parse(parts.slice(2).join(' '));
    } else { [pid, ppid, started] = parts.map(Number); }
    if (!Number.isSafeInteger(pid) || pid < 0 || !Number.isSafeInteger(ppid) || ppid < 0 || !Number.isFinite(started)) return null;
    rows.push({ pid, ppid, started_ms: Math.floor(started) });
  }
  return rows;
}
function linuxCensus(procRoot = '/proc') {
  const local = require('./forge-sidecar-local-proof');
  const btime = Number(/^btime\s+(\d+)$/m.exec(fs.readFileSync(path.join(procRoot, 'stat'), 'utf8'))?.[1]);
  if (!Number.isSafeInteger(btime)) return null;
  const rows = [];
  for (const name of fs.readdirSync(procRoot).filter(entry => /^\d+$/.test(entry)).slice(0, LIMITS.snapshot_rows)) {
    let text;
    try { text = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8'); } catch { continue; }
    const row = local.parseProcStat(text), fields = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
    const ticks = Number(fields[19]);
    if (row && Number.isSafeInteger(ticks)) rows.push({ pid: row.pid, ppid: row.ppid, started_ms: btime * 1000 + Math.floor(ticks * 1000 / 100) });
  }
  return rows;
}
// snapshot(): never `stopped`. Unavailable/timeout/invalid → process-tree-unavailable.
function snapshot(options = {}) {
  const platform = options.platform || process.platform, started = Date.now();
  const unavailable = () => Object.freeze({ status: 'unavailable', reason_code: 'process-tree-unavailable', method: CENSUS_METHOD, duration_ms: Date.now() - started });
  try {
    let rows;
    if (platform === 'linux' && !options.runner) rows = linuxCensus(options.procRoot);
    else {
      const spec = censusCommand(platform === 'linux' ? 'darwin' : platform);
      if (!spec) return unavailable();
      const runner = options.runner || cp.spawnSync;
      const result = runner(spec.command, spec.args, { cwd: options.cwd || (platform === 'win32' ? NEUTRAL_CWD : '/'), shell: false, windowsHide: true,
        timeout: options.timeoutMs || LIMITS.snapshot_timeout_ms, maxBuffer: LIMITS.snapshot_bytes, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if (!result || result.error || result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.length > LIMITS.snapshot_bytes) return unavailable();
      rows = parseCensus(result.stdout, platform);
    }
    if (!rows || !rows.length) return unavailable();
    return deepFreeze({ status: 'ok', reason_code: null, method: CENSUS_METHOD, rows, duration_ms: Date.now() - started });
  } catch { return unavailable(); }
}
function snapshotAsync(platform = process.platform) {
  if (platform !== 'win32') return Promise.resolve(snapshot({ platform }));
  const spec = censusCommand('win32');
  return collect(spec.command, spec.args, { cwd: NEUTRAL_CWD }, LIMITS.snapshot_timeout_ms).then(result => {
    const rows = result.status === 0 ? parseCensus(result.stdout, platform) : null;
    return rows && rows.length ? deepFreeze({ status: 'ok', method: CENSUS_METHOD, rows }) : Object.freeze({ status: 'unavailable', reason_code: 'process-tree-unavailable' });
  });
}
function descendantsOf(rows, rootPid) {
  const root = rows.find(row => row.pid === rootPid);
  if (!root) return [];
  const found = [root], frontier = [root];
  while (frontier.length && found.length < LIMITS.identities) {
    const parent = frontier.shift();
    for (const row of rows) {
      if (row.ppid === parent.pid && row.started_ms >= parent.started_ms && !found.includes(row)) { found.push(row); frontier.push(row); }
    }
  }
  return found.slice(0, LIMITS.identities).map(row => [row.pid, row.started_ms]);
}
// Pure evaluator: registered census identities against one fresh census.
function evaluateCensus(identities, census, rootRunning = false) {
  if (rootRunning) return { status: 'alive', reason_code: 'process-tree-survivors', alive: 1 };
  if (!census || census.status !== 'ok') return { status: 'unknown', reason_code: 'process-tree-unavailable', alive: 0 };
  const live = new Set(census.rows.map(row => `${row.pid}:${row.started_ms}`));
  const alive = identities.filter(([pid, started]) => live.has(`${pid}:${started}`)).length;
  return alive ? { status: 'alive', reason_code: 'process-tree-survivors', alive }
    : { status: 'unknown', reason_code: identities.length ? 'process-tree-census-only' : 'process-tree-custody-unavailable', alive: 0 };
}

// ── Native observer (read-only; same assembly) ──────────────────────────────
let observerRuns = 0;
function runObserver(assembly, jobName, ids, timeoutMs = LIMITS.observe_timeout_ms, systemEnv) {
  if (!assembly || process.platform !== 'win32') return null;
  const started = Date.now();
  observerRuns++;
  try {
    const result = cp.spawnSync(POWERSHELL, SUPERVISOR_ARGS, { cwd: NEUTRAL_CWD, shell: false, windowsHide: true, timeout: timeoutMs,
      maxBuffer: 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...systemEnv, ...chunkEnv(nativePacket(assembly, ['1', 'observe', jobName || '', ids.map(([pid, created]) => `${pid}:${created}`).join(';')])) } });
    if (result.error || result.status !== 0) return null;
    const value = JSON.parse(result.stdout);
    if (!value || typeof value !== 'object' || !Array.isArray(value.ids) || !['open', 'absent', 'denied', 'error', 'none'].includes(value.job)) return null;
    value.duration_ms = Date.now() - started;
    return value;
  } catch { return null; }
}
// Diagnostic identity lookup for the live helpers (created '0' = look up).
function identities(rows, handle) {
  const observed = runObserver(nativeAssembly(handle), '', rows.map(row => [row.pid, row.created || '0']));
  return observed ? deepFreeze(observed.ids.map(row => ({ pid: row.pid, state: row.state, created: row.created }))) : null;
}

// ── Exclusive external record (Node) ────────────────────────────────────────
function identityOf(stat) { return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`; }
function statFile(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) fail('process-tree-record-invalid');
  return stat;
}
function readBounded(file, limit) {
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') return null; fail('process-tree-record-invalid'); }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) fail('process-tree-record-invalid');
  const read = require('./forge-autonomy-sources').readBoundedStableFile(file, limit, { expectedReal: fs.realpathSync.native(file) });
  if (read.error) fail('process-tree-record-invalid');
  const after = statFile(file);
  if (identityOf(after) !== identityOf(stat)) fail('process-tree-record-invalid');
  return { bytes: read.buffer, identity: identityOf(after) };
}
function validateTargets(files, roots) {
  const xllm = require('./forge-xllm');
  for (const file of files) for (const root of roots) {
    try { xllm.validateResultFileTarget(file, root); } catch { fail('process-tree-record-invalid'); }
  }
}
function recordLines(bytes) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || !text.endsWith('\n')) fail('process-tree-record-invalid');
  let prev = ZERO;
  return text.slice(0, -1).split('\n').map((line, index) => {
    if (!line || line.includes('\r') || Buffer.byteLength(line) > LIMITS.line_bytes) fail('process-tree-record-invalid');
    let row;
    try { row = JSON.parse(line); } catch { fail('process-tree-record-invalid'); }
    if (!row || typeof row !== 'object' || row.seq !== index || row.prev !== prev || JSON.stringify(row) !== line) fail('process-tree-record-invalid');
    prev = sha(`${line}\n`);
    return row;
  });
}
function createRecord(file, header) {
  const line = Buffer.from(`${JSON.stringify({ seq: 0, prev: ZERO, ...header })}\n`);
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); } catch { fail('process-tree-record-invalid'); }
  try { fs.writeSync(fd, line); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const stat = statFile(file), read = readBounded(file, LIMITS.record_bytes);
  if (!read.bytes.equals(line)) fail('process-tree-record-invalid');
  return { bytes: line, identity: identityOf(stat), seq: 1, prev: sha(line) };
}
// Prefix (sha256, size, identity) re-proved before and after every append.
function appendRecord(origin, row) {
  const anchor = origin.record;
  const line = Buffer.from(`${JSON.stringify({ seq: anchor.seq, prev: anchor.prev, ...row })}\n`);
  if (line.length > LIMITS.line_bytes || anchor.bytes.length + line.length > LIMITS.record_bytes) fail('process-tree-record-invalid');
  const current = readBounded(origin.recordFile, LIMITS.record_bytes);
  if (!current || !current.bytes.equals(anchor.bytes) || current.identity !== anchor.identity) fail('process-tree-record-invalid');
  const fd = fs.openSync(origin.recordFile, fs.constants.O_WRONLY | fs.constants.O_APPEND);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (identityOf(opened) !== anchor.identity || opened.size !== BigInt(anchor.bytes.length) || opened.nlink !== 1n) fail('process-tree-record-invalid');
    fs.writeSync(fd, line); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const after = readBounded(origin.recordFile, LIMITS.record_bytes), expected = Buffer.concat([anchor.bytes, line]);
  if (!after || !after.bytes.equals(expected) || after.identity !== anchor.identity) fail('process-tree-record-invalid');
  origin.record = { bytes: expected, identity: anchor.identity, seq: anchor.seq + 1, prev: sha(line) };
}
function safeAppend(origin, row) { try { appendRecord(origin, row); return true; } catch { origin.recordBroken = true; return false; } }

// ── Binding ─────────────────────────────────────────────────────────────────
const BINDING_KEYS = Object.freeze(['dispatch_id', 'fingerprint', 'recovery_identity_sha256', 'unit', 'claim_generation', 'lease_generation']);
function validBinding(binding) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return false;
  const keys = Object.keys(binding).sort();
  if (keys.length !== BINDING_KEYS.length || BINDING_KEYS.some(key => !keys.includes(key))) return false;
  for (const key of ['dispatch_id', 'fingerprint', 'unit']) if (typeof binding[key] !== 'string' || !binding[key] || binding[key].length > 256) return false;
  if (!HEX64.test(binding.recovery_identity_sha256)) return false;
  for (const key of ['claim_generation', 'lease_generation']) {
    const value = binding[key];
    if (!(value === null || Number.isSafeInteger(value) || (typeof value === 'string' && value.length <= 256))) return false;
  }
  return true;
}
function canonicalBinding(binding) { return Object.fromEntries(BINDING_KEYS.map(key => [key, binding[key]])); }

// ── Origins: private, in-process, never reconstructed from disk ─────────────
const origins = new Map(), spawnErrors = new WeakSet(), custodyFailures = new WeakSet(), proofs = new WeakMap();
const producerHandles = new WeakMap();
const publicationWriters = new WeakMap();
function recordKey(file) {
  const parent = fs.realpathSync.native(path.dirname(path.resolve(file)));
  const full = path.join(parent, path.basename(file));
  return process.platform === 'win32' ? full.toLowerCase() : full;
}
const CTRL_EVENTS = Object.freeze({
  'supervisor-started': ['nonce', 'packet_sha256', 'binding_sha256', 'supervisor_pid', 'supervisor_created', 'session', 'appcontainer'],
  'custody-established': ['job_flags', 'job_handle_inheritable', 'root_pid', 'root_created', 'in_job', 'active'],
  'root-exited': ['exit_code'],
  'root-not-released': ['reason'],
  'family-empty': ['active', 'total', 'terminated', 'survivors'],
  'family-unproved': ['active', 'total', 'terminated', 'survivors'],
  'custody-failed': ['stage', 'native_error', 'root_started'],
});
const FAILURE_STAGES = new Set(['packet', 'journal', 'job-create', 'job-collision', 'job-limit', 'job-reread', 'job-limit-mismatch',
  'job-handle', 'job-handle-inheritable', 'stdio', 'attributes', 'atomic-job-list', 'stdio-handle-list', 'root-create', 'in-job', 'root-identity', 'resume', 'retained-origin', 'internal']);
const uintOk = value => Number.isSafeInteger(value) && value >= 0 && value <= 0xFFFFFFFF;
const ticksOk = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value);
function validCtrl(origin, row, index) {
  const keys = CTRL_EVENTS[row.event];
  if (!keys) return false;
  const expected = ['seq', 'prev', 'event', ...keys];
  if (Object.keys(row).length !== expected.length || expected.some((key, i) => Object.keys(row)[i] !== key)) return false;
  const events = origin.ctrl.map(item => item.row.event), previous = events.at(-1);
  if (row.event === 'supervisor-started') {
    return index === 0 && row.nonce === origin.nonce && row.packet_sha256 === origin.packetSha && row.binding_sha256 === origin.bindingSha
      && (origin.retained ? uintOk(row.supervisor_pid) && row.supervisor_pid > 0 : row.supervisor_pid === origin.child.pid)
      && ticksOk(row.supervisor_created) && Number.isSafeInteger(row.session) && [0, 1, -1].includes(row.appcontainer);
  }
  if (row.event === 'custody-failed') {
    return (index === 0 || previous === 'supervisor-started') && FAILURE_STAGES.has(row.stage) && uintOk(row.native_error) && row.root_started === 0;
  }
  if (row.event === 'custody-established') {
    return previous === 'supervisor-started' && row.job_flags === JOB_FLAGS && row.job_handle_inheritable === 0 && uintOk(row.root_pid) && row.root_pid > 0
      && ticksOk(row.root_created) && row.in_job === 1 && uintOk(row.active);
  }
  if (row.event === 'root-exited') return previous === 'custody-established' && uintOk(row.exit_code);
  if (row.event === 'root-not-released') return previous === 'custody-established' && origin.heldForProducer
    && ['coordinator-stopped', 'startup-timeout', 'release-unproved'].includes(row.reason);
  return ['root-exited', 'root-not-released', 'custody-established'].includes(previous) && ['active', 'total', 'terminated', 'survivors'].every(key => uintOk(row[key]))
    && (row.event === 'family-unproved' || row.active === 0);
}
function consumeCtrl(origin, chunk) {
  if (origin.ctrlInvalid) return;
  origin.ctrlPending = Buffer.concat([origin.ctrlPending, chunk]);
  if (origin.ctrlPending.length + origin.ctrlBytes.length > LIMITS.journal_bytes) { origin.ctrlInvalid = true; return; }
  for (let at = origin.ctrlPending.indexOf(10); at >= 0; at = origin.ctrlPending.indexOf(10)) {
    const bytes = origin.ctrlPending.subarray(0, at + 1);
    origin.ctrlPending = origin.ctrlPending.subarray(at + 1);
    let row = null;
    try { row = JSON.parse(bytes.toString('utf8')); } catch { row = null; }
    const index = origin.ctrl.length;
    if (!row || row.seq !== index || row.prev !== (index ? sha(origin.ctrl[index - 1].bytes) : ZERO) || !validCtrl(origin, row, index)) { origin.ctrlInvalid = true; return; }
    origin.ctrl.push({ row: deepFreeze(row), bytes: Buffer.from(bytes) });
    origin.ctrlBytes = Buffer.concat([origin.ctrlBytes, bytes]);
    safeAppend(origin, { kind: 'custody', event: row.event, line_sha256: sha(bytes) });
    // An authenticated custody-failed row (validated above against the live nonce,
    // binding and pipe chain; root_started is 0) means no root/provider ever started.
    // Surface it on the consumed child as the same branded failure a spawn-time
    // custody failure throws, never by the reserved exit number alone.
    if (row.event === 'custody-failed' && origin.child && origin.child.listenerCount('error') > 0) {
      const error = new ProcessTreeError('process-tree-custody-failed');
      custodyFailures.add(error);
      origin.child.emit('error', error);
    }
  }
}
function ctrlEvent(origin, name) { return origin.ctrl.find(item => item.row.event === name)?.row || null; }

// ── Spawn ───────────────────────────────────────────────────────────────────
function plainSpawn(command, args, options) {
  try { return cp.spawn(command, args, options); }
  catch (error) { if (error && typeof error === 'object') spawnErrors.add(error); throw error; }
}
function startAttemptTree(input = {}) {
  const { command, args, options = {}, resultFile, binding, roots, retainedOrigin, retainedProducer = false,
    holdForProducer = false } = input;
  if (typeof resultFile !== 'string' || !path.isAbsolute(resultFile) || !validBinding(binding)
      || !Array.isArray(roots) || !roots.length || roots.some(root => typeof root !== 'string' || !path.isAbsolute(root))) fail('process-tree-record-invalid');
  const recordFile = `${resultFile}.process-tree.jsonl`, journalFile = `${resultFile}.process-tree.custody.jsonl`;
  validateTargets([recordFile, journalFile], roots);
  for (const file of [recordFile, journalFile]) { try { fs.lstatSync(file); fail('process-tree-record-invalid'); } catch (error) { if (error instanceof ProcessTreeError) throw error; } }
  const key = recordKey(recordFile);
  if (origins.has(key)) fail('process-tree-record-invalid');
  const preparation = currentPreparation(input.preparation);
  if (retainedOrigin !== undefined) {
    if (!supportsRetainedCustody(input.preparation)
        || (preparation.retainedVault && (!retainedProducer || !holdForProducer))) retainedFailure();
    retainedCustodyVault(input.preparation);
  }
  const plan = process.platform === 'win32' ? planCustody(command, args, options) : Object.freeze({ supported: false, reason: 'platform' });
  const nonce = crypto.randomBytes(16).toString('hex'), jobName = `Local\\ForgeProcessTree-${nonce}`;
  const fixed = canonicalBinding(binding), bindingSha = digest(fixed);
  const retained = retainedOrigin === undefined || process.platform !== 'win32' ? null
    : createRetainedEnrollment({ recordFile, binding: fixed, roots, retainedOrigin, nonce, preparation });
  if (typeof retainedProducer !== 'boolean' || (retainedProducer && !retained) || typeof holdForProducer !== 'boolean'
      || (holdForProducer && !retainedProducer)) retainedFailure();
  const producerCredential = retainedProducer ? crypto.randomBytes(32).toString('hex') : null;
  let mode = plan.supported && preparation?.assembly ? 'custody' : 'census-only';
  let packetText = null, packetSha = null;
  if (mode === 'custody') {
    const flags = `${plan.hide ? 'h' : 'n'}${plan.modes.map(value => value === 'pipe' ? 'p' : 'i').join('')}`;
    packetText = ['1', retained ? 'supervise-retained' : 'supervise', nonce, jobName, journalFile, plan.app, plan.commandLine, plan.cwd, plan.envBlock, flags, bindingSha,
      ...(retained ? [retained.scope_sha256, retained.coordinator_pid, retained.coordinator_created, retained.key] : []),
      ...(producerCredential ? [producerCredential] : []), ...(holdForProducer ? ['hold'] : [])].map(value => b64(String(value))).join('.');
    if (packetText.length + preparation.assembly.length > LIMITS.packet_chars) mode = 'census-only';
    else packetSha = sha(packetText);
  }
  if (retained && mode !== 'custody') retainedFailure();
  const reason = mode === 'custody' ? null : 'process-tree-custody-unavailable';
  const unsupported = mode === 'custody' ? null : (plan.supported ? (preparation?.assembly ? 'packet-size' : 'preparation') : plan.reason);
  const header = { kind: 'header', record: RECORD_VERSION, methods: [CUSTODY_METHOD, CENSUS_METHOD], mode, reason_code: reason,
    unsupported, binding: fixed, binding_sha256: bindingSha, nonce, job_name: mode === 'custody' ? jobName : null,
    packet_sha256: packetSha, platform: process.platform, created_ms: Date.now() };
  const origin = { key, recordFile, journalFile, mode, nonce, jobName, binding: fixed, bindingSha, packetSha, child: null, retained: retained !== null,
    heldForProducer: holdForProducer, systemEnv: preparation?.systemEnv,
    assembly: mode === 'custody' ? preparation.assembly : null, record: createRecord(recordFile, header), recordBroken: false,
    ctrl: [], ctrlBytes: Buffer.alloc(0), ctrlPending: Buffer.alloc(0), ctrlInvalid: false, ctrlEnded: false,
    identities: [], samples: 0, sampler: null, joined: null, spawnedAt: Date.now(),
    sizes: mode === 'custody' ? { packet_chars: packetText.length, assembly_chars: preparation.assembly.length, env_chars: plan.envBlock.length, env_entries: plan.env_entries } : null };
  if (retained) {
    retained.header_sha256 = sha(origin.record.bytes);
    retained.packet_sha256 = packetSha;
    if (!require('./forge-interrupted-sidecar-custody').store('create', retained.scope_sha256, preparation.fixtureRoot,
      retained, preparation.retainedVault)) retainedFailure();
  }
  let child;
  if (mode === 'census-only') {
    try { child = plainSpawn(command, args, options); }
    catch (error) { safeAppend(origin, { kind: 'spawn-failed', mode }); throw error; }
  } else {
    const stdio = [plan.modes[0], 'ignore', 'ignore', 'pipe', plan.modes[1] === 'pipe' ? 'pipe' : 'ignore', plan.modes[2] === 'pipe' ? 'pipe' : 'ignore'];
    try {
      // Windows libuv gives ordinary children a kill-on-parent-exit job.
      // Retain only the trusted supervisor; its transport still enters the
      // same no-breakaway native Job Object before any worker instruction.
      const host = retained ? process.execPath : POWERSHELL;
      const hostArgs = retained ? [require.resolve('./forge-interrupted-sidecar-custody'), '--native-proxy'] : SUPERVISOR_ARGS;
      child = cp.spawn(host, hostArgs, { cwd: NEUTRAL_CWD, shell: false, windowsHide: plan.hide, stdio, detached: retained !== null,
        env: { ...preparation.systemEnv, ...chunkEnv(`${preparation.assembly}:${packetText}`),
          ...(retained ? { FORGE_RETAINED_CUSTODY_ID: retained.scope_sha256, FORGE_RETAINED_CUSTODY_NONCE: retained.nonce,
            ...(preparation.fixtureRoot ? { FORGE_RETAINED_CUSTODY_FIXTURE: preparation.fixtureRoot } : {}),
            ...(preparation.retainedVault ? { FORGE_RETAINED_CUSTODY_VAULT: preparation.retainedVault } : {}) } : {}) } });
    } catch {
      if (retained) require('./forge-interrupted-sidecar-custody').store('remove', retained.scope_sha256, preparation.fixtureRoot,
        retained, preparation.retainedVault);
      safeAppend(origin, { kind: 'spawn-failed', mode });
      const error = new ProcessTreeError('process-tree-custody-failed');
      custodyFailures.add(error);
      throw error;
    }
    const ctrl = child.stdio[3];
    const out = child.stdio[4] || null, err = child.stdio[5] || null;
    child.stdout = out; child.stderr = err;
    child.stdio = [child.stdio[0], out, err];
    if (ctrl) {
      ctrl.on('data', chunk => consumeCtrl(origin, chunk));
      ctrl.on('end', () => { origin.ctrlEnded = true; });
      ctrl.on('close', () => { origin.ctrlEnded = true; });
      ctrl.on('error', () => { origin.ctrlInvalid = true; });
    } else origin.ctrlInvalid = true;
  }
  origin.child = child;
  origins.set(key, origin);
  safeAppend(origin, { kind: 'spawned', mode, pid: Number.isSafeInteger(child.pid) ? child.pid : null });
  scheduleSamples(origin, input.sampleIntervalMs);
  const producer = producerCredential ? Object.freeze({}) : null;
  if (producer) producerHandles.set(producer, {
    preparation, enrolled: retained, owner: fs.realpathSync.native(roots[0]), result: path.resolve(resultFile), unit: fixed.unit,
    credential: producerCredential, peer: null, holdForProducer,
  });
  const tree = Object.freeze({ mode, method: mode === 'custody' ? CUSTODY_METHOD : CENSUS_METHOD, recordFile, journalFile,
    ...(producer ? { producer } : {}),
    sizes: origin.sizes ? Object.freeze({ ...origin.sizes }) : null,
    join: () => joinTree(origin), prove: options2 => proveDescendantsStopped({ recordFile, binding: fixed, ...(options2 || {}) }) });
  return { child, tree };
}
function scheduleSamples(origin, intervalMs = DEFAULT_SAMPLE_INTERVAL_MS) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) return;
  const take = () => {
    if (origin.joined || origin.samples >= LIMITS.samples || origin.recordBroken) return;
    origin.samples++;
    snapshotAsync().then(census => {
      if (origin.joined) return;
      const pid = origin.mode === 'custody' ? ctrlEvent(origin, 'custody-established')?.root_pid : origin.child?.pid;
      const found = census.status === 'ok' && Number.isSafeInteger(pid) ? descendantsOf(census.rows, pid) : [];
      for (const identity of found) if (!origin.identities.some(([p, s]) => p === identity[0] && s === identity[1]) && origin.identities.length < LIMITS.identities) origin.identities.push(identity);
      safeAppend(origin, { kind: 'sample', status: census.status, count: census.rows ? census.rows.length : 0, identities: found });
    }).catch(() => {});
    if (origin.child && origin.child.exitCode === null && origin.child.signalCode === null) {
      origin.sampler = setTimeout(take, intervalMs); origin.sampler.unref?.();
    }
  };
  // Census-only attempts sample immediately (it is all they have); custody
  // attempts only add periodic diagnostics.
  origin.sampler = setTimeout(take, origin.mode === 'census-only' ? 0 : intervalMs);
  origin.sampler.unref?.();
}
function childRunning(child) { return !!child && child.exitCode === null && child.signalCode === null; }
async function joinTree(origin) {
  if (origin.joined) return origin.joined;
  clearTimeout(origin.sampler);
  const until = Date.now() + LIMITS.ctrl_wait_ms;
  while (origin.mode === 'custody' && !origin.ctrlEnded && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  let status = 'unknown', reason = 'process-tree-custody-unproved';
  try {
    const family = ctrlEvent(origin, 'family-empty');
    if (origin.mode === 'custody' && family && !childRunning(origin.child) && journalMatches(origin, true)) {
      // The live supervisor observed the empty job before it exited.
      status = 'stopped'; reason = null;
    } else {
      const proof = proveDescendantsStopped({ recordFile: origin.recordFile, binding: origin.binding });
      status = proof.status; reason = proof.reason_code;
    }
  } catch { status = 'unknown'; reason = 'process-tree-unavailable'; }
  origin.joined = { status, reason };
  safeAppend(origin, { kind: 'join', status, method: origin.mode === 'custody' ? CUSTODY_METHOD : CENSUS_METHOD, reason_code: reason,
    journal_sha256: origin.mode === 'custody' ? sha(origin.ctrlBytes) : null });
  let recordSha = null;
  try { const read = readBounded(origin.recordFile, LIMITS.record_bytes); recordSha = read && !origin.recordBroken && read.bytes.equals(origin.record.bytes) ? sha(read.bytes) : null; } catch { recordSha = null; }
  return (origin.joined = Object.freeze({ status: recordSha ? status : 'unknown', method: origin.mode === 'custody' ? CUSTODY_METHOD : CENSUS_METHOD, record_sha256: recordSha }));
}
// The journal on disk must carry exactly the genuine lines received from the
// live supervisor on its private pipe. Only lines from that pipe are evidence.
// The supervisor writes disk first, pipe second: while it runs (or while its pipe
// is not drained) the disk may be ahead; after a kill between the two writes the
// disk may hold ONE extra (possibly torn) line, never after a terminal event.
function journalMatches(origin, complete) {
  const read = readBounded(origin.journalFile, LIMITS.journal_bytes);
  if (!read || !read.bytes.subarray(0, origin.ctrlBytes.length).equals(origin.ctrlBytes)) return false;
  const rest = read.bytes.subarray(origin.ctrlBytes.length);
  if (!rest.length) return true;
  const breaks = [...rest].filter(byte => byte === 10).length, torn = rest.at(-1) !== 10;
  if (!complete) return breaks + (torn ? 1 : 0) <= 4;
  const terminal = origin.ctrl.some(item => ['family-empty', 'family-unproved', 'custody-failed'].includes(item.row.event));
  return !terminal && breaks + (torn ? 1 : 0) === 1;
}

// ── Proof ───────────────────────────────────────────────────────────────────
// Pure evaluator of a custody origin against one native observation.
function evaluateCustody(facts, observed) {
  const unknown = code => ({ status: 'unknown', reason_code: code });
  if (facts.failed) return unknown('process-tree-custody-failed');
  if (!facts.started || !facts.established) return unknown('process-tree-custody-unproved');
  if (!observed) return unknown('process-tree-unavailable');
  if (observed.session !== facts.session || observed.appcontainer !== facts.appcontainer || facts.appcontainer === -1) return unknown('process-tree-custody-unproved');
  const state = pid => observed.ids.find(row => row.pid === pid)?.state;
  const gone = value => value === 'absent' || value === 'exited' || value === 'reused';
  const supervisor = state(facts.supervisor_pid), root = state(facts.root_pid);
  // The current observation must bind both registered identities (pid + creation).
  if (supervisor === undefined || root === undefined || supervisor === 'denied' || root === 'denied'
      || supervisor === 'error' || root === 'error') return unknown('process-tree-root-unbound');
  if (observed.job === 'open') {
    if (observed.flags !== JOB_FLAGS) return unknown('process-tree-custody-unproved');
    if (observed.active > 0) return { status: 'alive', reason_code: 'process-tree-survivors', active: observed.active };
    if (root === 'alive') return { status: 'alive', reason_code: 'process-tree-survivors', active: 1 };
    return { status: 'stopped', reason_code: null, active: 0 };
  }
  if (observed.job === 'absent') {
    if (root === 'alive') return { status: 'alive', reason_code: 'process-tree-survivors', active: 1 };
    if (facts.unproved || facts.job_flags !== JOB_FLAGS || facts.supervisorRunning || !gone(supervisor) || !gone(root)) return unknown('process-tree-custody-unproved');
    return { status: 'stopped', reason_code: null, active: 0 };
  }
  return unknown('process-tree-custody-unproved');
}
function readRecordFor(recordFile, binding) {
  const read = readBounded(recordFile, LIMITS.record_bytes);
  if (!read) fail('process-tree-record-missing');
  const rows = recordLines(read.bytes), header = rows[0];
  if (header?.kind !== 'header' || header.record !== RECORD_VERSION || !['custody', 'census-only'].includes(header.mode)
      || !validBinding(header.binding) || header.binding_sha256 !== digest(canonicalBinding(header.binding))) fail('process-tree-record-invalid');
  if (!validBinding(binding) || digest(canonicalBinding(binding)) !== header.binding_sha256) fail('process-tree-binding-mismatch');
  return { read, rows, header };
}
function proveDescendantsStopped(input = {}) {
  const { recordFile, binding } = input;
  const finish = (result, origin, read) => {
    const evidence = { record_sha256: read ? sha(read.bytes) : null, journal_sha256: origin && origin.mode === 'custody' ? sha(origin.ctrlBytes) : null,
      binding_sha256: origin ? origin.bindingSha : null, active: Number.isSafeInteger(result.active) ? result.active : null,
      observation_ms: Number.isSafeInteger(result.observation_ms) ? result.observation_ms : null };
    const value = deepFreeze({ status: result.status, reason_code: result.reason_code, method: origin?.mode === 'custody' ? CUSTODY_METHOD : CENSUS_METHOD, evidence });
    const handle = Object.freeze({ kind: 'process-tree-proof' });
    proofs.set(handle, { recordFile, binding: validBinding(binding) ? canonicalBinding(binding) : null, value });
    return Object.freeze({ ...value, handle });
  };
  let parsed, origin = null;
  try {
    if (typeof recordFile !== 'string' || !path.isAbsolute(recordFile)) fail('process-tree-record-missing');
    parsed = readRecordFor(recordFile, binding);
    origin = origins.get(recordKey(recordFile)) || null;
  } catch (error) { return finish({ status: 'unknown', reason_code: error instanceof ProcessTreeError ? error.code : 'process-tree-record-invalid' }, null, null); }
  // No live origin in THIS process (restart, forged or foreign record): unknown.
  if (!origin || origin.bindingSha !== parsed.header.binding_sha256 || origin.nonce !== parsed.header.nonce) {
    return finish({ status: 'unknown', reason_code: parsed.header.mode === 'custody' ? 'process-tree-custody-unproved' : 'process-tree-custody-unavailable' }, null, parsed.read);
  }
  if (origin.recordBroken || !parsed.read.bytes.equals(origin.record.bytes)) return finish({ status: 'unknown', reason_code: 'process-tree-record-invalid' }, origin, parsed.read);
  if (origin.mode === 'census-only') {
    const census = snapshot({ timeoutMs: input.timeoutMs });
    return finish(evaluateCensus(origin.identities, census, childRunning(origin.child)), origin, parsed.read);
  }
  if (origin.ctrlInvalid) return finish({ status: 'unknown', reason_code: 'process-tree-record-invalid' }, origin, parsed.read);
  try { if (!journalMatches(origin, origin.ctrlEnded && !childRunning(origin.child))) return finish({ status: 'unknown', reason_code: 'process-tree-record-invalid' }, origin, parsed.read); }
  catch { return finish({ status: 'unknown', reason_code: 'process-tree-record-invalid' }, origin, parsed.read); }
  const started = ctrlEvent(origin, 'supervisor-started'), established = ctrlEvent(origin, 'custody-established');
  const facts = { started: !!started, established: !!established, failed: !!ctrlEvent(origin, 'custody-failed'), unproved: !!ctrlEvent(origin, 'family-unproved'),
    session: started?.session, appcontainer: started?.appcontainer, supervisor_pid: started?.supervisor_pid, root_pid: established?.root_pid,
    job_flags: established?.job_flags, supervisorRunning: childRunning(origin.child) };
  if (!facts.started || !facts.established || facts.failed) return finish(evaluateCustody(facts, null), origin, parsed.read);
  const observed = runObserver(origin.assembly, origin.jobName,
    [[started.supervisor_pid, started.supervisor_created], [established.root_pid, established.root_created]], input.timeoutMs, origin.systemEnv);
  const result = evaluateCustody(facts, observed);
  if (observed) result.observation_ms = observed.duration_ms;
  return finish(result, origin, parsed.read);
}

const RETAINED_KEYS = ['owner', 'request_sha256', 'receipt_sha256', 'claim_sha256', 'begin_key', 'begin_sha256', 'coordination_generation'];
const REVIEW_FIX_RETAINED_DIGESTS = ['request_sha256', 'receipt_sha256', 'claim_sha256', 'admission_identity_sha256',
  'reset_sha256', 'worker_profile_sha256'];
const REVIEW_FIX_RETAINED_KEYS = ['profile', 'owner', ...REVIEW_FIX_RETAINED_DIGESTS];

function retainedFailure() {
  const error = new ProcessTreeError('process-tree-custody-failed');
  custodyFailures.add(error);
  throw error;
}

function retainedScope({ recordFile, binding, roots, retainedOrigin }) {
  if (!path.isAbsolute(recordFile) || !validBinding(binding) || !Array.isArray(roots) || roots.length === 0
      || roots.some(root => typeof root !== 'string' || !path.isAbsolute(root))
      || !retainedOrigin || typeof retainedOrigin !== 'object') retainedFailure();
  const reviewFix = binding.unit.startsWith('review-fix/');
  const scopeKeys = reviewFix ? REVIEW_FIX_RETAINED_KEYS : RETAINED_KEYS;
  if (reviewFix) {
    // Review-fix has an admission and reset state of its own. A fake execution
    // BEGIN or unit lease cannot establish its retained process scope.
    if (!closedKeys(retainedOrigin, scopeKeys) || retainedOrigin.profile !== 'svn-review-fix-v1'
        || !/^review-fix\/[^/\0]+$/.test(binding.unit) || binding.lease_generation !== null
        || !REVIEW_FIX_RETAINED_DIGESTS.every(key => nonzeroSha(retainedOrigin[key]))) retainedFailure();
  } else if (Object.keys(retainedOrigin).length !== RETAINED_KEYS.length
      || RETAINED_KEYS.some(key => !Object.hasOwn(retainedOrigin, key))
      || typeof retainedOrigin.begin_key !== 'string' || !retainedOrigin.begin_key || retainedOrigin.begin_key.length > 256
      || typeof retainedOrigin.coordination_generation !== 'string' || !retainedOrigin.coordination_generation
      || retainedOrigin.coordination_generation.length > 256
      || !['request_sha256', 'receipt_sha256', 'claim_sha256', 'begin_sha256'].every(key => HEX64.test(retainedOrigin[key]))) {
    retainedFailure();
  }
  if (typeof retainedOrigin.owner !== 'string' || !path.isAbsolute(retainedOrigin.owner)) retainedFailure();
  const physical = roots.map(root => fs.realpathSync.native(root).toLowerCase());
  if (fs.realpathSync.native(retainedOrigin.owner).toLowerCase() !== physical[0]) retainedFailure();
  validateTargets([recordFile], roots);
  return digest({ record: recordKey(recordFile), roots: physical, binding: canonicalBinding(binding),
    scope: Object.fromEntries(scopeKeys.map(key => [key, key === 'owner' ? physical[0] : retainedOrigin[key]])) });
}

function createRetainedEnrollment(input) {
  const preparation = input.preparation, scope = retainedScope(input);
  const observed = runObserver(preparation?.assembly, '', [[process.pid, '0']], undefined, preparation?.systemEnv);
  const coordinator = observed?.ids.find(row => row.pid === process.pid);
  if (coordinator?.state !== 'alive' || !ticksOk(coordinator.created) || !Number.isSafeInteger(observed.session) || observed.session < 0) retainedFailure();
  return { schema_version: 1, scope_sha256: scope, nonce: input.nonce, key: crypto.randomBytes(32).toString('hex'),
    coordinator_pid: process.pid, coordinator_created: coordinator.created, session: observed.session };
}

const OBSERVE_RETAINED = Object.freeze({ operation: 'observe', purpose: '-', value: ZERO });
const RETAINED_PIN_PURPOSES = new Set(['reconciliation', 'publication']);

function readWireUint(value) {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const number = Number(value);
  return uintOk(number) ? number : null;
}

function validRetainedReply(command, applied, pinned, state) {
  if (!HEX64.test(pinned)) return false;
  if (command.operation === 'observe') return applied === 'observed' && pinned === ZERO;
  if (state !== 'stopped') return applied === 'refused' && pinned === ZERO;
  if (applied === 'refused') return pinned === ZERO;
  if (command.operation === 'read') return applied === 'pinned' ? pinned !== ZERO : applied === 'unassigned' && pinned === ZERO;
  if (command.operation === 'pin') return applied === 'pinned' ? pinned === command.value
    : applied === 'conflict' && pinned !== ZERO && pinned !== command.value;
  return command.operation === 'ack' && applied === 'acknowledged' && pinned === command.value;
}

function retainedExchange(preparation, enrolled, { challenge, wire, key, startupHello }, timeoutMs = LIMITS.observe_timeout_ms, expectedPeer) {
  if (!preparation?.assembly || !wire) return null;
  const { authenticate } = require('./forge-interrupted-sidecar-custody');
  const started = Date.now();
  try {
    const peerCheck = expectedPeer ? [String(expectedPeer.peerPid), expectedPeer.peerCreated, String(expectedPeer.peerSession)] : [];
    const result = cp.spawnSync(POWERSHELL, SUPERVISOR_ARGS, { cwd: NEUTRAL_CWD, shell: false, windowsHide: true,
      timeout: Math.min(timeoutMs, 5000), maxBuffer: 4096, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...preparation.systemEnv, ...chunkEnv(nativePacket(preparation.assembly,
        ['1', startupHello ? 'observe-retained-hello' : 'observe-retained', enrolled.nonce, wire, ...peerCheck])) } });
    if (result.error || result.status !== 0) return null;
    const cells = result.stdout.split(' ');
    const [actualPid, actualCreated, actualSession, scope, peerPid, peerCreated, peerSession,
      rootPid, rootCreated, coordinatorPid, coordinatorCreated, state, active, journalSha] = cells;
    const signature = cells.at(-1);
    const p = readWireUint(peerPid), r = readWireUint(rootPid), s = readWireUint(peerSession), count = readWireUint(active);
    if (!authenticate(key, challenge, cells.slice(3, -1).join(' '), signature)
        || actualPid !== peerPid || actualCreated !== peerCreated || actualSession !== peerSession
        || scope !== enrolled.scope_sha256 || readWireUint(coordinatorPid) !== enrolled.coordinator_pid
        || coordinatorCreated !== enrolled.coordinator_created || s !== enrolled.session
        || !p || !ticksOk(peerCreated) || !r || !ticksOk(rootCreated) || count === null
        || !HEX64.test(journalSha) || !['alive', 'stopped', 'unknown', 'suspended'].includes(state)
        || (state === 'stopped' ? count !== 0 || journalSha === ZERO : journalSha !== ZERO)
        || (['alive', 'suspended'].includes(state) && count === 0)) return null;
    if (expectedPeer && (p !== expectedPeer.peerPid || peerCreated !== expectedPeer.peerCreated || s !== expectedPeer.peerSession
        || r !== expectedPeer.rootPid || rootCreated !== expectedPeer.rootCreated || journalSha !== expectedPeer.journalSha)) return null;
    return { state, active: count, journalSha, peerPid: p, peerCreated, peerSession: s,
      rootPid: r, rootCreated, remainder: cells.slice(14, -1), observation_ms: Date.now() - started };
  } catch { return null; }
}

function observeRetainedPeer(preparation, enrolled, timeoutMs = LIMITS.observe_timeout_ms, command = OBSERVE_RETAINED, expectedPeer = null, startupHello = false) {
  const challenge = crypto.randomBytes(32).toString('hex');
  const { signRequest } = require('./forge-interrupted-sidecar-custody');
  const wire = signRequest(enrolled.key, challenge, enrolled.scope_sha256, command.operation, command.purpose, command.value);
  const result = retainedExchange(preparation, enrolled, { challenge, wire, key: enrolled.key, startupHello }, timeoutMs, expectedPeer);
  if (!result || result.remainder.length !== 4) return null;
  const [operation, purpose, applied, pinned] = result.remainder;
  if (operation !== command.operation || purpose !== command.purpose || !validRetainedReply(command, applied, pinned, result.state)) return null;
  return { ...result, applied, pinned };
}

function proveRetainedDescendantsStopped(input = {}) {
  const { recordFile, binding, roots, retainedOrigin, preparation, timeoutMs } = input;
  const prepared = currentPreparation(preparation);
  let parsed = null, enrolled = null, peer = null, rootReleased = null, noReleaseReason = null;
  const finish = (status, reason) => {
    const evidence = Object.freeze({ record_sha256: parsed ? sha(parsed.read.bytes) : null,
      journal_sha256: status === 'stopped' ? peer.journalSha : null,
      binding_sha256: parsed?.header.binding_sha256 || null,
      retained_origin_sha256: enrolled && peer ? digest({ scope: enrolled.scope_sha256, nonce: enrolled.nonce,
        packet: enrolled.packet_sha256, coordinator_pid: enrolled.coordinator_pid, coordinator_created: enrolled.coordinator_created,
        peer_pid: peer.peerPid, peer_created: peer.peerCreated }) : null,
      coordinator_pid: enrolled && peer ? enrolled.coordinator_pid : null,
      coordinator_created: enrolled && peer ? enrolled.coordinator_created : null,
      root_released: rootReleased, no_release_reason: noReleaseReason,
      active: peer?.active ?? null, observation_ms: peer?.observation_ms ?? null });
    const value = Object.freeze({ status, reason_code: reason, method: CUSTODY_METHOD, evidence });
    const handle = Object.freeze({ kind: 'process-tree-proof' });
    if (status === 'stopped') proofs.set(handle, { retained: true, input: {
      recordFile, binding: canonicalBinding(binding), roots: roots.slice(), retainedOrigin: { ...retainedOrigin }, preparation, timeoutMs },
    value, enrolled, peer });
    return Object.freeze({ ...value, handle });
  };
  if (!prepared?.assembly) return finish('unknown', 'process-tree-custody-unavailable');
  if (!supportsRetainedCustody(preparation)) return finish('unknown', 'process-tree-custody-unproved');
  try {
    retainedCustodyVault(preparation);
    const scope = retainedScope({ recordFile, binding, roots, retainedOrigin });
    parsed = readRecordFor(recordFile, binding);
    const registration = require('./forge-interrupted-sidecar-custody').store('read', scope, prepared.fixtureRoot,
      undefined, prepared.retainedVault);
    if (!registration || registration.scope_sha256 !== scope || registration.schema_version !== 1)
      return finish('unknown', 'process-tree-custody-unproved');
    const headerBytes = parsed.read.bytes.subarray(0, parsed.read.bytes.indexOf(10) + 1);
    if (parsed.header.mode !== 'custody' || parsed.header.nonce !== registration.nonce
        || parsed.header.packet_sha256 !== registration.packet_sha256 || sha(headerBytes) !== registration.header_sha256
        || !/^[a-f0-9]{32}$/.test(registration.nonce) || !HEX64.test(registration.key)
        || !uintOk(registration.coordinator_pid) || !ticksOk(registration.coordinator_created))
      return finish('unknown', 'process-tree-binding-mismatch');
    enrolled = registration;
    peer = observeRetainedPeer(prepared, enrolled, timeoutMs);
    if (!peer || peer.state === 'unknown') return finish('unknown', 'process-tree-custody-unproved');
    if (peer.state === 'alive' || peer.state === 'suspended') return finish('alive', 'process-tree-survivors');
    const journalFile = recordFile.replace(/\.process-tree\.jsonl$/, '.process-tree.custody.jsonl');
    if (journalFile === recordFile) return finish('unknown', 'process-tree-record-invalid');
    validateTargets([journalFile], roots);
    const journal = readBounded(journalFile, LIMITS.journal_bytes);
    if (!journal || sha(journal.bytes) !== peer.journalSha || peer.active !== 0)
      return finish('unknown', 'process-tree-record-invalid');
    const rows = recordLines(journal.bytes), [first, root, outcome, terminal] = rows;
    if (first?.event !== 'supervisor-started' || first.supervisor_pid !== peer.peerPid || first.supervisor_created !== peer.peerCreated
        || first.nonce !== enrolled.nonce || first.packet_sha256 !== enrolled.packet_sha256 || first.binding_sha256 !== parsed.header.binding_sha256
        || root?.event !== 'custody-established' || root.root_pid !== peer.rootPid || root.root_created !== peer.rootCreated
        || root.job_flags !== JOB_FLAGS || root.in_job !== 1 || root.job_handle_inheritable !== 0
        || rows.length !== 4 || terminal?.event !== 'family-empty' || terminal.active !== 0) return finish('unknown', 'process-tree-record-invalid');
    if (outcome?.event === 'root-not-released' && ['coordinator-stopped', 'startup-timeout', 'release-unproved'].includes(outcome.reason)) {
      rootReleased = false;
      noReleaseReason = outcome.reason;
    } else if (outcome?.event === 'root-exited' && uintOk(outcome.exit_code)) rootReleased = true;
    else return finish('unknown', 'process-tree-record-invalid');
    return finish('stopped', null);
  } catch { return finish('unknown', 'process-tree-record-invalid'); }
}

// Re-observes live. Throws when the status left `stopped`, when record/journal
// bytes or the binding changed, or when the handle is not a live proof handle.
function assertDescendants(handle) {
  const held = handle && typeof handle === 'object' ? proofs.get(handle) : undefined;
  if (held?.retained) {
    const next = proveRetainedDescendantsStopped(held.input);
    if (next.status !== 'stopped') fail(next.reason_code || 'process-tree-custody-unproved');
    for (const key of ['record_sha256', 'journal_sha256', 'binding_sha256', 'retained_origin_sha256']) {
      if (next.evidence[key] !== held.value.evidence[key]) fail('process-tree-record-invalid');
    }
    return next;
  }
  if (!held || !held.binding) fail('process-tree-record-invalid');
  const next = proveDescendantsStopped({ recordFile: held.recordFile, binding: held.binding });
  const was = held.value;
  if (next.reason_code === 'process-tree-record-invalid' || next.reason_code === 'process-tree-binding-mismatch') fail(next.reason_code);
  if (next.evidence.record_sha256 !== was.evidence.record_sha256) fail('process-tree-record-invalid');
  if (next.evidence.journal_sha256 !== was.evidence.journal_sha256) fail('process-tree-record-invalid');
  if (next.status !== was.status) fail(next.reason_code || 'process-tree-custody-unproved');
  return next;
}

function retainedPinCommand(handle, operation, purpose, value) {
  if (!RETAINED_PIN_PURPOSES.has(purpose) || typeof value !== 'string' || !HEX64.test(value)
      || (operation !== 'read' && value === ZERO)) fail('process-tree-binding-mismatch');
  if (!proofs.get(handle)?.retained) fail('process-tree-custody-unproved');
  const verified = assertDescendants(handle);
  const held = proofs.get(verified.handle);
  const response = observeRetainedPeer(currentPreparation(held.input.preparation), held.enrolled, held.input.timeoutMs,
    { operation, purpose, value }, held.peer);
  if (!response || response.state !== 'stopped') fail('process-tree-custody-unproved');
  if (response.applied === 'conflict' || response.applied === 'refused') fail('process-tree-binding-mismatch');
  return Object.freeze({ status: response.applied, sha256: response.pinned === ZERO ? null : response.pinned });
}

function pinRetainedReconciliation(handle, sha256, purpose = 'reconciliation') {
  return retainedPinCommand(handle, 'pin', purpose, sha256);
}

function readRetainedReconciliation(handle, purpose = 'reconciliation') {
  return retainedPinCommand(handle, 'read', purpose, ZERO);
}

function acknowledgeRetainedReconciliation(handle, publicationSha256) {
  return retainedPinCommand(handle, 'ack', 'publication', publicationSha256);
}

const PRODUCER_ID = ['attempt_sha256', 'anchor_sha256', 'result_file_sha256'];
const PRODUCER_TRANSITION = [
  'kind', 'owner', ...PRODUCER_ID, 'sequence', 'row_sha256', 'previous_row_sha256',
  'path', 'surface_id', 'writer', 'before_sha256', 'after_sha256', 'before_journal_sha256', 'after_journal_sha256', 'phase',
];
const PRODUCER_ROLE = Object.freeze({
  'owner-events': Object.freeze({ file: '.gsd/forge/events.jsonl', writer: 'scripts/forge-unit-sidecar.js#appendProtectedOwnerEvents' }),
  'unit-lease': Object.freeze({ file: null, writer: 'scripts/forge-unit-lease.js#openProtectedWindow' }),
});
const PRODUCER_EMPTY = Object.freeze(['0', ZERO, ZERO, ZERO, ZERO, ZERO]);
const nonzeroSha = value => typeof value === 'string' && HEX64.test(value) && value !== ZERO;

function closedKeys(value, keys) {
  if (!value || typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length && keys.every(key => !!descriptors[key]?.enumerable
    && Object.hasOwn(descriptors[key], 'value'));
}

function producerPeerCommand(held, operation, identity, row) {
  const expectedPeer = held.peer;
  if (!expectedPeer) fail('process-tree-custody-unproved');
  const challenge = crypto.randomBytes(32).toString('hex');
  const credential = held.credential ?? held.enrolled.key;
  const fields = [operation, ...identity, ...row];
  const { signProducerRequest } = require('./forge-interrupted-sidecar-custody');
  const wire = signProducerRequest(credential, challenge, held.enrolled.scope_sha256, fields);
  const response = retainedExchange(held.preparation, held.enrolled, { key: credential, challenge, wire }, held.timeoutMs, expectedPeer);
  if (!response || response.remainder.length !== 10) fail('process-tree-custody-unproved');
  const [reply, status, attempt, anchor, result, sequence, headRow, headJournal, pending, transition] = response.remainder;
  const rows = readWireUint(sequence), known = attempt !== ZERO;
  if (reply !== operation || transition !== row.at(-1) || rows === null || rows > 0x7fffffff
      || ![attempt, anchor, result, headRow, headJournal, pending].every(value => HEX64.test(value))
      || (known ? anchor === ZERO || result === ZERO : anchor !== ZERO || result !== ZERO || rows !== 0 || pending !== ZERO)
      || (rows === 0 ? headRow !== ZERO || headJournal !== ZERO : headRow === ZERO || headJournal === ZERO)) {
    fail('process-tree-custody-unproved');
  }
  if (status === 'conflict' || status === 'refused') fail('process-tree-binding-mismatch');
  if (operation === 'producer-read') {
    if (response.state !== 'stopped' || status !== 'confirmed' || !known || pending !== ZERO) fail('process-tree-custody-unproved');
  } else if (response.state === 'stopped' || !known || [attempt, anchor, result].some((item, index) => item !== identity[index])) {
    fail('process-tree-custody-unproved');
  }
  return { status, attempt, anchor, result, rows, headRow, headJournal, pending };
}

function liveProducer(handle) {
  const held = producerHandles.get(handle);
  if (!held || held.enrolled.coordinator_pid !== process.pid) fail('process-tree-custody-unproved');
  return held;
}

function helloRetainedProducer(handle) {
  const held = liveProducer(handle);
  if (!held.holdForProducer || held.releaseFinished) fail('process-tree-binding-mismatch');
  const peer = observeRetainedPeer(held.preparation, held.enrolled, LIMITS.observe_timeout_ms, OBSERVE_RETAINED, null, true);
  if (!peer || peer.state !== 'suspended') fail('process-tree-custody-unproved');
  if (held.peer && (held.peer.peerPid !== peer.peerPid || held.peer.peerCreated !== peer.peerCreated
      || held.peer.rootPid !== peer.rootPid || held.peer.rootCreated !== peer.rootCreated)) fail('process-tree-binding-mismatch');
  held.peer = peer;
  return Object.freeze({ status: 'suspended', root_pid: peer.rootPid, root_created: peer.rootCreated });
}

function initializeRetainedProducer(handle, identity) {
  const held = liveProducer(handle), codeRoots = require('./forge-code-roots');
  if (!closedKeys(identity, PRODUCER_ID) || !PRODUCER_ID.every(key => nonzeroSha(identity[key]))
      || identity.result_file_sha256 !== codeRoots.digest(codeRoots.key(held.result))) fail('process-tree-binding-mismatch');
  const values = PRODUCER_ID.map(key => identity[key]);
  if (held.identity && held.identity.some((item, index) => item !== values[index])) fail('process-tree-binding-mismatch');
  if (!held.peer && held.holdForProducer) fail('process-tree-custody-unproved');
  if (!held.peer) {
    held.peer = observeRetainedPeer(held.preparation, held.enrolled);
    if (!held.peer || held.peer.state === 'stopped') fail('process-tree-custody-unproved');
  }
  const response = producerPeerCommand(held, 'producer-init', values, PRODUCER_EMPTY);
  if (response.status !== 'initialized') fail('process-tree-custody-unproved');
  held.identity = values;
  return Object.freeze({ status: response.status });
}

function retainedProducerTransition(handle, phase, challenge) {
  const held = liveProducer(handle), codeRoots = require('./forge-code-roots');
  if (!held.identity || !closedKeys(challenge, PRODUCER_TRANSITION) || challenge.phase !== phase
      || challenge.kind !== 'managed-held-producer-v1' || typeof challenge.owner !== 'string'
      || codeRoots.key(challenge.owner) !== codeRoots.key(held.owner)
      || !PRODUCER_ID.every((key, index) => challenge[key] === held.identity[index])
      || !Number.isSafeInteger(challenge.sequence) || challenge.sequence < 1 || challenge.sequence > 0x7fffffff
      || !['row_sha256', 'after_sha256', 'after_journal_sha256'].every(key => nonzeroSha(challenge[key]))
      || !(challenge.before_sha256 === null || nonzeroSha(challenge.before_sha256))
      || !['previous_row_sha256', 'before_journal_sha256'].every(key => challenge.sequence === 1 ? challenge[key] === null : nonzeroSha(challenge[key]))) {
    fail('process-tree-binding-mismatch');
  }
  const type = Object.hasOwn(PRODUCER_ROLE, challenge.surface_id) ? PRODUCER_ROLE[challenge.surface_id] : null;
  if (!type || challenge.writer !== type.writer) fail('process-tree-binding-mismatch');
  const relative = type.file ?? '.gsd/forge/leases/' + path.basename(require('./forge-unit-lease').leaseFile(held.owner, held.unit));
  if (challenge.path !== relative) fail('process-tree-binding-mismatch');
  const { phase: ignored, ...neutral } = challenge;
  const neutralSha = codeRoots.digest(neutral);
  const row = [String(challenge.sequence), challenge.previous_row_sha256 ?? ZERO, challenge.row_sha256,
    challenge.before_journal_sha256 ?? ZERO, challenge.after_journal_sha256, neutralSha];
  const response = producerPeerCommand(held, 'producer-' + phase, held.identity, row);
  if (phase === 'prepare') {
    if (response.status !== 'reserved' || response.rows !== challenge.sequence - 1 || response.headRow !== row[1]
        || response.headJournal !== row[3] || response.pending !== neutralSha) fail('process-tree-custody-unproved');
  } else if (response.status !== 'confirmed' || response.rows !== challenge.sequence || response.headRow !== row[2]
      || response.headJournal !== row[4] || response.pending !== ZERO) fail('process-tree-custody-unproved');
  return Object.freeze({ phase, challenge_sha256: codeRoots.digest(challenge) });
}

function prepareRetainedProducer(handle, challenge) { return retainedProducerTransition(handle, 'prepare', challenge); }
function confirmRetainedProducer(handle, challenge) { return retainedProducerTransition(handle, 'confirm', challenge); }

function releaseRetainedProducer(handle) {
  const held = liveProducer(handle);
  if (!held.holdForProducer || !held.identity || !held.peer || held.releaseFinished) fail('process-tree-binding-mismatch');
  held.releaseNonce ??= crypto.randomBytes(32).toString('hex');
  const row = [...PRODUCER_EMPTY.slice(0, -1), held.releaseNonce];
  const authorized = producerPeerCommand(held, 'producer-release', held.identity, row);
  if (authorized.status !== 'release-authorized' || authorized.pending !== ZERO) fail('process-tree-custody-unproved');
  const committed = producerPeerCommand(held, 'producer-release-confirm', held.identity, row);
  if (committed.status !== 'release-committed' || committed.pending !== ZERO || committed.rows !== authorized.rows
      || committed.headRow !== authorized.headRow || committed.headJournal !== authorized.headJournal) fail('process-tree-custody-unproved');
  const resumed = producerPeerCommand(held, 'producer-release-observed', held.identity, row);
  if (resumed.status !== 'released' || resumed.rows !== authorized.rows || resumed.pending !== ZERO) fail('process-tree-custody-unproved');
  held.releaseFinished = true;
  return Object.freeze({ status: 'released' });
}

function stopRetainedProducer(handle) {
  const held = liveProducer(handle);
  if (!held.holdForProducer || !held.releaseFinished || !held.identity) fail('process-tree-binding-mismatch');
  const response = producerPeerCommand(held, 'producer-stop', held.identity, PRODUCER_EMPTY);
  if (response.status !== 'stop-requested' && response.status !== 'already-joined') fail('process-tree-custody-unproved');
  return Object.freeze({ status: response.status });
}

function readRetainedProducerHead(handle) {
  if (!proofs.get(handle)?.retained) fail('process-tree-custody-unproved');
  const verified = assertDescendants(handle), held = proofs.get(verified.handle);
  const response = producerPeerCommand({ preparation: currentPreparation(held.input.preparation), enrolled: held.enrolled,
    timeoutMs: held.input.timeoutMs, peer: held.peer }, 'producer-read', [ZERO, ZERO, ZERO], PRODUCER_EMPTY);
  return Object.freeze({ attempt_sha256: response.attempt, anchor_sha256: response.anchor, result_file_sha256: response.result,
    rows: response.rows, row_sha256: response.headRow === ZERO ? null : response.headRow,
    journal_sha256: response.headJournal === ZERO ? null : response.headJournal,
    reference: 'retained-producer:' + verified.evidence.retained_origin_sha256 });
}

function publicationDescriptor(binding, value) {
  const [ordinal, pidCell, created, sessionCell] = value;
  const epoch = readWireUint(ordinal), pid = readWireUint(pidCell), session = readWireUint(sessionCell);
  if (!epoch || epoch > 8 || !pid || session === null || !ticksOk(created)) fail('process-tree-custody-unproved');
  return { ...binding, epoch, pid, created, session };
}

function samePublicationWriter(left, right) {
  return ['epoch', 'pid', 'created', 'session'].every(name => left[name] === right[name]);
}

function publicationWriterCommand(handle, binding, operation, original) {
  if (!proofs.get(handle)?.retained) fail('process-tree-custody-unproved');
  const verified = assertDescendants(handle), held = proofs.get(verified.handle);
  const prepared = currentPreparation(held.input.preparation);
  let created = original?.created;
  if (!created) {
    const local = runObserver(prepared.assembly, '', [[process.pid, '0']], undefined, prepared.systemEnv);
    const identity = local?.ids.find(row => row.pid === process.pid);
    if (identity?.state !== 'alive' || !ticksOk(identity.created) || local.session !== held.enrolled.session) {
      fail('process-tree-custody-unproved');
    }
    created = identity.created;
  }
  const challenge = crypto.randomBytes(32).toString('hex');
  const { signEpochRequest } = require('./forge-interrupted-sidecar-custody');
  const wire = signEpochRequest(held.enrolled.key, challenge, held.enrolled.scope_sha256,
    [operation, binding.operation_sha256, binding.actor_sha256, String(process.pid), created]);
  const response = retainedExchange(prepared, held.enrolled, { challenge, wire, key: held.enrolled.key }, held.input.timeoutMs, held.peer);
  if (!response || response.state !== 'stopped' || response.remainder.length !== 17) fail('process-tree-custody-unproved');
  const [reply, status, operationSha, actorSha, ...descriptors] = response.remainder;
  if (reply !== operation || operationSha !== binding.operation_sha256 || actorSha !== binding.actor_sha256) fail('process-tree-binding-mismatch');
  if (status === 'occupied') throw new ProcessTreeError('process-tree-publication-writer-live');
  if (status === 'limit') throw new ProcessTreeError('process-tree-publication-writer-limit');
  if (status === 'binding-mismatch') fail('process-tree-binding-mismatch');
  if (status !== 'claimed') fail('process-tree-custody-unproved');
  const current = publicationDescriptor(binding, descriptors.slice(0, 4));
  const before = descriptors.slice(4, 8);
  const predecessor = before.every(item => item === '0') ? null : { ...publicationDescriptor(binding, before), status: 'stopped' };
  const sealedDescriptor = descriptors.slice(8, 12), sealedStatus = descriptors[12];
  const sealed = sealedStatus === 'none' && sealedDescriptor.every(item => item === '0')
    ? null : { ...publicationDescriptor(binding, sealedDescriptor), status: sealedStatus };
  if (current.pid !== process.pid || current.created !== created || current.session !== held.enrolled.session
      || (original && !samePublicationWriter(original, current))
      || (current.epoch === 1 ? predecessor !== null : !predecessor || predecessor.epoch + 1 !== current.epoch
        || predecessor.session !== current.session || predecessor.pid === current.pid && predecessor.created === current.created)
      || (sealed && (sealed.session !== current.session || sealed.epoch > current.epoch
        || (sealed.epoch === current.epoch ? sealed.status !== 'live' || !samePublicationWriter(sealed, current) : sealed.status !== 'stopped')
        || (predecessor && sealed.epoch === predecessor.epoch && !samePublicationWriter(sealed, predecessor))))) {
    fail('process-tree-custody-unproved');
  }
  return deepFreeze({ current, predecessor, sealed });
}

function claimRetainedPublicationWriter(custodyHandle, binding) {
  const keys = ['operation_sha256', 'actor_sha256'];
  if (!closedKeys(binding, keys) || !keys.every(key => nonzeroSha(binding[key]))) fail('process-tree-binding-mismatch');
  const exact = Object.fromEntries(keys.map(key => [key, binding[key]]));
  const observation = publicationWriterCommand(custodyHandle, exact, 'epoch-claim');
  const handle = Object.freeze({});
  publicationWriters.set(handle, { custodyHandle, binding: exact, observation });
  return Object.freeze({ handle, ...observation });
}

function assertRetainedPublicationWriter(handle) {
  const held = publicationWriters.get(handle);
  if (!held) fail('process-tree-custody-unproved');
  const { current, predecessor, sealed } = held.observation;
  const observed = publicationWriterCommand(held.custodyHandle, held.binding, 'epoch-assert', current);
  if (digest(predecessor) !== digest(observed.predecessor)
      || (sealed ? digest(sealed) !== digest(observed.sealed)
        : observed.sealed && (!samePublicationWriter(observed.sealed, current) || observed.sealed.status !== 'live'))) {
    fail('process-tree-custody-unproved');
  }
  held.observation = observed;
  return observed;
}

function publicationMutexCommand(handle, role, operation, checksum, directory) {
  if (!['controller', 'registry', 'lease-preflight', 'lease-terminal', 'lease-record'].includes(role)
      || (operation === 'mutex-read' ? checksum !== ZERO : !nonzeroSha(checksum))) fail('process-tree-binding-mismatch');
  const { current } = assertRetainedPublicationWriter(handle);
  const held = proofs.get(publicationWriters.get(handle).custodyHandle);
  const preparation = currentPreparation(held.input.preparation);
  const challenge = crypto.randomBytes(32).toString('hex');
  const value = directory ? [checksum, directory.device, directory.file, directory.birth].join(':') : checksum;
  const wire = require('./forge-interrupted-sidecar-custody').signEpochRequest(held.enrolled.key, challenge, held.enrolled.scope_sha256,
    [operation, current.operation_sha256, current.actor_sha256, String(current.pid), current.created, role, value]);
  if (!wire) fail('process-tree-binding-mismatch');
  const response = retainedExchange(preparation, held.enrolled, { challenge, wire, key: held.enrolled.key }, held.input.timeoutMs, held.peer);
  if (response?.state !== 'stopped' || response.remainder.length !== 6) fail('process-tree-custody-unproved');
  const [reply, status, operationSha, actorSha, returnedRole, roster] = response.remainder;
  if (reply !== operation || operationSha !== current.operation_sha256 || actorSha !== current.actor_sha256
    || returnedRole !== role || status !== (operation === 'mutex-read' ? 'observed' : 'pinned')) fail('process-tree-binding-mismatch');
  const pins = roster === '-' ? [] : roster.split(',').map(item => {
    const fields = item.split(':');
    if (fields.length !== 6 || !nonzeroSha(fields[5])) fail('process-tree-binding-mismatch');
    const identity = publicationDescriptor(current, fields.slice(0, 4));
    if (identity.epoch > current.epoch || identity.session !== current.session
        || (identity.epoch === current.epoch ? fields[4] !== 'live' || !samePublicationWriter(current, identity) : fields[4] !== 'stopped')) {
      fail('process-tree-custody-unproved');
    }
    return { ...identity, role, status: fields[4], sha256: fields[5] };
  });
  if (pins.some((row, index) => index && pins[index - 1].epoch >= row.epoch)
      || (operation === 'mutex-pin' && !pins.some(row => row.epoch === current.epoch && row.sha256 === checksum))) {
    fail('process-tree-binding-mismatch');
  }
  return deepFreeze(pins);
}

function pinRetainedPublicationMutex(handle, role, checksum, directory) {
  publicationMutexCommand(handle, role, 'mutex-pin', checksum, directory);
  return checksum;
}

function readRetainedPublicationMutexes(handle, role) {
  return publicationMutexCommand(handle, role, 'mutex-read', ZERO);
}

function physicalPublicationIdentity(stat) {
  return { device: String(stat.dev), file: String(stat.ino), birth: String(stat.birthtimeNs) };
}

function stashRetainedPublicationLease(handle, { source, destination, checksum }) {
  const { current } = assertRetainedPublicationWriter(handle);
  const held = proofs.get(publicationWriters.get(handle).custodyHandle);
  const roots = require('./forge-code-roots'), owner = held.input.retainedOrigin.owner;
  const lease = require('./forge-unit-lease').leaseFile(owner, held.input.binding.unit);
  const control = roots.realDirectory(require('./forge-owner-transport-window').controlRoot(owner));
  const target = path.join(control, 'retained-unit-leases', current.operation_sha256, path.basename(lease));
  if (source !== lease || destination !== target || !nonzeroSha(checksum)) fail('process-tree-binding-mismatch');
  const stat = fs.lstatSync(source, { bigint: true });
  const read = require('./forge-autonomy-sources').readBoundedStableFile(source, 16384);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || read.error || read.stat.nlink !== 1
      || !read.buffer || sha(read.buffer) !== checksum) fail('process-tree-record-invalid');
  const original = physicalPublicationIdentity(stat);
  if (digest(original) !== digest(physicalPublicationIdentity(fs.lstatSync(source, { bigint: true })))) {
    fail('process-tree-record-invalid');
  }
  pinRetainedPublicationMutex(handle, 'lease-record', checksum, original);
  return retainedPublicationMove(held, current, 'lease-record', 'lease-stash', source, destination, checksum);
}

function renameRetainedPublicationMutex(handle, { source, destination, phase, witness } = {}) {
  const { current } = assertRetainedPublicationWriter(handle);
  const held = proofs.get(publicationWriters.get(handle).custodyHandle);
  const roots = require('./forge-code-roots'), owner = held.input.retainedOrigin.owner;
  const lockDirectory = path.join(owner, '.gsd', '.locks');
  const control = path.join(roots.realDirectory(require('node:os').tmpdir()),
    path.basename(require('./forge-owner-transport-window').controlRoot(owner)));
  const escrow = path.join(control, 'retained-publication-mutexes', current.operation_sha256);
  const roles = { controller: 'unit-controller-transactions', registry: 'runs-ownership',
    lease: require('./forge-unit-lease').mutexName(held.input.binding.unit) };
  const role = witness?.role === 'lease' ? ['lease-preflight', 'lease-terminal'][witness.slot - 1] : witness?.role;
  const outside = phase === 'publish' ? source : destination;
  const canonical = phase === 'publish' ? destination : source;
  if (!['publish', 'release', 'archive'].includes(phase) || typeof outside !== 'string' || !path.isAbsolute(outside)
      || !roots.within(escrow, outside) || roots.key(escrow) === roots.key(outside)
      || typeof canonical !== 'string' || !path.isAbsolute(canonical)
      || roots.key(path.dirname(canonical)) !== roots.key(lockDirectory)
      || !Object.hasOwn(roles, witness?.role) || roles[witness.role] !== path.basename(canonical)
      || !role || !nonzeroSha(witness.sha256) || (witness.role !== 'lease' && witness.slot !== 1)) fail('process-tree-binding-mismatch');
  const epochPath = path.dirname(outside), epoch = path.basename(epochPath);
  if (roots.key(path.dirname(epochPath)) !== roots.key(escrow) || !/^[1-8]$/.test(epoch)
      || (phase === 'archive' ? Number(epoch) >= current.epoch : Number(epoch) !== current.epoch)
      || path.basename(outside) !== `${witness.role}-${witness.slot}.${phase === 'publish' ? 'prepared' : 'retired'}`) {
    fail('process-tree-binding-mismatch');
  }
  const sourcePhysical = roots.realDirectory(source), targetParent = path.dirname(destination);
  if (roots.key(sourcePhysical) !== roots.key(source) || roots.key(roots.realDirectory(targetParent)) !== roots.key(targetParent)
      || fs.statSync(sourcePhysical).dev !== fs.statSync(targetParent).dev) fail('process-tree-record-invalid');
  return retainedPublicationMove(held, current, role, phase, source, destination, witness.sha256);
}

function retainedPublicationMove(held, current, role, phase, source, destination, checksum) {
  const preparation = currentPreparation(held.input.preparation);
  const target = fs.lstatSync(path.dirname(destination), { bigint: true });
  if (!target.isDirectory() || target.isSymbolicLink()) fail('process-tree-record-invalid');
  const targetIdentity = Object.values(physicalPublicationIdentity(target)).join(':');
  const challenge = crypto.randomBytes(32).toString('hex');
  const encodePath = file => Buffer.from(path.toNamespacedPath(file), 'utf8').toString('base64url');
  const wire = require('./forge-interrupted-sidecar-custody').signEpochRequest(held.enrolled.key, challenge, held.enrolled.scope_sha256,
    ['mutex-move', current.operation_sha256, current.actor_sha256, String(current.pid), current.created, role, checksum,
      encodePath(source), encodePath(destination), phase, targetIdentity]);
  if (!wire) fail('process-tree-binding-mismatch');
  const response = retainedExchange(preparation, held.enrolled, { challenge, wire, key: held.enrolled.key }, held.input.timeoutMs, held.peer);
  if (response?.state !== 'stopped' || response.remainder.length !== 6) fail('process-tree-custody-unproved');
  const [reply, status, operationSha, actorSha, returnedRole, nativeError] = response.remainder;
  if (reply !== 'mutex-move' || operationSha !== current.operation_sha256 || actorSha !== current.actor_sha256
      || returnedRole !== role || !/^(0|[1-9][0-9]{0,9})$/.test(nativeError)) fail('process-tree-binding-mismatch');
  if (status === 'moved' && nativeError === '0') return true;
  const error = new ProcessTreeError('process-tree-publication-mutex-rename-refused');
  if (status === 'move-failed' && nativeError !== '0') error.nativeError = Number(nativeError);
  throw error;
}

function isSpawnError(error) { return !!error && typeof error === 'object' && spawnErrors.has(error); }
function isCustodyFailure(error) { return !!error && typeof error === 'object' && custodyFailures.has(error); }

module.exports = {
  CUSTODY_METHOD, CENSUS_METHOD, RECORD_VERSION, REASON_CODES, LIMITS, DEFAULT_SAMPLE_INTERVAL_MS, RESERVED_EXIT,
  NATIVE_SOURCE, NATIVE_SHA256, POWERSHELL, SUPERVISOR_ARGS,
  prepareCustody, prepareRetainedCustody, preparationStatus, nativeAssembly, supportsRetainedCustodyLab, supportsRetainedCustody,
  retainedCustodyVault, startAttemptTree, snapshot,
  proveDescendantsStopped, proveRetainedDescendantsStopped, assertDescendants,
  pinRetainedReconciliation, readRetainedReconciliation, acknowledgeRetainedReconciliation,
  helloRetainedProducer, initializeRetainedProducer, prepareRetainedProducer, confirmRetainedProducer,
  releaseRetainedProducer, stopRetainedProducer, readRetainedProducerHead,
  claimRetainedPublicationWriter, assertRetainedPublicationWriter, renameRetainedPublicationMutex, stashRetainedPublicationLease,
  pinRetainedPublicationMutex, readRetainedPublicationMutexes,
  identities, isSpawnError, isCustodyFailure,
  internals: Object.freeze({ quoteArgument, commandLine, effectiveEnvironment, resolveExecutable, planCustody, stdioModes,
    evaluateCustody, evaluateCensus, parseCensus, descendantsOf, recordLines, validBinding, observerRuns: () => observerRuns }),
};
