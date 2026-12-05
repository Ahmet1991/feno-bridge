const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{randomUUID}=require('node:crypto');
const {codexTaskDirectory,readRecord,records,runningRecords,requestCancel,pendingApprovals,respond,tailLogLines}=require('../electron/pc-codex-task-files.cjs');
const {RuntimeSupervisor}=require('../electron/runtime-supervisor.cjs');
test('activity accepts fresh live running task, excludes stale, dead, reused PID and terminal records',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-codex-activity-')),directory=codexTaskDirectory(root),now=Date.now();
  const files={assertPrivatePath(){},readPrivateFile:p=>fs.readFileSync(p),writePrivateAtomic:(p,b)=>fs.writeFileSync(p,b),
    inspectProcess:pid=>({state:pid===1?'dead':'alive',startTime:'live'})};
  function add(overrides){const taskId=randomUUID(),folder=path.join(directory,taskId);fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'state.json'),JSON.stringify({taskId,title:'fixture',state:'running',pid:2,pidStartedAt:'live',startedAt:now-1000,updatedAt:now,endedAt:null,subagentsStarted:2,...overrides}));return taskId;}
  try{
    const live=add({}),stale=add({updatedAt:now-45000});add({pid:1});add({pidStartedAt:'old'});add({state:'completed'});add({state:'queued'});
    assert.deepEqual(runningRecords(files,directory,now).map(r=>r.taskId),[live]);
    requestCancel(files,directory,live,now);assert.equal(fs.readFileSync(path.join(directory,live,'cancel.request'),'utf8'),'cancel');
    assert.throws(()=>requestCancel(files,directory,stale,now),/pc_codex_task_not_found/);
    const pending=add({state:'queued',pid:null});const request={taskId:pending,title:'fixture',projectRoot:root,maxSubagents:2,timeoutMinutes:60,promptPreview:'task',expiresAt:now+120000};
    fs.writeFileSync(path.join(directory,pending,'approval.request'),JSON.stringify(request));
    assert.deepEqual(pendingApprovals(files,directory,now),[request]);assert.equal(respond(files,directory,request,false,now),true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory,pending,'approval.response'))),{taskId:pending,approved:false});
    assert.equal(respond(files,directory,request,true,now),false);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('supervisor does not drain proxy while a chat Codex task is active',async()=>{
  const calls=[];let count=1;
  const receiver={activeCodexTaskCount:()=>count,control:async(_config,method)=>{calls.push(method);return {accepting_turns:false,active_http_turns:0,active_browser_turns:0};}};
  await assert.rejects(RuntimeSupervisor.prototype.acquireDrain.call(receiver,{},1),/active chat Codex tasks/);
  assert.deepEqual(calls,[]);count=0;
  assert.equal(await RuntimeSupervisor.prototype.acquireDrain.call(receiver,{},100),true);assert.deepEqual(calls,['drain']);
});

test('task records accept legacy state and validate optional resume metadata',()=>{
  const id=randomUUID(),sessionId=randomUUID();
  const record={taskId:id,title:'fixture',state:'running',pid:123,startedAt:1,updatedAt:2,endedAt:null,subagentsStarted:0};
  const read=(value)=>readRecord({readPrivateFile:()=>Buffer.from(JSON.stringify(value))},'fixture',id);
  assert.deepEqual(read(record),record);
  assert.deepEqual(read({...record,sessionId,attempts:2}),{...record,sessionId,attempts:2});
  assert.deepEqual(read({...record,resultSeenAt:3}),{...record,resultSeenAt:3});
  assert.deepEqual(read({...record,timeoutMinutes:240}),{...record,timeoutMinutes:240});
  assert.deepEqual(read({...record,worker:'codex'}),{...record,worker:'codex'});
  assert.deepEqual(read({...record,worker:'antigravity'}),{...record,worker:'antigravity'});
  assert.deepEqual(read({...record,activity:'Dosya okunuyor: README.md',activityAt:5}),{...record,activity:'Dosya okunuyor: README.md',activityAt:5});
  for(const invalid of [{worker:'gemini'},{worker:123},{activity:123},{activity:'x'.repeat(201)},{activityAt:-1},{activityAt:1.5},{activityAt:'5'},{timeoutMinutes:0},{timeoutMinutes:241},{timeoutMinutes:'60'},{timeoutMinutes:1.5},{resultSeenAt:-1},{resultSeenAt:'3'},{resultSeenAt:1.5},{sessionId:42},{sessionId:'missing'},{attempts:-1},{attempts:0.5},{attempts:'1'}]){
    assert.throws(()=>read({...record,...invalid}),/Invalid Codex task record/);
  }
});

test('activity reads task history in one protected batch and approvals only read candidates',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-codex-batch-'));
  const directory=codexTaskDirectory(root),now=Date.now(),reads=[],batches=[];
  const files={assertPrivatePath(){},inspectProcess:()=>({state:'alive',startTime:'live'}),
    readPrivateFile(target){reads.push(target);return fs.readFileSync(target);},
    readPrivateFiles(targets){
      batches.push(targets);
      return targets.map(target=>fs.existsSync(target)?fs.readFileSync(target):null);
    }};
  function add(state){
    const taskId=randomUUID(),folder=path.join(directory,taskId);
    fs.mkdirSync(folder,{recursive:true});
    if(state)fs.writeFileSync(path.join(folder,'state.json'),JSON.stringify({taskId,title:'fixture',state,
      pid:state==='queued'?null:2,pidStartedAt:'live',startedAt:now-1000,updatedAt:now,endedAt:null,subagentsStarted:0}));
    return taskId;
  }
  try{
    for(let i=0;i<30;i++)add('completed');
    const live=add('running');add();
    const pending=add('queued');
    const request={taskId:pending,title:'fixture',projectRoot:root,maxSubagents:3,timeoutMinutes:30,promptPreview:'test',expiresAt:now+60000};
    const requestPath=path.join(directory,pending,'approval.request');
    fs.writeFileSync(requestPath,JSON.stringify(request));
    assert.deepEqual(runningRecords(files,directory,now).map(r=>r.taskId),[live]);
    assert.deepEqual(reads,[]);
    assert.deepEqual(batches.map(batch=>batch.length),[32]);
    assert.deepEqual(pendingApprovals(files,directory,now),[request]);
    // The queued record was read in the batch above and is unchanged, so only the request file is read.
    assert.deepEqual(reads,[requestPath]);
    // Listing again reads nothing: unchanged records come from memory and the directory check is reused.
    runningRecords(files,directory,now);assert.equal(batches.length,1);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('a changed task record is read again and a removed one is dropped from memory',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-codex-cache-'));
  const directory=codexTaskDirectory(root),now=Date.now(),batches=[];let asserts=0;
  const files={assertPrivatePath(){asserts++;},inspectProcess:()=>({state:'alive',startTime:'live'}),
    readPrivateFile:target=>fs.readFileSync(target),
    readPrivateFiles(targets){batches.push(targets.length);return targets.map(target=>fs.existsSync(target)?fs.readFileSync(target):null);}};
  const taskId=randomUUID(),folder=path.join(directory,taskId),target=path.join(folder,'state.json');
  const write=state=>fs.writeFileSync(target,JSON.stringify({taskId,title:'fixture',state,pid:2,pidStartedAt:'live',startedAt:now-1000,updatedAt:now,endedAt:state==='running'?null:now,subagentsStarted:0}));
  try{
    fs.mkdirSync(folder,{recursive:true});write('running');
    assert.equal(records(files,directory)[0].state,'running');
    write('completed');
    assert.equal(records(files,directory)[0].state,'completed');
    assert.deepEqual(batches,[1,1]);
    fs.rmSync(folder,{recursive:true,force:true});
    assert.deepEqual(records(files,directory),[]);
    assert.ok(asserts>=1&&asserts<=3);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('tailLogLines returns the last N lines and refreshes only when log.txt changes',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-codex-tail-'));
  const directory=codexTaskDirectory(root),taskId=randomUUID(),folder=path.join(directory,taskId),logPath=path.join(folder,'log.txt');
  let reads=0;
  const files={readPrivateFile:target=>{reads++;return fs.readFileSync(target);}};
  try{
    fs.mkdirSync(folder,{recursive:true});
    assert.deepEqual(tailLogLines(files,directory,taskId,30),[]);
    fs.writeFileSync(logPath,Array.from({length:40},(_,i)=>`satır ${i+1}`).join('\n')+'\n','utf8');
    const first=tailLogLines(files,directory,taskId,30);
    assert.equal(first.length,30);assert.equal(first[0],'satır 11');assert.equal(first[29],'satır 40');assert.equal(reads,1);
    const second=tailLogLines(files,directory,taskId,30);
    assert.deepEqual(second,first);assert.equal(reads,1);
    fs.writeFileSync(logPath,'yeni satır\n','utf8');
    assert.deepEqual(tailLogLines(files,directory,taskId,30),['yeni satır']);assert.equal(reads,2);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
