"use strict";
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createAutoResume,conversation,pageOperation,chatProbeCode}=require('../electron/auto-resume.cjs');
const taskId='11111111-2222-4333-8444-555555555555',url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666';
const sourceSession='a'.repeat(64),otherSession='b'.repeat(64);
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'feno-auto-resume-')),directory=path.join(root,'resume'),taskDirectory=path.join(root,'tasks'),taskPath=path.join(taskDirectory,taskId,'state.json');
  fs.mkdirSync(path.dirname(taskPath),{recursive:true});
  const reads=[];const files={readPrivateFile:p=>{reads.push(p);return fs.readFileSync(p);},assertPrivatePath(){},ensurePrivateDirectory:p=>fs.mkdirSync(p,{recursive:true}),writePrivateAtomic:(p,v)=>{fs.writeFileSync(p+'.tmp',v);fs.renameSync(p+'.tmp',p);}};
  let record={taskId,title:'test task',state:'running',pid:123,startedAt:1,updatedAt:2,endedAt:null,subagentsStarted:3,timeoutMinutes:45};
  fs.writeFileSync(taskPath,JSON.stringify(record));
  let authorized=true,inspect='ready',send='clicked',verify='observed',commands=[],tabs=[7],brokenTabs=[],sleepingTabs=[],now=10;const wakes=[],opens=[];let inspectSize;
  const options={files,directory,taskDirectory,isAuthorized:()=>authorized,clock:()=>now,intervalMs:20,command:async(action,args)=>{
    if(action==='tabs')return {ok:true,data:{windows:[{tabs:[...tabs.map(tabId=>({tabId,domain:'chatgpt.com'})),...sleepingTabs.map(tabId=>({tabId,domain:'chatgpt.com',sleeping:true}))]}]}};
    if(action==='open'){opens.push(args.url);return {ok:true,data:{tabId:11,domain:'chatgpt.com'}};}
    if(action==='keep_awake'){wakes.push(args.tabId);sleepingTabs=sleepingTabs.filter(id=>id!==args.tabId);tabs=[...tabs,args.tabId];return {ok:true,data:{domain:'chatgpt.com',woke:true}};}
    assert.equal(action,'js');assert.ok(args.code.includes(url));
    if(args.code.startsWith('location.href === ')){
      if(brokenTabs.includes(args.tabId))throw Error('tab connection lost');
      return {ok:true,data:{json:String(tabs.includes(args.tabId))}};
    }
    if(!tabs.includes(args.tabId))return {ok:false,code:'pc_chrome_tab_not_found'};
    const payload=JSON.parse(args.code.slice(args.code.lastIndexOf(')(')+2,-1));
    commands.push(payload);
    if(payload.phase==='send'&&send==='throw')throw Error('lost response');
    const value=v=>typeof v==='function'?v():v;
    return {ok:true,data:{json:JSON.stringify({state:payload.phase==='inspect'?value(inspect):payload.phase==='prepare'?'prepared':payload.phase==='send'?send:value(verify),...(payload.phase==='inspect'&&inspectSize!==undefined?{size:inspectSize}:{})})}};
  }};
  const instances=[];const make=()=>{const s=createAutoResume(options);instances.push(s);return s;};
  t.after(()=>{instances.forEach(s=>s.close());fs.rmSync(root,{recursive:true,force:true});});
  return {make,commands,arm:(s,followConversation=false)=>s.arm({taskId,tabId:7,url,confirmed:true,followConversation}),
    binding:(id=taskId)=>JSON.parse(fs.readFileSync(path.join(directory,'bindings',id+'.json'),'utf8')),
    saveBinding:(b,id=taskId)=>fs.writeFileSync(path.join(directory,'bindings',id+'.json'),JSON.stringify(b)),
    setSource:source=>{record={...record,sourceSession:source};fs.writeFileSync(taskPath,JSON.stringify(record));},
    addTask:(taskId,sourceSession,startedAt)=>{const target=path.join(taskDirectory,taskId,'state.json');fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.writeFileSync(target,JSON.stringify({...record,taskId,sourceSession,state:'completed',startedAt,updatedAt:startedAt+1,endedAt:startedAt+1}));},
    setClock:value=>now=value,
    complete:(state='completed',resultSeenAt)=>{record={...record,state,endedAt:3,...(resultSeenAt===undefined?{}:{resultSeenAt})};fs.writeFileSync(taskPath,JSON.stringify(record));},
    setAuthorized:v=>authorized=v,setInspect:v=>inspect=v,setSend:v=>send=v,setVerify:v=>verify=v,setTabs:v=>tabs=v,setBrokenTabs:v=>brokenTabs=v,setSleepingTabs:v=>sleepingTabs=v,setInspectSize:v=>inspectSize=v,wakes,opens,reads};
}
test('only the automatic armer binds a task that already ended unseen, and the result is then delivered',async t=>{
  const f=fixture(t),s=f.make();f.setSource(sourceSession);f.complete('failed');
  assert.throws(()=>f.arm(s),/auto_resume_task_not_active/);
  assert.throws(()=>s.arm({taskId,tabId:7,url,confirmed:true,allowEnded:true}),/auto_resume_task_not_active/);
  assert.equal(s.arm({taskId,tabId:7,url,confirmed:true,automatic:true,allowEnded:true}).delivery,'pending');
  await s.run();
  assert.ok(f.commands.some(c=>c.phase==='send'));
  assert.equal(f.binding().delivery,'delivered');
});
test('a task already read by the chat is never bound after it ended',t=>{
  const f=fixture(t),s=f.make();f.setSource(sourceSession);f.complete('failed',5);
  assert.throws(()=>s.arm({taskId,tabId:7,url,confirmed:true,automatic:true,allowEnded:true}),/auto_resume_task_not_active/);
});
test('explicit binding and exact conversation validation',t=>{
  const f=fixture(t),s=f.make();assert.throws(()=>s.arm({taskId,tabId:7,url,confirmed:false}));assert.throws(()=>conversation('https://evil.example/c/'+taskId));assert.equal(f.arm(s).delivery,'pending');
});
test('new binding expires at task start plus timeout and two hours, never creates follow',t=>{
  const f=fixture(t),s=f.make();f.setSource(sourceSession);f.setClock(60000);
  const granted=f.arm(s,true);
  assert.equal(granted.expiresAt,1+45*60000+2*3600000);
  assert.equal(granted.followingUntil,undefined);assert.equal(f.binding().follow,undefined);
});
test('legacy opted-in ChatGPT session binding remains readable and follows only its own session',async t=>{
  const f=fixture(t),s=f.make();f.setSource(sourceSession);f.arm(s);
  f.saveBinding({...f.binding(),expiresAt:10+4*3600000,follow:{session:sourceSession,after:10}});
  const granted=s.status();
  assert.equal(typeof granted.followingUntil,'number');
  assert.equal(JSON.stringify(granted).includes(sourceSession),false);
  f.complete();await s.run();s.close();
  const older='71111111-2222-4333-8444-555555555555',wrong='81111111-2222-4333-8444-555555555555';
  const nextId='91111111-2222-4333-8444-555555555555';
  f.addTask(older,sourceSession,9);f.addTask(wrong,otherSession,12);f.addTask(nextId,sourceSession,13);
  f.setClock(18);
  const restarted=f.make();await restarted.run();await restarted.run();
  const sends=f.commands.filter(x=>x.phase==='send');
  assert.equal(sends.length,2);
  assert.match(sends[1].message,new RegExp(nextId));
  // 04.12: the user's standing order is to keep going: task list, progress percentage, next item.
  assert.match(sends[1].message,/güncel iş listesi/);assert.match(sends[1].message,/genel ilerleme yüzdesi/);
  // The notice grants nothing itself; only the user's own earlier instruction lets the chat move on.
  assert.match(sends[1].message,/onay bekleme ve durma/);assert.match(sends[1].message,/sıradaki işe hemen devam et/);
  assert.match(sends[1].message,/Yalnız canlı sisteme, ödemeye, veri silmeye/);
  assert.equal(sends[1].url,url);
  assert.equal(restarted.status().taskId,nextId);
  const afterExpiry='a1111111-2222-4333-8444-555555555555';
  f.addTask(afterExpiry,sourceSession,19);f.setClock(granted.followingUntil);
  await restarted.run();assert.equal(f.commands.filter(x=>x.phase==='send').length,2);
});
test('the existing one-task confirmation does not follow additional tasks from the same session',async t=>{
  const f=fixture(t),s=f.make();f.setSource(sourceSession);f.arm(s);f.complete();await s.run();
  f.addTask('91111111-2222-4333-8444-555555555555',sourceSession,13);f.setClock(18);await s.run();
  assert.equal(f.commands.filter(x=>x.phase==='send').length,1);
});
test('real task record transition sends once and persists across service restart',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);await s.run();assert.equal(f.commands.length,0);
  f.complete();await s.run();assert.equal(s.status().delivery,'delivered');s.close();
  const next=f.make();await next.run();assert.equal(f.commands.filter(x=>x.phase==='send').length,1);
});
test('an incomplete task sends one failure notification to the armed conversation',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete('failed');await s.run();await s.run();
  assert.equal(s.status().delivery,'delivered');
  const sends=f.commands.filter(x=>x.phase==='send');assert.equal(sends.length,1);
  assert.equal(sends[0].url,url);assert.match(sends[0].message,/Durum: failed/);
  assert.match(sends[0].message,/Eksik veya başarısız işi tamamlandı sayma/);
});
test('wrong or busy conversation defers sending; revocation prevents polling',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setInspect('wrong_chat');await s.run();assert.equal(s.status().delivery,'pending');assert.equal(f.commands.length,1);
  f.setAuthorized(false);await s.run();assert.equal(f.commands.length,1);
});
test('uncertain send is reconciled after restart without sending again',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete('failed');f.setSend('throw');f.setVerify('unconfirmed');await s.run();
  assert.equal(s.status().delivery,'needs_review');s.close();
  // The editor no longer holds the exact notification, so nothing is clicked again.
  f.setSend('draft_changed');
  const next=f.make();await next.run();assert.equal(next.status().delivery,'needs_review');
  f.setTabs([8]);f.setVerify('observed');await next.run();
  assert.equal(next.status().delivery,'delivered');assert.equal(next.status().tabId,8);
  assert.equal(f.commands.filter(x=>x.phase==='send').length,2);
  assert.match(f.commands.find(x=>x.phase==='send').message,/Durum: failed/);
});
test('an uncertain send left unsent in the editor is clicked again and delivered',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setSend('throw');f.setVerify('unconfirmed');await s.run();
  assert.equal(s.status().delivery,'needs_review');
  // The exact notification still sits in the editor: the page clicks it, then the chat shows it.
  let verifies=0;f.setSend('clicked');f.setVerify(()=>++verifies>1?'observed':'unconfirmed');
  await s.run();
  assert.equal(s.status().delivery,'delivered');
  const sends=f.commands.filter(x=>x.phase==='send');
  assert.equal(sends.length,2);assert.equal(sends[0].message,sends[1].message);
  await s.run();assert.equal(f.commands.filter(x=>x.phase==='send').length,2);
});
test('an uncertain claim with nothing staged is queued again and sent once',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setSend('throw');f.setVerify('unconfirmed');await s.run();
  assert.equal(s.status().delivery,'needs_review');
  f.setSend('not_staged');await s.run();
  assert.equal(s.status().delivery,'pending');assert.equal(f.binding().eventId,null);
  f.setSend('clicked');f.setVerify('observed');await s.run();
  assert.equal(s.status().delivery,'delivered');
  assert.equal(f.commands.filter(x=>x.phase==='prepare').length,2);
});
test('pending event recovers a unique replacement tab, never an ambiguous one',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setTabs([8,9]);
  await s.run();assert.equal(s.status().delivery,'pending');assert.equal(f.commands.length,0);
  f.setTabs([8]);await s.run();assert.equal(s.status().tabId,8);assert.equal(s.status().delivery,'delivered');
  assert.equal(f.commands.filter(x=>x.phase==='send').length,1);
});
test('delivery finds the exact replacement conversation despite another tab throwing',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setTabs([9,8]);f.setBrokenTabs([9]);
  await s.run();await s.run();
  assert.equal(s.status().tabId,8);assert.equal(s.status().delivery,'delivered');
  assert.equal(f.commands.filter(x=>x.phase==='send').length,1);
});
test('disabled binding cannot send',async t=>{const f=fixture(t),s=f.make();f.arm(s);s.disable();f.complete();await s.run();assert.equal(f.commands.length,0);assert.equal(s.status().delivery,'disabled');});
test('page adapter stages draft and clicks only the exact notification after button appears',async()=>{
  const oldDoc=global.document,oldLoc=global.location;let clicks=0,available=false,turnState='complete';
  const msg='[FENO AUTO RESUME] EVENT_123 | Durum: completed';
  const editor={innerText:'',getBoundingClientRect:()=>({width:100,height:20}),focus(){}};
  const body={innerText:'Yanıt tamamlandı'};
  // A submitted message leaves the editor and appears on the page.
  const button={disabled:false,getBoundingClientRect:()=>({width:20,height:20}),getAttribute:k=>k==='aria-label'?'Gönder':null,click(){clicks++;editor.innerText='';body.innerText+=' '+msg;}};
  global.location={href:url};global.document={body,
    querySelectorAll:s=>s.startsWith('[contenteditable')?[editor]:s==='[data-talvt-turn-state]'?[{getAttribute:()=>turnState}]:s==='button'&&available?[button]:[],
    execCommand:(cmd,ui,value)=>{editor.innerText=value;return false;}};
  try{
    const args={url,marker:'EVENT_123',message:msg};
    turnState='streaming';assert.equal((await pageOperation({...args,phase:'inspect'})).state,'busy_or_unknown');
    turnState='complete';
    assert.equal((await pageOperation({...args,phase:'inspect'})).state,'ready');
    // Nothing staged and nothing on the page: the send phase reports it instead of a changed draft.
    assert.equal((await pageOperation({...args,phase:'send'})).state,'not_staged');assert.equal(clicks,0);
    assert.equal((await pageOperation({...args,phase:'prepare'})).state,'prepared');
    assert.equal((await pageOperation({...args,phase:'send'})).state,'send_unavailable');assert.equal(clicks,0);
    available=true;editor.innerText='user draft';assert.equal((await pageOperation({...args,phase:'send'})).state,'draft_changed');assert.equal(clicks,0);
    editor.innerText=msg;assert.equal((await pageOperation({...args,phase:'send'})).state,'clicked');assert.equal(clicks,1);
    assert.equal((await pageOperation({...args,phase:'send'})).state,'draft_changed');assert.equal(clicks,1);
  }finally{global.document=oldDoc;global.location=oldLoc;}
});
test('acknowledged not-clicked state is retried; uncertain send is not',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setSend('send_unavailable');
  const run=s.run();setTimeout(()=>f.setSend('clicked'),500);await run;
  assert.equal(s.status().delivery,'delivered');assert.equal(f.commands.filter(x=>x.phase==='send').length,2);
});

test('terminal result already seen in chat is delivered without Chrome commands',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete('completed',10);await s.run();
  assert.equal(s.status().delivery,'delivered');assert.equal(f.commands.length,0);
});
test('wait result arriving during inspection prevents preparing or sending the notification',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();
  f.setInspect(()=>{f.complete('completed',10);return 'ready';});await s.run();
  assert.equal(s.status().delivery,'delivered');assert.deepEqual(f.commands.map(x=>x.phase),['inspect']);
});
test('automatic probe reports only the canonical URL candidate and the same visible Stop criterion',async()=>{
  const oldDoc=global.document,oldLoc=global.location;
  let visible=false;const stop={getBoundingClientRect:()=>({width:visible?10:0,height:10}),getAttribute:k=>k==='aria-label'?'Durdur':null};
  global.location={href:url};global.document={querySelectorAll:s=>s==='button'?[stop]:[]};
  try{assert.deepEqual(await eval(chatProbeCode()),{url,busy:false});visible=true;assert.deepEqual(await eval(chatProbeCode()),{url,busy:true});}
  finally{global.document=oldDoc;global.location=oldLoc;}
});
test('a task receipt in any assistant reply of the chat is found, also inside markdown',async()=>{
  const oldDoc=global.document,oldLoc=global.location;
  const msg=innerText=>({innerText,getBoundingClientRect:()=>({width:10,height:10})});
  let messages=[msg('Görev başlatılıyor.'),msg('Latest message without a receipt')];
  global.location={href:url};global.document={querySelectorAll:selector=>selector.includes('[data-content-search-unit-key$=":assistant"]')?messages:[]};
  try{
    assert.equal((await pageOperation({phase:'probe',taskId})).receipt,false);
    messages=[msg('Görev kimliği yok: FENO_GOREV 11111111-0000-4000-8000-000000000000'),msg('Sonraki mesaj')];
    assert.equal((await pageOperation({phase:'probe',taskId})).receipt,false);
    messages=[msg('Görev başladı.\n**FENO_GOREV:** `'+taskId.toUpperCase()+'`'),msg('Ara durum: alt ajanlar çalışıyor.')];
    assert.deepEqual(await pageOperation({phase:'probe',taskId}),{url,busy:false,receipt:true});
  }finally{global.document=oldDoc;global.location=oldLoc;}
});
test('successful manual and automatic bindings remember the canonical chat; pending cannot be replaced',t=>{
  const f=fixture(t),s=f.make();f.setSource(sourceSession);f.arm(s);
  assert.equal(s.rememberedConversation(sourceSession),url);
  assert.throws(()=>s.arm({taskId,tabId:8,url,confirmed:true,automatic:true}),/auto_resume_binding_exists/);
  assert.equal(s.status().tabId,7);s.disable();
  const automatic=s.arm({taskId,tabId:8,url,confirmed:true,automatic:true});
  assert.equal(automatic.automatic,true);assert.equal(s.rememberedConversation(sourceSession),url);
  f.setClock(31*24*60*60*1000);assert.equal(s.rememberedConversation(sourceSession),undefined);
});
test('a chat inside a ChatGPT project keeps its project URL; other paths stay rejected',()=>{
  const id='6b06d8fb-671c-83eb-ab6c-57d9144a84e1',project='/g/g-p-6b04a7d8ab50819196bb7a89f144ceba-proje-calismalari';
  assert.equal(conversation('https://chatgpt.com'+project+'/c/'+id),'https://chatgpt.com'+project+'/c/'+id);
  assert.equal(conversation('https://chatgpt.com'+project+'/c/'+id.toUpperCase()+'/'),'https://chatgpt.com'+project+'/c/'+id);
  assert.equal(conversation('https://chatgpt.com/c/'+id),'https://chatgpt.com/c/'+id);
  for(const bad of ['https://chatgpt.com/g/g-abc/c/'+id,'https://chatgpt.com/g/g-p-6b04a7d8ab50819196bb7a89f144ceba/project','https://chatgpt.com'+project+'/c/'+id+'?x=1',
    'https://chatgpt.com/x'+project+'/c/'+id,'https://evil.example'+project+'/c/'+id])assert.throws(()=>conversation(bad),/invalid_auto_resume_chat/);
});

// Concurrent Codex tasks: each task keeps its own binding and reports to its own chat.
const otherTask='21111111-2222-4333-8444-555555555555',otherUrl='https://chatgpt.com/c/32222222-3333-4444-8555-666666666666';
function concurrentFixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'feno-auto-resume-multi-')),directory=path.join(root,'resume'),taskDirectory=path.join(root,'tasks');
  const files={readPrivateFile:p=>fs.readFileSync(p),assertPrivatePath(){},ensurePrivateDirectory:p=>fs.mkdirSync(p,{recursive:true}),writePrivateAtomic:(p,v)=>{fs.writeFileSync(p+'.tmp',v);fs.renameSync(p+'.tmp',p);}};
  const write=(id,patch)=>{const target=path.join(taskDirectory,id,'state.json');fs.mkdirSync(path.dirname(target),{recursive:true});
    const prior=fs.existsSync(target)?JSON.parse(fs.readFileSync(target,'utf8')):{taskId:id,title:'t',state:'running',pid:1,startedAt:1,updatedAt:2,endedAt:null,subagentsStarted:0,timeoutMinutes:45};
    fs.writeFileSync(target,JSON.stringify({...prior,...patch}));};
  write(taskId,{});write(otherTask,{});
  const chats={7:url,8:otherUrl},inspect={},commands=[],events=[];
  const options={files,directory,taskDirectory,isAuthorized:()=>true,clock:()=>10,intervalMs:20,audit:e=>events.push(e),command:async(action,args)=>{
    if(action==='tabs')return {ok:true,data:{windows:[{tabs:Object.keys(chats).map(id=>({tabId:Number(id),domain:'chatgpt.com'}))}]}};
    if(args.code.startsWith('location.href === '))return {ok:true,data:{json:String(args.code.includes(chats[args.tabId]))}};
    const payload=JSON.parse(args.code.slice(args.code.lastIndexOf(')(')+2,-1));
    assert.equal(payload.url,chats[args.tabId]);
    commands.push({tabId:args.tabId,...payload});
    const state=payload.phase==='inspect'?(inspect[args.tabId]??{state:'ready'}):{state:payload.phase==='prepare'?'prepared':payload.phase==='send'?'clicked':'observed'};
    return {ok:true,data:{json:JSON.stringify(state)}};
  }};
  const instances=[];const make=()=>{const s=createAutoResume(options);instances.push(s);return s;};
  t.after(()=>{instances.forEach(s=>s.close());fs.rmSync(root,{recursive:true,force:true});});
  return {directory,make,write,inspect,commands,events};
}
test('two running tasks bind to their own chats and each result goes to its own chat',async t=>{
  const f=concurrentFixture(t),s=f.make();
  s.arm({taskId,tabId:7,url,confirmed:true});
  // A second task may be armed while the first binding is still pending.
  s.arm({taskId:otherTask,tabId:8,url:otherUrl,confirmed:true});
  assert.equal(s.statusAll().filter(b=>b.delivery==='pending').length,2);
  assert.ok(s.hasBinding(taskId)&&s.hasBinding(otherTask));
  f.write(otherTask,{state:'completed',endedAt:5});await s.run();
  const sends=f.commands.filter(c=>c.phase==='send');
  assert.equal(sends.length,1);assert.equal(sends[0].tabId,8);assert.match(sends[0].message,new RegExp(otherTask));
  assert.deepEqual(s.statusAll().map(b=>[b.taskId,b.delivery]).sort(),[[otherTask,'delivered'],[taskId,'pending']].sort());
  f.write(taskId,{state:'failed',endedAt:6});await s.run();
  const all=f.commands.filter(c=>c.phase==='send');
  assert.equal(all.length,2);assert.equal(all[1].tabId,7);assert.match(all[1].message,new RegExp(taskId));assert.match(all[1].message,/Durum: failed/);
});
test('one chat that is not ready does not hold back another task result',async t=>{
  const f=concurrentFixture(t),s=f.make();
  s.arm({taskId,tabId:7,url,confirmed:true});s.arm({taskId:otherTask,tabId:8,url:otherUrl,confirmed:true});
  f.inspect[7]={state:'busy_or_unknown',reason:'not_settled'};
  f.write(taskId,{state:'completed',endedAt:5});f.write(otherTask,{state:'completed',endedAt:5});
  await s.run();await s.run();
  assert.deepEqual(f.commands.filter(c=>c.phase==='send').map(c=>c.tabId),[8]);
  const waiting=s.statusAll().find(b=>b.taskId===taskId);
  assert.equal(waiting.delivery,'pending');assert.equal(waiting.waitingReason,'not_settled');assert.equal(typeof waiting.waitingSince,'number');
  // The reason is audited once when it appears, not on every poll.
  assert.equal(f.events.filter(e=>e.outcome==='waiting'&&e.stage==='not_settled').length,1);
  f.inspect[7]={state:'ready'};await s.run();
  assert.deepEqual(f.commands.filter(c=>c.phase==='send').map(c=>c.tabId),[8,7]);
  assert.equal(s.statusAll().find(b=>b.taskId===taskId).waitingReason,undefined);
});
test('a single binding file from before concurrent tasks is migrated and still delivered',async t=>{
  const f=concurrentFixture(t);
  fs.mkdirSync(f.directory,{recursive:true});
  fs.writeFileSync(path.join(f.directory,'binding.json'),JSON.stringify({version:1,taskId,tabId:7,url,expiresAt:10+3600000,delivery:'pending',eventId:null}));
  const s=f.make();
  assert.equal(s.status().taskId,taskId);
  assert.equal(fs.existsSync(path.join(f.directory,'binding.json')),false);
  assert.equal(fs.existsSync(path.join(f.directory,'bindings',taskId+'.json')),true);
  f.write(taskId,{state:'completed',endedAt:5});await s.run();
  assert.equal(s.status().delivery,'delivered');
  assert.equal(f.commands.filter(c=>c.phase==='send').length,1);
});
test('disable with a task id stops only that task; without one it stops all',t=>{
  const f=concurrentFixture(t),s=f.make();
  s.arm({taskId,tabId:7,url,confirmed:true});s.arm({taskId:otherTask,tabId:8,url:otherUrl,confirmed:true});
  s.disable(otherTask);
  assert.deepEqual(s.statusAll().map(b=>[b.taskId,b.delivery]).sort(),[[otherTask,'disabled'],[taskId,'pending']].sort());
  s.disable();assert.ok(s.statusAll().every(b=>b.delivery==='disabled'));
});
test('the page check names why a chat is not ready',async()=>{
  const oldDoc=global.document,oldLoc=global.location;
  let editors=[],buttons=[],turn='complete';
  const box=text=>({innerText:text,getBoundingClientRect:()=>({width:100,height:20})});
  global.location={href:url};global.document={body:{innerText:''},
    querySelectorAll:s=>s.startsWith('[contenteditable')?editors:s==='[data-talvt-turn-state]'?[{getAttribute:()=>turn}]:s==='button'?buttons:[]};
  const args={url,marker:'EVENT_9',phase:'inspect'};
  try{
    assert.deepEqual(await pageOperation(args),{state:'busy_or_unknown',reason:'no_editor'});
    editors=[box('')];buttons=[{getBoundingClientRect:()=>({width:10,height:10}),getAttribute:k=>k==='aria-label'?'Durdur':null}];
    assert.deepEqual(await pageOperation(args),{state:'busy_or_unknown',reason:'busy'});
    buttons=[];turn='streaming';
    assert.deepEqual(await pageOperation(args),{state:'busy_or_unknown',reason:'not_settled'});
    turn='complete';editors=[box('yarım taslak')];
    assert.deepEqual(await pageOperation(args),{state:'busy_or_unknown',reason:'draft'});
    editors=[box('')];
    assert.deepEqual(await pageOperation(args),{state:'ready'});
  }finally{global.document=oldDoc;global.location=oldLoc;}
});
test('a bound chat put to sleep is woken and the notification then delivered',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();
  // Memory Saver discarded the bound tab: it is listed asleep and its page cannot be read.
  f.setTabs([]);f.setSleepingTabs([7]);
  await s.run();
  assert.deepEqual(f.wakes,[7]);assert.equal(s.status().delivery,'pending');
  await s.run();
  assert.equal(s.status().delivery,'delivered');assert.equal(f.commands.filter(x=>x.phase==='send').length,1);
});
test('a bound chat open in no tab is reopened in the background, at most every five minutes, then delivered',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();
  // The bound tab now shows another chat and no tab has this one.
  f.setTabs([]);
  await s.run();assert.deepEqual(f.opens,[url]);assert.equal(s.status().delivery,'pending');
  await s.run();assert.deepEqual(f.opens,[url]);
  f.setTabs([11]);await s.run();
  assert.equal(s.status().tabId,11);assert.equal(s.status().delivery,'delivered');
  assert.equal(f.commands.filter(x=>x.phase==='send').length,1);
});
test('an unchanged binding is served from memory instead of a helper read each time',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);
  const bindingReads=()=>f.reads.filter(p=>p.includes('bindings')).length;
  const before=bindingReads();
  for(let i=0;i<20;i++)s.status();
  await s.run();await s.run();
  assert.equal(bindingReads(),before);
  // A change on disk is read again.
  f.saveBinding({...f.binding(),delivery:'disabled'});
  assert.equal(s.status().delivery,'disabled');assert.equal(bindingReads(),before+1);
});
test('a very long chat is asked to save its status and suggest a new chat, and the same notice is resent unchanged',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setInspectSize(300000);f.setSend('throw');f.setVerify('unconfirmed');
  await s.run();
  const first=f.commands.find(x=>x.phase==='prepare');
  assert.match(first.message,/Bu sohbet çok uzadı/);assert.equal(f.binding().longChat,true);
  // The uncertain send is finished with exactly the same text, so the exact-draft check still matches.
  f.setSend('clicked');let verifies=0;f.setVerify(()=>++verifies>1?'observed':'unconfirmed');
  await s.run();
  const sends=f.commands.filter(x=>x.phase==='send');
  assert.equal(sends.at(-1).message,first.message);assert.equal(s.status().delivery,'delivered');
});
test('a chat of ordinary length gets the notice without the long-chat note',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setInspectSize(40000);
  await s.run();
  assert.doesNotMatch(f.commands.find(x=>x.phase==='send').message,/çok uzadı/);
  assert.equal(f.binding().longChat,undefined);
});
function handoverFixture(t,longChat=true){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'feno-handover-')),directory=path.join(root,'resume'),taskDirectory=path.join(root,'tasks');
  const chat='https://chatgpt.com/g/g-p-6b0c9306f8c08191a5d6dd77cc2a6793-yigit-home-perde-hali/c/22222222-3333-4444-8555-666666666666';
  const fresh='https://chatgpt.com/g/g-p-6b0c9306f8c08191a5d6dd77cc2a6793-yigit-home-perde-hali/c/33333333-4444-4555-8666-777777777777';
  const id='11111111-2222-4333-8444-555555555555',session='a'.repeat(64);
  const files={readPrivateFile:p=>fs.readFileSync(p),assertPrivatePath(){},ensurePrivateDirectory:p=>fs.mkdirSync(p,{recursive:true}),writePrivateAtomic:(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,v);}};
  const task=(state)=>{fs.mkdirSync(path.join(taskDirectory,id),{recursive:true});fs.writeFileSync(path.join(taskDirectory,id,'state.json'),JSON.stringify({taskId:id,title:'t',state,pid:null,startedAt:1,updatedAt:2,endedAt:state==='running'?null:3,subagentsStarted:0,sourceSession:session}));};
  task('completed');
  fs.mkdirSync(path.join(directory,'bindings'),{recursive:true});
  fs.writeFileSync(path.join(directory,'sessions.json'),JSON.stringify([{session,url:chat,at:5}]));
  fs.writeFileSync(path.join(directory,'bindings',id+'.json'),JSON.stringify({version:1,taskId:id,tabId:7,url:chat,expiresAt:10*3600000,delivery:'delivered',eventId:'a'.repeat(24),automatic:true,...(longChat?{longChat:true}:{})}));
  let now=10,ready=false,sendState='staged';const calls=[];
  const s=createAutoResume({files,directory,taskDirectory,isAuthorized:()=>true,clock:()=>now,intervalMs:20,command:async(action,args)=>{
    calls.push(action);
    if(action==='open'){assert.equal(args.url,'https://chatgpt.com/g/g-p-6b0c9306f8c08191a5d6dd77cc2a6793/project');return {ok:true,data:{tabId:9}};}
    if(action==='close')return {ok:true,data:{}};
    if(args.code.includes('handoverSend')){const input=JSON.parse(args.code.slice(args.code.lastIndexOf(')(')+2,-1));
      if(input.phase==='stage'){calls.push('message:'+input.message);return {ok:true,data:{json:JSON.stringify({state:sendState})}};}
      if(input.phase==='send')return {ok:true,data:{json:JSON.stringify({state:'clicked'})}};
      return {ok:true,data:{json:JSON.stringify({state:'checked',url:fresh,onProject:false,mine:false,empty:true})}};}
    return {ok:true,data:{json:JSON.stringify({url:chat,ready})}};
  }});
  t.after(()=>{s.close();fs.rmSync(root,{recursive:true,force:true});});
  const binding=()=>JSON.parse(fs.readFileSync(path.join(directory,'bindings',id+'.json'),'utf8'));
  return {s,calls,binding,task,chat,fresh,setReady:v=>ready=v,setSendState:v=>sendState=v,setClock:v=>now=v,handovers:()=>JSON.parse(fs.readFileSync(path.join(directory,'handovers.json'),'utf8'))};
}
test('a long chat that answers DEVIR_HAZIR is handed over once to a new chat in the same project',async t=>{
  const f=handoverFixture(t);
  await f.s.run();
  assert.equal(f.binding().handover,'waiting');assert.ok(!f.calls.includes('open'));
  f.setReady(true);await f.s.run();
  assert.equal(f.calls.filter(c=>c==='open').length,1);
  const message=f.calls.find(c=>c.startsWith('message:'));
  assert.match(message,/FENO DEVİR/);assert.ok(message.includes(f.chat));assert.match(message,/onay bekleme ve durma/);assert.match(message,/sıradaki işe hemen devam et/);
  assert.equal(f.binding().handover,'done');assert.equal(f.binding().handoverUrl,f.fresh);
  assert.deepEqual(f.handovers(),[f.chat]);
  await f.s.run();assert.equal(f.calls.filter(c=>c==='open').length,1);
});
test('a long chat is not handed over while one of its Codex tasks still runs, and gives up after an hour',async t=>{
  const f=handoverFixture(t);f.setReady(true);f.task('running');
  await f.s.run();await f.s.run();
  assert.ok(!f.calls.includes('open'));assert.equal(f.binding().handover,'waiting');
  f.setClock(10+60*60000+1);await f.s.run();
  assert.equal(f.binding().handover,'failed');assert.ok(!f.calls.includes('open'));
});
test('the notice of a long chat asks for the handover word',async t=>{
  const f=fixture(t),s=f.make();f.arm(s);f.complete();f.setInspectSize(300000);
  await s.run();
  const message=f.commands.find(x=>x.phase==='send').message;
  assert.match(message,/DEVIR_HAZIR/);assert.match(message,/sıradaki işe bu sohbette başlama/);assert.doesNotMatch(message,/sıradaki işe hemen devam et/);
});
test('a chat of ordinary length that ends its reply with DEVIR_HAZIR is handed over too',async t=>{
  const f=handoverFixture(t,false);
  await f.s.run();
  assert.equal(f.binding().handover,'waiting');assert.ok(!f.calls.includes('open'));
  f.setReady(true);f.setClock(10+31000);await f.s.run();
  assert.equal(f.calls.filter(c=>c==='open').length,1);assert.equal(f.binding().handover,'done');
});
test('the handover page check ignores a line break the composer puts before the chat link',async()=>{
  const {handoverSendCode}=require('../electron/auto-resume.cjs');
  const message='[FENO DEVİR] Önceki sohbet: https://chatgpt.com/c/x | devam et';
  const oldDoc=global.document,oldLoc=global.location;let clicks=0,text='';
  const editor={get innerText(){return text;},getBoundingClientRect:()=>({width:100,height:20}),focus(){}};
  const button={disabled:false,getBoundingClientRect:()=>({width:20,height:20}),getAttribute:k=>k==='aria-label'?'Gönder':null,click(){clicks++;global.location.pathname='/g/g-p-1/c/22222222-3333-4444-8555-666666666666';global.location.href='https://chatgpt.com'+global.location.pathname;}};
  global.location={pathname:'/g/g-p-1/project',href:'https://chatgpt.com/g/g-p-1/project'};
  global.document={querySelectorAll:s=>s.startsWith('[contenteditable')?[editor]:s==='button'?[button]:[],
    execCommand:(cmd,ui,value)=>{text=value.replace(' https://',' '+String.fromCharCode(10)+'https://');return true;}};
  try{
    assert.equal((await eval(handoverSendCode(message,'stage'))).state,'staged');
    assert.equal((await eval(handoverSendCode(message,'send'))).state,'clicked');assert.equal(clicks,1);
  }finally{global.document=oldDoc;global.location=oldLoc;}
});

test('handover submits through a rendered zero-width Send button in a background tab',async()=>{
  const {handoverSendCode}=require('../electron/auto-resume.cjs');
  const project='https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef';
  const fresh=`${project}/c/22222222-3333-4444-8555-666666666666`;
  const message='[FENO DEVİR] Kaldığın yerden devam et';
  const oldDoc=global.document,oldLoc=global.location;
  let draft='',clicks=0;
  const rect={width:0,height:20};
  const editor={get innerText(){return draft;},getBoundingClientRect:()=>rect,getClientRects:()=>[rect],focus(){}};
  const send={disabled:false,getBoundingClientRect:()=>rect,getClientRects:()=>[rect],
    getAttribute:key=>key==='data-testid'?'send-button':null,
    click(){clicks++;draft='';global.location=new URL(fresh);}};
  const hiddenSend={...send,getClientRects:()=>[],click(){assert.fail('unrendered Send was clicked');}};
  global.location=new URL(`${project}/project`);
  global.document={querySelectorAll:s=>s.startsWith('[contenteditable')?[editor]:s==='button'?[hiddenSend,send]:[],
    execCommand:(_command,_unused,value)=>{draft=value;return true;}};
  try{
    assert.equal((await eval(handoverSendCode(message,'stage'))).state,'staged');
    assert.equal((await eval(handoverSendCode(message,'send'))).state,'clicked');
    assert.deepEqual(await eval(handoverSendCode(message,'check')),{state:'checked',url:fresh,onProject:false,mine:false,empty:true});
    assert.equal(clicks,1);
    assert.equal(draft,'');
  }finally{global.document=oldDoc;global.location=oldLoc;}
});
test('a handover keeps its own leftover draft, never overwrites someone else\'s, and retries when nothing went out',async t=>{
  const {handoverSendCode}=require('../electron/auto-resume.cjs');
  const message='[FENO DEVİR - otomatik] Önceki sohbet: x | devam et';
  const oldDoc=global.document,oldLoc=global.location;let draft='';
  const editor={get innerText(){return draft;},getBoundingClientRect:()=>({width:100,height:20}),focus(){}};
  global.location={pathname:'/g/g-p-1/project',href:'https://chatgpt.com/g/g-p-1/project'};
  global.document={querySelectorAll:q=>q.startsWith('[contenteditable')?[editor]:[],
    execCommand:(command,_u,value)=>{if(command==='delete')draft='';if(command==='insertText')draft+=value;return true;}};
  try{
    draft=message;assert.equal((await eval(handoverSendCode(message,'stage'))).state,'staged');
    draft='[FENO DEVİR - otomatik] eski bir devir';assert.equal((await eval(handoverSendCode(message,'stage'))).state,'staged');assert.equal(draft,message);
    draft='kullanıcının yarım yazısı';assert.equal((await eval(handoverSendCode(message,'stage'))).state,'draft');assert.equal(draft,'kullanıcının yarım yazısı');
  }finally{global.document=oldDoc;global.location=oldLoc;}
  // The launcher takes the chat off the handed-over list when nothing went out and tries again later.
  const f=handoverFixture(t);f.setReady(true);f.setSendState('draft');
  await f.s.run();
  assert.equal(f.binding().handover,'waiting');assert.equal(f.binding().handoverAttempts,1);assert.deepEqual(f.handovers(),[]);
  assert.ok(f.calls.includes('close'));
});
