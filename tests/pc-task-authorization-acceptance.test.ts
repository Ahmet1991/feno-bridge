import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PcAuthorizer } from '../src/pc-control/authorization';
import { createCodexTaskManager } from '../src/pc-control/codex-tasks';
import { createPcPolicySync } from '../src/pc-control/consent-sync';
import { createLocalPcHost } from '../src/pc-control/mcp-tools';

const {createPcConsentChannel}=require('../launcher/electron/pc-consent-channel.cjs');
const windowsTest=process.platform==='win32'?test:test.skip;
const sessionId='01a20ec4-0ad8-7ff3-add4-5e41592956fa';

async function fixture(){
  const directory=mkdtempSync(join(tmpdir(),'feno-authorization-acceptance-'));
  let now=1000,readFailure=false,writeFailure=false,stateWriteFailure=false,readCode='pc_private_storage_transient',launches=0,terminations=0,originalFile='',resultFile='',resumeFile='';
  let resumeArgs:readonly string[]=[];
  let emitOutput=(_bytes:Buffer)=>{},emitError=(_bytes:Buffer)=>{},exit=(_code:number)=>{},revocation:Promise<void>|undefined;
  const storageError=(code='pc_private_storage_transient')=>Object.assign(Error('fixture storage temporarily unavailable'),{code});
  const files={
    ensurePrivateDirectory:(p:string)=>mkdirSync(p,{recursive:true}),assertPrivatePath:()=>{},
    readPrivateFile:(p:string,max:number)=>{
      if(readFailure&&basename(p)==='pc-consent-state.json')throw storageError(readCode);
      const bytes=readFileSync(p);if(bytes.length>max)throw Error('fixture overflow');return bytes;
    },
    writePrivateAtomic:(p:string,bytes:Buffer)=>{
      if(writeFailure&&basename(p)==='pc-consent-state.json'||stateWriteFailure&&basename(p)==='state.json')throw storageError();
      writeFileSync(p,bytes);
    },
    inspectProcess:()=>({state:'alive' as const,startTime:'fixture'}),
  };
  const authorizer=new PcAuthorizer({profileId:'pc2-normal',clock:()=>now});
  const manager=createCodexTaskManager({directory,files,acquireLock:()=>({close(){}}),health:async()=>true,
    activeTabs:async()=>0,executable:()=>({command:'fixture.exe'}),catalog:()=>({models:[{slug:'chatgpt-web/high'}]}),
    port:()=>17841,isGitRepo:()=>true,minuteMs:1000,heartbeatMs:20,taskWaitPollMs:15,recoveryPollMs:5,stateWriteGraceMs:200,
    spawn:(spec,_cwd,stdout,stderr)=>{
      launches++;emitOutput=stdout;emitError=stderr;
      resultFile=join(dirname(spec.stdinFile!),'son.md');
      if(launches===1)originalFile=spec.stdinFile!;
      else{resumeFile=spec.stdinFile!;resumeArgs=spec.args;}
      const exited=new Promise<{exitCode:number}>(resolve=>{exit=exitCode=>resolve({exitCode});});
      // A stopped process releases the fixture's state file lock.
      return {pid:1234,exited,terminate(){terminations++;stateWriteFailure=false;exit(1);}};
    }});
  const host=createLocalPcHost(authorizer,{codexTasks:manager,auditCommand:()=>{},acquireLease:async()=>{throw Error('unexpected lease');}});
  const channel=createPcConsentChannel({directory,profileId:'pc2-normal',files,clock:()=>now});
  const sync=createPcPolicySync({directory,authorizer,files,clock:()=>now,
    onTransportLost:()=>host.suspendTransport!(),onRevoked:()=>{revocation=host.revokeActiveJobs();return revocation;}});
  channel.start();
  channel.activate({profileId:'pc2-normal',id:'fixture-grant-1',expiresAt:null,roots:[directory],permissions:['jobs','codex.tasks'],allowedApps:[]});
  sync.refresh();
  const task=await host.codexTasks!.start({projectRoot:directory,title:'acceptance',prompt:'fixture',timeoutMinutes:3});
  return {manager,task,authorizer,
    launches:()=>launches,terminations:()=>terminations,
    waitForAgents(){
      emitOutput(Buffer.from('collab: SpawnAgent\ncollab: Wait\n'));
      emitError(Buffer.from(`session id: ${sessionId}\n`));
      writeFileSync(resultFile,'FENO_DURUM: BEKLE - fixture agents running\n');exit(0);
    },
    failHeartbeat(){
      writeFailure=true;expect(()=>channel.heartbeat()).toThrow('fixture storage temporarily unavailable');writeFailure=false;
      readFailure=true;sync.refresh();expect(authorizer.status().enabled).toBe(false);
    },
    failRead(){readCode='pc_private_storage';readFailure=true;sync.refresh();expect(authorizer.status().enabled).toBe(false);},
    restoreRead(){readFailure=false;readCode='pc_private_storage_transient';sync.refresh();},
    advance(ms:number){now+=ms;sync.refresh();},
    lockState(locked:boolean){stateWriteFailure=locked;},
    revocation:()=>revocation,
    renewHeartbeat(){now+=15001;readFailure=false;channel.heartbeat();sync.refresh();return authorizer.assert('codex.tasks');},
    async revoke(){readFailure=false;channel.revoke();sync.refresh();await revocation;},
    async complete(){
      const deadline=performance.now()+800;
      while(launches===1&&performance.now()<deadline)await Bun.sleep(10);
      expect(launches).toBe(2);expect(dirname(resumeFile)).toBe(dirname(originalFile));
      expect(resumeArgs).toContain('resume');expect(resumeArgs).toContain(sessionId);
      writeFileSync(resultFile,'FENO_DURUM: TAMAM\n');exit(0);
      return manager.wait(task.taskId,1);
    },
    async close(){await manager.interrupt();rmSync(directory,{recursive:true,force:true});},
  };
}

windowsTest('a failed heartbeat leaves a waiting task running and the renewed grant resumes the same task',async()=>{
  const f=await fixture();try{
    const original=f.authorizer.assert('codex.tasks');
    f.failHeartbeat();f.waitForAgents();await Bun.sleep(80);
    expect(f.manager.list()[0]).toMatchObject({state:'running',attempts:0,subagentsStarted:1});
    const renewed=f.renewHeartbeat();expect(renewed.id).not.toBe(original.id);expect(renewed.lineageId).toBe(original.lineageId);
    expect(await f.complete()).toMatchObject({state:'completed',attempts:1});
  }finally{await f.close();}
});

windowsTest('an explicit revocation stops a running Codex child and prevents further launches',async()=>{
  const f=await fixture();try{
    await f.revoke();expect(f.terminations()).toBe(1);expect(f.launches()).toBe(1);
    expect(f.manager.list()[0]).toMatchObject({state:'interrupted',attempts:0});
  }finally{await f.close();}
});

windowsTest('revocation ends a waiting task before the grant can be used again',async()=>{
  const f=await fixture();try{
    f.failHeartbeat();f.waitForAgents();await Bun.sleep(80);
    expect(f.manager.list()[0]).toMatchObject({state:'running',attempts:0});
    await f.revoke();expect(f.launches()).toBe(1);
    expect(f.manager.list()[0]).toMatchObject({state:'interrupted',attempts:0});
  }finally{await f.close();}
});

windowsTest('an unreadable consent snapshot holds a running task and the next good read resumes it',async()=>{
  const f=await fixture();try{
    const original=f.authorizer.assert('codex.tasks');
    f.failRead();f.advance(1000);await Bun.sleep(40);
    expect(f.terminations()).toBe(0);expect(f.manager.list()[0]).toMatchObject({state:'running'});
    f.restoreRead();expect(f.authorizer.assert('codex.tasks').id).toBe(original.id);
    await Bun.sleep(40);expect(f.terminations()).toBe(0);expect(f.manager.list()[0]).toMatchObject({state:'running'});
  }finally{await f.close();}
});

windowsTest('a consent snapshot unreadable past the heartbeat limit ends the task as revoked',async()=>{
  const f=await fixture();try{
    f.failRead();f.advance(15001);await f.revocation();
    expect(f.terminations()).toBe(1);
    expect(await f.manager.wait(f.task.taskId,1)).toMatchObject({state:'interrupted',error:'pc_codex_grant_revoked'});
  }finally{await f.close();}
});

windowsTest('a briefly locked task state file does not stop a running task',async()=>{
  const f=await fixture();try{
    f.lockState(true);await Bun.sleep(100);f.lockState(false);await Bun.sleep(60);
    expect(f.terminations()).toBe(0);expect(f.manager.list()[0]).toMatchObject({state:'running'});
  }finally{await f.close();}
});

windowsTest('a task state file that stays locked ends the task with a recorded reason',async()=>{
  const f=await fixture();try{
    f.lockState(true);const deadline=performance.now()+1500;
    while(f.terminations()===0&&performance.now()<deadline)await Bun.sleep(10);
    await Bun.sleep(30);
    expect(f.terminations()).toBe(1);
    expect(await f.manager.wait(f.task.taskId,1)).toMatchObject({state:'interrupted',error:'pc_codex_state_write_failed'});
  }finally{await f.close();}
});
