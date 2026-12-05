"use strict";
const fs=require('node:fs'),path=require('node:path');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const codexTaskDirectory=runtimeDirectory=>path.join(runtimeDirectory,'codex-tasks');
const taskPath=(directory,id,name)=>{
  if(!UUID.test(id))throw Error('pc_codex_task_not_found');
  return path.join(directory,id,name);
};
const readJson=(files,target)=>JSON.parse(files.readPrivateFile(target,16384).toString('utf8'));
// 01.12: every private read and directory check starts a verifying helper process, and the launcher's
// 2 s heartbeat listed and read every task record that way, blocking its main thread for seconds on a
// loaded PC. A record whose file is unchanged (same size and times) is served from memory, the task
// directory is re-verified when it changes or once a minute, and a live process is re-inspected every 10 s.
const caches=new WeakMap(),DIRECTORY_CHECK_MS=60000,PROCESS_CHECK_MS=10000;
function cacheFor(files){let c=caches.get(files);if(!c){c={directories:new Map(),records:new Map(),processes:new Map(),logs:new Map()};caches.set(files,c);}return c;}
const signature=st=>st.size+':'+st.mtimeMs+':'+st.ctimeMs+':'+st.ino;
function statSignature(target){try{return signature(fs.statSync(target));}catch{return null;}}
function readRecord(files,directory,id){
  const target=taskPath(directory,id,'state.json'),c=cacheFor(files),sig=statSignature(target),hit=c.records.get(target);
  if(sig&&hit&&hit.sig===sig)return validateRecord(JSON.parse(hit.json),id);
  const record=validateRecord(readJson(files,target),id);
  if(sig)c.records.set(target,{sig,json:JSON.stringify(record)});
  return record;
}
function validateRecord(r,id){
  if(r.taskId!==id||typeof r.title!=='string'||r.title.length<1||r.title.length>80
    ||!['queued','running','completed','failed','cancelled','timed_out','interrupted'].includes(r.state)
    ||!(r.pid===null||(Number.isSafeInteger(r.pid)&&r.pid>0))
    ||!Number.isSafeInteger(r.startedAt)||!Number.isSafeInteger(r.updatedAt)
    ||!(r.endedAt===null||Number.isSafeInteger(r.endedAt))
    ||!Number.isSafeInteger(r.subagentsStarted)||r.subagentsStarted<0
    ||(r.sessionId!==undefined&&(typeof r.sessionId!=='string'||!UUID.test(r.sessionId)))
    ||(r.attempts!==undefined&&(!Number.isSafeInteger(r.attempts)||r.attempts<0))
    ||(r.sourceSession!==undefined&&(typeof r.sourceSession!=='string'||!/^[a-f0-9]{64}$/.test(r.sourceSession)))
    ||(r.resultSeenAt!==undefined&&(!Number.isSafeInteger(r.resultSeenAt)||r.resultSeenAt<0))
    ||(r.timeoutMinutes!==undefined&&(!Number.isInteger(r.timeoutMinutes)||r.timeoutMinutes<1||r.timeoutMinutes>240))
    ||(r.worker!==undefined&&r.worker!=='codex'&&r.worker!=='antigravity')
    ||(r.activity!==undefined&&(typeof r.activity!=='string'||r.activity.length>200))
    ||(r.activityAt!==undefined&&(!Number.isSafeInteger(r.activityAt)||r.activityAt<0))
    ||(r.logFirstCursor!==undefined&&(!Number.isSafeInteger(r.logFirstCursor)||r.logFirstCursor<0)))throw Error('Invalid Codex task record');
  return r;
}
function taskIds(files,directory){
  if(!fs.existsSync(directory))return [];
  const c=cacheFor(files),sig=statSignature(directory),hit=c.directories.get(directory),now=Date.now();
  if(!sig||!hit||hit.sig!==sig||now<hit.at||now-hit.at>=DIRECTORY_CHECK_MS){
    files.assertPrivatePath(directory,{directory:true});c.directories.set(directory,{sig,at:now});
  }
  return fs.readdirSync(directory,{withFileTypes:true}).filter(e=>e.isDirectory()&&UUID.test(e.name)).map(e=>e.name);
}
function records(files,directory){
  const ids=taskIds(files,directory),c=cacheFor(files);
  const targets=ids.map(id=>taskPath(directory,id,'state.json')),sigs=targets.map(statSignature);
  for(const key of c.records.keys())if(key.startsWith(directory)&&!targets.includes(key))c.records.delete(key);
  // A folder without a state file (still being created) has nothing to read.
  const stale=ids.map((id,i)=>i).filter(i=>sigs[i]&&c.records.get(targets[i])?.sig!==sigs[i]);
  // Keep task history from blocking the launcher's consent heartbeat with a helper process per record.
  const batch=stale.length&&files.readPrivateFiles?files.readPrivateFiles(stale.map(i=>targets[i]),16384):null;
  stale.forEach((i,k)=>{
    try{
      const record=batch?(batch[k]===null?null:validateRecord(JSON.parse(batch[k].toString('utf8')),ids[i])):readRecord(files,directory,ids[i]);
      if(record&&sigs[i])c.records.set(targets[i],{sig:sigs[i],json:JSON.stringify(record)});
      else c.records.delete(targets[i]);
    }catch{c.records.delete(targets[i]);}
  });
  return ids.flatMap((id,i)=>{
    const hit=c.records.get(targets[i]);
    try{return hit&&hit.sig===sigs[i]?[validateRecord(JSON.parse(hit.json),id)]:[];}catch{return [];}
  });
}
function runningRecords(files,directory,now=Date.now()){
  return records(files,directory).filter(r=>{
    if(r.state!=='running'||r.pid===null||r.updatedAt>now||now-r.updatedAt>=45000)return false;
    try{
      const c=cacheFor(files),key=r.pid+':'+(r.pidStartedAt??''),hit=c.processes.get(key);
      const p=hit&&now>=hit.at&&now-hit.at<PROCESS_CHECK_MS?hit.process:files.inspectProcess(r.pid);
      if(p.state==='alive')c.processes.set(key,{at:hit&&hit.process===p?hit.at:now,process:p});else c.processes.delete(key);
      return p.state==='alive'&&(!r.pidStartedAt||r.pidStartedAt===p.startTime);
    }catch{return false;}
  });
}
function requestCancel(files,directory,id,now=Date.now()){
  if(!runningRecords(files,directory,now).some(r=>r.taskId===id))throw Error('pc_codex_task_not_found');
  files.writePrivateAtomic(taskPath(directory,id,'cancel.request'),Buffer.from('cancel'));
}
function pendingApproval(files,directory,id,now){
  try{
    const requestPath=taskPath(directory,id,'approval.request');
    if(!fs.existsSync(requestPath)||fs.existsSync(taskPath(directory,id,'approval.response')))return [];
    const r=readRecord(files,directory,id);
    if(r.state!=='queued')return [];
    const q=readJson(files,requestPath);
    if(q.taskId!==r.taskId||q.title!==r.title||typeof q.projectRoot!=='string'||q.projectRoot.length>4096
      ||(q.worker!==undefined&&q.worker!=='codex'&&q.worker!=='antigravity')
      ||typeof q.promptPreview!=='string'||q.promptPreview.length>1200
      ||!Number.isInteger(q.maxSubagents)||q.maxSubagents<0||q.maxSubagents>4
      ||!Number.isInteger(q.timeoutMinutes)||q.timeoutMinutes<1||q.timeoutMinutes>240
      ||!Number.isSafeInteger(q.expiresAt)||q.expiresAt<=now||q.expiresAt>now+120000)return [];
    return [q];
  }catch{return [];}
}
function pendingApprovals(files,directory,now=Date.now()){
  return taskIds(files,directory).flatMap(id=>pendingApproval(files,directory,id,now));
}
function respond(files,directory,request,approved,now=Date.now()){
  if(!fs.existsSync(directory))return false;
  files.assertPrivatePath(directory,{directory:true});
  if(!pendingApproval(files,directory,request.taskId,now).some(q=>q.expiresAt===request.expiresAt))return false;
  files.writePrivateAtomic(taskPath(directory,request.taskId,'approval.response'),Buffer.from(JSON.stringify({taskId:request.taskId,approved:approved===true})));
  return true;
}
function tailLogLines(files,directory,id,maxLines=30){
  const target=taskPath(directory,id,'log.txt');
  if(!fs.existsSync(target))return [];
  const limit=Math.max(1,Math.min(200,Number.isInteger(maxLines)?maxLines:30));
  const c=cacheFor(files),sig=statSignature(target),hit=c.logs.get(target);
  if(sig&&hit&&hit.sig===sig&&hit.limit>=limit)return hit.lines.slice(-limit);
  const content=files.readPrivateFile(target,2*1024*1024).toString('utf8');
  const all=content?(content.endsWith('\n')?content.slice(0,-1):content).split('\n'):[];
  const lines=all.slice(-limit);
  if(sig)c.logs.set(target,{sig,limit,lines});
  return [...lines];
}
module.exports={codexTaskDirectory,readRecord,records,runningRecords,requestCancel,pendingApprovals,respond,tailLogLines};
