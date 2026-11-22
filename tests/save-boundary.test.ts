import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Window } from 'happy-dom';
import { connectSocket } from '../vendor/baoyu-wechat/connection.ts';
import { Deadline } from '../vendor/baoyu-wechat/diagnostics.ts';
import { BrowserDriver, BridgeError, type Draft, type Driver } from '../vendor/baoyu-wechat/browser.ts';
import { convertMarkdown, type PreparedArticle } from '../vendor/baoyu-wechat/md-to-wechat.ts';
import { saveDraftVerified, saveDraftUpdateVerified } from '../vendor/baoyu-wechat/wechat-article.ts';
import { FixtureDriver, MemoryStore, imageIdentity, parseArgs, publishOperation, reconcileOperation, runBridge,
  type Operation } from '../scripts/wechat_bridge.ts';

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-save-boundary-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
};
const prepare = async () => {
  const article = await convertMarkdown(path.join(import.meta.dir, 'fixtures', 'wechat', '文章.md'), { title: '保存边界', theme: 'warm' });
  cleanup.push(() => article.cleanup()); return article;
};
const uploaded = ['http://127.0.0.1/images/first.png', 'http://127.0.0.1/images/second.png'];
async function rejection(pending: Promise<unknown>): Promise<any> {
  // Bun's .rejects matcher can block its own in-process WebSocket responder.
  // Settle the operation first, then assert the error and the absence of clicks.
  try { await pending; } catch (error) { return error; }
  throw new Error('Expected the operation to reject');
}
function draft(article: PreparedArticle, sources = uploaded): Draft {
  return { id: 'local-new-42', title: article.title, url: 'http://127.0.0.1/draft/local-new-42',
    content: article.html.match(/<body>([\s\S]*)<\/body>/)![1]!
      .replace(/WECHATIMGPH_(\d+)/g, (_, index: string) => sources[Number(index) - 1]!) };
}
class HistoryStore extends MemoryStore {
  history: Operation[] = [];
  override put(op: Operation) { this.history.push(structuredClone(op)); super.put(op); }
}

// The editor's JavaScript is evaluated through the production socket transport;
// no browser process, profile, clipboard or real WeChat request is involved.
async function localEditor(existingId?: string) {
  const win = new Window({ url: 'http://127.0.0.1/editor' + (existingId ? '?appmsgid=' + existingId : ''),
    settings: { enableJavaScriptEvaluation: false, disableCSSFileLoading: true, disableJavaScriptFileLoading: true,
      disableIframePageLoading: true } });
  (win as any).SyntaxError = SyntaxError; // Bun/happy-dom VM intrinsic; scripts stay disabled.
  win.document.body.innerHTML = '<div id="js_submit"><button>保存草稿</button></div>';
  let clicks = 0;
  win.document.querySelector('button')!.addEventListener('click', () => {
    clicks++; win.history.replaceState({}, '', '?appmsgid=' + (existingId || 'local-new-42'));
  });
  const requests: any[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch(req, server) { if (server.upgrade(req)) return; return new Response('local only', { status: 404 }); },
    websocket: { message(ws, raw) {
      const request = JSON.parse(String(raw)); requests.push(request);
      try {
        if (request.method !== 'Runtime.evaluate') throw new Error('Unexpected method: ' + request.method);
        const execute = new Function('window', 'document', 'location', 'URL', `return (${request.params.expression});`);
        const value = execute(win, win.document, win.location, URL);
        ws.send(JSON.stringify({ id: request.id, result: { result: { value } } }));
      } catch (error: any) { ws.send(JSON.stringify({ id: request.id, error: { message: error.message } })); }
    } },
  });
  const d = new Deadline(Date.now() + 3000);
  const cdp = await connectSocket(`ws://127.0.0.1:${server.port}/editor`, d);
  cleanup.push(async () => { cdp.close(); d.close(); await server.stop(true); await win.happyDOM.close(); });
  return { session: { cdp, sessionId: 'local-editor', targetId: 'local-editor' }, win, requests, deadline: d,
    get clicks() { return clicks; } };
}

function localBackend(dir: string, list: () => unknown) {
  const requests: any[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      if (new URL(req.url).pathname === '/json/version')
        return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/cdp` });
      if (server.upgrade(req)) return; return new Response('', { status: 404 });
    }, websocket: { message(ws, raw) {
      const r = JSON.parse(String(raw)); requests.push(r);
      let result: any = {};
      if (r.method === 'Target.getTargets') result = { targetInfos: [{ targetId: 'page', type: 'page', url: 'https://mp.weixin.qq.com/cgi-bin/home?token=local' }] };
      else if (r.method === 'Target.attachToTarget') result = { sessionId: 'local' };
      else if (r.method === 'Runtime.evaluate') {
        const expression: string = r.params.expression;
        const value = expression.includes('action=list_ex') ? list()
          : expression.includes('nick_name') ? '测试公众号'
          : { url: 'https://mp.weixin.qq.com/cgi-bin/home?token=local', qr: false, captcha: false };
        result = { result: { value } };
      } else if (!['Page.enable', 'Runtime.enable', 'DOM.enable', 'Page.setWebLifecycleState', 'Page.bringToFront'].includes(r.method))
        throw new Error('Read-only backend attempted a mutation: ' + r.method);
      ws.send(JSON.stringify({ id: r.id, result }));
    } },
  });
  cleanup.push(() => server.stop(true));
  const connectionConfig = path.join(dir, 'connection.json');
  fs.writeFileSync(connectionConfig, JSON.stringify({ mode: 'cdp', endpoint: `http://127.0.0.1:${server.port}` }));
  return { connectionConfig, requests };
}

describe('durable publish boundary and retry rules', () => {
  test('baseline failure stays not_attempted; same operation can retry after read access recovers', async () => {
    const article = await prepare(), store = new HistoryStore();
    const data = { account_name: '测试公众号', drafts_error: true, uploaded_image_sources: uploaded,
      before_drafts: [], after_drafts: [draft(article)], save_result: { draft_id: 'local-new-42' } };
    const driver = new FixtureDriver(data);
    const first = await publishOperation(store, driver, article, 'baseline-retry', 'warm');
    expect(first).toMatchObject({ status: 'uncertain', save_state: 'not_attempted', phase: 'prepared',
      error: { code: 'DRAFTS_UNAVAILABLE' }, live_verified: false });
    expect(store.get('baseline-retry')).toMatchObject({ baseline_complete: false, save_state: 'not_attempted' });
    expect(store.history.every(op => op.save_state === 'not_attempted')).toBe(true);
    expect(driver.calls.save).toBe(0);
    data.drafts_error = false;
    const second = await publishOperation(store, driver, article, 'baseline-retry', 'warm');
    expect(second).toMatchObject({ status: 'saved', save_state: 'saved', draft_id: 'local-new-42', live_verified: false });
    expect(store.get('baseline-retry')).toMatchObject({ baseline_complete: true, expected_images: uploaded });
    expect(driver.calls.save).toBe(1);
    await publishOperation(store, driver, article, 'baseline-retry', 'warm');
    expect(driver.calls.save).toBe(1);
  });
  test('a not_attempted retry cannot repurpose the same operation ID for another payload', async () => {
    const article = await prepare(), store = new MemoryStore();
    const driver = new FixtureDriver({ account_name: '测试公众号', drafts_error: true });
    await publishOperation(store, driver, article, 'retry-conflict', 'warm');
    const original = store.get('retry-conflict');
    await expect(publishOperation(store, driver, { ...article, title: '另一标题' }, 'retry-conflict', 'warm'))
      .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
    expect(store.get('retry-conflict')).toEqual(original); expect(driver.calls.save).toBe(0);
  });
  test('runBridge retries a persisted not_attempted baseline failure after discovering account identity', async () => {
    const dir = temp(), id = 'disk-baseline-retry'; let reads = 0;
    const mock = localBackend(dir, () => { reads++; return { base_resp: { ret: -1 } }; });
    const options = { command: 'publish' as const, dryRun: false, accountName: '测试公众号', stateDir: dir, timeoutMs: 3000,
      markdown: path.join(import.meta.dir, 'fixtures', 'wechat', '文章.md'), title: '保存边界', theme: 'warm' as const,
      operationId: id, connectionConfig: mock.connectionConfig };
    const opFile = path.join(dir, 'operations', createHash('sha256').update(id).digest('hex') + '.json');
    const first = await runBridge({ ...options });
    expect(first).toMatchObject({ status: 'uncertain', save_state: 'not_attempted', error: { code: 'DRAFTS_UNAVAILABLE' } });
    expect(JSON.parse(fs.readFileSync(opFile, 'utf8'))).toMatchObject({ baseline_complete: false, save_state: 'not_attempted' });
    expect(reads).toBe(1);
    // A second baseline failure is intentional: the retry must reach the backend
    // again, without opening an editor or being rejected by stale local identity.
    const second = await runBridge({ ...options });
    expect(second).toMatchObject({ status: 'uncertain', save_state: 'not_attempted', error: { code: 'DRAFTS_UNAVAILABLE' } });
    expect(reads).toBe(2);
    expect(mock.requests.some(r => /createTarget|navigate|Input\./.test(r.method))).toBe(false);
  });
  test('editor entry is durably pending_confirmation even if failure precedes the save callback', async () => {
    const article = await prepare(), store = new HistoryStore();
    const driver = new FixtureDriver({ account_name: '测试公众号', before_drafts: [], save: 'before_failure' });
    const save = driver.save.bind(driver);
    driver.save = async (...args) => {
      expect(store.get('editor-failure')).toMatchObject({ baseline_complete: true, phase: 'prepared',
        save_state: 'pending_confirmation' });
      return save(...args);
    };
    const first = await publishOperation(store, driver, article, 'editor-failure', 'warm');
    expect(first).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation', error: { code: 'EDITOR_ERROR' } });
    expect(store.history.map(op => op.save_state).slice(0, 3)).toEqual(['not_attempted', 'not_attempted', 'pending_confirmation']);
    await publishOperation(store, driver, article, 'editor-failure', 'warm');
    expect(driver.calls.save).toBe(1); // Editor autosave is possible: only readback is permitted now.
  });
  test('beforeSave persists image identity from uploaded DOM independently of listing/readback', async () => {
    const article = await prepare(), store = new MemoryStore(), editor = await localEditor();
    const row = draft(article);
    editor.win.document.body.innerHTML += '<div class="rich_media_content"><div class="ProseMirror">' +
      row.content + '</div></div>';
    const secondImage = editor.win.document.querySelectorAll('.ProseMirror img')[1]!;
    secondImage.setAttribute('data-src', uploaded[1]!);
    secondImage.setAttribute('src', 'blob:temporary');
    let saved = false, calls = 0;
    const driver: Driver = { simulated: true, accountName: '测试公众号', async check() {}, async latest() {},
      async drafts() { return saved ? [row] : []; }, async readDraft(id) { expect(id).toBe(row.id); return row; },
      async update() { throw new Error('Unexpected update'); }, close() {},
      async save(_article, beforeSave, report) {
        calls++;
        expect(store.get('dom-images')?.save_state).toBe('pending_confirmation');
        await beforeSave(editor.session);
        expect(store.get('dom-images')).toMatchObject({ phase: 'saving', expected_images: uploaded });
        expect(store.get('dom-images')?.expected_sequence).toBeString();
        report(0); report(1); saved = true;
        return { draft_id: row.id, url: row.url };
      } };
    expect(await publishOperation(store, driver, article, 'dom-images', 'warm'))
      .toMatchObject({ status: 'saved', save_state: 'saved', live_verified: false });
    expect(editor.requests.filter(r => r.method === 'Runtime.evaluate')).toHaveLength(1);
    expect(calls).toBe(1);
  });
  test('fixture without explicit uploaded_image_sources cannot infer proof from after_drafts', async () => {
    const article = await prepare(), store = new MemoryStore();
    const driver = new FixtureDriver({ account_name: '测试公众号', before_drafts: [], after_drafts: [draft(article)],
      save_result: { draft_id: 'local-new-42' } });
    const result = await publishOperation(store, driver, article, 'no-independent-images', 'warm');
    expect(result).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation',
      error: { code: 'IMAGE_CONTENT_UNCONFIRMED' }, live_verified: false });
    expect(store.get('no-independent-images')?.expected_images).toBeUndefined();
    expect(driver.calls.readDraft).toBe(1);
  });
  test('save timeout reconciles the original operation without a second save', async () => {
    const article = await prepare(), store = new MemoryStore();
    const driver = new FixtureDriver({ account_name: '测试公众号', before_drafts: [], after_drafts: [draft(article)],
      uploaded_image_sources: uploaded, save: 'timeout' });
    const first = await publishOperation(store, driver, article, 'timeout-retry', 'warm');
    expect(first).toMatchObject({ save_state: 'pending_confirmation', error: { code: 'TIMEOUT' }, status: 'uncertain' });
    const second = await publishOperation(store, driver, article, 'timeout-retry', 'warm');
    expect(second).toMatchObject({ status: 'saved', save_state: 'saved', draft_id: 'local-new-42' });
    expect(driver.calls.save).toBe(1);
  });
});

describe('same-ID readback binds image identity and order', () => {
  test('identity ignores editor pseudo images and normalizes only supported mmbiz asset sizes', () => {
    const base = 'https://mmbiz.qpic.cn/mmbiz_png/same-asset';
    expect(imageIdentity(`<img class="ProseMirror-separator" src="data:image/gif;base64,AA"><img src="${base}/0">`))
      .toEqual(imageIdentity(`<img src="${base}/640">`));
    expect(imageIdentity(`<img src="https://mmbiz.qlogo.cn/mmbiz_png/same-asset/0">`))
      .toEqual(imageIdentity('<img src="https://mmbiz.qlogo.cn/mmbiz_png/same-asset/1280">'));
    for (const host of ['127.0.0.1', 'example.invalid', 'mmbiz.qpic.cn.evil.invalid'])
      expect(imageIdentity(`<img src="http://${host}/image/0">`)).not.toEqual(imageIdentity(`<img src="http://${host}/image/640">`));
    expect(imageIdentity(`<img src="${base}/0">`))
      .not.toEqual(imageIdentity('<img src="https://mmbiz.qpic.cn/mmbiz_png/other-asset/640">'));
  });
  test('real uploaded DOM evidence excludes pseudo images and survives mmbiz size rewriting', async () => {
    const article = await prepare(), store = new MemoryStore(), editor = await localEditor();
    const original = ['https://mmbiz.qpic.cn/mmbiz_png/asset-first/0', 'https://mmbiz.qpic.cn/mmbiz_png/asset-second/0'];
    const row = draft(article, original.map(src => src.replace(/\/0$/, '/640')));
    row.content += '<img class="ProseMirror-separator" src="data:image/gif;base64,AA">';
    editor.win.document.body.innerHTML += '<div class="rich_media_content"><div class="ProseMirror">' +
      draft(article, original).content + '<img class="ProseMirror-separator" src="data:image/gif;base64,AA">' + '</div></div>';
    let saved = false;
    const driver: Driver = { simulated: true, accountName: '测试公众号', async check() {}, async latest() {}, close() {},
      async drafts() { return saved ? [row] : []; }, async readDraft() { return row; },
      async update() { throw new Error('Unexpected update'); },
      async save(_article, before, report) {
        await before(editor.session); report(0); report(1); saved = true;
        return { draft_id: row.id, url: row.url };
      } };
    expect(await publishOperation(store, driver, article, 'cdn-size-readback', 'warm'))
      .toMatchObject({ status: 'saved', save_state: 'saved', draft_id: row.id });
    expect(store.get('cdn-size-readback')?.expected_images).toEqual(imageIdentity(row.content));
  });
  test.each(['first-after-heading', 'second-before-heading'])
  ('same images in the same order with %s moved relative to text are refused', async placement => {
    const article = await prepare(), store = new MemoryStore(), editor = await localEditor(), row = draft(article);
    editor.win.document.body.innerHTML += '<div class="rich_media_content"><div class="ProseMirror">' + row.content + '</div></div>';
    const changed = editor.win.document.createElement('div');
    changed.innerHTML = row.content;
    const originalText = changed.textContent;
    const heading = changed.querySelector('h2')!;
    const images = changed.querySelectorAll('img');
    if (placement === 'first-after-heading') heading.after(images[0]!);
    else heading.before(images[1]!);
    const wrong = { ...row, content: changed.innerHTML };
    expect(wrong.content).not.toBe(row.content);
    expect(changed.textContent).toBe(originalText);
    expect(imageIdentity(wrong.content)).toEqual(imageIdentity(row.content));
    let saved = false, tampered = true, saves = 0, reads = 0;
    const id = 'text-position-' + placement;
    const driver: Driver = { simulated: true, accountName: '测试公众号', async check() {}, async latest() {}, close() {},
      async drafts() { return saved ? [row] : []; },
      async readDraft(target) { expect(target).toBe(row.id); reads++; return tampered ? wrong : row; },
      async update() { throw new Error('Unexpected update'); },
      async save(_article, before, report) {
        saves++; await before(editor.session);
        expect(store.get(id)).toMatchObject({ phase: 'saving', expected_images: uploaded });
        expect(store.get(id)?.expected_sequence).toBeString();
        report(0); report(1); saved = true;
        return { draft_id: row.id, url: row.url };
      } };
    const expected = { status: 'uncertain', save_state: 'pending_confirmation', live_verified: false,
      error: { code: 'IMAGE_CONTENT_UNCONFIRMED', message: 'Images moved relative to the text' } };
    expect(await publishOperation(store, driver, article, id, 'warm')).toMatchObject(expected);
    const evidence = store.get(id)?.expected_sequence;
    expect(await publishOperation(store, driver, article, id, 'warm')).toMatchObject(expected);
    expect(store.get(id)?.expected_sequence).toBe(evidence);
    expect(saves).toBe(1); expect(reads).toBe(2);
    tampered = false;
    expect(await reconcileOperation(store, driver, store.get(id)!))
      .toMatchObject({ status: 'saved', save_state: 'saved', draft_id: row.id });
    expect(saves).toBe(1);
  });
  test.each(['replacement', 'reversed'])('same count and text with %s is refused, then correct readback recovers', async kind => {
    const article = await prepare(), store = new MemoryStore(), listed = draft(article);
    const wrong = draft(article, kind === 'replacement' ? [uploaded[0]!, 'http://127.0.0.1/images/unrelated.png'] : [...uploaded].reverse());
    const driver = new FixtureDriver({ account_name: '测试公众号', before_drafts: [], after_drafts: [listed],
      uploaded_image_sources: uploaded, save_result: { draft_id: listed.id } });
    const read = driver.readDraft.bind(driver); let tampered = true;
    driver.readDraft = async id => { const row = await read(id); return tampered ? wrong : row; };
    expect(wrong.id).toBe(listed.id);
    expect(wrong.title).toBe(listed.title);
    expect(wrong.content.replace(/<img\b[^>]*>/g, '')).toBe(listed.content.replace(/<img\b[^>]*>/g, ''));
    expect(imageIdentity(wrong.content)).toHaveLength(imageIdentity(listed.content).length);
    expect(imageIdentity(wrong.content)).not.toEqual(uploaded);
    const first = await publishOperation(store, driver, article, 'readback-' + kind, 'warm');
    expect(first).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation',
      error: { code: 'IMAGE_CONTENT_UNCONFIRMED' }, live_verified: false });
    await publishOperation(store, driver, article, 'readback-' + kind, 'warm');
    expect(driver.calls.save).toBe(1);
    tampered = false;
    const recovered = await reconcileOperation(store, driver, store.get('readback-' + kind)!);
    expect(recovered).toMatchObject({ status: 'saved', draft_id: listed.id, save_state: 'saved' });
    expect(driver.calls.save).toBe(1);
  });
  test('readDraft returning a different ID is refused even when its complete content matches', async () => {
    const article = await prepare(), store = new MemoryStore(), row = draft(article);
    const driver = new FixtureDriver({ account_name: '测试公众号', before_drafts: [], after_drafts: [row],
      uploaded_image_sources: uploaded, save_result: { draft_id: row.id } });
    driver.readDraft = async () => ({ ...row, id: 'another-id' });
    expect(await publishOperation(store, driver, article, 'wrong-readback-id', 'warm'))
      .toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation', error: { code: 'IMAGE_CONTENT_UNCONFIRMED' } });
  });
});

describe('save helpers respect cancellation and the browser deadline', () => {
  test.each(['new', 'update'])('%s refuses the click when beforeSave crosses the deadline', async kind => {
    const editor = await localEditor(kind === 'update' ? 'existing-42' : undefined);
    let beforeCalled = false;
    const end = Date.now() + 80;
    const before = async () => { beforeCalled = true; await Bun.sleep(Math.max(1, end - Date.now() + 10)); };
    const pending = kind === 'new' ? saveDraftVerified(editor.session, true, before, 500, end)
      : saveDraftUpdateVerified(editor.session, 'existing-42', before, 500, end);
    expect((await rejection(pending)).message).toMatch(/button unavailable/);
    expect(beforeCalled).toBe(true); expect(editor.clicks).toBe(0);
    expect(editor.requests.some(r => r.params.expression.includes('b.click()') &&
      r.params.expression.includes(`Date.now() >= ${end}`))).toBe(true);
  });
  test.each(['new', 'update'])('%s refuses the click after explicit shared-deadline cancellation', async kind => {
    const editor = await localEditor(kind === 'update' ? 'existing-42' : undefined);
    const before = async () => { editor.deadline.cancel(); };
    const pending = kind === 'new' ? saveDraftVerified(editor.session, true, before, 500, editor.deadline.end)
      : saveDraftUpdateVerified(editor.session, 'existing-42', before, 500, editor.deadline.end);
    expect(await rejection(pending)).toMatchObject({ code: 'TIMEOUT' });
    expect(editor.clicks).toBe(0);
    expect(editor.requests.some(r => r.params.expression.includes('b.click()'))).toBe(false);
  });
  test('a durable beforeSave rejection never reaches the click', async () => {
    const editor = await localEditor();
    expect(await rejection(saveDraftVerified(editor.session, true, async () => {
      throw new BridgeError('STATE_WRITE_FAILED', 'durable boundary unavailable');
    }))).toMatchObject({ code: 'STATE_WRITE_FAILED' });
    expect(editor.clicks).toBe(0);
  });
  test.each(['new', 'update'])('%s succeeds only after beforeSave completes', async kind => {
    const editor = await localEditor(kind === 'update' ? 'existing-42' : undefined); let durable = false;
    editor.win.document.querySelector('button')!.addEventListener('click', () => { expect(durable).toBe(true); });
    const before = async () => { durable = true; };
    const result = kind === 'new' ? await saveDraftVerified(editor.session, true, before, 500, editor.deadline.end)
      : await saveDraftUpdateVerified(editor.session, 'existing-42', before, 500, editor.deadline.end);
    expect(result.draft_id).toBe(kind === 'new' ? 'local-new-42' : 'existing-42');
    expect(editor.clicks).toBe(1);
  });
});

describe('read-only recovery without historical operation state', () => {
  test.each(['execution', 'delivery', 'recovery'])
  ('publish refuses missing operation state with existing %s evidence before connecting', async evidence => {
    const dir = temp(), id = 'missing-op-' + evidence;
    const trace = evidence === 'execution' ? path.join(dir, 'executions', id + '.json')
      : evidence === 'delivery' ? path.join(dir, 'deliveries', id, 'receipt.json')
      : path.join(dir, 'recoveries', id + '.json');
    const historical = JSON.stringify({ operation_id: id, save_state: 'pending_confirmation', draft_id: 'historical-42' });
    fs.mkdirSync(path.dirname(trace), { recursive: true }); fs.writeFileSync(trace, historical);
    const mock = localBackend(dir, () => { throw new Error('Publish must stop before reading the backend'); });
    const options = { command: 'publish' as const, dryRun: false, accountName: '测试公众号', stateDir: dir, timeoutMs: 3000,
      operationId: id, connectionConfig: mock.connectionConfig, title: '保存边界', theme: 'warm' as const,
      markdown: path.join(import.meta.dir, 'fixtures', 'wechat', '文章.md') };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await runBridge({ ...options })).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation',
        error: { code: 'OPERATION_HISTORY_MISSING' }, live_verified: false, current_stage: null,
        diagnostics: { events: [] }, connection_cleanup: { status: 'not_needed' }, cleanup: { status: 'not_needed' } });
      expect(mock.requests).toHaveLength(0);
      expect(fs.readFileSync(trace, 'utf8')).toBe(historical);
      expect(fs.existsSync(path.join(dir, 'operations'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'bridge.lock'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'runtime-profile'))).toBe(false);
    }
    if (evidence !== 'execution') expect(fs.existsSync(path.join(dir, 'executions'))).toBe(false);
  });
  test('listing and archived receipt evidence never prove a missing operation saved or not_attempted', async () => {
    const dir = temp(), id = 'historical-missing';
    const receiptDir = path.join(dir, 'deliveries', id); fs.mkdirSync(receiptDir, { recursive: true });
    const archive = { status: 'archived', path: 'local-archive.md' };
    const historical = JSON.stringify({ archive, publication: { status: 'saved', draft_id: 'old-42' } });
    fs.writeFileSync(path.join(receiptDir, 'receipt.json'), historical);
    const mock = localBackend(dir, () => ({ base_resp: { ret: 0 },
      app_msg_list: [{ app_id: 'old-42', title: '后台草稿', content: '<p>内容</p>' }] }));
    const result = await runBridge({ command: 'reconcile', dryRun: false, accountName: '测试公众号', stateDir: dir, timeoutMs: 3000,
      operationId: id, connectionConfig: mock.connectionConfig });
    expect(result).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation', live_verified: false,
      historical_receipt_found: true, archive, error: { code: 'OPERATION_NOT_FOUND' },
      observed_drafts: [{ id: 'old-42', title: '后台草稿' }] });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'recoveries', id + '.json'), 'utf8'))).toMatchObject({
      status: 'uncertain', save_state: 'pending_confirmation', historical_receipt_found: true, archive });
    expect(fs.readFileSync(path.join(receiptDir, 'receipt.json'), 'utf8')).toBe(historical);
    const opFile = path.join(dir, 'operations', createHash('sha256').update(id).digest('hex') + '.json');
    expect(fs.existsSync(opFile)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'bridge.lock'))).toBe(false);
    expect(mock.requests.some(r => /createTarget|navigate|Input\.|Browser.close/.test(r.method))).toBe(false);
  });
});

describe('Python prewritten delivery attempt matches exactly one current publish invocation', () => {
  function prewritten() {
    const dir = temp(), id = 'prewritten-publish', attemptId = randomUUID().replace(/-/g, '');
    const deadlineMs = Date.now() + 10000;
    const mock = localBackend(dir, () => { throw new Error('Prototype-injected test must not connect'); });
    const folder = path.join(dir, 'deliveries', id); fs.mkdirSync(folder, { recursive: true });
    const attemptFile = path.join(folder, 'attempt.json'), receiptFile = path.join(folder, 'receipt.json'),requestFile=path.join(folder,'request.json');
    // Match the durable Python prewrite shape, including publication.attempt_id.
    const attempt = { operation_id: id, command: 'publish', deadline_ms: deadlineMs, attempt_id: attemptId };
    const receipt = { operation_id: id, archive: { status: 'not_attempted' }, publication: {
      status: 'uncertain', save_state: 'pending_confirmation', operation_id: id, command: 'publish', attempt_id: attemptId,
    } };
    const request:any={operation_id:id,mode:'publish',theme:'warm',draft_id:null};
    const write = () => {
      fs.writeFileSync(attemptFile, JSON.stringify(attempt)); fs.writeFileSync(receiptFile, JSON.stringify(receipt));
      fs.writeFileSync(requestFile,JSON.stringify(request));
    };
    write();
    const options = parseArgs(['publish', '--account-name', '测试公众号', '--state-dir', dir, '--operation-id', id, '--attempt-id', attemptId,
      '--deadline-ms', String(deadlineMs), '--timeout-ms', '30000', '--connection-config', mock.connectionConfig,
      '--markdown', path.join(import.meta.dir, 'fixtures', 'wechat', '文章.md'), '--title', '保存边界', '--theme', 'warm']);
    const opFile = path.join(dir, 'operations', createHash('sha256').update(id).digest('hex') + '.json');
    return { dir, id, attemptId, attempt, receipt, request, attemptFile, receiptFile, requestFile, options, opFile, mock, write,
      executionFile: path.join(dir, 'executions', id + '.json'), recoveryFile: path.join(dir, 'recoveries', id + '.json') };
  }
  function injectDriver(baselineFails: boolean) {
    const drafts = spyOn(BrowserDriver.prototype, 'drafts').mockImplementation(async function(this: BrowserDriver) {
      this.accountName = '测试公众号';
      if (baselineFails) throw new BridgeError('DRAFTS_UNAVAILABLE', 'Synthetic baseline unavailable');
      return [];
    });
    cleanup.push(() => drafts.mockRestore());
    const save = spyOn(BrowserDriver.prototype, 'save').mockImplementation(async () => {
      throw new BridgeError('EDITOR_ERROR', 'Synthetic editor unavailable before save');
    });
    cleanup.push(() => save.mockRestore());
    return { drafts, save };
  }
  test('a matching unexpired prewrite reaches baseline; missing operation replay with the same execution is refused', async () => {
    const fixture = prewritten(), driver = injectDriver(true);
    expect(fixture.options).toMatchObject({ attemptId: fixture.attemptId, deadlineMs: fixture.attempt.deadline_ms });
    expect(await runBridge({ ...fixture.options })).toMatchObject({ status: 'uncertain', save_state: 'not_attempted',
      error: { code: 'DRAFTS_UNAVAILABLE' }, cleanup: { status: 'cleaned' }, connection_cleanup: { status: 'cleaned' } });
    expect(driver.drafts).toHaveBeenCalledTimes(1); expect(driver.save).toHaveBeenCalledTimes(0);
    expect(JSON.parse(fs.readFileSync(fixture.opFile, 'utf8'))).toMatchObject({ save_state: 'not_attempted', baseline_complete: false });
    expect(JSON.parse(fs.readFileSync(fixture.executionFile, 'utf8'))).toMatchObject({ operation_id: fixture.id,
      command: 'publish', attempt_id: fixture.attemptId });
    const execution = fs.readFileSync(fixture.executionFile, 'utf8');
    // Simulate only the synthetic operation record being lost after execution began.
    fs.unlinkSync(fixture.opFile);
    expect(await runBridge({ ...fixture.options })).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation',
      error: { code: 'OPERATION_HISTORY_MISSING' }, connection_cleanup: { status: 'not_needed' } });
    expect(driver.drafts).toHaveBeenCalledTimes(1); expect(driver.save).toHaveBeenCalledTimes(0);
    expect(fs.existsSync(fixture.opFile)).toBe(false);
    expect(fs.readFileSync(fixture.executionFile, 'utf8')).toBe(execution);
    expect(fixture.mock.requests).toHaveLength(0);
  });
  test('a matching prewrite can pass baseline and report an editor failure as pending_confirmation', async () => {
    const fixture = prewritten(), driver = injectDriver(false);
    expect(await runBridge({ ...fixture.options })).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation',
      error: { code: 'EDITOR_ERROR' }, cleanup: { status: 'cleaned' }, connection_cleanup: { status: 'cleaned' } });
    expect(driver.drafts).toHaveBeenCalledTimes(1); expect(driver.save).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(fixture.opFile, 'utf8'))).toMatchObject({ baseline_complete: true,
      save_state: 'pending_confirmation', phase: 'prepared' });
    expect(JSON.parse(fs.readFileSync(fixture.receiptFile, 'utf8'))).toEqual(fixture.receipt);
    expect(fixture.mock.requests).toHaveLength(0);
  });
  test('a matching update prewrite enters once and records the target before connection',async()=>{
    const fixture=prewritten();
    fixture.attempt.command='update';fixture.receipt.publication.command='update';
    Object.assign(fixture.request,{mode:'update',draft_id:'42',update_mode:'formatting',expected_content_hash:'a'.repeat(64)});fixture.write();
    fixture.options.command='update';fixture.options.draftId='42';fixture.options.expectedContentHash='a'.repeat(64);fixture.options.updateMode='formatting';
    const check=spyOn(BrowserDriver.prototype,'check').mockImplementation(async function(this:BrowserDriver){this.accountName='测试公众号';});
    const read=spyOn(BrowserDriver.prototype,'readDraft').mockImplementation(async()=>({id:'42',title:'保存边界',url:'https://mp.weixin.qq.com/editor',content:'<p>different</p>'}));
    cleanup.push(()=>check.mockRestore(),()=>read.mockRestore());
    const first=await runBridge({...fixture.options});
    expect(first.error?.code).toBe('CONTENT_CONFLICT');expect(read).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(fixture.executionFile,'utf8'))).toMatchObject({operation_id:fixture.id,command:'update',draft_id:'42'});
    const second=await runBridge({...fixture.options});
    expect(second).toMatchObject({status:'uncertain',save_state:'pending_confirmation',error:{code:'OPERATION_HISTORY_MISSING'}});
    expect(read).toHaveBeenCalledTimes(1);
  });
  test.each(['request','attempt'])('a lone historical %s cannot be treated as a fresh update',async remaining=>{
    const fixture=prewritten();fixture.attempt.command='update';fixture.receipt.publication.command='update';
    Object.assign(fixture.request,{mode:'update',draft_id:'42',update_mode:'formatting',expected_content_hash:'a'.repeat(64)});fixture.write();
    fixture.options.command='update';fixture.options.draftId='42';fixture.options.expectedContentHash='a'.repeat(64);fixture.options.updateMode='formatting';
    fs.unlinkSync(fixture.receiptFile);fs.unlinkSync(remaining==='request'?fixture.attemptFile:fixture.requestFile);
    expect(await runBridge({...fixture.options})).toMatchObject({status:'uncertain',save_state:'pending_confirmation',error:{code:'OPERATION_HISTORY_MISSING'},connection_cleanup:{status:'not_needed'}});
    expect(fs.existsSync(fixture.executionFile)).toBe(false);expect(fs.existsSync(fixture.opFile)).toBe(false);
  });
  test('update prewrite must bind the same target and requested content hash',async()=>{
    const fixture=prewritten();fixture.attempt.command='update';fixture.receipt.publication.command='update';
    Object.assign(fixture.request,{mode:'update',draft_id:'different',update_mode:'formatting',expected_content_hash:'a'.repeat(64)});fixture.write();
    fixture.options.command='update';fixture.options.draftId='42';fixture.options.expectedContentHash='a'.repeat(64);fixture.options.updateMode='formatting';
    expect(await runBridge({...fixture.options})).toMatchObject({status:'uncertain',save_state:'pending_confirmation',error:{code:'OPERATION_HISTORY_MISSING'}});
    expect(fs.existsSync(fixture.executionFile)).toBe(false);
    fixture.request.draft_id='42';fixture.request.expected_content_hash='b'.repeat(64);fixture.write();
    expect(await runBridge({...fixture.options})).toMatchObject({status:'uncertain',save_state:'pending_confirmation',error:{code:'OPERATION_HISTORY_MISSING'}});
  });
  test.each(['expired', 'attempt-id-mismatch', 'operation-id-mismatch', 'command-mismatch', 'deadline-mismatch',
    'receipt-attempt-mismatch', 'receipt-id-mismatch', 'receipt-command-mismatch', 'missing-cli-attempt', 'missing-attempt-file', 'missing-request-file', 'existing-execution', 'existing-recovery'])
  ('%s cannot exempt a prewritten delivery from the historical guard', async kind => {
    const fixture = prewritten(), driver = injectDriver(false);
    if (kind === 'expired') fixture.options.deadlineMs = fixture.attempt.deadline_ms = Date.now() - 1000;
    if (kind === 'attempt-id-mismatch') fixture.attempt.attempt_id = randomUUID().replace(/-/g, '');
    if (kind === 'operation-id-mismatch') fixture.attempt.operation_id = 'another-operation';
    if (kind === 'command-mismatch') fixture.attempt.command = 'reconcile';
    if (kind === 'deadline-mismatch') fixture.attempt.deadline_ms -= 1;
    if (kind === 'receipt-attempt-mismatch') fixture.receipt.publication.attempt_id = randomUUID().replace(/-/g, '');
    if (kind === 'receipt-id-mismatch') fixture.receipt.publication.operation_id = 'another-operation';
    if (kind === 'receipt-command-mismatch') fixture.receipt.publication.command = 'update';
    if (kind === 'missing-cli-attempt') delete fixture.options.attemptId;
    fixture.write();
    if (kind === 'missing-attempt-file') fs.unlinkSync(fixture.attemptFile);
    if (kind === 'missing-request-file') fs.unlinkSync(fixture.requestFile);
    const trace = kind === 'existing-execution' ? fixture.executionFile : kind === 'existing-recovery' ? fixture.recoveryFile : undefined;
    if (trace) { fs.mkdirSync(path.dirname(trace), { recursive: true }); fs.writeFileSync(trace, JSON.stringify(fixture.attempt)); }
    const receiptBefore = fs.readFileSync(fixture.receiptFile, 'utf8');
    expect(await runBridge({ ...fixture.options })).toMatchObject({ status: 'uncertain', save_state: 'pending_confirmation',
      error: { code: 'OPERATION_HISTORY_MISSING' }, current_stage: null, diagnostics: { events: [] },
      cleanup: { status: 'not_needed' }, connection_cleanup: { status: 'not_needed' } });
    expect(driver.drafts).toHaveBeenCalledTimes(0); expect(driver.save).toHaveBeenCalledTimes(0);
    expect(fixture.mock.requests).toHaveLength(0);
    expect(fs.existsSync(fixture.opFile)).toBe(false);
    expect(fs.existsSync(fixture.executionFile)).toBe(kind === 'existing-execution');
    expect(fs.readFileSync(fixture.receiptFile, 'utf8')).toBe(receiptBefore);
    expect(fs.existsSync(path.join(fixture.dir, 'bridge.lock'))).toBe(false);
    if (trace) expect(JSON.parse(fs.readFileSync(trace, 'utf8'))).toEqual(fixture.attempt);
  });
});
