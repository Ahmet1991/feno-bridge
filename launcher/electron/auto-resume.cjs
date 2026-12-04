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
    (b.automatic!==undefined&&typeof b.automatic!=='boolean')||(b.longChat!==undefined&&typeof b.longChat!=='boolean')||
    (b.handover!==undefined&&!['waiting','started','done','failed'].includes(b.handover))||(b.handoverSince!==undefined&&!Number.isSafeInteger(b.handoverSince))||
    (b.handoverUrl!==undefined&&conversation(b.handoverUrl)!==b.handoverUrl)||(b.handoverAttempts!==undefined&&(!Number.isSafeInteger(b.handoverAttempts)||b.handoverAttempts<0))||!STATES.has(b.delivery)||!(b.eventId===null||/^[a-f0-9]{24}$/.test(b.eventId))||
    (b.follow!==undefined&&(!b.follow||typeof b.follow.session!=='string'||!/^[a-f0-9]{64}$/.test(b.follow.session)||
      !Number.isSafeInteger(b.follow.after)||b.follow.after<0||b.follow.after>b.expiresAt)))throw Error('invalid_auto_resume_binding');
  return b;
}
// Runs inside the explicitly selected Chrome tab. Reads no other chat or account data.
// Requires an exact URL and one visible empty editor. Fails closed on unknown UI.
async function pageOperation(input){
  const flat=t=>(t??'').replace(/\s+/g,' ').trim();
  const visible=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0;
  // 02.12: in a background tab the composer was laid out with zero width; a rendered box is enough for it.
  const rendered=e=>typeof e.getClientRects!=='function'?visible(e):e.getClientRects().length>0&&(typeof getComputedStyle!=='function'||getComputedStyle(e).visibility!=='hidden');
  const editor=()=>{const es=[...document.querySelectorAll('[contenteditable=true][role=textbox]')].filter(rendered);return es.length===1?es[0]:null;};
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
  // The reason tells a stuck delivery apart: no single visible editor, a running reply, or an unfinished turn.
  if(!e||busy()||!settled())return {state:'busy_or_unknown',reason:!e?'no_editor':busy()?'busy':'not_settled'};
  // The chat's text size tells a conversation grown too long to stay responsive (textContent forces no layout).
  if(input.phase==='inspect')return !e.innerText.trim()&&!markerSeen()?((size)=>Number.isSafeInteger(size)?{state:'ready',size}:{state:'ready'})(((typeof document.querySelector==='function'&&document.querySelector('main'))||document.body)?.textContent?.length):{state:'busy_or_unknown',reason:e.innerText.trim()?'draft':'marker_seen'};
  if(input.phase==='prepare'){
    if(e.innerText.trim()||markerSeen())return {state:'busy_or_unknown'};
    e.focus();
    if(!same()||e.innerText.trim()||busy())return {state:'busy_or_unknown'};
    // execCommand's boolean is not an acknowledgement. Inspect the actual editor.
    document.execCommand('insertText',false,input.message);
    return {state:flat(editor()?.innerText)===flat(input.message)?'prepared':'not_submitted'};
  }
  if(input.phase!=='send')return {state:'invalid_phase'};
  // Dispatch in a separate broker command after the framework has rendered Send.
  // Exact text comparison prevents clicking a user-edited draft.
  // An empty editor with no marker anywhere on the page means the notification was never staged.
  if(!e.innerText.trim()&&!markerSeen())return {state:'not_staged'};
  if(flat(e.innerText)!==flat(input.message))return {state:'draft_changed'};
  const buttons=[...document.querySelectorAll('button')].filter(b=>visible(b)&&!b.disabled&&
    (/^(Gönder|Send|Send prompt)$/i.test(b.getAttribute('aria-label')||'')||b.getAttribute('data-testid')==='send-button'));
  if(!same()||busy()||editor()!==e||flat(e.innerText)!==flat(input.message))return {state:'draft_changed'};
  if(buttons.length!==1)return {state:'send_unavailable'};
  buttons[0].click();
  return {state:'clicked'};
}
// Each Codex task has its own binding file, so concurrent tasks report to their own chats.
// The file name is the binding id: the task id at arm time. A follow binding keeps its file
// when it moves on to the next task of the same chat session.
// 01.12: a chat of about 450 000 characters froze its Chrome tab and used a whole CPU core. Above this size
// the notice also asks the chat to save its status and suggest a new chat.
const LONG_CHAT_CHARS=250000;
// 02.12 (user's standing permission): a long chat that answers DEVIR_HAZIR is handed over once to a new chat
// in the same project. It is given up when the word does not come within an hour.
const HANDOVER_WAIT_MS=60*60000,HANDOVER_CHECK_MS=30000,HANDOVER_ATTEMPTS=3;
const handoverMessage=url=>'[FENO DEVİR - otomatik] Önceki sohbet çok uzadığı için Feno bu projede yeni sohbet açtı. Önceki sohbet: '+url+
  ' | Kullanıcının kalıcı talimatı: onay bekleme ve durma. Proje durum dosyasını, son commit\'i ve açık Feno görevlerini (pc_codex_task_list) oku; '+
  'güncel iş listesini (bitenler ve sıradakiler) ve genel ilerleme yüzdesini kısa yaz, sonra projenin talimatlarına uyarak sıradaki işe hemen devam et.';
const MAX_BINDINGS=16,BINDING_RETENTION=7*24*60*60*1000,REOPEN_INTERVAL=5*60000;
function createAutoResume({files,directory,taskDirectory,command,isAuthorized,clock=Date.now,intervalMs=10000,audit=()=>{}}){
  const bindingsDirectory=path.join(directory,'bindings'),legacyTarget=path.join(directory,'binding.json'),memoryPath=path.join(directory,'sessions.json');
  const target=bid=>{if(!UUID.test(bid))throw Error('invalid_auto_resume_binding');return path.join(bindingsDirectory,bid.toLowerCase()+'.json');};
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
  let timer=null,inFlight=null,closed=false,processing=null;
  // Why each pending binding is still waiting; kept in memory so status reads never rewrite bindings.
  const waiting=new Map(),reopened=new Map();
  const allowed=()=>!closed&&isAuthorized()===true;
  /** Move a single-binding file written before concurrent tasks into the per-task folder, once. */
  function migrate(){
    if(!fs.existsSync(legacyTarget))return;
    try{
      files.assertPrivatePath?.(legacyTarget);
      const legacy=validBinding(JSON.parse(files.readPrivateFile(legacyTarget,16384).toString('utf8')));
      files.ensurePrivateDirectory(bindingsDirectory);
      if(!fs.existsSync(target(legacy.taskId)))files.writePrivateAtomic(target(legacy.taskId),Buffer.from(JSON.stringify(legacy)));
      fs.renameSync(legacyTarget,legacyTarget+'.migrated');
      try{audit({action:'auto_resume_binding_migrated'});}catch{}
    }catch{try{audit({action:'auto_resume_migration_error'});}catch{}}
  }
  // 01.12: every private read starts a verifying helper process. Guards re-read the binding up to
  // twice a second and each cycle read every binding, which kept the launcher busy for minutes on a
  // loaded PC. An unchanged file (same size and times) is served from memory.
  const cache=new Map();
  const signature=st=>st.size+':'+st.mtimeMs+':'+st.ctimeMs+':'+st.ino;
  function load(bid){
    const p=target(bid);
    let st;try{st=fs.statSync(p);}catch(e){if(e?.code==='ENOENT'){cache.delete(bid);return null;}throw e;}
    const hit=cache.get(bid);
    if(hit&&hit.sig===signature(st))return JSON.parse(hit.json);
    try{
      const json=JSON.stringify(validBinding(JSON.parse(files.readPrivateFile(p,16384).toString('utf8'))));
      cache.set(bid,{sig:signature(st),json});return JSON.parse(json);
    }catch(e){cache.delete(bid);if(e?.code==='ENOENT')return null;throw e;}
  }
  function save(bid,b){
    const json=JSON.stringify(validBinding(b));
    files.ensurePrivateDirectory(bindingsDirectory);files.writePrivateAtomic(target(bid),Buffer.from(json));
    try{cache.set(bid,{sig:signature(fs.statSync(target(bid))),json});}catch{cache.delete(bid);}
  }
  /** Every readable binding, newest expiry first; long-expired files are pruned. */
  function list(){
    migrate();
    if(!fs.existsSync(bindingsDirectory))return [];
    const rows=[];
    for(const name of fs.readdirSync(bindingsDirectory)){
      const m=/^([0-9a-f-]{36})\.json$/i.exec(name);if(!m||!UUID.test(m[1]))continue;
      let b;try{b=load(m[1]);}catch{continue;}
      if(!b)continue;
      if(b.expiresAt+BINDING_RETENTION<=clock()){
        try{files.assertPrivatePath?.(target(m[1]));fs.rmSync(target(m[1]),{force:true});}catch{}
        continue;
      }
      rows.push({bid:m[1].toLowerCase(),binding:b});
    }
    return rows.sort((a,c)=>c.binding.expiresAt-a.binding.expiresAt);
  }
  const open=b=>['pending','claimed'].includes(b.delivery)&&b.expiresAt>clock();
  function publicBinding(b,bid){
    if(!b)return null;
    const {follow,...status}=b;const wait=bid?waiting.get(bid):undefined;
    return {...status,expired:b.expiresAt<=clock(),...(follow&&b.delivery!=='disabled'?{followingUntil:b.expiresAt}:{}),
      ...(wait&&b.delivery==='pending'?{waitingReason:wait.reason,waitingSince:wait.since}:{})};
  }
  function current(bid,b){return allowed()&&b.expiresAt>clock()&&JSON.stringify(load(bid))===JSON.stringify(b);}
  function noteWaiting(bid,reason){
    const prior=waiting.get(bid);
    if(prior?.reason===reason)return;
    waiting.set(bid,{reason,since:clock()});
    // One audit line per change of reason, not one per ten-second poll.
    try{audit({action:'auto_resume_delivery',outcome:'waiting',stage:reason});}catch{}
  }
  async function page(bid,b,phase,marker,message){
    const guard=()=>{
      if(!current(bid,b))return false;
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
  async function recoverTab(bid,b){
    if(!current(bid,b))return null;
    try{
      const result=await command('tabs',{timeoutSeconds:25},()=>current(bid,b));
      if(result?.ok!==true)return null;
      const candidates=(result.data.windows||[]).flatMap(w=>w.tabs||[]).filter(t=>t.domain==='chatgpt.com'&&!t.sleeping);
      const matches=[];let unreadable=false;
      for(const tab of candidates){
        if(!current(bid,b))return null;
        try{
          const reply=await command('js',{tabId:tab.tabId,code:'location.href === '+JSON.stringify(b.url),timeoutSeconds:5,maxChars:1000},()=>current(bid,b));
          if(reply?.ok===true&&reply.data?.json==='true')matches.push(tab.tabId);
          else if(reply?.ok!==true)unreadable=true;
        }catch{unreadable=true;/* An unreadable tab cannot provide an exact URL match. */}
      }
      if(!matches.length&&current(bid,b)){
        // The bound chat may be asleep (Memory Saver). Wake sleeping ChatGPT tabs for the next cycle.
        const sleeping=(result.data.windows||[]).flatMap(w=>w.tabs||[]).filter(t=>t.domain==='chatgpt.com'&&t.sleeping).slice(0,4);
        for(const tab of sleeping){
          if(!current(bid,b))break;
          try{await command('keep_awake',{tabId:tab.tabId,timeoutSeconds:10},()=>current(bid,b));}catch{}
        }
        // 01.12: another tool navigated the bound tab to a different chat, and the chat was open nowhere
        // else. When every ChatGPT tab was read, reopen the chat in a background tab (once per 5 minutes).
        if(!sleeping.length&&!unreadable&&clock()-(reopened.get(bid)??-Infinity)>=REOPEN_INTERVAL&&current(bid,b)){
          reopened.set(bid,clock());
          try{const opened=await command('open',{url:b.url,timeoutSeconds:25},()=>current(bid,b));
            if(opened?.ok===true)try{audit({action:'auto_resume_delivery',outcome:'waiting',stage:'reopening_chat'});}catch{}}catch{}
        }
      }
      if(matches.length!==1||matches[0]===b.tabId||!current(bid,b))return null;
      const recovered={...b,tabId:matches[0]};
      save(bid,recovered);return recovered;
    }catch{return null;}
  }
  async function readPage(bid,b,phase,marker,message){
    let result=await page(bid,b,phase,marker,message);
    if(['unavailable','wrong_chat'].includes(result.state)){
      const recovered=await recoverTab(bid,b);
      if(recovered){b=recovered;result=await page(bid,b,phase,marker,message);}
    }
    return {binding:b,result};
  }
  function event(b,r){
    const eventId=crypto.createHash('sha256').update(JSON.stringify([b.taskId,b.url,r.state,r.endedAt])).digest('hex').slice(0,24);
    const marker='FENO_AUTO_RESUME_'+eventId;
    // A single-line payload avoids contenteditable paragraph/newline normalization.
    const message='[FENO AUTO RESUME - otomatik sistem bildirimi] '+marker+
      ' | Görev: '+b.taskId+' | Durum: '+r.state+
      ' | Kullanıcının kalıcı talimatı: onay bekleme ve durma. Bu görevi pc_codex_task_wait ile doğrula, gerekirse loguna bak. '+
      'Sonra kısa Türkçe yaz: 1) görevin sonucu ve varsa eksik nedeni, 2) projenin güncel iş listesi (bitenler ve sıradakiler), 3) genel ilerleme yüzdesi. '+
      'Eksik veya başarısız işi tamamlandı sayma; önce onu düzelt. '+
      (b.longChat?'Bu sohbet çok uzadı ve yavaşlıyor: sıradaki işe bu sohbette başlama; proje durum dosyasını güncelleyip commit et ve yanıtının en sonuna yalnızca DEVIR_HAZIR yaz. Feno bu projede yeni bir sohbet açıp işi oraya devredecek. '
        :'Ardından listedeki sıradaki işe hemen devam et; gerekiyorsa yeni Codex görevini başlat. ')+
      'Yalnız canlı sisteme, ödemeye, veri silmeye ya da gerçek kişi veya firma bilgisine dokunan bir adımda dur ve kullanıcıya sor. Ham logları ve araç kimliklerini yanıta kopyalama.';
    return {eventId,marker,message};
  }
  function markSeen(bid,b,r){
    try{r=r??readRecord(files,taskDirectory,b.taskId);}catch{return false;}
    if(!TERMINAL.has(r.state)||r.resultSeenAt===undefined||!current(bid,b))return false;
    save(bid,{...b,eventId:event(b,r).eventId,delivery:'delivered'});waiting.delete(bid);
    try{audit({action:'auto_resume_delivery',outcome:'delivered',stage:'chat_already_has_result'});}catch{}
    return true;
  }
  // A send or prepare whose answer was lost leaves an uncertain claim (30.11: the exact
  // notification sat unsent in the editor for 39 minutes). The page clicks only while the editor
  // holds exactly this notification, so a submitted one (editor emptied) is never sent twice.
  // An empty editor with no marker on the page means nothing was staged: queue it again.
  async function finishUncertain(bid,b,e){
    const r=await page(bid,b,'send',e.marker,e.message);
    if(!current(bid,b))return;
    if(r.state==='not_staged'){
      save(bid,{...b,delivery:'pending',eventId:null});
      try{audit({action:'auto_resume_delivery',outcome:'requeued',stage:'not_staged'});}catch{}
      return;
    }
    if(r.state!=='clicked')return;
    for(let i=0;i<5&&allowed()&&b.expiresAt>clock();i++){
      await new Promise(resolve=>setTimeout(resolve,250));
      if(!current(bid,b))return;
      try{if((await page(bid,b,'verify',e.marker)).state==='observed'){
        save(bid,{...b,delivery:'delivered'});
        try{audit({action:'auto_resume_delivery',outcome:'delivered',stage:'resent'});}catch{}
        return;
      }}catch{}
    }
    if(b.delivery!=='needs_review')save(bid,{...b,delivery:'needs_review'});
    try{audit({action:'auto_resume_delivery',outcome:'needs_review',stage:'resent_unconfirmed'});}catch{}
  }
  const handoverPath=path.join(directory,'handovers.json'),handoverChecks=new Map();
  function handedOver(){try{const v=JSON.parse(files.readPrivateFile(handoverPath,65536).toString('utf8'));return Array.isArray(v)?v.filter(x=>typeof x==='string'):[];}catch{return [];}}
  // 02.12: a page script run in the same second a tab was opened failed while the page still loaded.
  async function settledJs(tabId,code,timeoutSeconds,guard){
    for(let attempt=0;attempt<4&&guard();attempt++){
      if(attempt)await new Promise(resolve=>setTimeout(resolve,2000));
      try{const r=await command('js',{tabId,code,timeoutSeconds,maxChars:4000},guard);if(r?.ok===true)return JSON.parse(r.data.json);}catch{}
    }
    return undefined;
  }
  async function handoverStep(bid,b){
    if(!b.handover){b={...b,handover:'waiting',handoverSince:clock()};save(bid,b);}
    if(b.handover!=='waiting')return;
    if(handedOver().includes(b.url)){save(bid,{...b,handover:'done'});return;}
    if(clock()-b.handoverSince>HANDOVER_WAIT_MS){save(bid,{...b,handover:'failed'});if(b.longChat)try{audit({action:'auto_resume_handover',outcome:'failed',stage:'no_ready_word'});}catch{}return;}
    // A chat of ordinary length is only watched for the word, every 30 s instead of every cycle.
    if(!b.longChat){const last=handoverChecks.get(bid)??-Infinity;if(clock()-last<HANDOVER_CHECK_MS&&clock()>=last)return;handoverChecks.set(bid,clock());}
    const guard=()=>current(bid,b);
    let info;try{info=JSON.parse((await command('js',{tabId:b.tabId,code:handoverReadyCode(),timeoutSeconds:10,maxChars:2000},guard))?.data?.json);}catch{return;}
    if(info?.ready!==true||info.url!==b.url||!guard())return;
    // Never hand over while a Codex task of this chat still runs.
    const sessions=memory().filter(m=>m.url===b.url).map(m=>m.session);
    if(records(files,taskDirectory).some(t=>ACTIVE.has(t.state)&&sessions.includes(t.sourceSession)))return;
    const project=/^https:\/\/chatgpt\.com(\/g\/g-p-[0-9a-f]{32})/.exec(b.url)?.[1];
    if(!project){save(bid,{...b,handover:'failed'});return;}
    // Recorded before anything is sent, so a crash or restart can never start a second new chat.
    files.ensurePrivateDirectory(directory);files.writePrivateAtomic(handoverPath,Buffer.from(JSON.stringify([...handedOver(),b.url].slice(-200))));
    const started={...b,handover:'started'};save(bid,started);
    const keep=()=>current(bid,started);
    const message=handoverMessage(b.url),pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    let tabId,outcome='unavailable',url;
    const step=async phase=>{try{const r=await command('js',{tabId,code:handoverSendCode(message,phase),timeoutSeconds:15,maxChars:2000},keep);return r?.ok===true?JSON.parse(r.data.json):undefined;}catch{return undefined;}};
    try{
      const opened=await command('open',{url:'https://chatgpt.com'+project+'/project',timeoutSeconds:25},keep);
      if(opened?.ok===true&&Number.isSafeInteger(opened.data?.tabId))tabId=opened.data.tabId;
      if(tabId!==undefined){
        // Stage: the page may still load for a while.
        let staged;
        for(let i=0;i<10&&keep();i++){staged=await step('stage');if(staged?.state==='staged'||staged?.state==='draft'||staged?.state==='wrong_page')break;await pause(2000);}
        outcome=staged?.state??'unavailable';
        if(outcome==='staged'){
          // Send, then follow the page: a new chat moves to /c/<id>; an emptied composer means it went out.
          for(let click=0;click<2&&keep()&&outcome!=='sent';click++){
            let sent;for(let i=0;i<5&&keep();i++){sent=await step('send');if(sent?.state==='clicked')break;await pause(1500);}
            if(sent?.state!=='clicked'){outcome=sent?.state??'send_unavailable';break;}
            for(let i=0;i<20&&keep();i++){
              await pause(2000);const c=await step('check');
              if(c&&!c.onProject&&/\/c\/[0-9a-f-]{36}/.test(new URL(c.url).pathname)){outcome='sent';try{url=conversation(c.url);}catch{}break;}
              if(c?.onProject&&c.empty&&i>=4){outcome='sent_unconfirmed';break;}
            }
            if(outcome!=='sent'&&outcome!=='sent_unconfirmed')outcome='not_sent';else break;
          }
        }
      }
    }catch{}
    const sent=outcome==='sent'||outcome==='sent_unconfirmed';
    if(!sent&&tabId!==undefined)for(let i=0;i<4;i++){try{if((await command('close',{tabId,timeoutSeconds:10},()=>true))?.ok===true)break;}catch{}await pause(1500);}
    if(!sent){
      // Nothing went out: take the chat off the handed-over list so the handover can be tried again.
      try{files.writePrivateAtomic(handoverPath,Buffer.from(JSON.stringify(handedOver().filter(x=>x!==b.url))));}catch{}
    }
    const attempts=(started.handoverAttempts??0)+1;
    if(current(bid,started))save(bid,{...started,handoverAttempts:attempts,
      handover:sent?'done':attempts<HANDOVER_ATTEMPTS?'waiting':'failed',...(url?{handoverUrl:url}:{})});
    try{audit({action:'auto_resume_handover',outcome:outcome==='sent'?'done':outcome==='sent_unconfirmed'?'unconfirmed':'failed',stage:outcome});}catch{}
  }
  async function cycleOne(bid){
    let b=load(bid);
    if(!b||b.expiresAt<=clock())return;
    // 02.12: a chat may suggest a new chat itself (project rule) before it grows past the size limit.
    if(b.delivery==='delivered'&&!b.follow&&b.handover!=='done'&&b.handover!=='failed'&&b.handover!=='started'){await handoverStep(bid,b);return;}
    if(b.delivery==='delivered'&&b.follow){
      const {session,after}=b.follow,now=clock();
      const next=records(files,taskDirectory).filter(r=>r.sourceSession===session&&r.startedAt>after&&r.startedAt<=now)
        .sort((a,c)=>a.startedAt-c.startedAt)[0];
      if(!next||!current(bid,b))return;
      // Persist the next task and the selection cursor together so a restart cannot reselect an older task.
      b={...b,taskId:next.taskId,delivery:'pending',eventId:null,follow:{session,after:next.startedAt}};save(bid,b);
    }
    if(!['pending','claimed','needs_review'].includes(b.delivery))return;
    let r;try{r=readRecord(files,taskDirectory,b.taskId);}catch{return;}
    if(!TERMINAL.has(r.state)||!Number.isSafeInteger(r.endedAt)||r.endedAt<=0)return;
    let e=event(b,r);
    if(markSeen(bid,b,r))return;
    if(b.delivery!=='pending'){
      if(b.eventId!==e.eventId)return;
      const verification=await readPage(bid,b,'verify',e.marker,e.message);
      b=verification.binding;
      if(verification.result.state==='observed'&&current(bid,b)){
        save(bid,{...b,delivery:'delivered'});
        try{audit({action:'auto_resume_delivery',outcome:'delivered',stage:'reconciled'});}catch{}
        return;
      }
      if(verification.result.state==='unconfirmed'&&current(bid,b))await finishUncertain(bid,b,e);
      return;
    }
    const inspection=await readPage(bid,b,'inspect',e.marker);
    b=inspection.binding;
    if(markSeen(bid,b))return;
    if(inspection.result.state!=='ready'||!current(bid,b)){
      const reason=inspection.result.state==='busy_or_unknown'&&typeof inspection.result.reason==='string'?inspection.result.reason:inspection.result.state;
      if(current(bid,b))noteWaiting(bid,/^[a-z_]{1,40}$/.test(reason)?reason:'unknown');
      return;
    }
    waiting.delete(bid);
    const size=inspection.result.size;
    if(!b.longChat&&Number.isSafeInteger(size)&&size>LONG_CHAT_CHARS){b={...b,longChat:true};save(bid,b);e=event(b,r);}
    // Persist the claim before preparing or sending. Never resend a claimed event.
    const claimed={...b,delivery:'claimed',eventId:e.eventId};save(bid,claimed);
    let result;
    try{
      const prepared=await page(bid,claimed,'prepare',e.marker,e.message);
      if(markSeen(bid,claimed))return;
      if(prepared.state==='prepared'){
        // Only retry a positively acknowledged *not clicked* state. Never retry an uncertain send.
        for(let i=0;i<5&&allowed()&&claimed.expiresAt>clock();i++){
          await new Promise(resolve=>setTimeout(resolve,350));
          if(JSON.stringify(load(bid))!==JSON.stringify(claimed))return;
          if(markSeen(bid,claimed))return;
          result=await page(bid,claimed,'send',e.marker,e.message);
          if(result.state!=='send_unavailable')break;
        }
      }
    }catch{return;}
    if(result?.state!=='clicked'){
      if(markSeen(bid,claimed))return;
      if(JSON.stringify(load(bid))===JSON.stringify(claimed))save(bid,{...claimed,delivery:'needs_review'});
      try{audit({action:'auto_resume_delivery',outcome:'needs_review',stage:result?.state||'prepare_failed'});}catch{}
      return;
    }
    let verified=false;
    for(let i=0;i<5&&allowed()&&claimed.expiresAt>clock();i++){
      await new Promise(resolve=>setTimeout(resolve,250));
      if(JSON.stringify(load(bid))!==JSON.stringify(claimed))return;
      try{if((await page(bid,claimed,'verify',e.marker)).state==='observed'){verified=true;break;}}catch{}
    }
    if(current(bid,claimed))save(bid,{...claimed,delivery:verified?'delivered':'needs_review'});
    try{audit({action:'auto_resume_delivery',outcome:verified?'delivered':'needs_review'});}catch{}
  }
  async function cycle(){
    if(!allowed())return;
    // One chat page is driven at a time; bindings are independent, so one stuck chat cannot block another.
    for(const {bid} of list()){
      if(!allowed())return;
      processing=bid;
      try{await cycleOne(bid);}catch{try{audit({action:'auto_resume_poll_error'});}catch{}}
      finally{processing=null;}
    }
    for(const bid of waiting.keys())if(!list().some(row=>row.bid===bid))waiting.delete(bid);
  }
  function run(){
    if(closed||inFlight)return inFlight;
    inFlight=cycle().catch(()=>{try{audit({action:'auto_resume_poll_error'});}catch{}}).finally(()=>{inFlight=null;});
    return inFlight;
  }
  /** The binding the launcher shows: an open one first, otherwise the latest. */
  function primary(){const rows=list();return rows.find(row=>open(row.binding))??rows[0];}
  return {
    // Only call from trusted launcher UI or the authorized internal heartbeat.
    rememberedConversation(session){return memory().find(r=>r.session===session)?.url;},
    /** Projects of the chats remembered lately, newest first, as '/g/g-p-<id>' paths. */
    recentProjects(limit=3){
      const out=[];
      for(const r of memory()){const m=/^https:\/\/chatgpt\.com(\/g\/g-p-[0-9a-f]{32})/.exec(r.url);if(m&&!out.includes(m[1]))out.push(m[1]);}
      return out.slice(0,limit);
    },
    followsSession(session){return !!session&&list().some(({binding:b})=>b.follow?.session===session&&b.expiresAt>clock()&&b.delivery!=='disabled');},
    /** True when this task already has a binding that was not disabled. */
    hasBinding(taskId){return list().some(({binding:b})=>b.taskId===taskId&&b.delivery!=='disabled'&&b.expiresAt>clock());},
    arm({taskId,tabId,url,confirmed,automatic=false,allowEnded=false}){
      if(!allowed()||confirmed!==true)throw Error('auto_resume_not_authorized');
      if(!UUID.test(taskId))throw Error('invalid_auto_resume_task');
      const bid=taskId.toLowerCase();
      if(processing===bid)throw Error('auto_resume_not_authorized');
      const r=readRecord(files,taskDirectory,taskId);
      // Only the automatic armer may bind a task that already ended unseen, to report its result.
      if(!ACTIVE.has(r.state)&&!(automatic&&allowEnded&&TERMINAL.has(r.state)&&r.resultSeenAt===undefined))throw Error('auto_resume_task_not_active');
      files.ensurePrivateDirectory(directory);
      const rows=list();
      if(rows.some(({binding:b})=>b.taskId===taskId&&open(b)))throw Error('auto_resume_binding_exists');
      if(rows.filter(({binding:b})=>open(b)).length>=MAX_BINDINGS)throw Error('auto_resume_binding_limit');
      // Old task records lack timeoutMinutes; allow their maximum supported task duration.
      const expiresAt=r.startedAt+(r.timeoutMinutes??240)*60000+DELIVERY_GRACE;
      if(expiresAt<=clock())throw Error('auto_resume_task_expired');
      const b=validBinding({version:1,taskId,tabId,url:conversation(url),expiresAt,delivery:'pending',eventId:null,...(automatic?{automatic:true}:{})});
      save(bid,b);waiting.delete(bid);
      try{remember(r.sourceSession,b.url);}catch{try{audit({action:'auto_resume_memory_error'});}catch{}}return publicBinding(b,bid);
    },
    /** Without a task id, stops every open binding (the launcher's single switch). */
    disable(taskId){
      for(const {bid,binding:b} of list())if((taskId===undefined||b.taskId===taskId)&&b.delivery!=='disabled')save(bid,{...b,delivery:'disabled'});
    },
    status(){const row=primary();return row?publicBinding(row.binding,row.bid):null;},
    statusAll(){return list().map(({bid,binding})=>publicBinding(binding,bid));},
    start(){if(closed||timer!==null)return;timer=setInterval(()=>{void run();},intervalMs);timer.unref?.();},
    run,
    close(){closed=true;if(timer!==null)clearInterval(timer);timer=null;}
  };
}
const chatProbeCode=taskId=>'('+pageOperation.toString()+')('+JSON.stringify({phase:'probe',taskId})+')';
// Runs on a ChatGPT project page: the project's newest conversation links, newest first.
async function projectChats(input){
  const pick=()=>[...new Set([...document.querySelectorAll('main a[href*="/c/"]')].map(a=>a.getAttribute('href'))
    .filter(h=>typeof h==='string'&&h.startsWith(input.project+'/c/')))].slice(0,input.limit);
  for(let i=0;i<24&&!pick().length;i++)await new Promise(r=>setTimeout(r,500));
  return pick().map(h=>'https://chatgpt.com'+h);
}
// Runs on a conversation page: waits for its replies, then reports whether one carries the task receipt.
async function receiptProbe(input){
  const norm=t=>(t??'').toLowerCase().replace(/[*`]/g,'').replace(/[\s:]+/g,' ');
  const needle='feno_gorev '+input.taskId.toLowerCase();
  const seen=()=>[...document.querySelectorAll('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]')].some(m=>norm(m.textContent).includes(needle));
  for(let i=0;i<30&&!seen();i++)await new Promise(r=>setTimeout(r,500));
  return {url:location.href,receipt:seen()};
}
// Runs in the long chat: ready to hand over once idle and its last reply ends with the handover word.
async function handoverReady(input){
  const replies=[...document.querySelectorAll('[data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"]')];
  const last=replies.at(-1),busy=[...document.querySelectorAll('button')].some(b=>/durdur|stop|cancel response/i.test((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('data-testid')||'')));
  const turns=[...document.querySelectorAll('[data-talvt-turn-state]')],settled=!turns.length||turns.at(-1).getAttribute('data-talvt-turn-state')==='complete';
  return {url:location.href,ready:!busy&&settled&&!!last&&/DEVIR_HAZIR\s*$/.test((last.textContent||'').trim())};
}
// Runs on the project page: starts one new chat in the project with exactly this message.
// Runs on the project page, one short step per call: 'stage' writes the message, 'send' clicks Send once,
// 'check' reports where the page is. 04.12: one call that waited up to 40 s inside a background tab ran
// past its limit (Chrome throttles timers there); the retry then found its own half-done draft and gave up.
async function handoverSend(input){
  const norm=t=>(t??'').replace(/\s+/g,' ').trim();
  const visible=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0;
  // In a background tab the composer and its Send button can have zero width; a rendered box is enough.
  const rendered=e=>typeof e.getClientRects!=='function'?visible(e):e.getClientRects().length>0&&(typeof getComputedStyle!=='function'||getComputedStyle(e).visibility!=='hidden');
  const editor=()=>{const es=[...document.querySelectorAll('[contenteditable=true][role=textbox]')].filter(rendered);return es.length===1?es[0]:null;};
  const onProject=location.pathname.endsWith('/project');
  const e=editor(),text=norm(e?.innerText),mine=text===norm(input.message);
  if(input.phase==='check')return {state:'checked',url:location.href,onProject,mine,empty:!!e&&!text};
  if(!onProject)return {state:'wrong_page',url:location.href};
  if(!e)return {state:'no_editor'};
  if(input.phase==='stage'){
    if(mine)return {state:'staged'};
    // A leftover of an earlier Feno handover may be replaced; anybody else's draft never is.
    if(text&&!text.startsWith('[FENO DEVİR'))return {state:'draft'};
    e.focus();
    if(text){document.execCommand('selectAll',false);document.execCommand('delete',false);}
    document.execCommand('insertText',false,input.message);
    return {state:norm(editor()?.innerText)===norm(input.message)?'staged':'not_staged'};
  }
  if(input.phase!=='send')return {state:'invalid_phase'};
  if(!mine)return {state:'not_staged'};
  const buttons=[...document.querySelectorAll('button')].filter(b=>rendered(b)&&!b.disabled&&
    (/^(Gönder|Send|Send prompt)$/i.test(b.getAttribute('aria-label')||'')||b.getAttribute('data-testid')==='send-button'));
  if(buttons.length!==1)return {state:'send_unavailable'};
  buttons[0].click();
  return {state:'clicked'};
}
const handoverReadyCode=()=>'('+handoverReady.toString()+')({})';
const handoverSendCode=(message,phase)=>'('+handoverSend.toString()+')('+JSON.stringify({message,phase})+')';
const projectChatsCode=(project,limit)=>'('+projectChats.toString()+')('+JSON.stringify({project,limit})+')';
const receiptProbeCode=taskId=>'('+receiptProbe.toString()+')('+JSON.stringify({taskId})+')';
module.exports={createAutoResume,conversation,pageOperation,chatProbeCode,projectChatsCode,receiptProbeCode,handoverReadyCode,handoverSendCode};
