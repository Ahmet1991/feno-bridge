const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {resolveAntigravityExecutable,parseAntigravityUsage,createAntigravityQuotaTracker}=require('../electron/pc-antigravity.cjs');

test('resolveAntigravityExecutable checks PATH then LOCALAPPDATA fallback on win32',()=>{
  const inPath=path.join('C:\\tools','agy.exe');
  assert.equal(resolveAntigravityExecutable({platform:'win32',env:{PATH:'C:\\tools',LOCALAPPDATA:'C:\\Users\\t\\AppData\\Local'},exists:p=>p===inPath}),inPath);
  const fallback=path.join('C:\\Users\\t\\AppData\\Local','agy','bin','agy.exe');
  assert.equal(resolveAntigravityExecutable({platform:'win32',env:{PATH:'',LOCALAPPDATA:'C:\\Users\\t\\AppData\\Local'},exists:p=>p===fallback}),fallback);
  assert.equal(resolveAntigravityExecutable({platform:'win32',env:{PATH:'',LOCALAPPDATA:'C:\\Users\\t\\AppData\\Local'},exists:()=>false}),null);
  assert.equal(resolveAntigravityExecutable({platform:'linux',env:{PATH:'/usr/bin'},exists:()=>true}),null);
});

test('parseAntigravityUsage parses Gemini limits, ignores Claude/GPT and 1970 resets, and detects auth/corrupt errors',()=>{
  const sample=[
    'Gemini Models\tWeekly Limit Remaining\t95%\t2026-12-12T06:53:37Z',
    'Gemini Models\tFive Hour Limit Remaining\t82%\t2026-12-05T11:53:37Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
  ].join('\n');
  assert.deepEqual(parseAntigravityUsage(sample,'',123456),{
    fiveHourPercent:82,
    fiveHourResetAt:'2026-12-05T11:53:37Z',
    weeklyPercent:95,
    weeklyResetAt:'2026-12-12T06:53:37Z',
    checkedAt:123456,
  });

  const unusedGemini='Gemini Models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n';
  assert.deepEqual(parseAntigravityUsage(unusedGemini,'',200),{
    fiveHourPercent:100,
    fiveHourResetAt:null,
    weeklyPercent:null,
    weeklyResetAt:null,
    checkedAt:200,
  });

  assert.deepEqual(parseAntigravityUsage('','Error: Please sign in to view account usage.\n',300),{error:'not_signed_in'});
  assert.deepEqual(parseAntigravityUsage('Error: Please sign in to view account usage.','',300),{error:'not_signed_in'});
  assert.deepEqual(parseAntigravityUsage('not valid output\tgarbage','',300),{error:'failed'});
  assert.deepEqual(parseAntigravityUsage('','',300),{error:'failed'});
});

test('createAntigravityQuotaTracker enforces 5-minute refresh throttle and allows forced refresh',async()=>{
  let now=1_000_000,calls=0,installed=true;
  const sample='Gemini Models\tWeekly Limit Remaining\t95%\t2026-12-12T06:53:37Z\nGemini Models\tFive Hour Limit Remaining\t82%\t2026-12-05T11:53:37Z\n';
  const tracker=createAntigravityQuotaTracker({
    resolveExecutable:()=>installed?'C:\\agy\\agy.exe':null,
    clock:()=>now,
    execUsage:async()=>{calls++;return {stdout:sample,stderr:''};},
  });
  const first=await tracker.refresh();
  assert.equal(calls,1);
  assert.equal(first.fiveHourPercent,82);
  assert.equal(first.weeklyPercent,95);

  now+=4*60*1000;
  const cached=await tracker.refresh();
  assert.equal(calls,1);
  assert.equal(cached.checkedAt,1_000_000);

  const forced=await tracker.refresh({force:true});
  assert.equal(calls,2);
  assert.equal(forced.checkedAt,now);

  now+=5*60*1000;
  await tracker.refresh();
  assert.equal(calls,3);

  installed=false;
  const missing=await tracker.refresh({force:true});
  assert.equal(calls,3);
  assert.deepEqual(missing,{error:'not_installed'});
  assert.deepEqual(tracker.current(),{error:'not_installed'});
  tracker.close();
});
