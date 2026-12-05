import {getConfigDir,loadConfig} from '../config';
import {createCodexTaskManager,readBundledCodexTaskCatalog,resolveAntigravityTaskExecutable,resolveCodexTaskExecutable} from './codex-tasks';
import {augmentNativeModelCatalog} from '../model-catalog';
import {readCodexModelContextOverride} from '../codex-integration';
import {readLauncherBrowserHostDescriptor} from '../launcher-browser-host';

/** The task manager the MCP runtime and the local `pc-task` command share, so both obey the same settings and files. */
export function buildRuntimeCodexTaskManager(input:{directory:string;files:any;userSid:string;resumeAfterRestart:boolean}){
  const {directory,files,userSid,resumeAfterRestart}=input;
  return createCodexTaskManager({
    directory,files,resumeAfterRestart,
    acquireLock:target=>require('../../launcher/electron/private-acl-native.cjs').acquireExclusivePrivateFile(target,userSid),
    health:async()=>{
      try{const config=loadConfig();
        const response=await fetch('http://127.0.0.1:'+config.port+'/healthz',{signal:AbortSignal.timeout(2000)});
        const body=await response.json() as {accepting_turns?:boolean};
        return response.ok&&body.accepting_turns===true;
      }catch{return false;}
    },
    activeTabs:async()=>{
      try{
        const config=loadConfig();if(!config.browserHostDescriptorPath)return null;
        const descriptor=readLauncherBrowserHostDescriptor(config.browserHostDescriptorPath);
        if(descriptor.profile!=='production')return null;
        const response=await fetch(descriptor.control.endpoint+'/v1/session/tab-count',{
          method:'POST',headers:{authorization:'Bearer '+descriptor.control.token,'content-type':'application/json'},
          body:'{}',signal:AbortSignal.timeout(1000)});
        const body=await response.json() as {activeTabs?:number};
        return response.ok&&Number.isSafeInteger(body.activeTabs)&&body.activeTabs!>=0?body.activeTabs!:null;
      }catch{return null;}
    },
    executable:resolveCodexTaskExecutable,
    antigravityExecutable:resolveAntigravityTaskExecutable,
    // Use the same augmentation as /v1/models and the offline source used by
    // smoke-codex-catalog. Pin V1 to make the depth limit effective.
    catalog:executable=>augmentNativeModelCatalog(readBundledCodexTaskCatalog(executable),
      {...loadConfig(),subagentProtocol:'compatibility-v1'},readCodexModelContextOverride()),
    port:()=>loadConfig().port,
    confirmRequired:()=>loadConfig().pcCodexTasksConfirm===true,
    defaultWorker:()=>loadConfig().pcCodexTasksAntigravity===true?'antigravity':'codex',
  });
}

/** A task manager for a local process outside the MCP runtime; restart resumes stay with the runtime. */
export function createLocalCodexTaskManager(){
  if(process.platform!=='win32')throw new Error('pc-task yalnız Windows üzerinde çalışır');
  const config=loadConfig();
  if(config.purpose==='dev-harness')throw new Error('pc-task yalnız normal Feno profilinde çalışır');
  const layout=require('../../launcher/electron/pc-runtime-paths.cjs').pcRuntimePaths({coreHome:getConfigDir(),profileId:'pc2-normal'}) as {directory:string};
  const storage=require('../../launcher/electron/private-acl.cjs'),context=storage.getNativeSecurityContext();
  const files=storage.createPrivateFileAccess(context.userSid);
  return buildRuntimeCodexTaskManager({directory:layout.directory,files,userSid:context.userSid,resumeAfterRestart:false});
}
