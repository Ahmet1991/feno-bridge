import {pageOperation} from './dom.js';
import {createRecord,recordEvent,textualMime,boundedJson,consoleEntries,networkEntries} from './recording.js';
const fail = (code,reason) => { throw Object.assign(new Error(code),reason?{reason}:{}); };
const reject=reason=>fail('pc_chrome_rejected',reason);
// Memory Saver discards or freezes background tabs. Page scripts and the debugger cannot reach
// them until the tab is reloaded or the user opens it, so report that instead of a blocked page.
const asleep=t=>t?.discarded===true||t?.frozen===true;
export function allowedUrl(raw) {
  try {
    const u = new URL(raw);
    return ['http:','https:'].includes(u.protocol) && !u.username && !u.password &&
      u.hostname !== 'chromewebstore.google.com' && !(u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore'));
  } catch { return false; }
}
const keyMap={ENTER:['Enter','Enter',13],ESC:['Escape','Escape',27],TAB:['Tab','Tab',9],SPACE:[' ','Space',32],BACKSPACE:['Backspace','Backspace',8],DELETE:['Delete','Delete',46],UP:['ArrowUp','ArrowUp',38],DOWN:['ArrowDown','ArrowDown',40],LEFT:['ArrowLeft','ArrowLeft',37],RIGHT:['ArrowRight','ArrowRight',39],HOME:['Home','Home',36],END:['End','End',35],PAGEUP:['PageUp','PageUp',33],PAGEDOWN:['PageDown','PageDown',34]};
export function createChromeEngine(chrome,{idleMs=15000,captureMs=1300,recordIdleMs=120000}={}) {
  const sessions=new Map(), shots=new Map(), refs=new Map(), cursors=new Map(), records=new Map(), choosers=new Map();
  const ownedKey='fenoOwnedTabs';
  // Tab IDs are stable during a browser session, including an extension reload.
  // Clear persisted ownership on a new browser startup to avoid reused tab IDs.
  async function owned(){return (await chrome.storage.local.get(ownedKey))[ownedKey]||[];}
  let storageQueue=Promise.resolve();
  function changeOwned(id,add){const work=storageQueue.catch(()=>{}).then(async()=>{const ids=(await owned()).filter(x=>x!==id);if(add)ids.push(id);await chrome.storage.local.set({[ownedKey]:ids});});storageQueue=work;return work;}
  function resetOwnership(){const work=storageQueue.catch(()=>{}).then(()=>chrome.storage.local.set({[ownedKey]:[]}));storageQueue=work;return work;}
  let epoch=0;
  const invalidate=id=>{shots.delete(id);refs.delete(id);};
  async function detach(id) {
    const s=sessions.get(id); if(!s)return;
    clearTimeout(s.timer);sessions.delete(id);
    try { await chrome.debugger.detach({tabId:id}); } catch {}
    await chrome.action.setBadgeText({tabId:id,text:''}).catch(()=>{});
  }
  async function run(action,a,signal) {
  const runEpoch=epoch;
  const check=()=>{if(signal?.aborted)fail('pc_chrome_timeout');if(epoch!==runEpoch)fail('pc_chrome_not_connected');};
  async function wait(promise) {
    check();
    if(!signal)return promise;
    let abort;
    try{return await Promise.race([promise,new Promise((_,reject)=>{abort=()=>reject(new Error('pc_chrome_timeout'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();})]);}
    finally{signal.removeEventListener('abort',abort);}
  }
  async function tab(id) {
    check();
    if (!Number.isSafeInteger(id)||id<0) fail('pc_chrome_tab_not_found');
    let t; try { t=await wait(chrome.tabs.get(id)); } catch { check();fail('pc_chrome_tab_not_found'); }
    check();
    if (t.incognito || !allowedUrl(t.url) || (t.pendingUrl && !allowedUrl(t.pendingUrl))) fail('pc_chrome_blocked_page');
    return t;
  }
  async function page(id,action,args) {
    await tab(id);
    try {
      const [v]=await wait(chrome.scripting.executeScript({target:{tabId:id},func:pageOperation,args:[action,args||{}],world:'ISOLATED'}));
      check();return v?.result;
    } catch {
      check();
      // Chrome may discard the tab between the state check and the injection.
      let t;try{t=await wait(chrome.tabs.get(id));}catch{check();}
      fail(asleep(t)?'pc_chrome_tab_sleeping':'pc_chrome_blocked_page');
    }
  }
  async function command(id,method,params={}) {
    await tab(id);
    const result=await wait(chrome.debugger.sendCommand({tabId:id},method,params));check();return result;
  }
  async function deadline(promise,ms) {
    let timer;
    try {
      return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('pc_chrome_timeout')),ms);})]);
    } finally {clearTimeout(timer);}
  }
  const bounded=(id,method,params,ms)=>deadline(command(id,method,params),ms);
  async function frames(id,fn) {
    const hidden=await page(id,'visibility')==='hidden';
    if(!hidden)return fn();
    const session=sessions.get(id);
    session.screencast=true;
    try {
      await bounded(id,'Page.startScreencast',{format:'jpeg',quality:20,maxWidth:160,maxHeight:120,everyNthFrame:1},600);
      return await fn();
    } finally {
      // Cleanup must work even after the calling signal has been aborted.
      // Detach the debugger if Chrome does not acknowledge stop.
      if(sessions.get(id)===session){
        try{await deadline(chrome.debugger.sendCommand({tabId:id},'Page.stopScreencast',{}),400);}
        catch{await detach(id);}
        finally{session.screencast=false;}
        if(session.reset)await detach(id);
      }
    }
  }
  async function focused(id,fn) {
    const session=sessions.get(id);
    try{
      await bounded(id,'Emulation.setFocusEmulationEnabled',{enabled:true},600);
      return await fn();
    }finally{
      if(sessions.get(id)===session){
        try{await deadline(chrome.debugger.sendCommand({tabId:id},'Emulation.setFocusEmulationEnabled',{enabled:false}),400);}
        catch{if(session.screencast)session.reset=true;else await detach(id);}
      }
    }
  }
  async function mouseFrames(id,fn) {
    if(await page(id,'visibility')!=='hidden')return fn();
    return frames(id,()=>focused(id,fn));
  }
  async function using(id,fn) {
    await tab(id);
    let s=sessions.get(id);
    if(!s) {
      await chrome.debugger.attach({tabId:id},'1.3');
      s={};sessions.set(id,s);
      if(epoch!==runEpoch||signal?.aborted){await detach(id);check();}
      await chrome.action.setBadgeText({tabId:id,text:'PC2'});
    }
    clearTimeout(s.timer);
    try {
      check();
      return await fn();
    } finally {
      if(sessions.get(id)===s){if(signal?.aborted||epoch!==runEpoch){invalidate(id);await detach(id);}else s.timer=setTimeout(()=>void detach(id),s.recording?recordIdleMs:idleMs);}
    }
  }
  function touch(id){const s=sessions.get(id);if(s?.recording){clearTimeout(s.timer);s.timer=setTimeout(()=>void detach(id),recordIdleMs);}}
  async function recording(id,domain){
    let r=records.get(id);if(!r||r.domain!==domain){r=createRecord(domain);records.set(id,r);}
    const s=sessions.get(id);if(!s.recording){
      // Response handles belong to the previous debugger attachment.
      for(const e of r.requests.values())e.finished=false;
      s.recording=true;
      try{await command(id,'Runtime.enable');await command(id,'Log.enable');await command(id,'Network.enable',{maxTotalBufferSize:8*1024*1024,maxResourceBufferSize:1024*1024});}
      catch(e){await detach(id);throw e;}
    }
    return r;
  }
  async function upload(id,a){
    const marker=crypto.randomUUID();
    const target=await page(id,'uploadTarget',{ref:a.ref,documentId:refs.get(id),marker});
    if(!target)fail('pc_chrome_ref_stale');
    if(target.ok===false)reject(target.reason||'Dosya alanı kullanılamıyor.');
    let node;
    try{
      if(target.direct){
        const {root}=await command(id,'DOM.getDocument');
        const found=await command(id,'DOM.querySelector',{nodeId:root.nodeId,selector:'input[data-feno-upload="'+marker+'"]'});
        if(!found.nodeId)fail('pc_chrome_ref_stale');node={nodeId:found.nodeId};
      }else{
        let resolve;const opened=new Promise(r=>{resolve=r;});choosers.set(id,resolve);
        // Do not click until the interception is acknowledged by Chrome.
        await command(id,'Page.enable');
        await command(id,'Page.setInterceptFileChooserDialog',{enabled:true});
        const p=await page(id,'ref',{ref:a.ref,documentId:refs.get(id)});if(!p)fail('pc_chrome_ref_stale');
        await guard(id,p);
        await click(id,{x:p.x,y:p.y});
        const event=await wait(deadline(opened,Math.min(5000,Math.max(500,(a.timeoutSeconds||30)*1000-1000))));
        if(!event.backendNodeId)reject('Dosya seçici girdisi bulunamadı.');node={backendNodeId:event.backendNodeId};
      }
      await command(id,'DOM.setFileInputFiles',{...node,files:a.paths});
      const {object}=await command(id,'DOM.resolveNode',node);
      try{const {result}=await command(id,'Runtime.callFunctionOn',{objectId:object.objectId,functionDeclaration:'function(){return Array.from(this.files||[],f=>({name:f.name,size:f.size}));}',returnByValue:true});return {files:result.value,...(target.via?{via:target.via}:{})};}
      finally{await command(id,'Runtime.releaseObject',{objectId:object.objectId}).catch(()=>{});}
    }finally{
      choosers.delete(id);
      if(target.direct)await deadline(chrome.scripting.executeScript({target:{tabId:id},func:pageOperation,args:['uploadCleanup',{marker}],world:'ISOLATED'}),600).catch(()=>{});
      else if(sessions.has(id))try{await deadline(chrome.debugger.sendCommand({tabId:id},'Page.setInterceptFileChooserDialog',{enabled:false}),600);}catch{await detach(id);}
    }
  }
  async function cursor(id,p,click=false) {
    cursors.set(id,p);
    await page(id,'cursor',{...p,click});
  }
  const same=(a,b)=>a&&b&&a.id===b.id&&['width','height','scale','dpr'].every(k=>Math.abs(a[k]-b[k])<0.01);
  async function screenshot(id,includeCursor) {
    shots.delete(id);
    const v=await page(id,'viewport');
    if(!includeCursor&&cursors.has(id))await page(id,'cursor',{hide:true});
    let shot;
    try{
      const params={format:'png',fromSurface:true,captureBeyondViewport:false};
      shot=await frames(id,async()=>{
        try{return await bounded(id,'Page.captureScreenshot',params,captureMs);}
        catch{
          check();
          const retry=()=>bounded(id,'Page.captureScreenshot',params,captureMs);
          // All modern Chrome screenshots must come from the surface. Focus
          // emulation briefly wakes a hidden renderer without selecting its tab.
          return sessions.get(id)?.screencast?focused(id,retry):retry();
        }
      });
    }
    finally{if(!includeCursor&&cursors.has(id))await page(id,'cursor',{restore:true}).catch(()=>{});}
    const bytes=Uint8Array.from(atob(shot.data.slice(0,32)),c=>c.charCodeAt(0));
    const view=new DataView(bytes.buffer),width=view.getUint32(16),height=view.getUint32(20);
    if(!width||!height||!same(v,await page(id,'viewport'))) fail('pc_chrome_ref_stale');
    shots.set(id,{v,width,height});
    return {mimeType:'image/png',base64:shot.data,width,height,title:'Kendi Chrome sekmeniz'};
  }
  async function point(id,x,y) {
    const s=shots.get(id);
    if(!s)fail('pc_chrome_screenshot_required');
    if(!same(s.v,await page(id,'viewport'))) fail('pc_chrome_ref_stale');
    if(!Number.isInteger(x)||!Number.isInteger(y)||x<0||y<0||x>=s.width||y>=s.height)fail('pc_invalid_argument');
    return {x:x*s.v.width/s.width,y:y*s.v.height/s.height};
  }
  async function guard(id,p) {
    const result=await page(id,'guard',{point:p});
    if(!result||result.blocked)fail('pc_chrome_blocked_page');
    return result.sensitive;
  }
  const mouse=(id,type,p,extra={})=>command(id,'Input.dispatchMouseEvent',{type,...p,...extra});
  async function click(id,p,button='left',count=1) {
    await cursor(id,p,true);
    await mouseFrames(id,async()=>{
      await tab(id);
      const events=[{type:'mouseMoved',...p}];
      for(let i=1;i<=count;i++){
        events.push({type:'mousePressed',...p,button,buttons:button==='right'?2:1,clickCount:i});
        events.push({type:'mouseReleased',...p,button,buttons:0,clickCount:i});
      }
      // CDP sends events in order; allow their acknowledgements to overlap.
      await wait(Promise.all(events.map(params=>chrome.debugger.sendCommand({tabId:id},'Input.dispatchMouseEvent',params))));
    });
  }
  async function key(id,k) {
    k=String(k).toUpperCase();if(k==='ESCAPE')k='ESC';
    const item=keyMap[k];if(!item)fail('pc_invalid_argument');
    const [key,code,windowsVirtualKeyCode]=item;
    const params={key,code,windowsVirtualKeyCode};
    await command(id,'Input.dispatchKeyEvent',{type:'keyDown',...params,...(k==='ENTER'?{text:'\r'}:k==='SPACE'?{text:' '}: {})});
    await command(id,'Input.dispatchKeyEvent',{type:'keyUp',...params});
  }
  async function computer(id,a) {
    if(a.action==='screenshot')return screenshot(id,a.includeCursor===true);
    const p=a.x===undefined?undefined:await point(id,a.x,a.y);
    if(!p&&!['type','key'].includes(a.action))fail('pc_invalid_argument');
    if(p)await guard(id,p);
    if(['click','double_click','right_click'].includes(a.action))await click(id,p,a.action==='right_click'?'right':'left',a.action==='double_click'?2:1);
    else if(a.action==='hover'){await cursor(id,p);await mouseFrames(id,()=>mouse(id,'mouseMoved',p));}
    else if(a.action==='scroll'){await cursor(id,p);return {ok:true,...await page(id,'scroll',{point:p,deltaX:a.deltaX??0,delta:a.delta??600})};}
    else if(a.action==='drag'){
      const end=await point(id,a.endX,a.endY);await guard(id,end);
      await cursor(id,p,true);await mouseFrames(id,async()=>{
      await mouse(id,'mouseMoved',p);await mouse(id,'mousePressed',p,{button:'left',buttons:1,clickCount:1});
      let last=p;
      try{for(let i=1;i<=12;i++){last={x:p.x+(end.x-p.x)*i/12,y:p.y+(end.y-p.y)*i/12};await cursor(id,last);await mouse(id,'mouseMoved',last,{button:'left',buttons:1});}}
      finally{await mouse(id,'mouseReleased',last,{button:'left',buttons:0,clickCount:1});}
      });
    } else if(a.action==='type'||a.action==='key'){
      if(p)await click(id,p);
      await guard(id);
      if(a.action==='type')await command(id,'Input.insertText',{text:a.text});else await key(id,a.key);
    } else fail('pc_invalid_argument');
    return {ok:true};
  }
    check();
    if(action==='tabs'){
      // 28.11: ChatGPT installed as a Chrome app runs in an 'app' window; listing only 'normal' windows
      // hid the user's chat, so Auto Resume never found it and no task notice arrived.
      const windows=await wait(chrome.windows.getAll({populate:true,windowTypes:['normal','popup','app']}));check();
      return {windows:windows.filter(w=>!w.incognito).map(w=>({windowId:w.id,focused:w.focused,tabs:(w.tabs||[]).filter(t=>!t.incognito&&allowedUrl(t.url)).map(t=>({tabId:t.id,title:t.title||'',domain:new URL(t.url).hostname,active:t.active,...(asleep(t)?{sleeping:true}:{})}))}))};
    }
    if(action==='open'){
      if(!allowedUrl(a.url))fail('pc_chrome_blocked_page');
      const t=await wait(chrome.tabs.create({url:a.url,active:false}));check();await changeOwned(t.id,true);return {tabId:t.id,domain:new URL(a.url).hostname};
    }
    const id=a.tabId,t=await tab(id),domain=new URL(t.url).hostname;
    touch(id);
    if(action==='keep_awake'){
      // Auto Resume only: Memory Saver must not discard the chat a task reports to. A discarded
      // tab holds no live page, so reloading it loses nothing; a frozen one is left alone.
      if(domain!=='chatgpt.com')reject('Yalnız ChatGPT sekmesi uyanık tutulur.');
      await wait(chrome.tabs.update(id,{autoDiscardable:false}));check();
      const woke=t.discarded===true;
      if(woke){invalidate(id);await wait(chrome.tabs.reload(id));}
      return {ok:true,domain,woke};
    }
    if(action==='close'){
      const canClose=async t=>{if(t.pinned)reject('Sabitlenmiş sekme kapatılamaz.');
        if((await wait(chrome.tabs.query({windowId:t.windowId}))).length<=1)reject('Pencerenin son sekmesi kapatılamaz.');
        if(t.active)reject('Etkin sekme kapatılamaz; arka plandaki sekmeyi seçin.');};
      await canClose(t);await storageQueue;
      if(a.userTab!==true&&!(await owned()).includes(id))reject('Kullanıcı sekmesi için userTab:true gerekir.');
      await canClose(await tab(id));await wait(chrome.tabs.remove(id));await changeOwned(id,false);return {ok:true,domain};
    }
    if(action==='go'){
      invalidate(id);
      try{if(a.action==='back')await wait(chrome.tabs.goBack(id));else if(a.action==='forward')await wait(chrome.tabs.goForward(id));else if(a.action==='reload')await wait(chrome.tabs.reload(id));else fail('pc_invalid_argument');}
      catch(e){check();if(e.message==='pc_invalid_argument')throw e;reject('Bu yönde geçmiş yok veya sayfa yenilenemedi.');}
      return {ok:true,domain};
    }
    if(action==='navigate'){
      if(!allowedUrl(a.url))fail('pc_chrome_blocked_page');
      invalidate(id);if(!sessions.get(id)?.recording)await detach(id);check();await chrome.tabs.update(id,{url:a.url});return {ok:true,domain:new URL(a.url).hostname};
    }
    // Closing, history and navigation work on a sleeping tab; everything below needs its live page.
    if(asleep(t))fail('pc_chrome_tab_sleeping');
    if(action==='read'||action==='find'){
      const result=await page(id,action,a);refs.set(id,result.documentId);delete result.documentId;
      return {...result,domain};
    }
    if(action==='form'){
      const result=await page(id,'form',{ref:a.ref,documentId:refs.get(id),value:a.value});
      if(!result)fail('pc_chrome_ref_stale');if(!result.ok)reject(result.reason||'Form alanı değiştirilemedi.');return {...result,domain};
    }
    // DOM scrolling does not need a debugger attachment.
    if(action==='computer'&&a.x!==undefined&&!shots.has(id))fail('pc_chrome_screenshot_required');
    if(action==='computer'&&a.action==='scroll'&&!sessions.has(id))return {...await computer(id,a),domain};
    const result=await using(id,async()=>{
      if(action==='upload')return upload(id,a);
      if(action==='js'){
        await guard(id);
        let r;
        try{r=await bounded(id,'Runtime.evaluate',{expression:a.code,awaitPromise:true,returnByValue:true,timeout:Math.max(100,(a.timeoutSeconds||30)*1000-500)},Math.max(100,(a.timeoutSeconds||30)*1000-250));}
        catch(e){if(e.message==='pc_chrome_timeout'||/timed out|timeout|terminated/i.test(e.message)){await detach(id);fail('pc_chrome_timeout');}throw e;}
        if(r.exceptionDetails){const e=r.exceptionDetails;fail('pc_chrome_js_exception','Satır '+((e.lineNumber??0)+1)+': '+String(e.exception?.description||e.text).slice(0,3000));}
        return boundedJson(r.result?.value??r.result?.unserializableValue??null,a.maxChars);
      }
      if(action==='console'||action==='network'){
        const r=await recording(id,domain);
        if(action==='console'){if(a.clear)r.entries.length=0;return {entries:consoleEntries(r,a),...(r.entries.length?{}:{hint:'Kayıt başladı; sayfayı yenileyip tekrar çağır'})};}
        if(a.requestId){const e=r.requests.get(a.requestId);if(!e?.finished||!textualMime(e.mimeType))reject('Metin yanıtı bulunamadı veya kayıt süresi doldu.');
          let body;try{body=await command(id,'Network.getResponseBody',{requestId:a.requestId});}catch{check();reject('Metin yanıtı artık Chrome tamponunda bulunmuyor.');}
          const value=body.base64Encoded?new TextDecoder().decode(Uint8Array.from(atob(body.body),s=>s.charCodeAt(0))):body.body;
          const max=a.maxChars||20000;return {requestId:a.requestId,body:value.slice(0,max),truncated:value.length>max};}
        return {entries:networkEntries(r,a),...(r.requests.size?{}:{hint:'Kayıt başladı; sayfayı yenileyip tekrar çağır'})};
      }
      if(action==='computer')return computer(id,a);
      if(!['click','type'].includes(action))fail('pc_invalid_argument');
      const p=await page(id,'ref',{ref:a.ref,documentId:refs.get(id)});
      if(!p)fail('pc_chrome_ref_stale');
      if(action==='type')await guard(id,p);
      await click(id,{x:p.x,y:p.y});
      if(action==='type'){
        await guard(id);
        await command(id,'Input.insertText',{text:a.text});
      }
      return {ok:true};
    });
    return {...result,domain};
  }
  chrome.tabs.onUpdated.addListener((id,change)=>{
    if(change.status==='loading'||change.url)invalidate(id);
    if(change.url){if(!allowedUrl(change.url)){records.delete(id);void detach(id);}else{const r=records.get(id);if(r&&r.domain!==new URL(change.url).hostname)records.set(id,createRecord(new URL(change.url).hostname));}}
    if(change.status==='complete')cursors.delete(id);
  });
  chrome.tabs.onRemoved.addListener(id=>{invalidate(id);cursors.delete(id);records.delete(id);void changeOwned(id,false).catch(()=>{});void detach(id);});
  chrome.debugger.onDetach.addListener(({tabId:id})=>{
    const s=sessions.get(id);if(s)clearTimeout(s.timer);sessions.delete(id);
    void chrome.action.setBadgeText({tabId:id,text:''}).catch(()=>{});
  });
  chrome.debugger.onEvent?.addListener((source,method,params)=>{
    if(method==='Page.fileChooserOpened')choosers.get(source.tabId)?.(params);
    const r=records.get(source.tabId);if(r&&sessions.get(source.tabId)?.recording)recordEvent(r,method,params);
    if(method==='Page.screencastFrame'&&sessions.get(source.tabId)?.screencast)
      void chrome.debugger.sendCommand(source,'Page.screencastFrameAck',{sessionId:params.sessionId}).catch(()=>{});
  });
  return {run,resetOwnership,disconnect:async()=>{epoch++;shots.clear();refs.clear();cursors.clear();records.clear();choosers.clear();await Promise.all([...sessions.keys()].map(detach));}};
}
