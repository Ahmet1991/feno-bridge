const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const {createPcLauncherService}=require('../electron/pc-service.cjs');
const windowsTest=(name,run)=>test(name,{skip:process.platform!=='win32'},run);
const bunPath=process.platform==='win32'?(process.versions.bun?process.execPath:cp.spawnSync('bun',['--print','process.execPath'],{encoding:'utf8'}).stdout.trim()):'';
function fixture(enabled=true,kind='production'){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-full-access-'));
  const profile={kind,coreHome:path.join(root,'home'),userData:path.join(root,'ui')};
  fs.mkdirSync(profile.coreHome);fs.mkdirSync(profile.userData);
  const configPath=path.join(profile.coreHome,'config.json');
  fs.writeFileSync(configPath,JSON.stringify({version:3,pcFullAccess:enabled,appName:'Test'}));
  let confirms=0;const actions=[];
  const make=(overrides={})=>createPcLauncherService({profile,bunPath,sharedDirectory:path.join(root,'coord'),
    confirmLocally:async()=>{confirms++;return true;},fullAccessConfigPath:configPath,
    listFixedDriveRoots:()=>['C:\\','D:\\'],audit:e=>actions.push(e),...overrides});
  return {root,profile,configPath,make,actions,get confirms(){return confirms;}};
}
windowsTest('explicit normal config starts full grant without local dialog, persists across restart and rejects DEV',async()=>{
  const f=fixture();const a=f.make();try{
    a.start();await a.heartbeat();assert.equal(a.status().enabled,true);assert.equal(a.status().fullAccess,true);
    assert.equal(a.status().expiresAt,null);assert.equal(f.confirms,0);
    assert.deepEqual(a.status().roots,['C:\\','D:\\']);
    assert.equal(a.status().permissions.length,13);assert.ok(a.status().permissions.includes('chrome.user'));assert.deepEqual(a.status().allowedApps,[]);
    const signed=JSON.parse(fs.readFileSync(path.join(f.profile.coreHome,'runtime','pc2-normal','pc-consent-state.json'),'utf8'));
    assert.equal(signed.payload.grant.fullAccess,true);assert.ok(signed.signature);
    a.suspend();const restarted=f.make();restarted.start();try{await restarted.heartbeat();assert.equal(restarted.status().enabled,true);assert.equal(f.confirms,0);
      const after=JSON.parse(fs.readFileSync(path.join(f.profile.coreHome,'runtime','pc2-normal','pc-consent-state.json'),'utf8')).payload.grant;
      assert.ok(signed.payload.grant.lineageId);assert.equal(after.lineageId,signed.payload.grant.lineageId);assert.notEqual(after.id,signed.payload.grant.id);
    }finally{restarted.suspend();}
    assert.ok(f.actions.some(e=>e.action==='full_access_enabled'));
  }finally{a.suspend();}
});
windowsTest('corrupt signed transport is reissued from explicit flag and tampered saved receipt is not trusted',async()=>{
  const f=fixture(),a=f.make();try{
    a.start();await a.heartbeat();const state=path.join(f.profile.coreHome,'runtime','pc2-normal','pc-consent-state.json');
    fs.writeFileSync(state,'{tampered');await a.heartbeat();
    const repaired=JSON.parse(fs.readFileSync(state,'utf8'));
    assert.equal(repaired.payload.grant.fullAccess,true);
    const encrypted=path.join(f.profile.userData,'pc-control','pc2-normal','pc-permanent-consent.enc');
    a.suspend();fs.writeFileSync(encrypted,'tampered');const next=f.make();next.start();try{await next.heartbeat();assert.equal(next.status().enabled,true);}finally{next.suspend();}
  }finally{a.suspend();}
});
windowsTest('full mode can be disabled from settings and old selective approval remains intact',async()=>{
  const f=fixture(),a=f.make();try{
    a.start();await a.heartbeat();assert.equal(a.status().fullAccess,true);
    const disabled=a.disableFullAccess();assert.equal(disabled.enabled,false);
    assert.equal(disabled.fullAccess,false);assert.equal(JSON.parse(fs.readFileSync(f.configPath)).pcFullAccess,false);
    a.suspend();const next=f.make();next.start();try{
      assert.equal(next.status().enabled,false);
      const project=path.join(f.root,'project');fs.mkdirSync(project);
      await next.approve({durationMs:60000,roots:[project],permissions:['files.read'],allowedApps:[]});
      assert.equal(next.status().enabled,true);assert.equal(next.status().fullAccess,false);assert.equal(f.confirms,1);
    }finally{next.suspend();}
    assert.ok(f.actions.some(e=>e.action==='full_access_disabled'));
  }finally{a.suspend();}
});
test('disable full mode IPC requires the same trusted main frame',()=>{
  const {registerPcIpc}=require('../electron/pc-service.cjs');const handlers=new Map();let disabled=0;
  const frame={url:'file:///trusted/index.html'},webContents={mainFrame:frame},win={webContents,isDestroyed:()=>false};
  registerPcIpc({register:(name,fn)=>handlers.set(name,fn),getMainWindow:()=>win,rendererNavigationAllowed:url=>url===frame.url,
    getService:()=>({disableFullAccess:()=>{disabled++;return{};}}),dialog:{}});
  assert.throws(()=>handlers.get('launcher:pc-disable-full')({sender:{},senderFrame:frame}),/pc_access_denied/);
  assert.equal(disabled,0);
  handlers.get('launcher:pc-disable-full')({sender:webContents,senderFrame:frame});assert.equal(disabled,1);
});
windowsTest('DEV profile ignores pcFullAccess even when the DEV config contains it',()=>{
  const f=fixture(true,'development'),service=f.make();
  try{service.start();assert.equal(service.status().enabled,false);assert.equal(service.status().fullAccess,false);assert.equal(f.confirms,0);}
  finally{service.suspend();}
});
windowsTest('task switch regenerates full grant, and selective grant needs explicit permission and removes it when switched off',async()=>{
  const f=fixture(),service=f.make({resolveAntigravity:()=>'C:\\agy\\agy.exe',execAntigravityUsage:async()=>({stdout:'Gemini Models\tFive Hour Limit Remaining\t82%\t2026-12-05T11:53:37Z\n',stderr:''})});
  try{
    service.start();await service.heartbeat();
    assert.equal(service.status().pcCodexTasks,false);assert.equal(service.status().pcCodexTasksConfirm,false);assert.equal(service.status().pcCodexTasksAntigravity,false);
    assert.equal(service.status().antigravityInstalled,true);
    assert.ok(!service.status().permissions.includes('codex.tasks'));
    await service.setCodexTaskFlag('pcCodexTasks',true);
    assert.ok(service.status().permissions.includes('codex.tasks'));
    await service.setCodexTaskFlag('pcCodexTasksConfirm',true);
    assert.equal(service.status().pcCodexTasksConfirm,true);
    await service.setCodexTaskFlag('pcCodexTasksAntigravity',true);
    assert.equal(service.status().pcCodexTasksAntigravity,true);
    await service.setCodexTaskFlag('pcCodexTasks',false);
    assert.ok(!service.status().permissions.includes('codex.tasks'));
    service.disableFullAccess();
    const project=path.join(f.root,'project');fs.mkdirSync(project);
    const selection={durationMs:60000,roots:[project],permissions:['jobs','codex.tasks'],allowedApps:[]};
    await assert.rejects(service.approve(selection),/pc_access_denied/);
    await service.setCodexTaskFlag('pcCodexTasks',true);
    await service.approve({ ...selection,permissions:['jobs'] });
    assert.ok(!service.status().permissions.includes('codex.tasks'));
    await service.approve(selection);assert.ok(service.status().permissions.includes('codex.tasks'));
    const expiry=service.status().expiresAt;
    await service.setCodexTaskFlag('pcCodexTasks',false);
    assert.deepEqual(service.status().permissions,['jobs']);assert.equal(service.status().expiresAt,expiry);
    await service.setCodexTaskFlag('pcCodexTasks',true);assert.deepEqual(service.status().permissions,['jobs']);
  }finally{service.suspend();}
});
windowsTest('a slow fixed-drive lookup keeps the Electron main event loop responsive',async()=>{
  const f=fixture();let release;
  const service=f.make({listFixedDriveRoots:()=>new Promise(resolve=>{release=resolve;})});
  try{
    service.start();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(typeof release,'function');
    assert.equal(service.status().enabled,false);
    release(['C:\\','D:\\']);
    await service.heartbeat();
    assert.equal(service.status().fullAccess,true);
  }finally{service.suspend();}
});
