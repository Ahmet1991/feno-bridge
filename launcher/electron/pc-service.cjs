"use strict";
const fs=require('node:fs'),path=require('node:path'),{execFile}=require('node:child_process'),{promisify}=require('node:util'),{randomUUID}=require('node:crypto');
const execFileAsync=promisify(execFile);
const {pcPolicyForProfile,validatePcSelection,copyPcSelection,PC_ALLOWED_APPLICATIONS,PC_FULL_PERMISSIONS}=require('./pc-profile-policy.cjs');
const {getNativeSecurityContext,createPrivateFileAccess,createWindowsDpapiProtection}=require('./private-acl.cjs');
const {createPcPersistentConsent}=require('./pc-persistent-consent.cjs');
const {createPcConsentController}=require('./pc-consent.cjs');
const {createPcConsentChannel}=require('./pc-consent-channel.cjs');
const {createPcPeerRegistry}=require('./pc-resource-peers.cjs');
const {createPcHeartbeatGuard,transient,errorDetail,safeCode}=require('./pc-heartbeat-guard.cjs');
const {createPcDevRetirementStore}=require('./pc-dev-retirement.cjs');
const {pcRuntimePaths}=require('./pc-runtime-paths.cjs');
const {createChromeBroker}=require('./chrome-broker.cjs');
const {codexTaskDirectory,records:taskRecords,runningRecords,requestCancel,pendingApprovals,respond,tailLogLines}=require('./pc-codex-task-files.cjs');
const {resolveAntigravityExecutable,createAntigravityQuotaTracker}=require('./pc-antigravity.cjs');
const {createAutoResume,conversation,chatProbeCode,projectChatsCode,receiptProbeCode}=require('./auto-resume.cjs');
const deny=()=>new Error('pc_access_denied');
async function listWindowsFixedDrives(){
  if(process.platform!=='win32')throw deny();
  const {stdout:output}=await execFileAsync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3").DeviceID'],{encoding:'utf8',timeout:8000,windowsHide:true});
  return output.split(/\r?\n/).map(value=>value.trim()).filter(value=>/^[A-Z]:$/i.test(value)).map(value=>value.toUpperCase()+'\\');
}
function readPcConfig(configPath){
  const raw=fs.readFileSync(configPath,'utf8');
  if(Buffer.byteLength(raw)>256*1024)throw deny();
  const json=JSON.parse(raw.replace(/^\uFEFF/,''));
  if(!json||typeof json!=='object'||Array.isArray(json)||['pcFullAccess','pcCodexTasks','pcCodexTasksConfirm','pcCodexTasksAutoResume','pcCodexTasksAntigravity'].some(key=>json[key]!==undefined&&typeof json[key]!=='boolean'))throw deny();
  return json;
}
const readFullFlag=configPath=>readPcConfig(configPath).pcFullAccess===true;
function writeTaskFlag(configPath,key,value){
  const config=readPcConfig(configPath);
  if(!['pcCodexTasks','pcCodexTasksConfirm','pcCodexTasksAutoResume','pcCodexTasksAntigravity'].includes(key)||typeof value!=='boolean'||config.purpose==='dev-harness')throw deny();
  config[key]=value;
  const stage=path.join(path.dirname(configPath),'.pc-codex-tasks-'+randomUUID()+'.tmp');
  const bom=fs.readFileSync(configPath,'utf8').startsWith('\uFEFF')?'\uFEFF':'';
  try{fs.writeFileSync(stage,bom+JSON.stringify(config,null,2)+'\n',{encoding:'utf8',flag:'wx',mode:0o600});fs.renameSync(stage,configPath);}
  finally{try{fs.unlinkSync(stage);}catch{}}
}
function writeAllowAllFlags(configPath){
  const config=readPcConfig(configPath);
  if(config.purpose==='dev-harness')throw deny();
  Object.assign(config,{pcFullAccess:true,pcCodexTasks:true,pcCodexTasksAutoResume:true,pcCodexTasksConfirm:false});
  const stage=path.join(path.dirname(configPath),'.pc-allow-all-'+randomUUID()+'.tmp');
  const bom=fs.readFileSync(configPath,'utf8').startsWith('\uFEFF')?'\uFEFF':'';
  try{fs.writeFileSync(stage,bom+JSON.stringify(config,null,2)+'\n',{encoding:'utf8',flag:'wx',mode:0o600});fs.renameSync(stage,configPath);}
  finally{try{fs.unlinkSync(stage);}catch{}}
}
function disableFullFlag(configPath){
  const source=fs.readFileSync(configPath,'utf8'),bom=source.startsWith('\uFEFF')?'\uFEFF':'';
  const config=JSON.parse(source.replace(/^\uFEFF/,''));
  if(!config||config.pcFullAccess!==true)throw deny();
  config.pcFullAccess=false;
  const stage=path.join(path.dirname(configPath),'.pc-full-access-'+randomUUID()+'.tmp');
  try{
    fs.writeFileSync(stage,bom+JSON.stringify(config,null,2)+'\n',{encoding:'utf8',flag:'wx',mode:0o600});
    fs.renameSync(stage,configPath);
  }finally{try{fs.unlinkSync(stage);}catch{}}
}
// The chat may show its task receipt long after the start call, while it keeps working.
// Look for it on every heartbeat at first, then less often for as long as the task runs.
const AUTO_ARM_FAST_MS=90000,AUTO_ARM_SLOW_POLL_MS=15000;
// A task can end before its chat is found (28.11: a tab bootstrap failure ended one in 45 s).
// Keep looking for its chat a while after the end, so the failure still reaches the chat.
const AUTO_ARM_ENDED_WINDOW_MS=10*60000;
// A heavy Chrome took up to 6 s to list tabs (30.11), so the 10 s limit failed whole minutes at a time.
const AUTO_ARM_TABS_TIMEOUT_S=25,AUTO_ARM_PROBE_TIMEOUT_S=10;
// The remembered chat may not be open in Chrome at all (used from the ChatGPT app). Open it in a
// background tab, at most once per task per this interval, so its notice still arrives.
const AUTO_ARM_OPEN_INTERVAL_MS=5*60000;
// A chat started on another device is open in no tab and no chat is remembered for it. Look through the
// newest chats of the recently used projects in one background tab, at most once per task per interval.
const AUTO_ARM_DISCOVER_INTERVAL_MS=3*60000,AUTO_ARM_DISCOVER_CHATS=3;
function createAutoResumeAutoArmer({activeTasks,endedTasks=()=>[],enabled,authorized,resume,command,clock=Date.now,audit=()=>{}}){
  let pending;const reasons=new Map(),probed=new Map(),opened=new Map(),discovered=new Map();
  // Reading the task records starts a helper process; guards ask often (the broker re-checks a pending
  // command twice a second), so a guard reuses the list read at most 2 s ago. Each poll reads afresh.
  let memo={at:-Infinity,list:[]};
  function candidates(fresh=false){
    const t=clock();if(!fresh&&t-memo.at<2000&&t>=memo.at)return memo.list;
    const live=activeTasks(),ids=new Set(live.map(t=>t.taskId));
    const list=[...live,...endedTasks().filter(t=>!ids.has(t.taskId))];memo={at:t,list};return list;
  }
  function report(taskId,reason){if(reasons.get(taskId)===reason)return;reasons.set(taskId,reason);try{audit({action:'auto_resume_auto_arm',outcome:'skipped',reason});}catch{}}
  async function discover(task,guard,known){
    for(const project of resume.recentProjects?.()||[]){
      if(!guard())return null;
      let tabId;
      try{const r=await command('open',{url:'https://chatgpt.com'+project+'/project',timeoutSeconds:AUTO_ARM_TABS_TIMEOUT_S},guard);if(r?.ok===true&&Number.isSafeInteger(r.data?.tabId))tabId=r.data.tabId;}catch{}
      if(tabId===undefined)continue;
      let keep=false;
      try{
        let chats=[];
        // 02.12: the page script failed when it ran in the same second the tab was opened; retry while it loads.
        for(let attempt=0;attempt<4&&!chats.length&&guard();attempt++){
          if(attempt)await new Promise(resolve=>setTimeout(resolve,2000));
          try{const r=await command('js',{tabId,code:projectChatsCode(project,AUTO_ARM_DISCOVER_CHATS),timeoutSeconds:20,maxChars:4000},guard);if(r?.ok===true)chats=JSON.parse(r.data.json);}catch{}
        }
        for(const url of Array.isArray(chats)?chats:[]){
          if(!guard())break;
          let target;try{target=conversation(url);}catch{continue;}
          if(known.some(k=>k.slice(-36)===target.slice(-36)))continue;
          try{if((await command('navigate',{tabId,url:target,timeoutSeconds:20},guard))?.ok!==true)continue;}catch{continue;}
          let info;try{info=JSON.parse((await command('js',{tabId,code:receiptProbeCode(task.taskId),timeoutSeconds:25,maxChars:1000},guard))?.data?.json);}catch{continue;}
          let found;try{found=conversation(info?.url);}catch{continue;}
          if(info?.receipt===true&&found===info.url){keep=true;return {tabId,url:found};}
        }
      }finally{
        // The extension records a new tab as Feno's a moment after opening it; until then closing is refused.
        for(let attempt=0;!keep&&attempt<4;attempt++){
          if(attempt)await new Promise(resolve=>setTimeout(resolve,1500));
          try{if((await command('close',{tabId,timeoutSeconds:10},()=>true))?.ok===true)break;}catch{}
        }
      }
    }
    return null;
  }
  async function poll(){
    if(!enabled()||!authorized())return;
    const tasks=candidates(true);
    for(const id of reasons.keys())if(!tasks.some(t=>t.taskId===id))reasons.delete(id);
    for(const id of probed.keys())if(!tasks.some(t=>t.taskId===id))probed.delete(id);
    for(const id of opened.keys())if(!tasks.some(t=>t.taskId===id))opened.delete(id);
    for(const id of discovered.keys())if(!tasks.some(t=>t.taskId===id))discovered.delete(id);
    for(const task of tasks){
      const now=clock();
      // Concurrent tasks each get their own binding; only this task's own binding stops a new one.
      if(resume.hasBinding(task.taskId))continue;
      if(now-task.startedAt>=AUTO_ARM_FAST_MS&&now-(probed.get(task.taskId)??-Infinity)<AUTO_ARM_SLOW_POLL_MS)continue;
      // Let the existing explicitly granted follow binding select its own next task.
      if(resume.followsSession(task.sourceSession))continue;
      const guard=()=>enabled()&&authorized()&&candidates().some(t=>t.taskId===task.taskId);
      probed.set(task.taskId,now);
      try{
        const tabs=await command('tabs',{timeoutSeconds:AUTO_ARM_TABS_TIMEOUT_S},guard);
        if(!tabs?.ok){report(task.taskId,'chrome_unavailable');continue;}
        const found=[];let unknown=false;
        for(const tab of (tabs.data.windows||[]).flatMap(w=>w.tabs||[]).filter(t=>t.domain==='chatgpt.com'&&!t.sleeping)){
          if(!guard())break;
          let reply;
          try{reply=await command('js',{tabId:tab.tabId,code:chatProbeCode(task.sourceSession?task.taskId:undefined),timeoutSeconds:AUTO_ARM_PROBE_TIMEOUT_S,maxChars:1000},guard);}
          catch{unknown=true;continue;}
          if(!reply?.ok){unknown=true;continue;}
          let info;try{info=JSON.parse(reply.data.json);}catch{unknown=true;continue;}
          if(typeof info?.url!=='string'||typeof info.busy!=='boolean'){unknown=true;continue;}
          // The same chat open in two tabs is one chat, not an ambiguous choice.
          try{if(conversation(info.url)===info.url&&!found.some(t=>t.url===info.url))found.push({tabId:tab.tabId,url:info.url,receipt:info.receipt===true});}catch{}
        }
        if(!guard())continue;
        const remembered=resume.rememberedConversation(task.sourceSession);
        const receipts=found.filter(t=>task.sourceSession&&t.receipt);
        if(remembered&&receipts.some(t=>t.url!==remembered)){report(task.taskId,'chat_evidence_conflict');continue;}
        const candidates=remembered?found.filter(t=>t.url===remembered):receipts;
        // 30.11: Memory Saver had put the remembered chat to sleep, so no task there was ever bound.
        // Wake the sleeping ChatGPT tabs; the next probe can then read them.
        if(remembered&&!candidates.length){
          const sleeping=(tabs.data.windows||[]).flatMap(w=>w.tabs||[]).filter(t=>t.domain==='chatgpt.com'&&t.sleeping).slice(0,4);
          let woke=0;
          for(const tab of sleeping){
            if(!guard())break;
            try{if((await command('keep_awake',{tabId:tab.tabId,timeoutSeconds:10},guard))?.data?.woke===true)woke++;}catch{}
          }
          if(woke){probed.delete(task.taskId);report(task.taskId,'waking_chat');continue;}
          // Every ChatGPT tab was read and none shows the remembered chat: open it in the background.
          if(!unknown&&!sleeping.length&&now-(opened.get(task.taskId)??-Infinity)>=AUTO_ARM_OPEN_INTERVAL_MS&&guard()){
            opened.set(task.taskId,now);
            try{
              if((await command('open',{url:remembered,timeoutSeconds:AUTO_ARM_TABS_TIMEOUT_S},guard))?.ok===true){probed.delete(task.taskId);report(task.taskId,'opening_chat');continue;}
            }catch{}
          }
        }
        if(!remembered&&!candidates.length&&!unknown&&task.sourceSession&&now-(discovered.get(task.taskId)??-Infinity)>=AUTO_ARM_DISCOVER_INTERVAL_MS&&guard()){
          discovered.set(task.taskId,now);
          const hit=await discover(task,guard,found.map(t=>t.url));
          if(hit&&guard()&&!resume.hasBinding(task.taskId)){
            resume.arm({taskId:task.taskId,tabId:hit.tabId,url:hit.url,confirmed:true,followConversation:false,automatic:true,allowEnded:true});
            try{audit({action:'auto_resume_auto_arm',outcome:'armed',stage:'discovered'});}catch{}
            try{await command('keep_awake',{tabId:hit.tabId,timeoutSeconds:10},guard);}catch{}
            continue;
          }
        }
        if(unknown&&!candidates.length){report(task.taskId,'tab_state_unknown');continue;}
        if(candidates.length!==1){report(task.taskId,candidates.length?'ambiguous_chat':remembered?'remembered_chat_unavailable':'no_chat_evidence');continue;}
        if(resume.hasBinding(task.taskId)){report(task.taskId,'binding_exists');continue;}
        if(!guard())continue;
        const {tabId,url}=candidates[0];resume.arm({taskId:task.taskId,tabId,url,confirmed:true,followConversation:false,automatic:true,allowEnded:true});
        try{audit({action:'auto_resume_auto_arm',outcome:'armed'});}catch{}
        // Keep the bound chat from being discarded before the result arrives.
        try{await command('keep_awake',{tabId,timeoutSeconds:10},guard);}catch{}
      }catch{report(task.taskId,'arm_unavailable');}
    }
  }
  return ()=>{if(!pending){pending=poll().catch(()=>{}).finally(()=>{pending=null;});}return pending;};
}
function createPcLauncherService({profile,bunPath,sharedDirectory,clock=Date.now,confirmLocally,confirmRetirementLocally,confirmCodexTaskLocally,audit=()=>{},testPeerEvidence,chromeOptions,
  fullAccessConfigPath=path.join(profile.coreHome,'config.json'),listFixedDriveRoots=listWindowsFixedDrives,
  resolveAntigravity=resolveAntigravityExecutable,execAntigravityUsage}){
  const policy=pcPolicyForProfile(profile),layout=pcRuntimePaths({coreHome:profile.coreHome,profileId:policy.profileId,sharedDirectory});
  let channel,controller,peers,retirementStore,scope,timer,guard,lastAutoStop,started=false,initialized=false,stopped=false,retirementPending=false;
  let heartbeatPending,chromeBroker,chromeReady=false,autoResume,autoArm;
  let taskFiles;
  const taskDirectory=codexTaskDirectory(layout.directory),approvalDialogs=new Map();
  const antigravityQuota=createAntigravityQuotaTracker({resolveExecutable:resolveAntigravity,...(execAntigravityUsage?{execUsage:execAntigravityUsage}:{}),clock});
  let activeAntigravityIds=new Set();
  function taskFlags(){
    if(policy.profileId!=='pc2-normal')return {pcCodexTasks:false,pcCodexTasksConfirm:false,pcCodexTasksAutoResume:false,pcCodexTasksAntigravity:false};
    try{const c=readPcConfig(fullAccessConfigPath);return {pcCodexTasks:c.purpose!=='dev-harness'&&c.pcCodexTasks===true,pcCodexTasksConfirm:c.purpose!=='dev-harness'&&c.pcCodexTasksConfirm===true,pcCodexTasksAutoResume:c.purpose!=='dev-harness'&&c.pcCodexTasksAutoResume!==false,pcCodexTasksAntigravity:c.purpose!=='dev-harness'&&c.pcCodexTasksAntigravity===true};}
    catch{return {pcCodexTasks:false,pcCodexTasksConfirm:false,pcCodexTasksAutoResume:false,pcCodexTasksAntigravity:false};}
  }
  function allowAllSupported(){try{return process.platform==='win32'&&policy.profileId==='pc2-normal'&&readPcConfig(fullAccessConfigPath).purpose!=='dev-harness';}catch{return false;}}
  function activeTasks(){return policy.profileId==='pc2-normal'&&taskFiles?runningRecords(taskFiles,taskDirectory,clock()):[];}
  function endedTasks(){
    if(policy.profileId!=='pc2-normal'||!taskFiles)return [];
    const now=clock();
    return taskRecords(taskFiles,taskDirectory).filter(r=>r.state!=='queued'&&r.state!=='running'&&r.resultSeenAt===undefined&&typeof r.sourceSession==='string'
      &&Number.isSafeInteger(r.endedAt)&&r.endedAt<=now&&now-r.endedAt<AUTO_ARM_ENDED_WINDOW_MS);
  }
  function pollTaskApprovals(){
    if(policy.profileId!=='pc2-normal'||!taskFiles)return;
    const requests=pendingApprovals(taskFiles,taskDirectory,clock());
    for(const [id,abort] of approvalDialogs)if(!requests.some(q=>q.taskId===id))abort.abort();
    for(const q of requests){
      if(approvalDialogs.has(q.taskId))continue;
      if(!taskFlags().pcCodexTasks||!controller.status().enabled||!scope?.permissions.includes('codex.tasks')||typeof confirmCodexTaskLocally!=='function'){
        respond(taskFiles,taskDirectory,q,false,clock());continue;
      }
      const abort=new AbortController();approvalDialogs.set(q.taskId,abort);
      const timer=setTimeout(()=>abort.abort(),Math.max(0,q.expiresAt-clock()));timer.unref?.();
      void Promise.resolve().then(()=>confirmCodexTaskLocally(q,abort.signal)).then(approved=>{
        if(!stopped&&!abort.signal.aborted)respond(taskFiles,taskDirectory,q,approved===true&&taskFlags().pcCodexTasks&&controller.status().enabled&&scope?.permissions.includes('codex.tasks'),clock());
      }).catch(()=>{if(!stopped&&!abort.signal.aborted)try{respond(taskFiles,taskDirectory,q,false,clock());}catch{}})
        .finally(()=>{clearTimeout(timer);approvalDialogs.delete(q.taskId);});
    }
  }
  let lastConfigErrorAt=-Infinity;
  let recoveryFailures=0,nextRecoveryAt=-Infinity;
  const blank=()=>({roots:[],permissions:[],allowedApps:[]});
  function enabledInConfig(){
    if(policy.profileId!=='pc2-normal')return false;
    try{return readFullFlag(fullAccessConfigPath);}catch(error){if(error?.code==='ENOENT')return false;throw error;}
  }
  async function issueFullGrant(){
    const roots=[...new Set((await listFixedDriveRoots()).map(root=>root.toUpperCase()))].sort();
    if(!roots.length||!roots.every(root=>/^[A-Z]:\\$/.test(root)))throw deny();
    const selection={durationMs:null,fullAccess:true,roots,permissions:[...PC_FULL_PERMISSIONS,...(taskFlags().pcCodexTasks?['codex.tasks']:[])],allowedApps:[]};
    validatePcSelection(selection);
    if(!started||stopped||!enabledInConfig())throw deny();
    const grant=await controller.activateFullAccessAsync(selection);
    if(!started||stopped||!enabledInConfig()||!controller.isActiveGrant(grant.id)||selection.permissions.includes('codex.tasks')!==taskFlags().pcCodexTasks){controller.suspend();throw deny();}
    try{await channel.activateAsync(grant);scope=copyPcSelection(selection);audit({action:'full_access_enabled',at:clock()});}catch(error){controller.suspend();scope=undefined;throw error;}
  }
  async function reconcileFullAccess(force=false){
    if(policy.profileId!=='pc2-normal')return;
    // A previous suspended channel write must finish before a new grant is published.
    await guard.flushSuspension();
    let configured=false;
    try{configured=enabledInConfig();}catch(error){
      // A temporary sharing violation must not silently revoke an existing grant.
      if(['EACCES','EPERM','EBUSY','EAGAIN','ETIMEDOUT'].includes(error?.code)){
        if(clock()-lastConfigErrorAt>=10000){lastConfigErrorAt=clock();audit({action:'full_access_config_retry',at:clock(),code:'pc_private_storage_transient'});}
        return;
      }
      // Malformed configuration and other security errors never authorize access.
    }
    if(configured){
      if(force||((!controller.status().enabled||scope?.fullAccess!==true||scope.permissions.includes('codex.tasks')!==taskFlags().pcCodexTasks)&&clock()>=nextRecoveryAt)){
        try{await issueFullGrant();recoveryFailures=0;nextRecoveryAt=-Infinity;}catch(error){
          if(transient(error))nextRecoveryAt=clock()+Math.min(8000,500*2**Math.min(++recoveryFailures,4));
          else{recoveryFailures=0;nextRecoveryAt=-Infinity;}
          audit({action:'full_access_recovery_failed',at:clock(),code:error?.code?safeCode(error):'pc_access_denied',...errorDetail(error,'full_access.recover')});
          if(force)throw error;
        }
      }
    }else if(scope?.fullAccess||channel.hasFullLineage()){
      scope=undefined;try{await controller.revokeAsync();}finally{await channel.revokeAsync();}
      audit({action:'full_access_disabled',at:clock()});
    }
    if(scope&&!scope.fullAccess&&scope.permissions.includes('codex.tasks')&&!taskFlags().pcCodexTasks){
      try{const grant=controller.removeCodexTasks();channel.activate(grant);scope.permissions=grant.permissions;}
      catch(error){scope=undefined;try{controller.revoke();}finally{channel.revoke();}throw error;}
    }
  }
  function heartbeat(force=false){
    if(!started)return Promise.resolve();
    if(heartbeatPending)return heartbeatPending;
    const pulse=(async()=>{
      await reconcileFullAccess(force);
      if(started&&!stopped){
        await guard.heartbeatAsync();pollTaskApprovals();if(autoArm)void autoArm();
        if(policy.profileId==='pc2-normal'){
          const nextAgy=new Set(activeTasks().filter(t=>t.worker==='antigravity').map(t=>t.taskId));
          const agyFinished=[...activeAntigravityIds].some(id=>!nextAgy.has(id));
          activeAntigravityIds=nextAgy;
          if(agyFinished)void antigravityQuota.refresh({force:true});
        }
      }
    })();
    heartbeatPending=pulse;
    void pulse.finally(()=>{if(heartbeatPending===pulse)heartbeatPending=undefined;}).catch(()=>{});
    return pulse;
  }
  const service={
    start(){
      if(initialized)throw deny();initialized=true;
      const context=getNativeSecurityContext({bunPath}),files=createPrivateFileAccess(context.userSid,{bunPath});
      taskFiles=files;
      // Only new, separate security directories are created. Existing insecure ones are rejected.
      if(!fs.existsSync(path.join(profile.coreHome,'runtime')))files.ensurePrivateDirectory(path.join(profile.coreHome,'runtime'));
      files.ensurePrivateDirectory(layout.directory);
      files.ensurePrivateDirectory(path.join(profile.userData,'pc-control'));
      files.ensurePrivateDirectory(path.dirname(policy.persistentStorePath));
      for(const directory of [layout.directory,layout.sharedDirectory,path.dirname(policy.persistentStorePath)]){
        try{if(fs.existsSync(directory))files.cleanupPrivateTemps(directory);}catch{/* maintenance never prevents startup */}
      }
      channel=createPcConsentChannel({directory:layout.directory,profileId:policy.profileId,files,clock});
      const store=createPcPersistentConsent({filePath:policy.persistentStorePath,profileId:policy.profileId,files,
        encryption:createWindowsDpapiProtection(context.userSid,policy.profileId,{bunPath})});
      controller=createPcConsentController({profileId:policy.profileId,clock,confirmLocally,
        audit:event=>{
          if(event.action==='expired'||event.action==='invalid_clock')lastAutoStop={at:event.at,reason:event.action,code:'pc_access_denied'};
          if(event.action!=='full_access_enabled')audit(event);
        },store});
      if(policy.profileId==='pc2-normal')retirementStore=createPcDevRetirementStore({directory:layout.sharedDirectory,files,
        encryption:createWindowsDpapiProtection(context.userSid,'pc2-normal',{bunPath})});
      peers=createPcPeerRegistry({directory:layout.sharedDirectory,files,legacyHomes:layout.legacyHomes,devInstallPaths:layout.devInstallPaths,retirementStore,clock,
        ...(testPeerEvidence?{inspectDevLaunchers:testPeerEvidence.inspectDevLaunchers,devInstallPaths:testPeerEvidence.devInstallPaths||layout.devInstallPaths,
          legacyHomes:{...layout.legacyHomes,'pc2-dev':testPeerEvidence.devHome||layout.legacyHomes['pc2-dev']}}:{}),
      });
      peers.start(policy.profileId);
      guard=createPcHeartbeatGuard({clock,controller,channel,peers,onInactive:()=>{scope=undefined;},preserveInactive:()=>channel.hasFullLineage()&&enabledInConfig(),audit:event=>{
        if(event.action==='auto_suspended')lastAutoStop={at:event.at,reason:event.reason,code:event.code};
        audit(event);
      }});
      const saved=store.restore();
      const fullConfigured=enabledInConfig();
      channel.start({restoreFull:fullConfigured,restorePersistent:!fullConfigured&&!!saved&&!saved.fullAccess});
      if(saved&&!saved.fullAccess&&!enabledInConfig()){
        const appsValid=saved.allowedApps.every(app=>PC_ALLOWED_APPLICATIONS.some(item=>item.id===app));
        const launchValid=!saved.permissions.includes('apps.launch')||saved.allowedApps.some(app=>PC_ALLOWED_APPLICATIONS.some(item=>item.id===app&&item.launchable));
        if(appsValid&&launchValid){let grant=controller.restoreTrustedPersistentSelection(saved);scope=copyPcSelection(saved);
          if(scope.permissions.includes('codex.tasks')&&!taskFlags().pcCodexTasks){grant=controller.removeCodexTasks();scope.permissions=grant.permissions;}
          channel.activate(grant);}
      }
      started=true;
      if(chromeOptions&&policy.profileId==='pc2-normal'){
        chromeBroker=createChromeBroker({...chromeOptions,files,isAuthorized:()=>started&&!stopped&&controller.status().enabled&&scope?.fullAccess===true&&scope.permissions.includes('chrome.user')});
        void chromeBroker.start().then(()=>{
          if(stopped)return;chromeReady=true;
          autoResume=createAutoResume({files,directory:path.join(layout.directory,'auto-resume'),taskDirectory,clock,audit,
            isAuthorized:()=>started&&!stopped&&chromeReady&&controller.status().enabled&&scope?.fullAccess===true&&scope.permissions.includes('chrome.user')&&scope.permissions.includes('codex.tasks')&&taskFlags().pcCodexTasks&&chromeBroker?.status().enabled===true,
            command:(action,args,guard)=>chromeBroker.autoResumeCommand(action,args,guard)});
          autoArm=createAutoResumeAutoArmer({activeTasks,endedTasks,enabled:()=>taskFlags().pcCodexTasks&&taskFlags().pcCodexTasksAutoResume,
            authorized:()=>started&&!stopped&&chromeReady&&controller.status().enabled&&scope?.fullAccess===true&&scope.permissions.includes('chrome.user')&&scope.permissions.includes('codex.tasks')&&chromeBroker?.status().enabled===true,
            resume:autoResume,clock,audit,command:(action,args,guard)=>chromeBroker.autoResumeCommand(action,args,guard)});
          autoResume.start();
        }).catch(()=>{autoResume?.close();autoResume=undefined;chromeBroker?.close();chromeBroker=undefined;chromeReady=false;});
      }
      void heartbeat().catch(error=>audit({action:'heartbeat_error',at:clock(),code:error?.code||'pc_access_denied'}));
      timer=setInterval(()=>{void heartbeat().catch(error=>audit({action:'heartbeat_error',at:clock(),code:error?.code||'pc_access_denied'}));},2000);timer.unref?.();
    },
    status(){
      const state=controller?.status()||{enabled:false};
      const guardState=guard?.status();
      let dev;
      if(started&&guardState?.coordinationReady)try{dev=peers.observe().peers.find(p=>p.profileId==='pc2-dev');}catch{}
      const devMode=dev?.reason==='not-installed'?'not-installed':dev?.reason==='retired'?'retired':dev?.reason==='running'?'running':dev?.verified&&dev.protocol==='pc-host-control-v1'?'compatible':'unverified';
      const antigravityInstalled=policy.profileId==='pc2-normal'&&Boolean(resolveAntigravity());
      if(antigravityInstalled&&started&&!stopped)void antigravityQuota.refresh();
      return {...state,...taskFlags(),profileId:policy.profileId,permissionDetails:policy.permissionDetails,applicationCatalog:PC_ALLOWED_APPLICATIONS,
        antigravityInstalled,antigravityQuota:policy.profileId==='pc2-normal'?antigravityQuota.current():null,
        fullAccess:state.enabled===true&&scope?.fullAccess===true,
        coordinationReady:guardState?.coordinationReady===true,lastAutoStop,
        devMode,devRetired:retirementStore?.read()===true,
        ...(state.enabled&&scope?{roots:[...scope.roots],permissions:[...scope.permissions],allowedApps:[...scope.allowedApps]}:blank()),
        available:started,allowAllSupported:allowAllSupported(),...(chromeOptions?{chrome:chromeBroker?.status()||{enabled:false,connected:false,version:null},chromeAvailable:chromeReady}: {})};
    },
    toggleChrome(enabled){if(!chromeReady||!chromeBroker||policy.profileId!=='pc2-normal')throw deny();return chromeBroker.toggle(enabled);},
    async allowAll(){
      if(!allowAllSupported()||!started||stopped||!chromeReady||!chromeBroker)throw deny();
      if(heartbeatPending)await heartbeatPending;
      if(!started||stopped||!chromeReady||!chromeBroker)throw deny();
      writeAllowAllFlags(fullAccessConfigPath);
      service.toggleChrome(true);
      await heartbeat(true);
      const result=service.status();
      if(!result.fullAccess||!result.chrome?.enabled||!result.permissions.includes('codex.tasks')||!result.permissions.includes('chrome.user'))throw deny();
      return result;
    },
    async setCodexTaskFlag(key,value){
      if(!started||stopped||policy.profileId!=='pc2-normal')throw deny();
      if(heartbeatPending)await heartbeatPending;
      if(!started||stopped)throw deny();
      writeTaskFlag(fullAccessConfigPath,key,value);await heartbeat();return service.status();
    },
    activeCodexTaskCount:()=>activeTasks().length,
    listCodexTasks:()=>activeTasks().map(({taskId,title,worker,startedAt,subagentsStarted,activity,activityAt})=>({
      taskId,title,worker:worker==='antigravity'?'antigravity':'codex',startedAt,subagentsStarted,
      ...(activity?{activity}:{}),...(activityAt!==undefined?{activityAt}:{}),
    })),
    readCodexTaskLogs(id,limit=30){
      if(!started||stopped||policy.profileId!=='pc2-normal'||!taskFiles)throw deny();
      return tailLogLines(taskFiles,taskDirectory,id,limit);
    },
    refreshAntigravityQuota:(opts)=>policy.profileId==='pc2-normal'?antigravityQuota.refresh(opts):Promise.resolve(null),
    stopCodexTask(id){if(!started||stopped||policy.profileId!=='pc2-normal')throw deny();requestCancel(taskFiles,taskDirectory,id,clock());return true;},
    autoResumeStatus(){return autoResume?.status()||null;},
    autoResumeStatusAll(){return autoResume?.statusAll()||[];},
    autoResumeDisable(){autoResume?.disable();return true;},
    async autoResumeResolveChat(taskId){
      const guard=()=>started&&!stopped&&chromeReady&&controller.status().enabled&&scope?.fullAccess===true&&scope.permissions.includes('chrome.user')&&scope.permissions.includes('codex.tasks')&&taskFlags().pcCodexTasks&&activeTasks().some(t=>t.taskId===taskId);
      if(!guard()||!autoResume||!chromeBroker)throw deny();
      const tabs=await chromeBroker.autoResumeCommand('tabs',{timeoutSeconds:10},guard);
      if(!tabs?.ok)throw new Error('auto_resume_chrome_unavailable');
      const found=[];
      for(const tab of (tabs.data.windows||[]).flatMap(w=>w.tabs||[]).filter(t=>t.domain==='chatgpt.com'&&!t.sleeping)){
        const result=await chromeBroker.autoResumeCommand('js',{tabId:tab.tabId,code:'location.href',timeoutSeconds:5,maxChars:1000},guard);
        if(result?.ok){try{const href=JSON.parse(result.data.json),canonical=conversation(href);if(href===canonical)found.push(canonical);}catch{}}
      }
      if(!guard()||found.length!==1)throw new Error('auto_resume_chat_not_unique_or_task_finished');
      return found[0];
    },
    async autoResumeArm({taskId,url,confirmed}){
      if(confirmed!==true||!autoResume||!chromeBroker||!activeTasks().some(t=>t.taskId===taskId))throw deny();
      const canonical=conversation(url);
      const guard=()=>started&&!stopped&&chromeReady&&controller.status().enabled&&scope?.fullAccess===true&&scope.permissions.includes('chrome.user')&&scope.permissions.includes('codex.tasks')&&taskFlags().pcCodexTasks;
      const tabs=await chromeBroker.autoResumeCommand('tabs',{timeoutSeconds:10},guard);
      if(!tabs?.ok)throw new Error('auto_resume_chrome_unavailable');
      const candidates=(tabs.data.windows||[]).flatMap(w=>w.tabs||[]).filter(t=>t.domain==='chatgpt.com'&&!t.sleeping);
      const found=[];
      for(const tab of candidates){
        const result=await chromeBroker.autoResumeCommand('js',{tabId:tab.tabId,code:'location.href === '+JSON.stringify(canonical),timeoutSeconds:5,maxChars:1000},guard);
        if(result?.ok&&result.data?.json==='true')found.push(tab.tabId);
      }
      if(found.length!==1||!guard()||!activeTasks().some(t=>t.taskId===taskId))throw new Error('auto_resume_chat_not_unique_or_task_finished');
      return autoResume.arm({taskId,tabId:found[0],url:canonical,confirmed:true});
    },
    async setDevRetired(retired){
      if(!started||policy.profileId!=='pc2-normal'||typeof retired!=='boolean'||!retirementStore
        ||retirementPending||typeof confirmRetirementLocally!=='function')throw deny();
      retirementPending=true;
      try{
        if(!peers.canRetireDev())throw deny();
        if(await confirmRetirementLocally(retired)!==true)throw deny();
        if(!started||stopped||!peers.canRetireDev())throw deny();
        retirementStore.set(retired);
        return service.status();
      }finally{retirementPending=false;}
    },
    async approve(selection){
      if(!started||scope?.fullAccess||enabledInConfig())throw deny();validatePcSelection(selection);selection=copyPcSelection(selection);
      if(selection.permissions.includes('codex.tasks')&&(!taskFlags().pcCodexTasks||!selection.permissions.includes('jobs')))throw deny();
      if(selection.roots.length!==1||selection.allowedApps.some(app=>!PC_ALLOWED_APPLICATIONS.some(item=>item.id===app))
        ||(selection.allowedApps.length>0&&!selection.permissions.some(p=>['screen.read','desktop.input','apps.launch'].includes(p)))
        ||(selection.permissions.includes('desktop.advanced')&&!selection.permissions.includes('desktop.input'))
        ||(selection.permissions.some(p=>['screen.read','desktop.input','apps.launch'].includes(p))&&!selection.allowedApps.length)
        ||(selection.permissions.includes('apps.launch')&&!selection.allowedApps.some(app=>PC_ALLOWED_APPLICATIONS.some(item=>item.id===app&&item.launchable))))throw deny();
      const root=fs.realpathSync.native(selection.roots[0]);if(!fs.statSync(root).isDirectory())throw deny();selection.roots=[root];validatePcSelection(selection);
      // Replacing scopes retires transport before a dialog or asynchronous activation can run.
      service.revoke();
      const grant=await controller.approve(selection);
      try{
        // A revoke may land after the approval promise resolves but before this continuation.
        if(!started||stopped||!controller.isActiveGrant(grant.id)||(selection.permissions.includes('codex.tasks')&&!taskFlags().pcCodexTasks))throw deny();
        channel.activate(grant);scope=copyPcSelection(selection);return service.status();
      }
      catch{try{controller.revoke();}finally{scope=undefined;channel.revoke();}throw deny();}
    },
    revoke(){
      if(!controller||enabledInConfig())throw deny();scope=undefined;
      try{controller.revoke();}finally{channel.revoke();}
      return service.status();
    },
    disableFullAccess(){
      if(!started||policy.profileId!=='pc2-normal'||!enabledInConfig())throw deny();
      disableFullFlag(fullAccessConfigPath);
      scope=undefined;
      try{controller.revoke();}finally{channel.revoke();}
      audit({action:'full_access_disabled',at:clock()});return service.status();
    },
    heartbeat,
    powerEvent(){guard?.powerEvent();recoveryFailures=0;nextRecoveryAt=-Infinity;},
    assertCanExit(){if(controller?.status().persistentRevocationPending)throw new Error('pc_persistent_revocation_pending');},
    suspend(){
      if(stopped)return;stopped=true;
      antigravityQuota.close();
      if(timer)clearInterval(timer);timer=undefined;scope=undefined;started=false;
      for(const abort of approvalDialogs.values())abort.abort();
      autoResume?.close();autoResume=undefined;
      chromeReady=false;chromeBroker?.close();chromeBroker=undefined;
      controller?.suspend();try{channel?.suspend();}finally{peers?.close();}
    },
  };
  return service;
}
function registerPcIpc({register,getMainWindow,rendererNavigationAllowed,getService,dialog,openChromeExtensionFolder,openChromeExtensions}){
  const trusted=event=>{
    const win=getMainWindow();
    if(!win||win.isDestroyed()||event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame
      ||!event.senderFrame||!rendererNavigationAllowed(event.senderFrame.url))throw deny();return win;
  };
  register('launcher:pc-status',event=>{trusted(event);return getService()?.status()||{enabled:false,available:false,roots:[],permissions:[],allowedApps:[]};});
  register('launcher:pc-codex-task-flag',(event,key,value)=>{trusted(event);const service=getService();if(!service)throw deny();return service.setCodexTaskFlag(key,value);});
  register('launcher:pc-codex-tasks',event=>{trusted(event);return getService()?.listCodexTasks()||[];});
  register('launcher:pc-codex-task-logs',(event,id)=>{trusted(event);const service=getService();if(!service||typeof id!=='string')throw deny();return service.readCodexTaskLogs(id);});
  register('launcher:pc-codex-task-stop',(event,id)=>{trusted(event);const service=getService();if(!service||typeof id!=='string')throw deny();return service.stopCodexTask(id);});
  register('launcher:pc-auto-resume-status',event=>{trusted(event);return getService()?.autoResumeStatus()||null;});
  register('launcher:pc-auto-resume-disable',event=>{trusted(event);return getService()?.autoResumeDisable()||false;});
  register('launcher:pc-auto-resume-arm',async(event,taskId,url)=>{
    const win=trusted(event),service=getService();if(!service||typeof taskId!=='string'||typeof url!=='string')throw deny();
    const canonical=url.trim()?conversation(url.trim()):await service.autoResumeResolveChat(taskId);
    trusted(event);if(getService()!==service)throw deny();
    const detail='Görev: '+taskId+'\nSohbet: '+canonical+'\nBu görev için tek bildirim gönderilir.';
    const answer=await dialog.showMessageBox(win,{type:'question',title:'Feno Auto Resume',message:'Feno bu ChatGPT sohbetine otomatik sonuç bildirimi göndersin mi?',
      detail,buttons:['İptal','İzin ver'],defaultId:0,cancelId:0});
    if(answer.response!==1)throw deny();trusted(event);if(getService()!==service)throw deny();
    return service.autoResumeArm({taskId,url:canonical,confirmed:true});
  });
  register('launcher:pc-pick-root',async event=>{const win=trusted(event);if(process.platform!=='win32')throw deny();const r=await dialog.showOpenDialog(win,{title:'PC denetimi için proje seç',properties:['openDirectory']});return r.canceled?null:r.filePaths[0]||null;});
  register('launcher:pc-approve',async(event,selection)=>{trusted(event);const service=getService();if(!service)throw deny();return service.approve(selection);});
  register('launcher:pc-revoke',event=>{trusted(event);const service=getService();if(!service)throw deny();return service.revoke();});
  register('launcher:pc-disable-full',event=>{trusted(event);const service=getService();if(!service)throw deny();return service.disableFullAccess();});
  register('launcher:pc-allow-all',async event=>{
    const win=trusted(event),service=getService();
    if(!service||!service.status().allowAllSupported||!service.status().chromeAvailable)throw deny();
    const answer=await dialog.showMessageBox(win,{type:'question',title:'Feno PC izinleri',message:'Feno her şeye izin versin mi?',
      detail:'Tam yetki (tüm yerel sabit sürücüler ve uygulamalar, süresiz), Chrome erişimi, sohbetten Codex görevi (her görevde sormadan) ve otomatik sonuç bildirimi açılacaktır.',
      buttons:['İptal','Evet, her şeye izin ver'],defaultId:0,cancelId:0});
    trusted(event);if(getService()!==service)throw deny();
    if(answer.response!==1)return service.status();
    return service.allowAll();
  });
  register('launcher:pc-retire-dev',(event,retired)=>{trusted(event);const service=getService();if(!service)throw deny();return service.setDevRetired(retired);});
  register('launcher:pc-chrome-toggle',(event,enabled)=>{trusted(event);const service=getService();if(!service||typeof enabled!=='boolean')throw deny();return service.toggleChrome(enabled);});
  register('launcher:pc-chrome-folder',event=>{trusted(event);if(getService()?.status()?.profileId!=='pc2-normal'||!openChromeExtensionFolder)throw deny();return openChromeExtensionFolder();});
  register('launcher:pc-chrome-extensions',event=>{trusted(event);if(getService()?.status()?.profileId!=='pc2-normal'||!openChromeExtensions)throw deny();return openChromeExtensions();});
}
module.exports={createPcLauncherService,registerPcIpc,createAutoResumeAutoArmer};
