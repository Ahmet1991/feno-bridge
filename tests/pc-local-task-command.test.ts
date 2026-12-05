import {test,expect} from 'bun:test';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parsePcTaskStart,runPcTaskCommand} from '../src/pc-control/local-task-command';
import type {CodexTaskManager} from '../src/pc-control/codex-tasks';

function fakeManager(state='completed'){
  const starts:any[]=[];let waits=0;
  const manager={
    start:async(input:any)=>{starts.push(input);return {taskId:'11111111-1111-4111-8111-111111111111',state:'running',worker:input.worker??'antigravity',maxSubagents:0,activeTabs:null};},
    // The first sample still sees the running worker, as start() returns right after launch.
    wait:async()=>++waits<2?{state:'running',elapsedSeconds:0}:({state,elapsedSeconds:7,finalMessage:'Bitti.\nFENO_DURUM: TAMAM',...(state==='failed'?{error:'Antigravity exit code 1'}:{})}),
    interrupt:async()=>{},list:()=>[{taskId:'x'}],
  } as unknown as CodexTaskManager;
  return {manager,starts};
}

test('pc-task start runs one task through the shared manager and writes its final message',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pc-task-'));
  try{
    writeFileSync(join(dir,'gorev.md'),'﻿İşi yap: ş ğ ı ö ü ç');
    const {manager,starts}=fakeManager();const out:string[]=[];
    const code=await runPcTaskCommand(['start','--title','Deneme','--dir',dir,'--prompt-file',join(dir,'gorev.md'),'--out',join(dir,'son.md')],()=>manager,t=>out.push(t));
    expect(code).toBe(0);
    // No --worker: the manager applies Feno's own setting.
    expect(starts[0]).toEqual({projectRoot:dir,title:'Deneme',prompt:'İşi yap: ş ğ ı ö ü ç'});
    expect(readFileSync(join(dir,'son.md'),'utf8')).toBe('Bitti.\nFENO_DURUM: TAMAM');
    expect(JSON.parse(out[0]!)).toMatchObject({state:'completed',worker:'antigravity',elapsedSeconds:7});
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('pc-task start reports a failed task with a non-zero exit and passes explicit options',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pc-task-'));
  try{
    writeFileSync(join(dir,'g.md'),'x');
    const {manager,starts}=fakeManager('failed');const out:string[]=[];
    const code=await runPcTaskCommand(['start','--title','T','--dir',dir,'--prompt-file',join(dir,'g.md'),'--worker','codex','--effort','medium','--timeout','30'],()=>manager,t=>out.push(t));
    expect(code).toBe(1);
    expect(starts[0]).toMatchObject({worker:'codex',effort:'medium',timeoutMinutes:30});
    expect(JSON.parse(out[0]!)).toMatchObject({state:'failed',error:'Antigravity exit code 1'});
    expect(out[1]).toContain('FENO_DURUM');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('pc-task rejects missing or unknown options',()=>{
  expect(()=>parsePcTaskStart(['--title','T'])).toThrow(/gerekli/);
  expect(()=>parsePcTaskStart(['--title','T','--dir','.','--prompt-file','g.md','--worker','gemini'])).toThrow(/worker/);
  expect(()=>parsePcTaskStart(['--title','T','--dir','.','--prompt-file','g.md','--shell','x'])).toThrow(/geçersiz/);
  expect(()=>parsePcTaskStart(['--title','T','--dir','.','--prompt-file','g.md','--timeout','1.5'])).toThrow(/timeout/);
});
