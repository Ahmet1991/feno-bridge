const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const windowsTest=(name,fn)=>test(name,{skip:process.platform!=='win32'},fn);
const bunPath=process.platform==='win32'?(process.versions.bun?process.execPath:cp.spawnSync('bun',['--print','process.execPath'],{encoding:'utf8'}).stdout.trim()):'';
function fixture(kind='production',clock=Date.now,confirmLocally=async()=>true,audit=()=>{}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-service-test-'));
  for(const name of ['home','ui','project'])fs.mkdirSync(path.join(root,name));
  const {createPcLauncherService}=require('../electron/pc-service.cjs');
  const profile={kind,coreHome:path.join(root,'home'),userData:path.join(root,'ui')};
  const service=createPcLauncherService({profile,bunPath,sharedDirectory:path.join(root,'coord'),clock,confirmLocally,audit});
  service.start();return {root,profile,service,selection:{durationMs:60000,roots:[path.join(root,'project')],permissions:['files.read','files.write','jobs','terminal.exec'],allowedApps:[]}};
}
windowsTest('normal launcher starts denied, local approval binds its profile, and expiry clears transport',async()=>{
  let now=1000;const f=fixture('production',()=>now);try{
    assert.equal(f.service.status().enabled,false);assert.equal(f.service.status().profileId,'pc2-normal');
    await f.service.approve(f.selection);assert.equal(f.service.status().enabled,true);
    assert.deepEqual(f.service.status().permissions,f.selection.permissions);
    assert.equal(f.service.status().permissionDetails['terminal.exec'].risk,'high');
    now=61000;await f.service.heartbeat();assert.equal(f.service.status().enabled,false);
    assert.equal(f.service.readTransportForTest,undefined);
  }finally{f.service.suspend();}
});
windowsTest('perpetual normal approval restores only its own encrypted record and revoke survives a fresh service',async()=>{
  const f=fixture();try{
    await f.service.approve({...f.selection,durationMs:null});f.service.suspend();
    const {createPcLauncherService}=require('../electron/pc-service.cjs');
    const restored=createPcLauncherService({profile:f.profile,bunPath,sharedDirectory:path.join(f.root,'coord'),confirmLocally:async()=>false});
    restored.start();assert.equal(restored.status().enabled,true);assert.equal(restored.status().expiresAt,null);
    restored.revoke();restored.suspend();
    const next=createPcLauncherService({profile:f.profile,bunPath,sharedDirectory:path.join(f.root,'coord'),confirmLocally:async()=>false});
    next.start();assert.equal(next.status().enabled,false);next.suspend();
  }finally{f.service.suspend();}
});
windowsTest('revoking an in-flight local dialog prevents stale activation',async()=>{
  let finish;const f=fixture('production',Date.now,()=>new Promise(r=>finish=r));
  try{const pending=f.service.approve(f.selection);f.service.revoke();finish(true);await assert.rejects(pending);assert.equal(f.service.status().enabled,false);}
  finally{f.service.suspend();}
});
windowsTest('a revoke during completed approval cannot resurrect the signed MCP grant',async()=>{
  let service;
  const f=fixture('production',Date.now,async()=>true,({action})=>{if(action==='approved')queueMicrotask(()=>service.revoke());});
  service=f.service;
  try{
    await assert.rejects(service.approve(f.selection),/pc_access_denied/);
    assert.equal(service.status().enabled,false);
    const state=JSON.parse(fs.readFileSync(path.join(f.profile.coreHome,'runtime','pc2-normal','pc-consent-state.json'),'utf8'));
    assert.equal(state.payload.grant,null);
  }finally{service.suspend();}
});
test('PC IPC rejects another renderer and a same-origin subframe before any approval',async()=>{
  const {registerPcIpc}=require('../electron/pc-service.cjs');const handlers=new Map();let approved=0;
  const frame={url:'file:///trusted/index.html'},webContents={mainFrame:frame},window={webContents,isDestroyed:()=>false};
  registerPcIpc({register:(name,fn)=>handlers.set(name,fn),getMainWindow:()=>window,rendererNavigationAllowed:url=>url===frame.url,
    getService:()=>({approve:async()=>{approved++;return{};},status:()=>({enabled:false})}),dialog:{}});
  const approve=handlers.get('launcher:pc-approve');
  await assert.rejects(async()=>approve({sender:{},senderFrame:frame},{}),/pc_access_denied/);
  await assert.rejects(async()=>approve({sender:webContents,senderFrame:{url:frame.url}},{}),/pc_access_denied/);
  assert.equal(approved,0);
});

test('heartbeat auto arm requires a unique evidenced chat, respects settings and preserves pending bindings',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666',other='https://chatgpt.com/c/33333333-4444-4555-8666-777777777777';
  let tabs=[],remembered,enabled=true,prior=null,now=10;const calls=[],events=[];
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>enabled,authorized:()=>true,clock:()=>now,audit:e=>events.push(e),
    resume:{hasBinding:id=>prior?.taskId===id,followsSession:()=>false,status:()=>prior,rememberedConversation:()=>remembered,arm:args=>calls.push(args)},
    command:async(action,args)=>action==='tabs'?{ok:true,data:{windows:[{tabs:tabs.map((t,i)=>({tabId:i+1,domain:'chatgpt.com',sleeping:t.sleeping}))}]}}:{ok:true,data:{json:JSON.stringify(tabs[args.tabId-1])}}});
  tabs=[{url,busy:true,receipt:true},{url:other,busy:true,receipt:true}];await poll();assert.equal(calls.length,0);assert.equal(events.at(-1).reason,'ambiguous_chat');
  tabs=[{url,busy:false}];await poll();assert.equal(calls.length,0);
  tabs=[{url,busy:false,receipt:true},{url:other,busy:true}];enabled=false;await poll();assert.equal(calls.length,0);
  // Another task's open binding no longer blocks this task: concurrent tasks report to their own chats.
  enabled=true;prior={taskId:'other',delivery:'pending',expired:false};await poll();assert.equal(calls.pop()?.taskId,taskId);
  prior=null;await poll();assert.deepEqual(calls.pop(),{taskId,tabId:1,url,confirmed:true,followConversation:false,automatic:true,allowEnded:true});
  tabs=[{url,busy:false},{url:other,busy:true}];remembered=url;await poll();assert.equal(calls.pop().url,url);
  // After the first 90 s the chat is still looked for while the task runs, at most every 15 s.
  tabs=[{url,busy:false,receipt:true}];remembered=undefined;
  now=90001;await poll();assert.equal(calls.pop()?.url,url);
  prior={taskId:'other',delivery:'delivered',expired:false};now=100000;await poll();assert.equal(calls.length,0);
  now=105001;await poll();assert.equal(calls.pop()?.url,url);
  now=3600000;await poll();assert.equal(calls.pop()?.url,url);
});
test('a task that ended before its chat was found is still armed from the remembered chat',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666';
  const calls=[];let ended=[{taskId,sourceSession,startedAt:1,state:'failed'}];
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[],endedTasks:()=>ended,enabled:()=>true,authorized:()=>true,clock:()=>60000,
    resume:{hasBinding:()=>false,followsSession:()=>false,status:()=>null,rememberedConversation:()=>url,arm:args=>calls.push(args)},
    command:async(action)=>action==='tabs'?{ok:true,data:{windows:[{tabs:[{tabId:4,domain:'chatgpt.com'}]}]}}:{ok:true,data:{json:JSON.stringify({url,busy:false})}}});
  await poll();
  assert.deepEqual(calls.pop(),{taskId,tabId:4,url,confirmed:true,followConversation:false,automatic:true,allowEnded:true});
  ended=[];await poll();assert.equal(calls.length,0);
});
test('automatic setup records a target read failure and retries the remembered chat despite another broken tab',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666';
  const wrongUrl='https://chatgpt.com/c/33333333-4444-4555-8666-777777777777';
  const events=[],bindings=[];
  let sourceReady=false;
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],
    enabled:()=>true,authorized:()=>true,clock:()=>50,audit:e=>events.push(e),
    resume:{hasBinding:id=>bindings.some(b=>b.taskId===id),followsSession:()=>false,status:()=>bindings.length?{taskId,delivery:'pending'}:null,rememberedConversation:()=>url,arm:binding=>bindings.push(binding)},
    command:async(action,args)=>{
      if(action==='tabs')return {ok:true,data:{windows:[{tabs:[1,2,3].map(tabId=>({tabId,domain:'chatgpt.com'}))}]}};
      if(args.tabId===2)throw Error('unrelated tab disconnected');
      if(args.tabId===1&&!sourceReady)return {ok:false};
      return {ok:true,data:{json:JSON.stringify(args.tabId===1?{url,busy:false}:{url:wrongUrl,busy:true})}};
    }});
  await poll();assert.equal(bindings.length,0);
  assert.deepEqual(events.at(-1),{action:'auto_resume_auto_arm',outcome:'skipped',reason:'tab_state_unknown'});
  sourceReady=true;await poll();await poll();
  assert.equal(bindings.length,1);assert.equal(bindings[0].url,url);assert.equal(bindings[0].tabId,1);
  assert.deepEqual(events.at(-1),{action:'auto_resume_auto_arm',outcome:'armed'});
});
test('an exact task receipt beats a different actively generating chat',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666';
  const wrong='https://chatgpt.com/c/33333333-4444-4555-8666-777777777777';
  const bindings=[];
  let receiptVisible=false;
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>true,
    authorized:()=>true,clock:()=>50,resume:{hasBinding:id=>bindings.some(b=>b.taskId===id),followsSession:()=>false,status:()=>null,rememberedConversation:()=>undefined,arm:b=>bindings.push(b)},
    command:async(action,args)=>{
      if(action==='tabs')return {ok:true,data:{windows:[{tabs:[1,2].map(tabId=>({tabId,domain:'chatgpt.com'}))}]}};
      return {ok:true,data:{json:JSON.stringify(args.tabId===1?{url,busy:false,receipt:receiptVisible}:{url:wrong,busy:true,receipt:false})}};
    }});
  await poll();assert.equal(bindings.length,0);
  receiptVisible=true;await poll();assert.equal(bindings.length,1);assert.equal(bindings[0].url,url);
});
test('manual arm uses only the trusted launcher single-task dialog',async()=>{
  const {registerPcIpc}=require('../electron/pc-service.cjs');const handlers=new Map(),calls=[];
  const frame={url:'file:///trusted/index.html'},webContents={mainFrame:frame},window={webContents,isDestroyed:()=>false};
  let response=0;
  const service={autoResumeArm:args=>calls.push(args)};
  registerPcIpc({register:(name,fn)=>handlers.set(name,fn),getMainWindow:()=>window,rendererNavigationAllowed:url=>url===frame.url,
    getService:()=>service,dialog:{showMessageBox:async(win,options)=>{
      assert.equal(win,window);assert.deepEqual(options.buttons,['İptal','İzin ver']);assert.equal(options.defaultId,0);return {response};
    }}});
  const arm=handlers.get('launcher:pc-auto-resume-arm'),event={sender:webContents,senderFrame:frame};
  const taskId='11111111-2222-4333-8444-555555555555',url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666';
  await assert.rejects(arm({...event,senderFrame:{url:frame.url}},taskId,url),/pc_access_denied/);
  await assert.rejects(arm(event,taskId,url),/pc_access_denied/);
  response=2;await assert.rejects(arm(event,taskId,url),/pc_access_denied/);
  assert.equal(calls.length,0);
  response=1;await arm(event,taskId,url);
  assert.deepEqual(calls,[{taskId,url,confirmed:true}]);
});

windowsTest('allow all requires trusted local confirmation, enables config and full grant including Chrome and Codex',async()=>{
  const {registerPcIpc,createPcLauncherService}=require('../electron/pc-service.cjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-allow-all-'));
  for(const name of ['home','ui'])fs.mkdirSync(path.join(root,name));
  const profile={kind:'production',coreHome:path.join(root,'home'),userData:path.join(root,'ui')};
  const configPath=path.join(profile.coreHome,'config.json');
  const original={pcFullAccess:false,pcCodexTasks:false,pcCodexTasksAutoResume:false,pcCodexTasksConfirm:true,pcCodexTasksAntigravity:true};
  fs.writeFileSync(configPath,JSON.stringify(original));
  const service=createPcLauncherService({profile,bunPath,sharedDirectory:path.join(root,'coord'),confirmLocally:async()=>false,
    listFixedDriveRoots:async()=>[path.parse(root).root],chromeOptions:{directory:path.join(root,'chrome'),version:'test'},
    resolveAntigravity:()=>null});
  const handlers=new Map(),frame={url:'file:///trusted/index.html'},webContents={mainFrame:frame},win={webContents,isDestroyed:()=>false};
  let response=0,dialogs=0;
  registerPcIpc({register:(name,fn)=>handlers.set(name,fn),getMainWindow:()=>win,rendererNavigationAllowed:url=>url===frame.url,getService:()=>service,
    dialog:{showMessageBox:async(window,options)=>{dialogs++;assert.equal(window,win);assert.equal(options.defaultId,0);assert.deepEqual(options.buttons,['İptal','Evet, her şeye izin ver']);return {response};}}});
  service.start();
  try{
    for(let i=0;i<100&&!service.status().chromeAvailable;i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(service.status().chromeAvailable,true);
    const allow=handlers.get('launcher:pc-allow-all'),event={sender:webContents,senderFrame:frame};
    await assert.rejects(allow({...event,senderFrame:{url:frame.url}}),/pc_access_denied/);assert.equal(dialogs,0);
    await allow(event);assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')),original);
    assert.equal(service.status().fullAccess,false);assert.equal(service.status().chrome.enabled,false);
    response=1;const result=await allow(event);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')),{pcFullAccess:true,pcCodexTasks:true,pcCodexTasksAutoResume:true,pcCodexTasksConfirm:false,pcCodexTasksAntigravity:true});
    assert.equal(result.fullAccess,true);assert.equal(result.chrome.enabled,true);assert.equal(result.pcCodexTasksAntigravity,true);assert.equal(result.antigravityInstalled,false);
    assert.ok(result.permissions.includes('codex.tasks'));assert.ok(result.permissions.includes('chrome.user'));
    assert.equal(dialogs,2);
  }finally{service.suspend();}
});

windowsTest('existing runtime parent ACL is not migrated when creating a new private profile directory',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-existing-runtime-'));
  const profile={kind:'production',coreHome:path.join(root,'home'),userData:path.join(root,'ui')};
  fs.mkdirSync(profile.coreHome);fs.mkdirSync(profile.userData);fs.mkdirSync(path.join(profile.coreHome,'runtime'));
  const {createPcLauncherService}=require('../electron/pc-service.cjs');
  const service=createPcLauncherService({profile,bunPath,sharedDirectory:path.join(root,'coord'),confirmLocally:async()=>true});
  try{service.start();assert.equal(service.status().available,true);assert.equal(service.status().enabled,false);}
  finally{service.suspend();}
});
windowsTest('DEV retirement needs local confirmation, is reversible and never overrides a running DEV',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-retirement-service-'));
  for(const folder of ['home','ui','dev'])fs.mkdirSync(path.join(root,folder));
  const {createPcLauncherService}=require('../electron/pc-service.cjs');
  let live=false,approved=true,confirmed=0;
  const service=createPcLauncherService({
    profile:{kind:'production',coreHome:path.join(root,'home'),userData:path.join(root,'ui')},
    bunPath,sharedDirectory:path.join(root,'coord'),confirmLocally:async()=>true,
    confirmRetirementLocally:async()=>{confirmed++;return approved;},
    testPeerEvidence:{devHome:path.join(root,'dev'),devInstallPaths:[path.join(root,'no-install')],
      inspectDevLaunchers:()=>live?{state:'alive',pids:[process.pid]}:{state:'absent',pids:[]}},
  });
  service.start();try{
    assert.equal(service.status().devMode,'unverified');
    approved=false;await assert.rejects(service.setDevRetired(true),/pc_access_denied/);
    assert.equal(service.status().devRetired,false);
    approved=true;await service.setDevRetired(true);
    assert.equal(service.status().devMode,'retired');
    live=true;assert.equal(service.status().devMode,'running');
    await assert.rejects(service.setDevRetired(false),/pc_access_denied/);
    assert.equal(service.status().devRetired,true);
    live=false;await service.setDevRetired(false);
    assert.equal(service.status().devMode,'unverified');
    assert.equal(service.status().devRetired,false);
    assert.equal(confirmed,3);
  }finally{service.suspend();}
});

test('retirement IPC is restricted to the trusted main frame; MCP has no retirement tool',async()=>{
  const {registerPcIpc}=require('../electron/pc-service.cjs');
  const handlers=new Map();const frame={url:'file:///trusted/index.html'};
  const webContents={mainFrame:frame},win={webContents,isDestroyed:()=>false};let writes=0;
  registerPcIpc({register:(name,fn)=>handlers.set(name,fn),getMainWindow:()=>win,
    rendererNavigationAllowed:url=>url===frame.url,getService:()=>({setDevRetired:async()=>{writes++;return{};}}),dialog:{}});
  const retire=handlers.get('launcher:pc-retire-dev');
  await assert.rejects(async()=>retire({sender:{},senderFrame:frame},true),/pc_access_denied/);
  await assert.rejects(async()=>retire({sender:webContents,senderFrame:{url:frame.url}},true),/pc_access_denied/);
  assert.equal(writes,0);
  await retire({sender:webContents,senderFrame:frame},true);
  assert.equal(writes,1);
});
test('auto arm accepts a project chat and treats the same chat in two tabs as one',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const url='https://chatgpt.com/g/g-p-6b04a7d8ab50819196bb7a89f144ceba-proje-calismalari/c/6b06d8fb-671c-83eb-ab6c-57d9144a84e1';
  const bindings=[],events=[];
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>true,authorized:()=>true,clock:()=>50,audit:e=>events.push(e),
    resume:{hasBinding:id=>bindings.some(b=>b.taskId===id),followsSession:()=>false,status:()=>null,rememberedConversation:()=>undefined,arm:b=>bindings.push(b)},
    command:async(action)=>action==='tabs'?{ok:true,data:{windows:[{tabs:[1,2].map(tabId=>({tabId,domain:'chatgpt.com'}))}]}}:{ok:true,data:{json:JSON.stringify({url,busy:false,receipt:true})}}});
  await poll();assert.equal(bindings.length,1);assert.equal(bindings[0].url,url);assert.equal(bindings[0].tabId,1);
  assert.deepEqual(events.at(-1),{action:'auto_resume_auto_arm',outcome:'armed'});
});
test('auto arm wakes a sleeping ChatGPT tab when the remembered chat is not awake, then keeps the bound chat awake',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666',other='https://chatgpt.com/c/33333333-4444-4555-8666-777777777777';
  const events=[],bindings=[],woken=[];let asleep=true,now=10;
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>true,authorized:()=>true,clock:()=>now,audit:e=>events.push(e),
    resume:{hasBinding:id=>bindings.some(b=>b.taskId===id),followsSession:()=>false,status:()=>null,rememberedConversation:()=>url,arm:b=>bindings.push(b)},
    command:async(action,args)=>{
      if(action==='tabs')return {ok:true,data:{windows:[{tabs:[{tabId:1,domain:'chatgpt.com'},{tabId:2,domain:'chatgpt.com',...(asleep?{sleeping:true}:{})},{tabId:3,domain:'example.com',sleeping:true}]}]}};
      if(action==='keep_awake'){woken.push(args.tabId);const woke=asleep&&args.tabId===2;if(woke)asleep=false;return {ok:true,data:{domain:'chatgpt.com',woke}};}
      return {ok:true,data:{json:JSON.stringify(args.tabId===1?{url:other,busy:false}:{url,busy:false})}};
    }});
  await poll();
  assert.equal(bindings.length,0);assert.deepEqual(woken,[2]);
  assert.deepEqual(events.at(-1),{action:'auto_resume_auto_arm',outcome:'skipped',reason:'waking_chat'});
  // The woken tab is probed on the next heartbeat even inside the slow-poll window.
  now=200000;await poll();
  assert.equal(bindings.length,1);assert.equal(bindings[0].tabId,2);assert.equal(bindings[0].url,url);
  assert.deepEqual(woken,[2,2]);assert.deepEqual(events.at(-1),{action:'auto_resume_auto_arm',outcome:'armed'});
});
test('auto arm reports the remembered chat as unavailable when no sleeping tab could be woken',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666',other='https://chatgpt.com/c/33333333-4444-4555-8666-777777777777';
  const events=[],woken=[];
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>true,authorized:()=>true,clock:()=>10,audit:e=>events.push(e),
    resume:{hasBinding:()=>false,followsSession:()=>false,status:()=>null,rememberedConversation:()=>url,arm:()=>assert.fail('must not arm')},
    command:async(action,args)=>{
      if(action==='tabs')return {ok:true,data:{windows:[{tabs:[{tabId:1,domain:'chatgpt.com'},{tabId:2,domain:'chatgpt.com',sleeping:true}]}]}};
      if(action==='keep_awake'){woken.push(args.tabId);return {ok:true,data:{domain:'chatgpt.com',woke:false}};}
      return {ok:true,data:{json:JSON.stringify({url:other,busy:false})}};
    }});
  await poll();
  assert.deepEqual(woken,[2]);assert.equal(events.at(-1).reason,'remembered_chat_unavailable');
});
test('auto arm opens the remembered chat in a background tab when it is not open in Chrome, once per interval',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const url='https://chatgpt.com/g/g-p-6b0c9306f8c08191a5d6dd77cc2a6793-yigit-home-perde-hali/c/22222222-3333-4444-8555-666666666666';
  const other='https://chatgpt.com/c/33333333-4444-4555-8666-777777777777';
  const events=[],bindings=[],opens=[],timeouts=[];let open=false,now=10,broken=false;
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>true,authorized:()=>true,clock:()=>now,audit:e=>events.push(e),
    resume:{hasBinding:id=>bindings.some(b=>b.taskId===id),followsSession:()=>false,status:()=>null,rememberedConversation:()=>url,arm:b=>bindings.push(b)},
    command:async(action,args)=>{
      if(action==='tabs'){timeouts.push(args.timeoutSeconds);return {ok:true,data:{windows:[{tabs:[{tabId:1,domain:'chatgpt.com'},...(open?[{tabId:9,domain:'chatgpt.com'}]:[])]}]}};}
      if(action==='open'){opens.push(args.url);return {ok:true,data:{tabId:9,domain:'chatgpt.com'}};}
      if(action==='keep_awake')return {ok:true,data:{woke:false}};
      if(args.tabId===1&&broken)return {ok:false};
      return {ok:true,data:{json:JSON.stringify(args.tabId===1?{url:other,busy:false}:{url,busy:false})}};
    }});
  // An unreadable tab might be the chat itself: nothing is opened then.
  broken=true;await poll();assert.deepEqual(opens,[]);assert.equal(events.at(-1).reason,'tab_state_unknown');
  broken=false;await poll();
  assert.deepEqual(opens,[url]);assert.equal(events.at(-1).reason,'opening_chat');assert.equal(bindings.length,0);
  // Not opened twice within the interval while the new tab loads.
  now=60000;await poll();assert.deepEqual(opens,[url]);
  open=true;now=200000;await poll();
  assert.equal(bindings.length,1);assert.equal(bindings[0].tabId,9);assert.equal(bindings[0].url,url);
  assert.ok(timeouts.every(t=>t===25));
});
test('a chat started elsewhere is found through its project page and bound to the tab that shows the receipt',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64);
  const project='/g/g-p-6b0c9306f8c08191a5d6dd77cc2a6793',open='https://chatgpt.com/c/33333333-4444-4555-8666-777777777777';
  const older='https://chatgpt.com'+project+'/c/44444444-5555-4666-8777-888888888888',newest='https://chatgpt.com'+project+'/c/22222222-3333-4444-8555-666666666666';
  const events=[],bindings=[],calls=[];let page=null;
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>true,authorized:()=>true,clock:()=>10,audit:e=>events.push(e),
    resume:{hasBinding:id=>bindings.some(b=>b.taskId===id),followsSession:()=>false,status:()=>null,rememberedConversation:()=>undefined,recentProjects:()=>[project],arm:b=>bindings.push(b)},
    command:async(action,args)=>{
      calls.push(action+(args.url?' '+args.url:''));
      if(action==='tabs')return {ok:true,data:{windows:[{tabs:[{tabId:1,domain:'chatgpt.com'}]}]}};
      if(action==='open'){page=args.url;return {ok:true,data:{tabId:9,domain:'chatgpt.com'}};}
      if(action==='navigate'){page=args.url;return {ok:true,data:{domain:'chatgpt.com'}};}
      if(action==='close'||action==='keep_awake')return {ok:true,data:{}};
      if(args.tabId===1)return {ok:true,data:{json:JSON.stringify({url:open,busy:false,receipt:false})}};
      if(page.endsWith('/project'))return {ok:true,data:{json:JSON.stringify([newest,older])}};
      return {ok:true,data:{json:JSON.stringify({url:page,receipt:page===older})}};
    }});
  await poll();
  assert.equal(bindings.length,1);assert.equal(bindings[0].tabId,9);assert.equal(bindings[0].url,older);
  assert.ok(calls.includes('open https://chatgpt.com'+project+'/project'));
  assert.ok(!calls.includes('close'),'the tab showing the chat stays open');
  assert.deepEqual(events.at(-1),{action:'auto_resume_auto_arm',outcome:'armed',stage:'discovered'});
});
test('discovery closes its tab when no recent chat carries the receipt and waits before trying again',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64),project='/g/g-p-6b0c9306f8c08191a5d6dd77cc2a6793';
  const chat='https://chatgpt.com'+project+'/c/22222222-3333-4444-8555-666666666666';
  const calls=[];let now=10;
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>true,authorized:()=>true,clock:()=>now,
    resume:{hasBinding:()=>false,followsSession:()=>false,status:()=>null,rememberedConversation:()=>undefined,recentProjects:()=>[project],arm:()=>assert.fail('must not arm')},
    command:async(action,args)=>{
      calls.push(action);
      if(action==='tabs')return {ok:true,data:{windows:[{tabs:[]}]}};
      if(action==='open')return {ok:true,data:{tabId:9}};
      if(action==='navigate'||action==='close')return {ok:true,data:{}};
      if(args.code.includes('projectChats'))return {ok:true,data:{json:JSON.stringify([chat])}};
      return {ok:true,data:{json:JSON.stringify({url:chat,receipt:false})}};
    }});
  await poll();
  assert.deepEqual(calls,['tabs','open','js','navigate','js','close']);
  now=60000;await poll();assert.equal(calls.filter(c=>c==='open').length,1);
  now=200000;await poll();assert.equal(calls.filter(c=>c==='open').length,2);
});
test('discovery retries a project page that is still loading and a close the extension refuses at first',async()=>{
  const {createAutoResumeAutoArmer}=require('../electron/pc-service.cjs');
  const taskId='11111111-2222-4333-8444-555555555555',sourceSession='a'.repeat(64),project='/g/g-p-6b0c9306f8c08191a5d6dd77cc2a6793';
  const chat='https://chatgpt.com'+project+'/c/22222222-3333-4444-8555-666666666666';
  const calls=[];let listFails=1,closeFails=1;
  const poll=createAutoResumeAutoArmer({activeTasks:()=>[{taskId,sourceSession,startedAt:1}],enabled:()=>true,authorized:()=>true,clock:()=>10,
    resume:{hasBinding:()=>false,followsSession:()=>false,status:()=>null,rememberedConversation:()=>undefined,recentProjects:()=>[project],arm:()=>assert.fail('must not arm')},
    command:async(action,args)=>{
      calls.push(action);
      if(action==='tabs')return {ok:true,data:{windows:[{tabs:[]}]}};
      if(action==='open')return {ok:true,data:{tabId:9}};
      if(action==='navigate')return {ok:true,data:{}};
      if(action==='close')return closeFails-->0?{ok:false,code:'pc_chrome_rejected'}:{ok:true,data:{}};
      if(args.code.includes('projectChats'))return listFails-->0?{ok:false,code:'pc_chrome_blocked_page'}:{ok:true,data:{json:JSON.stringify([chat])}};
      return {ok:true,data:{json:JSON.stringify({url:chat,receipt:false})}};
    }});
  await poll();
  assert.deepEqual(calls,['tabs','open','js','js','navigate','js','close','close']);
});

test('codex task logs IPC is restricted to the trusted main frame',()=>{
  const {registerPcIpc}=require('../electron/pc-service.cjs');
  const handlers=new Map(),frame={url:'file:///trusted/index.html'},webContents={mainFrame:frame},win={webContents,isDestroyed:()=>false};
  const requested=[];
  registerPcIpc({register:(name,fn)=>handlers.set(name,fn),getMainWindow:()=>win,rendererNavigationAllowed:url=>url===frame.url,
    getService:()=>({readCodexTaskLogs:id=>{requested.push(id);return ['Dosya okunuyor: README.md'];}}),dialog:{}});
  const logs=handlers.get('launcher:pc-codex-task-logs');
  assert.throws(()=>logs({sender:{},senderFrame:frame},'id-1'),/pc_access_denied/);
  assert.throws(()=>logs({sender:webContents,senderFrame:frame},123),/pc_access_denied/);
  assert.deepEqual(logs({sender:webContents,senderFrame:frame},'id-1'),['Dosya okunuyor: README.md']);
  assert.deepEqual(requested,['id-1']);
});

windowsTest('Antigravity quota refreshes at most once per 5 minutes and immediately when an Antigravity task finishes',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-agy-quota-'));
  for(const name of ['home','ui'])fs.mkdirSync(path.join(root,name));
  const profile={kind:'production',coreHome:path.join(root,'home'),userData:path.join(root,'ui')};
  const {createPcLauncherService}=require('../electron/pc-service.cjs');
  const {codexTaskDirectory}=require('../electron/pc-codex-task-files.cjs');
  let now=1_000_000,calls=0;
  const service=createPcLauncherService({
    profile,bunPath,sharedDirectory:path.join(root,'coord'),clock:()=>now,confirmLocally:async()=>false,
    resolveAntigravity:()=>'C:\\agy\\agy.exe',
    execAntigravityUsage:async()=>{calls++;return {stdout:`Gemini Models\tFive Hour Limit Remaining\t${85-calls}%\t2026-12-05T11:53:37Z\n`,stderr:''};},
  });
  service.start();
  try{
    service.status();
    await new Promise(r=>setTimeout(r,20));
    assert.equal(calls,1);
    assert.equal(service.status().antigravityQuota.fiveHourPercent,84);
    now+=60_000;
    service.status();
    await new Promise(r=>setTimeout(r,20));
    assert.equal(calls,1);

    const {getNativeSecurityContext,createPrivateFileAccess}=require('../electron/private-acl.cjs');
    const priv=createPrivateFileAccess(getNativeSecurityContext({bunPath}).userSid,{bunPath});
    const taskId='11111111-2222-4333-8444-555555555555';
    const tasksRoot=codexTaskDirectory(path.join(profile.coreHome,'runtime','pc2-normal'));
    const taskDir=path.join(tasksRoot,taskId);
    priv.ensurePrivateDirectory(tasksRoot);
    priv.ensurePrivateDirectory(taskDir);
    const writeState=state=>priv.writePrivateAtomic(path.join(taskDir,'state.json'),Buffer.from(JSON.stringify({
      taskId,title:'agy',worker:'antigravity',state,pid:process.pid,startedAt:now-1000,updatedAt:now,endedAt:state==='running'?null:now,subagentsStarted:0,
    })));
    writeState('running');
    await service.heartbeat();
    assert.equal(calls,1);

    now+=5000;
    writeState('completed');
    await service.heartbeat();
    await new Promise(r=>setTimeout(r,20));
    assert.equal(calls,2);
    assert.equal(service.status().antigravityQuota.fiveHourPercent,83);
  }finally{service.suspend();fs.rmSync(root,{recursive:true,force:true});}
});
