import type {AntigravityQuota} from './types';

const TR_MONTHS=['Oca','Şub','Mar','Nis','May','Haz','Tem','Ağu','Eyl','Eki','Kas','Ara'] as const;

function dateParts(iso:string,timeZone?:string){
  const timestamp=Date.parse(iso);
  if(!Number.isFinite(timestamp)||timestamp<=0)return null;
  const date=new Date(timestamp);
  const parts=new Intl.DateTimeFormat('en-US',{
    day:'numeric',month:'numeric',hour:'2-digit',minute:'2-digit',hour12:false,
    ...(timeZone?{timeZone}:{}),
  }).formatToParts(date);
  const get=(type:string)=>parts.find(p=>p.type===type)?.value||'';
  const rawHour=get('hour'),minute=get('minute'),day=get('day'),month=Number(get('month'));
  if(!rawHour||!minute||!day||!Number.isInteger(month)||month<1||month>12)return null;
  const hour=rawHour==='24'?'00':rawHour.padStart(2,'0');
  return {time:`${hour}:${minute.padStart(2,'0')}`,shortDate:`${Number(day)} ${TR_MONTHS[month-1]}`};
}

export interface FormattedAntigravityQuota {
  text:string;
  warning:boolean;
}

export function formatAntigravityQuota(quota:AntigravityQuota|null|undefined,timeZone?:string):FormattedAntigravityQuota|null{
  if(!quota)return null;
  if('error' in quota){
    if(quota.error==='not_signed_in')return {text:"Antigravity'ye giriş yapılmamış",warning:true};
    if(quota.error==='not_installed')return null;
    return {text:'Gemini kotası okunamadı',warning:false};
  }
  const segments:string[]=[];
  if(quota.fiveHourPercent!==null){
    const reset=quota.fiveHourResetAt?dateParts(quota.fiveHourResetAt,timeZone):null;
    segments.push(`5 saatlik %${quota.fiveHourPercent}${reset?` (yenilenme ${reset.time})`:''}`);
  }
  if(quota.weeklyPercent!==null){
    const reset=quota.weeklyResetAt?dateParts(quota.weeklyResetAt,timeZone):null;
    segments.push(`Haftalık %${quota.weeklyPercent}${reset?` (${reset.shortDate})`:''}`);
  }
  if(!segments.length)return null;
  const warning=(quota.fiveHourPercent!==null&&quota.fiveHourPercent<20)
    ||(quota.weeklyPercent!==null&&quota.weeklyPercent<20);
  return {text:`Gemini kotası: ${segments.join(' · ')}`,warning};
}
