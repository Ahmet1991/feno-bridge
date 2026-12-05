import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {ANTIGRAVITY_ACTIVITY_MAX_CHARS,buildAntigravityTaskCommand,buildCodexTaskCommand,codexTaskTabBudget,codexTaskWaitsOnItself,createAntigravityStreamParser,createCodexTaskManager,filterCodexTaskCatalog,resolveAntigravityTaskExecutable,sanitizeAntigravityActivity} from '../src/pc-control/codex-tasks';
import {PcAuthorizer} from '../src/pc-control/authorization';
import {PC_FULL_PERMISSIONS} from '../src/pc-control/types';
import type {PcCommandSpec} from '../src/pc-control/jobs';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {registerPcTools,type PcHost} from '../src/pc-control/mcp-tools';
import {spawnContainedWindowsProcess} from '../src/pc-control/job-native';

const catalog={models:[{slug:'gpt-6'},{slug:'chatgpt-web/high'},{slug:'chatgpt-web/medium'},{slug:'chatgpt-web/light'}]};
test('task command pins web catalog, provider, depth and agent limit; no approval or sandbox overrides',()=>{
  const root=join('D:/','project'),directory=join(root,'task');
  const base={projectRoot:root,directory,port:17841,effort:'light' as const,maxSubagents:3,isGitRepo:false};
  const spec=buildCodexTaskCommand({command:'codex.exe'},base);
  expect(spec.args).toEqual(['exec','-m','chatgpt-web/light','-c','model_reasoning_effort=low','-c','model_provider="feno_native2"',
    '-c','model_providers.feno_native2.name="Feno Native2 HTTP"','-c','model_providers.feno_native2.base_url="http://127.0.0.1:17841/v1"',
    '-c','model_providers.feno_native2.wire_api="responses"','-c','model_providers.feno_native2.supports_websockets=false',
    '-c','model_providers.feno_native2.requires_openai_auth=true','-c','model_catalog_json='+JSON.stringify(join(directory,'models.json')),
    '-c','features.multi_agent_v2=false','-c','features.multi_agent=true','-c','agents.max_threads=3','-c','agents.max_depth=1',
    '--skip-git-repo-check','-C',root,'-o',join(directory,'son.md'),'-']);
  expect(spec.stdinFile).toBe(join(directory,'gorev.md'));
  const zero=buildCodexTaskCommand({command:'node.exe',prefixArgs:['codex.js']},{...base,maxSubagents:0,isGitRepo:true});
  expect(zero.args).toContain('features.multi_agent=false');expect(zero.args).not.toContain('--skip-git-repo-check');
  expect(zero.args.join(' ')).not.toMatch(/sandbox|approval|agents.max_threads/);
});
test('catalog filter and tab budget exclude paid models and reserve a root tab',()=>{
  expect(filterCodexTaskCatalog(catalog).models.map(r=>r.slug)).toEqual(['chatgpt-web/high','chatgpt-web/medium','chatgpt-web/light']);
  expect(()=>filterCodexTaskCatalog({models:[{slug:'gpt-6'}]})).toThrow();
  expect([null,0,1,2,3,4].map(n=>codexTaskTabBudget(3,n))).toEqual([3,3,3,2,1,0]);
  expect(()=>codexTaskTabBudget(3,5)).toThrow('pc_codex_tabs_full');
});
test('full access excludes task permission; explicit extra remains valid',()=>{
  expect(PC_FULL_PERMISSIONS).not.toContain('codex.tasks');
  for(const extra of [false,true]){
    const auth=new PcAuthorizer({profileId:'pc2-normal'});
    auth.setGrantFromLocalApproval({id:'task-test',profileId:'pc2-normal',fullAccess:true,expiresAt:null,roots:['D:\\'],allowedApps:[],
      permissions:extra?[...PC_FULL_PERMISSIONS,'codex.tasks']:[...PC_FULL_PERMISSIONS]});
    if(extra)expect(auth.assert('codex.tasks')).toBeDefined();else expect(()=>auth.assert('codex.tasks')).toThrow('pc_access_denied');
  }
});
function fixture(options:Partial<Parameters<typeof createCodexTaskManager>[0]>={}){
  const directory=mkdtempSync(join(tmpdir(),'codex-task-test-'));
  const locks=new Set<string>();let alive=false,health=true,installed=true,tabs:number|null=2,now=Date.now(),stopCount=0;
  let complete:(r:{exitCode:number})=>void=()=>{},spec:PcCommandSpec|undefined;
  const launches:{spec:PcCommandSpec;cwd:string}[]=[];
  let output:(bytes:Buffer)=>void=()=>{},errorOutput:(bytes:Buffer)=>void=()=>{};
  const files={
    ensurePrivateDirectory:(p:string)=>mkdirSync(p,{recursive:true}),
    assertPrivatePath:(_p:string)=>{},
    readPrivateFile:(p:string,max:number)=>{const b=readFileSync(p);if(b.length>max)throw Error('large');return b;},
    writePrivateAtomic:(p:string,b:Buffer)=>writeFileSync(p,b),
    inspectProcess:(pid:number)=>({state:pid===process.pid||alive?'alive':'dead',startTime:'fixture'}),
  };
  const make=()=>createCodexTaskManager({directory,files,acquireLock:(path:string)=>{
    if(locks.has(path))throw Object.assign(Error('busy'),{code:'pc_resource_busy'});locks.add(path);return {close(){locks.delete(path);}};
  },health:async()=>health,activeTabs:async()=>tabs,executable:()=>installed?{command:'fixture.exe'}:undefined,
  antigravityExecutable:()=>installed?{command:'agy.exe'}:undefined,
  catalog:()=>catalog,port:()=>17841,isGitRepo:()=>true,clock:()=>now,minuteMs:50,heartbeatMs:10,
  spawn:(s,cwd,stdout,stderr)=>{spec=s;launches.push({spec:s,cwd});output=stdout;errorOutput=stderr;alive=true;
    let resolveLaunch!:(r:{exitCode:number})=>void;
    const exited=new Promise<{exitCode:number}>(resolve=>{resolveLaunch=r=>{alive=false;resolve(r);};complete=resolveLaunch;});
    return {pid:1234,exited,terminate(){stopCount++;resolveLaunch({exitCode:1});}};},...options});
  const manager=make(),input={projectRoot:directory,title:'fixture',prompt:'private prompt'};
  return {directory,files,make,manager,input,setHealth:(v:boolean)=>health=v,setInstalled:(v:boolean)=>installed=v,setTabs:(v:number|null)=>tabs=v,
    tick:()=>{now+=1000;},complete:(code=0)=>complete({exitCode:code}),write:(s:string)=>output(Buffer.from(s)),
    writeError:(s:string)=>errorOutput(Buffer.from(s)),launches,
    succeed(){writeFileSync(join(dirname(spec!.stdinFile!),'son.md'),'FENO_DURUM: TAMAM\n');complete({exitCode:0});},
    get spec(){return spec!;},get stopCount(){return stopCount;},cleanup:async()=>{await manager.interrupt();rmSync(directory,{recursive:true,force:true});}};
}
const sessionId='01a20ec4-0ad8-7ff3-add4-5e41592956fa';
const connectionError='ERROR: Reconnecting... 5/5\nERROR: stream disconnected before completion: connection refused (os error 10061)';
const socketReset='ERROR: Reconnecting... 5/5\nERROR: stream disconnected before completion: Transport error: network error: error decoding response body';
const waitingForNetwork=(delay:string)=>
  '2026-11-27T07:39:50.085551Z  WARN codex_core::responses_retry: stream connection failed; waiting to retry turn_id='+sessionId+
  ' error=Connection failed: error sending request retry_delay='+delay+'\nERROR: Reconnecting... waiting for network\n';

async function until(check:()=>boolean){
  const end=performance.now()+500;
  while(!check()&&performance.now()<end)await Bun.sleep(5);
  expect(check()).toBe(true);
}

test('required agents must fit a verified browser tab budget before the task spawns',async()=>{
  const f=fixture();
  const input={...f.input,prompt:'FENO_REQUIRED_SUBAGENTS: 2\nIndependent checks'};
  try{
    f.setTabs(3);
    await expect(f.manager.start(input)).rejects.toThrow('pc_codex_tabs_full');
    f.setTabs(null);
    await expect(f.manager.start(input)).rejects.toThrow('pc_codex_route_unavailable');
    expect(f.launches).toHaveLength(0);
  }finally{await f.cleanup();}
});

test('a successful exit cannot complete the task until its required agents have started',async()=>{
  const f=fixture();
  const input={...f.input,prompt:'FENO_REQUIRED_SUBAGENTS: 2\nIndependent checks'};
  try{
    const incomplete=await f.manager.start(input);
    f.write('collab: SpawnAgent\n');
    f.succeed();
    expect(await f.manager.wait(incomplete.taskId,1)).toMatchObject({state:'failed',subagentsStarted:1,error:'pc_codex_required_agents_missing'});

    const complete=await f.manager.start(input);
    f.write('collab: SpawnAgent\ncollab: SpawnAgent\n');
    f.succeed();
    expect(await f.manager.wait(complete.taskId,1)).toMatchObject({state:'completed',subagentsStarted:2});
  }finally{await f.cleanup();}
});

test('a transient exit resumes the same session and retains task ownership and pinned route',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input),dir=dirname(f.spec.stdinFile!);
    const first=f.spec;
    expect(readFileSync(first.stdinFile!,'utf8')).toContain('FENO_DURUM: EKSIK');
    f.writeError('session id: '+sessionId.slice(0,20));
    f.writeError(sessionId.slice(20)+'\n');
    f.tick();
    await until(()=>JSON.parse(readFileSync(join(dir,'state.json'),'utf8')).sessionId===sessionId);
    f.writeError(socketReset);f.complete(1);
    await until(()=>f.launches.length===2);
    const {spec,cwd}=f.launches[1]!;
    expect(spec.args.slice(0,2)).toEqual(['exec','resume']);
    expect(spec.args.slice(-4)).toEqual(['-o',join(dir,'son.md'),sessionId,'-']);
    expect(spec.args).not.toContain('-C');
    expect(spec.args.slice(2,-4)).toEqual(first.args.slice(1,-5));
    expect(cwd).toBe(f.input.projectRoot);
    expect(readFileSync(spec.stdinFile!,'utf8')).toContain('kaldığın yerden');
    expect(f.manager.list()[0]).toMatchObject({state:'running',attempts:1});
    await expect(f.make().start(f.input)).rejects.toThrow('pc_codex_project_busy');
    f.succeed();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'completed',attempts:1});
  }finally{await f.cleanup();}
});

test('unclassified terminal errors and tasks without a session are never resumed',async()=>{
  for(const [id,error] of [[sessionId,'ERROR: Reconnecting... 5/5\nERROR: stream disconnected before completion: Invalid Value: tools'],[null,connectionError]] as const){
    const f=fixture();
    try{
      const task=await f.manager.start(f.input);
      if(id)f.writeError('session id: '+id+'\n');
      f.writeError(error);f.complete(1);
      expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'failed',attempts:0});
      expect(f.launches).toHaveLength(1);
    }finally{await f.cleanup();}
  }
});

test('transient exits are resumed at most three times',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input);
    f.writeError('session id: '+sessionId+'\n');
    for(let i=0;i<4;i++){
      await until(()=>f.launches.length===i+1);
      f.writeError(connectionError);f.complete(1);
    }
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'failed',attempts:3});
    expect(f.launches).toHaveLength(4);
  }finally{await f.cleanup();}
});

test('connection recovery waits for health and fails without spawning if the bridge stays down',async()=>{
  for(const recovers of [true,false]){
    let probes=0;
    const f=fixture({recoveryPollMs:5,recoveryTimeoutMs:60,health:async()=>++probes<=2||(recovers&&probes>=4)});
    try{
      const task=await f.manager.start(f.input);
      f.writeError('session id: '+sessionId+'\n'+connectionError);f.complete(1);
      if(recovers){await until(()=>f.launches.length===2);f.succeed();}
      expect(await f.manager.wait(task.taskId,1)).toMatchObject(recovers?{state:'completed',attempts:1}:{state:'failed',attempts:0});
      expect(probes).toBeGreaterThanOrEqual(4);
      expect(f.launches).toHaveLength(recovers?2:1);
    }finally{await f.cleanup();}
  }
});

test('the recovery gap remains running and can be cancelled from the launcher or overall deadline',async()=>{
  for(const cancel of [true,false]){
    let probes=0;
    const f=fixture({minuteMs:150,recoveryTimeoutMs:10000,
      health:async()=>++probes<=2?true:new Promise<boolean>(()=>{})});
    try{
      const task=await f.manager.start({...f.input,timeoutMinutes:1});
      f.writeError('session id: '+sessionId+'\n'+connectionError);f.complete(1);
      await until(()=>probes===3);
      expect(f.manager.list()[0]).toMatchObject({state:'running',attempts:0});
      if(cancel){
        const {requestCancel}=require('../launcher/electron/pc-codex-task-files.cjs');
        requestCancel(f.files,join(f.directory,'codex-tasks'),task.taskId);
      }
      expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:cancel?'cancelled':'timed_out',attempts:0});
      expect(f.launches).toHaveLength(1);
    }finally{await f.cleanup();}
  }
});

test('repeated Codex network backoff terminates the stalled process and resumes with exit proof',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input);
    f.writeError('session id: '+sessionId+'\n'+waitingForNetwork('5s'));
    f.write(waitingForNetwork('10s'));
    await Bun.sleep(15);
    expect(f.stopCount).toBe(0);
    f.writeError(waitingForNetwork('10s'));
    await until(()=>f.launches.length===2);
    expect(f.stopCount).toBe(1);
    expect(f.spec.args.slice(-2)).toEqual([sessionId,'-']);
    f.succeed();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'completed',attempts:1});
  }finally{await f.cleanup();}
});

test('a new process does not reset the original deadline',async()=>{
  const f=fixture({minuteMs:700});
  try{
    const started=performance.now(),task=await f.manager.start({...f.input,timeoutMinutes:1});
    await Bun.sleep(450);
    f.writeError('session id: '+sessionId+'\n'+connectionError);f.complete(1);
    await until(()=>f.launches.length===2);
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'timed_out',attempts:1});
    expect(performance.now()-started).toBeLessThan(1050);
  }finally{await f.cleanup();}
});

test('zero exit with an incomplete or absent status gets one completion retry',async()=>{
  for(const [final,verified] of [['FENO_DURUM: EKSIK - kontrol bekliyor',true],['FENO_DURUM: TAMAM\nsonradan eklenen metin',false]] as const){
    const f=fixture();
    try{
      const task=await f.manager.start(f.input),file=join(dirname(f.spec.stdinFile!),'son.md');
      f.writeError('session id: '+sessionId+'\n');
      writeFileSync(file,final);f.complete();
      await until(()=>f.launches.length===2);
      expect(readFileSync(file,'utf8')).toBe('');
      expect(readFileSync(f.spec.stdinFile!,'utf8')).toContain('eksikleri tamamla');
      if(verified)f.succeed();else f.complete();
      expect(await f.manager.wait(task.taskId,1)).toMatchObject(verified?{state:'completed',attempts:1}:
        {state:'failed',attempts:1,error:'pc_codex_task_incomplete',finalMessage:final,finalMessageTruncated:false});
      expect(f.launches).toHaveLength(2);
    }finally{await f.cleanup();}
  }
});

test('an incomplete retry exposes the latest summary and its redacted reason after reopening',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input),file=join(dirname(f.spec.stdinFile!),'son.md');
    f.writeError('session id: '+sessionId+'\n');
    writeFileSync(file,'İlk özet\nFENO_DURUM: EKSIK - ilk sebep');f.complete();
    await until(()=>f.launches.length===2);
    writeFileSync(file,'Son özet\n'+'ü'.repeat(20000)+'\nFENO_DURUM: EKSIK - izin yok, password=private-value\r\n\r\n');f.complete();
    await f.manager.wait(task.taskId,1);
    const result=await f.make().wait(task.taskId,1);
    expect(result).toMatchObject({state:'failed',attempts:1,error:'pc_codex_task_incomplete',finalMessageTruncated:true,
      incompleteReason:'izin yok, password=[REDACTED]'});
    if(result.finalMessage===undefined)throw Error('missing incomplete result');
    expect(result.finalMessage).toStartWith('Son özet\n');
  }finally{await f.cleanup();}
});

test('a connection exit during the completion retry resumes without consuming a second completion retry',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input),file=join(dirname(f.spec.stdinFile!),'son.md');
    f.writeError('session id: '+sessionId+'\n');
    writeFileSync(file,'Özet\nFENO_DURUM: EKSIK - ilk sebep');f.complete();
    await until(()=>f.launches.length===2);
    f.writeError(connectionError);f.complete(1);
    await until(()=>f.launches.length===3);
    expect(f.spec.args.slice(-2)).toEqual([sessionId,'-']);
    expect(readFileSync(f.spec.stdinFile!,'utf8')).toContain('eksikleri tamamla');
    f.complete();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'failed',attempts:2,error:'pc_codex_task_incomplete',
      finalMessage:'Özet\nFENO_DURUM: EKSIK - ilk sebep',incompleteReason:'ilk sebep'});
    expect(f.launches).toHaveLength(3);
  }finally{await f.cleanup();}
});

test('a zero exit without a final status or session cannot complete the task',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input);f.complete();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'failed',attempts:0,error:'pc_codex_task_incomplete'});
  }finally{await f.cleanup();}
});

test('the task accepts completion status with the Web transport Markdown escape',async()=>{
  for(const status of ['TAMAM','EKSIK - FENO\\_PATCH\\_LIVE\\_REASON']){
    const f=fixture();
    try{
      const task=await f.manager.start(f.input),message='Özet\nFENO\\_DURUM: '+status;
      writeFileSync(join(dirname(f.spec.stdinFile!),'son.md'),message);f.complete();
      const expected=status==='TAMAM'?{state:'completed',attempts:0,finalMessage:message}:
        {state:'failed',attempts:0,error:'pc_codex_task_incomplete',finalMessage:message,incompleteReason:'FENO_PATCH_LIVE_REASON'};
      expect(await f.manager.wait(task.taskId,1)).toMatchObject(expected);
    }finally{await f.cleanup();}
  }
});

test('input and preflight limits, exclusive ownership across managers',async()=>{
  const f=fixture();try{
    for(const invalid of [{title:'x'.repeat(81)},{prompt:'ü'.repeat(32769)},{maxSubagents:5},{maxSubagents:-1},{timeoutMinutes:241},{timeoutMinutes:0}]){
      await expect(f.manager.start({...f.input,...invalid})).rejects.toThrow();
    }
    f.setHealth(false);await expect(f.manager.start(f.input)).rejects.toThrow('pc_codex_route_unavailable');
    f.setHealth(true);f.setInstalled(false);await expect(f.manager.start(f.input)).rejects.toThrow('pc_codex_not_installed');
    f.setInstalled(true);f.setTabs(5);await expect(f.manager.start(f.input)).rejects.toThrow('pc_codex_tabs_full');
    f.setTabs(2);const task=await f.manager.start(f.input);expect(task).toMatchObject({state:'running',maxSubagents:2,activeTabs:2});
    expect(f.manager.activeCount()).toBe(1);
    await expect(f.manager.start(f.input)).rejects.toThrow('pc_codex_project_busy');
    await expect(f.make().start(f.input)).rejects.toThrow('pc_codex_project_busy');
    expect(JSON.stringify(f.manager.list())).not.toContain(f.input.prompt);
    await expect(f.manager.wait(task.taskId,51)).rejects.toThrow();
    expect(await f.manager.cancel(task.taskId)).toEqual({state:'cancelled'});expect(f.stopCount).toBe(1);
    expect(f.manager.activeCount()).toBe(0);
  }finally{await f.cleanup();}
});
test('result truncation, masked paginated logs, spawn count and heartbeat',async()=>{
  const f=fixture();try{
    const task=await f.manager.start(f.input);
    const dir=dirname(f.spec.stdinFile!);
    const prompt=readFileSync(f.spec.stdinFile!,'utf8');
    expect(prompt).toContain(f.input.prompt);
    expect(prompt).toContain('Terminal durumunun completed olması tek başına teslimin eksiksiz olduğunu kanıtlamaz.');
    expect(prompt).toContain('belirsiz yan etkili işlemleri tekrarlama, ajan sınırını aşma');
    expect(JSON.parse(readFileSync(join(dir,'models.json'),'utf8')).models).toHaveLength(3);
    f.write('collab: SpawnAgent\npassword=private-value\n'+'line\n'.repeat(260));
    f.tick();await Bun.sleep(35);
    expect(JSON.parse(readFileSync(join(dir,'state.json'),'utf8')).updatedAt).toBeGreaterThan(f.manager.list()[0]!.startedAt);
    const page=f.manager.logs(task.taskId,0);expect(page.lines).toHaveLength(250);expect(page.lines.join('\n')).not.toContain('private-value');
    expect(f.manager.logs(task.taskId,page.nextCursor).lines).toHaveLength(12);
    writeFileSync(join(dir,'son.md'),'ü'.repeat(20000)+'\nFENO_DURUM: TAMAM\r\n\r\n');f.complete();
    const result=await f.manager.wait(task.taskId,1);expect(result).toMatchObject({state:'completed',subagentsStarted:1,finalMessageTruncated:true});
    if(result.finalMessage===undefined)throw Error('missing final message');
    expect(Buffer.byteLength(result.finalMessage)).toBe(32768);expect(f.make().logs(task.taskId,0).lines).toEqual(page.lines);
  }finally{await f.cleanup();}
});
test('terminal wait persists resultSeenAt once in the shared task record',async()=>{
  const f=fixture();try{
    const task=await f.manager.start(f.input);
    const file=join(dirname(f.spec.stdinFile!),'state.json');
    expect(JSON.parse(readFileSync(file,'utf8')).resultSeenAt).toBeUndefined();
    f.succeed();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'completed'});
    const seen=JSON.parse(readFileSync(file,'utf8')).resultSeenAt;
    expect(Number.isSafeInteger(seen)).toBe(true);
    expect(seen).toBeGreaterThanOrEqual(JSON.parse(readFileSync(file,'utf8')).endedAt);
    expect(await f.make().wait(task.taskId,1)).toMatchObject({state:'completed'});
    expect(JSON.parse(readFileSync(file,'utf8')).resultSeenAt).toBe(seen);
  }finally{await f.cleanup();}
});

test('wait reports a fresh tab count when the task exits during the wait',async()=>{
  const f=fixture();try{
    f.setTabs(0);const task=await f.manager.start(f.input);
    f.setTabs(4);const wait=f.manager.wait(task.taskId,1);
    await Bun.sleep(20);f.setTabs(0);f.succeed();
    expect(await wait).toMatchObject({state:'completed',activeTabs:0});
  }finally{await f.cleanup();}
});
test('wait retries an unavailable tab observation and never invents zero',async()=>{
  let probes=0;
  const f=fixture({activeTabs:async()=>{probes++;return probes===1?0:probes===2?null:3;}});
  try{
    const task=await f.manager.start(f.input);f.succeed();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'completed',activeTabs:3});
    expect(probes).toBe(3);
  }finally{await f.cleanup();}
  let attempts=0;
  const missing=fixture({activeTabs:async()=>++attempts===1?0:null});
  try{
    const task=await missing.manager.start(missing.input);missing.succeed();
    expect(await missing.manager.wait(task.taskId,1)).toMatchObject({state:'completed',activeTabs:null});
    expect(attempts).toBe(3);
  }finally{await missing.cleanup();}
});
test('wait discards a running tab snapshot if the process exits during that observation',async()=>{
  let probes=0;let onFirstWaitProbe:()=>void=()=>{};
  const f=fixture({activeTabs:async()=>{
    probes++;if(probes===1)return 0;
    if(probes===2){onFirstWaitProbe();await Bun.sleep(10);return 4;}
    return 0;
  }});
  try{
    const task=await f.manager.start(f.input);onFirstWaitProbe=()=>f.succeed();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'completed',activeTabs:0});
    expect(probes).toBe(3);
  }finally{await f.cleanup();}
});
test('a hung tab observation cannot indefinitely delay the task result',async()=>{
  let probes=0;
  const f=fixture({activeTabs:async()=>++probes===1?0:new Promise<null>(()=>{})});
  try{
    const task=await f.manager.start(f.input);f.succeed();
    const started=performance.now();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'completed',activeTabs:null});
    expect(performance.now()-started).toBeLessThan(1000);
  }finally{await f.cleanup();}
});
test('launcher cancel.request stops the contained job and records cancelled',async()=>{
  const f=fixture();try{
    const task=await f.manager.start(f.input);
    const directory=join(f.directory,'codex-tasks');
    const {requestCancel}=require('../launcher/electron/pc-codex-task-files.cjs');
    requestCancel(f.files,directory,task.taskId);
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'cancelled',attempts:0});
    expect(f.stopCount).toBe(1);
  }finally{await f.cleanup();}
});
test('local confirmation approves, denies and expires before spawning',async()=>{
  for(const decision of [true,false,null]){
    const f=fixture({confirmRequired:()=>true,approvalTimeoutMs:250,approvalPollMs:5});
    try{
      const input={...f.input,prompt:'x'.repeat(650)};
      const start=f.manager.start(input);
      // Observe rejection promptly even when no response is written.
      const result=start.then(value=>({value}),error=>({error}));
      const folder=join(f.directory,'codex-tasks');
      const {pendingApprovals,respond}=require('../launcher/electron/pc-codex-task-files.cjs');
      let requests:any[]=[];
      for(let i=0;i<30&&!requests.length;i++){requests=pendingApprovals(f.files,folder);if(!requests.length)await Bun.sleep(5);}
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({title:input.title,projectRoot:input.projectRoot,maxSubagents:2,timeoutMinutes:60,promptPreview:'x'.repeat(600)});
      expect(f.spec).toBeUndefined();
      if(decision!==null)expect(respond(f.files,folder,requests[0],decision)).toBe(true);
      const settled=await result;
      if(decision===true){expect('value' in settled&&settled.value.state).toBe('running');expect(f.spec).toBeDefined();}
      else{expect('error' in settled&&settled.error.code).toBe('pc_codex_task_denied');expect(f.spec).toBeUndefined();expect(f.manager.list()[0]?.state).toBe('failed');}
    }finally{await f.cleanup();}
  }
});
test('MCP task tools require both permissions and are absent in DEV',async()=>{
  for(const profileId of ['pc2-normal','pc2-dev'] as const){
    const auth=new PcAuthorizer({profileId});
    const f=fixture();
    const server=new McpServer({name:'task-fixture',version:'1'});
    registerPcTools(server,{authorizer:auth,host:{codexTasks:f.manager} as unknown as PcHost});
    const [ct,st]=InMemoryTransport.createLinkedPair(),client=new Client({name:'fixture',version:'1'});
    try{
      await server.connect(st);await client.connect(ct);
      const names=(await client.listTools()).tools.filter(t=>t.name.startsWith('pc_codex_task_'));
      if(profileId==='pc2-dev'||process.platform!=='win32'){expect(names).toHaveLength(0);continue;}
      expect(names).toHaveLength(5);
      for(const permissions of [['jobs'],['codex.tasks'],['jobs','codex.tasks']] as const){
        auth.setGrantFromLocalApproval({id:randomUUID(),profileId,expiresAt:null,roots:[f.directory],allowedApps:[],permissions:[...permissions]});
        const result=await client.callTool({name:'pc_codex_task_list',arguments:{}});
        expect(result.structuredContent).toMatchObject(permissions.length===2?{ok:true,data:[]}:{ok:false,code:'pc_access_denied'});
      }
      const invalid=await client.callTool({name:'pc_codex_task_start',arguments:{...f.input,maxSubagents:5}});
      expect(invalid.isError).toBe(true);
      const spoofed=await client.callTool({name:'pc_codex_task_start',arguments:{...f.input,sourceSession:'a'.repeat(64)}});
      expect(spoofed.isError).toBe(true);
      const source='opaque-host-conversation';
      const started=await client.callTool({name:'pc_codex_task_start',arguments:f.input,_meta:{'openai/session':source}});
      expect(started.structuredContent).toMatchObject({ok:true,data:{state:'running'}});
      const startedData=(started.structuredContent as {data:{taskId:string;chatReceipt:string}}).data;
      expect(startedData.chatReceipt).toBe('FENO_GOREV '+startedData.taskId);
      expect(JSON.stringify(started.structuredContent)).not.toContain(source);
      const record=JSON.parse(readFileSync(join(dirname(f.spec.stdinFile!),'state.json'),'utf8'));
      expect(record.sourceSession).toBe(createHash('sha256').update(source).digest('hex'));
      expect(JSON.stringify(record)).not.toContain(source);
    }finally{await client.close();await server.close();await f.cleanup();}
  }
});
const windowsTest=process.platform==='win32'?test:test.skip;
windowsTest('task cancellation and deadline kill actual fake child and grandchild in Windows job',async()=>{
  for(const mode of ['cancel','timeout'] as const){
    const directory=mkdtempSync(join(tmpdir(),'codex-task-tree-')),pids=join(directory,'pids');
    const native=require('../launcher/electron/private-acl-native.cjs');
    const files={ensurePrivateDirectory:(p:string)=>mkdirSync(p,{recursive:true}),assertPrivatePath:(_p:string)=>{},
      readPrivateFile:(p:string,_max:number)=>readFileSync(p),writePrivateAtomic:(p:string,b:Buffer)=>writeFileSync(p,b),
      inspectProcess:(pid:number)=>native.inspectProcess(pid)};
    const manager=createCodexTaskManager({directory,files,acquireLock:()=>({close(){}}),
      health:async()=>true,activeTabs:async()=>null,executable:()=>({command:'fixture.exe'}),catalog:()=>catalog,
      port:()=>17841,isGitRepo:()=>true,minuteMs:3000,heartbeatMs:50,
      spawn:(spec,cwd,out,err)=>spawnContainedWindowsProcess({...spec,command:process.execPath,args:[join(import.meta.dir,'fixtures','pc-jobs-child.ts'),'tree',pids]},cwd,out,err)});
    try{
      const task=await manager.start({projectRoot:directory,title:'tree',prompt:'fixture',timeoutMinutes:mode==='timeout'?1:60});
      const deadline=Date.now()+2500;
      while(!existsSync(pids)||readFileSync(pids,'utf8').trim().split('\n').length<2){
        if(Date.now()>deadline)throw Error('fake descendants did not start');await Bun.sleep(20);
      }
      const children=readFileSync(pids,'utf8').trim().split('\n').map(Number);
      expect(children.every(pid=>native.inspectProcess(pid).state==='alive')).toBe(true);
      const result=mode==='cancel'?await manager.cancel(task.taskId):await manager.wait(task.taskId,5);
      expect(result.state).toBe(mode==='cancel'?'cancelled':'timed_out');
      // Job accounting reaches zero before Windows necessarily signals every
      // terminated process object. Verify eventual kernel exit, not just the job count.
      const exitDeadline=Date.now()+2000;
      while(children.some(pid=>native.inspectProcess(pid).state!=='dead')&&Date.now()<exitDeadline)await Bun.sleep(20);
      expect(children.map(pid=>native.inspectProcess(pid).state)).toEqual(['dead','dead']);
    }finally{await manager.interrupt();await Bun.sleep(100);rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
  }
},15000);
test('timeout, close interruption and dead-process startup recovery',async()=>{
  const f=fixture();try{
    const timed=await f.manager.start({...f.input,timeoutMinutes:1});
    expect(await f.manager.wait(timed.taskId,1)).toMatchObject({state:'timed_out',attempts:0});
    const interrupted=await f.manager.start(f.input);await f.manager.interrupt();
    expect(await f.manager.wait(interrupted.taskId,1)).toMatchObject({state:'interrupted',attempts:0});
    const id=randomUUID(),old=randomUUID(),base=join(f.directory,'codex-tasks');
    for(const [taskId,state,updatedAt] of [[id,'running',Date.now()],[old,'completed',Date.now()-8*86400000]] as const){
      mkdirSync(join(base,taskId));writeFileSync(join(base,taskId,'state.json'),JSON.stringify({taskId,title:'old',state,pid:1234,startedAt:updatedAt,updatedAt,endedAt:state==='running'?null:updatedAt,subagentsStarted:0}));
    }
    const reopened=f.make();expect(reopened.list().find(r=>r.taskId===id)?.state).toBe('interrupted');expect(existsSync(join(base,old))).toBe(false);
    expect(f.stopCount).toBe(2);
  }finally{await f.cleanup();}
});

test('the task prompt names its own Feno id and forbids waiting on it or on subagents across turns',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input);
    const prompt=readFileSync(f.spec.stdinFile!,'utf8');
    expect(prompt).toContain('Bu Feno görevinin kendi kimliği '+task.taskId);
    expect(prompt).toContain('alt ajan için FENO_DURUM: BEKLE yazma');
    expect(codexTaskWaitsOnItself('FENO_DURUM: BEKLE - '+task.taskId.slice(0,8).toUpperCase()+' çalışıyor',task.taskId)).toBe(true);
    expect(codexTaskWaitsOnItself('FENO_DURUM: BEKLE - terminal 0f0f0f0f sürüyor','5f3a9c21-0000-4000-8000-000000000000')).toBe(false);
  }finally{await f.cleanup();}
});

test('a BEKLE status for another job resumes the wait and keeps the own task id off-limits',async()=>{
  const f=fixture({taskWaitPollMs:1});
  try{
    const task=await f.manager.start(f.input),dir=dirname(f.spec.stdinFile!);
    f.writeError('session id: '+sessionId+'\n');
    const other=task.taskId.startsWith('0f0f0f0f')?'1e1e1e1e':'0f0f0f0f';
    writeFileSync(join(dir,'son.md'),'FENO_DURUM: BEKLE - terminal '+other+' derleme sürüyor\n');f.complete(0);
    await until(()=>f.launches.length===2);
    const resumed=readFileSync(f.launches[1]!.spec.stdinFile!,'utf8');
    expect(resumed).toContain('kendi iş kimliğiyle sorgula (bu Feno görevinin '+task.taskId+' kimliğiyle değil)');
    expect(resumed).toContain('alt ajanlar tur bitince kapandı');
    f.succeed();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'completed',attempts:1});
  }finally{await f.cleanup();}
});

test('a BEKLE status naming the task itself is not a wait: one completion retry, then pc_codex_self_wait',async()=>{
  const f=fixture({taskWaitPollMs:1});
  try{
    const task=await f.manager.start(f.input),dir=dirname(f.spec.stdinFile!);
    f.writeError('session id: '+sessionId+'\n');
    const waitOnSelf=()=>{writeFileSync(join(dir,'son.md'),'Görev sürüyor.\nFENO_DURUM: BEKLE - '+task.taskId.slice(0,8)+' hâlâ running\n');f.complete(0);};
    waitOnSelf();
    await until(()=>f.launches.length===2);
    const resumed=readFileSync(f.launches[1]!.spec.stdinFile!,'utf8');
    expect(resumed).toContain('kendini bekleyemezsin');
    expect(resumed).toContain(task.taskId);
    waitOnSelf();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'failed',error:'pc_codex_self_wait',attempts:1});
    expect(f.launches).toHaveLength(2);
  }finally{await f.cleanup();}
});

test('a launcher browser channel failure is resumed like a lost connection',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input);
    f.writeError('session id: '+sessionId+'\n');
    f.writeError('ERROR: Reconnecting... 5/5\nERROR: stream disconnected before completion: Launcher browser control channel failed: HTTP 400: Browser idle document did not commit within 10000ms\n');
    f.complete(1);
    await until(()=>f.launches.length===2);
    expect(readFileSync(f.launches[1]!.spec.stdinFile!,'utf8')).toContain('Bağlantı koptu');
    f.succeed();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'completed',attempts:1});
  }finally{await f.cleanup();}
});

test('a failed exit observation keeps the task busy until its process is gone, then releases the lock',async()=>{
  let rejectExit:(error:Error)=>void=()=>{},processAlive=true;
  const files={} as Parameters<typeof createCodexTaskManager>[0]['files'];
  const f=fixture({files,exitProbeMs:5,spawn:()=>({pid:4321,exited:new Promise<{exitCode:number}>((_resolve,reject)=>{rejectExit=reject;}),
    terminate(){rejectExit(Error('terminated'));}})});
  Object.assign(files,f.files,{inspectProcess:(pid:number)=>({state:pid===process.pid||processAlive?'alive':'dead',startTime:'fixture'})});
  try{
    const task=await f.manager.start(f.input);
    rejectExit(Object.assign(Error('pc_job_containment_failed'),{operation:'PeekNamedPipe'}));
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({state:'failed',error:'pc_codex_exit_unconfirmed'});
    await expect(f.manager.start(f.input)).rejects.toThrow('pc_codex_project_busy');
    await Bun.sleep(30);
    await expect(f.make().start(f.input)).rejects.toThrow('pc_codex_project_busy');
    processAlive=false;
    const next=await f.manager.start(f.input);
    expect(next.taskId).not.toBe(task.taskId);
    // Both tasks can start within one millisecond, so find the new one by id, not list order.
    expect(f.manager.list().find(task=>task.taskId===next.taskId)).toMatchObject({state:'running'});
  }finally{processAlive=false;await f.cleanup();}
});

test('antigravity executable resolver checks PATH first, then LOCALAPPDATA fallback',()=>{
  expect(resolveAntigravityTaskExecutable(()=>'C:\\tools\\agy.exe',{LOCALAPPDATA:'C:\\Users\\test\\AppData\\Local'},()=>true))
    .toEqual({command:'C:\\tools\\agy.exe'});
  const fallback=join('C:\\Users\\test\\AppData\\Local','agy','bin','agy.exe');
  expect(resolveAntigravityTaskExecutable(()=>null,{LOCALAPPDATA:'C:\\Users\\test\\AppData\\Local'},p=>p===fallback))
    .toEqual({command:fallback});
  expect(resolveAntigravityTaskExecutable(()=>null,{LOCALAPPDATA:'C:\\Users\\test\\AppData\\Local'},()=>false)).toBeUndefined();
  expect(resolveAntigravityTaskExecutable(()=>null,{},()=>true)).toBeUndefined();
});

test('antigravity command builder maps effort to Gemini 4 Neon models and supports resume with --conversation',()=>{
  const directory=join('D:/','tasks','abc');
  const high=buildAntigravityTaskCommand({command:'agy.exe'},{directory,effort:'high'});
  expect(high.command).toBe('agy.exe');
  expect(high.stdinFile).toBeUndefined();
  expect(high.args).toEqual([
    '-p','Görev talimatını şu dosyadan oku ve eksiksiz uygula: '+join(directory,'gorev.md'),
    '--model','gemini-4-neon-high',
    '--dangerously-skip-permissions',
    '--output-format','stream-json',
    '--print-timeout','0',
    '--add-dir',directory,
  ]);
  const medium=buildAntigravityTaskCommand({command:'agy.exe'},{directory,effort:'medium'});
  expect(medium.args).toContain('gemini-4-neon-medium');
  const light=buildAntigravityTaskCommand({command:'agy.exe'},{directory,effort:'light'});
  expect(light.args).toContain('gemini-4-neon-low');
  const resumed=buildAntigravityTaskCommand({command:'agy.exe'},{directory,effort:'high',sessionId});
  expect(resumed.args).toEqual([
    '-p','Görev devam talimatını şu dosyadan oku ve eksiksiz uygula: '+join(directory,'devam.md'),
    '--model','gemini-4-neon-high',
    '--dangerously-skip-permissions',
    '--output-format','stream-json',
    '--print-timeout','0',
    '--add-dir',directory,
    '--conversation',sessionId,
  ]);
});

function agyStreamLines(response:string,status='SUCCESS'){
  return [
    JSON.stringify({event:'init',conversation_id:sessionId,init:{model:'gemini-4-neon-medium',cwd:'C:\\work'}}),
    JSON.stringify({event:'step_update',step_update:{conversation_id:sessionId,step_index:1,state:'ACTIVE',step_type:'tool',tool_name:'read_file',tool_info:{name:'read_file',parameters:{Path:'README.md'}}}}),
    JSON.stringify({event:'result',result:{conversation_id:sessionId,status,response,duration_seconds:1.2,num_turns:1,usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}),
  ].join('\n')+'\n';
}

test('antigravity task parses stream-json into UTF-8 son.md, sessionId, activity and clean log.txt, and ignores ChatGPT health/catalog',async()=>{
  let catalogCalls=0,tabCalls=0;
  const f=fixture({
    catalog:()=>{catalogCalls++;throw new Error('catalog must not be called for antigravity');},
    activeTabs:async()=>{tabCalls++;return 5;},
  });
  try{
    f.setHealth(false);
    const started=await f.manager.start({...f.input,worker:'antigravity',effort:'medium',maxSubagents:3});
    expect(started).toMatchObject({state:'running',worker:'antigravity',maxSubagents:0,activeTabs:null});
    expect(catalogCalls).toBe(0);
    expect(tabCalls).toBe(0);
    const taskDir=join(f.directory,'codex-tasks',started.taskId);
    expect(existsSync(join(taskDir,'models.json'))).toBe(false);
    expect(f.launches).toHaveLength(1);
    expect(f.spec.command).toBe('agy.exe');
    expect(f.spec.args).toContain('gemini-4-neon-medium');
    expect(f.spec.args).toContain('stream-json');
    expect(f.spec.args).toContain('--add-dir');
    expect(f.spec.args).toContain(taskDir);
    expect(f.manager.list()[0]).toMatchObject({taskId:started.taskId,worker:'antigravity',state:'running'});
    const response='İşlem tamamlandı: şğıöüçŞĞİÖÜÇ\nFENO_DURUM: TAMAM';
    f.write(agyStreamLines(response));
    f.complete(0);
    const waited=await f.manager.wait(started.taskId,1);
    expect(waited).toMatchObject({worker:'antigravity',state:'completed',attempts:0,activeTabs:null,finalMessage:response});
    expect(readFileSync(join(taskDir,'son.md'),'utf8')).toBe(response);
    const saved=JSON.parse(readFileSync(join(taskDir,'state.json'),'utf8'));
    expect(saved.worker).toBe('antigravity');
    expect(saved.sessionId).toBe(sessionId);
    expect(saved.activity).toBe('Tamamlandı (1 sn)');
    expect(typeof saved.activityAt).toBe('number');
    const logText=readFileSync(join(taskDir,'log.txt'),'utf8');
    expect(logText).toContain('Başlatıldı (gemini-4-neon-medium)');
    expect(logText).toContain('Dosya okunuyor: README.md');
    expect(logText).toContain('Tamamlandı (1 sn)');
    expect(logText).not.toContain('"event":');
    expect(logText).not.toContain('"step_update"');
    expect(tabCalls).toBe(0);
  }finally{await f.cleanup();}
});

test('antigravity EKSIK triggers a single completion resume with --conversation and devam.md',async()=>{
  const f=fixture();
  try{
    f.setHealth(false);
    const started=await f.manager.start({...f.input,worker:'antigravity'});
    const taskDir=join(f.directory,'codex-tasks',started.taskId);
    f.write(agyStreamLines('İlk tur eksik.\nFENO_DURUM: EKSIK - test eksik'));
    f.complete(0);
    await until(()=>f.launches.length===2);
    const second=f.launches[1]!.spec;
    expect(second.args).toContain('--conversation');
    expect(second.args).toContain(sessionId);
    expect(second.args[1]).toContain(join(taskDir,'devam.md'));
    expect(readFileSync(join(taskDir,'devam.md'),'utf8')).toContain('eksikleri tamamla');
    expect(readFileSync(join(taskDir,'son-onceki.md'),'utf8')).toContain('İlk tur eksik.');
    f.write(agyStreamLines('Eksikler tamamlandı.\nFENO_DURUM: TAMAM'));
    f.complete(0);
    expect(await f.manager.wait(started.taskId,1)).toMatchObject({worker:'antigravity',state:'completed',attempts:1,finalMessage:'Eksikler tamamlandı.\nFENO_DURUM: TAMAM'});
  }finally{await f.cleanup();}
});

test('antigravity preflight rejects missing executable and requiredSubagents > 0',async()=>{
  const f=fixture();
  try{
    f.setHealth(false);
    await expect(f.manager.start({...f.input,worker:'antigravity',prompt:'FENO_REQUIRED_SUBAGENTS: 1\nDo work'})).rejects.toThrow('pc_invalid_argument');
    f.setInstalled(false);
    await expect(f.manager.start({...f.input,worker:'antigravity'})).rejects.toThrow('pc_antigravity_not_installed');
    expect(f.launches).toHaveLength(0);
  }finally{await f.cleanup();}
});

test('antigravity handles non-zero exit, invalid JSON, and sign-in errors',async()=>{
  const f=fixture();
  try{
    f.setHealth(false);
    const failedExit=await f.manager.start({...f.input,worker:'antigravity'});
    f.writeError('unexpected failure\n');
    f.complete(2);
    expect(await f.manager.wait(failedExit.taskId,1)).toMatchObject({worker:'antigravity',state:'failed',error:'Antigravity exit code 2'});

    const authFail=await f.manager.start({...f.input,worker:'antigravity'});
    f.writeError('Please sign in to view account usage\n');
    f.complete(1);
    expect(await f.manager.wait(authFail.taskId,1)).toMatchObject({worker:'antigravity',state:'failed',error:'pc_antigravity_not_signed_in'});

    const badJson=await f.manager.start({...f.input,worker:'antigravity'});
    f.write('not valid json');
    f.complete(0);
    expect(await f.manager.wait(badJson.taskId,1)).toMatchObject({worker:'antigravity',state:'failed',error:'pc_codex_task_incomplete'});
  }finally{await f.cleanup();}
});

test('antigravity restart-resume continues with --conversation even when ChatGPT health is false',async()=>{
  const f=fixture();
  try{
    const id=randomUUID(),dir=join(f.directory,'codex-tasks',id),now=Date.now();
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'son.md'),'yarım rapor\n');writeFileSync(join(dir,'log.txt'),'');
    writeFileSync(join(dir,'state.json'),JSON.stringify({taskId:id,title:'agy restart',worker:'antigravity',state:'running',pid:999999,
      startedAt:now-60000,updatedAt:now-5000,endedAt:null,subagentsStarted:0,attempts:0,timeoutMinutes:60,effort:'light',maxSubagents:0,
      projectRoot:f.directory,sessionId}));
    const launches:{spec:PcCommandSpec;cwd:string}[]=[];
    let complete!:(r:{exitCode:number})=>void;
    let out!:(b:Buffer)=>void;
    const manager=createCodexTaskManager({
      directory:f.directory,files:f.files,acquireLock:()=>({close(){}}),
      health:async()=>false,activeTabs:async()=>null,
      executable:()=>undefined,antigravityExecutable:()=>({command:'agy.exe'}),
      catalog:()=>{throw new Error('no catalog');},port:()=>17841,
      resumeAfterRestart:true,restartHealthWaitMs:50,restartHealthPollMs:5,heartbeatMs:10,
      spawn:(s,cwd,stdout)=>{launches.push({spec:s,cwd});out=stdout;return {pid:2345,exited:new Promise(r=>{complete=r;}),terminate(){complete({exitCode:1});}};},
    });
    try{
      await manager.restartResumed;
      expect(launches).toHaveLength(1);
      expect(launches[0]!.spec.command).toBe('agy.exe');
      expect(launches[0]!.spec.args).toContain('--conversation');
      expect(launches[0]!.spec.args).toContain(sessionId);
      expect(launches[0]!.spec.args).toContain('gemini-4-neon-low');
      out(Buffer.from(agyStreamLines('Devam bitti\nFENO_DURUM: TAMAM')));
      complete({exitCode:0});
      expect(await manager.wait(id,1)).toMatchObject({worker:'antigravity',state:'completed'});
    }finally{await manager.interrupt();}
  }finally{await f.cleanup();}
});

test('omitting worker preserves exact codex path, arguments, and default worker value',async()=>{
  const f=fixture();
  try{
    const task=await f.manager.start(f.input);
    expect(task).toMatchObject({worker:'codex',state:'running'});
    expect(f.spec.command).toBe('fixture.exe');
    expect(f.spec.args[0]).toBe('exec');
    expect(f.spec.stdinFile).toBe(join(f.directory,'codex-tasks',task.taskId,'gorev.md'));
    expect(f.manager.list()[0]).toMatchObject({taskId:task.taskId,worker:'codex'});
    f.succeed();
    expect(await f.manager.wait(task.taskId,1)).toMatchObject({worker:'codex',state:'completed'});
  }finally{await f.cleanup();}
});

test('codex and antigravity share concurrency limit and per-project exclusivity',async()=>{
  const f=fixture();
  const rootA=join(f.directory,'projA'),rootB=join(f.directory,'projB'),rootC=join(f.directory,'projC');
  mkdirSync(rootA,{recursive:true});mkdirSync(rootB,{recursive:true});mkdirSync(rootC,{recursive:true});
  try{
    const a=await f.manager.start({projectRoot:rootA,title:'codex-a',prompt:'do a'});
    await expect(f.manager.start({projectRoot:rootA,title:'agy-a',prompt:'do a',worker:'antigravity'})).rejects.toThrow('pc_codex_project_busy');
    const b=await f.manager.start({projectRoot:rootB,title:'agy-b',prompt:'do b',worker:'antigravity'});
    expect(a.worker).toBe('codex');
    expect(b.worker).toBe('antigravity');
    expect(f.manager.activeCount()).toBe(2);
    await expect(f.manager.start({projectRoot:rootC,title:'agy-c',prompt:'do c',worker:'antigravity'})).rejects.toThrow('pc_codex_busy');
  }finally{await f.cleanup();}
});

test('MCP pc_codex_task_start accepts worker antigravity, omits default worker to honor Feno setting, and documents it',async()=>{
  if(process.platform!=='win32')return;
  const auth=new PcAuthorizer({profileId:'pc2-normal'});
  const f=fixture({defaultWorker:()=>'antigravity'});
  f.setHealth(false);
  const server=new McpServer({name:'task-fixture',version:'1'});
  registerPcTools(server,{authorizer:auth,host:{codexTasks:f.manager} as unknown as PcHost});
  const [ct,st]=InMemoryTransport.createLinkedPair(),client=new Client({name:'fixture',version:'1'});
  try{
    await server.connect(st);await client.connect(ct);
    const startTool=(await client.listTools()).tools.find(t=>t.name==='pc_codex_task_start');
    expect(startTool?.description).toContain('worker antigravity runs the task with Google Antigravity CLI (Gemini 4 Neon) instead of Codex');
    expect(startTool?.description).toContain("Omit worker to use the user's Feno setting (Codex by default).");
    auth.setGrantFromLocalApproval({id:randomUUID(),profileId:'pc2-normal',expiresAt:null,roots:[f.directory],allowedApps:[],permissions:['jobs','codex.tasks']});
    const started=await client.callTool({name:'pc_codex_task_start',arguments:{...f.input}});
    expect(started.structuredContent).toMatchObject({ok:true,data:{state:'running',worker:'antigravity',maxSubagents:0}});
    expect(f.spec.command).toBe('agy.exe');
  }finally{await client.close();await server.close();await f.cleanup();}
});

test('defaultWorker selects antigravity when worker is omitted, while explicit worker codex overrides it',async()=>{
  const f=fixture({defaultWorker:()=>'antigravity'});
  const rootA=join(f.directory,'defA'),rootB=join(f.directory,'defB');
  mkdirSync(rootA,{recursive:true});mkdirSync(rootB,{recursive:true});
  try{
    const implicit=await f.manager.start({projectRoot:rootA,title:'implicit agy',prompt:'do work'});
    expect(implicit).toMatchObject({worker:'antigravity',maxSubagents:0,state:'running'});
    expect(f.launches[0]!.spec.command).toBe('agy.exe');

    const explicitCodex=await f.manager.start({projectRoot:rootB,title:'explicit codex',prompt:'do work',worker:'codex'});
    expect(explicitCodex).toMatchObject({worker:'codex',state:'running'});
    expect(f.launches[1]!.spec.command).toBe('fixture.exe');
  }finally{await f.cleanup();}
});

test('antigravity stream-json parser parses observed NDJSON fixture across arbitrary chunks and emits clean activity lines',()=>{
  const raw=readFileSync(join(__dirname,'fixtures','antigravity-stream.ndjson'));
  const activities:string[]=[];
  const sessions:string[]=[];
  const parser=createAntigravityStreamParser({
    projectRoot:'C:\\work\\sample-repo',
    onActivity:line=>activities.push(line),
    onSessionId:id=>sessions.push(id),
  });
  for(let offset=0;offset<raw.length;offset+=29){
    parser.write(raw.subarray(offset,offset+29));
  }
  parser.end();
  const res=parser.result();
  expect(res.hasResultEvent).toBe(true);
  expect(res.conversationId).toBe('11111111-2222-4333-8444-555555555555');
  expect(res.status).toBe('SUCCESS');
  expect(res.response).toBe('README.md özetlendi.\nFENO_DURUM: TAMAM\n');
  expect(res.numTurns).toBe(1);
  expect(res.usage).toMatchObject({input_tokens:6589,output_tokens:234,total_tokens:6823});
  expect(sessions).toEqual(['11111111-2222-4333-8444-555555555555']);
  expect(activities).toEqual([
    'Başlatıldı (gemini-4-neon-low)',
    'Düşünüyor',
    'Dosya okunuyor: README.md',
    'Komut: git rev-parse --short HEAD',
    'Yanıt yazılıyor',
    'Tamamlandı (8 sn)',
  ]);
});

test('antigravity activity sanitizer redacts secrets, enforces 200-char ceiling and formats edit/write tools',()=>{
  const secret=sanitizeAntigravityActivity('Komut: curl -H "Authorization: Bearer supersecretvalue" --data api_key=abc123456 ' + 'x'.repeat(250));
  expect(secret.length).toBeLessThanOrEqual(ANTIGRAVITY_ACTIVITY_MAX_CHARS);
  expect(secret.endsWith('…')).toBe(true);
  expect(secret).toContain('[REDACTED]');
  expect(secret).toContain('api_key=[REDACTED]');
  expect(secret).not.toContain('supersecretvalue');
  expect(secret).not.toContain('abc123456');
  expect(sanitizeAntigravityActivity('Komut: echo Bearer tok_secret_999')).toBe('Komut: echo Bearer [REDACTED]');

  const activities:string[]=[];
  const parser=createAntigravityStreamParser({projectRoot:'D:\\repo',onActivity:line=>activities.push(line)});
  parser.write(JSON.stringify({event:'step_update',step_update:{step_index:1,state:'ACTIVE',step_type:'tool',tool_name:'edit_file',tool_info:{name:'edit_file',parameters:{Path:'D:\\repo\\src\\a.ts'}}}})+'\n');
  parser.write(JSON.stringify({event:'step_update',step_update:{step_index:1,state:'DONE',step_type:'tool',tool_name:'edit_file',tool_info:{name:'edit_file',parameters:{Path:'D:\\repo\\src\\a.ts'}}}})+'\n');
  parser.write(JSON.stringify({event:'step_update',step_update:{step_index:2,state:'DONE',step_type:'tool',tool_name:'write_file',tool_info:{name:'write_file',parameters:{Path:'D:\\repo\\src\\b.ts'}}}})+'\n');
  parser.end();
  expect(activities).toEqual(['Dosya düzenleniyor: src/a.ts','Dosya düzenlendi: src/a.ts','Dosya yazıldı: src/b.ts']);
});
