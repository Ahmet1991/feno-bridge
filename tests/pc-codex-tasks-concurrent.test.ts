import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {join,dirname} from 'node:path';
import {createCodexTaskManager,MAX_CONCURRENT_CODEX_TASKS} from '../src/pc-control/codex-tasks';
import type {PcCommandSpec} from '../src/pc-control/jobs';

const catalog={models:[{slug:'chatgpt-web/high'}]};

/** Each launch keeps its own exit handle, so two live tasks can be finished independently. */
function fixture(){
  const directory=mkdtempSync(join(tmpdir(),'codex-concurrent-'));
  const locks=new Set<string>(),alive=new Set<number>();
  const launches:{spec:PcCommandSpec;cwd:string;pid:number;exit:(code:number)=>void}[]=[];
  let nextPid=2000;
  const files={
    ensurePrivateDirectory:(p:string)=>mkdirSync(p,{recursive:true}),
    assertPrivatePath:(_p:string)=>{},
    readPrivateFile:(p:string,max:number)=>{const b=readFileSync(p);if(b.length>max)throw Error('large');return b;},
    writePrivateAtomic:(p:string,b:Buffer)=>writeFileSync(p,b),
    inspectProcess:(pid:number)=>({state:pid===process.pid||alive.has(pid)?'alive':'dead',startTime:'fixture'}),
  };
  const options=()=>({directory,files,
    acquireLock:(path:string)=>{
      if(locks.has(path))throw Object.assign(Error('busy'),{code:'pc_resource_busy'});
      locks.add(path);return {close(){locks.delete(path);}};
    },
    health:async()=>true,activeTabs:async()=>0,executable:()=>({command:'fixture.exe'}),
    catalog:()=>catalog,port:()=>17841,isGitRepo:()=>true,minuteMs:60000,heartbeatMs:10,
    spawn:(spec,cwd)=>{
      const pid=nextPid++;alive.add(pid);
      let resolve!:(r:{exitCode:number})=>void;
      const exited=new Promise<{exitCode:number}>(r=>{resolve=r;});
      const exit=(code:number)=>{alive.delete(pid);resolve({exitCode:code});};
      launches.push({spec,cwd,pid,exit});
      return {pid,exited,terminate(){exit(1);}};
    }}) as Parameters<typeof createCodexTaskManager>[0];
  const make=()=>createCodexTaskManager(options());
  const root=(name:string)=>{const p=join(directory,'projects',name);mkdirSync(p,{recursive:true});return p;};
  const input=(projectRoot:string,title='task')=>({projectRoot,title,prompt:'private prompt'});
  const succeed=(launch:{spec:PcCommandSpec;exit:(code:number)=>void})=>{
    writeFileSync(join(dirname(launch.spec.stdinFile!),'son.md'),'FENO_DURUM: TAMAM\n');launch.exit(0);
  };
  return {directory,locks,launches,make,options,root,input,succeed};
}

test('two tasks in different projects run at the same time and finish independently',async()=>{
  const f=fixture(),manager=f.make();
  try{
    const akentek=await manager.start(f.input(f.root('akentek'),'AKENTEK'));
    const yigit=await manager.start(f.input(f.root('yigit-home'),'Yigit Home'));
    expect(akentek.state).toBe('running');expect(yigit.state).toBe('running');
    expect(akentek.taskId).not.toBe(yigit.taskId);
    expect(manager.activeCount()).toBe(2);
    expect(f.launches.map(l=>l.cwd)).toEqual([f.root('akentek'),f.root('yigit-home')]);
    // Each task has its own folder, prompt, log, result and run lock.
    const dirs=f.launches.map(l=>dirname(l.spec.stdinFile!));
    expect(new Set(dirs).size).toBe(2);
    for(const id of [akentek.taskId,yigit.taskId])expect(f.locks.has(join(f.directory,'codex-tasks',id,'run.lock'))||[...f.locks].some(p=>p.includes(id))).toBe(true);
    // The start lock is not held while tasks run.
    expect([...f.locks].some(p=>p.endsWith('task.lock'))).toBe(false);
    f.succeed(f.launches[1]!);
    expect(await manager.wait(yigit.taskId,1)).toMatchObject({state:'completed'});
    expect(await manager.wait(akentek.taskId,1)).toMatchObject({state:'running'});
    expect(manager.activeCount()).toBe(1);
    f.succeed(f.launches[0]!);
    expect(await manager.wait(akentek.taskId,1)).toMatchObject({state:'completed'});
    expect([...f.locks]).toEqual([]);
  }finally{await manager.interrupt();rmSync(f.directory,{recursive:true,force:true});}
});

test('a third concurrent task is refused with pc_codex_busy and starts once a slot frees',async()=>{
  expect(MAX_CONCURRENT_CODEX_TASKS).toBe(2);
  const f=fixture(),manager=f.make();
  try{
    const first=await manager.start(f.input(f.root('a')));
    await manager.start(f.input(f.root('b')));
    await expect(manager.start(f.input(f.root('c')))).rejects.toThrow('pc_codex_busy');
    expect(f.launches).toHaveLength(2);
    f.succeed(f.launches[0]!);
    expect(await manager.wait(first.taskId,1)).toMatchObject({state:'completed'});
    expect(await manager.start(f.input(f.root('c')))).toMatchObject({state:'running'});
  }finally{await manager.interrupt();rmSync(f.directory,{recursive:true,force:true});}
});

test('the same project folder cannot run two tasks, whatever its case or trailing separator',async()=>{
  const f=fixture(),manager=f.make();
  try{
    const root=f.root('Akentek');
    await manager.start(f.input(root));
    // Windows paths are case-insensitive; elsewhere only the trailing separator names the same folder.
    const variants=process.platform==='win32'?[root,root.toUpperCase(),root+'\\',root.replace(/\\/g,'/')]:[root,root+'/'];
    for(const same of variants){
      await expect(manager.start(f.input(same))).rejects.toThrow('pc_codex_project_busy');
    }
    expect(f.launches).toHaveLength(1);
  }finally{await manager.interrupt();rmSync(f.directory,{recursive:true,force:true});}
});

test('a second MCP instance sees the first instance tasks and shares the same limits',async()=>{
  const f=fixture(),first=f.make(),second=f.make();
  try{
    const a=await first.start(f.input(f.root('a')));
    await expect(second.start(f.input(f.root('a')))).rejects.toThrow('pc_codex_project_busy');
    const b=await second.start(f.input(f.root('b')));
    await expect(first.start(f.input(f.root('c')))).rejects.toThrow('pc_codex_busy');
    // A manager constructed while both run must not repair tasks owned by live managers.
    const third=f.make();
    expect(third.list().filter(r=>r.state==='running').map(r=>r.taskId).sort()).toEqual([a.taskId,b.taskId].sort());
    f.succeed(f.launches[0]!);f.succeed(f.launches[1]!);
    expect(await first.wait(a.taskId,1)).toMatchObject({state:'completed'});
    expect(await second.wait(b.taskId,1)).toMatchObject({state:'completed'});
  }finally{await first.interrupt();await second.interrupt();rmSync(f.directory,{recursive:true,force:true});}
});

test('revoking the grant interrupts every running task',async()=>{
  const f=fixture(),manager=f.make();
  try{
    const a=await manager.start(f.input(f.root('a'))),b=await manager.start(f.input(f.root('b')));
    await manager.interrupt();
    for(const id of [a.taskId,b.taskId])expect(await manager.wait(id,1)).toMatchObject({state:'interrupted',error:'pc_codex_grant_revoked'});
    expect(manager.activeCount()).toBe(0);
    expect([...f.locks]).toEqual([]);
  }finally{rmSync(f.directory,{recursive:true,force:true});}
});

test('a running record written before concurrent tasks (no project folder) blocks every project',async()=>{
  const f=fixture();
  try{
    const id='0a1b2c3d-0000-4000-8000-000000000001',dir=join(f.directory,'codex-tasks',id);
    mkdirSync(dir,{recursive:true});
    // A live process owns the legacy record; the old version kept no run lock.
    const manager=f.make();
    const live=await manager.start(f.input(f.root('owner')));
    const ownerPid=f.launches[0]!.pid;
    f.succeed(f.launches[0]!);await manager.wait(live.taskId,1);
    const now=Date.now();
    writeFileSync(join(dir,'state.json'),JSON.stringify({taskId:id,title:'legacy',state:'running',pid:process.pid,startedAt:now,updatedAt:now,endedAt:null,subagentsStarted:0}));
    expect(ownerPid).toBeGreaterThan(0);
    await expect(manager.start(f.input(f.root('other')))).rejects.toThrow('pc_codex_project_busy');
    expect(existsSync(join(dir,'run.lock'))).toBe(false);
    await manager.interrupt();
  }finally{rmSync(f.directory,{recursive:true,force:true});}
});

function stranded(f:ReturnType<typeof fixture>,over:Record<string,unknown>={}){
  const id=randomUUID(),dir=join(f.directory,'codex-tasks',id),now=Date.now();
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'son.md'),'yarim rapor\n');writeFileSync(join(dir,'log.txt'),'');
  // A restart killed the Codex process (pid 999999 is not alive in the fixture) a moment ago.
  writeFileSync(join(dir,'state.json'),JSON.stringify({taskId:id,title:'yarim gorev',state:'running',pid:999999,startedAt:now-60000,updatedAt:now-5000,endedAt:null,
    subagentsStarted:0,attempts:0,timeoutMinutes:60,projectRoot:f.root('proje'),sessionId:'01a230cb-805b-7df0-aa04-e04a6fc4ea24',...over}));
  return {id,dir};
}
test('a task a restart stopped continues in its own Codex session and keeps its id',async()=>{
  const f=fixture();const {id,dir}=stranded(f);
  const manager=createCodexTaskManager({...f.options(),resumeAfterRestart:true,restartHealthPollMs:5});
  try{
    await manager.restartResumed;
    expect(f.launches).toHaveLength(1);
    expect(f.launches[0]!.spec.args).toContain('resume');
    expect(f.launches[0]!.spec.args).toContain('01a230cb-805b-7df0-aa04-e04a6fc4ea24');
    expect(readFileSync(join(dir,'devam.md'),'utf8')).toContain('Feno köprüsü yeniden başlatıldı');
    expect(readFileSync(join(dir,'son-onceki.md'),'utf8')).toContain('yarim rapor');
    expect(manager.list().find(r=>r.taskId===id)).toMatchObject({state:'running'});
    f.succeed(f.launches[0]!);
    expect(await manager.wait(id,1)).toMatchObject({state:'completed'});
    expect(JSON.parse(readFileSync(join(dir,'state.json'),'utf8')).restartResumes).toBe(1);
  }finally{await manager.interrupt();rmSync(f.directory,{recursive:true,force:true});}
});
test('a stopped task without a session, past the window or resumed twice ends as interrupted',async()=>{
  const f=fixture();
  const none=stranded(f,{sessionId:undefined}).id;
  const old=stranded(f,{updatedAt:Date.now()-20*60000}).id;
  const twice=stranded(f,{restartResumes:2}).id;
  const manager=createCodexTaskManager({...f.options(),resumeAfterRestart:true,restartHealthPollMs:5});
  try{
    await manager.restartResumed;
    expect(f.launches).toHaveLength(0);
    for(const id of [none,old,twice])expect(manager.list().find(r=>r.taskId===id)).toMatchObject({state:'interrupted'});
  }finally{await manager.interrupt();rmSync(f.directory,{recursive:true,force:true});}
});
test('without the runtime option a stopped task still ends as interrupted',async()=>{
  const f=fixture();const {id}=stranded(f);
  const manager=f.make();
  try{expect(f.launches).toHaveLength(0);expect(manager.list().find(r=>r.taskId===id)).toMatchObject({state:'interrupted'});}
  finally{await manager.interrupt();rmSync(f.directory,{recursive:true,force:true});}
});
