const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const fs=require('node:fs');

test('PC settings renders all closed permission toggles, application catalog and high-risk warnings',()=>{
  const result=spawnSync(process.versions.bun?process.execPath:'bun',[path.join(__dirname,'fixtures/pc-settings-render.tsx')],{encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/PC erişimi kapalı/);
  assert.match(result.stdout,/Windows hesabınızın yetkileriyle/);
  assert.match(result.stdout,/Ayrı yerel izinler/);
  assert.match(result.stdout,/varsayılan kapalı/);
  assert.match(result.stdout,/disabled/);
  for(const message of ['Tam ekran ve çoklu monitör','Çift tıklama ve sürükle-bırak','Seçilen uygulamaları başlat',
    'YÜKSEK RİSK','DEV emekliliğini geri al','DEV emekliye ayrıldı olarak işaretle']){
    assert.ok(result.stdout.includes(message),message);
  }
  assert.match(result.stdout,/Tek profil: DEV kurulu değil/);
  assert.match(result.stdout,/DEV çalışıyor/);
  assert.match(result.stdout,/Son otomatik durdurma/);
  assert.match(result.stdout,/pc-settings-checkbox/);
  assert.match(result.stdout,/Tam yetki AÇIK/);
  assert.match(result.stdout,/Tam yetkiyi kapat/);
  assert.match(result.stdout,/Görevleri Antigravity \(Gemini\) ile çalıştır/);
  assert.match(result.stdout,/ChatGPT limiti dolduğunda işe yarar/);
  assert.match(result.stdout,/Antigravity CLI bulunamadı/);
  assert.match(result.stdout,/Antigravity(?:&#x27;|')ye giriş yapılmamış/);
  assert.match(result.stdout,/pc-quota-line is-warning/);
  assert.match(result.stdout,/QUOTA_TR:\{"text":"Gemini kotası: 5 saatlik %82 \(yenilenme 14:53\) · Haftalık %95 \(12 Ara\)","warning":false\}/);
  assert.match(result.stdout,/Gemini görevi/);
  assert.match(result.stdout,/Dosya okunuyor: src\/config\.ts/);
  assert.match(result.stdout,/Başlatıldı \(gemini-4-neon-high\)/);
  assert.match(result.stdout,/Gizle/);
  assert.match(result.stdout,/Ayrıntı/);
  assert.match(result.stdout,/Codex · /);
  assert.match(result.stdout,/2 alt ajan/);
  const allAllowedLine=result.stdout.split('\n').find(line=>line.startsWith('ALL_ALLOWED_HTML:'));
  assert.ok(allAllowedLine,'ALL_ALLOWED_HTML line must exist');
  const allAllowedHtml=allAllowedLine.slice('ALL_ALLOWED_HTML:'.length);
  const detailsStart=allAllowedHtml.indexOf('<details>');
  const detailsEnd=allAllowedHtml.indexOf('</details>');
  assert.ok(detailsStart>0&&detailsEnd>detailsStart,'allAllowed must render collapsed details');
  const beforeDetails=allAllowedHtml.slice(0,detailsStart);
  const insideDetails=allAllowedHtml.slice(detailsStart,detailsEnd);
  assert.match(beforeDetails,/Her şeye izin ver/);
  assert.match(beforeDetails,/Görevleri Antigravity \(Gemini\) ile çalıştır/);
  assert.match(beforeDetails,/ChatGPT limiti dolduğunda işe yarar/);
  assert.match(beforeDetails,/Gemini kotası:/);
  assert.ok(!insideDetails.includes('Görevleri Antigravity (Gemini) ile çalıştır'));
  assert.ok(!insideDetails.includes('Gemini kotası:'));
  const css=fs.readFileSync(path.join(__dirname,'../src/styles.css'),'utf8');
  assert.match(css,/\.pc-settings-checkbox:checked/);
  assert.match(css,/\.pc-settings-checkbox:focus-visible/);
  assert.match(css,/\.pc-quota-line\.is-warning/);
});
