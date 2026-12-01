"use strict";
const http = require('node:http'), crypto = require('node:crypto'), path = require('node:path'), fs=require('node:fs');
const MAX_BODY=32*1024*1024, TTL=8000;
const error=code=>({ok:false,code});
const hostName='com.feno.bridge.pc2';
const extensionId='mcimkhafgpcecjdjjiljhljdkaggapfa';
const descriptorName='chrome-native-descriptor.json';
function chromeDirectory(env=process.env) {
  if(!env.LOCALAPPDATA||!path.isAbsolute(env.LOCALAPPDATA))throw Error('pc_chrome_not_connected');
  return path.join(env.LOCALAPPDATA,'Feno Bridge Chrome PC2');
}
function createChromeBroker({version,directory,files,isAuthorized,audit=()=>{},clock=Date.now}) {
  const token=crypto.randomBytes(32).toString('hex'), descriptor=path.join(directory,descriptorName);
  let enabled=false, defaultPending=false, client, reloadVersion, closed=false;
  const pending=new Map();
  let autoResumeQueue=Promise.resolve();
  const saved=path.join(directory,'enabled.json');
  const validClient=()=>client&&clock()-client.seen<TTL&&client.version===version;
  function finish(command,result) {
    if(pending.get(command.lane)!==command)return;
    pending.delete(command.lane);clearTimeout(command.timer);command.resolve(result);
  }
  function permitted(){try{return isAuthorized()===true;}catch{return false;}}
  function gate(){if(closed||!permitted())return 'pc_access_denied';if(!enabled)return 'pc_chrome_disabled';if(!validClient())return 'pc_chrome_not_connected';}
  function guardAllows(guard){try{return !guard||guard()===true;}catch{return false;}}
  function pendingGate(command){return gate()||(!guardAllows(command.guard)?'pc_access_denied':undefined);}
  function revoke(code){for(const command of pending.values())finish(command,error(code));}
  function dropUnauthorized(){
    for(const command of pending.values()){
      const code=pendingGate(command);if(code)finish(command,error(code));
    }
  }
  const findSent=id=>[...pending.values()].find(command=>command.sent&&command.id===id);
  function setEnabled(value){if(typeof value!=='boolean')throw Error('pc_invalid_argument');defaultPending=false;enabled=value;if(!value)revoke('pc_chrome_disabled');return status();}
  function status(){return {enabled,connected:!!validClient(),version:client&&clock()-client.seen<TTL?client.version:null};}
  async function read(req){
    const chunks=[];let n=0;
    for await(const chunk of req){n+=chunk.length;if(n>MAX_BODY)throw Error('too_large');chunks.push(chunk);}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  function authenticated(req){
    const provided=Buffer.from(req.headers.authorization||'');const expected=Buffer.from('Bearer '+token);
    return provided.length===expected.length&&crypto.timingSafeEqual(provided,expected);
  }
  function reply(res,data,status=200){if(!res.destroyed&&!res.headersSent){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));}}
  async function submit(action,args,{res,guard,lane='user'}={}){
    const code=gate();if(code)return error(code);
    if(!guardAllows(guard))return error('pc_access_denied');
    if(pending.has(lane))return error('pc_chrome_busy');
    if(!['tabs','open','navigate','read','find','computer','click','type','close','go','form','upload','js','console','network',...(lane==='auto-resume'?['keep_awake']:[])].includes(action)||!args||typeof args!=='object'||Array.isArray(args))return error('pc_invalid_argument');
    const timeout=Math.min(60,Math.max(1,Number(args.timeoutSeconds)||30))*1000;
    const result=await new Promise(resolve=>{
      const command={id:crypto.randomUUID(),action,args,guard,lane,resolve,sent:false,
        timer:setTimeout(()=>finish(command,error('pc_chrome_timeout')),timeout)};
      pending.set(lane,command);
      res?.on('close',()=>finish(command,error('pc_chrome_timeout')));
    });
    const domain=typeof result.data?.domain==='string'&&/^[a-z0-9.:[\]-]{1,253}$/i.test(result.data.domain)?result.data.domain:undefined;
    try{audit({tool:'pc_chrome_'+action,outcome:result.ok?'ok':'error',...(domain?{domain}:{})});}catch{}
    return result;
  }
  const server=http.createServer(async(req,res)=>{
    if(closed||req.method!=='POST'||!authenticated(req)||req.headers.origin||req.headers.host!==('127.0.0.1:'+server.address()?.port)){reply(res,error('pc_access_denied'),403);return;}
    try {
      const b=await read(req);
      if(req.url==='/poll'){
        if(typeof b.session!=='string'||!/^[a-f0-9-]{36}$/.test(b.session)||typeof b.version!=='string'||!/^\d+\.\d+\.\d+$/.test(b.version)){reply(res,error('pc_invalid_argument'),400);return;}
        if(client&&clock()-client.seen<TTL&&client.session!==b.session){reply(res,{type:'idle'});return;}
        if(client?.session!==b.session){revoke('pc_chrome_not_connected');client={session:b.session,version:b.version,seen:clock()};}
        client.seen=clock();client.version=b.version;
        if(b.version!==version){
          if(reloadVersion?.version!==b.version||clock()-reloadVersion.at>=30000){reloadVersion={version:b.version,at:clock()};reply(res,{type:'reload',version});}
          else reply(res,{type:'idle'});
          return;
        }
        reloadVersion=undefined;
        if(defaultPending&&permitted()){
          files.writePrivateAtomic(saved,Buffer.from(JSON.stringify({enabled:true})));setEnabled(true);
        }
        dropUnauthorized();
        const command=[b.userBusy===true?undefined:pending.get('user'),
          b.autoResumeBusy===true?undefined:pending.get('auto-resume')].find(entry=>entry&&!entry.sent);
        if(command){
          const {id,action,args,lane}=command;command.sent=true;
          reply(res,{type:'command',id,action,args,lane});
        }else reply(res,{type:'idle'});
        return;
      }
      if(req.url==='/heartbeat'){
        if(client?.session===b.session){
          client.seen=clock();
          const command=findSent(b.id);
          if(command){
            const code=pendingGate(command);
            if(!code){reply(res,{type:'continue'});return;}
            finish(command,error(code));
          }
        }
        reply(res,{type:'cancel'});return;
      }
      if(req.url==='/result'){
        const command=client?.session===b.session?findSent(b.id):undefined;
        if(command){
          const code=pendingGate(command);if(code)finish(command,error(code));
          else if(b.ok===true&&b.data&&typeof b.data==='object')finish(command,{ok:true,data:b.data});
          else finish(command,{...error(typeof b.code==='string'&&/^pc_(chrome_[a-z_]+|invalid_argument)$/.test(b.code)?b.code:'pc_chrome_operation_failed'),...(typeof b.reason==='string'?{reason:b.reason.slice(0,4000)}:{})});
        }
        reply(res,{ok:true});return;
      }
      if(req.url==='/disconnect'){
        if(client?.session===b.session){client=undefined;revoke('pc_chrome_not_connected');}
        reply(res,{ok:true});return;
      }
      if(req.url==='/command'){
        reply(res,await submit(b.action,b.args,{res}));return;
      }
      reply(res,error('pc_invalid_argument'),404);
      }catch{reply(res,error('pc_invalid_argument'),400);}
  });
  server.requestTimeout=70000;server.headersTimeout=10000;server.maxHeadersCount=20;
  const watchdog=setInterval(dropUnauthorized,500);watchdog.unref?.();
  return {
    status,setEnabled,
    // Launcher-internal only. Same authorization and native client, separate command slot.
    // The delivery loop and the auto-armer share this one slot. A second command used to fail at
    // once with pc_chrome_busy (30.11: read as "Chrome unavailable" and as a lost send), so they queue.
    autoResumeCommand(action,args,guard){
      if(!['tabs','js','keep_awake','open','navigate','close'].includes(action)||typeof guard!=='function')return Promise.resolve(error('pc_access_denied'));
      // Auto Resume opens or navigates only to a ChatGPT conversation or project page, and closes only
      // a tab it opened itself (the extension refuses any other tab without userTab).
      const chat=/^https:\/\/chatgpt\.com\/(?:g\/[A-Za-z0-9-]{1,200}\/)?c\/[0-9a-f-]{36}$/,project=/^https:\/\/chatgpt\.com\/g\/g-p-[0-9a-f]{32}\/project$/;
      if(action==='open'&&!(typeof args?.url==='string'&&(chat.test(args.url)||project.test(args.url))))return Promise.resolve(error('pc_access_denied'));
      if(action==='navigate'&&!(typeof args?.url==='string'&&chat.test(args.url)))return Promise.resolve(error('pc_access_denied'));
      if(action==='close'&&args?.userTab===true)return Promise.resolve(error('pc_access_denied'));
      const run=autoResumeQueue.then(()=>guardAllows(guard)?submit(action,args,{guard,lane:'auto-resume'}):error('pc_access_denied'));
      autoResumeQueue=run.catch(()=>{});
      return run;
    },
    async start(){
      files.ensurePrivateDirectory(directory);
      try{enabled=JSON.parse(files.readPrivateFile(saved,1024).toString('utf8')).enabled===true;}catch{enabled=false;try{fs.lstatSync(saved);}catch(e){defaultPending=e.code==='ENOENT';}}
      await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
      if(closed){server.close();throw Error('pc_chrome_not_connected');}
      try{files.writePrivateAtomic(descriptor,Buffer.from(JSON.stringify({port:server.address().port,token})));}catch(e){server.close();throw e;}
    },
    toggle(value){if(typeof value!=='boolean')throw Error('pc_invalid_argument');if(!value)setEnabled(false);files.writePrivateAtomic(path.join(directory,'enabled.json'),Buffer.from(JSON.stringify({enabled:value})));return setEnabled(value);},
    close(){closed=true;clearInterval(watchdog);revoke('pc_chrome_not_connected');server.close();server.closeAllConnections?.();try{if(JSON.parse(files.readPrivateFile(descriptor,4096).toString('utf8')).token===token)files.removePrivateFile(descriptor);}catch{}}
  };
}
module.exports={createChromeBroker,chromeDirectory,descriptorName,hostName,extensionId};
