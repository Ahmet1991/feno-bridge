import {useEffect,useRef,useState} from 'react';
import type {LauncherApi,PcCodexTaskActivity as Task,PcAutoResumeBinding,PcControlStatus} from './types';
import {formatAntigravityQuota} from './antigravity-quota';

const resumeLabels={pending:'Görev sonucu bekleniyor',claimed:'Gönderim belirsiz — kontrol edin',delivered:'Sohbete teslim edildi',needs_review:'Teslim doğrulanamadı',disabled:'Kapalı'};

export function PcCodexTaskActivity({api,onError,initialTasks=[],initialStatus=null,initialExpanded=[],initialLogs={}}:{
  api:LauncherApi|undefined;onError:(error:string)=>void;
  initialTasks?:Task[];initialStatus?:PcControlStatus|null;initialExpanded?:string[];initialLogs?:Record<string,string[]>;
}){
  const [tasks,setTasks]=useState<Task[]>(initialTasks),[now,setNow]=useState(Date.now),[stopping,setStopping]=useState<string[]>([]);
  const [resume,setResume]=useState<PcAutoResumeBinding|null>(null),[selected,setSelected]=useState(''),[url,setUrl]=useState(''),[busy,setBusy]=useState(false);
  const [expanded,setExpanded]=useState<string[]>(initialExpanded),[logsByTask,setLogsByTask]=useState<Record<string,string[]>>(initialLogs);
  const [status,setStatus]=useState<PcControlStatus|null>(initialStatus);
  const expandedRef=useRef(expanded);expandedRef.current=expanded;
  useEffect(()=>{
    if(!api)return;let alive=true;
    const loadLogs=(id:string)=>{
      void api.pcCodexTaskLogs?.(id).then(lines=>{if(alive)setLogsByTask(previous=>({...previous,[id]:lines}));}).catch(()=>{});
    };
    const refresh=()=>{
      void api.pcCodexTasks().then(value=>{
        if(!alive)return;
        setTasks(value);setNow(Date.now());
        const activeIds=new Set(value.map(t=>t.taskId));
        for(const id of expandedRef.current)if(activeIds.has(id))loadLogs(id);
        if(value.some(t=>t.worker==='antigravity')){
          void api.pcStatus().then(next=>{if(alive)setStatus(next);}).catch(()=>{});
        }
      }).catch(()=>{});
      void api.pcAutoResumeStatus?.().then(value=>{if(alive)setResume(value);}).catch(()=>{});
    };
    refresh();const timer=setInterval(refresh,2000);return()=>{alive=false;clearInterval(timer);};
  },[api]);
  const toggleDetails=(id:string)=>{
    setExpanded(previous=>{
      const opening=!previous.includes(id);
      if(opening&&api?.pcCodexTaskLogs){
        void api.pcCodexTaskLogs(id).then(lines=>setLogsByTask(current=>({...current,[id]:lines}))).catch(()=>{});
      }
      return opening?[...previous,id]:previous.filter(item=>item!==id);
    });
  };
  if(!tasks.length&&!resume)return null;
  const enabled=resume&&!resume.expired&&resume.delivery!=='disabled'&&(['pending','claimed','needs_review'].includes(resume.delivery)||!!resume.followingUntil);
  const taskId=tasks.some(t=>t.taskId===selected)?selected:tasks[0]?.taskId||'';
  const hasAntigravityTask=tasks.some(t=>t.worker==='antigravity');
  const quota=hasAntigravityTask?formatAntigravityQuota(status?.antigravityQuota):null;
  const arm=(target:string)=>{
    setBusy(true);void api!.pcAutoResumeArm!(taskId,target).then(setResume).catch(()=>onError('Takip başlatılamadı. Chrome’da tek bir sohbet açık olmalı; birden fazla sohbet varsa tam bağlantıyı girin.')).finally(()=>setBusy(false));
  };
  return <section aria-label="Çalışan sohbet görevleri">
    <div className="section-heading activity-heading"><span>Çalışan sohbet görevleri</span></div>
    {quota&&<p role="status" className={quota.warning?'pc-quota-line is-warning':'pc-quota-line'}>{quota.text}</p>}
    <div className="activity-table">{tasks.map(task=>{
      const isExpanded=expanded.includes(task.taskId);
      const isAntigravity=task.worker==='antigravity';
      const elapsed=Math.max(0,Math.floor((now-task.startedAt)/1000));
      const logLines=logsByTask[task.taskId];
      return <div className="activity-row pc-task-row" key={task.taskId}>
        <div className="pc-task-summary" onClick={()=>toggleDetails(task.taskId)}>
          <strong>{task.title}</strong>
          <span>{isAntigravity?`Antigravity · ${elapsed} sn`:`Codex · ${elapsed} sn · ${task.subagentsStarted} alt ajan`}</span>
          {task.activity&&<span className="pc-task-activity">{task.activity}</span>}
        </div>
        <div className="pc-task-actions">
          <button type="button" aria-expanded={isExpanded} onClick={()=>toggleDetails(task.taskId)}>{isExpanded?'Gizle':'Ayrıntı'}</button>
          <button type="button" disabled={stopping.includes(task.taskId)} onClick={()=>{
            setStopping(previous=>[...previous,task.taskId]);void api!.pcCodexTaskStop(task.taskId).catch(()=>{
              onError('Görev durdurma isteği yazılamadı.');setStopping(previous=>previous.filter(id=>id!==task.taskId));
            });
          }}>{stopping.includes(task.taskId)?'Durduruluyor…':'Durdur'}</button>
        </div>
        {isExpanded&&<div className="pc-task-logs" role="region" aria-label="Görev günlüğü">
          {logLines&&logLines.length>0?<pre>{logLines.join('\n')}</pre>:<span>Henüz etkinlik kaydı yok.</span>}
        </div>}
      </div>;
    })}</div>
    {api?.pcAutoResumeArm&&<div className="activity-table">
      <div className="activity-row pc-task-row"><div><strong>Feno Auto Resume</strong>
        <span>{resume?(resume.expired?'Teslim süresi doldu':resume.automatic&&resume.delivery==='pending'?'Otomatik takip: sonuç bu sohbete bildirilecek':resumeLabels[resume.delivery]):'Otomatik takip kapalı'}</span>
        {resume&&<span>Görev: {resume.taskId}</span>}
      </div>{resume&&resume.delivery!=='disabled'&&<button type="button" disabled={busy} onClick={()=>{
        setBusy(true);void api.pcAutoResumeDisable?.().then(()=>setResume(previous=>previous?{...previous,delivery:'disabled'}:null)).catch(()=>onError('Otomatik takip kapatılamadı.')).finally(()=>setBusy(false));
      }}>Takibi kapat</button>}</div>
      {tasks.length>0&&!enabled&&<div className="activity-row pc-task-row pc-task-form">
        <div><label>Takip edilecek görev <select value={taskId} onChange={e=>setSelected(e.target.value)}>{tasks.map(t=><option key={t.taskId} value={t.taskId}>{t.title}</option>)}</select></label>
        <label>ChatGPT sohbet bağlantısı <input type="url" value={url} placeholder="https://chatgpt.com/c/..." onChange={e=>setUrl(e.target.value)}/></label>
        <span>Chrome'da açık olan sohbet; görev bittiğinde tek bildirim.</span></div>
        <button type="button" disabled={busy||!taskId} onClick={()=>arm(url.trim())}>{busy?'Kontrol ediliyor…':url.trim()?'Bu görevi takip et':'Açık Chrome sohbetini kullan'}</button>
      </div>}
    </div>}
  </section>;
}
