import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {createCodexTaskManager} from '../src/pc-control/codex-tasks';
import type {PcCommandSpec} from '../src/pc-control/jobs';

test('explicit waiting survives multiple resumes, retains ownership and completes once',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'feno-wait-regression-'));
  const locks=new Set<string>();let alive=false;
  const ownsRun=()=>[...locks].some(p=>p.endsWith('run.lock'));
  let spec:PcCommandSpec|undefined,launches=0;
  let complete:(r:{exitCode:number})=>void=()=>{};
  let errorOutput:(b:Buffer)=>void=()=>{};
  const manager=createCodexTaskManager({directory,
    files:{ensurePrivateDirectory:p=>mkdirSync(p,{recursive:true}),assertPrivatePath:()=>{},
      readPrivateFile:(p,max)=>{const b=readFileSync(p);if(b.length>max)throw Error('large');return b;},
      writePrivateAtomic:(p,b)=>writeFileSync(p,b),
      inspectProcess:pid=>({state:pid===process.pid||alive?'alive':'dead',startTime:'fixture'})},
    acquireLock:path=>{if(locks.has(path))throw Object.assign(Error('busy'),{code:'pc_resource_busy'});locks.add(path);return {close(){locks.delete(path);}};},
    health:async()=>true,activeTabs:async()=>0,executable:()=>({command:'fixture.exe'}),
    catalog:()=>({models:[{slug:'chatgpt-web/high'}]}),port:()=>17841,isGitRepo:()=>true,
    minuteMs:1000,heartbeatMs:10,taskWaitPollMs:15,
    spawn:(s,_cwd,_stdout,stderr)=>{spec=s;launches++;alive=true;errorOutput=stderr;
      const exited=new Promise<{exitCode:number}>(resolve=>{complete=r=>{alive=false;resolve(r);};});
      return {pid:1234,exited,terminate(){complete({exitCode:1});}};}
  });
  try{
    const task=await manager.start({projectRoot:directory,title:'wait regression',prompt:'wait',timeoutMinutes:3});
    expect(task.state).toBe('running');
    errorOutput(Buffer.from('session id: 01a20ec4-0ad8-7ff3-add4-5e41592956fa\n'));
    for(let i=0;i<3;i++){
      writeFileSync(join(dirname(spec!.stdinFile!),'son.md'),'FENO_DURUM: BEKLE - fixture job running\n');
      complete({exitCode:0});
      const until=performance.now()+500;
      while(launches<i+2&&performance.now()<until)await Bun.sleep(5);
      expect(launches).toBe(i+2);
      expect(ownsRun()).toBe(true);
      expect(readFileSync(spec!.stdinFile!,'utf8')).toContain('yeniden başlatma');
    }
    writeFileSync(join(dirname(spec!.stdinFile!),'son.md'),'FENO_DURUM: TAMAM\n');
    complete({exitCode:0});
    expect(await manager.wait(task.taskId,1)).toMatchObject({state:'completed',attempts:3});
    expect(ownsRun()).toBe(false);
  }finally{await manager.interrupt();rmSync(directory,{recursive:true,force:true});}
});
