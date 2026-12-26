import { marked } from '/vendor/marked.js';
import katex from '/vendor/katex.js';
import { el,ib,notice,act } from './dom.js';

function math(source,display=false){
  const container=el(display?'div':'span',{class:display?'display-math':'inline-math'});
  try{const parsed=new DOMParser().parseFromString(katex.renderToString(source,{displayMode:display,output:'mathml',trust:false,throwOnError:true,maxSize:10,maxExpand:100}),'text/html');const node=parsed.querySelector('math');if(node)container.append(document.importNode(node,true));else container.textContent=source;}catch{container.textContent=source;}
  return container;
}
function splitMath(text){
  const nodes=[];let last=0;
  for(const m of text.matchAll(/\$\$([^$]+)\$\$|\\\[([\s\S]+?)\\\]|\\\((.+?)\\\)|(?<!\\)\$([^$\n]+)\$/g)){
    nodes.push(text.slice(last,m.index),math(m[1]??m[2]??m[3]??m[4],!!(m[1]||m[2])));last=m.index+m[0].length;
  }nodes.push(text.slice(last));return nodes;
}
function codeBlock(text,lang){return el('div',{class:'code-wrap'},el('div',{class:'code-toolbar'},el('span',{},lang||'代码'),ib('copy','复制代码',act(async()=>{await navigator.clipboard.writeText(text);notice('已复制代码');}))),el('pre',{},el('code',{},text)));}
function token(t){
  const children=()=>t.tokens?.map(token)??splitMath(t.text??'');
  switch(t.type){
    case 'space':return '';
    case 'text':return children();
    case 'paragraph':return el('p',{},children());
    case 'heading':return el(`h${Math.min(6,t.depth+1)}`,{},children());
    case 'strong':return el('strong',{},children());
    case 'em':return el('em',{},children());
    case 'del':return el('del',{},children());
    case 'br':return el('br');
    case 'hr':return el('hr');
    case 'codespan':return el('code',{},t.text);
    case 'code':return codeBlock(t.text,t.lang);
    case 'blockquote':return el('blockquote',{},children());
    case 'list':return el(t.ordered?'ol':'ul',{start:t.ordered?t.start:undefined},t.items.map(item=>el('li',{},item.task?`${item.checked?'☑':'☐'} `:'',item.tokens.map(token))));
    case 'table':return el('div',{class:'table-wrap'},el('table',{},el('thead',{},el('tr',{},t.header.map(c=>el('th',{},c.tokens.map(token))))),el('tbody',{},t.rows.map(row=>el('tr',{},row.map(c=>el('td',{},c.tokens.map(token))))))));
    case 'link':return el('span',{class:'reference',title:t.href},children());
    case 'image':return `[图片：${t.text??''}]`;
    case 'html':return t.raw??t.text??'';
    default:return t.text??t.raw??'';
  }
}
const conceptStatus={unseen:'未学',solid:'稳固',fragile:'脆弱',regressed:'回退',skipped:'跳过'};
export function conceptBadges(ids,knownSet=[],definitions=[]){
  const pills=(ids??[]).flatMap(id=>{
    const item=knownSet.find(c=>c.conceptId===id),definition=definitions.find(c=>c.id===id);
    if(!item&&!definition)return [];
    const status=Object.hasOwn(conceptStatus,item?.status)?item.status:'unseen';
    return [el('span',{class:'concept-pill concept-'+status,'data-concept-id':id,title:item?.scopeNote??definition?.scopeNote??''},el('span',{},item?.name??definition.name),el('span',{class:'concept-status'},conceptStatus[status]))];
  });
  return pills.length?el('div',{class:'concept-strip','aria-label':'本节核心概念'},pills):null;
}
export function markdown(text){
  const result=el('div',{class:'markdown'});try{for(const t of marked.lexer(text??''))result.append(...[token(t)].flat(Infinity));}catch{result.textContent=text??'';}return result;
}
export function bytes(base64){return Uint8Array.from(atob(base64),c=>c.charCodeAt(0));}
const loadedScripts=new Map();
function loadScript(src){
  if(loadedScripts.has(src))return loadedScripts.get(src);
  const p=new Promise((resolve,reject)=>{
    const s=document.createElement('script');s.src=src;s.async=true;
    s.onload=()=>resolve();s.onerror=()=>{loadedScripts.delete(src);reject(new Error(`加载预览组件失败：${src}`));};
    document.head.append(s);
  });
  loadedScripts.set(src,p);return p;
}
export async function pdfPreview(data,container,signal){
  const pdf=await import('/vendor/pdf.mjs');if(signal.aborted)return;
  pdf.GlobalWorkerOptions.workerSrc='/vendor/pdf.worker.mjs';
  const loading=pdf.getDocument({data,isEvalSupported:false,enableXfa:false,useWasm:false,stopAtErrors:true});
  signal.addEventListener('abort',()=>void loading.destroy().catch(()=>{}),{once:true});
  const doc=await loading.promise;if(signal.aborted)return;
  let number=1,zoom=1,busy=false;
  const pageArea=el('div',{class:'pdf-page'});
  const pageInput=el('input',{type:'number',min:1,max:doc.numPages,value:1,class:'viewer-page-input','aria-label':'跳转页码'});
  const totalLabel=el('span',{class:'muted small'},`/ ${doc.numPages}`);
  const zoomLabel=el('span',{class:'viewer-zoom-label'},'100%');
  const prior=ib('left','上一页',act(()=>render(number-1)));
  const next=ib('right','下一页',act(()=>render(number+1)));
  const zoomOut=ib('minus','缩小',act(()=>{zoom=Math.max(0.5,+(zoom-0.2).toFixed(2));return render(number);}));
  const zoomIn=ib('plus','放大',act(()=>{zoom=Math.min(2.6,+(zoom+0.2).toFixed(2));return render(number);}));
  const fitBtn=ib('focus','适应宽度',act(()=>{zoom=1;return render(number);}));
  pageInput.onchange=()=>{const n=Number(pageInput.value);if(Number.isInteger(n)&&n>=1&&n<=doc.numPages)void render(n);else pageInput.value=String(number);};
  const toolbar=el('div',{class:'viewer-toolbar'},
    el('div',{class:'viewer-group'},prior,pageInput,totalLabel,next),
    el('div',{class:'viewer-group'},zoomOut,zoomLabel,zoomIn,fitBtn)
  );
  container.replaceChildren(el('div',{class:'office-viewer pdf-viewer'},toolbar,pageArea));
  async function render(pageNo){
    if(busy||signal.aborted||pageNo<1||pageNo>doc.numPages)return;
    busy=true;prior.disabled=next.disabled=true;
    try{
      const page=await doc.getPage(pageNo);
      const baseViewport=page.getViewport({scale:1});
      const availWidth=Math.max(480,(pageArea.clientWidth||920)-48);
      const fitScale=Math.min(1.6,availWidth/baseViewport.width);
      const scale=fitScale*zoom;
      const dpr=Math.min(2,window.devicePixelRatio||1);
      const viewport=page.getViewport({scale:scale*dpr});
      const canvas=el('canvas',{width:Math.ceil(viewport.width),height:Math.ceil(viewport.height),'aria-label':`PDF 第 ${pageNo} 页`});
      canvas.style.width=`${Math.ceil(viewport.width/dpr)}px`;
      canvas.style.height=`${Math.ceil(viewport.height/dpr)}px`;
      await page.render({canvas,viewport}).promise;
      if(!signal.aborted){
        number=pageNo;pageInput.value=String(number);
        zoomLabel.textContent=`${Math.round(zoom*100)}%`;
        pageArea.replaceChildren(canvas);
      }
    }finally{busy=false;prior.disabled=number<=1;next.disabled=number>=doc.numPages;}
  }
  await render(1);
}
export async function docxPreview(data,container,signal){
  await loadScript('/vendor/jszip.min.js');
  await loadScript('/vendor/docx-preview.min.js');
  if(signal.aborted)return;
  let zoom=1;
  const zoomLabel=el('span',{class:'viewer-zoom-label'},'100%');
  const stage=el('div',{class:'docx-stage-host'});
  const scroller=el('div',{class:'office-scroller docx-scroller'},stage);
  const applyZoom=()=>{stage.style.zoom=String(zoom);zoomLabel.textContent=`${Math.round(zoom*100)}%`;};
  const toolbar=el('div',{class:'viewer-toolbar'},
    el('span',{class:'muted small'},'Word 原生分页视图'),
    el('div',{class:'viewer-group'},
      ib('minus','缩小',()=>{zoom=Math.max(0.5,+(zoom-0.15).toFixed(2));applyZoom();}),
      zoomLabel,
      ib('plus','放大',()=>{zoom=Math.min(2.0,+(zoom+0.15).toFixed(2));applyZoom();}),
      ib('focus','重置 100%',()=>{zoom=1;applyZoom();})
    )
  );
  container.replaceChildren(el('div',{class:'office-viewer docx-viewer'},toolbar,scroller));
  await window.docx.renderAsync(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength),stage,null,{
    className:'docx-render',inWrapper:true,ignoreWidth:false,ignoreHeight:false,
    breakPages:true,renderHeaders:true,renderFooters:true,renderFootnotes:true,useBase64URL:true,
  });
}
export async function pptxPreview(data,container,signal,fallbackRenderer){
  await loadScript('/vendor/pptx-preview.umd.js');
  if(signal.aborted)return;
  let mode='slide',previewer=null;
  const host=el('div',{class:'pptx-stage-host'});
  const scroller=el('div',{class:'office-scroller pptx-scroller'},host);
  const modeSlide=el('button',{type:'button',class:'viewer-seg active',onclick:()=>{if(mode!=='slide'){mode='slide';void mount();}}},'幻灯片翻页');
  const modeList=el('button',{type:'button',class:'viewer-seg',onclick:()=>{if(mode!=='list'){mode='list';void mount();}}},'连续浏览');
  const toolbar=el('div',{class:'viewer-toolbar'},
    el('span',{class:'muted small'},'PowerPoint 16:9 画布视图'),
    el('div',{class:'viewer-group'},modeSlide,modeList)
  );
  container.replaceChildren(el('div',{class:'office-viewer pptx-viewer'},toolbar,scroller));
  const arrayBuffer=data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength);
  const cleanup=()=>{try{previewer?.destroy?.();}catch{}previewer=null;};
  signal.addEventListener('abort',cleanup,{once:true});
  async function mount(){
    cleanup();
    modeSlide.classList.toggle('active',mode==='slide');
    modeList.classList.toggle('active',mode==='list');
    host.replaceChildren();
    const width=Math.min(960,Math.max(600,(scroller.clientWidth||920)-48));
    const height=Math.round(width*9/16);
    try{
      previewer=window.pptxPreview.init(host,{width,height,mode});
      await previewer.preview(arrayBuffer);
    }catch{
      if(!signal.aborted&&fallbackRenderer)scroller.replaceChildren(fallbackRenderer());
    }
  }
  await mount();
}
