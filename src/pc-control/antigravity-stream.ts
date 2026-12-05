import {StringDecoder} from 'node:string_decoder';
import {redactPcText} from './job-logs';

export const ANTIGRAVITY_ACTIVITY_MAX_CHARS=200;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_LINE_CHARS=4*1024*1024;
const MAX_NON_JSON_CHARS=64*1024;

export interface AntigravityStreamResult {
  conversationId?:string;
  status?:string;
  response?:string;
  error?:string;
  usage?:Record<string,unknown>;
  durationSeconds?:number;
  numTurns?:number;
  hasResultEvent:boolean;
  nonJsonText:string;
}

export function sanitizeAntigravityActivity(raw:string):string {
  const collapsed=raw.replace(/\s+/g,' ').trim();
  if(!collapsed)return '';
  const safe=redactPcText(collapsed);
  if(safe.length<=ANTIGRAVITY_ACTIVITY_MAX_CHARS)return safe;
  let out='';
  for(const ch of safe){
    if(out.length+ch.length>ANTIGRAVITY_ACTIVITY_MAX_CHARS-1)break;
    out+=ch;
  }
  return out+'…';
}

function shortPath(rawPath:string,projectRoot?:string):string {
  const norm=rawPath.trim().replace(/\\/g,'/');
  if(!norm)return '';
  if(projectRoot){
    const rootNorm=projectRoot.trim().replace(/\\/g,'/').replace(/\/+$/,'');
    if(rootNorm&&norm.toLowerCase().startsWith(rootNorm.toLowerCase()+'/')){
      return norm.slice(rootNorm.length+1);
    }
  }
  return norm;
}

function firstString(obj:Record<string,unknown>|undefined,keys:readonly string[]):string {
  if(!obj)return '';
  for(const key of keys){
    const val=obj[key];
    if(typeof val==='string'&&val.trim())return val.trim();
  }
  return '';
}

function asObject(value:unknown):Record<string,unknown>|undefined {
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
}

function formatToolActive(toolName:string,params:Record<string,unknown>|undefined,projectRoot?:string):string {
  const name=toolName.toLowerCase();
  const pathVal=firstString(params,['Path','AbsolutePath','TargetFile','path','file_path','DirectoryPath','SearchPath','SearchDirectory']);
  const displayPath=pathVal?shortPath(pathVal,projectRoot):'';
  if(['read_file','view_file','view_file_outline','view_code_item','read_resource'].includes(name)){
    return displayPath?`Dosya okunuyor: ${displayPath}`:'Dosya okunuyor';
  }
  if(['write_file','write_to_file'].includes(name)){
    return displayPath?`Dosya yazılıyor: ${displayPath}`:'Dosya yazılıyor';
  }
  if(['edit_file','replace_file_content','multi_replace_file_content','sed_file'].includes(name)){
    return displayPath?`Dosya düzenleniyor: ${displayPath}`:'Dosya düzenleniyor';
  }
  if(name==='run_command'){
    const cmd=firstString(params,['CommandLine','command','cmd']);
    return cmd?`Komut: ${cmd}`:'Komut çalıştırılıyor';
  }
  if(name==='grep_search'){
    const query=firstString(params,['Query','query','pattern']);
    return query?`Arama: ${query}`:'Metin aranıyor';
  }
  if(name==='find_by_name'){
    const pattern=firstString(params,['Pattern','pattern','SearchDirectory']);
    return pattern?`Dosya aranıyor: ${shortPath(pattern,projectRoot)}`:'Dosya aranıyor';
  }
  if(name==='list_dir'){
    return displayPath?`Klasör listeleniyor: ${displayPath}`:'Klasör listeleniyor';
  }
  if(name==='search_web'){
    const query=firstString(params,['query','Query']);
    return query?`Web araması: ${query}`:'Web araması';
  }
  if(['read_url_content','open_browser_url'].includes(name)){
    const url=firstString(params,['Url','url']);
    return url?`Sayfa okunuyor: ${url}`:'Sayfa okunuyor';
  }
  if(['command_status','manage_task'].includes(name)){
    return 'Komut durumu kontrol ediliyor';
  }
  return toolName?`Araç: ${toolName}`:'Araç çalıştırılıyor';
}

function formatToolDone(toolName:string,toolInfo:Record<string,unknown>|undefined,params:Record<string,unknown>|undefined,projectRoot:string|undefined,wasActive:boolean):string {
  const name=toolName.toLowerCase();
  const err=typeof toolInfo?.error==='string'&&toolInfo.error.trim()?toolInfo.error.trim():'';
  if(err)return `Araç hatası (${toolName||'araç'}): ${err}`;
  const pathVal=firstString(params,['Path','AbsolutePath','TargetFile','path','file_path']);
  const displayPath=pathVal?shortPath(pathVal,projectRoot):'';
  if(['write_file','write_to_file'].includes(name)){
    return displayPath?`Dosya yazıldı: ${displayPath}`:'Dosya yazıldı';
  }
  if(['edit_file','replace_file_content','multi_replace_file_content','sed_file'].includes(name)){
    return displayPath?`Dosya düzenlendi: ${displayPath}`:'Dosya düzenlendi';
  }
  if(name==='run_command'&&typeof toolInfo?.output==='string'){
    const exitMatch=/^Command exited with code ([1-9]\d*)\./.exec(toolInfo.output.trim());
    if(exitMatch)return `Komut hata kodu ${exitMatch[1]}`;
  }
  if(!wasActive)return formatToolActive(toolName,params,projectRoot);
  return '';
}

export function createAntigravityStreamParser(options:{
  projectRoot?:string;
  onActivity?:(line:string)=>void;
  onSessionId?:(sessionId:string)=>void;
}={}){
  const decoder=new StringDecoder('utf8');
  let pending='',overflow=false,nonJsonText='';
  let conversationId:string|undefined,status:string|undefined,response:string|undefined,error:string|undefined;
  let usage:Record<string,unknown>|undefined,durationSeconds:number|undefined,numTurns:number|undefined,hasResultEvent=false;
  const seenActiveTools=new Set<number>();
  const announcedResponseSteps=new Map<number,'thinking'|'writing'>();

  function emitActivity(raw:string){
    const line=sanitizeAntigravityActivity(raw);
    if(line)options.onActivity?.(line);
  }
  function noteConversationId(value:unknown){
    if(typeof value==='string'&&UUID.test(value)){
      const changed=conversationId!==value;
      conversationId=value;
      if(changed)options.onSessionId?.(value);
    }
  }
  function appendNonJson(line:string){
    if(nonJsonText.length>=MAX_NON_JSON_CHARS)return;
    const addition=(nonJsonText?'\n':'')+line;
    nonJsonText+=addition.slice(0,MAX_NON_JSON_CHARS-nonJsonText.length);
  }

  function processLine(rawLine:string){
    const line=rawLine.trim();
    if(!line)return;
    let parsed:unknown;
    try{parsed=JSON.parse(line);}
    catch{appendNonJson(line);return;}
    const obj=asObject(parsed);
    if(!obj){appendNonJson(line);return;}

    noteConversationId(obj.conversation_id);
    const event=typeof obj.event==='string'?obj.event:'';

    if(event==='init'){
      const init=asObject(obj.init);
      const model=typeof init?.model==='string'&&init.model.trim()?init.model.trim():'';
      emitActivity(model?`Başlatıldı (${model})`:'Antigravity başlatıldı');
      return;
    }

    if(event==='step_update'){
      const update=asObject(obj.step_update);
      if(!update)return;
      noteConversationId(update.conversation_id);
      const stepType=typeof update.step_type==='string'?update.step_type:'';
      const state=typeof update.state==='string'?update.state.toUpperCase():'';
      const stepIndex=typeof update.step_index==='number'&&Number.isInteger(update.step_index)?update.step_index:-1;

      if(stepType==='tool'){
        const toolInfo=asObject(update.tool_info);
        const toolName=(typeof update.tool_name==='string'&&update.tool_name.trim())
          ||(typeof toolInfo?.name==='string'&&toolInfo.name.trim())||'';
        const params=asObject(toolInfo?.parameters);
        if(state==='ACTIVE'){
          if(stepIndex>=0)seenActiveTools.add(stepIndex);
          emitActivity(formatToolActive(toolName,params,options.projectRoot));
        }else if(state==='DONE'||state==='FAILED'||state==='ERROR'){
          const wasActive=stepIndex>=0&&seenActiveTools.has(stepIndex);
          const text=formatToolDone(toolName,toolInfo,params,options.projectRoot,wasActive);
          if(text)emitActivity(text);
        }
        return;
      }

      if(stepType==='agent_response'){
        const hasDelta=typeof update.text_delta==='string'&&update.text_delta.length>0;
        const prev=stepIndex>=0?announcedResponseSteps.get(stepIndex):undefined;
        if(hasDelta){
          if(prev!=='writing'){
            if(stepIndex>=0)announcedResponseSteps.set(stepIndex,'writing');
            emitActivity('Yanıt yazılıyor');
          }
        }else if(state==='ACTIVE'||(state==='DONE'&&!prev)){
          if(prev!=='thinking'){
            if(stepIndex>=0)announcedResponseSteps.set(stepIndex,'thinking');
            emitActivity('Düşünüyor');
          }
        }
        return;
      }
      return;
    }

    if(event==='result'){
      const res=asObject(obj.result);
      if(!res)return;
      hasResultEvent=true;
      noteConversationId(res.conversation_id);
      if(typeof res.status==='string')status=res.status;
      if(typeof res.response==='string')response=res.response;
      if(typeof res.error==='string'&&res.error.trim())error=res.error.trim();
      const resUsage=asObject(res.usage);
      if(resUsage)usage=resUsage;
      if(typeof res.duration_seconds==='number'&&Number.isFinite(res.duration_seconds))durationSeconds=res.duration_seconds;
      if(typeof res.num_turns==='number'&&Number.isInteger(res.num_turns))numTurns=res.num_turns;
      const failed=!!error||(typeof status==='string'&&['error','failed'].includes(status.toLowerCase()));
      if(failed){
        emitActivity(`Hata: ${error||status||'başarısız'}`);
      }else{
        emitActivity(durationSeconds&&durationSeconds>=0.5?`Tamamlandı (${Math.round(durationSeconds)} sn)`:'Tamamlandı');
      }
      return;
    }

    if(event==='error'){
      const errObj=asObject(obj.error);
      const message=(typeof obj.error==='string'&&obj.error.trim())
        ||(typeof errObj?.message==='string'&&errObj.message.trim())
        ||(typeof obj.message==='string'&&obj.message.trim())||'bilinmeyen hata';
      error=message;
      emitActivity(`Hata: ${message}`);
    }
  }

  function feedText(text:string){
    let start=0;
    for(let i=0;i<text.length;i++){
      if(text[i]==='\n'){
        const piece=text.slice(start,i).replace(/\r$/,'');
        if(!overflow){
          if(pending.length+piece.length<=MAX_LINE_CHARS){
            processLine(pending+piece);
          }else{
            appendNonJson((pending+piece).slice(0,2048));
          }
        }
        pending='';overflow=false;start=i+1;
      }
    }
    if(start<text.length){
      const rest=text.slice(start);
      if(!overflow){
        if(pending.length+rest.length<=MAX_LINE_CHARS)pending+=rest;
        else{overflow=true;pending='';}
      }
    }
  }

  return {
    write(chunk:Buffer|string){
      feedText(typeof chunk==='string'?chunk:decoder.write(chunk));
    },
    end(){
      feedText(decoder.end());
      if(!overflow&&pending.trim())processLine(pending);
      pending='';overflow=false;
    },
    result():AntigravityStreamResult{
      return {
        ...(conversationId?{conversationId}:{}),
        ...(status?{status}:{}),
        ...(response!==undefined?{response}:{}),
        ...(error?{error}:{}),
        ...(usage?{usage}:{}),
        ...(durationSeconds!==undefined?{durationSeconds}:{}),
        ...(numTurns!==undefined?{numTurns}:{}),
        hasResultEvent,
        nonJsonText,
      };
    },
  };
}
