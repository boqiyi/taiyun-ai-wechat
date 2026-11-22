import { describe, test, expect, afterEach, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { GlobalWindow as Window } from 'happy-dom';
import { CdpConnection, sleep } from 'baoyu-chrome-cdp';
import { getPageSession, findChromeExecutable } from '../vendor/baoyu-wechat/cdp.ts';
import { imagePixels, verifyMaterialAsset, hasVisibleMaterialDialog, type BoundMaterialAsset } from '../vendor/baoyu-wechat/material-upload.ts';
import { saveDraftVerified, saveDraftUpdateVerified, readDraftEditorSnapshot, uploadImagePathThroughFileInput, fillVisibleTitle, verifyVisibleTitle, verifyLoadedDraftImages } from '../vendor/baoyu-wechat/wechat-article.ts';
import { assertDraftTitle, uploadedDraftHtml, preparedAutosaveIdentity, uploadedVisibleIdentity, withExternalLinkFallbacks, verifyRecoveryLinkTargets, compatibleDraftImageNodes, assertRepairedSnapshot } from '../vendor/baoyu-wechat/browser.ts';
import { convertMarkdown, type PreparedArticle } from '../vendor/baoyu-wechat/md-to-wechat.ts';
import { BrowserDriver, BridgeError, compatibleRecord, readVisibleArticle, draftRecords, normalizedText, cleanDraftHtml, draftContentFingerprint, draftVisibleIdentity, draftStyleFingerprint, draftStyleSummary, verifyDraftStyles, draftImageNodeFingerprint, prepareDraftUpdate, stableJson, type Draft } from '../vendor/baoyu-wechat/browser.ts';
import { publishedArticles, parsePublishPage, csvMetrics, parseCsv } from '../vendor/baoyu-wechat/analytics.ts';
import { windowsHtmlClipboard, copyImageToClipboard, copyHtmlFileToClipboard } from '../vendor/baoyu-wechat/copy-to-clipboard.ts';
import { MemoryStore, DiskStore, acquireLock, FixtureDriver, publishOperation, updateOperation, fingerprint, reconcileOperation, inspectRepair, repairImageOperation, finalizeBridgeResult, parseArgs, runBridge } from '../scripts/wechat_bridge.ts';

const fixtures = fileURLToPath(new URL('./fixtures/wechat/', import.meta.url));
const repo = fileURLToPath(new URL('../', import.meta.url));
const entry = path.join(repo, 'scripts/wechat_bridge.ts');
const articlePath = path.join(fixtures, '文章.md');
const prepared: PreparedArticle[] = [];
const dirs: string[] = [];
const temp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-test-')); dirs.push(d); return d; };
const prepare = async (theme: 'warm'|'cool' = 'warm') => { const a = await convertMarkdown(articlePath, {title:'桥接测试',theme}); prepared.push(a); return a; };
const savedHtml = (a: PreparedArticle) => a.html.match(/<body>([\s\S]*)<\/body>/)![1]!.replace(/WECHATIMGPH_\d+/g, 'https://mmbiz.qpic.cn/fixture.png');
const savedDraft = (a: PreparedArticle, id = 'new-42') => ({id,title:a.title,url:'https://mp.weixin.qq.com/fixture-draft',content:savedHtml(a)});
afterEach(() => { prepared.splice(0).forEach(a=>a.cleanup()); dirs.splice(0).forEach(d=>fs.rmSync(d,{recursive:true,force:true})); });

async function cli(args: string[]) {
  if (!args.includes("--dry-run") && !args.includes("--account-name")) args = [...args, "--account-name", "测试公众号"];
  const child = Bun.spawn([process.execPath, entry, ...args], {stdout:'pipe',stderr:'pipe', env: {...process.env, WECHAT_BRIDGE_WORKER: ''}});
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code).toBe(0); expect(stdout.trim().split('\n')).toHaveLength(1);
  return {result: JSON.parse(stdout), stdout, stderr};
}
function domSession(html = '<div id="js_submit"><button>保存</button></div>', url = 'https://mp.weixin.qq.com/editor?token=local') {
  const win = new Window({ url, settings: { enableJavaScriptEvaluation: false, disableCSSFileLoading:true,disableJavaScriptFileLoading:true,disableIframePageLoading:true } });
  win.document.body.innerHTML = html;
  const cdp = { send: async (method: string, params: any) => {
    if (method !== 'Runtime.evaluate') throw new Error('Unexpected method ' + method);
    const execute = new Function('window','document','location','getComputedStyle','URL', 'return ('+params.expression+')');
    return {result:{value: await execute(win,win.document,win.location,win.getComputedStyle.bind(win),URL)}};
  }};
  return {win, session: {cdp,sessionId:'local',targetId:'local'} as any};
}

describe('rendering and complete image decoding', () => {
  test('both root CSS themes reach actual mdnice-compatible nodes', async () => {
    for (const theme of ['warm','cool'] as const) {
      const a = await prepare(theme); const w = new Window(); w.document.write(a.html);
      const d = w.document;
      expect(d.querySelector('#nice')?.getAttribute('style')).toContain(theme === 'warm' ? '#fffcf6' : '#f8fafc');
      expect(d.querySelector('h2 .content')).not.toBeNull();
      expect(d.querySelector('figure')?.querySelector('figcaption')).toBeNull();
      expect(d.querySelector('figcaption')?.textContent).toBe('正文图注');
      expect(d.querySelector('figcaption')?.getAttribute('style')).toContain('font-size: 13px');
      expect(d.querySelector('.table-container table')).not.toBeNull();
      expect(d.querySelector('th')?.getAttribute('style')).toContain('border: 1px solid');
      expect(d.querySelector('li > section')?.getAttribute('style')).toContain('font-size: 16px');
      expect(d.querySelector('h1')).toBeNull(); expect(d.querySelector('style')).toBeNull();
      expect(a.contentImages.map(i=>i.name)).toEqual(['封面 空格.png','正文图片.png']);
      expect(a.contentImages.map(i=>i.placeholder)).toEqual(['WECHATIMGPH_1','WECHATIMGPH_2']);
      expect(a.htmlPath.startsWith(os.tmpdir())).toBe(true);
      await w.happyDOM.close();
    }
  });
  test('missing, truncated, external and active HTML images fail before save', async () => {
    for (const body of ['![x](missing.png)',`![x](<${path.join(fixtures,'损坏.png')}>)`,'![x](https://example.org/a.png)','<script>alert(1)</script>']) {
      const md = path.join(temp(),'坏文.md'); fs.writeFileSync(md, '# 标题\n\n'+body);
      await expect(convertMarkdown(md,{title:'标题',theme:'warm'})).rejects.toThrow();
    }
  });
  test('temp cleanup removes HTML and prepared images', async () => { const a=await prepare(); a.cleanup(); expect(fs.existsSync(a.htmlPath)).toBe(false); });
});

describe('content updates and visible title evidence', () => {
  test('only a downgraded external link may inherit body color; emphasis and surviving links stay strict',()=>{
    const source='<section style="color:#283131;font-size:16px;line-height:1.9;background-color:#fff"><p>正文<a href="https://example.com/source" style="color:#806037">来源</a><strong style="color:#a74422">重点</strong></p></section>';
    const plain=source.replace('<a href="https://example.com/source" style="color:#806037">来源</a>','来源');
    const legacy=draftStyleSummary(source).map(({anchorHref,plainLinkColor,...rest})=>rest);
    expect(verifyDraftStyles(legacy,draftStyleSummary(plain)).ok).toBe(false);
    const expected=withExternalLinkFallbacks(legacy,source);
    expect(verifyDraftStyles(expected,draftStyleSummary(plain)).ok).toBe(true);
    expect(verifyDraftStyles(expected,draftStyleSummary(plain.replace('#a74422','#000000'))).ok).toBe(false);
    expect(verifyDraftStyles(expected,draftStyleSummary(source.replace('#806037','#283131'))).ok).toBe(false);
    const internal=source.replace('https://example.com/source','https://mp.weixin.qq.com/s/source');
    expect(verifyDraftStyles(draftStyleSummary(internal),draftStyleSummary(plain)).ok).toBe(false);
  });
  test('background backend reads wake the page before an asynchronous request',async()=>{
    const driver=new BrowserDriver(path.join(temp(),'unused-backend'), 1000, '测试公众号');
    let awake=false,focused=false;
    const session={sessionId:'home',cdp:{send:async(method:string)=>{
      if(method==='Page.setWebLifecycleState')awake=true;
      else if(method==='Page.bringToFront')focused=true;
      else throw new Error('Unexpected page operation');
      return {};
    }}};
    (driver as any).connect=async()=>session;
    (driver as any).eval=async()=>{if(!awake||!focused)throw new Error('Background request suspended');return {base_resp:{ret:0}};};
    try {expect(await (driver as any).readApi('/cgi-bin/appmsg')).toEqual({base_resp:{ret:0}});}finally{driver.close();}
  });
  const sources=['https://mmbiz.qpic.cn/new-cover/0','https://mmbiz.qpic.cn/new-body/640'];
  async function setup() {
    const a=await prepare(),article={...a,title:'重写后的标题',html:a.html.replace('正文','全新正文')};
    const old:Draft={...savedDraft(a,'existing-42'),summary:'保留摘要',author:'保留作者',metadata:{cover:'原封面设置',show_cover_pic:1,crop:{x:0}}};
    const change=prepareDraftUpdate(article,old,'content');
    const after:Draft={...old,title:article.title,content:uploadedDraftHtml(change,sources)};
    const data:any={account_name:'测试公众号',before_drafts:[old],after_drafts:[after],uploaded_image_sources:sources};
    return {article,old,after,data,store:new MemoryStore(),change};
  }
  test('hidden title cannot prove visible title; evidence does not change historical CAS',async()=>{
    const {win,session}=domSession('<textarea id="title" hidden>后台标题</textarea><div class="title-editor__input"><div class="ProseMirror" contenteditable="true" data-placeholder="请在这里输入标题"></div></div><input id="author"><textarea id="js_description"></textarea><div class="rich_media_content"><div class="ProseMirror"><p>内容</p></div></div>','https://mp.weixin.qq.com/editor?appmsgid=42');
    try {
      (win.document.querySelector('.title-editor__input .ProseMirror') as any).getBoundingClientRect=()=>({width:400,height:40});
      const snapshot=await readDraftEditorSnapshot(session,'42');
      expect(snapshot.title).toBe('后台标题');expect(snapshot.titleEvidence).toMatchObject({visible:true,text:'',hidden_value:'后台标题'});
      await expect(verifyVisibleTitle(session,'后台标题')).rejects.toThrow('Visible title');
      expect(()=>assertDraftTitle(snapshot,'后台标题')).toThrow('Visible title');
      const {titleEvidence,...legacy}=snapshot;expect(draftContentFingerprint(snapshot)).toBe(draftContentFingerprint(legacy));
    } finally {await win.happyDOM.close();}
  });
  test('default formatting rejects changed title/content, content preserves settings and ID with durable evidence',async()=>{
    const {article,old,after,data,store}=await setup(),driver=new FixtureDriver(data);
    expect(()=>prepareDraftUpdate(article,old)).toThrow('title');
    expect(()=>prepareDraftUpdate({...article,title:old.title},old)).toThrow('preserve');
    const result=await updateOperation(store,driver,article,'content-success','warm',old.id,draftContentFingerprint(old),'content');
    expect(result).toMatchObject({status:'saved',draft_id:old.id,images:[{status:'uploaded'},{status:'uploaded'}]});
    const op=store.get('content-success')!;
    expect(op).toMatchObject({update_mode:'content',title:article.title,before_snapshot:old,after_upload:{uploadedSources:sources}});
    expect(op.after_upload?.draft.content).toBe(after.content);expect(op.save_state).toBe('saved');
    expect((await updateOperation(store,driver,article,'content-success','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('saved');
    expect(driver.calls).toMatchObject({save:0,update:1});
    await expect(updateOperation(store,driver,article,'content-success','warm',old.id,draftContentFingerprint(old))).rejects.toMatchObject({code:'OPERATION_CONFLICT'});
  });
  test.each(['summary','author','metadata','styles','title','hidden-visible','stored-title','images','image-position','wrong-id'])('content readback rejects %s drift and never saves again',async kind=>{
    const {article,old,after,data,store}=await setup();let bad:Draft=structuredClone(after);
    if(kind==='summary')bad.summary='被覆盖';if(kind==='author')bad.author='被覆盖';if(kind==='metadata')bad.metadata={show_cover_pic:0};
    if(kind==='styles')bad.content=bad.content.replace(/style="[^"]*"/g,'');if(kind==='title')bad.title='错误';if(kind==='wrong-id')bad.id='other-id';
    if(kind==='hidden-visible')bad.titleEvidence={selector:'modern',visible:true,text:'',hidden_value:after.title};
    if(kind==='stored-title')bad.titleEvidence={selector:'modern',visible:true,text:after.title,hidden_value:after.title,stored_title:old.title};
    if(kind==='images')bad.content=bad.content.replace(sources[0]!,'https://mmbiz.qpic.cn/other-asset/0');
    if(kind==='image-position'){const tag=bad.content.match(/<img\b[^>]*>/)![0];bad.content=bad.content.replace(tag,'')+tag;}
    data.after_drafts=[bad];const driver=new FixtureDriver(data);
    for(let i=0;i<2;i++)expect((await updateOperation(store,driver,article,'content-drift','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('uncertain');
    expect(driver.calls).toMatchObject({save:0,update:1});
  });
  test.each(['missing-assets','fake-assets','reordered-upload','changed-summary'])('content refuses %s before save boundary and persists upload evidence',async kind=>{
    const {article,old,after,data,store}=await setup();
    if(kind==='missing-assets')delete data.uploaded_image_sources;
    if(kind==='fake-assets')data.uploaded_image_sources=['blob:fake','WECHATIMGPH_2'];
    if(kind==='reordered-upload')data.update_editor={...after,content:after.content.replace(sources[0]!,'TEMP').replace(sources[1]!,sources[0]!).replace('TEMP',sources[1]!)};
    if(kind==='changed-summary')data.update_editor={...after,summary:'改动摘要'};
    const driver=new FixtureDriver(data);expect((await updateOperation(store,driver,article,'reject-upload','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('uncertain');
    expect(store.get('reject-upload')?.phase).toBe('prepared');expect(store.get('reject-upload')?.before_snapshot).toEqual(old);
    if(['reordered-upload','changed-summary'].includes(kind))expect(store.get('reject-upload')?.after_upload).toBeDefined();
    await updateOperation(store,driver,article,'reject-upload','warm',old.id,draftContentFingerprint(old),'content');expect(driver.calls.update).toBe(1);
  });
  test('wrong account and stale CAS stop before edit; timeout reconciles same ID exactly once',async()=>{
    const {article,old,data,store}=await setup();
    const wrong=new FixtureDriver({...data,account_name:'另一个账号'});
    await expect(updateOperation(store,wrong,article,'wrong','warm',old.id,draftContentFingerprint(old),'content')).rejects.toMatchObject({code:'ACCOUNT_MISMATCH'});expect(wrong.calls.update).toBe(0);
    const stale=new FixtureDriver(data);await expect(updateOperation(store,stale,article,'stale','warm',old.id,'f'.repeat(64),'content')).rejects.toMatchObject({code:'CONTENT_CONFLICT'});expect(stale.calls.update).toBe(0);
    const driver=new FixtureDriver({...data,update:'timeout'});
    expect((await updateOperation(store,driver,article,'content-timeout','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('uncertain');
    expect(store.get('content-timeout')).toMatchObject({phase:'saving',save_state:'pending_confirmation',after_upload:{uploadedSources:sources}});
    expect((await updateOperation(store,driver,article,'content-timeout','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('saved');
    expect(driver.calls).toMatchObject({save:0,update:1});
  });
  test('explicit pre-save recovery keeps the operation and refuses timeout or changed baseline',async()=>{
    const {article,old,data,store}=await setup();data.update='before_failure';const driver=new FixtureDriver(data);
    await updateOperation(store,driver,article,'recover-editor','warm',old.id,draftContentFingerprint(old),'content');
    expect((await updateOperation(store,driver,article,'recover-editor','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('uncertain');
    expect(driver.calls.update).toBe(1);
    data.update='ok';
    const resumed=await updateOperation(store,driver,article,'recover-editor','warm',old.id,draftContentFingerprint(old),'content',true);
    expect(resumed).toMatchObject({status:'saved',draft_id:old.id});expect(driver.calls.update).toBe(2);
    expect(store.get('recover-editor')?.recovery_history).toMatchObject([{phase:'prepared',error:{code:'EDITOR_ERROR'}}]);
    const timeout=new FixtureDriver({...data,update:'timeout'}),timeoutStore=new MemoryStore();
    await updateOperation(timeoutStore,timeout,article,'no-timeout-retry','warm',old.id,draftContentFingerprint(old),'content');
    await expect(updateOperation(timeoutStore,timeout,article,'no-timeout-retry','warm',old.id,draftContentFingerprint(old),'content',true)).rejects.toMatchObject({code:'RECOVERY_REFUSED'});
    expect(timeout.calls.update).toBe(1);
    const other={...data,update:'before_failure'},otherDriver=new FixtureDriver(other),otherStore=new MemoryStore();
    await updateOperation(otherStore,otherDriver,article,'changed-baseline','warm',old.id,draftContentFingerprint(old),'content');
    other.before_drafts=[{...old,summary:'用户后改摘要'}];
    await expect(updateOperation(otherStore,otherDriver,article,'changed-baseline','warm',old.id,draftContentFingerprint(old),'content',true)).rejects.toMatchObject({code:'CONTENT_CONFLICT'});
    expect(otherDriver.calls.update).toBe(1);
  });
  test('prepared autosave recovery binds embedded bytes and placeholder order, preserves summary and uploads no new assets',async()=>{
    const {article,old,after,data,store}=await setup();
    await updateOperation(store,new FixtureDriver(data),article,'prepared-autosave','warm',old.id,draftContentFingerprint(old),'content');
    const op=store.get('prepared-autosave')!;op.status='uncertain';op.save_state='pending_confirmation';op.phase='prepared';op.edit_error={code:'CONTENT_CONFLICT',message:'own autosave'};store.put(op);
    let partial=after.content;const tags=[...partial.matchAll(/<img\b[^>]*>/g)].map(m=>m[0]);
    partial=partial.replace(tags[0]!,`<img src="data:image/png;base64,${fs.readFileSync(article.contentImages[0]!.localPath).toString('base64')}">`).replace(tags[1]!,'WECHATIMGPH_2');
    expect(preparedAutosaveIdentity(partial,article,sources)).toEqual(uploadedVisibleIdentity(after.content));
    expect(()=>preparedAutosaveIdentity(partial.replace(/base64,[^"]+/, 'base64,ZmFrZQ=='),article,sources)).toThrow('bytes');
    const current={...after,content:partial,computedHtml:partial,summary:load(article.html)('#nice p').first().text().trim()};
    op.after_upload!.draft.summary=current.summary;store.put(op);
    const driver=new FixtureDriver({...data,before_drafts:[current]});
    const result=await updateOperation(store,driver,article,'prepared-autosave','warm',old.id,draftContentFingerprint(old),'content',true);
    expect(result).toMatchObject({status:'saved',draft_id:old.id});expect(driver.calls).toMatchObject({update:1,save:0});
    expect(store.get('prepared-autosave')?.after_upload?.draft.summary).toBe(old.summary);
  });
  test('a diagnostic failed snapshot cannot authorize overwriting a third-party paragraph',async()=>{
    const {article,old,after,data,store}=await setup();
    await updateOperation(store,new FixtureDriver(data),article,'failed-snapshot','warm',old.id,draftContentFingerprint(old),'content');
    const op=store.get('failed-snapshot')!;op.status='uncertain';op.save_state='pending_confirmation';op.phase='prepared';op.edit_error={code:'CONTENT_CONFLICT',message:'own autosave'};store.put(op);
    const other={...after,content:after.content+'<p>用户后改段落</p>'};
    const recoveryData={...data,before_drafts:[after],update_editor:other},driver=new FixtureDriver(recoveryData);
    expect((await updateOperation(store,driver,article,'failed-snapshot','warm',old.id,draftContentFingerprint(old),'content',true)).status).toBe('uncertain');
    expect(store.get('failed-snapshot')?.recovery_failed_snapshot?.content).toContain('用户后改段落');
    recoveryData.before_drafts=[other];delete recoveryData.update_editor;
    await expect(updateOperation(store,driver,article,'failed-snapshot','warm',old.id,draftContentFingerprint(old),'content',true)).rejects.toMatchObject({code:'RECOVERY_REFUSED'});
    expect(driver.calls.update).toBe(1);expect(recoveryData.before_drafts[0]!.content).toContain('用户后改段落');
  });
  test.each(['valid','text','summary','author','settings','title','bytes','unknown-asset','placeholder','style'])('pre-upload partial autosave recovery: %s',async kind=>{
    const {article,old,after,data,store}=await setup();
    const id='partial-'+kind,first=new FixtureDriver({...data,update:'before_failure'});
    await updateOperation(store,first,article,id,'warm',old.id,draftContentFingerprint(old),'content');
    const before=store.get(id)!.before_snapshot;
    const $=load(after.content,null,false);
    $('img').eq(0).attr('src','data:image/png;base64,'+fs.readFileSync(article.contentImages[0]!.localPath).toString('base64')).removeAttr('data-src');
    $('img').eq(1).replaceWith('WECHATIMGPH_2');
    const partial:Draft={...after,summary:load(article.html)('#nice p').first().text().trim(),content:$.html()};
    if(kind==='text')partial.content+='<p>用户追加文字</p>';
    if(kind==='summary')partial.summary='用户手改摘要';
    if(kind==='author')partial.author='另一作者';
    if(kind==='settings')partial.metadata={...partial.metadata,show_cover_pic:0};
    if(kind==='title')partial.title='用户改题';
    if(kind==='bytes')partial.content=partial.content.replace(/base64,[^"]+/,'base64,ZmFrZQ==');
    if(kind==='unknown-asset')partial.content=partial.content.replace(/data:image[^" ]+/,'https://mmbiz.qpic.cn/unbound/0');
    if(kind==='placeholder')partial.content=partial.content.replace('WECHATIMGPH_2','WECHATIMGPH_1');
    if(kind==='style')partial.computedHtml='<p>失去原样式</p>';
    const driver=new FixtureDriver({...data,before_drafts:[partial]});
    const call=()=>updateOperation(store,driver,article,id,'warm',old.id,draftContentFingerprint(old),'content',true);
    if(kind==='valid') {
      expect(await call()).toMatchObject({status:'saved',draft_id:old.id});
      expect(store.get(id)?.before_snapshot).toEqual(before);
      expect(store.get(id)?.after_upload?.draft.summary).toBe(old.summary);
      expect(store.get(id)?.recovery_history).toHaveLength(1);
    } else {
      await expect(call()).rejects.toBeDefined();expect(driver.calls.update).toBe(0);
    }
  });
  test('material upload checkpoints survive an interruption without replacing the original operation baseline',async()=>{
    const {article,old,data,store}=await setup(),driver=new FixtureDriver(data);
    const asset:BoundMaterialAsset={index:0,source:sources[0]!,file_sha256:createHash('sha256').update(fs.readFileSync(article.contentImages[0]!.localPath)).digest('hex'),pixels:await imagePixels(fs.readFileSync(article.contentImages[0]!.localPath),'local.png')};
    driver.update=(async(_change:any,_before:any,_after:any,checkpoint:any)=>{await checkpoint(asset);throw new Error('interrupted during second upload');}) as any;
    expect(await updateOperation(store,driver,article,'material-interrupt','warm',old.id,draftContentFingerprint(old),'content')).toMatchObject({status:'uncertain',phase:'prepared'});
    expect(store.get('material-interrupt')?.material_assets).toEqual([asset]);
    const resumed=new FixtureDriver(data),update=resumed.update.bind(resumed);
    resumed.update=async(change,before,after)=>{expect(change.materialAssets).toEqual([asset]);return update(change,before,after);};
    expect(await updateOperation(store,resumed,article,'material-interrupt','warm',old.id,draftContentFingerprint(old),'content',true)).toMatchObject({status:'saved'});
    expect(store.get('material-interrupt')?.before_snapshot).toEqual(old);
  });
  test('material verification rejects another file, resized or changed CDN pixels and foreign URLs',async()=>{
    const bytes=fs.readFileSync(path.join(fixtures,'封面 空格.png')),local=path.join(fixtures,'封面 空格.png');
    const asset:BoundMaterialAsset={index:0,file_sha256:createHash('sha256').update(bytes).digest('hex'),source:sources[0]!,pixels:await imagePixels(bytes,local)};
    expect(await verifyMaterialAsset(asset,local,Date.now()+1000,async()=>bytes)).toBe(sources[0]!);
    await expect(verifyMaterialAsset({...asset,file_sha256:'wrong'},local,Date.now()+1000,async()=>bytes)).rejects.toThrow('checkpoint');
    await expect(verifyMaterialAsset(asset,local,Date.now()+1000,async()=>fs.readFileSync(path.join(fixtures,'正文图片.png')))).rejects.toThrow('pixels');
    await expect(verifyMaterialAsset({...asset,source:'https://example.org/x.png'},local,Date.now()+1000,async()=>bytes)).rejects.toThrow('CDN');
  });
  test('once-saved operations never resume after a later reconcile error',async()=>{
    const {article,old,data,store}=await setup();const driver=new FixtureDriver(data);
    await updateOperation(store,driver,article,'saved-once','warm',old.id,draftContentFingerprint(old),'content');
    const op=store.get('saved-once')!;op.phase='prepared';op.status='uncertain';op.edit_error={code:'CONTENT_CONFLICT',message:'old failure'};store.put(op);
    await expect(updateOperation(store,driver,article,'saved-once','warm',old.id,draftContentFingerprint(old),'content',true)).rejects.toMatchObject({code:'RECOVERY_REFUSED'});
    expect(driver.calls.update).toBe(1);
  });
  test('recovery protects href targets and refuses contradictory image src and data-src',()=>{
    const source='<p>正文<a href="https://example.com/real">来源</a></p>';
    expect(verifyRecoveryLinkTargets(source,source.replace('/real','/changed'))).toBe(false);
    expect(verifyRecoveryLinkTargets(source,'<p>正文来源</p>')).toBe(true);
    expect(verifyRecoveryLinkTargets(source.replace('example.com/real','mp.weixin.qq.com/s/real'),'<p>正文来源</p>')).toBe(false);
    expect(()=>uploadedVisibleIdentity('<img src="https://mmbiz.qpic.cn/new/0" data-src="https://mmbiz.qpic.cn/old/640">')).toThrow('different assets');
    expect(uploadedVisibleIdentity('<img src="https://mmbiz.qpic.cn/same/0" data-src="https://mmbiz.qpic.cn/same/640">').image_srcs).toHaveLength(1);
  });
  test('pending edit without uploaded evidence stays uncertain; historical saved formatting records still reconcile',async()=>{
    const {article,old,data,store}=await setup(),driver=new FixtureDriver({...data,update:'before_failure'});
    expect((await updateOperation(store,driver,article,'pending-content','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('uncertain');
    const pending=store.get('pending-content')!;pending.status='pending';store.put(pending);
    expect((await updateOperation(store,driver,article,'pending-content','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('uncertain');
    expect(driver.calls.update).toBe(1);expect(store.get('pending-content')?.after_upload).toBeUndefined();
    const same=await prepare(),change=prepareDraftUpdate(same,old),legacyStore=new MemoryStore(),legacyDriver=new FixtureDriver({account_name:'测试公众号',before_drafts:[old],after_drafts:[{...old,content:change.html}]});
    expect((await updateOperation(legacyStore,legacyDriver,same,'legacy-update','warm',old.id,draftContentFingerprint(old))).status).toBe('saved');
    const legacy=legacyStore.get('legacy-update')!;delete legacy.update_mode;delete legacy.before_snapshot;delete legacy.after_upload;delete legacy.save_state;legacyStore.put(legacy);
    expect((await updateOperation(legacyStore,legacyDriver,same,'legacy-update','warm',old.id,draftContentFingerprint(old))).status).toBe('saved');expect(legacyDriver.calls.update).toBe(1);
  });
  test('CLI defaults formatting, accepts content and rejects unknown or non-update modes',()=>{
    const args=['update','--account-name','测试公众号','--markdown',articlePath,'--title','标题','--theme','warm','--operation-id','mode','--draft-id','42','--expected-content-hash','a'.repeat(64)];
    expect(parseArgs([...args]).updateMode).toBe('formatting');expect(parseArgs([...args,'--update-mode','content']).updateMode).toBe('content');
    expect(()=>parseArgs([...args,'--update-mode','replace'])).toThrow();expect(()=>parseArgs(['check','--update-mode','content'])).toThrow();
  });
  test.skipIf(!findChromeExecutable())('native CDP typing persists modern visible title and legacy textarea on same-ID reload',async()=>{
    const d=temp(),profile=path.join(d,'isolated-title-profile'),html=path.join(d,'标题输入.html');
    const page=(modern:boolean)=>`<!doctype html><meta charset="utf-8"><style>.title-editor__input{padding:20px}.title-editor__input .ProseMirror{min-height:40px}</style>
      <textarea id="title" ${modern?'hidden':''}>隐藏旧标题</textarea>
      ${modern?'<div class="title-editor__input"><div class="ProseMirror" contenteditable="true" data-placeholder="请在这里输入标题"></div></div>':''}
      <input id="author" value="原作者"><textarea id="js_description">原摘要</textarea>
      <div class="rich_media_content"><div class="ProseMirror" contenteditable="true"><p>正文</p></div></div><div id="js_submit"><button>保存草稿</button></div>
      <script>const key='title-'+${modern},stored=JSON.parse(localStorage.getItem(key)||'null'),visible=document.querySelector('.title-editor__input .ProseMirror')||document.querySelector('#title');
      let model=stored?.title||'';if(stored){document.querySelector('#title').value=stored.title;if(${modern})visible.textContent=stored.title;}
      visible.addEventListener('input',()=>{model=${modern}?(visible.innerText||'').trim():visible.value;document.querySelector('#title').value=model+(${modern}?'    ':'');});
      document.querySelector('button').onclick=()=>{localStorage.setItem(key,JSON.stringify({title:model}));location.search='?appmsgid=local-title';};</script>`;
    fs.writeFileSync(html,page(true));
    const child=spawn(findChromeExecutable()!,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,pathToFileURL(html).href],{windowsHide:true,stdio:'ignore'});
    let cdp:CdpConnection|undefined;const exited=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    try {
      const active=path.join(profile,'DevToolsActivePort');for(let i=0;i<100&&!fs.existsSync(active);i++)await sleep(50);
      const [port,ws]=fs.readFileSync(active,'utf8').trim().split('\n');cdp=await CdpConnection.connect(`ws://127.0.0.1:${port}${ws}`,5000);
      const session=await getPageSession(cdp,'file:');
      const ready=async()=>{for(let i=0;i<100;i++){const r=await cdp!.send<any>('Runtime.evaluate',{returnByValue:true,expression:`document.readyState==='complete' && !!document.querySelector('#author')`},{sessionId:session.sessionId});if(r.result?.value)return;await sleep(50);}throw new Error('Local title editor unavailable');};
      for(const modern of [true,false]){
        if(!modern){const legacy=path.join(d,'旧版标题.html');fs.writeFileSync(legacy,page(false));await cdp.send('Page.navigate',{url:pathToFileURL(legacy).href},{sessionId:session.sessionId});}
        await ready();
        if(modern){
          let failure:unknown;try{await verifyVisibleTitle(session,'隐藏旧标题');}catch(error){failure=error;}expect(String(failure)).toContain('Visible title');
          await cdp.send('Runtime.evaluate',{expression:`document.querySelector('.title-editor__input').style.display='none';const old=document.querySelector('#title');old.hidden=false;old.style.cssText='height:0;min-height:0;padding:0;border:0;overflow:hidden';`},{sessionId:session.sessionId});
          let zeroHeight:unknown;try{await verifyVisibleTitle(session,'隐藏旧标题');}catch(error){zeroHeight=error;}expect(String(zeroHeight)).toContain('Visible title');
          await cdp.send('Runtime.evaluate',{expression:`document.querySelector('#title').hidden=true;document.querySelector('.title-editor__input').style.display='';`},{sessionId:session.sessionId});
        }
        const title=modern?'可见标题正常输入':'兼容旧版标题输入';
        await fillVisibleTitle(session,title);await verifyVisibleTitle(session,title);
        expect((await saveDraftVerified(session,true,async()=>{await verifyVisibleTitle(session,title);},2000)).draft_id).toBe('local-title');
        await ready();const snapshot=await readDraftEditorSnapshot(session,'local-title');
        assertDraftTitle(snapshot,title,true);expect(snapshot.titleEvidence).toMatchObject({visible:true,text:title,hidden_value:title});
        expect(snapshot.summary).toBe('原摘要');expect(snapshot.author).toBe('原作者');expect(snapshot.content).toContain('正文');
      }
    } finally {if(cdp){await cdp.send('Browser.close').catch(()=>{});cdp.close();}child.kill();await Promise.race([exited,sleep(3000)]);await sleep(500);}
  },25000);
  test.skipIf(!findChromeExecutable())('native CDP title input dismisses only known education and refuses blocked or redirected focus',async()=>{
    const d=temp(),profile=path.join(d,'isolated-title-overlay-profile');
    const page=(kind:'known'|'unknown'|'focus')=>`<!doctype html><meta charset="utf-8"><style>
      .title-editor__input{padding:20px}.title-editor__input .ProseMirror{min-height:40px}
      .education-dialog{position:fixed;inset:0;z-index:5000;background:white;display:flex;align-items:center;justify-content:center}
      </style><textarea id="title" hidden>原标题</textarea>
      <div class="title-editor__input"><div class="ProseMirror" contenteditable="true" data-placeholder="请在这里输入标题">原标题</div></div>
      <textarea id="js_description">原摘要</textarea><div class="rich_media_content"><div class="ProseMirror" contenteditable="true"><p>原正文</p></div></div>
      ${kind==='focus'?'':`<div class="weui-desktop-dialog__wrp education-dialog"><div class="weui-desktop-dialog">
      <div class="weui-desktop-dialog__hd"><h3 class="weui-desktop-dialog__title"></h3></div>
      <div class="weui-desktop-dialog__bd"><div class="title">${kind==='known'?'路线指南':'重要确认'}</div><p>自动识别地点生成地图</p></div>
      <div class="weui-desktop-dialog__ft"><button type="button" class="weui-desktop-btn weui-desktop-btn_primary">我知道了</button></div></div></div>`}
      <script>window.dialogClicks=0;const title=document.querySelector('.title-editor__input .ProseMirror');
      title.oninput=()=>document.querySelector('#title').value=title.innerText;
      ${kind==='focus'?`title.onfocus=()=>document.querySelector('#js_description').focus();`:`document.querySelector('.education-dialog button').onclick=()=>{window.dialogClicks++;document.querySelector('.education-dialog').remove();};`}</script>`;
    const first=path.join(d,'known.html');fs.writeFileSync(first,page('known'));
    const child=spawn(findChromeExecutable()!,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,pathToFileURL(first).href],{windowsHide:true,stdio:'ignore'});
    let cdp:CdpConnection|undefined;const exited=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    try {
      const active=path.join(profile,'DevToolsActivePort');for(let i=0;i<100&&!fs.existsSync(active);i++)await sleep(50);
      const [port,ws]=fs.readFileSync(active,'utf8').trim().split('\n');cdp=await CdpConnection.connect(`ws://127.0.0.1:${port}${ws}`,5000);
      const session=await getPageSession(cdp,'file:');
      const evalLocal=async(expression:string)=>(await cdp!.send<any>('Runtime.evaluate',{expression,returnByValue:true},{sessionId:session.sessionId})).result?.value;
      const calls:string[]=[];
      const guarded={...session,cdp:{send:(method:string,params:any,options:any)=>{calls.push(method);return cdp!.send(method,params,options);}}} as any;
      for(const kind of ['known','unknown','focus'] as const){
        if(kind!=='known')await evalLocal(`(() => {
          const title=document.querySelector('.title-editor__input .ProseMirror');title.textContent='原标题';document.querySelector('#title').value='原标题';window.dialogClicks=0;
          document.querySelector('.education-dialog')?.remove();
          ${kind==='unknown'?`const doc=new DOMParser().parseFromString(${JSON.stringify(page('unknown'))},'text/html');document.body.append(doc.querySelector('.education-dialog'));document.querySelector('.education-dialog button').onclick=()=>window.dialogClicks++;`:`title.onfocus=()=>document.querySelector('#js_description').focus();`}
        })()`);
        for(let i=0;i<100&&!await evalLocal(`document.readyState==='complete' && window.dialogClicks===0`);i++)await sleep(50);
        calls.length=0;
        if(kind==='known'){
          await fillVisibleTitle(guarded,'弹窗关闭后的标题');await verifyVisibleTitle(session,'弹窗关闭后的标题');
          expect(await evalLocal('window.dialogClicks')).toBe(1);
          expect(await evalLocal(`!!document.querySelector('.education-dialog')`)).toBe(false);
        } else {
          let failure:unknown;try{await fillVisibleTitle(guarded,'不应写入');}catch(error){failure=error;}
          expect(String(failure)).toContain(kind==='unknown'?'EDITOR_BLOCKED':'TITLE_FOCUS_MISMATCH');
          expect(calls.filter(method=>method==='Input.dispatchKeyEvent'||method==='Input.insertText')).toEqual([]);
          expect(await evalLocal(`({title:document.querySelector('#title').value,visible:document.querySelector('.title-editor__input .ProseMirror').innerText,body:document.querySelector('.rich_media_content .ProseMirror').innerText,summary:document.querySelector('#js_description').value,clicks:window.dialogClicks})`))
            .toEqual({title:'原标题',visible:'原标题',body:'原正文',summary:'原摘要',clicks:0});
        }
      }
    } finally {if(cdp){await cdp.send('Browser.close').catch(()=>{});cdp.close();}child.kill();await Promise.race([exited,sleep(3000)]);await sleep(500);}
  },25000);
  test.skipIf(!findChromeExecutable())('BrowserDriver content update uses native placeholder/file input uploads and preserves same ID',async()=>{
    const article=await prepare(),d=temp(),html=path.join(d,'本地内容更新.html'),profile=path.join(d,'isolated-content-profile');
    const oldTitle='旧标题',newTitle='完整内容更新';
    fs.writeFileSync(html,`<!doctype html><meta charset="utf-8"><textarea id="title" hidden>${oldTitle}</textarea>
      <div class="title-editor__input"><div class="ProseMirror" contenteditable="true" data-placeholder="请在这里输入标题">${oldTitle}</div></div>
      <input id="author" value="保留作者"><textarea id="js_description">保留摘要</textarea>
      <div class="rich_media_content"><div class="ProseMirror" contenteditable="true"><p>旧正文</p></div></div>
      <div id="js_editor_insertimage"><span>图片</span><input type="file" accept="image/*"></div><a class="js_img_from_local">本地上传</a>
      <div class="weui-desktop-dialog" style="display:none">隐藏的账号提示</div>
      <div id="js_submit"><button>保存草稿</button></div><script>
      window.wx={commonData:{data:{nick_name:'测试公众号'}}};window.saves=0;window.uploads=[];
      document.querySelector('.title-editor__input .ProseMirror').oninput=e=>document.querySelector('#title').value=e.target.innerText;
      document.querySelector('#js_editor_insertimage input').onchange=()=>{throw new Error('Inline preview input must never be selected');};
      document.querySelector('.js_img_from_local').onclick=()=>{const dialog=document.createElement('div');dialog.className='weui-desktop-dialog';dialog.innerHTML='<input type="file" accept="image/*"><div class="weui-desktop-dialog__ft"><button>取消</button></div>';dialog.querySelector('button').onclick=()=>dialog.remove();dialog.querySelector('input').onchange=e=>{window.uploads.push(e.target.files[0].name);const form=new FormData();form.append('file',e.target.files[0]);fetch('https://mp.weixin.qq.com/cgi-bin/filetransfer?action=upload_material&index='+window.uploads.length,{method:'POST',body:form});};document.body.append(dialog);};
      document.querySelector('#js_submit button').onclick=()=>window.saves++;</script>`);
    const child=spawn(findChromeExecutable()!,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,pathToFileURL(html).href+'?appmsgid=existing-42'],{windowsHide:true,stdio:'ignore'});
    let cdp:CdpConnection|undefined;const exited=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    try {
      const active=path.join(profile,'DevToolsActivePort');for(let i=0;i<100&&!fs.existsSync(active);i++)await sleep(50);
      const [port,ws]=fs.readFileSync(active,'utf8').trim().split('\n');cdp=await CdpConnection.connect(`ws://127.0.0.1:${port}${ws}`,5000);
      const session=await getPageSession(cdp,'file:');
      const evalLocal=async(expression:string)=>(await cdp!.send<any>('Runtime.evaluate',{expression,returnByValue:true},{sessionId:session.sessionId})).result?.value;
      for(let i=0;i<100&&!await evalLocal(`document.readyState==='complete' && window.saves===0`);i++)await sleep(50);
      await evalLocal(`(()=>{const d=document.createElement('div');d.id='visible-blocker';d.className='weui-desktop-dialog';d.textContent='需要处理的实际弹窗';document.body.append(d);})()`);
      expect(await hasVisibleMaterialDialog(session)).toBe(true);
      expect(await evalLocal('window.uploads.length')).toBe(0);
      await evalLocal(`document.querySelector('#visible-blocker').remove()`);
      expect(await hasVisibleMaterialDialog(session)).toBe(false);
      const intercepted:string[]=[];
      cdp.on('Fetch.requestPaused',(raw:any)=>{
        const url=new URL(raw.request.url),asset=url.pathname.match(/local-asset-(\d+)/),index=url.searchParams.get('index');
        if(asset)intercepted.push(raw.request.url);
        const body=asset?fs.readFileSync(article.contentImages[Number(asset[1])-1]!.localPath).toString('base64'):Buffer.from(JSON.stringify({base_resp:{ret:0},cdn_url:'https://mmbiz.qpic.cn/local-asset-'+index+'/0'})).toString('base64');
        void cdp!.send('Fetch.fulfillRequest',{requestId:raw.requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:asset?'image/png':'application/json'},{name:'Access-Control-Allow-Origin',value:'*'}],body},{sessionId:session.sessionId}).catch(()=>{});
      });
      const fetchMock=spyOn(globalThis,'fetch').mockImplementation((async(input:any)=>{
        const index=Number(String(input).match(/local-asset-(\d+)/)?.[1]);
        if(!index)throw new Error('No external fetch permitted in this local test');
        return new Response(fs.readFileSync(article.contentImages[index-1]!.localPath));
      }) as typeof fetch);
      await cdp.send('Fetch.enable',{patterns:[{urlPattern:'*'}]},{sessionId:session.sessionId});
      const snapshot=async()=>{const s=await readDraftEditorSnapshot(session,'existing-42');return {...s,titleEvidence:{...s.titleEvidence,stored_title:s.title},metadata:{server:{},editor:s.metadata}};};
      const old=await snapshot(),driver=new BrowserDriver(path.join(d,'unused-profile'), 20000, '测试公众号'),store=new MemoryStore();
      (driver as any).session=session;
      (driver as any).withDraftEditor=async(id:string,work:any)=>{expect(id).toBe('existing-42');return work(session);};
      driver.check=async()=>{await (driver as any).assertAccount(session);};
      driver.readDraft=async id=>{expect(id).toBe('existing-42');return await evalLocal('window.saves || window.uploads.length===2')?snapshot():structuredClone(old);};
      const rewritten={...article,title:newTitle};
      let result;try {result=await updateOperation(store,driver,rewritten,'local-native-content','warm',old.id,draftContentFingerprint(old),'content');}finally{fetchMock.mockRestore();}
      expect(result).toMatchObject({status:'saved',draft_id:'existing-42',images:[{status:'uploaded'},{status:'uploaded'}]});
      expect(await evalLocal('window.saves')).toBe(1);expect(await evalLocal('window.uploads.length')).toBe(2);
      expect(intercepted).toEqual(['https://mmbiz.qpic.cn/local-asset-1/0','https://mmbiz.qpic.cn/local-asset-2/0']);
      const final=await snapshot();assertDraftTitle(final,newTitle,true);expect(final.summary).toBe(old.summary);expect(final.author).toBe(old.author);
      expect(final.imageDimensions).toHaveLength(2);
      expect(final.imageDimensions.every(i=>i.loaded && i.width>0 && i.height>0 && i.src===i.currentSrc)).toBe(true);
      await verifyLoadedDraftImages(session,2,2000);
      await evalLocal(`Object.defineProperty(document.querySelector('.rich_media_content img'),'naturalWidth',{get:()=>0})`);
      await expect(verifyLoadedDraftImages(session,2,250)).rejects.toThrow('not complete loaded');
      expect(store.get('local-native-content')?.after_upload?.uploadedSources).toEqual(intercepted);
      expect(store.get('local-native-content')?.material_assets).toHaveLength(2);
      expect((await updateOperation(store,driver,rewritten,'local-native-content','warm',old.id,draftContentFingerprint(old),'content')).status).toBe('saved');
      expect(await evalLocal('window.saves')).toBe(1);
    } finally {if(cdp){await cdp.send('Browser.close').catch(()=>{});cdp.close();}child.kill();await Promise.race([exited,sleep(3000)]);}
  },25000);
});

describe('source-backed backend schemas', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(fixtures,'published.json'),'utf8'));
  const csv = fs.readFileSync(path.join(fixtures,'analytics.csv'),'utf8');
  test('reads real appmsg_info/sent_info structure and distinguishes likes from 在看', () => {
    const articles=publishedArticles(raw); expect(articles[0].id).toBe('1234_1');
    expect(articles[0].metrics.map((m:any)=>[m.label,m.value])).toEqual([['readers',123],['likes',6]]);
    expect(articles[0].published_at).toBe(new Date(1793433600*1000).toISOString());
  });
  test('HTML publish_page assignment parsed as data without executing scripts', () => {
    expect(parsePublishPage(`<script>var publish_page = ${JSON.stringify(raw)};throw new Error('do not execute')</script>`)).toEqual(raw);
  });
  test('creation time and hypothetical appmsgex schema are rejected', () => {
    expect(()=>publishedArticles({publish_list:[{publish_info:{appmsgex:[{aid:'1',link:'x',create_time:1}]}}]})).toThrow();
  });
  test('CSV binds URL including article idx, with explicit window and percentage conversion', () => {
    const a=publishedArticles(raw)[0]; const metrics=csvMetrics(csv,a,{start:'2026-10-31',end:'2026-11-01'});
    expect(metrics.find(m=>m.label==='article_follows')?.value).toBe(3);
    expect(metrics.find(m=>m.label==='completion_rate')?.value).toBe(0.65);
    expect(metrics.some(m=>m.label==='impressions'||m.label==='account_follows')).toBe(false);
    const r=compatibleRecord({latest_confirmed:true,article:{...a,content:'完整正文'},metrics});
    expect(r.status).toBe('ok'); expect(r.metrics.article_follows).toMatchObject({scope:'article',value:3});
    expect(r.metrics.account_follows).toBeNull(); expect(r.metrics.impressions).toBeNull();
  });
  test('title-only and account aggregate rows never join to an article', () => {
    expect(csvMetrics('标题,阅读后关注人数\n桥接测试,99',publishedArticles(raw)[0],{start:'a',end:'b'})).toEqual([]);
  });
  test('multiple daily rows are not summed into unique readers or averaged rates', () => {
    expect(csvMetrics(csv+'\n'+csv.split('\n')[1],publishedArticles(raw)[0],{start:'a',end:'b'})).toEqual([]);
  });
  test('quoted CSV, BOM, CRLF, tab and escaped quotes parse correctly', () => {
    expect(parseCsv('\uFEFFa,b\r\n"一,二","say ""hi"""')).toEqual([['a','b'],['一,二','say "hi"']]);
    expect(parseCsv('a\tb\n1\t2')).toEqual([['a','b'],['1','2']]);
  });
  test('unreadable body or unconfirmed latest gives unavailable with null metrics', () => {
    for(const input of [null,{latest_confirmed:false,article:{content:'x'}},{latest_confirmed:true,article:{...publishedArticles(raw)[0],content:''}}]) {
      const r=compatibleRecord(input); expect(r.status).toBe('unavailable'); expect(Object.values(r.metrics).every(v=>v===null)).toBe(true);
    }
  });
  test('ambiguous/unknown metric scope, windows, recommendation and account follows stay null', () => {
    const a=publishedArticles(raw)[0]; const r=compatibleRecord({latest_confirmed:true,article:{...a,content:'正文'},metrics:[
      {label:'article_follows',value:99,scope:'account',window:'day',source:'account'},
      {label:'impressions',value:77,scope:'recommendation_reads',window:'day',source:'wrong'},
      {label:'reads',value:42,scope:'article',article_id:a.id,source:'missing window'}
    ]}); expect(r.metrics.article_follows).toBeNull(); expect(r.metrics.impressions).toBeNull(); expect(r.metrics.reads).toBeNull();
  });
  test('draft API authentication errors and unsupported schema are not empty successful lists', () => {
    expect(()=>draftRecords({base_resp:{ret:200003}})).toThrow();
    expect(draftRecords({base_resp:{ret:0},app_msg_info:{item:[{app_id:42,multi_item:[{title:'t',content:'c'}]}]}})[0]?.id).toBe('42');
  });
  test('actual BrowserDriver.latest attempts authenticated backend list/export and merges CSV before public fallback', async()=>{
    const home=new Window({url:'https://mp.weixin.qq.com/cgi-bin/home?token=fixture'});
    const page=new Window({url:'https://mp.weixin.qq.com/s?__biz=fixture&mid=1234&idx=1'});
    page.document.body.innerHTML='<h1 id="activity-name">桥接测试</h1><div id="js_content"><p>最新文章完整正文</p></div><span id="readNum">200</span>';
    (page.document.querySelector('#readNum') as any).getClientRects=()=>[{}];
    (home as any).wx = {commonData:{data:{nick_name:'测试公众号'}}};
    const calls:string[]=[];
    const cdp={close(){},send:async(method:string,params:any,opts:any)=>{
      if(method==='Target.createTarget')return{targetId:'article'};
      if(method==='Target.attachToTarget')return{sessionId:'article'};
      if(method==='Target.closeTarget')return{};
      if(method==='Page.setWebLifecycleState' || method==='Page.bringToFront')return {};
      if(method!=='Runtime.evaluate')throw new Error(method);
      const win=opts.sessionId==='article'?page:home;
      const fetchLocal=async(url:string)=>{calls.push(url);const u=new URL(url);expect(u.searchParams.get('token')).toBe('fixture');
        if(u.pathname==='/cgi-bin/appmsgpublish')return new Response(`<script>var publish_page = ${JSON.stringify(raw)};</script>`);
        if(u.pathname==='/misc/appmsganalysis')return new Response(csv);
        throw new Error('Unexpected read endpoint');};
      const fn=new Function('document','location','getComputedStyle','fetch','window','return ('+params.expression+')');
      return {result:{value:await fn(win.document,win.location,win.getComputedStyle.bind(win),fetchLocal,win)}};
    }};
    const driver=new BrowserDriver(path.join(temp(),'never-created'), 10000, '测试公众号');
    (driver as any).session={cdp,sessionId:'home',targetId:'home'};
    try{
      const r=compatibleRecord(await driver.latest());expect(r.status).toBe('ok');expect(r.metrics.article_follows).toMatchObject({value:3});
      expect(r.metrics.reads).toMatchObject({value:160});expect(calls).toHaveLength(2);
      expect(calls.some(u=>u.includes('action=report')&&u.includes('download=1'))).toBe(true);
      expect(calls.every(u=>!u.includes('useranalysis'))).toBe(true);
    }finally{driver.close();await home.happyDOM.close();await page.happyDOM.close();}
  });
});

describe('targeted image repair',()=>{
  function nativeEvidence() {
    const item=JSON.parse(fs.readFileSync(path.join(fixtures,'targeted-native-figure.json'),'utf8')) as {before:Draft;after:Draft};
    const before=item.before,after=structuredClone(item.after),source=after.imageDimensions![1]!.src;
    // This control isolates the observed target-figure rewrite. The unmodified
    // fixture still contains the observed unrelated root/image changes.
    for(const key of ['content','computedHtml'] as const){
      const a=load(before[key]!,null,false),b=load(after[key]!,null,false),oldRoot=a('[id="nice"]')[0]!;
      const index=a('section').toArray().indexOf(oldRoot),newRoot=b('section').toArray()[index]!;
      newRoot.attribs={...oldRoot.attribs};b('img').first().replaceWith(a.html(a('img')[0]!));after[key]=b.html();
    }
    return {before,after,original:item.after,source};
  }
  test('observed native figure is accepted only when all outside changes are absent',()=>{
    const {before,after,original,source}=nativeEvidence();
    expect(()=>assertRepairedSnapshot(before,original,'WECHATIMGPH_2',1,source)).toThrow('protected content');
    expect(()=>assertRepairedSnapshot(before,after,'WECHATIMGPH_2',1,source)).not.toThrow();
    for(const changed of [
      {...after,figureVisibility:undefined},
      {...after,figureVisibility:after.figureVisibility!.map((v,i)=>i===1?{...v,caption:false}:v)},
      {...after,figureVisibility:after.figureVisibility!.map((v,i)=>i===1?{...v,captionStyles:{...v.captionStyles,color:'red'}}:v)},
      {...after,imageDimensions:after.imageDimensions!.map((v,i)=>i===1?{...v,loaded:false}:v)},
      {...after,content:after.content.replace('<figcaption','<span hidden>extra</span><figcaption')},
      {...after,content:after.content.replace('text-align: center;','display: none; text-align: center;')},
      {...after,content:after.content.replace('data-aistatus="1"','data-aistatus="9"')},
      {...after,computedHtml:after.computedHtml!.replace('width: 100%; margin: 8px 0px 0px; color: rgb(116','position: absolute; width: 100%; margin: 8px 0px 0px; color: rgb(116')},
    ])expect(()=>assertRepairedSnapshot(before,changed,'WECHATIMGPH_2',1,source)).toThrow();
  });
  async function setupRepair() {
    const article=await prepare(),placeholder='WECHATIMGPH_2',source='https://mmbiz.qpic.cn/repaired/0';
    let n=0;const content=savedHtml(article).replace(/<img\b[^>]*>/g,tag=>++n===2?placeholder:tag);
    const before:Draft={id:'repair-42',title:article.title,url:'https://mp.weixin.qq.com/editor?appmsgid=repair-42',content,computedHtml:content,summary:'摘要',author:'作者',metadata:{cover:'cover',crop:{x:0}}};
    const repaired=content.replace(placeholder,`<img src="${source}">`);
    const after:Draft={...before,content:repaired,computedHtml:repaired,imageDimensions:[{src:'https://mmbiz.qpic.cn/fixture.png',currentSrc:'https://mmbiz.qpic.cn/fixture.png',width:900,height:400,loaded:true},{src:source,currentSrc:source,width:900,height:1080,loaded:true}]};
    const data:any={account_name:'测试公众号',before_drafts:[before],after_drafts:[after],repair_after:after,repair_source:source};
    const driver=new FixtureDriver(data),store=new MemoryStore();
    const inspect=await inspectRepair(driver,article,'warm',before.id,placeholder);
    const run=(a=article)=>repairImageOperation(store,driver,a,'repair-op','warm',before.id,placeholder,inspect.expected_snapshot_hash,inspect.expected_package_hash);
    return {article,placeholder,source,before,after,data,driver,store,inspect,run};
  }
  test('explicit repair preserves the entire snapshot and repeated calls never upload or save again',async()=>{
    const f=await setupRepair();
    expect(await f.run()).toMatchObject({status:'saved',draft_id:'repair-42'});
    expect(f.store.get('repair-op')?.repair?.uploaded?.source).toBe(f.source);
    expect(await f.run()).toMatchObject({status:'saved'});
    expect(f.driver.calls).toMatchObject({repair:1,repairSave:1,save:0,update:0});
  });
  test.each(['text','style','link','other-image','metadata','unloaded','wrong-source'])('rejects protected %s drift before save',async kind=>{
    const f=await setupRepair();let after=structuredClone(f.after);
    if(kind==='text')after.content+='改动';
    if(kind==='style')after.computedHtml=after.computedHtml!.replace('style="','style="color:red;');
    if(kind==='link')after.content+='<a href="https://example.org">链接</a>';
    if(kind==='other-image')after.content=after.content.replace('https://mmbiz.qpic.cn/fixture.png','https://mmbiz.qpic.cn/other.png');
    if(kind==='metadata')after.metadata={cover:'changed'};
    if(kind==='unloaded')after.imageDimensions![1]!.loaded=false;
    if(kind==='wrong-source')after.imageDimensions![1]!.currentSrc='https://mmbiz.qpic.cn/other/0';
    f.data.repair_after=after;
    expect(await f.run()).toMatchObject({status:'uncertain',save_state:'pending_confirmation'});
    expect(f.driver.calls.repairSave).toBe(0);
    expect(f.store.get('repair-op')?.repair?.uploaded).toBeDefined();
    await f.run();expect(f.driver.calls.repair).toBe(1);
  });
  test.each(['server','editor'])('concurrent %s change stops before save and never retries upload',async kind=>{
    const f=await setupRepair();
    if(kind==='server')f.data.repair_server={...f.before,content:f.before.content.replace('style="','style="font-weight:900;')};
    else f.data.repair_final={...f.after,metadata:{cover:'new'}};
    expect((await f.run()).status).toBe('uncertain');expect(f.driver.calls.repairSave).toBe(0);
    expect((await f.run()).status).toBe('uncertain');expect(f.driver.calls.repair).toBe(1);
  });
  test('only the exact verified uploaded autosave is accepted',async()=>{
    const f=await setupRepair();f.data.repair_server=f.after;
    expect((await f.run()).status).toBe('saved');expect(f.driver.calls.repairSave).toBe(1);
    const g=await setupRepair();g.data.repair_server={...g.after,computedHtml:g.after.computedHtml!.replace('style="','style="color:red;')};
    expect((await g.run()).status).toBe('uncertain');expect(g.driver.calls.repairSave).toBe(0);
  });
  test('timeout only reconciles original repair without another click',async()=>{
    const f=await setupRepair();f.data.repair='timeout';
    expect((await f.run()).status).toBe('uncertain');
    expect((await f.run()).status).toBe('saved');
    expect(f.driver.calls).toMatchObject({repair:1,repairSave:1});
  });
  test('an unresolved operation for the same account and draft blocks a new repair ID',async()=>{
    const f=await setupRepair();f.data.repair_server={...f.before,summary:'并发修改'};
    expect((await f.run()).status).toBe('uncertain');
    await expect(repairImageOperation(f.store,f.driver,f.article,'new-id','warm',f.before.id,f.placeholder,f.inspect.expected_snapshot_hash,f.inspect.expected_package_hash)).rejects.toMatchObject({code:'OPERATION_PENDING'});
    expect(f.driver.calls).toMatchObject({repair:1,repairSave:0});
  });
  test('live repair is disabled before reading or writing existing execution evidence',async()=>{
    const f=await setupRepair(),dir=temp(),execution=path.join(dir,'executions','repair-lost.json');
    fs.mkdirSync(path.dirname(execution),{recursive:true});fs.writeFileSync(execution,'{"historical":true}');
    const options=parseArgs(['repair-image','--markdown',articlePath,'--title','桥接测试','--theme','warm','--account-name','测试公众号','--draft-id',f.before.id,'--placeholder',f.placeholder,'--operation-id','repair-lost','--expected-snapshot-hash',f.inspect.expected_snapshot_hash,'--expected-package-hash',f.inspect.expected_package_hash,'--state-dir',dir]);
    expect(await runBridge(options)).toMatchObject({status:'failed',save_state:'not_attempted',error:{code:'LIVE_REPAIR_DISABLED'},connection_cleanup:{status:'not_needed'}});
    expect(fs.readFileSync(execution,'utf8')).toBe('{"historical":true}');
    expect(fs.existsSync(path.join(dir,'operations'))).toBe(false);expect(fs.existsSync(path.join(dir,'bridge.lock'))).toBe(false);
  });
  test('simulated repair refuses disk stores without changing historical bytes',async()=>{
    const f=await setupRepair(),dir=temp(),store=new DiskStore(dir),id='historical-repair';
    const original:any={operation_id:id,mode:'repair-image',fingerprint:'history',account_name:'测试公众号',title:f.before.title,body:'',image_count:1,status:'uncertain',save_state:'pending_confirmation',phase:'prepared',draft_id:f.before.id,url:null,baseline:[f.before.id],images:[],error:null};
    store.put(original);
    const opFile=path.join(dir,'operations',createHash('sha256').update(id).digest('hex')+'.json'),before=fs.readFileSync(opFile,'utf8');
    await expect(repairImageOperation(store,f.driver,f.article,'new-repair','warm',f.before.id,f.placeholder,f.inspect.expected_snapshot_hash,f.inspect.expected_package_hash)).rejects.toMatchObject({code:'SIMULATION_STORE_REFUSED'});
    await expect(reconcileOperation(store,f.driver,store.get(id)!)).rejects.toMatchObject({code:'SIMULATION_STORE_REFUSED'});
    expect(fs.readFileSync(opFile,'utf8')).toBe(before);expect(f.driver.calls.repair).toBe(0);
  });
  test('simulated publish and update cannot reconcile into a disk store',async()=>{
    const f=await setupRepair(),dir=temp(),store=new DiskStore(dir),id='historical-update';
    const original:any={operation_id:id,mode:'update',fingerprint:'history',account_name:'测试公众号',title:f.before.title,body:'',image_count:1,status:'uncertain',save_state:'pending_confirmation',phase:'prepared',draft_id:f.before.id,url:null,baseline:[f.before.id],images:[],error:null};
    store.put(original);
    const opFile=path.join(dir,'operations',createHash('sha256').update(id).digest('hex')+'.json'),before=fs.readFileSync(opFile,'utf8');
    await expect(reconcileOperation(store,f.driver,store.get(id)!)).rejects.toMatchObject({code:'SIMULATION_STORE_REFUSED'});
    await expect(updateOperation(store,f.driver,f.article,'new-update','warm',f.before.id,'a'.repeat(64))).rejects.toMatchObject({code:'SIMULATION_STORE_REFUSED'});
    await expect(publishOperation(store,f.driver,f.article,'new-publish','warm')).rejects.toMatchObject({code:'SIMULATION_STORE_REFUSED'});
    expect(fs.readFileSync(opFile,'utf8')).toBe(before);
  });
  test.each(['prepared','saving'])('earlier uncertain update in %s blocks fixture repair without changing the original record',async phase=>{
    const f=await setupRepair(),oldId='original-update',store=new MemoryStore();
    const original={operation_id:oldId,mode:'update',update_mode:'content',fingerprint:'original',account_name:'测试公众号',title:f.before.title,body:'',image_count:1,status:'uncertain',save_state:'pending_confirmation',phase,draft_id:f.before.id,url:null,baseline:[f.before.id],images:[],error:{code:'IMAGE_CONTENT_UNCONFIRMED',message:'fixture'},edit_error:{code:'IMAGE_CONTENT_UNCONFIRMED',message:'fixture'},after_upload:{draft:f.after,uploadedSources:[f.source]}} as any;
    store.put(original);const before=store.get(oldId);
    await expect(repairImageOperation(store,f.driver,f.article,'new-repair','warm',f.before.id,f.placeholder,f.inspect.expected_snapshot_hash,f.inspect.expected_package_hash)).rejects.toMatchObject({code:'OPERATION_PENDING'});
    expect(store.get(oldId)).toEqual(before);expect(f.driver.calls.repair).toBe(0);
  });
  test('a different unresolved update for the same draft blocks a new update before any read',async()=>{
    const f=await setupRepair(),store=new MemoryStore();
    const reads=f.driver.calls.readDraft;
    store.put({operation_id:'earlier-update',mode:'update',fingerprint:'x',account_name:'测试公众号',title:f.before.title,body:'',image_count:1,status:'uncertain',save_state:'pending_confirmation',phase:'verifying',draft_id:f.before.id,url:null,baseline:[f.before.id],images:[],error:null});
    await expect(updateOperation(store,f.driver,f.article,'new-update','warm',f.before.id,'a'.repeat(64))).rejects.toMatchObject({code:'OPERATION_PENDING'});
    expect(f.driver.calls.readDraft).toBe(reads);expect(f.driver.calls.update).toBe(0);
  });
  test('missing operation with a surviving targeted update record blocks writes',async()=>{
    const f=await setupRepair(),dir=temp(),store=new DiskStore(dir),id='orphaned-update';
    const driver=Object.create(f.driver) as FixtureDriver;
    Object.defineProperty(driver,'simulated',{value:false}); // non-network stub exercises the real-store guard
    fs.mkdirSync(path.join(dir,'deliveries',id),{recursive:true});
    fs.writeFileSync(path.join(dir,'deliveries',id,'request.json'),JSON.stringify({operation_id:id,mode:'update',draft_id:f.before.id}));
    const reads=f.driver.calls.readDraft;
    await expect(updateOperation(store,driver,f.article,'new-update','warm',f.before.id,'a'.repeat(64))).rejects.toMatchObject({code:'OPERATION_PENDING'});
    expect(driver.calls.readDraft).toBe(reads);expect(driver.calls.update).toBe(0);
    expect(store.orphanedUpdateHistory(f.before.id,'测试公众号',id)).toBe(true);
    fs.writeFileSync(path.join(dir,'deliveries',id,'request.json'),JSON.stringify({operation_id:id,mode:'update',draft_id:'different-draft'}));
    expect(store.orphanedUpdateHistory(f.before.id,'测试公众号','new-update')).toBe(false);
    fs.writeFileSync(path.join(dir,'deliveries',id,'receipt.json'),JSON.stringify({publication:{draft_id:f.before.id,account_name:'测试公众号'}}));
    expect(store.orphanedUpdateHistory(f.before.id,'测试公众号','new-update')).toBe(true);
    fs.unlinkSync(path.join(dir,'deliveries',id,'receipt.json'));
    fs.writeFileSync(path.join(dir,'deliveries',id,'request.json'),JSON.stringify({operation_id:id,mode:'update',draft_id:null}));
    expect(store.orphanedUpdateHistory(f.before.id,'测试公众号','new-update')).toBe(true);
    fs.writeFileSync(path.join(dir,'deliveries',id,'request.json'),JSON.stringify({operation_id:id,mode:'update',draft_id:'different-draft'}));
    fs.mkdirSync(path.join(dir,'executions'),{recursive:true});
    fs.writeFileSync(path.join(dir,'executions',id+'.json'),JSON.stringify({operation_id:id,command:'update'}));
    expect(store.orphanedUpdateHistory(f.before.id,'测试公众号','new-update')).toBe(true);
    fs.writeFileSync(path.join(dir,'executions',id+'.json'),JSON.stringify({operation_id:id,command:'update',draft_id:f.before.id}));
    fs.writeFileSync(path.join(dir,'deliveries',id,'receipt.json'),JSON.stringify({publication:{draft_id:'different-draft',account_name:'另一个号'}}));
    expect(store.orphanedUpdateHistory(f.before.id,'测试公众号','new-update')).toBe(true);
  });
  test('same-ID update with orphaned execution is refused before connection',async()=>{
    const dir=temp(),id='lost-update',execution=path.join(dir,'executions',id+'.json');
    fs.mkdirSync(path.dirname(execution),{recursive:true});fs.writeFileSync(execution,JSON.stringify({operation_id:id,command:'update',draft_id:'42'}));
    const options=parseArgs(['update','--account-name','测试公众号','--markdown',articlePath,'--title','桥接测试','--theme','warm','--operation-id',id,'--draft-id','42','--expected-content-hash','a'.repeat(64),'--state-dir',dir]);
    const result=await runBridge(options);
    expect(result).toMatchObject({status:'uncertain',save_state:'pending_confirmation',error:{code:'OPERATION_HISTORY_MISSING'}});
    expect(fs.existsSync(path.join(dir,'operations'))).toBe(false);expect(fs.readFileSync(execution,'utf8')).toContain('"draft_id":"42"');
  });
  test('orphaned attempt history is checked independently and bound to its directory',()=>{
    const dir=temp(),store=new DiskStore(dir),id='orphaned-attempt',folder=path.join(dir,'deliveries',id),file=path.join(folder,'attempt.json');
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(file,JSON.stringify({operation_id:id,command:'update'}));
    expect(store.orphanedUpdateHistory('42','测试公众号','new-update')).toBe(true);
    fs.writeFileSync(file,JSON.stringify({operation_id:id,command:'publish'}));
    expect(store.orphanedUpdateHistory('42','测试公众号','new-update')).toBe(false);
    fs.writeFileSync(file,JSON.stringify({operation_id:'different',command:'publish'}));
    expect(()=>store.orphanedUpdateHistory('42','测试公众号','new-update')).toThrow('Attempt identity differs');
    fs.writeFileSync(file,'{broken');
    expect(()=>store.orphanedUpdateHistory('42','测试公众号','new-update')).toThrow('Cannot inspect prior delivery history safely');
  });
  test.each([null,'repair-42'])('unresolved repair with draft ID %s blocks ordinary updates',async draftId=>{
    const f=await setupRepair(),store=new MemoryStore();
    store.put({operation_id:'earlier-repair',mode:'repair-image',fingerprint:'x',account_name:'测试公众号',title:f.before.title,body:'',image_count:1,status:'uncertain',save_state:'pending_confirmation',phase:'prepared',draft_id:draftId,url:null,baseline:[],images:[],error:null});
    await expect(updateOperation(store,f.driver,f.article,'new-update','warm',f.before.id,'a'.repeat(64))).rejects.toMatchObject({code:'OPERATION_PENDING'});
    expect(f.driver.calls.update).toBe(0);
  });
  test.each([{phase:'prepared',code:'IMAGE_CONTENT_UNCONFIRMED'},{phase:'prepared',code:'TIMEOUT'},{phase:'saving',code:'CONTENT_CONFLICT'},{phase:'verifying',code:'CONTENT_CONFLICT'}])('original update $phase/$code cannot use the older resume path',async ({phase,code})=>{
    const f=await setupRepair(),store=new MemoryStore(),expected=draftContentFingerprint(f.before),id='original-update';
    const fp=createHash('sha256').update(stableJson({mode:'update',article:fingerprint(f.article,'warm'),draftId:f.before.id,expectedContentHash:expected,updateMode:'content'})).digest('hex');
    const op:any={operation_id:id,mode:'update',update_mode:'content',fingerprint:fp,account_name:'测试公众号',title:f.before.title,body:'',image_count:1,status:'uncertain',save_state:'pending_confirmation',phase,draft_id:f.before.id,url:null,baseline:[f.before.id],images:[],before_snapshot:f.before,after_upload:{draft:f.after,uploadedSources:[f.source]},expected_sequence:'fixture',error:{code,message:'fixture'},edit_error:{code,message:'fixture'}};
    store.put(op);
    await expect(updateOperation(store,f.driver,f.article,id,'warm',f.before.id,expected,'content',true)).rejects.toMatchObject({code:'RECOVERY_REFUSED'});
    expect(store.get(id)).toEqual(op);expect(f.driver.calls.update).toBe(0);
  });
  test('reconciling a historical repair is read-only and cannot certify uploaded bytes',async()=>{
    const f=await setupRepair(),dir=temp(),id='historical-repair',store=new DiskStore(dir);
    const op:any={operation_id:id,mode:'repair-image',fingerprint:'fixture',account_name:'测试公众号',title:f.before.title,body:'',image_count:1,status:'saved',save_state:'saved',phase:'verifying',draft_id:f.before.id,url:null,baseline:[f.before.id],images:[],error:null};
    store.put(op);const opFile=path.join(dir,'operations',createHash('sha256').update(id).digest('hex')+'.json'),before=fs.readFileSync(opFile,'utf8');
    fs.writeFileSync(path.join(dir,'connection.json'),JSON.stringify({mode:'cdp',endpoint:'ws://127.0.0.1:9'}));
    const check=spyOn(BrowserDriver.prototype,'check').mockImplementation(async function(this:BrowserDriver){this.accountName='测试公众号';});
    const read=spyOn(BrowserDriver.prototype,'readDraft').mockImplementation(async()=>structuredClone(f.after));
    try{
      const result=await runBridge(parseArgs(['reconcile','--operation-id',id,'--account-name','测试公众号','--state-dir',dir]));
      expect(result).toMatchObject({status:'uncertain',save_state:'pending_confirmation',live_verified:false,error:{code:'IMAGE_PROVENANCE_UNCONFIRMED'}});
      expect(fs.readFileSync(opFile,'utf8')).toBe(before);expect(fs.existsSync(path.join(dir,'executions'))).toBe(false);
    }finally{read.mockRestore();check.mockRestore();}
  });
  test('wrong package, stale snapshot, wrong account and duplicate placeholder stop before upload',async()=>{
    const f=await setupRepair();
    await expect(f.run({...f.article,html:f.article.html.replace('正文','错误正文')})).rejects.toMatchObject({code:'REPAIR_REFUSED'});
    const wrongImages=f.article.contentImages.map((image,index)=>index===1?{...image,localPath:f.article.contentImages[0]!.localPath}:image);
    await expect(f.run({...f.article,contentImages:wrongImages})).rejects.toMatchObject({code:'REPAIR_REFUSED'});
    f.data.before_drafts[0]={...f.before,summary:'changed'};
    await expect(f.run()).rejects.toMatchObject({code:'CONTENT_CONFLICT'});
    f.data.before_drafts[0]={...f.before,content:f.before.content+f.placeholder,computedHtml:f.before.computedHtml+f.placeholder};
    await expect(inspectRepair(f.driver,f.article,'warm',f.before.id,f.placeholder)).rejects.toMatchObject({code:'REPAIR_REFUSED'});
    f.driver.accountName='另一个号';
    await expect(f.run()).rejects.toMatchObject({code:'ACCOUNT_MISMATCH'});
    expect(f.driver.calls.repair).toBe(0);
  });
  test('CLI requires explicit account, package, snapshot, placeholder and draft ID',()=>{
    const common=['--markdown',articlePath,'--title','桥接测试','--theme','warm','--account-name','测试公众号','--draft-id','42','--placeholder','WECHATIMGPH_2'];
    expect(parseArgs(['inspect-repair',...common])).toMatchObject({command:'inspect-repair',draftId:'42'});
    const args=['repair-image',...common,'--operation-id','repair1','--expected-snapshot-hash','a'.repeat(64),'--expected-package-hash','b'.repeat(64)];
    expect(parseArgs([...args])).toMatchObject({command:'repair-image'});
    expect(()=>parseArgs(args.filter((_,i)=>i!==7 && i!==8))).toThrow();
    expect(()=>parseArgs(args.slice(0,-2))).toThrow();
    for(const command of ['check','latest','inspect-repair'])for(const id of ['../outside','..\\outside','valid-but-unrelated'])
      expect(()=>parseArgs([command,'--operation-id',id])).toThrow();
    for(const command of ['publish','update','reconcile','repair-image'])for(const id of ['../outside','..\\outside','/absolute'])
      expect(()=>parseArgs([command,'--operation-id',id])).toThrow();
  });
  test('CLI rejects traversal and real repair before any state directory or connection is created',async()=>{
    const f=await setupRepair(),dir=temp(),state=path.join(dir,'untouched');
    const traversal=await cli(['check','--operation-id','../outside','--state-dir',state]);
    expect(traversal.result).toMatchObject({status:'failed',error:{code:'INVALID_INPUT'}});
    expect(fs.existsSync(state)).toBe(false);
    const attempted=await cli(['repair-image','--markdown',articlePath,'--title','桥接测试','--theme','warm','--account-name','测试公众号','--draft-id',f.before.id,'--placeholder',f.placeholder,'--operation-id','live-disabled','--expected-snapshot-hash',f.inspect.expected_snapshot_hash,'--expected-package-hash',f.inspect.expected_package_hash,'--state-dir',state]);
    expect(attempted.result).toMatchObject({status:'failed',save_state:'not_attempted',error:{code:'LIVE_REPAIR_DISABLED'}});
    expect(fs.existsSync(state)).toBe(false);
  },15000);
  test('inspection and repair CLI operate with fixture and never create state',async()=>{
    const f=await setupRepair(),dir=temp(),fixture=path.join(dir,'fixture.json'),state=path.join(dir,'no-state');
    fs.writeFileSync(fixture,JSON.stringify(f.data));
    const common=['--markdown',articlePath,'--title','桥接测试','--theme','warm','--account-name','测试公众号','--draft-id',f.before.id,'--placeholder',f.placeholder,'--dry-run','--fixture',fixture,'--state-dir',state];
    const inspected=await cli(['inspect-repair',...common]);
    expect(inspected.result).toMatchObject({status:'dry_run',simulation:{draft_id:f.before.id,expected_package_hash:f.inspect.expected_package_hash}});
    const result=await cli(['repair-image',...common,'--operation-id','cli-repair','--expected-snapshot-hash',inspected.result.simulation.expected_snapshot_hash,'--expected-package-hash',inspected.result.simulation.expected_package_hash]);
    expect(result.result).toMatchObject({status:'dry_run',simulated_status:'saved',draft_id:null,live_verified:false});
    expect(fs.existsSync(state)).toBe(false);
  },15000);
  test('live BrowserDriver repair refuses before any draft read or upload',async()=>{
    const dir=temp();fs.writeFileSync(path.join(dir,'connection.json'),JSON.stringify({mode:'cdp',endpoint:'ws://127.0.0.1:9'}));
    const driver=new BrowserDriver(dir, 1000, '测试公众号'),read=spyOn(driver,'readDraft').mockImplementation(async()=>{throw new Error('unexpected read');});
    try{
      await expect(driver.repairImage({} as any,async()=>{},async()=>{})).rejects.toMatchObject({code:'LIVE_REPAIR_DISABLED'});
      expect(read).toHaveBeenCalledTimes(0);
    }finally{read.mockRestore();driver.close();}
  });

});

describe('save verification and duplicate protection', () => {
  test('saved requires a unique new draft with matching body/images; cached call does no save/read', async () => {
    const a=await prepare(); const driver=new FixtureDriver({account_name:"测试公众号",uploaded_image_sources:["https://mmbiz.qpic.cn/fixture.png","https://mmbiz.qpic.cn/fixture.png"],save:'ok',save_result:{draft_id:'new-42'},after_drafts:[savedDraft(a)]}); const store=new MemoryStore();
    const first=await publishOperation(store,driver,a,'op1','warm'); expect(first.status).toBe('saved'); expect(first.live_verified).toBe(false);
    const count={...driver.calls}; expect((await publishOperation(store,driver,a,'op1','warm')).status).toBe('saved'); expect(driver.calls).toEqual(count);
  });
  test.each(['failed','timeout','before_failure'])('%s preserves uncertain and retry only reconciles', async mode => {
    const a=await prepare(); const driver=new FixtureDriver({account_name:"测试公众号",uploaded_image_sources:["https://mmbiz.qpic.cn/fixture.png","https://mmbiz.qpic.cn/fixture.png"],save:mode,save_result:{draft_id:'new-42'}}); const store=new MemoryStore();
    expect((await publishOperation(store,driver,a,'op2','warm')).status).toBe('uncertain');
    expect((await publishOperation(store,driver,a,'op2','warm')).status).toBe('uncertain'); expect(driver.calls.save).toBe(1);
  });
  test('timeout followed by readback completion resolves saved without a second save', async () => {
    const a=await prepare(); const driver=new FixtureDriver({account_name:"测试公众号",uploaded_image_sources:["https://mmbiz.qpic.cn/fixture.png","https://mmbiz.qpic.cn/fixture.png"],save:'timeout',after_drafts:[savedDraft(a)]}); const store=new MemoryStore();
    await publishOperation(store,driver,a,'op3','warm'); expect((await reconcileOperation(store,driver,store.get('op3')!)).status).toBe('saved'); expect(driver.calls.save).toBe(1);
  });
  test.each(['old','wrong-body','missing-image','ambiguous','empty-id'])('%s never produces false saved', async kind => {
    const a=await prepare(); const d=savedDraft(a); let before:any[]=[],after:any[]=[d],id=d.id;
    if(kind==='old')before=[d]; if(kind==='wrong-body')after=[{...d,content:'wrong'}]; if(kind==='missing-image')after=[{...d,content:d.content.replace(/<img\b[^>]*>/,'')}];
    if(kind==='ambiguous')after=[d,{...d}]; if(kind==='empty-id')id='';
    const result=await publishOperation(new MemoryStore(),new FixtureDriver({account_name:"测试公众号",uploaded_image_sources:["https://mmbiz.qpic.cn/fixture.png","https://mmbiz.qpic.cn/fixture.png"],before_drafts:before,after_drafts:after,save_result:{draft_id:id}}),a,'false-'+kind,'warm'); expect(result.status).toBe('uncertain');
  });
  test('reusing operation ID for different theme/content is rejected', async () => {
    const a=await prepare(); const d=new FixtureDriver({account_name:"测试公众号",uploaded_image_sources:["https://mmbiz.qpic.cn/fixture.png","https://mmbiz.qpic.cn/fixture.png"],save_result:{draft_id:'new-42'},after_drafts:[savedDraft(a)]}); const s=new MemoryStore(); await publishOperation(s,d,a,'conflict','warm');
    await expect(publishOperation(s,d,a,'conflict','cool')).rejects.toThrow('different content');
  });
  test('actual save helper clicks with submit and waits for new ID', async () => {
    const {win,session}=domSession(); let durable=false;
    win.document.querySelector('button')!.addEventListener('click',()=>{expect(durable).toBe(true);win.history.replaceState({},'', '?appmsgid=42');});
    expect((await saveDraftVerified(session,true,async()=>{durable=true;},200)).draft_id).toBe('42'); await win.happyDOM.close();
  });
  test('click alone, failure toast, existing ID, disabled button and submit=false cannot save', async () => {
    for (const kind of ['click-only','failure','existing','disabled','no-submit']) {
      const {win,session}=domSession(undefined,kind==='existing'?'https://mp.weixin.qq.com/editor?appmsgid=old':'https://mp.weixin.qq.com/editor');
      if(kind==='failure')win.document.body.innerHTML+='<div class="js_tips">保存失败</div>';
      if(kind==='disabled')(win.document.querySelector('button') as any).disabled=true;
      await expect(saveDraftVerified(session,kind!=='no-submit',async()=>{},20)).rejects.toThrow(); await win.happyDOM.close();
    }
  });
});

describe('existing draft formatting updates', () => {
  const original = (a:PreparedArticle): Draft => ({...savedDraft(a,'42073'),summary:'原摘要',author:'原作者',metadata:{thumb_url:'https://mmbiz.qpic.cn/cover',crop:{x:0},original:1}});
  const restyle = (a:PreparedArticle): PreparedArticle => ({...a,html:a.html.replace(/(<strong\b[^>]*>)([\s\S]*?)(<\/strong>)/g,'$1<span style="color:#aa3300;font-weight:700">$2</span>$3')});
  test('only verified natural dimensions may be added to unchanged image nodes',()=>{
    const src='https://mmbiz.qpic.cn/image/640', before=`<p>A<img src="${src}" style="width:100%" data-crop="0">B</p>`;
    const current:Draft={id:'42',title:'t',url:'https://mp.weixin.qq.com/',content:before.replace('<img ','<img data-w="900" data-ratio="1.2" '),imageDimensions:[{src,currentSrc:src,width:900,height:1080,loaded:true}]};
    const fingerprint=draftImageNodeFingerprint(before),check=(d:Draft)=>compatibleDraftImageNodes(before,d,fingerprint);
    expect(check(current)).toBe(true);
    for(const d of [
      {...current,imageDimensions:undefined},
      {...current,imageDimensions:[{...current.imageDimensions![0]!,loaded:false}]},
      {...current,imageDimensions:[{...current.imageDimensions![0]!,currentSrc:src+'?different'}]},
      {...current,imageDimensions:[{...current.imageDimensions![0]!,height:900}]},
      {...current,content:current.content.replace('data-w="900"','data-w="901"')},
      {...current,content:current.content.replace('data-crop="0"','data-crop="1"')},
      {...current,content:current.content.replace('width:100%','width:90%')},
      {...current,content:current.content.replace(src,src+'other')},
    ])expect(check(d)).toBe(false);
    expect(compatibleDraftImageNodes(before.replace('data-crop="0"','data-crop="9"'),current,fingerprint)).toBe(false);
    const existing=before.replace('<img ','<img data-w="800" ');
    expect(compatibleDraftImageNodes(existing,{...current,content:current.content.replace('data-w="900"','data-w="900"')},draftImageNodeFingerprint(existing))).toBe(false);
  });
  test('readback accepts loaded dimension additions and historical missing evidence stays uncertain',async()=>{
    const a=await prepare(),d=original(a),target=prepareDraftUpdate(a,d),src='https://mmbiz.qpic.cn/fixture.png';
    const content=target.html.replace('<img ','<img data-w="900" data-ratio="1.2" ');
    const dimensions=[0,1].map(()=>({src,currentSrc:src,width:900,height:1080,loaded:true}));
    const store=new MemoryStore(),driver=new FixtureDriver({account_name:'测试公众号',before_drafts:[d],after_drafts:[{...d,content,imageDimensions:dimensions}]});
    expect((await updateOperation(store,driver,a,'dimension-readback','warm',d.id,draftContentFingerprint(d))).status).toBe('saved');
    const op=store.get('dimension-readback')!;delete op.before_snapshot;op.status='uncertain';op.save_state='pending_confirmation';store.put(op);
    expect((await updateOperation(store,driver,a,'dimension-readback','warm',d.id,draftContentFingerprint(d))).status).toBe('uncertain');
    expect(driver.calls.update).toBe(1);
  });
  test('semantic CAS ignores styles and runtime attributes but binds title/text/order/src/summary/author/cover',async()=>{
    const a=await prepare(),d=original(a),h=draftContentFingerprint(d);
    const decorated={...d,content:d.content.replace('<img ','<img data-imgqrcoded="1" ').replace('<p','<p style="color:red"')};
    expect(draftContentFingerprint(decorated)).toBe(h);
    expect(draftContentFingerprint({...d,metadata:{original:1,crop:{x:0},thumb_url:'https://mmbiz.qpic.cn/cover'}})).toBe(h);
    for(const changed of [{...d,title:'新标题'},{...d,content:d.content+'新内容'}, {...d,content:d.content.replace('https://mmbiz.qpic.cn/fixture.png','https://mmbiz.qpic.cn/changed.png')},
      {...d,summary:'新摘要'},{...d,author:'其他作者'},{...d,metadata:{thumb_url:'different'}}])expect(draftContentFingerprint(changed)).not.toBe(h);
    expect(draftVisibleIdentity('<p>A<img src="https://x/a?b=2&amp;a=1"/>B</p>')).toEqual(draftVisibleIdentity('<p><b>A</b><img src="https://x/a?a=1&amp;b=2" data-imgqrcoded="1">B</p>'));
    expect(draftVisibleIdentity('<p>A<img src="https://x/a">B</p>')).not.toEqual(draftVisibleIdentity('<p>AB<img src="https://x/a"></p>'));
  });
  test('reuse complete server image nodes and reject text/title/image-position changes',async()=>{
    const a=await prepare(),d=original(a);
    d.content=d.content.replace(/<img /g,'<img data-imgqrcoded="1" data-server="keep-me" ');
    const target=prepareDraftUpdate(a,d);
    expect(draftVisibleIdentity(target.html)).toEqual(draftVisibleIdentity(d.content));
    expect(draftImageNodeFingerprint(target.html)).toBe(draftImageNodeFingerprint(d.content));
    expect(target.html.match(/data-server="keep-me"/g)).toHaveLength(2);
    expect(target.html).not.toContain('WECHATIMGPH');
    for(const change of [{...a,title:'other'},{...a,html:a.html.replace('</body>','新内容</body>')}])expect(()=>prepareDraftUpdate(change,d)).toThrow();
  });
  test('pure bold/color/layout changes get separate operation and style fingerprints',async()=>{
    const a=await prepare();
    const b={...a,html:a.html.replace('<strong','<strong style="color:red"')};
    expect(fingerprint(b,'warm')).not.toBe(fingerprint(a,'warm'));
    expect(draftStyleFingerprint(b.html)).not.toBe(draftStyleFingerprint(a.html));
    expect(fingerprint({...a,layout:{accent:'red'}} as any,'warm')).not.toBe(fingerprint({...a,layout:{accent:'blue'}} as any,'warm'));
    expect(fingerprint({...a,styleDigest:'new-css'},'warm')).not.toBe(fingerprint(a,'warm'));
    expect(draftStyleFingerprint('<b style="color:red;font-weight:700">a</b>')).toBe(draftStyleFingerprint('<b style="font-weight:700; color:red;">a</b>'));
  });
  test('ProseMirror fake images and trailing breaks are excluded from snapshot/copy/preparation',async()=>{
    const a=await prepare(),d=original(a);
    const noisy=d.content.replace(/(<img\b[^>]*>)/g,'$1<img class="ProseMirror-separator" alt=""><br class="ProseMirror-trailingBreak">').replace(/<section/g,'<section contenteditable="false" nodeleaf=""');
    expect((noisy.match(/<img\b/g)||[]).length).toBe(4);
    expect(draftContentFingerprint({...d,content:noisy})).toBe(draftContentFingerprint(d));
    const target=prepareDraftUpdate(a,{...d,content:noisy});
    expect((target.html.match(/<img\b/g)||[]).length).toBe(2);expect(target.html).not.toContain('ProseMirror-');expect(target.html).not.toContain('contenteditable');
    const {win,session}=domSession('<textarea id="title">桥接测试</textarea><input id="author" value="作者"><textarea id="js_description">摘要</textarea><div class="rich_media_content"><div class="ProseMirror">'+noisy+'</div></div>','https://mp.weixin.qq.com/editor?appmsgid=42');
    const snapshot=await readDraftEditorSnapshot(session,'42');
    expect((snapshot.content.match(/<img\b/g)||[]).length).toBe(2);expect(snapshot.content).not.toContain('trailingBreak');expect(snapshot.content).not.toContain('contenteditable');
    expect(draftVisibleIdentity(snapshot.content)).toEqual(draftVisibleIdentity(d.content));await win.happyDOM.close();
  });
  test('WeChat blockquote count widget is excluded before parsing and from cloned editor snapshots',async()=>{
    const quote='<blockquote style="background-color:#f0f6f2;border-left:3px solid #327858"><p style="color:#294137;font-size:16px;line-height:1.85">请保留原文出处，不要猜日期。</p></blockquote>';
    const body='<p style="color:#222;font-size:16px">正文</p>'+quote+'<p>结束。</p>';
    const {win,session}=domSession('<textarea id="title">桥接测试</textarea><input id="author" value="作者"><textarea id="js_description">摘要</textarea><div class="rich_media_content"><div class="ProseMirror">'+body+'</div></div>','https://mp.weixin.qq.com/editor?appmsgid=42');
    try {
      const baseline=await readDraftEditorSnapshot(session,'42'),editor=win.document.querySelector('.rich_media_content .ProseMirror')!;
      const widget=win.document.createElement('p'),message=win.document.createElement('section');
      widget.className='ProseMirror-widget';widget.setAttribute('contenteditable','false');
      message.className='weui-desktop-msg_blockquote weui-desktop-msg weui-desktop-msg_temp weui-desktop-msg_mini';
      message.innerHTML='<section class="weui-desktop-msg__inner"><section class="weui-desktop-msg__bd"><h4 class="weui-desktop-msg__title">引用字数：<span class="js_blockquote_tips_len">403</span>/300（单次引用不得超过300字，避免不合理引用）</h4></section></section>';
      widget.append(message);editor.insertBefore(widget,editor.querySelector('blockquote'));
      const serialized=editor.innerHTML;
      expect(serialized).toContain('<p class="ProseMirror-widget" contenteditable="false"><section');
      expect(cleanDraftHtml(serialized)).toBe(cleanDraftHtml(body));
      expect(draftVisibleIdentity(serialized)).toEqual(draftVisibleIdentity(body));
      expect(draftContentFingerprint({...baseline,content:serialized})).toBe(draftContentFingerprint(baseline));
      expect(draftStyleFingerprint(serialized)).toBe(draftStyleFingerprint(body));
      const snapshot=await readDraftEditorSnapshot(session,'42');
      expect(snapshot.content).toBe(baseline.content);
      expect(snapshot.computedHtml).toBe(baseline.computedHtml);
      expect(draftStyleSummary(snapshot.computedHtml)).toEqual(draftStyleSummary(baseline.computedHtml));
      expect(snapshot.content).toContain(quote);
      expect(editor.contains(widget)).toBe(true);expect(widget.textContent).toContain('403');
      expect(editor.querySelector('blockquote')!.outerHTML).toBe(quote);
    } finally {await win.happyDOM.close();}
  });
  test('blockquote count filtering preserves author text and nonmatching widget structures',()=>{
    const note='<p contenteditable="false" class="ProseMirror-widget"><section class="weui-desktop-msg_blockquote"><h4>引用字数：<span class="js_blockquote_tips_len">403</span>/300（单次引用不得超过300字，避免不合理引用）</h4></section></p>';
    const quote='<blockquote style="border-left:3px solid #327858"><p>真实引用正文</p></blockquote>';
    const author='<p class="weui-desktop-msg_blockquote">作者讨论引用字数：<span class="js_blockquote_tips_len">403</span>/300。</p>';
    for(const html of [author+quote,note.replace(' class="ProseMirror-widget"','')+quote,note.replace('contenteditable="false"','contenteditable="true"')+quote,
      note.replace('contenteditable="false"','')+quote,note.replace('weui-desktop-msg_blockquote','author-note')+quote,note.replace('js_blockquote_tips_len','author-count')+quote,note+'<p>中间的作者正文</p>'+quote]){
      const cleaned=cleanDraftHtml(html);
      expect(draftVisibleIdentity(cleaned).text).toContain('引用字数：403/300');
      expect(cleaned).toContain(quote);
    }
  });
  test('snapshot retains the painted ancestor backdrop when WeChat clears the body background',async()=>{
    const html='<textarea id="title">桥接测试</textarea><input id="author" value="作者"><textarea id="js_description">摘要</textarea><div id="paint" style="background-color:#fff"><div class="rich_media_content"><div class="ProseMirror"><p style="font-size:16px;color:#222;line-height:2">正文<strong style="color:#a30;font-weight:700">重点</strong></p></div></div></div>';
    const {win,session}=domSession(html,'https://mp.weixin.qq.com/editor?appmsgid=42');
    try {
      const expected=draftStyleSummary('<section style="background:#fff;font-size:16px;color:#222;line-height:2"><p>正文<strong style="color:#a30;font-weight:700">重点</strong></p></section>');
      const white=await readDraftEditorSnapshot(session,'42');
      expect(verifyDraftStyles(expected,draftStyleSummary(white.computedHtml))).toEqual({ok:true,missing:[]});
      expect(white.content).not.toContain('background-color');
      (win.document.querySelector('#paint') as any).style.backgroundColor='#eee';
      const changed=await readDraftEditorSnapshot(session,'42');
      expect(verifyDraftStyles(expected,draftStyleSummary(changed.computedHtml)).ok).toBe(false);
      (win.document.querySelector('#paint') as any).style.backgroundColor='transparent';
      const absent=await readDraftEditorSnapshot(session,'42');
      expect(verifyDraftStyles(expected,draftStyleSummary(absent.computedHtml)).ok).toBe(false);
    } finally { await win.happyDOM.close(); }
  });
  test('semantic style checks tolerate wrappers, class loss, CSS order and hex/rgb but detect lost emphasis/quote/heading',()=>{
    const expected='<section style="color:#222;font-size:16px;line-height:2"><h2 style="color:#a30;font-size:20px">标题</h2><p>正文<strong style="color:#a30">重点</strong></p><blockquote style="background-color:#fff;border-left:3px solid #a30">提示词</blockquote></section>';
    const actual='<section><section style="color:rgb(34,34,34);font-size:16px;line-height:32px"><h2 style="font-size:20px;color:rgb(170,51,0)"><span>标题</span></h2><p><span>正文</span><span style="font-weight:bold;color:rgb(170,51,0)">重点</span></p><blockquote style="display:block;background-color:rgb(255,255,255);border-left-color:rgb(170,51,0);border-left-width:3px"><span>提示词</span></blockquote></section></section>';
    const checks=draftStyleSummary(expected);
    expect(verifyDraftStyles(checks,draftStyleSummary(actual))).toMatchObject({ok:true});
    expect(draftStyleFingerprint(actual)).toBe(draftStyleFingerprint(expected));
    expect(verifyDraftStyles(checks,draftStyleSummary(actual.replace('font-weight:bold','font-weight:normal'))).ok).toBe(false);
    expect(verifyDraftStyles(checks,draftStyleSummary(actual.replace('background-color:rgb(255,255,255)','background-color:rgb(0,0,0)'))).ok).toBe(false);
    expect(verifyDraftStyles(checks,draftStyleSummary(actual.replace('font-size:20px','font-size:18px'))).ok).toBe(false);
  });
  test('real WeChat layout shorthand/longhand order matches computed colors and rounded px line heights',()=>{
    const expected='<section style="background:#f8fafc;font-size:16px;line-height:1.9;background-color:#ffffff;color:#263342"><p>正文<strong style="color:#a54116;font-weight:700">重点</strong></p><blockquote style="background:#edf3f8;border-left:3px solid #6b9fc5;background-color:#f2f5f8;border-left-color:#c5602e;border-left-width:3px;color:#33475b;font-size:16px;line-height:1.85"><p>提示词</p></blockquote></section>';
    const actual='<section style="background-color:rgb(255,255,255);font-size:16.000px;line-height:30.399px;color:rgb(38,51,66)"><p>正文<strong style="color:rgb(165,65,22);font-weight:700">重点</strong></p><blockquote style="background-color:rgb(242,245,248);border-left-color:rgb(197,96,46);border-left-width:3.0px;color:rgb(51,71,91);font-size:16px;line-height:29.600px"><p>提示词</p></blockquote></section>';
    const checks=draftStyleSummary(expected);
    expect(checks.find(c=>c.kind==='text')?.styles['background-color']).toBe('#ffffff');
    expect(checks.find(c=>c.kind==='quote')?.styles).toEqual({'background-color':'#f2f5f8','border-left-color':'#c5602e','border-left-width':'3px'});
    expect(verifyDraftStyles(checks,draftStyleSummary(actual))).toMatchObject({ok:true});
    expect(verifyDraftStyles(checks,draftStyleSummary(actual.replace('30.399px','30.2px'))).ok).toBe(false);
    expect(verifyDraftStyles(checks,draftStyleSummary(actual.replace('rgb(197,96,46)','rgb(107,159,197)'))).ok).toBe(false);
    expect(verifyDraftStyles(checks,draftStyleSummary(actual.replace('rgb(255,255,255)','rgb(248,250,252)'))).ok).toBe(false);
  });
  test('inline cascade handles both declaration orders, repeated declarations, shorthand resets and important',()=>{
    const cases:[string,string,Record<string,string>][]=[
      ['background-color:#fff;background:#f8fafc','background-color:rgb(248,250,252)',{'background-color':'#f8fafc'}],
      ['background:#f8fafc;background-color:#fff;background-color:#eee','background-color:#eee',{'background-color':'#eeeeee'}],
      ['background:#fff!important;background-color:#f8fafc','background-color:#fff',{'background-color':'#ffffff'}],
      ['background-color:#fff!important;background:#f8fafc!important','background-color:#f8fafc',{'background-color':'#f8fafc'}],
      ['border-left-color:#c5602e;border-left:3px solid #6b9fc5','border-left-width:3px;border-left-color:#6b9fc5',{'border-left-width':'3px','border-left-color':'#6b9fc5'}],
      ['border-left:3px solid #6b9fc5;border-left-color:#c5602e','border-left-width:3px;border-left-color:#c5602e',{'border-left-width':'3px','border-left-color':'#c5602e'}],
      ['border-left:3px solid #6b9fc5;border-color:#000 #fff #eee #c5602e','border-left-width:3px;border-left-color:#c5602e',{'border-left-width':'3px','border-left-color':'#c5602e'}],
      ['border-left-color:#c5602e!important;border-left:3px solid #6b9fc5','border-left-width:3px;border-left-color:#c5602e',{'border-left-width':'3px','border-left-color':'#c5602e'}],
      ['border-left:3px solid #6b9fc5;border:0','border-left-width:0px;border-left-color:currentcolor',{'border-left-width':'0px','border-left-color':'currentcolor'}],
    ];
    for(const [source,computed,required] of cases){
      const expected=draftStyleSummary(`<blockquote style="${source}">提示</blockquote>`);
      expect(expected.find(c=>c.kind==='quote')?.styles).toMatchObject(required);
      expect(verifyDraftStyles(expected,draftStyleSummary(`<blockquote style="${computed}">提示</blockquote>`)).ok).toBe(true);
    }
  });
  test('font-size px and numeric line heights normalize; normal remains a separate CSS value',()=>{
    const expected=draftStyleSummary('<p style="font-size:16.000px;line-height:1.9000">内容</p>');
    expect(expected[0]!.styles).toMatchObject({'font-size':'16px','line-height':'1.9'});
    expect(verifyDraftStyles(expected,draftStyleSummary('<p style="font-size:16px;line-height:190%">内容</p>')).ok).toBe(true);
    const normal=draftStyleSummary('<p style="font-size:16px;line-height:normal">内容</p>');
    expect(verifyDraftStyles(normal,draftStyleSummary('<p style="font-size:16.0px;line-height:normal">内容</p>')).ok).toBe(true);
    expect(verifyDraftStyles(normal,expected).ok).toBe(false);
    expect(verifyDraftStyles(expected,normal).ok).toBe(false);
  });
  test('125% zoom border quantization accepts only nonzero widths within one CSS px; font/color stay exact',()=>{
    const expected=draftStyleSummary('<blockquote style="border-left:3px solid #c5602e;background-color:#f2f5f8;font-size:16px">提示词</blockquote>');
    const actual=(width:string,font='16px',color='#c5602e')=>draftStyleSummary(`<blockquote style="border-left:${width} solid ${color};background-color:#f2f5f8;font-size:${font}">提示词</blockquote>`);
    expect(verifyDraftStyles(expected,actual('2.4px')).ok).toBe(true);
    expect(verifyDraftStyles(expected,actual('3.6px')).ok).toBe(true);
    for(const width of ['0px','2px','4px'])expect(verifyDraftStyles(expected,actual(width)).ok).toBe(false);
    expect(verifyDraftStyles(expected,actual('2.4px','15.9px')).ok).toBe(false);
    expect(verifyDraftStyles(expected,actual('2.4px','16px','#c5602f')).ok).toBe(false);
    const thin=draftStyleSummary('<blockquote style="border-left:0.6px solid #c5602e">提示词</blockquote>');
    expect(verifyDraftStyles(thin,draftStyleSummary('<blockquote style="border-left:0px solid #c5602e">提示词</blockquote>')).ok).toBe(false);
  });
  test('updates exactly one existing ID preserving metadata; repeated invocation only rereads target',async()=>{
    const a=await prepare(),d=original(a),b=restyle(a),change=prepareDraftUpdate(b,d);
    const driver=new FixtureDriver({account_name:'测试公众号',before_drafts:[d],after_drafts:[{...d,content:change.html}]});
    const store=new MemoryStore(),h=draftContentFingerprint(d);
    const first=await updateOperation(store,driver,b,'update1','warm',d.id,h);
    expect(first).toMatchObject({status:'saved',draft_id:d.id,live_verified:false});
    expect(first.images.every(i=>i.status==='reused')).toBe(true);
    expect((await updateOperation(store,driver,b,'update1','warm',d.id,h)).status).toBe('saved');
    expect(driver.calls.update).toBe(1);expect(driver.calls.save).toBe(0);expect(driver.calls.drafts).toBe(0);
    await expect(updateOperation(store,driver,a,'update1','warm',d.id,h)).rejects.toMatchObject({code:'OPERATION_CONFLICT'});
    await expect(updateOperation(store,driver,b,'update1','warm','other',h)).rejects.toMatchObject({code:'OPERATION_CONFLICT'});
  });
  test('wrong account and content conflicts stop before update; changed metadata cannot be overwritten',async()=>{
    const a=await prepare(),d=original(a),h=draftContentFingerprint(d);
    const wrong=new FixtureDriver({account_name:'另一个号',before_drafts:[d]});
    await expect(updateOperation(new MemoryStore(),wrong,a,'wrong','warm',d.id,h)).rejects.toMatchObject({code:'ACCOUNT_MISMATCH'});
    expect(wrong.calls.readDraft).toBe(0);expect(wrong.calls.update).toBe(0);
    const conflict=new FixtureDriver({account_name:'测试公众号',before_drafts:[{...d,summary:'用户改了摘要'}]});
    await expect(updateOperation(new MemoryStore(),conflict,a,'conflict','warm',d.id,h)).rejects.toMatchObject({code:'CONTENT_CONFLICT'});
    expect(conflict.calls.update).toBe(0);
  });
  test('timeout is uncertain and retry reconciles only the same ID without another update',async()=>{
    const a=await prepare(),d=original(a),target=prepareDraftUpdate(a,d),store=new MemoryStore();
    const driver=new FixtureDriver({account_name:'测试公众号',before_drafts:[d],update:'timeout',after_drafts:[{...d,content:target.html}]});
    expect((await updateOperation(store,driver,a,'timeout','warm',d.id,draftContentFingerprint(d))).status).toBe('uncertain');
    expect((await updateOperation(store,driver,a,'timeout','warm',d.id,draftContentFingerprint(d))).status).toBe('saved');
    expect(driver.calls.update).toBe(1);expect(driver.calls.save).toBe(0);
  });
  test.each(['styles','metadata','image-attrs','wrong-id','text'])('readback %s mismatch stays uncertain and cannot fall back to create',async kind=>{
    const a=await prepare(),d=original(a),target=prepareDraftUpdate(a,d);let after={...d,content:target.html};
    if(kind==='styles')after.content=after.content.replace(/style="[^"]*"/g,'');
    if(kind==='metadata')after.summary='changed';
    if(kind==='image-attrs')after.content=after.content.replace('<img ','<img data-other="changed" ');
    if(kind==='wrong-id')after.id='different';if(kind==='text')after.content+='different';
    const driver=new FixtureDriver({account_name:'测试公众号',before_drafts:[d],after_drafts:[after]});const store=new MemoryStore();
    expect((await updateOperation(store,driver,a,'mismatch','warm',d.id,draftContentFingerprint(d))).status).toBe('uncertain');
    expect((await updateOperation(store,driver,a,'mismatch','warm',d.id,draftContentFingerprint(d))).status).toBe('uncertain');
    expect(driver.calls.update).toBe(1);expect(driver.calls.save).toBe(0);
  });
  test('both actual app_msg_list and legacy mock list retain editable metadata',()=>{
    const items=[{app_id:42073,multi_item:[{title:'标题',content:'正文',digest:'摘要',author:'作者',thumb_url:'cover',show_cover_pic:1}]}];
    const actual=draftRecords({base_resp:{ret:0},app_msg_list:items});
    expect(actual).toEqual(draftRecords({base_resp:{ret:0},app_msg_info:{item:items}}));
    expect(actual[0]).toMatchObject({id:'42073',summary:'摘要',author:'作者',metadata:{thumb_url:'cover',show_cover_pic:1}});
    expect(draftRecords({base_resp:{ret:0},app_msg_list:[{aid:'42073_1',appmsgid:42073,itemidx:1,title:'标题',digest:'摘要',cover:'cover',checking:0,update_time:1}]}))
      .toEqual([{id:'42073',title:'标题',url:'',content:'',summary:'摘要',author:'',metadata:{cover:'cover'}}]);
    expect(()=>draftRecords({base_resp:{ret:0},app_msg_list:'bad'})).toThrow();
  });
  test.each(['ok','concurrent-change','concurrent-link','timeout'])('actual BrowserDriver.update with local CDP: %s',async mode=>{
    const a=await prepare(),base=original(a),article=restyle(a),pages=new Map<string,Window>();
    let durable={...base},clicks=0,created=0,changed=false,preSave=0;
    const home=new Window({url:'https://mp.weixin.qq.com/cgi-bin/home?token=local'});(home as any).wx={commonData:{data:{nick_name:'测试公众号'}}};pages.set('home',home);
    const driver=new BrowserDriver(path.join(temp(),'no-profile'), 5000, '测试公众号');
    const cdp={close(){},send:async(method:string,params:any,opts:any)=>{
      if(method==='Target.createTarget'){
        const u=new URL(params.url);expect(u.searchParams.get('appmsgid')).toBe(base.id);expect(u.searchParams.get('isNew')).toBe('0');
        const id='editor'+(++created),win=new Window({url:u.href});(win as any).wx={commonData:{data:{nick_name:'测试公众号'}}};
        // Mock loaded image dimensions on each synthetic editor, including after innerHTML replacement.
        Object.defineProperties(win.HTMLImageElement.prototype, {
          complete: { get: () => true },
          naturalWidth: { get: () => 120 },
          naturalHeight: { get: () => 80 },
        });
        win.document.body.innerHTML='<textarea id="title"></textarea><input id="author"><textarea id="js_description"></textarea><div class="rich_media_content"><div class="ProseMirror" contenteditable="true"></div></div><div id="js_submit"><button>保存为草稿</button></div>';
        (win.document.querySelector('#title') as any).getBoundingClientRect=()=>({width:400,height:40});
        (win.document.querySelector('#title') as any).value=durable.title;(win.document.querySelector('#author') as any).value=durable.author;
        (win.document.querySelector('#js_description') as any).value=durable.summary;win.document.querySelector('.ProseMirror')!.innerHTML=durable.content;
        (win.document as any).execCommand=(_:string,__:boolean,html:string)=>{win.document.querySelector('.ProseMirror')!.innerHTML=html;
          if(mode==='concurrent-link'&&!changed){const previous=draftContentFingerprint(durable);durable={...durable,content:durable.content.replace(/href="[^"]+"/,'href="https://unexpected.invalid/source"')};expect(draftContentFingerprint(durable)).toBe(previous);changed=true;}
          if(mode==='concurrent-change'&&!changed){durable={...durable,summary:'用户新摘要'};changed=true;}return true;};
        win.document.querySelector('button')!.addEventListener('click',()=>{clicks++;expect(preSave).toBe(1);durable={...durable,content:win.document.querySelector('.ProseMirror')!.innerHTML};});
        pages.set(id,win);return{targetId:id};
      }
      if(method==='Target.attachToTarget')return{sessionId:params.targetId};
      if(method==='Target.closeTarget'){await pages.get(params.targetId)?.happyDOM.close();pages.delete(params.targetId);return{};}
      if(method==='Page.setWebLifecycleState' || method==='Page.bringToFront')return {};
      if(method!=='Runtime.evaluate')throw new Error(method);
      const win=pages.get(opts.sessionId)!;
      if(mode==='timeout'&&params.expression.includes('b.click()'))throw new Error('CDP timeout');
      const fetchLocal=async(url:string)=>{expect(new URL(url).pathname).toBe('/cgi-bin/appmsg');return new Response(JSON.stringify({base_resp:{ret:0},app_msg_list:[{appmsgid:base.id,title:durable.title,digest:durable.summary,author:durable.author,cover:'cover'}]}));};
      const fn=new Function('window','document','location','getComputedStyle','fetch','InputEvent','return ('+params.expression+')');
      return{result:{value:await fn(win,win.document,win.location,win.getComputedStyle.bind(win),fetchLocal,win.InputEvent)}};
    }};
    (driver as any).session={cdp,sessionId:'home',targetId:'home'};
    try{
      const current=await driver.readDraft(base.id),change=prepareDraftUpdate(article,current);
      if(mode==='ok'){
        expect((await driver.update(change,async()=>{preSave++;})).draft_id).toBe(base.id);
        const readback=await driver.readDraft(base.id);
        expect(draftContentFingerprint(readback)).toBe(draftContentFingerprint(current));
        expect(verifyDraftStyles(draftStyleSummary(change.html),draftStyleSummary(readback.computedHtml!)).ok).toBe(true);
        expect(clicks).toBe(1);
      }else{
        await expect(driver.update(change,async()=>{preSave++;})).rejects.toThrow();expect(clicks).toBe(0);
        expect(preSave).toBe(mode==='timeout'?1:0);
      }
    }finally{driver.close();for(const win of pages.values())await win.happyDOM.close();}
  });
  test('separate update save helper binds existing ID; original creation helper still refuses overwrite',async()=>{
    const {win,session}=domSession(undefined,'https://mp.weixin.qq.com/editor?appmsgid=42073');
    let clicked=0,guarded=false;win.document.querySelector('button')!.addEventListener('click',()=>{expect(guarded).toBe(true);clicked++;});
    expect((await saveDraftUpdateVerified(session,'42073',async()=>{guarded=true;},20)).draft_id).toBe('42073');
    expect(clicked).toBe(1);
    await expect(saveDraftVerified(session,true,async()=>{},20)).rejects.toThrow('overwrite');
    await expect(saveDraftUpdateVerified(session,'wrong-id',async()=>{},20)).rejects.toThrow('mismatch');
    await expect(saveDraftUpdateVerified(session,'42073',async()=>{throw new Error('CAS conflict');},20)).rejects.toThrow('CAS');
    expect(clicked).toBe(1);await win.happyDOM.close();
  });
  test('CLI update validates ID/hash and dry-run fixture never creates state or profiles',async()=>{
    const a=await prepare(),d=original(a),target=prepareDraftUpdate(a,d),dir=temp(),fixture=path.join(dir,'update.json'),state=path.join(dir,'no-state');
    fs.writeFileSync(fixture,JSON.stringify({account_name:'测试公众号',before_drafts:[d],after_drafts:[{...d,content:target.html}]}));
    const args=['update','--account-name','测试公众号','--markdown',articlePath,'--title',a.title,'--theme','warm','--operation-id','u-cli','--draft-id',d.id,'--expected-content-hash',draftContentFingerprint(d),'--dry-run','--fixture',fixture,'--state-dir',state];
    const r=await cli(args);expect(r.result).toMatchObject({status:'dry_run',simulated_status:'saved',draft_id:null,live_verified:false});expect(fs.existsSync(state)).toBe(false);
    for(const bad of [args.filter(x=>x!=='--draft-id'&&x!==d.id),args.map(x=>x===draftContentFingerprint(d)?'bad':x),['publish','--draft-id','42']])expect(()=>parseArgs([...bad])).toThrow();
    const parsed=parseArgs([...args,'--layout','layout.json','--run-dir',dir]);expect(parsed.layout).toBe(path.resolve('layout.json'));expect(parsed.runDir).toBe(dir);
    const layout=path.join(dir,'layout.json');fs.writeFileSync(layout,JSON.stringify({version:1,strong:{color:'#aa3300',fontWeight:700},blockquote:{backgroundColor:'#fff5ee',borderColor:'#aa3300'}}));
    const laidOut=await convertMarkdown(articlePath,{title:a.title,theme:'warm',layout,runDir:dir});prepared.push(laidOut);
    const styledTarget=prepareDraftUpdate(laidOut,d);
    fs.writeFileSync(fixture,JSON.stringify({account_name:'测试公众号',before_drafts:[d],after_drafts:[{...d,content:styledTarget.html}]}));
    const styled=await cli([...args,'--layout',layout,'--run-dir',dir]);
    expect(styled.result).toMatchObject({simulated_status:'saved',cleanup:{status:'cleaned'},unlock:{status:'not_needed'}});
    expect(fs.readdirSync(dir).filter(n=>n.startsWith('wechat-bridge-'))).toHaveLength(1); // only caller-owned laidOut remains
  });
  test('pre-style legacy publish records remain usable with default layout',async()=>{
    const a=await prepare(),driver=new FixtureDriver({account_name:'测试公众号',uploaded_image_sources:['https://mmbiz.qpic.cn/fixture.png','https://mmbiz.qpic.cn/fixture.png'],save_result:{draft_id:'new-42'},after_drafts:[savedDraft(a)]}),store=new MemoryStore();
    await publishOperation(store,driver,a,'legacy','warm');const old=store.get('legacy')!;delete old.mode;
    old.fingerprint=createHash('sha256').update(JSON.stringify({title:a.title,theme:'warm',body:a.bodyText,images:a.contentImages.map(i=>createHash('sha256').update(fs.readFileSync(i.localPath)).digest('hex'))})).digest('hex');
    store.put(old);expect((await publishOperation(store,driver,a,'legacy','warm')).status).toBe('saved');expect(driver.calls.save).toBe(1);
  });
  test('cleanup, close and unlock failures are separate and cannot erase a saved publication receipt',async()=>{
    const a=await prepare(),events:string[]=[];
    const result=finalizeBridgeResult({status:'saved',draft_id:'42073',error:null},{
      driver:{close(){events.push('close');throw new Error('close failed');}} as any,
      article:{...a,cleanup(){events.push('cleanup');throw new Error('cleanup failed');}},
      unlock(){events.push('unlock');throw new Error('unlock failed');}
    });
    expect(events).toEqual(['close','cleanup','unlock']);
    expect(result).toMatchObject({status:'saved',draft_id:'42073',error:null,cleanup:{status:'failed'},unlock:{status:'failed'},connection_cleanup:{status:'failed'}});
  });
});

describe('CLI isolation and Windows support', () => {
  test.each(['别的公众号', null])('account %s stops before backend reads or saves', async account => {
    const {win,session}=domSession(); (win as any).wx={commonData:{data:{nick_name:account}}};
    const driver=new BrowserDriver(path.join(temp(),'no-profile'), 1000, '测试公众号');
    (driver as any).session=session;
    await expect(driver.check()).rejects.toMatchObject({code:account?'ACCOUNT_MISMATCH':'ACCOUNT_UNCONFIRMED'});
    driver.close=()=>{}; await win.happyDOM.close();
    const fixture=path.join(temp(),'wrong-account.json');fs.writeFileSync(fixture,JSON.stringify({ready:true,account_name:account}));
    const r=await cli(['check','--dry-run','--fixture',fixture]);expect(r.result.error.code).toBe(account?'ACCOUNT_MISMATCH':'ACCOUNT_UNCONFIRMED');expect(r.result.account_name).toBe(account);
  });
  test('check/latest/reconcile dry-run never create state/profile or connect', async () => {
    for(const command of ['check','latest','reconcile']) {
      const state=path.join(temp(),'state-does-not-exist');
      const args=[command,'--dry-run','--state-dir',state]; if(command==='reconcile')args.push('--operation-id','abc');
      const {result}=await cli(args); expect(result.live_verified).toBe(false); expect(fs.existsSync(state)).toBe(false);
    }
  });
  test('fixture readiness is explicitly simulated and stdout contains only one JSON', async () => {
    const r=await cli(['check','--dry-run','--fixture',path.join(fixtures,'ready.json')]); expect(r.result).toMatchObject({status:'ready',simulated:true,live_verified:false});
  });
  test('fixture publish cannot impersonate a real saved receipt or write state', async () => {
    const a=await prepare();const d=temp(),fixture=path.join(d,'success.json'),state=path.join(d,'no-state');
    fs.writeFileSync(fixture,JSON.stringify({account_name:"测试公众号",uploaded_image_sources:["https://mmbiz.qpic.cn/fixture.png","https://mmbiz.qpic.cn/fixture.png"],save_result:{draft_id:'new-42'},after_drafts:[savedDraft(a)]}));
    const {result}=await cli(['publish','--markdown',articlePath,'--title','桥接测试','--theme','warm','--operation-id','fixture1','--dry-run','--fixture',fixture,'--state-dir',state]);
    expect(result).toMatchObject({status:'dry_run',simulated_status:'saved',draft_id:null,live_verified:false}); expect(fs.existsSync(state)).toBe(false);
  });
  test('fixture is rejected without dry-run before opening anything', async () => {const r=await cli(['check','--fixture',path.join(fixtures,'ready.json')]);expect(r.result.error.code).toBe('INVALID_INPUT');});
  test('reasonable timeout is enforced by a worker watchdog', async()=>{const r=await cli(['check','--dry-run','--timeout-ms','100']);expect(r.result.status).toBe('not_ready');expect(r.result.live_verified).toBe(false);});
  test('source imports do not execute main or start a browser', async()=>{
    const child=Bun.spawn([process.execPath,'-e',`await import(${JSON.stringify(pathToFileURL(entry).href)}); await import(${JSON.stringify(pathToFileURL(path.join(repo,'vendor/baoyu-wechat/copy-to-clipboard.ts')).href)}); console.log('import-only')`],{stdout:'pipe',stderr:'pipe'});
    expect(await new Response(child.stdout).text()).toBe('import-only\n');expect(await child.exited).toBe(0);
  });
  test('strict args reject invalid timeout, duplicate flags and traversal operation IDs',()=>{
    for(const args of [['check','--timeout-ms','NaN'],['check','--timeout-ms','0'],['check','--dry-run','--dry-run'],['reconcile','--operation-id','../bad']])expect(()=>parseArgs(args)).toThrow();
  });
  test('CF_HTML byte offsets preserve Chinese/emoji and Unicode local file paths',()=>{
    const text='<p>中文🙂图注</p>',data=windowsHtmlClipboard(text),bytes=Buffer.from(data);
    const start=Number(data.match(/StartFragment:(\d+)/)![1]),end=Number(data.match(/EndFragment:(\d+)/)![1]); expect(bytes.subarray(start,end).toString()).toBe(text);
  });
  test('all relative source imports exist and vendored source hashes match manifest',()=>{
    const dir=path.join(repo,'vendor/baoyu-wechat');const manifest=JSON.parse(fs.readFileSync(path.join(dir,'SOURCE_MANIFEST.json'),'utf8'));
    for(const f of manifest.files){const file=path.join(repo,f.local_path);expect(createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(f.local_sha256);}
    for(const name of fs.readdirSync(dir).filter(n=>n.endsWith('.ts'))){const source=fs.readFileSync(path.join(dir,name),'utf8');for(const m of source.matchAll(/from ['"](\.\.?\/[^'"]+)['"]/g))expect(fs.existsSync(path.resolve(dir,m[1]!))).toBe(true);expect(source).not.toContain('api.telegram.org');}
  });
  test.skipIf(process.platform!=='win32')('actual Windows spawn: isolated headless Edge, Unicode input, local save and clipboard',async()=>{
    const edge='C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';expect(fs.existsSync(edge)).toBe(true);
    const d=temp(),profile=path.join(d,'profile'),html=path.join(d,'本地 模拟.html');fs.copyFileSync(path.join(fixtures,'local-editor.html'),html);
    const child=spawn(edge,['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,pathToFileURL(html).href],{windowsHide:true,stdio:'ignore'});
    let cdp:CdpConnection|undefined;
    try{
      const active=path.join(profile,'DevToolsActivePort');for(let i=0;i<100&&!fs.existsSync(active);i++)await sleep(100);
      const [port,ws]=fs.readFileSync(active,'utf8').trim().split('\n');cdp=await CdpConnection.connect(`ws://127.0.0.1:${port}${ws}`,5000);
      const session=await getPageSession(cdp,'file:');await uploadImagePathThroughFileInput(session,path.join(fixtures,'封面 空格.png'),0);
      expect((await saveDraftVerified(session,true,async()=>{},1000)).draft_id).toBe('local-42');
      const name=await cdp.send<any>('Runtime.evaluate',{expression:`document.querySelector('input').files[0].name`,returnByValue:true},{sessionId:session.sessionId});expect(name.result.value).toBe('封面 空格.png');
      await copyImageToClipboard(path.join(fixtures,'封面 空格.png'));
      fs.writeFileSync(path.join(d,"中文 ' HTML.html"),'<p>本地图注🙂</p>');await copyHtmlFileToClipboard(path.join(d,"中文 ' HTML.html"));
      // Windows Forms GetText(Html) decodes CF_HTML with the ANSI code page. Inspect native UTF8 bytes instead.
      const native = `using System; using System.Runtime.InteropServices; public static class LocalClipboard {
        [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr h); [DllImport("user32.dll")] static extern bool CloseClipboard();
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string s);
        [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint f);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr h); [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr h);
        [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr h);
        public static string Read() { OpenClipboard(IntPtr.Zero); try { var h=GetClipboardData(RegisterClipboardFormat("HTML Format")); var p=GlobalLock(h); try { byte[] b=new byte[(int)GlobalSize(h).ToUInt64()]; Marshal.Copy(p,b,0,b.Length); return Convert.ToBase64String(b); } finally {GlobalUnlock(h);} } finally {CloseClipboard();} }
      }`;
      const ps=Bun.spawn(['powershell.exe','-NoProfile','-Sta','-Command',`Add-Type -TypeDefinition '${native}'; [Console]::Write([LocalClipboard]::Read())`],{stdout:'pipe',stderr:'pipe',windowsHide:true});
      expect(Buffer.from(await new Response(ps.stdout).text(),'base64').toString('utf8')).toContain('本地图注🙂');expect(await ps.exited).toBe(0);
    }finally{if(cdp){await cdp.send('Browser.close').catch(()=>{});cdp.close();}child.kill();await sleep(300);}
  },25000);
});
