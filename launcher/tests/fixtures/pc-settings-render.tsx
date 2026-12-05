import {renderToStaticMarkup} from 'react-dom/server';
import {PcSettings} from '../../src/PcSettings';
import {PcCodexTaskActivity} from '../../src/PcCodexTaskActivity';
import {formatAntigravityQuota} from '../../src/antigravity-quota';

process.stdout.write(renderToStaticMarkup(<PcSettings api={undefined} platform="win32"/>));
const {PC_PERMISSION_DETAILS,PC_ALLOWED_APPLICATIONS}=require('../../electron/pc-profile-policy.cjs');
const base={enabled:false,available:true,profileId:'pc2-normal' as const,roots:[],permissions:[],allowedApps:[],
  permissionDetails:PC_PERMISSION_DETAILS,applicationCatalog:PC_ALLOWED_APPLICATIONS};
for(const mode of ['not-installed','retired','running','unverified'] as const){
  process.stdout.write('\n'+renderToStaticMarkup(<PcSettings api={undefined} platform="win32"
    initialStatus={{...base,devMode:mode,devRetired:mode==='retired'}}/>));
}
process.stdout.write('\n'+renderToStaticMarkup(<PcSettings api={undefined} platform="win32"
  initialStatus={{...base,lastAutoStop:{at:Date.UTC(2026,10,16),reason:'channel_unavailable',code:'ETIMEDOUT'}}}/>));
process.stdout.write('\n'+renderToStaticMarkup(<PcSettings api={undefined} platform="win32"
  initialStatus={{...base,enabled:true,fullAccess:true,expiresAt:null,roots:['C:\\','D:\\']}}/>));
process.stdout.write('\n'+renderToStaticMarkup(<PcSettings api={undefined} platform="win32"
  initialStatus={{...base,pcCodexTasks:true,pcCodexTasksAntigravity:true,antigravityInstalled:false,antigravityQuota:{error:'not_installed'}}}/>));
process.stdout.write('\n'+renderToStaticMarkup(<PcSettings api={undefined} platform="win32"
  initialStatus={{...base,pcCodexTasks:true,antigravityInstalled:true,antigravityQuota:{error:'not_signed_in'}}}/>));
process.stdout.write('\n'+renderToStaticMarkup(<PcSettings api={undefined} platform="win32"
  initialStatus={{...base,pcCodexTasks:true,antigravityInstalled:true,antigravityQuota:{fiveHourPercent:15,fiveHourResetAt:'2026-12-05T11:53:37Z',weeklyPercent:95,weeklyResetAt:'2026-12-12T06:53:37Z',checkedAt:Date.now()}}}/>));
process.stdout.write('\nALL_ALLOWED_HTML:'+renderToStaticMarkup(<PcSettings api={undefined} platform="win32"
  initialStatus={{...base,enabled:true,fullAccess:true,expiresAt:null,roots:['C:\\'],allowAllSupported:true,chromeAvailable:true,
    chrome:{enabled:true,connected:true,version:'1.0'},pcCodexTasks:true,pcCodexTasksConfirm:false,pcCodexTasksAutoResume:true,
    pcCodexTasksAntigravity:true,antigravityInstalled:true,
    antigravityQuota:{fiveHourPercent:82,fiveHourResetAt:'2026-12-05T11:53:37Z',weeklyPercent:95,weeklyResetAt:'2026-12-12T06:53:37Z',checkedAt:Date.now()}}}/>));

const formatted=formatAntigravityQuota({
  fiveHourPercent:82,fiveHourResetAt:'2026-12-05T11:53:37Z',
  weeklyPercent:95,weeklyResetAt:'2026-12-12T06:53:37Z',checkedAt:Date.now(),
},'Europe/Istanbul');
process.stdout.write('\nQUOTA_TR:'+JSON.stringify(formatted));

process.stdout.write('\n'+renderToStaticMarkup(<PcCodexTaskActivity
  api={undefined}
  onError={()=>{}}
  initialStatus={{...base,antigravityInstalled:true,antigravityQuota:{fiveHourPercent:82,fiveHourResetAt:'2026-12-05T11:53:37Z',weeklyPercent:95,weeklyResetAt:'2026-12-12T06:53:37Z',checkedAt:Date.now()}}}
  initialTasks={[
    {taskId:'11111111-2222-4333-8444-555555555555',title:'Gemini görevi',worker:'antigravity',startedAt:Date.now()-5000,subagentsStarted:0,activity:'Dosya okunuyor: src/config.ts',activityAt:Date.now()},
    {taskId:'22222222-3333-4444-8555-666666666666',title:'Codex görevi',worker:'codex',startedAt:Date.now()-8000,subagentsStarted:2},
  ]}
  initialExpanded={['11111111-2222-4333-8444-555555555555']}
  initialLogs={{'11111111-2222-4333-8444-555555555555':['Başlatıldı (gemini-4-neon-high)','Dosya okunuyor: src/config.ts']}}
/>));
