import {createChromeEngine} from './engine.js';
const host='com.feno.bridge.pc2';
const engine=createChromeEngine(chrome);
let port,retry,cleanup;
const operations=new Map();
const waiting=new Set(),running=new Set();
const version=chrome.runtime.getManifest().version;
const noBadgeActions=new Set(['computer','click','type','upload','js','console','network','keep_awake']);

function conflicts(a,b){
  if(a.lane===b.lane)return true;
  if(a.action==='tabs'||b.action==='tabs')return false;
  // The engine maintains per-tab debugger and DOM state. Untargeted operations wait globally.
  return a.action==='open'||b.action==='open'||!Number.isSafeInteger(a.tabId)||!Number.isSafeInteger(b.tabId)||a.tabId===b.tabId;
}
function finish(operation,result){
  clearTimeout(operation.timer);operations.delete(operation.message.id);
  if(port===operation.port)try{port.postMessage({type:'result',id:operation.message.id,...result});}catch{/* Native port disconnected. */}
}
async function execute(operation){
  const {message,controller,tabId}=operation;
  const showBadge=operation.lane==='user'&&!noBadgeActions.has(message.action);
  const badge=Number.isSafeInteger(tabId)?{tabId}:{};
  try{
    if(showBadge)await chrome.action.setBadgeText({...badge,text:'PC2'}).catch(()=>{});
    if(port!==operation.port)return {ok:false,code:'pc_chrome_not_connected'};
    return {ok:true,data:await engine.run(message.action,message.args||{},controller.signal)};
  }catch(error){
    const code=String(error?.message);
    return {ok:false,code:/^pc_(chrome_[a-z_]+|invalid_argument)$/.test(code)?code:'pc_chrome_operation_failed',
      ...(typeof error?.reason==='string'?{reason:error.reason.slice(0,4000)}:{})};
  }finally{if(showBadge)await chrome.action.setBadgeText({...badge,text:''}).catch(()=>{});}
}
function dispatch(){
  for(const operation of waiting){
    if(operation.port!==port||operation.controller.signal.aborted){
      waiting.delete(operation);finish(operation,{ok:false,code:'pc_chrome_timeout'});continue;
    }
    if(cleanup||[...running].some(active=>conflicts(active,operation)))continue;
    waiting.delete(operation);running.add(operation);
    void execute(operation).then(result=>finish(operation,result)).finally(()=>{running.delete(operation);dispatch();});
  }
}

function connect() {
  if(port)return;
  try{
    const current=chrome.runtime.connectNative(host);
    port=current;
    current.onDisconnect.addListener(()=>{
      if(port!==current)return;
      void chrome.runtime.lastError;
      port=undefined;
      for(const operation of operations.values())operation.controller.abort();
      const disconnecting=engine.disconnect().catch(()=>{});cleanup=disconnecting;
      void disconnecting.finally(()=>{if(cleanup===disconnecting){cleanup=undefined;dispatch();}});
      clearTimeout(retry);retry=setTimeout(connect,2000);
    });
    current.onMessage.addListener(message=>{
      if(message?.type==='reload'&&message.version!==version){chrome.runtime.reload();return;}
      if(port!==current)return;
      if(message?.type==='cancel'){operations.get(message.id)?.controller.abort();return;}
      if(message?.type!=='command'||typeof message.id!=='string'||operations.has(message.id))return;
      const controller=new AbortController();
      const operation={message,port:current,controller,action:message.action,tabId:message.args?.tabId,
        lane:message.lane==='auto-resume'?'auto-resume':'user',
        timer:setTimeout(()=>controller.abort(),Math.min(60,Math.max(1,Number(message.args?.timeoutSeconds)||30))*1000)};
      operations.set(message.id,operation);waiting.add(operation);
      controller.signal.addEventListener('abort',dispatch,{once:true});
      dispatch();
    });
    current.postMessage({type:'hello',version});
  }catch{port=undefined;clearTimeout(retry);retry=setTimeout(connect,2000);}
}
chrome.alarms.create('feno-reconnect',{periodInMinutes:0.5});
chrome.alarms.onAlarm.addListener(a=>{if(a.name==='feno-reconnect')connect();});
chrome.runtime.onStartup.addListener(()=>{void engine.resetOwnership().then(connect,connect);});
chrome.runtime.onInstalled.addListener(connect);
connect();
