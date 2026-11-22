#!/usr/bin/env bun
import fs from 'node:fs';
import {load} from 'cheerio';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Diagnostics, redact } from '../vendor/baoyu-wechat/diagnostics.ts';
import { spawn } from 'node:child_process';
import { convertMarkdown, type PreparedArticle } from '../vendor/baoyu-wechat/md-to-wechat.ts';
import { isDefaultLayout } from '../vendor/baoyu-wechat/layout.ts';
import type { BoundMaterialAsset } from '../vendor/baoyu-wechat/material-upload.ts';
import { BrowserDriver, BridgeError, compatibleRecord, normalizedText, draftContentFingerprint, draftMetadataFingerprint, draftVisibleIdentity, draftStyleFingerprint, draftStyleSummary, verifyDraftStyles, draftImageNodeFingerprint, prepareDraftUpdate, stableJson, type StyleCheck, type Driver, type Draft, type DraftUpdate } from '../vendor/baoyu-wechat/browser.ts';
import { assertDraftTitle, draftSettingsFingerprint, uploadedDraftHtml, uploadedVisibleIdentity, preparedAutosaveIdentity, verifyRecoveryLinkTargets, withExternalLinkFallbacks, compatibleDraftImageNodes, fullDraftSnapshot, fullDraftFingerprint, validateRepairPackage, assertRepairedSnapshot, type RepairChange, type UpdateMode, type UpdateEvidence } from '../vendor/baoyu-wechat/browser.ts';

export interface Options {
  command: 'check' | 'latest' | 'publish' | 'update' | 'reconcile' | 'inspect-repair' | 'repair-image'; dryRun: boolean;
  fixture?: string; stateDir: string; timeoutMs: number;
  markdown?: string; title?: string; theme?: 'warm' | 'cool'; operationId?: string;
  accountName?: string; connectionConfig?:string; deadlineMs?:number; progressFile?:string; articleUrl?:string; attemptId?:string;
  draftId?: string; expectedContentHash?: string; layout?: string; runDir?: string;
  updateMode?: UpdateMode;
  resumeBeforeSave?: boolean;
  placeholder?:string; expectedSnapshotHash?:string; expectedPackageHash?:string;
}
export interface Operation {
  operation_id: string; fingerprint: string; title: string; body: string; image_count: number;
  status: 'pending' | 'uncertain' | 'saved'; baseline: string[];
  phase: 'prepared' | 'saving' | 'verifying'; draft_id: string | null; url: string | null;
  images: Array<{ name: string; status: string }>; error: { code: string; message: string } | null;
  account_name?: string; expected_account_name?:string;
  mode?: 'publish' | 'update' | 'repair-image'; expected_content_hash?: string; style_fingerprint?: string;
  metadata_fingerprint?: string; visible_identity?: ReturnType<typeof draftVisibleIdentity>;
  image_nodes_fingerprint?: string;
  save_state?:'not_attempted'|'pending_confirmation'|'saved'; expected_images?:string[]; baseline_complete?:boolean; expected_sequence?:string;
  style_checks?: StyleCheck[];
  update_mode?: UpdateMode; before_snapshot?: Draft; after_upload?: UpdateEvidence;
  material_assets?: BoundMaterialAsset[];
  recovery_history?: Array<{at:string; phase:string; error:Operation['error']}>;
  edit_error?: Operation['error'];
  recovery_failed_snapshot?: Draft;
  repair?: {placeholder:string;index:number;package_hash:string;image_digest:string;before:Draft;uploaded?:{draft:Draft;source:string}};
}
export interface Store { get(id: string): Operation | undefined; put(op: Operation): void; list():Operation[] }
export class MemoryStore implements Store {
  private records = new Map<string, Operation>();
  get(id: string) { const op = this.records.get(id); return op && structuredClone(op); }
  put(op: Operation) { this.records.set(op.operation_id, structuredClone(op)); }
  list() { return [...this.records.values()].map(op=>structuredClone(op)); }
}
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const problem = (error: unknown) => ({ code: typeof (error as any)?.code === 'string' ? (error as any).code : 'BRIDGE_ERROR', message: redact(error instanceof Error ? error.message : String(error)) });
const base = (id?: string) => ({ draft_id: null, url: null, images: [] as Array<{name: string; status: string}>, error: null as any, live_verified: false, operation_id: id || null });
const receipt = (op: Operation, simulated: boolean) => ({ ...base(op.operation_id), status: op.status === 'saved' ? 'saved' : 'uncertain', draft_id: op.draft_id, url: op.url, images: op.images, error: op.error, account_name: op.account_name || null, save_state:op.save_state || (op.status==='saved'?'saved':'pending_confirmation'), phase:op.phase, live_verified: !simulated && op.status === 'saved' });

export class DiskStore implements Store {
  constructor(private dir: string, private freshExecutionId?:string) {}
  get(id: string) {
    const p = path.join(this.dir, 'operations', hash(id) + '.json');
    if (!fs.existsSync(p)) return undefined;
    const op = JSON.parse(fs.readFileSync(p, 'utf8')) as Operation;
    if (op.operation_id !== id || !['pending', 'uncertain', 'saved'].includes(op.status) || !Array.isArray(op.baseline)) throw new BridgeError('STATE_CORRUPT', 'Operation record is invalid; manual review required');
    return op;
  }
  list() {
    const dir=path.join(this.dir,'operations');if(!fs.existsSync(dir))return [];
    return fs.readdirSync(dir).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).map(name=>{
      let op:Operation;try{op=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));}catch{throw new BridgeError('STATE_CORRUPT','Cannot inspect prior operations safely');}
      if(!op.operation_id || hash(op.operation_id)+'.json'!==name || !['pending','uncertain','saved'].includes(op.status) || !Array.isArray(op.baseline))throw new BridgeError('STATE_CORRUPT','Prior operation is invalid');
      return op;
    });
  }
  // An operation file can be missing while its execution or delivery record survives.
  // Treat a known target, or an update with an unknown target, as unresolved.
  orphanedUpdateHistory(draftId:string, account:string | null | undefined, currentId:string):boolean {
    const entries=new Map<string,{request?:any;receipt?:any;attempt?:any;execution?:any;recovery?:any}>();
    const read=(file:string)=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new BridgeError('STATE_CORRUPT','Cannot inspect prior delivery history safely');}};
    const get=(id:string)=>{if(!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw new BridgeError('STATE_CORRUPT','Invalid history operation ID');let e=entries.get(id);if(!e){e={};entries.set(id,e);}return e;};
    const executions=path.join(this.dir,'executions');
    if(fs.existsSync(executions))for(const name of fs.readdirSync(executions).filter(n=>n.endsWith('.json'))) {
      const data=read(path.join(executions,name)),id=name.slice(0,-5);
      if(data.operation_id!==id)throw new BridgeError('STATE_CORRUPT','Execution identity differs');get(id).execution=data;
    }
    const deliveries=path.join(this.dir,'deliveries');
    if(fs.existsSync(deliveries))for(const entry of fs.readdirSync(deliveries,{withFileTypes:true}).filter(x=>x.isDirectory())) {
      const dir=path.join(deliveries,entry.name),request=path.join(dir,'request.json'),receipt=path.join(dir,'receipt.json'),attempt=path.join(dir,'attempt.json');
      if(!fs.existsSync(request)&&!fs.existsSync(receipt)&&!fs.existsSync(attempt))continue;
      const e=get(entry.name);if(fs.existsSync(request))e.request=read(request);if(fs.existsSync(receipt))e.receipt=read(receipt);
      if(fs.existsSync(attempt)){e.attempt=read(attempt);if(e.attempt.operation_id!==entry.name)throw new BridgeError('STATE_CORRUPT','Attempt identity differs');}
    }
    const recoveries=path.join(this.dir,'recoveries');
    if(fs.existsSync(recoveries))for(const name of fs.readdirSync(recoveries).filter(n=>n.endsWith('.json')))get(name.slice(0,-5)).recovery=read(path.join(recoveries,name));
    for(const [id,e] of entries) {
      if((id===currentId && id===this.freshExecutionId)||this.get(id))continue;
      const sources=[e.request,e.attempt,e.execution,e.receipt?.publication,e.recovery?.publication,e.recovery].filter(Boolean);
      for(const source of sources) {
        const sourceAccount=source.account_name;
        if(account && sourceAccount && String(sourceAccount)!==account)continue;
        const target=source.draft_id,command=source.mode || source.command;
        if(target ? String(target)===draftId : ['update','repair-image'].includes(command))return true;
      }
    }
    return false;
  }
  put(op: Operation) {
    const dir = path.join(this.dir, 'operations'); fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, hash(op.operation_id) + '.json');
    const temp = target + '.' + process.pid + '.tmp';
    const fd = fs.openSync(temp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(redact(op), null, 2), 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, target);
  }
}

export function acquireLock(dir: string): () => void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'bridge.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeFileSync(fd, String(process.pid)); fs.closeSync(fd);
      return () => fs.unlinkSync(file);
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new BridgeError('BUSY', 'Unidentified lock; review before removing');
      try { process.kill(pid, 0); } catch (err: any) {
        if (err.code === 'ESRCH') { fs.unlinkSync(file); continue; }
      }
      throw new BridgeError('BUSY', 'Another bridge process owns this state directory');
    }
  }
  throw new BridgeError('BUSY', 'Could not acquire state lock');
}

export function fingerprint(article: PreparedArticle, theme: string) {
  // Unlike the historical content-only hash, pure bold/color/layout edits must identify a new operation.
  return hash(stableJson({ version:2, title: article.title, theme, body: article.bodyText, html: article.html,
    layout:(article as any).layout ?? null, styleDigest:(article as any).styleDigest ?? null,
    images: article.contentImages.map(i => hash(fs.readFileSync(i.localPath))) }));
}
function legacyFingerprint(article: PreparedArticle, theme: string) {
  return hash(JSON.stringify({ title:article.title,theme,body:article.bodyText,images:article.contentImages.map(i=>hash(fs.readFileSync(i.localPath))) }));
}
function matchesPublishFingerprint(op: Operation, article: PreparedArticle, theme: string) {
  return (!op.mode || op.mode==='publish') && (op.fingerprint === fingerprint(article,theme) ||
    // Records without a mode predate style-aware fingerprints. Keep their historical reconciliation semantics.
    (!op.mode && isDefaultLayout(article.layout) && op.fingerprint === legacyFingerprint(article,theme)));
}
function publicationIdentity(html:string) {
  return uploadedVisibleIdentity(html);
}
export function imageIdentity(html:string):string[] { return publicationIdentity(html).image_srcs; }

function draftBody(html: string) {
  return normalizedText(html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
}
export async function reconcileOperation(store: Store, driver: Driver, op: Operation, expectedId?: string) {
  if(driver.simulated && !(store instanceof MemoryStore))throw new BridgeError('SIMULATION_STORE_REFUSED','Simulated operations require an isolated in-memory store');
  if(op.mode==='repair-image')return reconcileRepairOperation(store,driver,op);
  if (op.mode === 'update') return reconcileUpdateOperation(store, driver, op);
  try {
    const rows = await driver.drafts(op.title);
    const candidates = rows.filter(d => !op.baseline.includes(d.id) && (!expectedId || d.id === expectedId) && d.title === op.title &&
      draftBody(d.content) === op.body && imageIdentity(d.content).length === op.image_count);
    if (candidates.length !== 1) throw new BridgeError('SAVE_UNCONFIRMED', candidates.length ? 'Multiple matching drafts; manual review required' : 'No unique matching new draft with complete content');
    const candidate = candidates[0]!;
    const found=await driver.readDraft(candidate.id);
    assertDraftTitle(found,op.title,!driver.simulated);
    if(found.id!==candidate.id || found.title!==op.title || draftBody(found.content)!==op.body || imageIdentity(found.content).length!==op.image_count || (op.image_count>0 && (!op.expected_images || stableJson(imageIdentity(found.content))!==stableJson(op.expected_images.filter(Boolean).map(src=>imageIdentity(`<img src="${src.replace(/"/g,'&quot;')}">`)[0])))))throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Same-ID readback cannot verify the uploaded images and order');
    if(op.expected_sequence && publicationIdentity(found.content).sequence!==op.expected_sequence)throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Images moved relative to the text');
    op.save_state='saved';op.status = 'saved'; op.draft_id = found.id; op.url = found.url || null; op.error = null;
    op.images.forEach(i => i.status = 'uploaded');
  } catch (error) { op.status = 'uncertain'; op.error = problem(error); }
  store.put(op);
  return receipt(op, driver.simulated);
}

function assertOperationAccount(op: Operation, driver: Driver) {
  if (!driver.accountName || !op.account_name) throw new BridgeError('ACCOUNT_UNCONFIRMED', 'Update operation requires confirmed account identity');
  if (driver.accountName !== op.account_name) throw new BridgeError('ACCOUNT_MISMATCH', 'Update operation belongs to another account');
}
export async function inspectRepair(driver:Driver,article:PreparedArticle,theme:string,draftId:string,placeholder:string) {
  await driver.check();
  if(!driver.accountName)throw new BridgeError('ACCOUNT_UNCONFIRMED','Confirmed account required');
  const draft=await driver.readDraft(draftId);
  if(draft.id!==draftId)throw new BridgeError('DRAFT_NOT_UNIQUE','Wrong draft');
  assertDraftTitle(draft,draft.title,!driver.simulated);
  const index=validateRepairPackage(article,draft,placeholder);
  return {account_name:driver.accountName,account_identity_kind:'nickname_only',repair_authorization:false,image_byte_binding:'unverified',draft_id:draft.id,placeholder,index,expected_snapshot_hash:fullDraftFingerprint(draft),expected_package_hash:fingerprint(article,theme)};
}
export async function reconcileRepairOperation(store:Store,driver:Driver,op:Operation) {
  if(driver.simulated && !(store instanceof MemoryStore))throw new BridgeError('SIMULATION_STORE_REFUSED','Simulated repair requires an isolated in-memory store');
  if(!driver.simulated) {
    try {await driver.check();assertOperationAccount(op,driver);if(op.draft_id)await driver.readDraft(op.draft_id);}
    catch(error){return {...receipt(op,true),status:'uncertain',save_state:'pending_confirmation',live_verified:false,error:problem(error)};}
    return {...receipt(op,true),status:'uncertain',save_state:'pending_confirmation',live_verified:false,error:{code:'IMAGE_PROVENANCE_UNCONFIRMED',message:'Readback cannot prove uploaded bytes or atomic concurrency; preserve original operation for manual review'}};
  }
  try {
    await driver.check();assertOperationAccount(op,driver);
    if(op.status==='saved' && op.save_state==='saved')return receipt(op,driver.simulated);
    if(!op.repair?.uploaded || !op.draft_id || !['saving','verifying'].includes(op.phase))throw new BridgeError('UPDATE_UNCONFIRMED','No durable save-boundary and uploaded evidence');
    const current=await driver.readDraft(op.draft_id),e=op.repair.uploaded;
    assertDraftTitle(current,op.title,!driver.simulated);
    assertRepairedSnapshot(op.repair.before,current,op.repair.placeholder,op.repair.index,e.source);
    if(fullDraftFingerprint(current)!==fullDraftFingerprint(e.draft))throw new BridgeError('UPDATE_UNCONFIRMED','Readback differs from uploaded snapshot');
    op.status='saved';op.save_state='saved';op.url=current.url || null;op.error=null;op.images.forEach(i=>i.status='uploaded');
  }catch(error){op.status='uncertain';op.error=problem(error);}
  store.put(op);return receipt(op,driver.simulated);
}
export async function repairImageOperation(store:Store,driver:Driver,article:PreparedArticle,id:string,theme:string,draftId:string,placeholder:string,expectedSnapshotHash:string,expectedPackageHash:string) {
  if(!(driver instanceof FixtureDriver))throw new BridgeError('LIVE_REPAIR_DISABLED','Targeted repair is restricted to local fixtures');
  if(!(store instanceof MemoryStore))throw new BridgeError('SIMULATION_STORE_REFUSED','Simulated repair requires an isolated in-memory store');
  await driver.check();
  if(!driver.accountName)throw new BridgeError('ACCOUNT_UNCONFIRMED','Confirmed account required');
  const packageHash=fingerprint(article,theme),opFingerprint=hash(stableJson({mode:'repair-image',packageHash,draftId,placeholder,expectedSnapshotHash}));
  if(packageHash!==expectedPackageHash)throw new BridgeError('REPAIR_REFUSED','Package fingerprint differs');
  const existing=store.get(id);
  if(existing){
    if(existing.mode!=='repair-image' || existing.fingerprint!==opFingerprint || existing.draft_id!==draftId)throw new BridgeError('OPERATION_CONFLICT','Operation belongs to another repair');
    assertOperationAccount(existing,driver);
    return reconcileRepairOperation(store,driver,existing);
  }
  if(store.list().some(op=>op.draft_id===draftId && (!op.account_name || op.account_name===driver.accountName) && (op.status!=='saved' || op.save_state==='pending_confirmation')))
    throw new BridgeError('OPERATION_PENDING','An earlier operation for this draft is unresolved; reconcile that original operation');
  const before=await driver.readDraft(draftId);
  if(before.id!==draftId || fullDraftFingerprint(before)!==expectedSnapshotHash)throw new BridgeError('CONTENT_CONFLICT','Fresh full snapshot differs');
  assertDraftTitle(before,before.title,!driver.simulated);
  const index=validateRepairPackage(article,before,placeholder),image=article.contentImages[index]!;
  const imageDigest=hash(fs.readFileSync(image.localPath));
  const storedBefore={...before,url:''};
  if(stableJson(redact(fullDraftSnapshot(storedBefore)))!==stableJson(fullDraftSnapshot(storedBefore)))throw new BridgeError('REPAIR_REFUSED','Full snapshot cannot be persisted without redaction');
  if(!driver.repairImage)throw new BridgeError('REPAIR_REFUSED','Driver does not support targeted repair');
  const op:Operation={operation_id:id,fingerprint:opFingerprint,mode:'repair-image',account_name:driver.accountName,title:before.title,body:'',image_count:1,status:'pending',phase:'prepared',draft_id:draftId,url:null,baseline:[draftId],images:[{name:image.name,status:'validated'}],error:null,save_state:'pending_confirmation',repair:{placeholder,index,package_hash:packageHash,image_digest:imageDigest,before:storedBefore}};
  store.put(op); // editor upload itself can autosave
  try {
    const result=await driver.repairImage({draftId,before:storedBefore,placeholder,index,image,imageDigest},async(draft,source)=>{
      const evidence={draft:{...draft,url:''},source};op.repair!.uploaded=evidence;store.put(op);
      if(stableJson(redact(evidence))!==stableJson(evidence))throw new BridgeError('REPAIR_REFUSED','Uploaded evidence cannot be persisted without redaction');
      assertRepairedSnapshot(storedBefore,evidence.draft,placeholder,index,source);
    },async()=>{op.phase='saving';store.put(op);});
    if(result.draft_id!==draftId)throw new BridgeError('UPDATE_UNCONFIRMED','Repair changed draft ID');
    op.phase='verifying';store.put(op);
    return await reconcileRepairOperation(store,driver,op);
  }catch(error){op.status='uncertain';op.error=problem(error);store.put(op);return receipt(op,driver.simulated);}
}
export async function reconcileUpdateOperation(store: Store, driver: Driver, op: Operation) {
  if(driver.simulated && !(store instanceof MemoryStore))throw new BridgeError('SIMULATION_STORE_REFUSED','Simulated operations require an isolated in-memory store');
  try {
    await driver.check(); assertOperationAccount(op, driver);
    if (!op.draft_id) throw new BridgeError('STATE_CORRUPT', 'Update has no target ID');
    const current = await driver.readDraft(op.draft_id); // never title-search or create a different draft
    assertDraftTitle(current,op.title,!driver.simulated);
    const contentMode=op.update_mode==='content';
    if(op.style_checks && op.after_upload)op.style_checks=withExternalLinkFallbacks(op.style_checks,op.after_upload.draft.computedHtml || op.after_upload.draft.content);
    if (contentMode && (!op.after_upload || op.expected_sequence===undefined || !op.expected_images))throw new BridgeError('UPDATE_UNCONFIRMED','Content update lacks durable uploaded evidence');
    if (current.id !== op.draft_id || (contentMode ? draftSettingsFingerprint(current) : draftMetadataFingerprint(current)) !== op.metadata_fingerprint ||
        (contentMode && op.after_upload && !verifyRecoveryLinkTargets(op.after_upload.draft.content,current.content)) ||
        (!contentMode && !(op.before_snapshot && op.image_nodes_fingerprint ? compatibleDraftImageNodes(op.before_snapshot.content,current,op.image_nodes_fingerprint) : draftImageNodeFingerprint(current.content) === op.image_nodes_fingerprint)) ||
        (contentMode ? publicationIdentity(current.content).sequence!==op.expected_sequence || stableJson(imageIdentity(current.content))!==stableJson(op.expected_images) : stableJson(draftVisibleIdentity(current.content)) !== stableJson(op.visible_identity)) ||
        !(op.style_checks ? verifyDraftStyles(op.style_checks,draftStyleSummary(current.computedHtml || current.content)).ok : draftStyleFingerprint(current.content) === op.style_fingerprint))
      throw new BridgeError('UPDATE_UNCONFIRMED', 'Target ID readback differs in content, images, metadata or requested styles');
    op.save_state='saved';op.status = 'saved'; op.url = current.url || null; op.error = null;
    op.images.forEach(i => i.status = contentMode ? 'uploaded' : 'reused');
  } catch (error) { op.status = 'uncertain'; op.error = problem(error); }
  store.put(op); return receipt(op, driver.simulated);
}
export async function updateOperation(store: Store, driver: Driver, article: PreparedArticle, id: string, theme: string, draftId: string, expectedContentHash: string, updateMode: UpdateMode = 'formatting', resumeBeforeSave = false) {
  if(driver.simulated && !(store instanceof MemoryStore))throw new BridgeError('SIMULATION_STORE_REFUSED','Simulated operations require an isolated in-memory store');
  if(!['formatting','content'].includes(updateMode))throw new BridgeError('INVALID_INPUT','Unknown update mode');
  await driver.check();
  const fp = hash(stableJson({mode:'update', article:fingerprint(article,theme),draftId,expectedContentHash,...(updateMode==='content'?{updateMode}: {})}));
  const existing = store.get(id);
  if((!existing || resumeBeforeSave) && store.list().some(op=>op.operation_id!==id && (op.mode==='update'||op.mode==='repair-image') &&
    (op.status!=='saved' || op.save_state==='pending_confirmation') && (!op.account_name || op.account_name===driver.accountName) && (!op.draft_id || op.draft_id===draftId)))
    throw new BridgeError('OPERATION_PENDING','Another unresolved update or repair blocks writes to this draft');
  if((!existing || resumeBeforeSave) && store instanceof DiskStore && store.orphanedUpdateHistory(draftId,driver.accountName,id))
    throw new BridgeError('OPERATION_PENDING','Unresolved history without an operation record may affect this draft');
  if (existing) {
    if (existing.mode !== 'update' || existing.fingerprint !== fp || existing.draft_id !== draftId)
      throw new BridgeError('OPERATION_CONFLICT', 'operation-id belongs to different content, layout or target');
    assertOperationAccount(existing, driver);
    if(!resumeBeforeSave)return reconcileUpdateOperation(store,driver,existing); // repeated calls never click again
    if(existing.save_state==='saved')throw new BridgeError('RECOVERY_REFUSED','An operation once confirmed saved cannot save again');
    if(existing.after_upload) {
      if(existing.status!=='uncertain' || existing.phase!=='prepared' || !['CONTENT_CONFLICT','CONTENT_CHANGED'].includes(existing.edit_error?.code || '') || !existing.before_snapshot || !existing.expected_sequence)
        throw new BridgeError('RECOVERY_REFUSED','Uploaded recovery requires a recorded pre-save autosave conflict');
      const current=await driver.readDraft(draftId),before=existing.before_snapshot;
      const currentIdentity=preparedAutosaveIdentity(current.content,article,existing.after_upload.uploadedSources);
      const ownOpening=load(article.html)('#nice p').first().text().trim();
      if(current.title.trim()!==existing.title || ![before.summary,ownOpening,ownOpening.slice(0,120)].includes(current.summary) ||
         draftSettingsFingerprint({...current,summary:before.summary})!==existing.metadata_fingerprint ||
         currentIdentity.sequence!==existing.expected_sequence || !verifyRecoveryLinkTargets(article.html,current.content) ||
         !verifyDraftStyles(existing.style_checks || [],draftStyleSummary(current.computedHtml || current.content)).ok)
        throw new BridgeError('RECOVERY_REFUSED','Current content is not the byte-bound autosave of this exact prepared update');
      const change:DraftUpdate={...prepareDraftUpdate(article,current,'content'),uploadedSources:existing.after_upload.uploadedSources,preservedSummary:before.summary ?? ''};
      existing.recovery_history=[...(existing.recovery_history || []),{at:new Date().toISOString(),phase:existing.phase,error:existing.edit_error}];
      store.put(existing);
      try {
        const result=await driver.update(change,async()=>{existing.phase='saving';store.put(existing);},async evidence=>{
          if(publicationIdentity(evidence.draft.content).sequence!==existing.expected_sequence) {existing.recovery_failed_snapshot=evidence.draft;store.put(existing);throw new BridgeError('CONTENT_CHANGED','Recovered editor differs from the prepared article');}
          existing.after_upload=evidence;delete existing.recovery_failed_snapshot;store.put(existing);
        });
        if(result.draft_id!==draftId)throw new BridgeError('UPDATE_UNCONFIRMED','Recovery changed draft ID');
        existing.phase='verifying';store.put(existing);
        return await reconcileUpdateOperation(store,driver,existing);
      } catch(error) {existing.status='uncertain';existing.error=problem(error);existing.edit_error=existing.error;store.put(existing);return receipt(existing,driver.simulated);}
    }
    if(existing.status!=='uncertain' || existing.phase!=='prepared' || existing.after_upload || !existing.before_snapshot ||
       (!existing.edit_error && existing.error?.code!=='BRIDGE_ERROR') ||
       !['BRIDGE_ERROR','TITLE_UNCONFIRMED','EDITOR_ERROR'].includes((existing.edit_error || existing.error)?.code || ''))
      throw new BridgeError('RECOVERY_REFUSED','Only an explicit pre-save editor failure without upload/save evidence can resume; reconcile other states');
  } else if(resumeBeforeSave) {
    throw new BridgeError('RECOVERY_REFUSED','Resuming requires the original persisted update operation');
  }
  const current = await driver.readDraft(draftId);
  let ownPartial=false;
  if(existing && draftContentFingerprint(current)!==expectedContentHash && updateMode==='content' && existing.before_snapshot) {
    // Pre-upload failures may leave an older inline data URI/placeholder autosave.
    // Synthetic asset IDs are used only for comparison, never inserted/saved.
    // A real CDN node needs a checkpoint; unknown CDN nodes cannot match these IDs.
    const sources=article.contentImages.map((image,index)=>existing.material_assets?.find(a=>a.index===index)?.source ||
      `https://mmbiz.qpic.cn/taiyun-byte-${hash(fs.readFileSync(image.localPath))}/0`);
    const expected=uploadedDraftHtml(prepareDraftUpdate(article,current,'content'),sources),before=existing.before_snapshot;
    const opening=load(article.html)('#nice p').first().text().trim();
    ownPartial=current.id===draftId && current.title.trim()===existing.title &&
      [before.summary,opening,opening.slice(0,120)].includes(current.summary) &&
      draftSettingsFingerprint({...current,summary:before.summary})===existing.metadata_fingerprint &&
      stableJson(preparedAutosaveIdentity(current.content,article,sources))===stableJson(uploadedVisibleIdentity(expected)) &&
      verifyRecoveryLinkTargets(article.html,current.content) &&
      verifyDraftStyles(existing.style_checks || [],draftStyleSummary(current.computedHtml || current.content)).ok;
  }
  if (current.id !== draftId || (!ownPartial && draftContentFingerprint(current) !== expectedContentHash))
    throw new BridgeError('CONTENT_CONFLICT', 'Target draft differs from --expected-content-hash and the byte-bound prepared article');
  if(!driver.accountName)throw new BridgeError('ACCOUNT_UNCONFIRMED','Update requires confirmed account identity');
  const change = prepareDraftUpdate(article,current,updateMode),contentMode=updateMode==='content';
  if(existing) {
    change.materialAssets=existing.material_assets;
    change.preservedSummary=existing.before_snapshot!.summary ?? '';
    existing.recovery_history=[...(existing.recovery_history || []),{at:new Date().toISOString(),phase:existing.phase,error:existing.edit_error || existing.error}];
  }
  const op: Operation = existing || { operation_id:id, fingerprint:fp, mode:'update',account_name:driver.accountName || undefined,
    update_mode:updateMode,before_snapshot:current,save_state:'pending_confirmation',
    title:contentMode ? article.title : current.title,body:normalizedText(article.bodyText),image_count:article.contentImages.length,
    expected_content_hash:expectedContentHash, style_fingerprint:draftStyleFingerprint(change.html),
    style_checks:draftStyleSummary(change.html),
    metadata_fingerprint:contentMode ? draftSettingsFingerprint(current) : draftMetadataFingerprint(current),visible_identity:draftVisibleIdentity(current.content),image_nodes_fingerprint:draftImageNodeFingerprint(current.content),
    status:'pending',phase:'prepared',baseline:[draftId],draft_id:draftId,url:current.url || null,
    images:article.contentImages.map(i=>({name:i.name,status:contentMode?'validated':'validated_for_reuse'})),error:null };
  op.status='pending';op.error=null;store.put(op);
  try {
    const result = await driver.update(change,async()=>{op.phase='saving';store.put(op);},async evidence=>{
      op.after_upload=evidence;store.put(op); // persist actual editor/asset evidence even if subsequent verification rejects it
      if(contentMode){
        const expected=uploadedDraftHtml(change,evidence.uploadedSources);
        if(stableJson(publicationIdentity(evidence.draft.content))!==stableJson(publicationIdentity(expected)))throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Uploaded image/text order differs from requested content');
        op.expected_images=imageIdentity(expected);op.expected_sequence=publicationIdentity(expected).sequence;store.put(op);
      }
    },async asset=>{
      if(!contentMode || !Number.isInteger(asset.index) || asset.index<0 || asset.index>=article.contentImages.length || hash(fs.readFileSync(article.contentImages[asset.index]!.localPath))!==asset.file_sha256)
        throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Material checkpoint does not bind to the requested package');
      op.material_assets=[...(op.material_assets || []).filter(a=>a.index!==asset.index),asset].sort((a,b)=>a.index-b.index);
      op.images[asset.index]!.status='material_uploaded';store.put(op);
    });
    if (result.draft_id !== draftId) throw new BridgeError('UPDATE_UNCONFIRMED', 'Update returned another draft ID');
    op.phase='verifying';store.put(op);
    return await reconcileUpdateOperation(store,driver,op);
  } catch (error) {
    op.status='uncertain';op.error=problem(error);op.edit_error=op.error;store.put(op);return receipt(op,driver.simulated);
  }
}

// The same transaction engine is used by live CDP and local fixtures. Store injection is for local tests.
export async function publishOperation(store: Store, driver: Driver, article: PreparedArticle, id: string, theme: string) {
  if(driver.simulated && !(store instanceof MemoryStore))throw new BridgeError('SIMULATION_STORE_REFUSED','Simulated operations require an isolated in-memory store');
  const fp = fingerprint(article, theme);
  let existing = store.get(id);
  if(existing?.save_state==='not_attempted' && existing.baseline_complete===false) { if(!matchesPublishFingerprint(existing,article,theme))throw new BridgeError('OPERATION_CONFLICT','operation-id belongs to different content');existing=undefined; }
  if (existing) {
    if (!matchesPublishFingerprint(existing,article,theme)) throw new BridgeError('OPERATION_CONFLICT', 'operation-id already belongs to different content');
    if (existing.status === 'saved') return receipt(existing, driver.simulated);
    return reconcileOperation(store, driver, existing); // never automatically clicks save again
  }
  // Read baseline before any editor creation. If it cannot be read, saving is not attempted.
  const op: Operation = { operation_id: id, fingerprint: fp, mode:'publish', title: article.title, account_name: driver.accountName || undefined,expected_account_name:driver.expectedAccountName || driver.accountName || undefined,
    body: normalizedText(article.bodyText), image_count: article.contentImages.length,
    status: 'pending', phase: 'prepared', baseline: [],baseline_complete:false,save_state:'not_attempted',
    draft_id: null, url: null, images: article.contentImages.map(i => ({ name: i.name, status: 'validated' })), error: null };
  store.put(op);
  try {
    const baseline=await driver.drafts();op.baseline=[...new Set(baseline.map(d=>d.id))];op.baseline_complete=true;op.account_name=driver.accountName || undefined;store.put(op);
    // Opening and editing may trigger backend autosave before a button click. Persist the boundary first.
    op.save_state='pending_confirmation';store.put(op);
    const result = await driver.save(article, async session => {
      if(session){const data=await session.cdp.send<any>('Runtime.evaluate',{expression:`document.querySelector('.rich_media_content .ProseMirror').innerHTML`,returnByValue:true},{sessionId:session.sessionId});if(data.exceptionDetails)throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Cannot capture uploaded image identities');op.expected_images=imageIdentity(data.result.value);op.expected_sequence=publicationIdentity(data.result.value).sequence;if(op.expected_images.length!==op.image_count || op.expected_images.some(x=>!x))throw new BridgeError('IMAGE_CONTENT_UNCONFIRMED','Uploaded image evidence incomplete');}
      else if(driver instanceof FixtureDriver)op.expected_images=driver.uploadedImages();else if(article.contentImages.length===0)op.expected_images=[];
      op.phase = 'saving'; store.put(op); // durable before the save button is clicked
    }, index => { if (op.images[index]) op.images[index]!.status = 'uploaded'; });
    if (!result.draft_id || result.draft_id === '0' || op.baseline.includes(result.draft_id)) throw new BridgeError('SAVE_UNCONFIRMED', 'Save did not produce a new draft ID');
    op.phase = 'verifying'; op.draft_id = result.draft_id; store.put(op);
    // Read back the draft listing, rather than trusting the save click, toast or URL alone.
    return await reconcileOperation(store, driver, op, result.draft_id);
  } catch (error) {
    op.status = 'uncertain'; op.error = problem(error);if(driver.accountName)op.account_name=driver.accountName; store.put(op);
    return receipt(op, driver.simulated);
  }
}

export class FixtureDriver implements Driver {
  readonly simulated = true;
  accountName: string | null;
  calls = { save: 0, drafts: 0, update:0, readDraft:0, repair:0, repairSave:0 };
  private saved = false;
  constructor(private data: any, readonly expectedAccountName = '测试公众号') { this.accountName = typeof data.account_name === 'string' ? data.account_name.trim() : null; }
  async check() {
    if (this.data.ready === false) throw new BridgeError('LOGIN_REQUIRED', 'Fixture: login required');
    if (!this.accountName) throw new BridgeError('ACCOUNT_UNCONFIRMED', 'Fixture: no account identity');
    if (this.accountName !== this.expectedAccountName) throw new BridgeError('ACCOUNT_MISMATCH', 'Fixture: account does not match');
  }
  async latest() { await this.check(); return this.data.latest; }
  async drafts(): Promise<Draft[]> {
    await this.check();
    this.calls.drafts++;
    if (this.data.drafts_error) throw new BridgeError('DRAFTS_UNAVAILABLE', 'Fixture: draft read failed');
    return this.saved ? this.data.after_drafts || [] : this.data.before_drafts || [];
  }
  async save(article: PreparedArticle, before: () => Promise<void>, uploaded: (i: number) => void) {
    await this.check();
    this.calls.save++;
    if (this.data.save === 'before_failure') throw new BridgeError('EDITOR_ERROR', 'Fixture: editor unavailable');
    for (const i of article.contentImages.keys()) uploaded(i);
    await before(); this.saved = true;
    if (this.data.save === 'timeout') throw new BridgeError('TIMEOUT', 'Fixture: save timed out');
    if (this.data.save === 'failed') throw new BridgeError('SAVE_REJECTED', 'Fixture: save rejected');
    return { draft_id: this.data.save_result?.draft_id || '', url: this.data.save_result?.url || '' };
  }
  async readDraft(id: string): Promise<Draft> {
    await this.check();this.calls.readDraft++;
    const rows = this.saved ? this.data.after_drafts || [] : this.data.before_drafts || [];
    const matches = rows.filter((d: Draft)=>d.id===id);
    if(matches.length!==1)throw new BridgeError('DRAFT_NOT_UNIQUE','Fixture: target not unique');
    return structuredClone(matches[0]);
  }
  async update(change: DraftUpdate, before:()=>Promise<void>, afterUpload?:(evidence:UpdateEvidence)=>Promise<void>) {
    await this.check();this.calls.update++;
    const current=await this.readDraft(change.draftId);
    if(draftContentFingerprint(current)!==change.expectedContentHash)throw new BridgeError('CONTENT_CONFLICT','Fixture: changed');
    if(this.data.update==='before_failure')throw new BridgeError('EDITOR_ERROR','Fixture: editor unavailable');
    const contentMode=change.updateMode==='content';
    const sources=contentMode ? change.uploadedSources || this.uploadedImages() || [] : [];
    const target=contentMode ? uploadedDraftHtml(change,sources) : change.html;
    const staged:Draft=structuredClone(this.data.update_editor || {...current,title:change.title || current.title,summary:change.preservedSummary ?? current.summary,content:target,computedHtml:target});
    await afterUpload?.({draft:staged,uploadedSources:sources});
    assertDraftTitle(staged,change.title || current.title);
    const protectedCurrent=change.preservedSummary===undefined?current:{...current,summary:change.preservedSummary};
    if((contentMode?draftSettingsFingerprint(staged):draftMetadataFingerprint(staged))!==(contentMode?draftSettingsFingerprint(protectedCurrent):draftMetadataFingerprint(current)))throw new BridgeError('METADATA_CHANGED','Fixture: settings changed');
    if(!contentMode && !compatibleDraftImageNodes(current.content,staged,draftImageNodeFingerprint(current.content)))throw new BridgeError('CONTENT_CHANGED','Fixture: original image attributes changed');
    if(stableJson(draftVisibleIdentity(staged.content))!==stableJson(draftVisibleIdentity(target)))throw new BridgeError('CONTENT_CHANGED','Fixture: requested content differs');
    if(!verifyDraftStyles(draftStyleSummary(change.html),draftStyleSummary(staged.computedHtml || staged.content)).ok)throw new BridgeError('STYLE_MISMATCH','Fixture: styles changed');
    await before();this.saved=true;
    if(this.data.update==='timeout')throw new BridgeError('TIMEOUT','Fixture: update timed out');
    return {draft_id:this.data.update_result?.draft_id || change.draftId,url:current.url};
  }
  async repairImage(change:RepairChange,afterUpload:(draft:Draft,source:string)=>Promise<void>,beforeSave:()=>Promise<void>) {
    await this.check();this.calls.repair++;
    const current=await this.readDraft(change.draftId);
    if(fullDraftFingerprint(current)!==fullDraftFingerprint(change.before))throw new BridgeError('CONTENT_CONFLICT','Fixture: changed before upload');
    if(hash(fs.readFileSync(change.image.localPath))!==change.imageDigest)throw new BridgeError('REPAIR_REFUSED','Fixture: changed package image');
    const staged:Draft=structuredClone(this.data.repair_after),source=this.data.repair_source;
    if(!staged || !source)throw new BridgeError('REPAIR_REFUSED','Fixture: missing uploaded evidence');
    await afterUpload(staged,source);
    assertRepairedSnapshot(change.before,staged,change.placeholder,change.index,source);
    const server:Draft=this.data.repair_server || current,final:Draft=this.data.repair_final || staged;
    if(![fullDraftFingerprint(current),fullDraftFingerprint(staged)].includes(fullDraftFingerprint(server)))throw new BridgeError('CONTENT_CONFLICT','Fixture: concurrent server change');
    assertRepairedSnapshot(change.before,final,change.placeholder,change.index,source);
    if(fullDraftFingerprint(final)!==fullDraftFingerprint(staged))throw new BridgeError('CONTENT_CONFLICT','Fixture: concurrent editor change');
    await beforeSave();this.calls.repairSave++;this.saved=true;
    if(this.data.repair==='timeout')throw new BridgeError('TIMEOUT','Fixture: repair timed out');
    return {draft_id:change.draftId,url:current.url};
  }
  uploadedImages():string[]|undefined { const value=this.data.uploaded_image_sources;return Array.isArray(value)?value:undefined; }
  close() {}
}

export function parseArgs(args: string[]): Options {
  const command = args.shift();
  if (!['check', 'latest', 'publish', 'update', 'reconcile','inspect-repair','repair-image'].includes(command || '')) throw new BridgeError('INVALID_INPUT', 'Unknown command');
  const result: Options = { command: command as Options['command'], dryRun: false, stateDir: fileURLToPath(new URL('../.state/wechat', import.meta.url)), timeoutMs: 120000 };
  const names: Record<string, keyof Options> = { '--fixture': 'fixture', '--state-dir': 'stateDir', '--timeout-ms': 'timeoutMs', '--markdown': 'markdown', '--title': 'title', '--theme': 'theme', '--operation-id': 'operationId', '--account-name': 'accountName', '--draft-id':'draftId','--expected-content-hash':'expectedContentHash','--layout':'layout','--run-dir':'runDir','--connection-config':'connectionConfig','--deadline-ms':'deadlineMs','--progress-file':'progressFile','--article-url':'articleUrl','--attempt-id':'attemptId' };
  names['--update-mode']='updateMode';
  names['--placeholder']='placeholder';names['--expected-snapshot-hash']='expectedSnapshotHash';names['--expected-package-hash']='expectedPackageHash';
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if(flag==='--resume-before-save') {if(seen.has(flag))throw new BridgeError('INVALID_INPUT','Duplicate flag');seen.add(flag);result.resumeBeforeSave=true;continue;}
    if (seen.has(flag)) throw new BridgeError('INVALID_INPUT', 'Duplicate option: ' + flag);
    seen.add(flag);
    if (flag === '--dry-run') { result.dryRun = true; continue; }
    const key = names[flag]; const value = args[++i];
    if (!key || !value || value.startsWith('--')) throw new BridgeError('INVALID_INPUT', 'Unknown option or missing value: ' + flag);
    (result as any)[key] = ['timeoutMs','deadlineMs'].includes(key) ? Number(value) : value;
  }
  if(result.operationId && (!/^[A-Za-z0-9_-]{1,128}$/.test(result.operationId) || !['publish','update','reconcile','repair-image'].includes(result.command)))throw new BridgeError('INVALID_INPUT','Invalid or unrelated --operation-id');
  if (result.fixture && !result.dryRun) throw new BridgeError('INVALID_INPUT', '--fixture requires --dry-run');
  result.accountName = result.accountName?.trim();
  if (!result.dryRun && !result.accountName) throw new BridgeError('INVALID_INPUT', 'Live commands require --account-name');
  if (!Number.isSafeInteger(result.timeoutMs) || result.timeoutMs < 100 || result.timeoutMs > 600000) throw new BridgeError('INVALID_INPUT', '--timeout-ms must be an integer from 100 to 600000');
  if (['publish','update','inspect-repair','repair-image'].includes(result.command) && (!result.markdown || !result.title?.trim() || !['warm', 'cool'].includes(result.theme || ''))) throw new BridgeError('INVALID_INPUT', 'Command requires --markdown, --title and --theme warm|cool');
  if (result.title && [...result.title].length > 64) throw new BridgeError('INVALID_INPUT', 'title exceeds 64 characters');
  if (['publish', 'update', 'reconcile','repair-image'].includes(result.command) && !/^[A-Za-z0-9_-]{1,128}$/.test(result.operationId || '')) throw new BridgeError('INVALID_INPUT', 'Command requires a safe --operation-id');
  if(result.command==='update') {
    result.updateMode ??= 'formatting';
    if(!['formatting','content'].includes(result.updateMode))throw new BridgeError('INVALID_INPUT','--update-mode must be formatting|content');
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(result.draftId || '') || result.draftId==='0' || !/^[a-fA-F0-9]{64}$/.test(result.expectedContentHash || ''))
      throw new BridgeError('INVALID_INPUT','update requires safe --draft-id and SHA-256 --expected-content-hash');
    result.expectedContentHash=result.expectedContentHash!.toLowerCase();
  } else if(result.expectedContentHash || result.updateMode || result.resumeBeforeSave) throw new BridgeError('INVALID_INPUT','Update parameters are only valid for update');
  if(['inspect-repair','repair-image'].includes(result.command)) {
    if(!seen.has('--account-name') || !result.accountName?.trim() || !/^[A-Za-z0-9_-]{1,128}$/.test(result.draftId || '') || result.draftId==='0' || !/^WECHATIMGPH_[1-9]\d*$/.test(result.placeholder || ''))throw new BridgeError('INVALID_INPUT','Repair requires explicit account, draft ID and placeholder');
    if(result.command==='repair-image' && (!/^[a-f0-9]{64}$/.test(result.expectedSnapshotHash || '') || !/^[a-f0-9]{64}$/.test(result.expectedPackageHash || '')))throw new BridgeError('INVALID_INPUT','Repair requires snapshot and package SHA-256');
    if(result.command==='inspect-repair' && (result.expectedSnapshotHash || result.expectedPackageHash))throw new BridgeError('INVALID_INPUT','Inspection does not accept expected hashes');
  } else if((result.command!=='update' && result.draftId) || result.placeholder || result.expectedSnapshotHash || result.expectedPackageHash)throw new BridgeError('INVALID_INPUT','Repair parameters used with another command');
  if(result.attemptId && !/^[a-f0-9]{32}$/.test(result.attemptId))throw new BridgeError('INVALID_INPUT','Invalid --attempt-id');
  if(result.deadlineMs!==undefined && (!Number.isSafeInteger(result.deadlineMs) || result.deadlineMs<=0))throw new BridgeError('INVALID_INPUT','Invalid --deadline-ms');
  if(result.articleUrl && (result.command!=='latest' || !/^https:\/\/mp\.weixin\.qq\.com\/s(?:[/?]|$)/.test(result.articleUrl)))throw new BridgeError('INVALID_INPUT','--article-url requires latest and a WeChat article URL');
  result.stateDir = path.resolve(result.stateDir);
  if (result.markdown) result.markdown = path.resolve(result.markdown);
  if(result.layout)result.layout=path.resolve(result.layout);
  if(result.runDir)result.runDir=path.resolve(result.runDir);
  return result;
}

interface BridgeResources { diagnostics?:Diagnostics; driver?: Driver; article?: PreparedArticle; unlock?: ()=>void }
// Finalizers are independent: none can discard a publication receipt or prevent another cleanup attempt.
export function finalizeBridgeResult(result: any, resources: BridgeResources) {
  const finish=(fn?:()=>void)=>{
    if(!fn)return {status:'not_needed',error:null};
    try{fn();return {status:'cleaned',error:null};}catch(error){return {status:'failed',error:problem(error)};}
  };
  const connection_cleanup=finish(resources.driver ? ()=>resources.driver!.close() : undefined);
  const cleanup=finish(resources.article ? ()=>resources.article!.cleanup() : undefined);
  const unlock=finish(resources.unlock);
  return {...result,cleanup,unlock,connection_cleanup};
}
export async function runBridge(options: Options) {
  const resources:BridgeResources={diagnostics:new Diagnostics(options.dryRun?undefined:options.progressFile || process.env.WECHAT_BRIDGE_PROGRESS_FILE)};
  options.deadlineMs=Math.min(options.deadlineMs ?? Infinity,Date.now()+options.timeoutMs);
  const result=await executeBridge(options,resources);
  return redact({...finalizeBridgeResult(result,resources),diagnostics:resources.diagnostics!.snapshot(),current_stage:resources.diagnostics!.current_stage,last_completed_stage:resources.diagnostics!.last_completed_stage});
}
async function executeBridge(options: Options, resources: BridgeResources) {
  if (!options.dryRun && !options.accountName?.trim()) throw new BridgeError('INVALID_INPUT', 'Live commands require --account-name');
  const fallback = () => options.command === 'check' ? 'not_ready' : options.command === 'latest' ? 'unavailable' : options.command === 'reconcile' ? 'uncertain' : 'failed';
  let driver: Driver | undefined; let article: PreparedArticle | undefined; let unlock: (() => void) | undefined;
  try {
    if(options.operationId && (!/^[A-Za-z0-9_-]{1,128}$/.test(options.operationId) || !['publish','update','reconcile','repair-image'].includes(options.command)))throw new BridgeError('INVALID_INPUT','Invalid or unrelated operation ID');
    if(options.command==='repair-image' && !options.dryRun)return {...base(options.operationId),status:'failed',save_state:'not_attempted',error:{code:'LIVE_REPAIR_DISABLED',message:'Live repair requires server-side atomic concurrency and verified uploaded image byte provenance; use local dry-run only'}};
    // All simulation happens in memory. No profile, lock or operation file is ever written in dry-run.
    if (options.dryRun) {
      if (['publish','update','inspect-repair','repair-image'].includes(options.command)) article = await convertMarkdown(options.markdown!, { title: options.title!, theme: options.theme!, ...{layout:options.layout,runDir:options.runDir} });
      if (!options.fixture) return { ...base(options.operationId), status: ['publish','update','reconcile','repair-image','inspect-repair'].includes(options.command) ? 'dry_run' : fallback(), dry_run: true, simulated: true,
        images: article?.contentImages.map(i => ({name: i.name, status: 'validated'})) || [],
        ...(options.command === 'latest' ? compatibleRecord(null) : {}), error: options.command === 'check' || options.command === 'latest' ? { code: 'DRY_RUN_NO_FIXTURE', message: 'No account accessed; provide a fixture to simulate readiness or latest' } : null };
      const data = JSON.parse(fs.readFileSync(options.fixture, 'utf8'));
      driver = new FixtureDriver(data, options.accountName);
      await driver.check();
      if (options.command === 'check') { return { ...base(), status: 'ready', account_name: driver.accountName, dry_run: true, simulated: true }; }
      if (options.command === 'latest') return { ...base(), ...compatibleRecord(await driver.latest()), account_name: driver.accountName, dry_run: true, simulated: true };
      if(options.command==='inspect-repair')return {...base(),status:'dry_run',simulation:await inspectRepair(driver,article!,options.theme!,options.draftId!,options.placeholder!),simulated:true,live_verified:false};
      const store = new MemoryStore();
      if (data.operation) store.put(data.operation);
      const op = store.get(options.operationId!);
      const result = options.command === 'publish' ? await publishOperation(store, driver, article!, options.operationId!, options.theme!) : options.command==='update' ? await updateOperation(store,driver,article!,options.operationId!,options.theme!,options.draftId!,options.expectedContentHash!,options.updateMode,options.resumeBeforeSave) : options.command==='repair-image' ? await repairImageOperation(store,driver,article!,options.operationId!,options.theme!,options.draftId!,options.placeholder!,options.expectedSnapshotHash!,options.expectedPackageHash!) : op ? await reconcileOperation(store, driver, op) : { ...base(options.operationId), status: 'uncertain', error: {code: 'OPERATION_NOT_FOUND', message: 'Fixture has no prior operation'} };
      return { ...result, status: 'dry_run', simulated_status: result.status, draft_id: null, url: null, simulation: result, simulated: true, live_verified: false };
    }
    if (options.fixture) throw new BridgeError('INVALID_INPUT', '--fixture requires --dry-run');
    if (['publish','update','reconcile'].includes(options.command)) unlock = acquireLock(options.stateDir);
    let store = new DiskStore(options.stateDir);
    if(['publish','update'].includes(options.command) && options.operationId && !store.get(options.operationId)){
      const folder=path.join(options.stateDir,'deliveries',options.operationId);
      const traces=[path.join(options.stateDir,'executions',options.operationId+'.json'),path.join(folder,'receipt.json'),path.join(options.stateDir,'recoveries',options.operationId+'.json'),path.join(folder,'request.json'),path.join(folder,'attempt.json')];
      let currentDeliveryAttempt=false;
      if(options.attemptId && !fs.existsSync(traces[0]!) && !fs.existsSync(traces[2]!))try{
        const attempt=JSON.parse(fs.readFileSync(path.join(folder,'attempt.json'),'utf8')),priorReceipt=JSON.parse(fs.readFileSync(path.join(folder,'receipt.json'),'utf8')),request=JSON.parse(fs.readFileSync(path.join(folder,'request.json'),'utf8'));
        const requestMatches=request.operation_id===options.operationId && (!request.account_name || request.account_name===options.accountName) && request.mode===options.command && request.theme===options.theme &&
          (options.command==='update' ? request.draft_id===options.draftId && (request.update_mode || 'formatting')===(options.updateMode || 'formatting') && String(request.expected_content_hash || '').toLowerCase()===String(options.expectedContentHash || '').toLowerCase() : !request.draft_id);
        currentDeliveryAttempt=requestMatches && attempt.attempt_id===options.attemptId && attempt.operation_id===options.operationId && attempt.command===options.command && attempt.deadline_ms===options.deadlineMs && priorReceipt.operation_id===options.operationId && priorReceipt.publication?.operation_id===options.operationId && priorReceipt.publication?.command===options.command && priorReceipt.publication?.attempt_id===options.attemptId && Date.now()<attempt.deadline_ms;
      }catch{}
      if(traces.some(p=>fs.existsSync(p)) && !currentDeliveryAttempt)throw new BridgeError('OPERATION_HISTORY_MISSING','Prior execution evidence exists but the operation record is missing; reconcile this operation, do not recreate');
      if(options.command==='update')store=new DiskStore(options.stateDir,options.operationId);
    }
    if(options.operationId && !(options.command==='reconcile' && store.get(options.operationId)?.mode==='repair-image')){const target=path.join(options.stateDir,'executions',options.operationId+'.json');fs.mkdirSync(path.dirname(target),{recursive:true});if(!fs.existsSync(target))fs.writeFileSync(target,JSON.stringify({operation_id:options.operationId,command:options.command,...(options.command==='update'?{draft_id:options.draftId}:{}),attempt_id:options.attemptId || null,created_at:new Date().toISOString(),save_state:options.command==='reconcile'?'pending_confirmation':'not_attempted',phase:'before_connection'},null,2));}

    // A saved receipt can be used without opening the browser.
    if (options.command === 'reconcile') {
      const op = store.get(options.operationId!);
      if (!op) {
        driver=new BrowserDriver(options.stateDir,options.timeoutMs,options.accountName,{connectionConfig:options.connectionConfig,deadlineMs:options.deadlineMs,diagnostics:resources.diagnostics});
        await driver.check();
        const prior=path.join(options.stateDir,'deliveries',options.operationId!,'receipt.json');
        let archived:any=null;try{archived=JSON.parse(fs.readFileSync(prior,'utf8'));}catch{}
        const rows=await driver.drafts();
        const recovery={...base(options.operationId),status:'uncertain',save_state:'pending_confirmation',account_name:driver.accountName,error:{code:'OPERATION_NOT_FOUND',message:'Historical execution/baseline is missing; read-only reconciliation cannot prove no save. Do not recreate automatically'},historical_receipt_found:!!archived,archive:archived?.archive || null,observed_drafts:rows.map(d=>({id:d.id,title:d.title})),live_verified:false};
        const target=path.join(options.stateDir,'recoveries',options.operationId!+'.json');fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,JSON.stringify(redact(recovery),null,2));return recovery;
      }
      if (op.account_name !== options.accountName) throw new BridgeError(op.account_name ? 'ACCOUNT_MISMATCH' : 'ACCOUNT_UNCONFIRMED', 'Operation account identity differs or is missing');
      if (op.status === 'saved' && op.mode !== 'update' && op.mode!=='repair-image') return receipt(op, false);
      driver = new BrowserDriver(options.stateDir, options.timeoutMs, options.accountName,{connectionConfig:options.connectionConfig,deadlineMs:options.deadlineMs,diagnostics:resources.diagnostics});
      return await reconcileOperation(store, driver, op);
    }
    if (['publish','update','inspect-repair'].includes(options.command)) {
      article = await convertMarkdown(options.markdown!, { title: options.title!, theme: options.theme!, ...{layout:options.layout,runDir:options.runDir} });
      const existing = options.operationId ? store.get(options.operationId) : undefined;
      if (existing && existing.account_name !== options.accountName && !(existing.save_state==='not_attempted' && existing.baseline_complete===false && existing.expected_account_name===options.accountName)) throw new BridgeError(existing.account_name ? 'ACCOUNT_MISMATCH' : 'ACCOUNT_UNCONFIRMED', 'Operation account identity differs or is missing');
      if (options.command==='publish' && existing?.status === 'saved') {
        if (!matchesPublishFingerprint(existing,article,options.theme!)) throw new BridgeError('OPERATION_CONFLICT', 'operation-id belongs to different content');
        return receipt(existing, false);
      }
      driver = new BrowserDriver(options.stateDir, options.timeoutMs, options.accountName,{connectionConfig:options.connectionConfig,deadlineMs:options.deadlineMs,diagnostics:resources.diagnostics});
      if(options.command==='inspect-repair')return {...base(),status:'ready',...await inspectRepair(driver,article,options.theme!,options.draftId!,options.placeholder!),live_verified:true};
      if(options.command==='update') return await updateOperation(store,driver,article,options.operationId!,options.theme!,options.draftId!,options.expectedContentHash!,options.updateMode,options.resumeBeforeSave);
      return await publishOperation(store, driver, article, options.operationId!, options.theme!);
    }
    driver = new BrowserDriver(options.stateDir, options.timeoutMs, options.accountName,{connectionConfig:options.connectionConfig,deadlineMs:options.deadlineMs,diagnostics:resources.diagnostics});
    if (options.command === 'check') { await driver.check(); return { ...base(), status: 'ready', account_name: driver.accountName, live_verified: true }; }
    const result = compatibleRecord(await (driver as BrowserDriver).latest(options.articleUrl));
    return { ...base(), ...result, account_name: driver.accountName, live_verified: result.status === 'ok' };
  } catch (error) {
    return { ...base(options.operationId), ...(options.command === 'latest' ? compatibleRecord(null) : {}), status: options.dryRun && ['publish', 'update', 'reconcile','repair-image','inspect-repair'].includes(options.command) ? 'dry_run' : (error as any)?.code==='OPERATION_HISTORY_MISSING'?'uncertain':fallback(),
      save_state: (['publish','update','reconcile','repair-image'].includes(options.command) && !options.dryRun ? new DiskStore(options.stateDir).get(options.operationId!)?.save_state || (options.command==='reconcile' || (error as any)?.code==='OPERATION_HISTORY_MISSING'?'pending_confirmation':'not_attempted') : undefined),
      ...(options.dryRun ? { simulated: true, dry_run: true, simulated_status: fallback() } : {}), account_name: driver?.accountName || null, expected_account_name: options.accountName || null, error: problem(error) };
  } finally { resources.driver=driver;resources.article=article;resources.unlock=unlock; }
}

export async function supervisedCli(options: Options, args: string[]): Promise<any> {
  const deadline=Math.min(options.deadlineMs ?? Infinity,Date.now()+options.timeoutMs);
  let progress:any={current_stage:'worker_start',last_completed_stage:null};
  const file=options.progressFile || (!options.dryRun ? path.join(options.stateDir,'diagnostics',`${options.operationId || options.command}-${Date.now()}.json`):undefined);
  const workerArgs=[...args];
  if(!args.includes('--deadline-ms'))workerArgs.push('--deadline-ms',String(deadline));
  if(file && !args.includes('--progress-file'))workerArgs.push('--progress-file',file);
  return new Promise(resolve=>{
    const child=spawn(process.execPath,[fileURLToPath(import.meta.url),...workerArgs],{env:{...process.env,WECHAT_BRIDGE_WORKER:'1'},windowsHide:true,stdio:['ignore','pipe','pipe','ipc']});
    let stdout='';let expired=false;let finished=false;let stderrLine='';let skippingLongLine=false;
    const stderrWrite=(value:string)=>{for(const piece of value.split(/(?<=\n)/)){if(skippingLongLine){if(piece.endsWith('\n'))skippingLongLine=false;continue;}stderrLine+=piece;if(stderrLine.length>65536){process.stderr.write('[wechat-bridge] overlong diagnostic line omitted\n');stderrLine='';skippingLongLine=!piece.endsWith('\n');}else if(piece.endsWith('\n')){process.stderr.write(redact(stderrLine));stderrLine='';}}};
    const finish=(result:any)=>{if(finished)return;finished=true;clearTimeout(timer);resolve(redact({...result,diagnostics:progress,current_stage:progress.current_stage,last_completed_stage:progress.last_completed_stage,diagnostics_file:file || null}));};
    child.on('message',(data:any)=>{if(data?.type==='wechat_progress'){const {type,...rest}=data;progress=rest;}});
    const unavailable=(code:string)=>{
      if(file && fs.existsSync(file))try{progress=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
      let op:Operation|undefined;try{op=options.operationId ? new DiskStore(options.stateDir).get(options.operationId):undefined;}catch{}
      return {...base(options.operationId),status:options.dryRun && ['publish','update','reconcile','repair-image','inspect-repair'].includes(options.command)?'dry_run':options.command==='check'?'not_ready':options.command==='latest'?'unavailable':'uncertain',
        ...(options.command==='latest'?compatibleRecord(null):{}),...(options.dryRun?{simulated:true,dry_run:true,simulated_status:'uncertain'}:{}),
        save_state:op?.save_state || 'pending_confirmation',error:{code,message:code==='TIMEOUT'?'Shared deadline expired; reconcile the original operation if saving may have begun':'Worker did not return a complete receipt'},worker_pid:child.pid};
    };
    const timer=setTimeout(()=>{expired=true;child.kill();finish(unavailable('TIMEOUT'));},Math.max(1,deadline-Date.now())+300);
    child.stdout.on('data',chunk=>{stdout+=chunk;});child.stderr.on('data',chunk=>stderrWrite(String(chunk)));
    child.on('error',()=>finish(unavailable('WORKER_FAILED')));
    child.on('close',()=>{if(stderrLine)process.stderr.write(redact(stderrLine));if(expired){finish(unavailable('TIMEOUT'));return;}try{finish(JSON.parse(stdout));}catch{finish(unavailable('WORKER_FAILED'));}});
  });
}

if (import.meta.main) {
  // Vendor logging must never contaminate the single JSON receipt on stdout.
  const rawError=console.error.bind(console);
  console.error=(...args:any[])=>rawError(...args.map(value=>redact(value)));
  console.log = (...args: any[]) => console.error(...args);
  let result: any;
  try {
    const args = process.argv.slice(2); const options = parseArgs([...args]);
    result = process.env.WECHAT_BRIDGE_WORKER === '1' ? await runBridge(options) : await supervisedCli(options, args);
  }
  catch (error) { result = { ...base(), status: 'failed', error: problem(error) }; }
  process.stdout.write(JSON.stringify(result) + '\n');
}
