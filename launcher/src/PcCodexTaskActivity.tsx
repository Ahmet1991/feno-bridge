import {useEffect,useState} from 'react';
import type {LauncherApi,PcCodexTaskActivity as Task,PcAutoResumeBinding} from './types';

const resumeLabels={pending:'Görev sonucu bekleniyor',claimed:'Gönderim belirsiz — kontrol edin',delivered:'Sohbete teslim edildi',needs_review:'Teslim doğrulanamadı',disabled:'Kapalı'};

export function PcCodexTaskActivity({api,onError}:{api:LauncherApi|undefined;onError:(error:string)=>void}){
  const [tasks,setTasks]=useState<Task[]>([]),[now,setNow]=useState(Date.now),[stopping,setStopping]=useState<string[]>([]);
  const [resume,setResume]=useState<PcAutoResumeBinding|null>(null),[selected,setSelected]=useState(''),[url,setUrl]=useState(''),[busy,setBusy]=useState(false);
  useEffect(()=>{
    if(!api)return;let alive=true;
    const refresh=()=>{
      void api.pcCodexTasks().then(value=>{if(alive){setTasks(value);setNow(Date.now());}}).catch(()=>{});
      void api.pcAutoResumeStatus?.().then(value=>{if(alive)setResume(value);}).catch(()=>{});
    };
    refresh();const timer=setInterval(refresh,2000);return()=>{alive=false;clearInterval(timer);};
  },[api]);
  if(!tasks.length&&!resume)return null;
  const enabled=resume&&!resume.expired&&resume.delivery!=='disabled'&&(['pending','claimed','needs_review'].includes(resume.delivery)||!!resume.followingUntil);
  const taskId=tasks.some(t=>t.taskId===selected)?selected:tasks[0]?.taskId||'';
  const arm=(target:string)=>{
    setBusy(true);void api!.pcAutoResumeArm!(taskId,target).then(setResume).catch(()=>onError('Takip başlatılamadı. Chrome’da tek bir sohbet açık olmalı; birden fazla sohbet varsa tam bağlantıyı girin.')).finally(()=>setBusy(false));
  };
  return <section aria-label="Çalışan sohbet görevleri">
    <div className="section-heading activity-heading"><span>Çalışan sohbet görevleri</span></div>
    <div className="activity-table">{tasks.map(task=><div className="activity-row pc-task-row" key={task.taskId}>
      <div><strong>{task.title}</strong><span>{task.worker==='antigravity'?'Antigravity':'Codex'} · {Math.max(0,Math.floor((now-task.startedAt)/1000))} sn · {task.subagentsStarted} alt ajan</span></div>
      <button type="button" disabled={stopping.includes(task.taskId)} onClick={()=>{
        setStopping(previous=>[...previous,task.taskId]);void api!.pcCodexTaskStop(task.taskId).catch(()=>{
          onError('Görev durdurma isteği yazılamadı.');setStopping(previous=>previous.filter(id=>id!==task.taskId));
        });
      }}>{stopping.includes(task.taskId)?'Durduruluyor…':'Durdur'}</button>
    </div>)}</div>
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
