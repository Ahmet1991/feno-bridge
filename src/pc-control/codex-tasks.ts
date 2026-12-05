import {randomUUID} from 'node:crypto';
import {closeSync,existsSync,fstatSync,openSync,readSync,renameSync,rmSync,statSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {PcOperationError,invalidPcArgument} from './errors';
import {PcAccessDeniedError} from './authorization';
import {createPcJobLog,pagePcJobLog,redactPcText} from './job-logs';
import {createAntigravityStreamParser} from './antigravity-stream';
export {ANTIGRAVITY_ACTIVITY_MAX_CHARS,createAntigravityStreamParser,sanitizeAntigravityActivity,type AntigravityStreamResult} from './antigravity-stream';
import {spawnContainedWindowsProcess,type PcContainedProcess} from './job-native';
import type {PcCommandSpec} from './jobs';
import { NATIVE2_TASK_HEADING } from '../responses/native2-agent-wait';

export const CODEX_TASK_STATES=['queued','running','completed','failed','cancelled','timed_out','interrupted'] as const;
export type CodexTaskState=typeof CODEX_TASK_STATES[number];
export type CodexTaskEffort='high'|'medium'|'light';
export const CODEX_TASK_WORKERS=['codex','antigravity'] as const;
export type CodexTaskWorker=typeof CODEX_TASK_WORKERS[number];
/** Shared on-disk contract for the MCP host and the launcher. Timestamps are epoch milliseconds. */
export interface CodexTaskRecord {
  taskId:string;title:string;worker?:CodexTaskWorker;state:CodexTaskState;pid:number|null;
  startedAt:number;updatedAt:number;endedAt:number|null;subagentsStarted:number;
  pidStartedAt?:string;logFirstCursor?:number;effort?:CodexTaskEffort;maxSubagents?:number;error?:string;sessionId?:string;attempts?:number;restartResumes?:number;sourceSession?:string;resultSeenAt?:number;timeoutMinutes?:number;
  activity?:string;activityAt?:number;
  /** Absent on records written before concurrent tasks; such a record conflicts with every project. */
  projectRoot?:string;
  /** Explicit minimum agent starts requested by the task caller; absent on legacy tasks. */
  requiredSubagents?:number;
}
export interface CodexTaskInput {
  projectRoot:string;title:string;prompt:string;worker?:CodexTaskWorker;effort?:CodexTaskEffort;maxSubagents?:number;timeoutMinutes?:number;sourceSession?:string;
}
export interface CodexExecutable {command:string;prefixArgs?:string[]}
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const RETENTION_MS=7*24*60*60*1000,FINAL_BYTES=32*1024,LOG_BYTES=2*1024*1024;
// Match the Windows launcher startup allowance documented in KURULUM.md.
const MAX_CONNECTION_RESUMES=3,RECOVERY_POLL_MS=5000,RECOVERY_TIMEOUT_MS=280000;
// 01.12: every Feno update restarted the core and ended running tasks as interrupted, so the chats had to
// start them again from scratch. A task with a Codex session that a restart stopped within this window
// continues in the same session instead, at most twice.
const MAX_RESTART_RESUMES=2,RESTART_RESUME_WINDOW_MS=15*60000,RESTART_HEALTH_WAIT_MS=180000;
const COMPLETE_STATUS='FENO_DURUM: TAMAM',INCOMPLETE_STATUS='FENO_DURUM: EKSIK',WAIT_STATUS='FENO_DURUM: BEKLE';
const TASK_WAIT_POLL_MS=30000;
const STATE_WRITE_GRACE_MS=60000;
// Two concurrent Feno routes ran cleanly together on 13.11; three or more were never measured.
export const MAX_CONCURRENT_CODEX_TASKS=2;
/** Windows paths compare case-insensitively; a trailing separator names the same folder. */
function sameProjectRoot(a:string,b:string){
  const norm=(p:string)=>p.replace(/\//g,'\\').replace(/\\+$/,'').toLowerCase();
  return norm(a)===norm(b);
}
const CONNECTION_RESUME='Bağlantı koptu. Doğrulanan adımları ve sonucu belirsiz yan etkili işlemleri tekrarlamadan kaldığın yerden devam et.';
const RESTART_RESUME='Feno köprüsü yeniden başlatıldı ve görev kısa süre durdu. Doğrulanan adımları ve sonucu belirsiz yan etkili işlemleri tekrarlamadan kaldığın yerden devam et.';
const COMPLETION_RESUME='Görev bitmedi. Kaldığın yerden devam et ve eksikleri tamamla. İzin, kullanıcı kararı veya kapsam nedeniyle bitiremiyorsan sınırları koru ve eksik sonucu bildir.';
// The resumed model only sees its own Feno task id in these texts. Without it, the 28.11 A15 task
// queried its own running task, saw "running" and answered BEKLE until the deadline.
const waitResume=(taskId:string)=>`Önceki işlem henüz bitmedi. Bekleyen terminal/PC işini kendi iş kimliğiyle sorgula (bu Feno görevinin ${taskId} kimliğiyle değil); çalışan veya sonucu belirsiz işlemi yeniden başlatma. Önceki turda başlattığın alt ajanlar tur bitince kapandı; sonucunu alamadıklarının işini kendin tamamla ya da yeni alt ajanla yeniden yaptır. Bağımsız iş hâlâ çalışıyorsa ${WAIT_STATUS} durumunu o işin kimliğiyle bildir, bitmişse sonucu doğrula.`;
const selfWaitResume=(taskId:string)=>`Son ${WAIT_STATUS} satırın bu Feno görevinin kendi kimliğini (${taskId}) gösteriyordu. Bu görev senin şu anki işin; kendini bekleyemezsin. Onu sorgulamayı bırak ve eksik kalan işi şimdi tamamla. Önceki turdaki alt ajanlar kapandı; gerekirse yeni alt ajan başlat ve bu turun içinde sonuna kadar bekle. Bitiremiyorsan ${INCOMPLETE_STATUS} - <kısa neden> yaz.`;
const statusInstruction=(taskId:string)=>`Son mesajın son boş olmayan satırı tam olarak ${COMPLETE_STATUS} ya da ${INCOMPLETE_STATUS} - <kısa neden> olsun. Başlattığın terminal/görev hâlâ gerçekten çalışıyorsa başarısız sayma: mevcut iş kimliğini ve durumunu belirt, varsa bekleme/durum aracını kullan; turu bitirmen gerekiyorsa son satır ${WAIT_STATUS} - <iş kimliği ve kısa neden> olsun. Bekleyen işi yeniden başlatma. Alt ajanları bu turun içinde sonuna kadar bekle: tur bitince alt ajanlar da kapanır, bu yüzden alt ajan için ${WAIT_STATUS} yazma. Bu Feno görevinin kendi kimliği ${taskId}; bu kimlik senin şu anki işin, onu bekleme, sorgulama ya da ${WAIT_STATUS} gerekçesi yapma.`;
/** A BEKLE line naming this task's own id waits on itself and can never make progress. */
export function codexTaskWaitsOnItself(status:string,taskId:string):boolean{
  return status.toLowerCase().includes(taskId.slice(0,8).toLowerCase());
}
const running=(r:CodexTaskRecord)=>r.state==='queued'||r.state==='running';
type JsonObject=Record<string,unknown>;
export function filterCodexTaskCatalog(value:unknown):{models:JsonObject[]}{
  const models=(value as {models?:unknown})?.models;
  if(!Array.isArray(models))throw new Error('Invalid Codex model catalog');
  const filtered=models.filter((row):row is JsonObject=>!!row&&typeof row==='object'&&typeof row.slug==='string'&&row.slug.startsWith('chatgpt-web/'));
  if(!filtered.length)throw new Error('No ChatGPT Web models in catalog');
  return {models:structuredClone(filtered)};
}
/** A structured first-line requirement distinguishes requested parallelism from the optional upper bound. */
export function codexTaskRequiredSubagents(prompt:string):number{
  const first=prompt.split(/\r?\n/,1)[0]??'';
  if(!first.startsWith('FENO_REQUIRED_SUBAGENTS:'))return 0;
  const match=/^FENO_REQUIRED_SUBAGENTS: ([0-4])$/.exec(first);
  if(!match)throw invalidPcArgument('prompt','invalid_required_subagents');
  return Number(match[1]);
}
export function codexTaskAgentInstruction(maxSubagents:number,requiredSubagents=0):string{
  if(maxSubagents===0)return 'Alt ajan kullanma: bu görev için alt ajan kapasitesi yok. İstenen ajan sayısı sağlanamıyorsa bunu açıkça eksik bildir.';
  return 'En çok '+maxSubagents+' alt ajan kullan. Ana ajan bu sayıya dahil değildir. Alt ajanlarda model belirtme.'+
    (requiredSubagents>0?' Bu görevde en az '+requiredSubagents+' alt ajanı gerçekten spawn_agent ile başlatmak ve bağımsız işlerini doğrulamak zorunludur.':' Görev metni belirli bir çoklu ajan çalışması istiyorsa bağımsız kapsamları ayır ve alt ajanları başta gerçekten spawn_agent ile başlatmayı dene; yalnızca tek başına çalışıp sessizce atlama.')+
    ' Ajanları beklemeden önce bağımsız işlerin ajanlarını başlat. Ajan kapasitesi veya araç engeli nedeniyle istenen sayıya ulaşamazsan gerçek sayıyı ve engeli açıkça bildir; istenen ajan çalışmasını tamamlanmış gösterme.';
}
export function codexTaskAgentRequirementMet(required:number,started:number):boolean{
  return started>=required;
}
export function codexTaskTabBudget(requested:number,open:number|null):number{
  if(open===null||!Number.isSafeInteger(open)||open<0)return requested;
  if(open>=5)throw new PcOperationError('pc_codex_tabs_full');
  return Math.min(requested,4-open);
}
export function buildCodexTaskCommand(executable:CodexExecutable,options:{
  projectRoot:string;directory:string;port:number;effort:CodexTaskEffort;maxSubagents:number;isGitRepo:boolean;sessionId?:string;
}):PcCommandSpec{
  const {projectRoot,directory,port,effort,maxSubagents,isGitRepo,sessionId}=options;
  // Codex's reasoning enum is low, not the Web route's light slug. V1 supports
  // max_depth and max_threads (concurrent spawned threads, excluding the root).
  const args=[...(executable.prefixArgs??[]),'exec',...(sessionId?['resume']:[]),'-m','chatgpt-web/'+effort,
    '-c','model_reasoning_effort='+(effort==='light'?'low':effort),
    // The local Responses bridge is HTTP-only. A distinct provider avoids overriding Codex's reserved openai ID.
    '-c','model_provider="feno_native2"',
    '-c','model_providers.feno_native2.name="Feno Native2 HTTP"',
    '-c','model_providers.feno_native2.base_url='+JSON.stringify('http://127.0.0.1:'+port+'/v1'),
    '-c','model_providers.feno_native2.wire_api="responses"',
    '-c','model_providers.feno_native2.supports_websockets=false',
    '-c','model_providers.feno_native2.requires_openai_auth=true',
    '-c','model_catalog_json='+JSON.stringify(join(directory,'models.json')),
    '-c','features.multi_agent_v2=false',
    '-c','features.multi_agent='+(maxSubagents>0?'true':'false'),
    ...(maxSubagents>0?['-c','agents.max_threads='+maxSubagents]:[]),
    '-c','agents.max_depth=1',
    ...(!isGitRepo?['--skip-git-repo-check']:[]),
    ...(sessionId?[]:['-C',projectRoot]),'-o',join(directory,'son.md'),...(sessionId?[sessionId]:[]),'-'];
  return {command:executable.command,args,usesEmulator:false,stdinFile:join(directory,sessionId?'devam.md':'gorev.md')};
}

const ANTIGRAVITY_MODELS:Record<CodexTaskEffort,string>={
  high:'gemini-4-neon-high',
  medium:'gemini-4-neon-medium',
  light:'gemini-4-neon-low',
};
const ANTIGRAVITY_STDERR_BYTES=256*1024;
const ANTIGRAVITY_AUTH_ERROR=/\b(?:sign\s*in|authentication|not\s+authenticated|unauthenticated)\b/i;

export function buildAntigravityTaskCommand(executable:CodexExecutable,options:{
  directory:string;effort:CodexTaskEffort;sessionId?:string;
}):PcCommandSpec{
  const {directory,effort,sessionId}=options;
  const promptFile=join(directory,sessionId?'devam.md':'gorev.md');
  const prompt=sessionId
    ? `Görev devam talimatını şu dosyadan oku ve eksiksiz uygula: ${promptFile}`
    : `Görev talimatını şu dosyadan oku ve eksiksiz uygula: ${promptFile}`;
  const args=[
    ...(executable.prefixArgs??[]),
    '-p',prompt,
    '--model',ANTIGRAVITY_MODELS[effort],
    '--dangerously-skip-permissions',
    '--output-format','stream-json',
    '--print-timeout','0',
    '--add-dir',directory,
    ...(sessionId?['--conversation',sessionId]:[]),
  ];
  return {command:executable.command,args,usesEmulator:false};
}

function lastResultLine(fd:number){
  const buffer=Buffer.alloc(4096);
  let end=fstatSync(fd).size,lineEnd=end,blank=true;
  function readLine(start:number){
    const length=lineEnd-start;
    if(length>buffer.length)return ''; // A substantive line that exceeds the status limit.
    // ChatGPT Web can escape the underscore when serializing the reply as Markdown.
    return buffer.toString('utf8',0,readSync(fd,buffer,0,length,start)).replace(/\r$/,'').replace(/^FENO\\_DURUM:/,'FENO_DURUM:');
  }
  // The status can follow a long result. Look for it without loading the report.
  while(end>0){
    const start=Math.max(0,end-buffer.length);
    const size=readSync(fd,buffer,0,end-start,start);
    for(let i=size-1;i>=0;i--){
      const byte=buffer[i]!;
      if(byte===10){
        if(!blank)return readLine(start+i+1);
        lineEnd=start+i;
      }else if(byte!==32&&byte!==9&&byte!==13){
        blank=false;
      }
    }
    end=start;
  }
  return blank?null:readLine(0);
}

function isConnectionExit(error:string){
  const reason=error.match(/^ERROR: stream disconnected before completion:\s*(.*)$/i)?.[1];
  return !!reason&&(/^Transport error: network error(?::|$)/i.test(reason)
    // The launcher's own browser channel can fail transiently under load (a new tab's idle
    // document missed its commit window on 28.11). The bridge recovers; the task must not die.
    || /^Launcher browser control channel failed: /i.test(reason)
    || /\b(?:connection (?:refused|reset|aborted|timed out)|network is unreachable|connection closed before message completed|os error (?:10051|10053|10054|10060|10061))\b/i.test(reason));
}

const NETWORK_BACKOFF_TRACE=/^\S+Z\s+WARN codex_core::responses_retry: stream connection failed; waiting to retry\b.*\berror=Connection failed: error sending request retry_delay=\S+$/;
/** Discover the installed CLI on PATH. npm's Windows shim launches this JS entry
 * through Node; launching it directly preserves native job containment and stdin. */
export function resolveCodexTaskExecutable():CodexExecutable|undefined{
  const direct=Bun.which('codex.exe');
  if(direct)return {command:direct};
  const shim=Bun.which('codex.cmd');
  if(shim){
    const entry=join(dirname(shim),'node_modules','@openai','codex','bin','codex.js');
    const sibling=join(dirname(shim),'node.exe');
    const node=existsSync(sibling)?sibling:Bun.which('node.exe');
    if(node&&existsSync(entry))return {command:node,prefixArgs:[entry]};
  }
  return undefined;
}
/** Discover the installed Antigravity CLI on PATH or under %LOCALAPPDATA%\agy\bin\agy.exe. */
export function resolveAntigravityTaskExecutable(
  which:(name:string)=>string|null|undefined=name=>Bun.which(name),
  env:NodeJS.ProcessEnv=process.env,
  exists:(path:string)=>boolean=existsSync,
):CodexExecutable|undefined{
  const direct=which('agy.exe');
  if(direct)return {command:direct};
  const localAppData=env.LOCALAPPDATA;
  if(localAppData){
    const fallback=join(localAppData,'agy','bin','agy.exe');
    if(exists(fallback))return {command:fallback};
  }
  return undefined;
}
/** Same offline bundled catalog source used by scripts/smoke-codex-catalog.ts. */
export function readBundledCodexTaskCatalog(executable:CodexExecutable):unknown{
  const result=spawnSync(executable.command,[...(executable.prefixArgs??[]),'debug','models','--bundled'],
    {encoding:'utf8',timeout:15000,maxBuffer:8*1024*1024,windowsHide:true,stdio:['ignore','pipe','pipe']});
  if(result.status!==0)throw new Error('Cannot read bundled Codex catalog');
  return JSON.parse(result.stdout);
}
export function isCodexTaskGitRepo(root:string):boolean{
  const git=Bun.which('git.exe')??Bun.which('git');
  if(!git)return false;
  const result=spawnSync(git,['-C',root,'rev-parse','--git-dir'],{encoding:'utf8',timeout:5000,windowsHide:true,stdio:['ignore','pipe','ignore']});
  return result.status===0;
}
type PrivateFiles={
  ensurePrivateDirectory(path:string):unknown;assertPrivatePath(path:string,options?:{directory?:boolean}):unknown;
  readPrivateFile(path:string,maxBytes:number):Buffer;writePrivateAtomic(path:string,data:Buffer):unknown;
  inspectProcess(pid:number):{state:string;startTime?:string};
};
type TaskOptions={
  /** Continue tasks a restart stopped in their own Codex session (the core runtime turns this on). */
  resumeAfterRestart?:boolean;restartHealthWaitMs?:number;restartHealthPollMs?:number;
  directory:string;files:PrivateFiles;acquireLock:(path:string)=>{close():void};
  health:()=>Promise<boolean>;activeTabs:()=>Promise<number|null>;
  executable:()=>CodexExecutable|undefined;
  antigravityExecutable?:()=>CodexExecutable|undefined;
  catalog:(executable:CodexExecutable)=>unknown|Promise<unknown>;
  port:()=>number;isGitRepo?:(root:string)=>boolean;
  spawn?:typeof spawnContainedWindowsProcess;clock?:()=>number;minuteMs?:number;heartbeatMs?:number;
  recoveryPollMs?:number;recoveryTimeoutMs?:number;taskWaitPollMs?:number;stateWriteGraceMs?:number;exitProbeMs?:number;
  confirmRequired?:()=>boolean;defaultWorker?:()=>CodexTaskWorker;approvalTimeoutMs?:number;approvalPollMs?:number;
  maxConcurrent?:number;
};
const {codexTaskDirectory,readRecord,records}=require('../../launcher/electron/pc-codex-task-files.cjs') as {
  codexTaskDirectory:(runtimeDirectory:string)=>string;
  readRecord:(files:Pick<PrivateFiles,'readPrivateFile'>,folder:string,taskId:string)=>CodexTaskRecord;
  records:(files:PrivateFiles,folder:string)=>CodexTaskRecord[];
};
export function readCodexTaskRecord(files:Pick<PrivateFiles,'readPrivateFile'>,folder:string,taskId:string):CodexTaskRecord{
  if(!UUID.test(taskId))throw new PcOperationError('pc_codex_task_not_found');
  return readRecord(files,folder,taskId);
}
function publicRecord(r:CodexTaskRecord){
  const {taskId,title,state,pid,startedAt,updatedAt,endedAt,subagentsStarted}=r;
  return {taskId,title,worker:r.worker??'codex',state,pid,startedAt,updatedAt,endedAt,subagentsStarted,attempts:r.attempts??0,
    ...(r.activity?{activity:r.activity}:{}),...(r.activityAt!==undefined?{activityAt:r.activityAt}:{})};
}
function validateInput(input:CodexTaskInput,defaultWorker?:CodexTaskWorker){
  if(typeof input.title!=='string'||!input.title.trim()||input.title.length>80||input.title.includes('\0'))throw invalidPcArgument('title','length');
  if(typeof input.prompt!=='string'||!input.prompt.trim()||Buffer.byteLength(input.prompt)>65536||input.prompt.includes('\0'))throw invalidPcArgument('prompt','length');
  const worker:CodexTaskWorker=input.worker??defaultWorker??'codex';
  if(!['codex','antigravity'].includes(worker))throw invalidPcArgument('worker','invalid_value');
  const effort=input.effort??'high',rawMaxSubagents=input.maxSubagents??3,timeoutMinutes=input.timeoutMinutes??60;
  if(!['high','medium','light'].includes(effort))throw invalidPcArgument('effort','invalid_value');
  if(!Number.isInteger(rawMaxSubagents)||rawMaxSubagents<0||rawMaxSubagents>4)throw invalidPcArgument('maxSubagents','range');
  if(!Number.isInteger(timeoutMinutes)||timeoutMinutes<1||timeoutMinutes>240)throw invalidPcArgument('timeoutMinutes','range');
  const maxSubagents=worker==='antigravity'?0:rawMaxSubagents;
  const requiredSubagents=codexTaskRequiredSubagents(input.prompt);
  if(requiredSubagents>maxSubagents)throw invalidPcArgument('prompt','required_subagents_exceeds_max');
  return {worker,effort,maxSubagents,timeoutMinutes,requiredSubagents};
}
export function createCodexTaskManager(options:TaskOptions){
  const {files}=options,clock=options.clock??Date.now,folder=codexTaskDirectory(options.directory);
  // task.lock serializes only the start decision; each task holds its own run.lock while it may run.
  const startLockPath=join(folder,'task.lock'),taskPath=(id:string,name:string)=>join(folder,id,name);
  const runLockPath=(id:string)=>taskPath(id,'run.lock');
  const maxConcurrent=options.maxConcurrent??MAX_CONCURRENT_CODEX_TASKS;
  type Active={record:CodexTaskRecord;log:ReturnType<typeof createPcJobLog>;child?:PcContainedProcess;
    stop?:'cancelled'|'timed_out'|'interrupted';stopError?:string;done:Promise<void>;resolveDone:()=>void;
    stopped:Promise<void>;resolveStopped:()=>void;deadline:number;
    lock:{close():void};heartbeat?:ReturnType<typeof setInterval>;timeout?:ReturnType<typeof setTimeout>;
    unconfirmed?:{pid:number|null;startTime?:string;timer:ReturnType<typeof setInterval>}};
  const active=new Map<string,Active>();
  // A grant revocation bumps the generation; every start begun before it must abort.
  let interruptGeneration=0;const startsInFlight=new Set<Promise<void>>();
  const save=(r:CodexTaskRecord)=>files.writePrivateAtomic(taskPath(r.taskId,'state.json'),Buffer.from(JSON.stringify(r)));
  const read=(id:string)=>readCodexTaskRecord(files,folder,id);
  function withResult<T>(path:string,readResult:(fd:number)=>T){
    if(!existsSync(path))return undefined;
    files.assertPrivatePath(path);
    const fd=openSync(path,'r');
    try{return readResult(fd);}finally{closeSync(fd);}
  }
  function all(){
    files.ensurePrivateDirectory(folder);
    return records(files,folder).sort((a,b)=>b.startedAt-a.startedAt);
  }
  function tryLock(path:string){
    try{return options.acquireLock(path);}
    catch(error){if((error as {code?:string}).code==='pc_resource_busy')return undefined;throw error;}
  }
  /** True while some manager (this one or another MCP instance) owns the task's run lock. */
  function lockHeld(id:string){
    if(active.has(id))return true;
    const held=tryLock(runLockPath(id));
    if(!held)return true;
    held.close();return false;
  }
  const restartPending=new Set<string>();
  function restartResumable(r:CodexTaskRecord){
    return !!r.sessionId&&UUID.test(r.sessionId)&&!!r.projectRoot&&(r.restartResumes??0)<MAX_RESTART_RESUMES
      &&clock()>=r.updatedAt&&clock()-r.updatedAt<RESTART_RESUME_WINDOW_MS;
  }
  function recover(){
    for(const r of all()){
      if(running(r)){
        // Another live manager owns this task; only its owner may repair or finish it.
        if(lockHeld(r.taskId))continue;
        const process=r.pid===null?{state:'dead'}:files.inspectProcess(r.pid);
        if(process.state==='dead'||(process.state==='alive'&&r.pidStartedAt&&process.startTime&&r.pidStartedAt!==process.startTime)){
          if(options.resumeAfterRestart&&restartResumable(r)){restartPending.add(r.taskId);continue;}
          const now=clock();save({...r,state:'interrupted',updatedAt:now,endedAt:now,error:'pc_codex_interrupted'});
        }
      }else if(clock()-r.updatedAt>RETENTION_MS&&!(unconfirmed(r)&&lockHeld(r.taskId))){
        const directory=join(folder,r.taskId);
        files.assertPrivatePath(directory,{directory:true});
        // Only validated task directories under the protected runtime root are pruned.
        rmSync(directory,{recursive:true,force:true});
      }
    }
  }
  /** Continues tasks a restart stopped, in their own session; any it cannot resume end as interrupted. */
  async function resumeAfterRestart(){
    const ids=[...restartPending];restartPending.clear();
    if(!ids.length)return;
    const antigravityIds:string[]=[],codexIds:string[]=[];
    for(const id of ids){
      try{
        const r=read(id);
        if((r.worker??'codex')==='antigravity')antigravityIds.push(id);
        else codexIds.push(id);
      }catch{codexIds.push(id);}
    }
    const resumeOne=async(id:string)=>{
      let held:{close():void}|undefined;
      try{
        const r=read(id);
        if(!running(r)||!restartResumable(r)||active.has(id))return;
        held=tryLock(runLockPath(id));if(!held)return;
        const worker:CodexTaskWorker=r.worker??'codex';
        const interrupt=()=>{const now=clock();save({...read(id),state:'interrupted',updatedAt:now,endedAt:now,error:'pc_codex_interrupted'});};
        const effort=r.effort??'high',maxSubagents=worker==='antigravity'?0:(r.maxSubagents??3);
        let executable:CodexExecutable|undefined;
        let codexOptions:Parameters<typeof buildCodexTaskCommand>[1]|undefined;
        const directory=join(folder,id),resultPath=taskPath(id,'son.md');
        if(worker==='antigravity'){
          executable=(options.antigravityExecutable??resolveAntigravityTaskExecutable)();
          if(!executable){interrupt();return;}
        }else{
          executable=options.executable();
          if(!executable||!await Promise.resolve().then(options.health).catch(()=>false)){interrupt();return;}
          const catalog=filterCodexTaskCatalog(await options.catalog(executable));
          if(!catalog.models.some(row=>row.slug==='chatgpt-web/'+effort)){interrupt();return;}
          codexOptions={projectRoot:r.projectRoot!,directory,port:options.port(),effort,maxSubagents,isGitRepo:(options.isGitRepo??isCodexTaskGitRepo)(r.projectRoot!)};
        }
        files.writePrivateAtomic(taskPath(id,'devam.md'),Buffer.from(RESTART_RESUME+'\n'+statusInstruction(id)+'\n'));
        if(withResult(resultPath,lastResultLine)!=null){
          const previousPath=taskPath(id,'son-onceki.md');
          if(existsSync(previousPath))files.assertPrivatePath(previousPath);
          renameSync(resultPath,previousPath);
        }
        files.writePrivateAtomic(resultPath,Buffer.from(''));
        // The rest of the original time limit, but never less than ten minutes.
        const limit=(r.timeoutMinutes??60)*(options.minuteMs??60000),left=Math.max(10*(options.minuteMs??60000),r.startedAt+limit-clock());
        const record:CodexTaskRecord={...r,worker,state:'queued',pid:null,updatedAt:clock(),endedAt:null,restartResumes:(r.restartResumes??0)+1};
        delete record.error;delete record.pidStartedAt;save(record);
        const runHeld=held;held=undefined;
        void supervise({taskId:id,record,held:runHeld,timeoutMs:left,worker,executable,directory,effort,codexOptions,projectRoot:r.projectRoot!,canResume:()=>true,resumeSession:r.sessionId}).catch(()=>{});
      }catch{
        try{const now=clock();const r=read(id);if(running(r))save({...r,state:'interrupted',updatedAt:now,endedAt:now,error:'pc_codex_interrupted'});}catch{/* Retried by recover(). */}
      }finally{held?.close();}
    };
    for(const id of antigravityIds)await resumeOne(id);
    if(!codexIds.length)return;
    const until=performance.now()+(options.restartHealthWaitMs??RESTART_HEALTH_WAIT_MS);
    while(!await Promise.resolve().then(options.health).catch(()=>false)&&performance.now()<until)await new Promise(r=>setTimeout(r,options.restartHealthPollMs??2000));
    for(const id of codexIds)await resumeOne(id);
  }
  /** Concurrent starts wait briefly for the start decision instead of failing at once. */
  async function startLock(){
    files.ensurePrivateDirectory(folder);
    for(let attempt=0;;attempt++){
      const held=tryLock(startLockPath);
      if(held)return held;
      if(attempt>=50)throw new PcOperationError('pc_codex_busy');
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  }
  /** Tasks that occupy a slot: running, or not yet proven exited (their run lock is still held). */
  // Only a task whose exit could not be observed keeps its run lock after it stops running.
  function unconfirmed(r:CodexTaskRecord){return r.error==='pc_codex_exit_unconfirmed';}
  function occupying(){return all().filter(r=>running(r)||(unconfirmed(r)&&lockHeld(r.taskId)));}
  function assertCapacity(projectRoot:string){
    const busy=occupying();
    if(busy.some(r=>!r.projectRoot||sameProjectRoot(r.projectRoot,projectRoot)))throw new PcOperationError('pc_codex_project_busy');
    if(busy.length>=maxConcurrent)throw new PcOperationError('pc_codex_busy');
  }
  // A second MCP instance must never repair a task currently owned by another instance.
  try{files.ensurePrivateDirectory(folder);const held=tryLock(startLockPath);if(held)try{recover();}finally{held.close();}}catch{/* Retried under the lock on start. */}
  const restartResumed=options.resumeAfterRestart&&restartPending.size?resumeAfterRestart().catch(()=>{}):Promise.resolve();
  function flush(a:Active){
    const snapshot=a.log.snapshot();
    files.writePrivateAtomic(taskPath(a.record.taskId,'log.txt'),Buffer.from(snapshot.lines.length?snapshot.lines.join('\n')+'\n':''));
    a.record.logFirstCursor=snapshot.firstCursor;
    a.record.updatedAt=clock();save(a.record);
  }
  function requestStop(a:Active,state:NonNullable<Active['stop']>,error?:string){
    if(!a.stop){a.stop=state;a.stopError=error;a.resolveStopped();}
    a.child?.terminate();
  }
  function checkStop(a:Active){
    if(a.stop)return a.stop;
    const path=taskPath(a.record.taskId,'cancel.request');
    if(existsSync(path)){
      files.assertPrivatePath(path);requestStop(a,'cancelled');
    }else if(performance.now()>=a.deadline){
      requestStop(a,'timed_out');
    }
    return a.stop;
  }
  async function untilStopOrTimeout<T>(a:Active,ms:number,work?:Promise<T>){
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      return await Promise.race([work??a.stopped,a.stopped,new Promise<void>(resolve=>{timer=setTimeout(resolve,ms);})]);
    }finally{clearTimeout(timer);}
  }
  async function waitForRecovery(a:Active,ready:()=>boolean|Promise<boolean>){
    const deadline=Math.min(a.deadline,performance.now()+(options.recoveryTimeoutMs??RECOVERY_TIMEOUT_MS));
    while(!checkStop(a)&&performance.now()<deadline){
      const nextProbe=performance.now()+(options.recoveryPollMs??RECOVERY_POLL_MS);
      if(await untilStopOrTimeout(a,deadline-performance.now(),Promise.resolve().then(ready)))return true;
      const delay=Math.min(deadline,nextProbe)-performance.now();
      if(a.stop||delay<=0)continue;
      await untilStopOrTimeout(a,delay);
    }
    return false;
  }
  /** Release a task whose native exit observation failed once its root process is proven gone. */
  function releaseIfExited(a:Active){
    const u=a.unconfirmed;if(!u)return false;
    let gone=u.pid===null;
    if(!gone){
      try{
        const p=files.inspectProcess(u.pid!);
        gone=p.state==='dead'||(p.state==='alive'&&!!u.startTime&&!!p.startTime&&u.startTime!==p.startTime);
      }catch{gone=false;}
    }
    if(!gone)return false;
    clearInterval(u.timer);a.unconfirmed=undefined;
    a.lock.close();if(active.get(a.record.taskId)===a)active.delete(a.record.taskId);
    return true;
  }
  function finish(a:Active,state:CodexTaskState,error?:string,exitProven=true){
    clearInterval(a.heartbeat);clearTimeout(a.timeout);
    a.log.end();
    const childPid=a.record.pid,childStartedAt=a.record.pidStartedAt;
    const now=clock(),betweenAttempts=a.record.pid===process.pid;
    // Record why a running task was stopped, so an interruption can be traced afterwards.
    if(!error&&state===a.stop)error=a.stopError;
    a.record={...a.record,state,updatedAt:now,endedAt:now,...(betweenAttempts?{pid:null,pidStartedAt:undefined}:{}),...(error?{error}:{})};
    try{flush(a);}finally{
      // Failed native exit observation must not let a second task start while its process may live.
      // The observer already asked the job object to terminate; once the root process is gone (the
      // proof recover() accepts after a restart) the lock is released. Before 28.11 it never was,
      // and every later start returned pc_codex_busy until the bridge restarted.
      if(exitProven){a.lock.close();if(active.get(a.record.taskId)===a)active.delete(a.record.taskId);}
      else if(!a.unconfirmed){
        const timer=setInterval(()=>{try{releaseIfExited(a);}catch{/* Keep the lock. */}},options.exitProbeMs??5000);
        (timer as {unref?:()=>void}).unref?.();
        a.unconfirmed={pid:betweenAttempts?null:childPid,startTime:childStartedAt,timer};
        try{releaseIfExited(a);}catch{/* Keep the lock. */}
      }
      a.resolveDone();
    }
  }
  type SuperviseContext={taskId:string;record:CodexTaskRecord;held:{close():void};timeoutMs:number;worker:CodexTaskWorker;executable:CodexExecutable;
    directory:string;effort:CodexTaskEffort;codexOptions?:Parameters<typeof buildCodexTaskCommand>[1];projectRoot:string;canResume:()=>boolean;resumeSession?:string};
  async function supervise(c:SuperviseContext):Promise<CodexTaskRecord['state']>{
    const {taskId,record,worker,executable,directory,effort,codexOptions,canResume}=c;let held:{close():void}|undefined=c.held;
    const write=(name:string,data:string)=>files.writePrivateAtomic(taskPath(taskId,name),Buffer.from(data,'utf8'));
    try{
      let exhausted=false,lastError='',connectionResumes=0,completionResumed=false;
      let networkBackoffTrace=false,networkBackoffs=0,networkStopped=false;
      let stderrChunks:Buffer[]=[],stderrBytes=0;
      let streamParser:ReturnType<typeof createAntigravityStreamParser>|undefined;
      let activityDirty=false;
      const log=createPcJobLog((line,source)=>{
        if(worker!=='codex')return;
        if(/\bcollab: SpawnAgent\b/.test(line))a.record.subagentsStarted++;
        if(source!=='stderr')return;
        const session=line.match(/^session id:\s*(\S+)\s*$/i)?.[1];
        if(!a.record.sessionId&&session&&UUID.test(session))a.record.sessionId=session;
        const retry=line.match(/^ERROR: Reconnecting\.\.\. ([1-5])\/5\s*$/i)?.[1];
        if(retry){
          exhausted=retry==='5';networkBackoffs=0;networkBackoffTrace=false;
        }else if(NETWORK_BACKOFF_TRACE.test(line)){
          networkBackoffTrace=true;
        }else if(line==='ERROR: Reconnecting... waiting for network'){
          if(networkBackoffTrace)networkBackoffs++;
          networkBackoffTrace=false;
        }else if(/^ERROR: (?!Reconnecting\.\.\.)/i.test(line)){
          lastError=line;networkBackoffs=0;networkBackoffTrace=false;
        }
      });
      let resolveDone!:()=>void,resolveStopped!:()=>void;
      const timeout=c.timeoutMs;
      const a:Active={record,log,lock:held,done:new Promise<void>(r=>{resolveDone=r;}),resolveDone,
        stopped:new Promise<void>(r=>{resolveStopped=r;}),resolveStopped,deadline:performance.now()+timeout};
      active.set(taskId,a);held=undefined;

      async function onExit(exitCode:number){
        a.child=undefined;
        if(worker==='antigravity')streamParser?.end();
        a.log.end();
        if(checkStop(a)){finish(a,a.stop!);return;}
        const resultPath=taskPath(taskId,'son.md');
        let jsonOk=true;
        if(worker==='antigravity'){
          const rawStderr=Buffer.concat(stderrChunks).toString('utf8');
          const parsed=streamParser?.result();
          jsonOk=Boolean(parsed?.hasResultEvent&&typeof parsed.response==='string');
          if(parsed?.conversationId&&UUID.test(parsed.conversationId)){
            a.record.sessionId=parsed.conversationId;
          }
          if(parsed&&typeof parsed.response==='string'){
            write('son.md',parsed.response);
          }
          const jsonError=parsed?.error??'';
          const jsonFailed=!jsonOk||(typeof parsed?.status==='string'&&['error','failed'].includes(parsed.status.toLowerCase()));
          if((exitCode!==0||jsonFailed)&&ANTIGRAVITY_AUTH_ERROR.test([rawStderr,parsed?.nonJsonText??'',jsonError].join('\n'))){
            finish(a,'failed','pc_antigravity_not_signed_in');return;
          }
          if(exitCode===0&&!jsonOk){
            finish(a,'failed','pc_codex_task_incomplete');return;
          }
        }
        const agentsMet=codexTaskAgentRequirementMet(a.record.requiredSubagents??0,a.record.subagentsStarted);
        if(exitCode===0&&agentsMet&&withResult(resultPath,lastResultLine)===COMPLETE_STATUS){
          finish(a,'completed');return;
        }
        const sessionId=a.record.sessionId;
        const status=withResult(resultPath,lastResultLine);
        const waitLine=exitCode===0&&typeof status==='string'&&status.startsWith(WAIT_STATUS+' - ')&&status.length>WAIT_STATUS.length+3;
        // Waiting on this task's own id is not a wait: give it the single completion retry instead.
        const selfWait=waitLine&&codexTaskWaitsOnItself(status!,taskId);
        const resumeWaiting=waitLine&&!selfWait;
        const connectionLost=worker==='codex'&&(networkStopped||(exitCode!==0&&exhausted&&isConnectionExit(lastError)));
        const exitError=(worker==='antigravity'?'Antigravity':'Codex')+' exit code '+exitCode;
        const error=connectionLost?'pc_codex_connection_lost':selfWait?'pc_codex_self_wait':exitCode===0?(!agentsMet?'pc_codex_required_agents_missing':'pc_codex_task_incomplete'):exitError;
        const resumeConnection=connectionLost&&connectionResumes<MAX_CONNECTION_RESUMES;
        const resumeCompletion=exitCode===0&&jsonOk&&!connectionLost&&!resumeWaiting&&!completionResumed;
        if(!sessionId||(!resumeConnection&&!resumeCompletion&&!resumeWaiting)){finish(a,'failed',error);return;}

        // Between attempts the supervisor owns the live task and its cancellation file.
        setPid(process.pid);
        flush(a);
        if(resumeWaiting){
          // Keep the same task and cancellation/deadline alive without consuming the single repair retry.
          await untilStopOrTimeout(a,Math.min(options.taskWaitPollMs??TASK_WAIT_POLL_MS,Math.max(0,a.deadline-performance.now())));
        }
        if(resumeConnection&&!await waitForRecovery(a,()=>Promise.resolve().then(options.health).catch(()=>false))){
          if(checkStop(a))finish(a,a.stop!);
          else finish(a,'failed',error);
          return;
        }
        if(!await waitForRecovery(a,canResume)){
          if(checkStop(a))finish(a,a.stop!);
          else finish(a,'interrupted','pc_codex_interrupted');
          return;
        }
        if(checkStop(a)){finish(a,a.stop!);return;}
        const instruction=resumeConnection
          ? CONNECTION_RESUME+(completionResumed?'\n'+COMPLETION_RESUME:'')
          : resumeWaiting?waitResume(taskId):selfWait?selfWaitResume(taskId):COMPLETION_RESUME;
        const agentReminder=agentsMet?'':'\nZorunlu alt ajan sayısı: '+a.record.requiredSubagents+'; kayda geçen başlatma: '+a.record.subagentsStarted+'. Eksik alt ajan çalışmasını izin ve sınırlar içinde tamamla; sağlanamıyorsa eksik bildir.';
        write('devam.md',instruction+agentReminder+'\n'+statusInstruction(taskId)+'\n');
        // Preserve the last substantive report if this process produces no result.
        if(withResult(resultPath,lastResultLine)!=null){
          const previousPath=taskPath(taskId,'son-onceki.md');
          if(existsSync(previousPath))files.assertPrivatePath(previousPath);
          renameSync(resultPath,previousPath);
        }
        write('son.md','');
        if(checkStop(a)){finish(a,a.stop!);return;}
        if(resumeConnection)connectionResumes++;
        else if(!resumeWaiting)completionResumed=true;
        launch(sessionId);
      }

      function setPid(pid:number){
        a.record.pid=pid;
        a.record.pidStartedAt=files.inspectProcess(pid).startTime;
      }

      function launch(sessionId?:string){
        const spec=worker==='antigravity'
          ? buildAntigravityTaskCommand(executable,{directory,effort,sessionId})
          : buildCodexTaskCommand(executable,{...codexOptions!,sessionId});
        exhausted=false;lastError='';networkBackoffTrace=false;networkBackoffs=0;networkStopped=false;
        stderrChunks=[];stderrBytes=0;
        streamParser=worker==='antigravity'?createAntigravityStreamParser({
          projectRoot:c.projectRoot,
          onSessionId:id=>{if(!a.record.sessionId&&UUID.test(id))a.record.sessionId=id;},
          onActivity:line=>{
            a.record.activity=line;
            a.record.activityAt=clock();
            activityDirty=true;
            log.stdout.write(Buffer.from(line+'\n','utf8'));
          },
        }):undefined;
        const onStdout=worker==='antigravity'?(chunk:Buffer)=>{
          streamParser!.write(chunk);
        }:log.stdout.write;
        const onStderr=worker==='antigravity'?(chunk:Buffer)=>{
          if(stderrBytes<ANTIGRAVITY_STDERR_BYTES){
            const take=chunk.subarray(0,ANTIGRAVITY_STDERR_BYTES-stderrBytes);
            stderrChunks.push(Buffer.from(take));stderrBytes+=take.length;
          }
          log.stderr.write(chunk);
        }:log.stderr.write;
        let child:PcContainedProcess;
        try{child=(options.spawn??spawnContainedWindowsProcess)(spec,c.projectRoot,onStdout,onStderr);}
        catch{finish(a,'failed','pc_codex_start_failed');return;}
        a.child=child;
        if(sessionId)a.record.attempts=(a.record.attempts??0)+1;
        // Watch exit before state I/O, so an I/O error cannot orphan the contained process.
        void child.exited.then(({exitCode})=>onExit(exitCode),()=>finish(a,a.stop??'failed','pc_codex_exit_unconfirmed',false)).catch(()=>{
          if(active.get(taskId)===a&&!a.child)finish(a,a.stop??'interrupted','pc_codex_interrupted');
        }).catch(()=>{});
        try{a.record.state='running';setPid(child.pid);flush(a);}
        catch(error){
          // A resumed attempt keeps running; the heartbeat retries the state write.
          if(sessionId)return;
          requestStop(a,'interrupted','pc_codex_state_write_failed');throw error;
        }
      }

      a.timeout=setTimeout(()=>{try{requestStop(a,'timed_out');}catch{/* Containment stays held until exit. */}},timeout);
      try{
        if(checkStop(a)){finish(a,a.stop!);return a.record.state;}
        launch(c.resumeSession);
        if(a.record.state!=='running')return a.record.state;
        let lastFlush=clock(),writeFailedSince:number|undefined;
        a.heartbeat=setInterval(()=>{
          try{
            if(worker==='codex'&&!checkStop(a)&&!networkStopped&&networkBackoffs>=2&&a.record.sessionId&&a.child){
              // Codex 0.154 can retry a refused connection indefinitely. Let its first
              // backoff run, then retire the contained process and wait for exit proof.
              networkStopped=true;a.child.terminate();
            }
            if(clock()-lastFlush>=(options.heartbeatMs??5000)||(activityDirty&&clock()-lastFlush>=Math.min(1000,options.heartbeatMs??5000))){flush(a);activityDirty=false;lastFlush=clock();writeFailedSince=undefined;}
          }catch{
            // A briefly locked state file must not end a running task; stop only when writes stay impossible.
            const now=clock();writeFailedSince??=now;
            if(now-writeFailedSince>=(options.stateWriteGraceMs??STATE_WRITE_GRACE_MS))try{requestStop(a,'interrupted','pc_codex_state_write_failed');}catch{/* Keep the lock. */}
          }
        },Math.min(500,options.heartbeatMs??5000));
      }catch(error){requestStop(a,'interrupted');await a.done;throw error;}
      return a.record.state;
    }finally{held?.close();}
  }
  async function start(input:CodexTaskInput,guard:()=>void=()=>{},canResume:()=>boolean=()=>{guard();return true;}){
    const config=validateInput(input,options.defaultWorker?.());
    if(!statSync(input.projectRoot).isDirectory())throw new PcAccessDeniedError();
    for(const a of active.values())if(a.unconfirmed)try{releaseIfExited(a);}catch{/* Still busy. */}
    const generation=interruptGeneration,interrupted=()=>interruptGeneration!==generation;
    let notify!:()=>void;const startDone=new Promise<void>(r=>{notify=r;});startsInFlight.add(startDone);
    let held:{close():void}|undefined,startHeld:{close():void}|undefined;
    try{
      // Fail fast before the slow preflight; the decision is repeated under the start lock.
      assertCapacity(input.projectRoot);
      let executable:CodexExecutable;
      let activeTabs:number|null=null;
      let maxSubagents=0;
      let catalog:{models:JsonObject[]}|undefined;
      if(config.worker==='antigravity'){
        const foundExecutable=(options.antigravityExecutable??resolveAntigravityTaskExecutable)();
        if(!foundExecutable)throw new PcOperationError('pc_antigravity_not_installed');
        executable=foundExecutable;
      }else{
        if(!await options.health())throw new PcOperationError('pc_codex_route_unavailable');
        const foundExecutable=options.executable();if(!foundExecutable)throw new PcOperationError('pc_codex_not_installed');
        executable=foundExecutable;
        activeTabs=await options.activeTabs().catch(()=>null);
        if(config.requiredSubagents>0&&activeTabs===null)throw new PcOperationError('pc_codex_route_unavailable',{reason:'required_subagents_tab_capacity_unknown'});
        maxSubagents=codexTaskTabBudget(config.maxSubagents,activeTabs);
        if(config.requiredSubagents>maxSubagents)throw new PcOperationError('pc_codex_tabs_full',{reason:'required_subagents_unavailable:'+config.requiredSubagents+'/'+maxSubagents});
        catalog=filterCodexTaskCatalog(await options.catalog(executable));
        if(!catalog.models.some(row=>row.slug==='chatgpt-web/'+config.effort))throw new PcOperationError('pc_codex_route_unavailable');
      }
      guard();if(interrupted())throw new PcAccessDeniedError();
      startHeld=await startLock();recover();assertCapacity(input.projectRoot);
      const taskId=randomUUID(),directory=join(folder,taskId),now=clock();
      files.ensurePrivateDirectory(directory);
      held=tryLock(runLockPath(taskId));if(!held)throw new PcOperationError('pc_codex_busy');
      const write=(name:string,data:string)=>files.writePrivateAtomic(join(directory,name),Buffer.from(data,'utf8'));
      const deliveryGate=maxSubagents>0?'\nAlt ajan kullanılıyorsa gerçek terminal sonuçlarını bekle. Terminal durumunun completed olması tek başına teslimin eksiksiz olduğunu kanıtlamaz. İstenen çıktıları ve bağımsız denetimleri doğrula. Eksik teslimi yalnız izin, kapsam ve süre elveriyorsa aynı ajanla tamamlat; belirsiz yan etkili işlemleri tekrarlama, ajan sınırını aşma. Doğrulanamayan teslimi eksik olarak bildir. Kullanıcı dosya yazımını istemediyse dosya oluşturma.':'';
      write('gorev.md',NATIVE2_TASK_HEADING+'\n'+codexTaskAgentInstruction(maxSubagents,config.requiredSubagents)+deliveryGate+'\n'+statusInstruction(taskId)+'\n\n'+input.prompt);
      if(catalog)write('models.json',JSON.stringify(catalog));
      write('log.txt','');write('son.md','');
      const record:CodexTaskRecord={taskId,title:input.title,worker:config.worker,state:'queued',pid:null,startedAt:now,updatedAt:now,endedAt:null,subagentsStarted:0,attempts:0,timeoutMinutes:config.timeoutMinutes,effort:config.effort,maxSubagents,
        ...(config.requiredSubagents>0?{requiredSubagents:config.requiredSubagents}:{}),
        projectRoot:input.projectRoot,...(input.sourceSession?{sourceSession:input.sourceSession}:{})};
      save(record);
      // The record and its run lock now claim the slot; other starts may decide.
      startHeld.close();startHeld=undefined;
      try{
        if(options.confirmRequired?.()){
          const timeout=options.approvalTimeoutMs??120000,deadline=performance.now()+timeout;
          write('approval.request',JSON.stringify({taskId,title:input.title,worker:config.worker,projectRoot:input.projectRoot,maxSubagents,
            timeoutMinutes:config.timeoutMinutes,promptPreview:Array.from(input.prompt).slice(0,600).join(''),expiresAt:clock()+timeout}));
          let approved=false;
          while(!interrupted()&&performance.now()<deadline){
            guard();
            if(existsSync(taskPath(taskId,'cancel.request')))break;
            if(existsSync(taskPath(taskId,'approval.response'))){
              const response=JSON.parse(files.readPrivateFile(taskPath(taskId,'approval.response'),4096).toString('utf8'));
              approved=response.taskId===taskId&&response.approved===true;break;
            }
            await new Promise(resolve=>setTimeout(resolve,Math.min(options.approvalPollMs??500,Math.max(1,deadline-performance.now()))));
          }
          if(!approved||interrupted()||performance.now()>=deadline)throw new PcOperationError('pc_codex_task_denied');
        }
        guard();if(interrupted())throw new PcAccessDeniedError();
        if(config.worker==='codex'&&!await options.health())throw new PcOperationError('pc_codex_route_unavailable');
        guard();if(interrupted())throw new PcAccessDeniedError();
      }catch(error){
        const endedAt=clock();save({...record,state:interrupted()?'interrupted':'failed',updatedAt:endedAt,endedAt,error:error instanceof Error?error.message:'pc_codex_task_denied'});throw error;
      }
      let codexOptions:Parameters<typeof buildCodexTaskCommand>[1]|undefined;
      if(config.worker==='codex'){
        try{
          codexOptions={projectRoot:input.projectRoot,directory,port:options.port(),effort:config.effort,maxSubagents,
            isGitRepo:(options.isGitRepo??isCodexTaskGitRepo)(input.projectRoot)};
        }catch{
          const endedAt=clock();save({...record,state:'failed',updatedAt:endedAt,endedAt,error:'pc_codex_start_failed'});
          return {taskId,state:'failed' as const,worker:config.worker,maxSubagents,activeTabs};
        }
      }
      const runHeld=held;
      held=undefined;
      const state=await supervise({taskId,record,held:runHeld!,timeoutMs:config.timeoutMinutes*(options.minuteMs??60000),worker:config.worker,executable,directory,effort:config.effort,codexOptions,projectRoot:input.projectRoot,canResume});
      return {taskId,state,worker:config.worker,maxSubagents,activeTabs};
    }finally{held?.close();startHeld?.close();startsInFlight.delete(startDone);notify();}
  }
  function get(id:string){
    if(!UUID.test(id))throw new PcOperationError('pc_codex_task_not_found');
    const live=active.get(id);if(live)return live.record;
    try{return read(id);}catch{throw new PcOperationError('pc_codex_task_not_found');}
  }
  function finalMessage(id:string,allowPrevious:boolean){
    function readMessage(fd:number){
      const lastLine=lastResultLine(fd);
      if(lastLine===null)return undefined;
      const reasonPrefix=INCOMPLETE_STATUS+' - ';
      const incompleteReason=lastLine.startsWith(reasonPrefix)
        ? redactPcText(lastLine.slice(reasonPrefix.length).replace(/\\_/g,'_')).trim():'';
      const buffer=Buffer.alloc(FINAL_BYTES+1),n=readSync(fd,buffer,0,buffer.length,0),truncated=n>FINAL_BYTES;
      // StringDecoder omits an incomplete UTF-8 code point at a byte boundary.
      const safe=Buffer.from(redactPcText(new StringDecoder('utf8').write(buffer.subarray(0,Math.min(n,FINAL_BYTES)))));
      return {finalMessage:new StringDecoder('utf8').write(safe.subarray(0,FINAL_BYTES)),finalMessageTruncated:truncated||safe.length>FINAL_BYTES,
        ...(incompleteReason?{incompleteReason}:{})};
    }
    return withResult(taskPath(id,'son.md'),readMessage)??(allowPrevious?withResult(taskPath(id,'son-onceki.md'),readMessage):undefined);
  }
  async function wait(id:string,seconds=45){
    if(!Number.isInteger(seconds)||seconds<1||seconds>50)throw invalidPcArgument('waitSeconds','range');
    const deadline=performance.now()+seconds*1000;
    // Sample after waiting, not before: a completed task may have released its tabs
    // during this call. Reserve a bounded part of the caller's wait for observation.
    const tabBudget=Math.min(5000,seconds*250);
    const pollDeadline=deadline-tabBudget;
    let record=get(id);
    while(running(record)&&performance.now()<pollDeadline){
      const remaining=Math.max(0,pollDeadline-performance.now());
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([new Promise<void>(resolve=>{timer=setTimeout(resolve,Math.min(remaining,1000));}),...(active.has(id)?[active.get(id)!.done]:[])]);}
      finally{clearTimeout(timer);}
      record=get(id);
    }
    const tabDeadline=Math.min(deadline,performance.now()+tabBudget);
    let tabs:number|null=null;
    if((record.worker??'codex')==='codex'){
      for(let attempt=0;attempt<2&&performance.now()<tabDeadline;attempt++){
        let tabTimer:ReturnType<typeof setTimeout>|undefined;
        let observed:number|null=null;
        try{observed=await Promise.race([Promise.resolve().then(()=>options.activeTabs()).catch(()=>null),new Promise<null>(resolve=>{
          tabTimer=setTimeout(()=>resolve(null),Math.max(0,tabDeadline-performance.now()));
        })]);}finally{clearTimeout(tabTimer);}
        const latest=get(id);
        // If the process exited during observation, its prior count is not a terminal snapshot.
        tabs=running(record)&&!running(latest)?null:observed;
        record=latest;
        if(tabs!==null&&Number.isSafeInteger(tabs)&&tabs>=0)break;
        tabs=null;
      }
    }else{
      record=get(id);
    }
    const terminalError=record.state!=='completed'&&!running(record)?{error:record.error??record.state}:{};
    const result=record.state==='completed'||record.state==='failed'?finalMessage(id,record.state==='failed'):undefined;
    if(!running(record)&&record.resultSeenAt===undefined){record={...record,resultSeenAt:clock()};save(record);}
    return {worker:record.worker??'codex',state:record.state,elapsedSeconds:Math.max(0,Math.floor(((record.endedAt??clock())-record.startedAt)/1000)),subagentsStarted:record.subagentsStarted,attempts:record.attempts??0,
      activeTabs:tabs,...terminalError,...result};
  }
  async function cancel(id:string){
    const r=get(id);if(!running(r))return {state:r.state};
    const owned=active.get(id);
    if(owned){requestStop(owned,'cancelled');await owned.done;return {state:owned.record.state};}
    files.writePrivateAtomic(taskPath(id,'cancel.request'),Buffer.from('cancel'));
    // Another MCP instance owns the process. Report cancelled only after its exit proof.
    const deadline=performance.now()+10000;
    while(performance.now()<deadline){const latest=get(id);if(!running(latest))return {state:latest.state};await new Promise(r=>setTimeout(r,250));}
    return {state:get(id).state};
  }
  async function interrupt(){
    interruptGeneration++;await Promise.all([...startsInFlight]);
    await Promise.all([...active.values()].map(a=>{requestStop(a,'interrupted','pc_codex_grant_revoked');return a.done;}));
  }
  return {restartResumed,start,wait,cancel,interrupt,list:()=>all().map(publicRecord).slice(0,20),
    activeCount:()=>all().filter(running).length,
    logs(id:string,cursor:number){
      if(!Number.isSafeInteger(cursor)||cursor<0)throw invalidPcArgument('cursor','range');
      const record=get(id);
      const live=active.get(id);if(live)return live.log.page(cursor);
      const content=files.readPrivateFile(taskPath(id,'log.txt'),LOG_BYTES).toString('utf8');
      const lines=content?content.slice(0,-1).split('\n'):[];
      return pagePcJobLog(lines,record.logFirstCursor??0,cursor);
    }};
}
export type CodexTaskManager=ReturnType<typeof createCodexTaskManager>;
