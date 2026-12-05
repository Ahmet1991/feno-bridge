import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {stdout} from 'node:process';
import {CODEX_TASK_WORKERS,type CodexTaskManager} from './codex-tasks';

export const PC_TASK_HELP=`Usage:
  codex-chatgpt-web pc-task start --title TITLE --dir PROJECT --prompt-file FILE
                                  [--worker codex|antigravity] [--effort high|medium|light]
                                  [--timeout MINUTES] [--out FILE]
  codex-chatgpt-web pc-task list

Runs one task through Feno's own task manager, so it shows in Feno's task activity
and uses the worker chosen in Feno's settings unless --worker is given. 'start'
returns when the task ends; --out receives its final message.`;

type Options={title?:string;dir?:string;promptFile?:string;worker?:string;effort?:string;timeout?:string;out?:string};
const FLAGS:Record<string,keyof Options>={'--title':'title','--dir':'dir','--prompt-file':'promptFile','--worker':'worker','--effort':'effort','--timeout':'timeout','--out':'out'};

export function parsePcTaskStart(args:string[]){
  const options:Options={};
  for(let i=0;i<args.length;i+=2){
    const key=FLAGS[args[i]!],value=args[i+1];
    if(!key||value===undefined||value.startsWith('--'))throw new Error('pc-task start: geçersiz seçenek '+args[i]+'\n\n'+PC_TASK_HELP);
    options[key]=value;
  }
  if(!options.title||!options.dir||!options.promptFile)throw new Error('pc-task start: --title, --dir ve --prompt-file gerekli\n\n'+PC_TASK_HELP);
  if(options.worker&&!(CODEX_TASK_WORKERS as readonly string[]).includes(options.worker))throw new Error('pc-task start: --worker codex ya da antigravity olmalı');
  if(options.effort&&!['high','medium','light'].includes(options.effort))throw new Error('pc-task start: --effort high, medium ya da light olmalı');
  const timeoutMinutes=options.timeout===undefined?undefined:Number(options.timeout);
  if(timeoutMinutes!==undefined&&!Number.isInteger(timeoutMinutes))throw new Error('pc-task start: --timeout tam sayı dakika olmalı');
  return {title:options.title,projectRoot:resolve(options.dir),promptFile:resolve(options.promptFile),
    ...(options.worker?{worker:options.worker as (typeof CODEX_TASK_WORKERS)[number]}:{}),
    ...(options.effort?{effort:options.effort as 'high'|'medium'|'light'}:{}),
    ...(timeoutMinutes!==undefined?{timeoutMinutes}:{}),...(options.out?{out:resolve(options.out)}:{})};
}

export async function runPcTaskCommand(args:string[],createManager:()=>CodexTaskManager,write:(text:string)=>void=text=>stdout.write(text)){
  const action=args.shift();
  if(action==='list'){
    if(args.length)throw new Error(PC_TASK_HELP);
    write(JSON.stringify(createManager().list(),null,2)+'\n');return 0;
  }
  if(action!=='start')throw new Error(PC_TASK_HELP);
  const input=parsePcTaskStart(args);
  // The prompt is UTF-8 text written by the caller; a BOM would reach the worker as a stray character.
  const prompt=readFileSync(input.promptFile,'utf8').replace(/^﻿/,'');
  const manager=createManager();
  const stop=()=>{void manager.interrupt();};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{
    const started=await manager.start({projectRoot:input.projectRoot,title:input.title,prompt,
      ...(input.worker?{worker:input.worker}:{}),...(input.effort?{effort:input.effort}:{}),
      ...(input.timeoutMinutes!==undefined?{timeoutMinutes:input.timeoutMinutes}:{})});
    // start() returns once the worker runs; this process supervises it, so stay until it ends.
    // wait() marks the result seen and returns the redacted final message.
    type Result={state:string;error?:string;finalMessage?:string;incompleteReason?:string;elapsedSeconds:number};
    let result=await manager.wait(started.taskId,1) as Result;
    while(result.state==='running'||result.state==='queued')result=await manager.wait(started.taskId,50) as Result;
    if(input.out)writeFileSync(input.out,result.finalMessage??'','utf8');
    write(JSON.stringify({taskId:started.taskId,worker:started.worker,state:result.state,elapsedSeconds:result.elapsedSeconds,
      ...(result.error?{error:result.error}:{}),...(result.incompleteReason?{incompleteReason:result.incompleteReason}:{})})+'\n');
    if(!input.out&&result.finalMessage)write(result.finalMessage+'\n');
    return result.state==='completed'?0:1;
  }finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}
}
