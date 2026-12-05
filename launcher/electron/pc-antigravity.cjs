"use strict";
const fs=require('node:fs'),path=require('node:path'),{execFile}=require('node:child_process');

const AUTH_ERROR=/please\s+sign\s+in|not\s+authenticated|unauthenticated|authentication/i;
const DEFAULT_INTERVAL_MS=5*60*1000;
const DEFAULT_TIMEOUT_MS=15000;

function resolveAntigravityExecutable({env=process.env,exists=fs.existsSync,platform=process.platform}={}){
  if(platform!=='win32')return null;
  const pathValue=env.PATH||env.Path||'';
  for(const entry of pathValue.split(';')){
    const dir=entry.trim().replace(/^"(.*)"$/,'$1');
    if(!dir)continue;
    const candidate=path.join(dir,'agy.exe');
    try{if(exists(candidate))return candidate;}catch{}
  }
  const localAppData=env.LOCALAPPDATA;
  if(localAppData){
    const fallback=path.join(localAppData,'agy','bin','agy.exe');
    try{if(exists(fallback))return fallback;}catch{}
  }
  return null;
}

function parseResetAt(raw){
  const trimmed=raw.trim();
  if(!trimmed||trimmed.startsWith('1970-01-01'))return null;
  const parsed=Date.parse(trimmed);
  if(!Number.isFinite(parsed)||parsed<=0)return null;
  return trimmed;
}

function parseAntigravityUsage(stdout,stderr='',now=Date.now()){
  const combined=[stderr,stdout].filter(Boolean).join('\n');
  if(AUTH_ERROR.test(combined))return {error:'not_signed_in'};
  let fiveHourPercent=null,fiveHourResetAt=null,weeklyPercent=null,weeklyResetAt=null;
  let found=false;
  for(const rawLine of String(stdout||'').split(/\r?\n/)){
    const line=rawLine.trim();
    if(!line)continue;
    const parts=line.split('\t');
    if(parts.length<4)continue;
    const group=parts[0].trim().toLowerCase();
    if(group!=='gemini models')continue;
    const metric=parts[1].trim().toLowerCase();
    const pctMatch=/^(\d{1,3})%$/.exec(parts[2].trim());
    if(!pctMatch)continue;
    const percent=Number(pctMatch[1]);
    if(!Number.isInteger(percent)||percent<0||percent>100)continue;
    const resetAt=parseResetAt(parts[3]);
    if(metric==='five hour limit remaining'){
      fiveHourPercent=percent;fiveHourResetAt=resetAt;found=true;
    }else if(metric==='weekly limit remaining'){
      weeklyPercent=percent;weeklyResetAt=resetAt;found=true;
    }
  }
  if(!found)return {error:'failed'};
  return {fiveHourPercent,fiveHourResetAt,weeklyPercent,weeklyResetAt,checkedAt:now};
}

function runAgyUsage(executable,timeoutMs,signal){
  return new Promise((resolve,reject)=>{
    execFile(executable,['usage'],{encoding:'utf8',timeout:timeoutMs,windowsHide:true,maxBuffer:256*1024,signal},(error,stdout,stderr)=>{
      if(error){
        error.stdout=stdout;error.stderr=stderr;reject(error);return;
      }
      resolve({stdout:stdout||'',stderr:stderr||''});
    });
  });
}

function createAntigravityQuotaTracker({
  resolveExecutable=resolveAntigravityExecutable,
  execUsage=runAgyUsage,
  clock=Date.now,
  intervalMs=DEFAULT_INTERVAL_MS,
  timeoutMs=DEFAULT_TIMEOUT_MS,
}={}){
  let cached=null,lastAttemptAt=-Infinity,inFlight=null,closed=false,controller=null;
  function current(){
    if(!resolveExecutable())return {error:'not_installed'};
    return cached;
  }
  function refresh({force=false}={}){
    if(closed)return Promise.resolve(cached);
    const executable=resolveExecutable();
    if(!executable){
      cached={error:'not_installed'};
      return Promise.resolve(cached);
    }
    if(inFlight)return inFlight;
    const now=clock();
    if(!force&&now>=lastAttemptAt&&now-lastAttemptAt<intervalMs)return Promise.resolve(cached);
    lastAttemptAt=now;
    const abort=new AbortController();
    controller=abort;
    const work=(async()=>{
      try{
        const {stdout,stderr}=await execUsage(executable,timeoutMs,abort.signal);
        if(!closed)cached=parseAntigravityUsage(stdout,stderr,clock());
      }catch(error){
        if(!closed&&!abort.signal.aborted){
          const parsed=parseAntigravityUsage(error?.stdout||'',[error?.stderr||'',error?.message||''].filter(Boolean).join('\n'),clock());
          cached=parsed.error==='not_signed_in'?{error:'not_signed_in'}:{error:'failed'};
        }
      }finally{
        if(controller===abort)controller=null;
        if(inFlight===work)inFlight=null;
      }
      return cached;
    })();
    inFlight=work;
    return work;
  }
  function close(){
    closed=true;
    try{controller?.abort();}catch{}
    controller=null;
  }
  return {current,refresh,close};
}

module.exports={resolveAntigravityExecutable,parseAntigravityUsage,createAntigravityQuotaTracker};
