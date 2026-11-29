"use strict";
const fs=require('node:fs'),path=require('node:path');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const codexTaskDirectory=runtimeDirectory=>path.join(runtimeDirectory,'codex-tasks');
const taskPath=(directory,id,name)=>{
  if(!UUID.test(id))throw Error('pc_codex_task_not_found');
  return path.join(directory,id,name);
};
const readJson=(files,target)=>JSON.parse(files.readPrivateFile(target,16384).toString('utf8'));
function readRecord(files,directory,id){
  return validateRecord(readJson(files,taskPath(directory,id,'state.json')),id);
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
    ||(r.logFirstCursor!==undefined&&(!Number.isSafeInteger(r.logFirstCursor)||r.logFirstCursor<0)))throw Error('Invalid Codex task record');
  return r;
}
function taskIds(files,directory){
  if(!fs.existsSync(directory))return [];
  files.assertPrivatePath(directory,{directory:true});
  return fs.readdirSync(directory,{withFileTypes:true}).filter(e=>e.isDirectory()&&UUID.test(e.name)).map(e=>e.name);
}
function records(files,directory){
  const ids=taskIds(files,directory);
  // Keep task history from blocking the launcher's consent heartbeat with a helper process per record.
  const batch=files.readPrivateFiles?.(ids.map(id=>taskPath(directory,id,'state.json')),16384);
  return ids.flatMap((id,index)=>{
    try{
      if(!batch)return [readRecord(files,directory,id)];
      return batch[index]===null?[]:[validateRecord(JSON.parse(batch[index].toString('utf8')),id)];
    }catch{return [];}
  });
}
function runningRecords(files,directory,now=Date.now()){
  return records(files,directory).filter(r=>{
    if(r.state!=='running'||r.pid===null||r.updatedAt>now||now-r.updatedAt>=45000)return false;
    try{const p=files.inspectProcess(r.pid);return p.state==='alive'&&(!r.pidStartedAt||r.pidStartedAt===p.startTime);}catch{return false;}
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
module.exports={codexTaskDirectory,readRecord,records,runningRecords,requestCancel,pendingApprovals,respond};
