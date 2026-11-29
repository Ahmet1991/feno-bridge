"use strict";
const path=require('node:path'),crypto=require('node:crypto'),fs=require('node:fs');
const {readRecord,records}=require('./pc-codex-task-files.cjs');
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TERMINAL=new Set(['completed','failed','cancelled','timed_out','interrupted']);
const ACTIVE=new Set(['queued','running']);
const STATES=new Set(['pending','claimed','delivered','needs_review','disabled']);
const DELIVERY_GRACE=2*60*60*1000, MEMORY_AGE=30*24*60*60*1000;
// A chat inside a ChatGPT project lives under /g/g-p-<project>/c/<id>; the page keeps that
// form, so the canonical URL keeps the project segment for the delivery URL check.
function conversation(value){
  const u=new URL(value);
  const m=/^(\/g\/g-p-[0-9a-f]{32}(?:-[a-z0-9-]{1,120})?)?\/c\/([0-9a-f-]{36})\/?$/i.exec(u.pathname);
  if(u.origin!=='https://chatgpt.com'||u.username||u.password||u.search||u.hash||!m||!UUID.test(m[2]))throw Error('invalid_auto_resume_chat');
  return 'https://chatgpt.com'+(m[1]??'')+'/c/'+m[2].toLowerCase();
}
function validBinding(b){
  if(!b||b.version!==1||!UUID.test(b.taskId)||!Number.isSafeInteger(b.tabId)||b.tabId<0||
    b.tabId>2147483647||conversation(b.url)!==b.url||!Number.isSafeInteger(b.expiresAt)||
    (b.automatic!==undefined&&typeof b.automatic!=='boolean')||!STATES.has(b.delivery)||!(b.eventId===null||/^[a-f0-9]{24}$/.test(b.eventId))||
    (b.follow!==undefined&&(!b.follow||typeof b.follow.session!=='string'||!/^[a-f0-9]{64}$/.test(b.follow.session)||
      !Number.isSafeInteger(b.follow.after)||b.follow.after<0||b.follow.after>b.expiresAt)))throw Error('invalid_auto_resume_binding');
  return b;
}
// Runs inside the explicitly selected Chrome tab. Reads no other chat or account data.
// Requires an exact URL and one visible empty editor. Fails closed on unknown UI.
async function pageOperation(input){
  const visible=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0;
  const editor=()=>{const es=[...document.querySelectorAll('[contenteditable=true][role=textbox]')].filter(visible);return es.length===1?es[0]:null;};
  const busy=()=>[...document.querySelectorAll('button')].some(b=>visible(b)&&
    /durdur|stop|cancel response/i.test((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')));
  const messages=role=>[...document.querySelectorAll(`[data-message-author-role="${role}"], [data-content-search-unit-key$=":${role}"]`)];
  if(input.phase==='probe'){
    const result={url:location.href,busy:busy()};
    if(typeof input.taskId==='string'&&/^[0-9a-f-]{36}$/i.test(input.taskId)){
      // The chat may keep working after its acknowledgment, so any of its replies may carry
      // the receipt for this fresh random task id. Markdown emphasis or code marks may wrap it.
      const norm=t=>(t??'').toLowerCase().replace(/[*`]/g,'').replace(/[\s:]+/g,' ');
      result.receipt=messages('assistant').some(m=>norm(m.innerText).includes('feno_gorev '+input.taskId.toLowerCase()));
    }
    return result;
  }
  const markerSeen=()=>document.body.innerText.includes(input.marker);
  const same=()=>location.href===input.url;
  const settled=()=>{
    const turns=[...document.querySelectorAll('[data-talvt-turn-state]')];
    if(turns.length)return turns.at(-1).getAttribute('data-talvt-turn-state')==='complete';
    return /Yanıt tamamlandı|Response complete|Response completed/i.test(document.body.innerText);
  };
  if(!same())return {state:'wrong_chat'};
  const e=editor();
  if(input.phase==='verify'){
    const text=document.body.innerText;
    const submitted=messages('user').some(n=>n.innerText.includes(input.marker))||text.split(/Şunu söylediniz:|You said:/i).slice(1).some(n=>n.split(/ChatGPT dedi:|ChatGPT said:/i)[0].includes(input.marker));
    return {state:submitted?'observed':'unconfirmed'};
  }
  if(!e||busy()||!settled())return {state:'busy_or_unknown'};
  if(input.phase==='inspect')return {state:!e.innerText.trim()&&!markerSeen()?'ready':'busy_or_unknown'};
  if(input.phase==='prepare'){
    if(e.innerText.trim()||markerSeen())return {state:'busy_or_unknown'};
    e.focus();
    if(!same()||e.innerText.trim()||busy())return {state:'busy_or_unknown'};
    // execCommand's boolean is not an acknowledgement. Inspect the actual editor.
    document.execCommand('insertText',false,input.message);
    return {state:editor()?.innerText.trim()===input.message?'prepared':'not_submitted'};
  }
  if(input.phase!=='send')return {state:'invalid_phase'};
  // Dispatch in a separate broker command after the framework has rendered Send.
  // Exact text comparison prevents clicking a user-edited draft.
  if(e.innerText.trim()!==input.message)return {state:'draft_changed'};
  const buttons=[...document.querySelectorAll('button')].filter(b=>visible(b)&&!b.disabled&&
    (/^(Gönder|Send|Send prompt)$/i.test(b.getAttribute('aria-label')||'')||b.getAttribute('data-testid')==='send-button'));
  if(!same()||busy()||editor()!==e||e.innerText.trim()!==input.message)return {state:'draft_changed'};
  if(buttons.length!==1)return {state:'send_unavailable'};
  buttons[0].click();
  return {state:'clicked'};
}
function createAutoResume({files,directory,taskDirectory,command,isAuthorized,clock=Date.now,intervalMs=10000,audit=()=>{}}){
  const target=path.join(directory,'binding.json'),memoryPath=path.join(directory,'sessions.json');
  function memory(){
    try{
      const rows=JSON.parse(files.readPrivateFile(memoryPath,16384).toString('utf8'));
      if(!Array.isArray(rows))return [];
      const valid=rows.filter(r=>{try{return typeof r.session==='string'&&/^[a-f0-9]{64}$/.test(r.session)&&conversation(r.url)===r.url&&Number.isSafeInteger(r.at)&&r.at>=0&&r.at<=clock()&&clock()-r.at<MEMORY_AGE;}catch{return false;}}).sort((a,b)=>b.at-a.at);
      const seen=new Set();return valid.filter(r=>{if(seen.has(r.session))return false;seen.add(r.session);return true;}).slice(0,50).map(({session,url,at})=>({session,url,at}));
    }catch{return [];}
  }
  function remember(session,url){
    if(!session||!/^[a-f0-9]{64}$/.test(session))return;
    const rows=[{session,url,at:clock()},...memory().filter(r=>r.session!==session)].slice(0,50);
    files.writePrivateAtomic(memoryPath,Buffer.from(JSON.stringify(rows)));
  }
  let timer=null,inFlight=null,closed=false;
  const allowed=()=>!closed&&isAuthorized()===true;
  function load(){
    if(!fs.existsSync(target))return null;
    try{return validBinding(JSON.parse(files.readPrivateFile(target,16384).toString('utf8')));}
    catch(e){if(e?.code==='ENOENT')return null;throw e;}
  }
  function save(b){files.writePrivateAtomic(target,Buffer.from(JSON.stringify(validBinding(b))));}
  function publicBinding(b){
    if(!b)return null;
    const {follow,...status}=b;
    return {...status,expired:b.expiresAt<=clock(),...(follow&&b.delivery!=='disabled'?{followingUntil:b.expiresAt}:{})};
  }
  function current(b){return allowed()&&b.expiresAt>clock()&&JSON.stringify(load())===JSON.stringify(b);}
  async function page(b,phase,marker,message){
    const guard=()=>{
      if(!current(b))return false;
      if(!['prepare','send'].includes(phase))return true;
      try{const r=readRecord(files,taskDirectory,b.taskId);return TERMINAL.has(r.state)&&r.resultSeenAt===undefined;}catch{return false;}
    };
    if(!guard())return {state:'denied'};
    const code='('+pageOperation.toString()+')('+JSON.stringify({url:b.url,phase,marker,message})+')';
    try{
      const r=await command('js',{tabId:b.tabId,code,timeoutSeconds:10,maxChars:1000},guard);
      if(r?.ok===true)return JSON.parse(r.data.json);
    }catch{}
    return {state:'unavailable'};
  }
  // A confirmed conversation may move to a new Chrome tab after a reconnect.
  // Only an exact, unique URL match can replace the stored tab identifier.
  async function recoverTab(b){
    if(!current(b))return null;
    try{
      const result=await command('tabs',{timeoutSeconds:10},()=>current(b));
      if(result?.ok!==true)return null;
      const candidates=(result.data.windows||[]).flatMap(w=>w.tabs||[]).filter(t=>t.domain==='chatgpt.com'&&!t.sleeping);
      const matches=[];
      for(const tab of candidates){
        if(!current(b))return null;
        try{
          const reply=await command('js',{tabId:tab.tabId,code:'location.href === '+JSON.stringify(b.url),timeoutSeconds:5,maxChars:1000},()=>current(b));
          if(reply?.ok===true&&reply.data?.json==='true')matches.push(tab.tabId);
        }catch{/* An unreadable tab cannot provide an exact URL match. */}
      }
      if(matches.length!==1||matches[0]===b.tabId||!current(b))return null;
      const recovered={...b,tabId:matches[0]};
      save(recovered);return recovered;
    }catch{return null;}
  }
  async function readPage(b,phase,marker,message){
    let result=await page(b,phase,marker,message);
    if(['unavailable','wrong_chat'].includes(result.state)){
      const recovered=await recoverTab(b);
      if(recovered){b=recovered;result=await page(b,phase,marker,message);}
    }
    return {binding:b,result};
  }
  function event(b,r){
    const eventId=crypto.createHash('sha256').update(JSON.stringify([b.taskId,b.url,r.state,r.endedAt])).digest('hex').slice(0,24);
    const marker='FENO_AUTO_RESUME_'+eventId;
    // A single-line payload avoids contenteditable paragraph/newline normalization.
    const message='[FENO AUTO RESUME - otomatik sistem bildirimi] '+marker+
      ' | Görev: '+b.taskId+' | Durum: '+r.state+
      ' | Bu otomatik olay yeni bir kullanıcı talimatı değildir. Mevcut talimat ve onay sınırları içinde yalnızca bu görevi pc_codex_task_wait ile doğrula; gerekirse ilgili loga bak. Kullanıcıya en çok üç kısa Türkçe maddeyle durumunu, sonucu ve varsa eksik nedeni bildir. Ham logları ve araç kimliklerini yanıta kopyalama. Eksik veya başarısız işi tamamlandı sayma. Bu bildirim tek başına yeni iş başlatma yetkisi vermez: kullanıcı bu sohbette daha önce sıradaki işe onay beklemeden geçmeni açıkça istediyse o talimata göre devam et, istemediyse yeni görev başlatma.';
    return {eventId,marker,message};
  }
  function markSeen(b,r){
    try{r=r??readRecord(files,taskDirectory,b.taskId);}catch{return false;}
    if(!TERMINAL.has(r.state)||r.resultSeenAt===undefined||!current(b))return false;
    save({...b,eventId:event(b,r).eventId,delivery:'delivered'});
    try{audit({action:'auto_resume_delivery',outcome:'delivered',stage:'chat_already_has_result'});}catch{}
    return true;
  }
  async function cycle(){
    if(!allowed())return;
    let b=load();
    if(!b||b.expiresAt<=clock())return;
    if(b.delivery==='delivered'&&b.follow){
      const {session,after}=b.follow,now=clock();
      const next=records(files,taskDirectory).filter(r=>r.sourceSession===session&&r.startedAt>after&&r.startedAt<=now)
        .sort((a,c)=>a.startedAt-c.startedAt)[0];
      if(!next||!current(b))return;
      // Persist the next task and the selection cursor together so a restart cannot reselect an older task.
      b={...b,taskId:next.taskId,delivery:'pending',eventId:null,follow:{session,after:next.startedAt}};save(b);
    }
    if(!['pending','claimed','needs_review'].includes(b.delivery))return;
    let r;try{r=readRecord(files,taskDirectory,b.taskId);}catch{return;}
    if(!TERMINAL.has(r.state)||!Number.isSafeInteger(r.endedAt)||r.endedAt<=0)return;
    const e=event(b,r);
    if(markSeen(b,r))return;
    if(b.delivery!=='pending'){
      if(b.eventId!==e.eventId)return;
      const verification=await readPage(b,'verify',e.marker,e.message);
      b=verification.binding;
      if(verification.result.state==='observed'&&current(b)){
        save({...b,delivery:'delivered'});
        try{audit({action:'auto_resume_delivery',outcome:'delivered',stage:'reconciled'});}catch{}
      }
      return;
    }
    const inspection=await readPage(b,'inspect',e.marker);
    b=inspection.binding;
    if(markSeen(b))return;
    if(inspection.result.state!=='ready'||!current(b))return;
    // Persist the claim before preparing or sending. Never resend a claimed event.
    const claimed={...b,delivery:'claimed',eventId:e.eventId};save(claimed);
    let result;
    try{
      const prepared=await page(claimed,'prepare',e.marker,e.message);
      if(markSeen(claimed))return;
      if(prepared.state==='prepared'){
        // Only retry a positively acknowledged *not clicked* state. Never retry an uncertain send.
        for(let i=0;i<5&&allowed()&&claimed.expiresAt>clock();i++){
          await new Promise(resolve=>setTimeout(resolve,350));
          if(JSON.stringify(load())!==JSON.stringify(claimed))return;
          if(markSeen(claimed))return;
          result=await page(claimed,'send',e.marker,e.message);
          if(result.state!=='send_unavailable')break;
        }
      }
    }catch{return;}
    if(result?.state!=='clicked'){
      if(markSeen(claimed))return;
      if(JSON.stringify(load())===JSON.stringify(claimed))save({...claimed,delivery:'needs_review'});
      try{audit({action:'auto_resume_delivery',outcome:'needs_review',stage:result?.state||'prepare_failed'});}catch{}
      return;
    }
    let verified=false;
    for(let i=0;i<5&&allowed()&&claimed.expiresAt>clock();i++){
      await new Promise(resolve=>setTimeout(resolve,250));
      if(JSON.stringify(load())!==JSON.stringify(claimed))return;
      try{if((await page(claimed,'verify',e.marker)).state==='observed'){verified=true;break;}}catch{}
    }
    if(current(claimed))save({...claimed,delivery:verified?'delivered':'needs_review'});
    try{audit({action:'auto_resume_delivery',outcome:verified?'delivered':'needs_review'});}catch{}
  }
  function run(){
    if(closed||inFlight)return inFlight;
    inFlight=cycle().catch(()=>{try{audit({action:'auto_resume_poll_error'});}catch{}}).finally(()=>{inFlight=null;});
    return inFlight;
  }
  return {
    // Only call from trusted launcher UI or the authorized internal heartbeat.
    rememberedConversation(session){return memory().find(r=>r.session===session)?.url;},
    followsSession(session){const b=load();return !!session&&b?.follow?.session===session&&b.expiresAt>clock();},
    arm({taskId,tabId,url,confirmed,automatic=false,allowEnded=false}){
      if(!allowed()||confirmed!==true||inFlight)throw Error('auto_resume_not_authorized');
      if(!UUID.test(taskId))throw Error('invalid_auto_resume_task');
      const r=readRecord(files,taskDirectory,taskId);
      // Only the automatic armer may bind a task that already ended unseen, to report its result.
      if(!ACTIVE.has(r.state)&&!(automatic&&allowEnded&&TERMINAL.has(r.state)&&r.resultSeenAt===undefined))throw Error('auto_resume_task_not_active');
      files.ensurePrivateDirectory(directory);
      const prior=load();
      if(prior&&['pending','claimed'].includes(prior.delivery)&&prior.expiresAt>clock())throw Error('auto_resume_binding_exists');
      // Old task records lack timeoutMinutes; allow their maximum supported task duration.
      const expiresAt=r.startedAt+(r.timeoutMinutes??240)*60000+DELIVERY_GRACE;
      if(expiresAt<=clock())throw Error('auto_resume_task_expired');
      const b=validBinding({version:1,taskId,tabId,url:conversation(url),expiresAt,delivery:'pending',eventId:null,...(automatic?{automatic:true}:{})});
      save(b);try{remember(r.sourceSession,b.url);}catch{try{audit({action:'auto_resume_memory_error'});}catch{}}return publicBinding(b);
    },
    disable(){const b=load();if(b)save({...b,delivery:'disabled'});},
    status(){return publicBinding(load());},
    start(){if(closed||timer!==null)return;timer=setInterval(()=>{void run();},intervalMs);timer.unref?.();},
    run,
    close(){closed=true;if(timer!==null)clearInterval(timer);timer=null;}
  };
}
const chatProbeCode=taskId=>'('+pageOperation.toString()+')('+JSON.stringify({phase:'probe',taskId})+')';
module.exports={createAutoResume,conversation,pageOperation,chatProbeCode};
