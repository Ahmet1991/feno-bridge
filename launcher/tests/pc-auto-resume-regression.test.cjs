const test=require('node:test');
const assert=require('node:assert/strict');
const {registerPcIpc}=require('../electron/pc-service.cjs');

test('automatic Chrome target still requires a trusted local confirmation',async()=>{
  const handlers=new Map(),calls=[];
  const frame={url:'file:///trusted/index.html'},webContents={mainFrame:frame};
  const window={webContents,isDestroyed:()=>false};
  const taskId='11111111-2222-4333-8444-555555555555';
  const url='https://chatgpt.com/c/22222222-3333-4444-8555-666666666666';
  let response=0,resolved=0;
  const service={autoResumeResolveChat:async(id)=>{assert.equal(id,taskId);resolved++;return url;},autoResumeArm:args=>calls.push(args)};
  registerPcIpc({register:(name,fn)=>handlers.set(name,fn),getMainWindow:()=>window,
    rendererNavigationAllowed:value=>value===frame.url,getService:()=>service,
    dialog:{showMessageBox:async(win,options)=>{assert.equal(win,window);assert.ok(options.detail.includes(url));assert.deepEqual(options.buttons,['İptal','İzin ver']);return {response};}}});
  const arm=handlers.get('launcher:pc-auto-resume-arm'),event={sender:webContents,senderFrame:frame};
  await assert.rejects(arm({...event,senderFrame:{url:frame.url}},taskId,''),/pc_access_denied/);
  assert.equal(resolved,0);
  await assert.rejects(arm(event,taskId,''),/pc_access_denied/);
  assert.equal(calls.length,0);
  response=1;
  await arm(event,taskId,'');
  assert.deepEqual(calls,[{taskId,url,confirmed:true}]);
  assert.equal(resolved,2);
  await assert.rejects(arm(event,taskId,'https://example.com'),/invalid_auto_resume_chat/);
  assert.equal(calls.length,1);
});
