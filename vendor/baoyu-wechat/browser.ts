// Local adapter around the pinned upstream CDP/editor modules. Never uses official-account API credentials.
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { getPageSession, evaluate, sleep, type ChromeSession } from './cdp.ts';
import { loadConnectionConfig, openConnection, type ConnectionConfig } from './connection.ts';
import { Deadline, Diagnostics } from './diagnostics.ts';
import { postArticle, replaceDraftBody, fillVisibleTitle, fillDraftSummary, verifyLoadedDraftImages, verifyVisibleTitle, saveDraftUpdateVerified, readDraftEditorSnapshot, EDITOR_BLOCKQUOTE_TIP_SELECTOR, type TitleEvidence } from './wechat-article.ts';
import { uploadMaterialImages, type BoundMaterialAsset } from './material-upload.ts';
import { publishedArticles, publishedArticleInventory, bindPublishedArticle, articleKey, parseBackendPublishedCards, sixMetricUnits, csvMetrics } from './analytics.ts';
export { publishedArticles } from './analytics.ts';
import type { PreparedArticle } from './md-to-wechat.ts';

export interface Draft { id: string; title: string; url: string; content: string; summary?: string; author?: string; metadata?: Record<string, unknown>; computedHtml?: string; titleEvidence?: TitleEvidence; imageDimensions?: Array<{src:string; currentSrc:string; width:number; height:number; loaded:boolean}>; figureVisibility?:Array<{figure:boolean;caption:boolean;contents:boolean;figureStyles:Record<string,string>;captionStyles:Record<string,string>;captionChildStyles:Array<Record<string,string>>}> }
export type UpdateMode = 'formatting' | 'content';
export interface DraftUpdate { draftId: string; expectedContentHash: string; html: string; updateMode?: UpdateMode; title?: string; article?: PreparedArticle; uploadedSources?: string[]; materialAssets?: BoundMaterialAsset[]; preservedSummary?: string }
export interface UpdateEvidence { draft: Draft; uploadedSources: string[] }
export interface RepairChange { draftId:string; before:Draft; placeholder:string; image:PreparedArticle['contentImages'][number]; index:number; imageDigest:string }
export interface Driver {
  readonly simulated: boolean;
  readonly accountName?: string | null;
  readonly expectedAccountName?:string;
  check(): Promise<void>;
  latest(): Promise<unknown>;
  drafts(title?: string): Promise<Draft[]>;
  readDraft(id: string): Promise<Draft>;
  update(change: DraftUpdate, beforeSave: () => Promise<void>, afterUpload?: (evidence: UpdateEvidence) => Promise<void>, materialUploaded?: (asset:BoundMaterialAsset)=>Promise<void>): Promise<{ draft_id: string; url: string }>;
  repairImage?(change:RepairChange, afterUpload:(draft:Draft,source:string)=>Promise<void>, beforeSave:()=>Promise<void>):Promise<{draft_id:string;url:string}>;
  save(article: PreparedArticle, beforeSave: (session?: ChromeSession) => Promise<void>, uploaded: (index: number) => void): Promise<{ draft_id: string; url: string }>;
  close(): void;
}
export class BridgeError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
export const normalizedText = (s: string) => s.replace(/WECHATIMGPH_\d+/g, '').replace(/\s+/g, '').trim();
export function stableJson(value: unknown): string {
  const sort = (v: any): any => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, sort(v[k])])) : v;
  return JSON.stringify(sort(value));
}
const sha256 = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');
// Public CAS contract: semantic content, ordered image identity and non-body settings.
// WeChat injects runtime image attributes on read. Styles have their own verification fingerprint.
export function draftContentFingerprint(draft: Draft): string {
  return sha256({ title: draft.title, visible: draftVisibleIdentity(draft.content), summary: draft.summary ?? '', author: draft.author ?? '', metadata: draft.metadata ?? {} });
}
export function draftMetadataFingerprint(draft: Draft): string {
  return sha256({ title: draft.title, summary: draft.summary ?? '', author: draft.author ?? '', metadata: draft.metadata ?? {} });
}
export const draftSettingsFingerprint = (draft: Draft) => sha256({summary:draft.summary ?? '',author:draft.author ?? '',metadata:draft.metadata ?? {}});
export function assertDraftTitle(draft: Draft, expected: string, requireEvidence = false) {
  const e=draft.titleEvidence;
  if(draft.title.trim()!==expected || (!e && requireEvidence) || (e && (!e.visible || e.text!==expected || (e.hidden_value!==null && e.hidden_value.trim()!==expected) || (e.stored_title!==undefined && e.stored_title.trim()!==expected))))
    throw new BridgeError('TITLE_UNCONFIRMED','Visible title and stored title must both match');
}
export function uploadedDraftHtml(change: DraftUpdate, sources: string[]): string {
  const $=load(change.html,null,false), images=$('img');
  if(sources.length!==images.length || sources.some(src=>{try{const u=new URL(src);return u.protocol!=='https:' || !/^(mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn)$/.test(u.hostname) || u.pathname.length<=1;}catch{return true;}}))
    throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Missing real uploaded WeChat asset evidence');
  images.each((i,el)=>{$(el).attr('src',sources[i]!).removeAttr('data-src');});
  return $.html();
}
export function assertImageAddressesConsistent(html:string) {
  const $=load(html,null,false);
  const canonical=(src:string)=>{try{const u=new URL(src);u.hash='';u.searchParams.sort();if(/^(?:mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn)$/.test(u.hostname))u.pathname=u.pathname.replace(/\/(?:0|300|640|1280)$/, '/asset');return u.href;}catch{return src;}};
  $('img').each((_,el)=>{const src=$(el).attr('src'),data=$(el).attr('data-src');if(src&&data&&((/^https?:/.test(src)&&/^https?:/.test(data))||(src.startsWith('data:')&&data.startsWith('data:')))&&canonical(src)!==canonical(data))throw new BridgeError('RECOVERY_REFUSED','Image src and data-src identify different assets');});
}
export function verifyRecoveryLinkTargets(expectedHtml:string,actualHtml:string) {
  const links=(html:string)=>{const $=load(cleanDraftHtml(html),null,false),result:Array<{start:number;end:number;href:string}>=[];let offset=0;
    const walk=(node:any)=>{if(['head','title','style','script'].includes(node.tagName))return;if(node.type==='text'){offset+=normalizedText(node.data || '').length;return;}const start=offset;for(const child of node.children || [])walk(child);if(node.tagName==='a'&&node.attribs?.href){let href=node.attribs.href;try{const u=new URL(href);u.searchParams.sort();href=u.href;}catch{}result.push({start,end:offset,href});}};
    walk($.root()[0]);return result;};
  const expected=links(expectedHtml),actual=links(actualHtml),same=(a:any,b:any)=>a.start===b.start&&a.end===b.end&&a.href===b.href;
  return actual.every(a=>expected.some(e=>same(e,a)))&&expected.filter(e=>{try{return new URL(e.href).hostname==='mp.weixin.qq.com';}catch{return true;}}).every(e=>actual.some(a=>same(e,a)));
}
export function uploadedVisibleIdentity(html:string) {
  assertImageAddressesConsistent(html);
  const $=load(html,null,false);
  $('img').each((_,el)=>{let src=$(el).attr('data-src') || $(el).attr('src') || '';try{const u=new URL(src);u.hash='';u.searchParams.sort();if(/^(?:mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn)$/.test(u.hostname))u.pathname=u.pathname.replace(/\/(?:0|300|640|1280)$/, '/asset');src=u.href;}catch{}$(el).attr('src',src);});
  return draftVisibleIdentity($.html());
}
// An autosave can catch a file-input data URI and a later placeholder. Recover
// only when the bytes and placeholder positions map to this validated package.
export function preparedAutosaveIdentity(html:string,article:PreparedArticle,sources:string[]) {
  assertImageAddressesConsistent(html);
  const $=load(html,null,false),digests=article.contentImages.map(i=>createHash('sha256').update(fs.readFileSync(i.localPath)).digest('hex'));
  $('img').each((_,el)=>{
    const srcValue=$(el).attr('src') || '',dataValue=$(el).attr('data-src') || '';
    if(srcValue.startsWith('blob:')||dataValue.startsWith('blob:'))throw new BridgeError('RECOVERY_REFUSED','Autosaved blob preview has no byte-bound recovery evidence');
    const src=srcValue.startsWith('data:')?srcValue:dataValue.startsWith('data:')?dataValue:'';
    if(!src)return;
    const match=src.match(/^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/);
    const digest=match?createHash('sha256').update(Buffer.from(match[1]!,'base64')).digest('hex'):'';
    const indices=digests.flatMap((d,i)=>d===digest?[i]:[]);
    if(indices.length!==1)throw new BridgeError('RECOVERY_REFUSED','Autosaved image bytes do not identify one validated upload');
    for(const url of [srcValue,dataValue].filter(v=>/^https?:/.test(v))) {
      const a=uploadedVisibleIdentity($('<img>').attr('src',url).toString()).image_srcs;
      const b=uploadedVisibleIdentity($('<img>').attr('src',sources[indices[0]!] || '').toString()).image_srcs;
      if(stableJson(a)!==stableJson(b))throw new BridgeError('RECOVERY_REFUSED','Autosave preview bytes and asset URL disagree');
    }
    $(el).attr('src',sources[indices[0]!] || '').removeAttr('data-src');
  });
  $('*').contents().filter((_,node)=>node.type==='text' && /WECHATIMGPH_\d+/.test(node.data)).each((_,node)=>{
    if(node.type!=='text')return;
    const text=node.data.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    $(node).replaceWith(text.replace(/WECHATIMGPH_(\d+)/g,(_,n)=>{
      const source=sources[Number(n)-1];if(!source)throw new BridgeError('RECOVERY_REFUSED','Unknown autosave placeholder');
      return $('<img>').attr('src',source).toString();
    }));
  });
  return uploadedVisibleIdentity($.html());
}
// Shared by offline CAS, formatting preparation and editor snapshots. Keep real image attributes intact.
export function cleanDraftHtml(html: string): string {
  // Strip the exact editor widget before HTML parsing repairs its invalid p/section nesting.
  html=html.replace(/<p\b[^>]*>[\s\S]*?<\/p\s*>/gi,(candidate,offset,source)=>{
    if(!/^\s*(?:<!--[\s\S]*?-->\s*)*<blockquote\b/i.test(source.slice(offset+candidate.length)))return candidate;
    const widget=load(candidate+'<blockquote></blockquote>',{xmlMode:true},false);
    return widget.root().children().first().is(EDITOR_BLOCKQUOTE_TIP_SELECTOR) ? '' : candidate;
  });
  const $ = load(html, null, false);
  $('.ProseMirror-separator,.ProseMirror-trailingBreak,.ProseMirror-gapcursor,script,style,head,noscript').remove();
  $('*').each((_, el) => {
    if (!('attribs' in el)) return;
    for (const key of Object.keys(el.attribs)) if (['contenteditable','draggable','spellcheck','nodeleaf','data-pm-slice'].includes(key)) $(el).removeAttr(key);
    const cls=($(el).attr('class') || '').split(/\s+/).filter(c=>c && !/^ProseMirror/.test(c));
    if(cls.length)$(el).attr('class',cls.join(' '));else $(el).removeAttr('class');
  });
  return $.html();
}
export function draftVisibleIdentity(html: string) {
  const $ = load(cleanDraftHtml(html), null, false);
  const image_srcs = $('img').map((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || '';
    try { const u = new URL(src);u.hash='';u.searchParams.sort();return u.href; } catch {return src;}
  }).get();
  const text = normalizedText($.root().text());
  $('img').each((i, el) => { $(el).replaceWith(`\uE000IMAGE:${i}:${JSON.stringify(image_srcs[i])}\uE001`); });
  return { text, image_srcs, sequence: normalizedText($.root().text()) };
}
export function draftImageNodeFingerprint(html: string): string {
  const $ = load(cleanDraftHtml(html), null, false);
  return sha256($('img').toArray().map(el => Object.fromEntries(Object.entries(el.attribs)
    .filter(([key]) => !/^data-imgqrcode/.test(key)))));
}
// Excludes volatile editor URL and loading measurements, while retaining every
// stored HTML/style/link/settings byte and visible/stored title evidence.
export function fullDraftSnapshot(d:Draft) {
  if(d.computedHtml===undefined || d.summary===undefined || d.author===undefined || d.metadata===undefined)
    throw new BridgeError('SNAPSHOT_INCOMPLETE','Full editor snapshot is required');
  return {id:d.id,title:d.title,content:d.content,computedHtml:d.computedHtml,summary:d.summary,author:d.author,metadata:d.metadata,titleEvidence:d.titleEvidence ?? null,figureVisibility:d.figureVisibility ?? null};
}
export const fullDraftFingerprint=(d:Draft)=>sha256(fullDraftSnapshot(d));

// Image ordinal and surrounding full text must agree with the exact package.
export function validateRepairPackage(article:PreparedArticle,draft:Draft,placeholder:string):number {
  if(!/^WECHATIMGPH_[1-9]\d*$/.test(placeholder))throw new BridgeError('INVALID_INPUT','Invalid placeholder');
  if(article.title!==draft.title)throw new BridgeError('REPAIR_REFUSED','Package title differs from draft');
  const index=article.contentImages.findIndex(i=>i.placeholder===placeholder);
  if(index<0 || article.contentImages.some((i,n)=>i.placeholder!==`WECHATIMGPH_${n+1}`))throw new BridgeError('REPAIR_REFUSED','Placeholder is not uniquely bound to package');
  if((draft.content.match(/WECHATIMGPH_\d+/g) || []).length!==1)throw new BridgeError('REPAIR_REFUSED','Placeholder must occur exactly once in the full HTML');
  const sequence=(html:string,pack:boolean)=>{
    const $=load(cleanDraftHtml(html),null,false);let count=0,found=0,result='';
    const walk=(node:any)=>{
      if(['title','head','script','style'].includes(node.tagName))return;
      if(node.type==='text'){
        const parts=(node.data || '').split(/(WECHATIMGPH_\d+)/g);
        for(const part of parts)if(/^WECHATIMGPH_\d+$/.test(part)){
          if(pack || part!==placeholder || found++)throw new BridgeError('REPAIR_REFUSED','Unexpected or duplicate placeholder');
          result+=`\uE000${count++}\uE001`;
        }else result+=part.replace(/\s/g,'');
      }else if(node.tagName==='img'){
        if(pack && node.attribs?.src!==article.contentImages[count]?.placeholder)throw new BridgeError('REPAIR_REFUSED','Package image order differs');
        result+=`\uE000${count++}\uE001`;
      }else for(const child of node.children || [])walk(child);
    };
    walk($.root()[0]);return {result,count,found};
  };
  const expected=sequence(article.html,true),actual=sequence(draft.content,false);
  if(expected.count!==article.contentImages.length || actual.count!==expected.count || actual.found!==1 || expected.result!==actual.result)
    throw new BridgeError('REPAIR_REFUSED','Package text or image position does not match draft');
  const $=load(cleanDraftHtml(draft.content),null,false);let occurrence=0,ordinal=0;
  const locate=(node:any)=>{if(node.type==='text' && (node.data || '').includes(placeholder)){occurrence=ordinal;ordinal++;}else if(node.tagName==='img')ordinal++;else for(const child of node.children || [])locate(child);};
  locate($.root()[0]);
  if(occurrence!==index)throw new BridgeError('REPAIR_REFUSED','Placeholder position differs from package');
  return index;
}
export function assertRepairedSnapshot(before:Draft,after:Draft,placeholder:string,index:number,source:string) {
  assertImageAddressesConsistent(after.content);
  const dimensions=after.imageDimensions?.[index];
  try {const u=new URL(source);if(u.protocol!=='https:' || !/^(mmbiz\.qpic\.cn|mmbiz\.qlogo\.cn)$/.test(u.hostname) || u.pathname.length<=1)throw 0;}catch{throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Uploaded asset is not a WeChat image');}
  if(!dimensions?.loaded || dimensions.src!==source || dimensions.currentSrc!==source || !Number.isSafeInteger(dimensions.width) || !Number.isSafeInteger(dimensions.height) || dimensions.width<=0 || dimensions.height<=0)
    throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Uploaded image is not loaded from the recorded source');
  const restore=(html:string)=>{
    const $=load(cleanDraftHtml(html),null,false),imgs=$('img').toArray();
    if(!imgs[index] || $(imgs[index]!).attr('src')!==source)throw new BridgeError('REPAIR_REFUSED','Uploaded image position/source differs');
    $(imgs[index]!).replaceWith(placeholder);return $.html();
  };
  const normalized=(html:string)=>load(cleanDraftHtml(html),null,false).html();
  const baseline=fullDraftSnapshot(before),current=fullDraftSnapshot(after);
  if(stableJson({...current,content:restore(current.content),computedHtml:restore(current.computedHtml)})===stableJson({...baseline,content:normalized(baseline.content),computedHtml:normalized(baseline.computedHtml)}))return;
  if(stableJson({...current,content:'',computedHtml:''})!==stableJson({...baseline,content:'',computedHtml:''}) ||
     !nativeFigureRepair(before,after,placeholder,index,source))throw new BridgeError('REPAIR_REFUSED','Repair changed protected content, styles, links or settings');
}
// A narrowly observed WeChat upload shape: an emptied placeholder span followed
// by a centered image section, with only the caption's explicit default position
// omitted. No other target subtree or surrounding article change is accepted.
function nativeFigureRepair(before:Draft,after:Draft,placeholder:string,index:number,source:string):boolean {
  const css=(value:string|undefined):Record<string,string>|null=>{
    const result:Record<string,string>={};
    for(const part of (value || '').split(';')){if(!part.trim())continue;const at=part.indexOf(':');if(at<1)return null;
      const key=part.slice(0,at).trim().toLowerCase(),v=part.slice(at+1).trim().toLowerCase().replace(/\s+/g,' ');
      if(!v || key in result || /!\s*important/.test(v))return null;result[key]=v;}
    return result;
  };
  const children=(node:any)=>node.children.filter((n:any)=>!(n.type==='text' && !n.data.trim()));
  const check=(oldHtml:string,newHtml:string,computed:boolean):boolean=>{
    const a=load(cleanDraftHtml(oldHtml),null,false),b=load(cleanDraftHtml(newHtml),null,false);
    const spans=a('figure span').toArray().filter(el=>a(el).text()===placeholder && children(el).length===1 && children(el)[0].type==='text');
    if(spans.length!==1)return false;
    const oldSpan=spans[0]!,oldFigure=a(oldSpan).parent()[0];
    if(!oldFigure || oldFigure.tagName!=='figure')return false;
    const figures=a('figure').toArray(),figureIndex=figures.indexOf(oldFigure),newFigure=b('figure').toArray()[figureIndex];
    if(figureIndex<0 || !newFigure || b('figure').length!==figures.length)return false;
    const visBefore=before.figureVisibility?.[figureIndex],visAfter=after.figureVisibility?.[figureIndex];
    if(!visBefore?.figure || !visBefore.caption || !visBefore.contents || !visAfter?.figure || !visAfter.caption || !visAfter.contents ||
       visBefore.captionStyles?.position!=='static' || visAfter.captionStyles?.position!=='static' ||
       !visBefore.figureStyles?.display || !visAfter.figureStyles?.display || !visBefore.captionStyles?.display || !visAfter.captionStyles?.display ||
       visBefore.captionChildStyles?.length!==1 || visAfter.captionChildStyles?.length!==1 || !visBefore.captionChildStyles[0]?.display || !visAfter.captionChildStyles[0]?.display ||
       stableJson(visBefore.figureStyles)!==stableJson(visAfter.figureStyles) || stableJson(visBefore.captionStyles)!==stableJson(visAfter.captionStyles) || stableJson(visBefore.captionChildStyles)!==stableJson(visAfter.captionChildStyles))return false;
    const oldKids=children(oldFigure),newKids=children(newFigure);
    if(oldKids.length!==2 || oldKids[0]!==oldSpan || oldKids[1].tagName!=='figcaption' || newKids.length!==3 || newKids[0].tagName!=='span' || newKids[1].tagName!=='section' || newKids[2].tagName!=='figcaption' || children(newKids[0]).length!==0)return false;
    const oldCap=oldKids[1],newCap=newKids[2],oldCapKids=children(oldCap),newCapKids=children(newCap);
    if(oldCapKids.length!==1 || newCapKids.length!==1 || oldCapKids[0].tagName!=='span' || newCapKids[0].tagName!=='span')return false;
    const nodes=[oldFigure,oldSpan,oldCap,oldCapKids[0],newFigure,newKids[0],newCap,newCapKids[0],newKids[1]];
    if(nodes.some((el:any)=>Object.keys(el.attribs || {}).some(k=>!['style','leaf'].includes(k))))return false;
    const section=newKids[1],sectionKids=children(section),img=sectionKids[0];
    if(sectionKids.length!==1 || img?.tagName!=='img' || b('img').toArray()[index]!==img)return false;
    const attrs=img.attribs || {},keys=Object.keys(attrs).sort(),allowed=['class','data-aistatus','data-imgfileid','data-s','data-src','data-type','src','type',...(computed?['style']:[])].sort();
    if(stableJson(keys)!==stableJson(allowed) || attrs.src!==source || attrs['data-src']!==source || attrs.type!=='block' || attrs['data-s']!=='300,640' || attrs['data-aistatus']!=='1' || !/^\d+$/.test(attrs['data-imgfileid'] || '') || !/^(png|jpeg|jpg|webp)$/.test(attrs['data-type'] || '') || (attrs.class || '').split(/\s+/).sort().join(' ')!=='js_insertlocalimg rich_pages wxw-img')return false;
    const oldStyle=css(oldCap.attribs.style),newStyle=css(newCap.attribs.style),sectionStyle=css(section.attribs.style),parentStyle=css(newFigure.attribs.style);
    if(!oldStyle || !newStyle || !sectionStyle || !parentStyle)return false;
    if(oldStyle.position && oldStyle.position!=='static' || newStyle.position && newStyle.position!=='static')return false;
    delete oldStyle.position;delete newStyle.position;
    if(stableJson(oldStyle)!==stableJson(newStyle))return false;
    const inherited=['color','font-weight','font-size','line-height','background-color','border-left-width','border-left-color'];
    const sectionExpected:Record<string,string>={'text-align':'center'},imgExpected:Record<string,string>={};
    if(computed)for(const key of inherited){if(!parentStyle[key])return false;sectionExpected[key]=parentStyle[key]!;imgExpected[key]=parentStyle[key]!;}
    if(stableJson(sectionStyle)!==stableJson(sectionExpected) || (computed && stableJson(css(attrs.style))!==stableJson(imgExpected)))return false;
    b(newCap).attr('style',oldCap.attribs.style || '');b(newKids[0]).text(placeholder);b(section).remove();
    return a.html()===b.html();
  };
  return check(before.content,after.content,false) && check(before.computedHtml!,after.computedHtml!,true);
}
// Only newly added dimensions can be ignored, and only with evidence from the
// loaded image in this very snapshot. Existing attributes remain byte-exact.
export function compatibleDraftImageNodes(beforeHtml:string, current:Draft, expectedFingerprint:string): boolean {
  if (draftImageNodeFingerprint(current.content) === expectedFingerprint) return true;
  if (draftImageNodeFingerprint(beforeHtml) !== expectedFingerprint || !current.imageDimensions) return false;
  const old=load(cleanDraftHtml(beforeHtml),null,false)('img').toArray();
  const now=load(cleanDraftHtml(current.content),null,false)('img').toArray();
  if(old.length!==now.length || now.length!==current.imageDimensions.length)return false;
  return now.every((el,i)=>{
    const prior={...old[i]!.attribs}, next={...el.attribs}, evidence=current.imageDimensions![i]!;
    for(const key of Object.keys(prior))if(/^data-imgqrcode/.test(key))delete prior[key];
    for(const key of Object.keys(next))if(/^data-imgqrcode/.test(key))delete next[key];
    for(const key of ['data-w','data-ratio']) {
      if(key in next && !(key in prior)) {
        if(!next.src)return false;
        let source=''; try {source=new URL(next.src,current.url).href;} catch {return false;}
        if(!evidence.loaded || !Number.isInteger(evidence.width) || !Number.isInteger(evidence.height) || evidence.width<=0 || evidence.height<=0 ||
           evidence.src!==next.src || !source || evidence.currentSrc!==source || !/^(?:\d+\.?\d*|\.\d+)$/.test(next[key]!))return false;
        const value=Number(next[key]), expected=key==='data-w'?evidence.width:evidence.height/evidence.width;
        if(!Number.isFinite(value) || Math.abs(value-expected)>1e-6)return false;
        delete next[key];
      }
    }
    return stableJson(prior)===stableJson(next);
  });
}
export interface StyleCheck { kind:'text'|'heading'|'quote'; start:number; end:number; text:string; styles:Record<string,string>; anchorHref?:string; plainLinkColor?:string }
function canonicalColor(value: string): string {
  const v=value.trim().toLowerCase();
  if(v==='transparent' || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(v))return 'transparent';
  if(/^#[\da-f]{3}$/.test(v))return '#'+[...v.slice(1)].map(c=>c+c).join('');
  const rgb=v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*1)?\s*\)$/);
  if(rgb)return '#'+rgb.slice(1).map(n=>Number(n).toString(16).padStart(2,'0')).join('');
  return ({red:'#ff0000',blue:'#0000ff',black:'#000000',white:'#ffffff'} as Record<string,string>)[v] || v;
}
// Expand shorthands as they occur. Grouping them after longhands reverses the inline CSS cascade.
function declarations(style:string): Record<string,string> {
  const result:Record<string,string>={}, priorities:Record<string,boolean>={};
  const assign=(key:string,value:string,important:boolean)=>{
    if(priorities[key] && !important)return;
    result[key]=value;priorities[key]=important;
  };
  const colorToken=(value:string)=>value.match(/#[\da-f]{3,8}\b|rgba?\([^)]*\)|\b(?:transparent|currentcolor|black|white|red|blue)\b/g)?.at(-1);
  for(const declaration of style.replace(/\/\*[\s\S]*?\*\//g,'').split(';')) {
    const colon=declaration.indexOf(':');if(colon<0)continue;
    const key=declaration.slice(0,colon).trim().toLowerCase();
    const raw=declaration.slice(colon+1).trim().toLowerCase(),important=/!\s*important\s*$/.test(raw);
    const value=raw.replace(/!\s*important\s*$/,'').trim();if(!value)continue;
    if(key==='background')assign('background-color',colorToken(value) || 'transparent',important);
    else if(key==='border'||/^border-(top|right|bottom|left)$/.test(key)) {
      const width=value.match(/(?:^|\s)([\d.]+px|0|thin|medium|thick)(?=\s|$)/)?.[1] || 'medium';
      const borderStyle=value.match(/\b(none|hidden|solid|dashed|dotted|double|groove|ridge|inset|outset)\b/)?.[1] || 'none';
      for(const side of key==='border'?['top','right','bottom','left']:[key.slice(7)]) {
        assign(`border-${side}-width`,width,important);assign(`border-${side}-color`,colorToken(value) || 'currentcolor',important);
        assign(`border-${side}-style`,borderStyle,important);
      }
    } else if(key==='border-color'||key==='border-width'||key==='border-style') {
      const values=value.match(/rgba?\([^)]*\)|[^\s]+/g) || [];
      for(const [index,side] of ['top','right','bottom','left'].entries())
        assign(`border-${side}-${key.slice(7)}`,values[index] || values[index===3?1:0] || values[0]!,important);
    } else assign(key,value,important);
  }
  return result;
}
const canonicalPx=(value:string)=>/^[\d.]+px$/.test(value) ? `${Number(parseFloat(value).toFixed(4))}px` : value==='0'?'0px':value;
export function draftStyleSummary(html: string): StyleCheck[] {
  const $=load(cleanDraftHtml(html),null,false),checks:StyleCheck[]=[];let offset=0;
  const walk=(node:any,inherited:Record<string,string>,anchorHref?:string,plainLinkColor?:string)=>{
    if(node.type==='text') {
      const text=normalizedText(node.data || '');if(!text)return;
      const styles=Object.fromEntries(Object.entries(inherited).filter(([k])=>['color','font-weight','font-size','line-height','background-color'].includes(k)));
      const last=checks[checks.length-1];
      if(last?.kind==='text'&&last.end===offset&&stableJson(last.styles)===stableJson(styles)&&last.anchorHref===anchorHref&&last.plainLinkColor===plainLinkColor){last.text+=text;last.end+=text.length;}
      else checks.push({kind:'text',start:offset,end:offset+text.length,text,styles,...(anchorHref?{anchorHref}:{}),...(plainLinkColor?{plainLinkColor}:{})});offset+=text.length;return;
    }
    const tag=node.tagName || '',local=declarations(node.attribs?.style || ''),effective={...inherited};
    if(tag==='a' && node.attribs?.href) {
      anchorHref=node.attribs.href;plainLinkColor=undefined;
      try {const u=new URL(anchorHref!);if(/^https?:$/.test(u.protocol)&&u.hostname!=='mp.weixin.qq.com'&&inherited.color)plainLinkColor=canonicalColor(inherited.color);}catch{}
    }
    for(const key of ['color','font-weight','font-size','line-height'])if(local[key] && local[key]!=='inherit')effective[key]=local[key]!;
    if(/^(strong|b)$/.test(tag)&&!local['font-weight'])effective['font-weight']='700';
    effective['font-weight']=({bold:'700',normal:'400',bolder:'700'} as Record<string,string>)[effective['font-weight']!] || effective['font-weight'] || '400';
    if(effective['font-size'])effective['font-size']=canonicalPx(effective['font-size']);
    if(effective.color)effective.color=canonicalColor(effective.color);
    if(local['background-color']&&canonicalColor(local['background-color'])!=='transparent')effective['background-color']=canonicalColor(local['background-color']);
    const line=effective['line-height'],size=parseFloat(effective['font-size'] || '');
    if(line?.endsWith('px')&&size>0)effective['line-height']=String(Number((parseFloat(line)/size).toFixed(4)));
    else if(line && /^[\d.]+%?$/.test(line))effective['line-height']=String(Number((parseFloat(line)/(line.endsWith('%')?100:1)).toFixed(4)));
    const start=offset;
    for(const child of node.children || [])walk(child,effective,anchorHref,plainLinkColor);
    if(offset===start)return;
    const text=normalizedText($(node).text());
    if(/^h[1-6]$/.test(tag))checks.push({kind:'heading',start,end:offset,text,styles:{level:tag,...Object.fromEntries(['color','font-size','font-weight'].filter(k=>effective[k]).map(k=>[k,effective[k]!]))}});
    if(tag==='blockquote'||/(?:^|\s)multiquote-\d/.test(node.attribs?.class || '')) {
      const styles:Record<string,string>={};
      for(const key of ['background-color','border-left-color','border-left-width'])if(local[key]) {
        const value=local[key]==='currentcolor'?effective.color || 'currentcolor':local[key]!;
        styles[key]=key.endsWith('color')?canonicalColor(value):canonicalPx(({thin:'1px',medium:'3px',thick:'5px'} as Record<string,string>)[value] || value);
      }
      if(/^(none|hidden)$/.test(local['border-left-style'] || ''))styles['border-left-width']='0px';
      checks.push({kind:'quote',start,end:offset,text,styles});
    }
  };
  walk($.root()[0],{});
  return checks;
}
export const draftStyleFingerprint=(html:string)=>sha256(draftStyleSummary(html));
export function withExternalLinkFallbacks(checks:StyleCheck[],sourceHtml:string) {
  const links=draftStyleSummary(sourceHtml).filter(c=>c.anchorHref&&c.plainLinkColor);
  return checks.map(c=>{
    const source=links.find(s=>s.kind===c.kind&&s.start===c.start&&s.end===c.end&&s.text===c.text&&s.styles.color===c.styles.color);
    return source?{...c,anchorHref:source.anchorHref,plainLinkColor:source.plainLinkColor}:c;
  });
}
// Expected styles are requirements. Additional runtime wrappers/computed defaults are harmless.
export function verifyDraftStyles(expected: StyleCheck[], actual: StyleCheck[]) {
  const matches=(required:Record<string,string>,observed:Record<string,string>)=>Object.entries(required).every(([key,value])=>{
    if(value===observed[key])return true;
    // Zoom/DPI snaps a visible border to device pixels (e.g. 3 CSS px -> 2.4px at 125%).
    // Never accept a missing/zero border, and keep font sizes/colors exact.
    if(key==='border-left-width' && /^\d+(?:\.\d+)?px$/.test(value) && /^\d+(?:\.\d+)?px$/.test(observed[key] || '')) {
      const expectedWidth=parseFloat(value),actualWidth=parseFloat(observed[key]!);
      return expectedWidth>0 && actualWidth>0 && Math.abs(expectedWidth-actualWidth)<1;
    }
    // Chromium serializes computed px line heights with finite precision (then we divide by font size).
    return key==='line-height' && /^\d+(?:\.\d+)?$/.test(value) && /^\d+(?:\.\d+)?$/.test(observed[key] || '') &&
      Math.abs(Number(value)-Number(observed[key]))<=0.000100001;
  });
  const missing=expected.filter(e=>{
    const candidates=actual.filter(a=>a.kind===e.kind&&a.start>=e.start&&a.end<=e.end);
    if(e.kind!=='text')return !candidates.some(a=>a.start===e.start&&a.end===e.end&&matches(e.styles,a.styles));
    let cursor=e.start;
    for(const a of actual.filter(a=>a.kind==='text'&&a.end>e.start&&a.start<e.end).sort((a,b)=>a.start-b.start)) {
      const linkDowngrade=e.anchorHref&&e.plainLinkColor&&!a.anchorHref&&matches({...e.styles,color:e.plainLinkColor},a.styles);
      if(a.start>cursor||(!matches(e.styles,a.styles)&&!linkDowngrade))return true;
      cursor=Math.max(cursor,a.end);
    }
    return cursor<e.end;
  });
  return {ok:missing.length===0,missing};
}
export function prepareDraftUpdate(article: PreparedArticle, current: Draft, updateMode: UpdateMode = 'formatting'): DraftUpdate {
  if(!['formatting','content'].includes(updateMode))throw new BridgeError('INVALID_INPUT','Unknown update mode');
  if(updateMode==='content') {
    const $=load(cleanDraftHtml(article.html)),images=$('img').toArray();
    if(images.length!==article.contentImages.length || images.some((el,i)=>$(el).attr('src')!==article.contentImages[i]!.placeholder))throw new BridgeError('INVALID_INPUT','Content image placeholders differ from validated upload order');
    return {draftId:current.id,expectedContentHash:draftContentFingerprint(current),html:$('body').html() || '',updateMode,title:article.title,article};
  }
  if (article.title !== current.title) throw new BridgeError('CONTENT_CHANGED', 'Formatting update cannot change the title');
  const $ = load(cleanDraftHtml(article.html)); const old = load(cleanDraftHtml(current.content), null, false);
  const originalImages = old('img').toArray();
  if ($('img').length !== originalImages.length) throw new BridgeError('CONTENT_CHANGED', 'Image count changed');
  $('img').each((i, el) => { $(el).replaceWith(old.html(originalImages[i]!)); });
  const html = $('body').html() || '';
  if (stableJson(draftVisibleIdentity(html)) !== stableJson(draftVisibleIdentity(current.content)))
    throw new BridgeError('CONTENT_CHANGED', 'Formatting update must preserve text, image URLs and their order');
  return { draftId: current.id, expectedContentHash: draftContentFingerprint(current), html };
}
export const metricNames = ['readers', 'reads', 'likes', 'article_follows', 'account_follows', 'impressions', 'completion_rate', 'traffic_sources','shares','recommendations','comments','highlights'] as const;

// Public-page fallback only. Backend list/CSV are attempted first. No hypothetical data-* attributes.
export function readVisibleArticle(articleId?: string) {
  const visible = (el: Element) => !!(el as HTMLElement).getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  const content = document.querySelector('#js_image_desc') || document.querySelector('#js_content');
  const title = document.querySelector('#activity-name, h1.rich_media_title')?.textContent?.trim();
  const rows: any[] = [];
  for (const [label, selector] of [['reads', '#readNum, #js_read_num'], ['likes', '#js_like_num']] as const) {
    const el = document.querySelector(selector);
    if (articleId && el && visible(el) && !rows.some(r => r.label === label)) rows.push({ label, value: el.textContent?.trim() || null,
      article_id: articleId, scope: 'article', window: 'visible_at_retrieval', source: 'visible_dom:' + location.origin + location.pathname });
  }
  return { title, content: content?.textContent?.trim() || '', html:content?.innerHTML || '', images:Array.from(document.querySelectorAll('#img_list img, #js_content img')).filter(i=>!i.classList.contains('ProseMirror-separator')).map(i=>i.getAttribute('data-src') || i.getAttribute('src') || ''), metrics: rows };
}

export function compatibleRecord(raw: any, now = new Date().toISOString()) {
  const metrics: Record<string, unknown> = Object.fromEntries(metricNames.map(k => [k, null]));
  const article = raw?.article;
  const published = article?.published_at && Date.parse(article.published_at);
  const valid = raw?.latest_confirmed === true && typeof article?.id === 'string' && !!article.id && typeof article?.title === 'string' && !!article.title.trim()
    && typeof article?.url === 'string' && /^https:\/\/mp\.weixin\.qq\.com\//.test(article.url)
    && typeof article?.content === 'string' && !!article.content.trim() && Number.isFinite(published);
  if (valid) {
    for (const key of metricNames) {
      const candidates = (raw.metrics || []).filter((m: any) => m.label === key && m.window && m.source &&
        (key === 'account_follows' ? m.scope === 'account' : m.scope === 'article' && m.article_id === article.id));
      if (candidates.length !== 1) continue; // ambiguity never becomes a fabricated metric
      const m = candidates[0];
      const unit=(sixMetricUnits as Record<string,string>)[key];if(unit && m.unit && m.unit!==unit)continue;
      const n = typeof m.value === 'number' ? m.value : typeof m.value === 'string' && /^\d+(?:\.\d+)?$/.test(m.value) ? Number(m.value) : NaN;
      if (key === 'traffic_sources') {
        if (m.value && typeof m.value === 'object' && !Array.isArray(m.value) && Object.values(m.value).every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)) metrics[key] = { value: m.value, scope: m.scope, window: m.window, source: m.source };
      } else if (Number.isFinite(n) && n >= 0 && (!unit || Number.isSafeInteger(n))) metrics[key] = { value: n, scope: m.scope, window: m.window, source: m.source, unit:m.unit || (key==='comments'?'条': ['readers','likes','shares','recommendations','highlights'].includes(key)?'人':key==='reads'?'次':undefined),retrieved_at:m.retrieved_at || now };
    }
  }
  return { article: valid ? { id: article.id, title: article.title, url: article.url, published_at: article.published_at, content_type: 'text', content: article.content, html:article.html || null, images:article.images || [] } : null,
    metrics, retrieved_at: now, analytics_errors: raw?.analytics_errors || [], status: valid ? 'ok' : 'unavailable', missing_metrics: metricNames.filter(k => metrics[k] === null) };
}

function draftItems(data: any): any[] {
  if (data?.base_resp?.ret !== 0) throw new BridgeError('DRAFTS_UNAVAILABLE', 'Draft response failed');
  const items = data.app_msg_list ?? data.app_msg_info?.item;
  if (!Array.isArray(items)) throw new BridgeError('DRAFTS_UNAVAILABLE', 'Draft response schema unsupported');
  return items;
}
export function draftRecords(data: any): Draft[] {
  const rows: Draft[] = [];
  for (const item of draftItems(data)) {
    const id = String(item.app_id ?? item.appmsgid ?? '');
    if (!id || id === '0') continue;
    for (const a of Array.isArray(item.multi_item) ? item.multi_item : [item]) {
      // Article-level non-body settings (including cover/crop/original/source flags) are part of CAS.
      // URLs/IDs and timestamps are response bookkeeping, not editable article metadata.
      const metadata = Object.fromEntries(Object.entries(a).filter(([key]) => !['title','content','digest','summary','author','link','url','app_id','appmsgid','aid','itemidx','create_time','update_time','checking','mediaapi_publish_status'].includes(key)));
      rows.push({ id, title: a.title || '', url: a.link || '', content: a.content || '', summary: a.digest ?? a.summary ?? '', author: a.author || '', metadata });
    }
  }
  return rows;
}

export class BrowserDriver implements Driver {
  readonly simulated = false;
  accountName: string | null = null;
  private session?: ChromeSession;
  private end: number;
  private deadline: Deadline;
  private diagnostics: Diagnostics;
  private config?: ConnectionConfig;
  constructor(private stateDir: string, private timeout: number, readonly expectedAccountName = '', settings: {deadlineMs?:number;connectionConfig?:string;diagnostics?:Diagnostics} = {}) { this.end = Math.min(settings.deadlineMs ?? Infinity, Date.now()+timeout);this.deadline=new Deadline(this.end);this.diagnostics=settings.diagnostics || new Diagnostics();this.config=loadConnectionConfig(stateDir,settings.connectionConfig); }
  remaining() {
    return this.deadline.remaining();
  }
  async check() { await this.connect(); }
  private async assertAccount(session: ChromeSession) {
    const name = await this.eval<unknown>(`window.wx?.commonData?.data?.nick_name ?? null`, session);
    this.accountName = typeof name === 'string' && name.trim() ? name.trim() : null;
    if (!this.accountName) throw new BridgeError('ACCOUNT_UNCONFIRMED', 'Cannot confirm the logged-in account nickname');
    if (this.accountName !== this.expectedAccountName) throw new BridgeError('ACCOUNT_MISMATCH', `Expected account ${this.expectedAccountName}; actual account ${this.accountName}`);
  }
  private async connect(): Promise<ChromeSession> {
    if (this.session) { this.remaining(); await this.assertAccount(this.session); return this.session; }
    const cdp=await openConnection(this.config!,this.stateDir,this.deadline,this.diagnostics);
    try {
      this.session=await this.diagnostics.stage('find_wechat_page',async()=>{
        const targets=await cdp.send<any>('Target.getTargets');
        if(!targets.targetInfos.some((t:any)=>t.type==='page' && (()=>{try{return new URL(t.url).hostname==='mp.weixin.qq.com';}catch{return false;}})())) throw new BridgeError('WECHAT_PAGE_NOT_FOUND','No WeChat public-account page in the selected session');
        const pages=targets.targetInfos.filter((t:any)=>{try{return t.type==='page' && new URL(t.url).hostname==='mp.weixin.qq.com';}catch{return false;}});
        const selected=pages.find((t:any)=>new URL(t.url).pathname==='/cgi-bin/home') || pages.find((t:any)=>!new URL(t.url).searchParams.has('appmsgid')) || pages[0];
        const {sessionId}=await cdp.send<any>('Target.attachToTarget',{targetId:selected.targetId,flatten:true});
        await cdp.send('Runtime.enable',{}, {sessionId});return {cdp,sessionId,targetId:selected.targetId};
      });
      await this.diagnostics.stage('check_login',async()=>{
        const auth=await this.eval<any>(`({url:location.href,qr:!!document.querySelector('.login__type__container__scan,.login_img,.qrcode'),captcha:!!document.querySelector('input[name="verifycode"],#verify_code,.verifycode')})`);
        if(auth.captcha)throw new BridgeError('CAPTCHA_REQUIRED','Complete verification manually in the configured browser');
        const u=new URL(auth.url);
        if(u.hostname!=='mp.weixin.qq.com' || !u.pathname.startsWith('/cgi-bin/') || !u.searchParams.get('token'))throw new BridgeError('LOGIN_REQUIRED','Scan the QR code in the dedicated browser, then run check again with the same connection config');
      });
      await this.diagnostics.stage('verify_nickname',()=>this.assertAccount(this.session!));
      return this.session;
    }catch(error){cdp.close();this.session=undefined;throw error;}
  }
  async eval<T>(expression: string, session = this.session!): Promise<T> {
    const r = await session.cdp.send<any>('Runtime.evaluate', { expression: `(() => { if (Date.now() >= ${this.end}) throw new Error('Deadline exceeded'); return (${expression}); })()`, returnByValue: true, awaitPromise: true }, { sessionId: session.sessionId });
    if (r.exceptionDetails) throw new BridgeError('DOM_ERROR', 'Browser evaluation failed');
    return r.result.value;
  }
  private async activate(page: ChromeSession) {
    await page.cdp.send('Page.setWebLifecycleState', {state:'active'}, {sessionId:page.sessionId});
    await page.cdp.send('Page.bringToFront', {}, {sessionId:page.sessionId});
  }
  private async readApi(endpoint: string, format: "json" | "text" = "json") {
    const session = await this.connect();
    // A frozen background home page can stall both fetch and AbortSignal timers.
    // Wake the dedicated backend page before issuing an asynchronous API read.
    await this.activate(session);
    const ms = this.remaining();
    return this.eval<any>(`(async () => {
      const token = new URL(location.href).searchParams.get('token');
      if (!token) throw new Error('Login required');
      const u = new URL(${JSON.stringify(endpoint)}, 'https://mp.weixin.qq.com');
      u.searchParams.set('token', token); u.searchParams.set('lang', 'zh_CN');
      if (${JSON.stringify(format)} === 'json') { u.searchParams.set('f', 'json'); u.searchParams.set('ajax', '1'); }
      const r = await fetch(u.href, { credentials: 'include', signal: AbortSignal.timeout(${ms}) });
      if (!r.ok) throw new Error('Read failed');
      if (${JSON.stringify(format)} === 'json') return await r.json();
      const bytes = await r.arrayBuffer();
      try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
    })()`, session);
  }
  async drafts(title?: string): Promise<Draft[]> {
    const all: Draft[] = [];
    for (let begin = 0; begin < 500; begin += 20) {
      const data = await this.readApi(`/cgi-bin/appmsg?action=list_ex&begin=${begin}&count=20&type=77`);
      const rows = draftRecords(data);
      all.push(...rows);
      if (draftItems(data).length < 20) {
        if (title) for (const row of all.filter(d => d.title === title && !d.content)) row.content = await this.readDraftBody(row.id, title);
        return all;
      }
    }
    throw new BridgeError('DRAFTS_UNAVAILABLE', 'Draft scan limit reached; cannot exclude duplicates');
  }
  private async readDraftBody(id: string, title: string): Promise<string> {
    const s = await this.connect();
    const current = new URL(await this.eval<string>('location.href'));
    const u = new URL('/cgi-bin/appmsg', current.origin);
    for (const [key, value] of Object.entries({ t: 'media/appmsg_edit', action: 'edit', isNew: '0', type: '77', appmsgid: id, token: current.searchParams.get('token')!, lang: 'zh_CN' })) u.searchParams.set(key, value);
    const { targetId } = await s.cdp.send<any>('Target.createTarget', { url: u.href });
    try {
      const { sessionId } = await s.cdp.send<any>('Target.attachToTarget', { targetId, flatten: true });
      const page = { cdp: s.cdp, sessionId, targetId };
      const domDeadline = Math.min(this.end, Date.now() + 10000);
      while (true) {
        const data = await this.eval<any>(`(() => {const body=document.querySelector('.rich_media_content .ProseMirror')?.cloneNode(true);body?.querySelectorAll(${JSON.stringify(EDITOR_BLOCKQUOTE_TIP_SELECTOR)}).forEach(el=>el.remove());return {title:document.querySelector('#title')?.value,body:body?.innerHTML};})()`, page);
        if (data.title === title && data.body) return cleanDraftHtml(data.body);
        if (Date.now() >= domDeadline) throw new BridgeError('DRAFTS_UNAVAILABLE', 'Draft body unavailable');
        await sleep(Math.min(500, this.remaining()));
      }
    } finally { await s.cdp.send('Target.closeTarget', { targetId }).catch(() => {}); }
  }
  private async withDraftEditor<T>(id: string, work: (page: ChromeSession) => Promise<T>): Promise<T> {
    if (!/^[A-Za-z0-9_-]+$/.test(id) || id === '0') throw new BridgeError('INVALID_INPUT', 'Invalid draft ID');
    const s = await this.connect();
    const u = new URL('/cgi-bin/appmsg', await this.eval<string>('location.href', s));
    const token = new URL(await this.eval<string>('location.href', s)).searchParams.get('token');
    if (!token) throw new BridgeError('LOGIN_REQUIRED', 'No backend login');
    for (const [key, value] of Object.entries({ t:'media/appmsg_edit',action:'edit',isNew:'0',type:'77',appmsgid:id,token,lang:'zh_CN' })) u.searchParams.set(key, value);
    const { targetId } = await s.cdp.send<any>('Target.createTarget', { url: u.href });
    try {
      const { sessionId } = await s.cdp.send<any>('Target.attachToTarget', { targetId, flatten: true });
      const page = { cdp:s.cdp,sessionId,targetId };
      await this.activate(page);
      const deadline = Math.min(this.end, Date.now() + 30000);
      while (!await this.eval<boolean>(`!!document.querySelector('#title, .title-editor__input .ProseMirror') && !!document.querySelector('.rich_media_content .ProseMirror') && !!document.querySelector('#js_description') && !!document.querySelector('#author')`, page)) {
        if (Date.now() >= deadline) throw new BridgeError('DRAFTS_UNAVAILABLE', 'Target draft editor unavailable');
        await sleep(Math.min(200, this.remaining()));
      }
      await this.assertAccount(page);
      return await work(page);
    } finally { await s.cdp.send('Target.closeTarget', { targetId }).catch(() => {}); }
  }
  async readDraft(id: string): Promise<Draft> {
    const matches = (await this.drafts()).filter(d => d.id === id);
    if (matches.length !== 1) throw new BridgeError('DRAFT_NOT_UNIQUE', 'Update requires one existing single-article draft at the target ID');
    return await this.withDraftEditor(id, async page => {
      const snapshot = await readDraftEditorSnapshot(page, id);
      const imageCount=draftVisibleIdentity(snapshot.content).image_srcs.length;
      if(imageCount && !/WECHATIMGPH_\d+|(?:src|data-src)=["'](?:data:|blob:)/.test(snapshot.content)) {
        await verifyLoadedDraftImages(page,imageCount,Math.min(30000,this.remaining()));
      }
      const loaded=await readDraftEditorSnapshot(page,id);
      return {...loaded,titleEvidence:{...loaded.titleEvidence,stored_title:matches[0]!.title},metadata:{server:matches[0]!.metadata || {},editor:loaded.metadata}};
    });
  }
  async update(change: DraftUpdate, beforeSave: () => Promise<void>, afterUpload?: (evidence: UpdateEvidence)=>Promise<void>, materialUploaded?:(asset:BoundMaterialAsset)=>Promise<void>) {
    const original = await this.readDraft(change.draftId);
    if (draftContentFingerprint(original) !== change.expectedContentHash) throw new BridgeError('CONTENT_CONFLICT', 'Target draft changed before update');
    return await this.withDraftEditor(change.draftId, async page => {
      const snapshot = async (): Promise<Draft> => {
        await this.assertAccount(page);
        const d = await readDraftEditorSnapshot(page, change.draftId);
        return {...d,metadata:{server:original.metadata?.server || {},editor:d.metadata}};
      };
      const before = await snapshot();
      if (draftContentFingerprint(before) !== change.expectedContentHash) throw new BridgeError('CONTENT_CONFLICT', 'Editor differs from original draft');
      const contentMode=change.updateMode==='content',title=contentMode ? change.title! : before.title;
      if (!contentMode && stableJson(draftVisibleIdentity(before.content)) !== stableJson(draftVisibleIdentity(change.html))) throw new BridgeError('CONTENT_CHANGED', 'Update is not formatting only');
      let sources:string[]=[];
      if(contentMode && !change.uploadedSources) {
        if(!change.article)throw new BridgeError('INVALID_INPUT','Content update lacks validated article');
        sources=await uploadMaterialImages(page,change.article.contentImages,this.end,materialUploaded,change.materialAssets);
        // Library uploads must not have touched this body; recheck user edits
        // before the first title/body mutation.
        const fresh=await this.readDraft(change.draftId);
        if(draftContentFingerprint(fresh)!==change.expectedContentHash || !verifyRecoveryLinkTargets(before.content,fresh.content))throw new BridgeError('CONTENT_CONFLICT','Target draft changed during material upload');
        await this.activate(page);
      }
      await fillVisibleTitle(page,title);
      if(contentMode) {
        sources=change.uploadedSources || sources;
        await replaceDraftBody(page,uploadedDraftHtml(change,sources));
        await verifyLoadedDraftImages(page,sources.length,Math.min(30000,this.remaining()));
        await fillDraftSummary(page,change.preservedSummary ?? before.summary ?? '');
      } else await replaceDraftBody(page, change.html);
      const expectedHtml=contentMode ? uploadedDraftHtml(change,sources) : change.html;
      const uploadedSnapshot=await snapshot();
      await afterUpload?.({draft:uploadedSnapshot,uploadedSources:sources});
      return await saveDraftUpdateVerified(page, change.draftId, async () => {
        // Fresh server/editor read before clicking catches concurrent changes since initial CAS.
        const server=await this.readDraft(change.draftId);
        const baselineMatches=draftContentFingerprint(server)===change.expectedContentHash && verifyRecoveryLinkTargets(before.content,server.content) &&
          stableJson(uploadedVisibleIdentity(server.content))===stableJson(uploadedVisibleIdentity(before.content));
        const ownAutosave=contentMode && server.title.trim()===title && draftSettingsFingerprint(server)===draftSettingsFingerprint(uploadedSnapshot) &&
          verifyRecoveryLinkTargets(uploadedSnapshot.content,server.content) &&
          stableJson(uploadedVisibleIdentity(server.content))===stableJson(uploadedVisibleIdentity(uploadedSnapshot.content));
        if (!baselineMatches && !ownAutosave) throw new BridgeError('CONTENT_CONFLICT', 'Server draft changed before save');
        await this.activate(page); // the nested baseline read foregrounded another tab
        const final = await snapshot();
        await verifyVisibleTitle(page,title);
        const protectedBefore=change.preservedSummary===undefined?before:{...before,summary:change.preservedSummary};
        if ((contentMode ? draftSettingsFingerprint(final) : draftMetadataFingerprint(final)) !== (contentMode ? draftSettingsFingerprint(protectedBefore) : draftMetadataFingerprint(before))) throw new BridgeError('METADATA_CHANGED','Editor changed non-body metadata');
        if (!contentMode && !compatibleDraftImageNodes(before.content,final,draftImageNodeFingerprint(before.content))) throw new BridgeError('CONTENT_CHANGED','Editor changed original image attributes');
        if (stableJson(draftVisibleIdentity(final.content)) !== stableJson(draftVisibleIdentity(expectedHtml))) throw new BridgeError('CONTENT_CHANGED','Editor changed requested text/image order');
        const styleCheck=verifyDraftStyles(draftStyleSummary(change.html),draftStyleSummary(final.computedHtml || final.content));
        if(!styleCheck.ok)throw new BridgeError('STYLE_MISMATCH','Editor lost requested styles: '+JSON.stringify(styleCheck.missing.slice(0,2)));
        await beforeSave();
      }, this.remaining(), this.end);
    });
  }
  async repairImage(_change:RepairChange, _afterUpload:(draft:Draft,source:string)=>Promise<void>, _beforeSave:()=>Promise<void>):Promise<{draft_id:string;url:string}> {
    throw new BridgeError('LIVE_REPAIR_DISABLED','Live repair lacks atomic server-side concurrency and image byte provenance guarantees');
  }
  async latest(articleUrl?: string) {
    const rawPublished=await this.readApi('/cgi-bin/appmsgpublish?sub=list&begin=0&count=10','text');
    let articles: ReturnType<typeof publishedArticles>;
    if(articleUrl){
      let match=bindPublishedArticle(rawPublished,articleUrl);
      for(let begin=10;!match && begin<500;begin+=10){const raw=await this.readApi(`/cgi-bin/appmsgpublish?sub=list&begin=${begin}&count=10`,'text');const inventory=publishedArticleInventory(raw);match=bindPublishedArticle(raw,articleUrl);if(!inventory.articles.length && !inventory.unresolved.length)break;}
      if(!match)throw new BridgeError('ARTICLE_IDENTITY_UNCONFIRMED','Stored URL lacks a confirmed published identity/time; preserve prior review');articles=[match];
    }else try {articles=publishedArticles(rawPublished);}catch(error){
      const inventory=publishedArticleInventory(rawPublished);
      const home=await this.eval<any>(`Array.from(document.querySelectorAll('a.weui-desktop-mass-appmsg__title[href]')).map(a=>({url:a.href,title:a.querySelector('span')?.textContent?.trim()}))`);
      const selected=home[0];const confirmed=selected && inventory.articles.find(a=>articleKey(a.url)===articleKey(selected.url) && a.title===selected.title);
      if(!confirmed)throw error;
      articles=[confirmed,...inventory.articles.filter(a=>a.id!==confirmed.id)];
    }
    if (!articles.length) throw new BridgeError('PUBLISHED_UNAVAILABLE', 'No published article found');
    const article = articleUrl ? articles.find(a => {const canonical=(value:string)=>{const u=new URL(value);return [u.origin,u.pathname,u.searchParams.get('__biz'),u.searchParams.get('mid'),u.searchParams.get('idx')].join('|');};return canonical(a.url)===canonical(articleUrl);}) : articles[0];
    if(!article)throw new BridgeError('ARTICLE_IDENTITY_UNCONFIRMED','Stored URL is not in the confirmed published list; preserve existing evidence');
    const backendMetrics = [...article.metrics];
    try{
      const cards=parseBackendPublishedCards(await this.eval<string>(`document.body.innerHTML`));
      const matched=cards.filter(c=>articleKey(c.url)===articleKey(article.url));
      if(matched.length===1)for(const m of matched[0]!.metrics){const index=backendMetrics.findIndex(x=>x.label===m.label);if(index>=0)backendMetrics.splice(index,1);backendMetrics.push({...m,article_id:article.id});}
    }catch{}

    const analyticsErrors: string[] = [];
    const end = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const start = article.published_at.slice(0, 10);
    try {
      const csv = await this.readApi(`/misc/appmsganalysis?action=report&begin_date=${start}&end_date=${end}&type=daily&download=1&source=99999999`, 'text');
      if (/^\s*</.test(csv)) throw new Error('Export returned HTML/login page');
      const exported = csvMetrics(csv, article, { start, end });
      for (const m of exported) {
        const index = backendMetrics.findIndex(x => x.label === m.label);
        if (index >= 0) backendMetrics.splice(index, 1);
        backendMetrics.push(m);
      }
      if (!exported.length) analyticsErrors.push('CSV unavailable or no unique URL-bound row with supported fields');
    } catch { analyticsErrors.push('Backend CSV export unavailable; permissions/schema may differ'); }

    const u = new URL(article.url);
    if (u.protocol !== 'https:' || u.hostname !== 'mp.weixin.qq.com') throw new BridgeError('ARTICLE_UNAVAILABLE', 'Unexpected article URL');
    const s = await this.connect();
    const { targetId } = await s.cdp.send<any>('Target.createTarget', { url: article.url });
    try {
      const { sessionId } = await s.cdp.send<any>('Target.attachToTarget', { targetId, flatten: true });
      const page = { cdp: s.cdp, sessionId, targetId };
      const domDeadline = Math.min(this.end, Date.now() + 10000);
      while (true) {
        const data = await this.eval<any>(`(${readVisibleArticle.toString()})(${JSON.stringify(article.id)})`, page);
        if (data.content && data.title === article.title) return { latest_confirmed: true, article: { ...article, content: data.content,html:data.html,images:article.images?.length?article.images:data.images }, metrics: [...backendMetrics, ...data.metrics.filter((m: any) => !backendMetrics.some(x => x.label === m.label))], analytics_errors: analyticsErrors };
        if (Date.now() >= domDeadline) throw new BridgeError('ARTICLE_UNAVAILABLE', 'Published content or identity unavailable');
        await sleep(Math.min(500, this.remaining()));
      }
    } finally { await s.cdp.send('Target.closeTarget', { targetId }).catch(() => {}); }
  }
  async save(article: PreparedArticle, beforeSave: (session?: ChromeSession) => Promise<void>, uploaded: (index: number) => void) {
    let session = await this.connect();
    const url = await this.eval<string>('location.href');
    if (!new URL(url).pathname.endsWith('/home')) {
      const u = new URL(url); u.pathname = '/cgi-bin/home'; u.searchParams.set('t', 'home/index');
      await session.cdp.send('Page.navigate', { url: u.href }, { sessionId: session.sessionId });
    }
    return await this.diagnostics.stage('edit_upload_save',()=>postArticle({ title: article.title, htmlFile: article.htmlPath, contentImages: article.contentImages, submit: true, session, deadlineMs:this.end,
      beforeSave: async editor => { this.remaining();await this.assertAccount(editor); await beforeSave(editor);this.remaining(); }, imageUploaded: uploaded }));
  }
  close() { this.deadline.close();this.session?.cdp.close(); this.session = undefined; }
}
