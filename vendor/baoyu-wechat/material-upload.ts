import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { clickElement, evaluate, sleep, type ChromeSession } from './cdp.ts';
import { loadImageForProcessing } from './wechat-image-processor.ts';

export interface BoundMaterialAsset {
  index: number;
  file_sha256: string;
  source: string;
  pixels: { width: number; height: number; sha256: string };
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function materialSource(value: string) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || !/^(mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn)$/.test(u.hostname) || u.username || u.password || u.port || u.pathname.length <= 1)
    throw new Error('IMAGE_UPLOAD_UNCONFIRMED: Material is not a WeChat CDN asset');
  u.pathname = u.pathname.replace(/\/(?:300|640|1280)$/, '/0');
  return u.href;
}
export async function imagePixels(bytes: Buffer, filename: string, contentType = '') {
  if(bytes.subarray(0,4).toString()==='RIFF' && bytes.subarray(8,12).toString()==='WEBP')filename='asset.webp';
  const image = await loadImageForProcessing({buffer:bytes,filename,fileExt:path.extname(filename),contentType,fileSize:bytes.length});
  return {width:image.bitmap.width,height:image.bitmap.height,sha256:digest(image.bitmap.data)};
}
type AssetReader = (source: string, deadline: number) => Promise<Buffer>;
export async function hasVisibleMaterialDialog(session: ChromeSession) {
  return evaluate<boolean>(session,`Array.from(document.querySelectorAll('.weui-desktop-dialog')).some(d=>{const r=d.getBoundingClientRect(),s=getComputedStyle(d);return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden';})`);
}
const readAsset: AssetReader = async (source, deadline) => {
  const response = await fetch(materialSource(source), {redirect:'error',signal:AbortSignal.timeout(Math.max(1,deadline-Date.now()))});
  if (!response.ok) throw new Error('IMAGE_UPLOAD_UNCONFIRMED: CDN asset cannot be read');
  return Buffer.from(await response.arrayBuffer());
};
export async function verifyMaterialAsset(asset: BoundMaterialAsset, localPath: string, deadline: number, reader = readAsset) {
  if (Date.now() >= deadline) throw new Error('IMAGE_UPLOAD_UNCONFIRMED: Asset verification deadline exceeded');
  const bytes=fs.readFileSync(localPath),expected=await imagePixels(bytes,localPath);
  if (asset.file_sha256 !== digest(bytes) || JSON.stringify(asset.pixels)!==JSON.stringify(expected))
    throw new Error('IMAGE_UPLOAD_UNCONFIRMED: Material checkpoint differs from the validated local file');
  const source=materialSource(asset.source),actual=await imagePixels(await reader(source,deadline),'asset.png');
  if (JSON.stringify(actual)!==JSON.stringify(expected)) throw new Error('IMAGE_UPLOAD_UNCONFIRMED: CDN pixels differ from the validated local file');
  return source;
}
function responseSources(value: unknown, depth = 0): string[] {
  if (depth > 6) return [];
  if (typeof value === 'string') {try {return [materialSource(value)];} catch {return [];}}
  if (value && typeof value === 'object') return Object.values(value).flatMap(v=>responseSources(v,depth+1));
  return [];
}

// Upload into the native material library without inserting a local preview or
// confirming the library selection. Bind responses by pixels, never event order.
export async function uploadMaterialImage(session: ChromeSession, localPath: string, index: number, deadline: number, reader = readAsset): Promise<BoundMaterialAsset> {
  const bytes=fs.readFileSync(localPath),file_sha256=digest(bytes),pixels=await imagePixels(bytes,localPath);
  const key='taiyunMaterial'+randomUUID().replaceAll('-',''),marker=`[data-taiyun-material="${key}"]`;
  const send=<T=any>(method:string,params:Record<string,unknown>={})=>session.cdp.send<T>(method,params,{sessionId:session.sessionId,timeoutMs:Math.max(1,deadline-Date.now())});
  const requests=new Set<string>(),candidates:string[]=[],seen=new Set<string>();
  let active=false,dialog=false;
  const response=(raw:any)=>{
    if(!active)return;
    try {const u=new URL(raw.response.url);if(u.origin==='https://mp.weixin.qq.com' && u.pathname==='/cgi-bin/filetransfer' && u.searchParams.get('action')==='upload_material')requests.add(raw.requestId);}catch{}
  };
  const finished=(raw:any)=>{
    if(!requests.delete(raw.requestId))return;
    void send('Network.getResponseBody',{requestId:raw.requestId}).then((body:any)=>{
      const data=JSON.parse(body.base64Encoded?Buffer.from(body.body,'base64').toString():body.body);
      if(data.base_resp?.ret && data.base_resp.ret!==0)return;
      for(const source of responseSources(data))if(!seen.has(source)){seen.add(source);candidates.push(source);}
    }).catch(()=>{});
  };
  session.cdp.on('Network.responseReceived',response);session.cdp.on('Network.loadingFinished',finished);
  try {
    await send('Network.enable');
    const until=async(stage:string,test:()=>Promise<boolean>)=>{const stageEnd=Math.min(deadline,Date.now()+(stage==='verified CDN response'?60000:15000));while(Date.now()<stageEnd){if(await test())return;await sleep(Math.min(150,Math.max(1,stageEnd-Date.now())));}throw new Error('IMAGE_UPLOAD_UNCONFIRMED: Native material upload timed out at '+stage);};
    // Do not choose an arbitrary input: the toolbar input creates a data URI.
    if(await hasVisibleMaterialDialog(session))throw new Error('IMAGE_UPLOAD_UNCONFIRMED: An existing dialog blocks material upload');
    const menuVisible=()=>evaluate<boolean>(session,`(() => {const e=document.querySelector('.js_img_from_local');return !!e && e.getBoundingClientRect().width>0 && e.getBoundingClientRect().height>0 && getComputedStyle(e).visibility!=='hidden';})()`);
    if(!await menuVisible()) {
      await until('unobscured toolbar',()=>evaluate<boolean>(session,`(() => {const e=document.querySelector('#js_editor_insertimage > span');if(!e)return false;const r=e.getBoundingClientRect();return r.width>0 && r.height>0 && e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})()`));
      const point=await evaluate<{x:number;y:number}>(session,`(() => {const e=document.querySelector('#js_editor_insertimage > span'),r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(!r.width || !r.height || !e.contains(document.elementFromPoint(x,y)))throw new Error('Image toolbar is obscured');return {x,y};})()`);
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y});
      if(!await menuVisible())await clickElement(session,'#js_editor_insertimage > span');
    }
    await until('local menu',menuVisible);
    // scrollIntoView on this dropdown item can collapse its hover menu. It is
    // already on screen: verify the hit target and click its current position.
    await evaluate(session,`(() => {const e=document.querySelector('.js_img_from_local'),r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(!r.width || !r.height || !e.contains(document.elementFromPoint(x,y)))throw new Error('Material menu is obscured');e.click();})()`);
    await until('library dialog',()=>evaluate<boolean>(session,`(() => {
      const dialogs=Array.from(document.querySelectorAll('.weui-desktop-dialog')).filter(d=>d.getBoundingClientRect().width>0 && getComputedStyle(d).visibility!=='hidden' && d.querySelector('input[type=file]'));
      if(dialogs.length!==1)return false;dialogs[0].setAttribute('data-taiyun-material',${JSON.stringify(key)});return true;
    })()`));
    dialog=true;
    await evaluate(session,`(() => {
      const root=document.querySelector(${JSON.stringify(marker)});window[${JSON.stringify(key)}]={};
      const handler=e=>{if(!root.contains(e.target) || e.target.type!=='file')return;const file=e.target.files?.[0];window[${JSON.stringify(key)}].hash=file?file.arrayBuffer().then(b=>crypto.subtle.digest('SHA-256',b)).then(b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,'0')).join('')):Promise.resolve('');};
      window[${JSON.stringify(key)}].handler=handler;root.addEventListener('change',handler,true);
    })()`);
    const document=await send('DOM.getDocument',{depth:-1,pierce:true});
    const input=await send('DOM.querySelector',{nodeId:document.root.nodeId,selector:marker+' input[type=file]'});
    if(!input.nodeId)throw new Error('IMAGE_UPLOAD_UNCONFIRMED: Scoped material input unavailable');
    active=true;
    await send('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[path.resolve(localPath)]});
    const selected=await send('Runtime.evaluate',{expression:`window[${JSON.stringify(key)}]?.hash`,awaitPromise:true,returnByValue:true});
    if(selected.exceptionDetails || selected.result?.value!==file_sha256)throw new Error('IMAGE_UPLOAD_UNCONFIRMED: Browser selected different file bytes');
    let bound:BoundMaterialAsset|undefined;
    await until('verified CDN response',async()=>{
      while(candidates.length){
        const source=candidates.shift()!;
        try {const candidate={index,file_sha256,source,pixels};await verifyMaterialAsset(candidate,localPath,deadline,reader);bound=candidate;return true;}catch{}
      }
      return false;
    });
    return bound!;
  } finally {
    active=false;
    session.cdp.off('Network.responseReceived',response);session.cdp.off('Network.loadingFinished',finished);
    if(dialog) {
      // Cancel our own library only; never confirm or insert its selected images.
      const closed=await evaluate<boolean>(session,`(() => {
        const root=document.querySelector(${JSON.stringify(marker)}),state=window[${JSON.stringify(key)}];
        if(state?.handler)root?.removeEventListener('change',state.handler,true);delete window[${JSON.stringify(key)}];
        if(!root)return true;const buttons=Array.from(root.querySelectorAll('.weui-desktop-dialog__ft button')).filter(b=>b.textContent.trim()==='取消' && !b.disabled);
        if(buttons.length!==1)return false;buttons[0].click();return true;
      })()`);
      if(!closed)throw new Error('IMAGE_UPLOAD_UNCONFIRMED: Cannot close the owned material dialog');
    }
  }
}

export async function uploadMaterialImages(session:ChromeSession, images:Array<{localPath:string}>, deadline:number, checkpoint?:(asset:BoundMaterialAsset)=>Promise<void>, existing:BoundMaterialAsset[]=[]) {
  if(new Set(existing.map(a=>a.index)).size!==existing.length || existing.some(a=>!Number.isInteger(a.index)||a.index<0||a.index>=images.length))throw new Error('IMAGE_UPLOAD_UNCONFIRMED: Invalid material checkpoint indices');
  const sources:string[]=[];
  for(const [index,image] of images.entries()) {
    const asset=existing.find(a=>a.index===index) || await uploadMaterialImage(session,image.localPath,index,deadline);
    const source=await verifyMaterialAsset(asset,image.localPath,deadline);
    await checkpoint?.(asset); // durable before editing the body or uploading the next file
    sources.push(source);
  }
  return sources;
}
