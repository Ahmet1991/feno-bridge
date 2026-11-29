import {expect,test} from 'bun:test';
import {Window} from 'happy-dom';
import {composerPromptText} from '../src/adapters/chatgpt-web/browser-worker';

// Structure ChatGPT produced on 28.11 for a Google Drive URL inserted into the composer:
// a rich link whose decorative icon widget holds an SVG with an inline <style>.
const DRIVE='https://drive.google.com/file/d/1Qb9uBO6F4bDa7N34tjOpuHmCAXSbHiQS/view';
const CSS='@supports (color:color(display-p3 1 1 1)){@media (color-gamut:p3){svg[data-icon-p3="google-drive-color-logo-light-16"]{--a:1}}}';

function composer(build:(document:Document,append:(...parts:(Node|string)[])=>void)=>void){
  const document=new Window().document as unknown as Document;
  const element=document.createElement('div');element.className='ProseMirror';
  build(document,(...parts)=>{
    const paragraph=document.createElement('p');
    for(const part of parts)paragraph.append(typeof part==='string'?document.createTextNode(part):part);
    element.append(paragraph);
  });
  return element as HTMLElement;
}
function driveLink(document:Document,url:string){
  const link=document.createElement('span');link.setAttribute('rich-link-source-app-id','google-drive');link.setAttribute('text-link-href',url);
  const label=document.createElement('span');
  const widget=document.createElement('span');widget.className='Mention-hIgCkC ProseMirror-widget';
  widget.setAttribute('data-inline-url-icon','');widget.setAttribute('aria-hidden','true');widget.setAttribute('contenteditable','false');
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  const style=document.createElementNS('http://www.w3.org/2000/svg','style');style.textContent=CSS;
  svg.append(style);widget.append(svg);label.append(widget,document.createTextNode(url));link.append(label);
  return link;
}

test('a Google Drive rich link reads back as its URL text, without the icon widget CSS',()=>{
  const element=composer((document,line)=>{
    line('Önek');
    line('[A18 R01 Excel](',driveLink(document,DRIVE),') · [Kanıt](',driveLink(document,DRIVE),')');
    line('Son');
  });
  expect(element.textContent).toContain('@supports');
  expect(composerPromptText(element)).toBe('Önek\n[A18 R01 Excel]('+DRIVE+') · [Kanıt]('+DRIVE+')\nSon');
});

test('plain paragraphs and connector pills keep the existing readback',()=>{
  const element=composer((document,line)=>{
    const pill=document.createElement('span');pill.setAttribute('app-mention-display-name','Codex');pill.textContent='@Codex';
    line('  ');line('birinci satır');line(pill,'ikinci satır');
  });
  expect(composerPromptText(element)).toBe('birinci satır\nikinci satır');
});
