import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GlobalWindow as Window } from 'happy-dom';
import { CdpConnection, sleep } from 'baoyu-chrome-cdp';
import { getPageSession, findChromeExecutable } from '../vendor/baoyu-wechat/cdp.ts';
import { convertMarkdown, type ConvertMarkdownOptions, type PreparedArticle } from '../vendor/baoyu-wechat/md-to-wechat.ts';
import { compileLayout, isDefaultLayout, loadLayout, parseLayout } from '../vendor/baoyu-wechat/layout.ts';

const fixtures = fileURLToPath(new URL('./fixtures/wechat/', import.meta.url));
const dirs: string[] = [], articles: PreparedArticle[] = [], windows: Window[] = [];
function temp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-layout-test-')); dirs.push(d); return d; }
function json(dir: string, value: unknown, name = 'layout.json') {
  const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(value)); return p;
}
async function render(options: Partial<ConvertMarkdownOptions> = {}, md = path.join(fixtures, '文章.md')) {
  const article = await convertMarkdown(md, { title: '桥接测试', theme: 'warm', ...options });
  articles.push(article); return article;
}
function dom(article: PreparedArticle) {
  const win = new Window({ width: 390, height: 844, settings: {
    disableCSSFileLoading: true, disableJavaScriptFileLoading: true, disableIframePageLoading: true,
  } });
  windows.push(win); win.document.write(article.html); return win;
}
function source(dir: string) {
  for (const image of ['封面 空格.png', '正文图片.png']) fs.copyFileSync(path.join(fixtures, image), path.join(dir, image));
  const p = path.join(dir, '标准文章.md');
  fs.writeFileSync(p, '# 桥接测试\n\n![封面](<封面 空格.png>)\n\n## 够用的标准\n\n正文**关键条件**和[链接](https://example.org)。\n\n> 可以直接复制的提示词。\n>\n> - 写清楚**预算**。\n> - 保留事实限定。\n>\n>> 嵌套提示。\n\n![解释图](正文图片.png)\n\n结尾。');
  return p;
}
const design = {
  version: 1,
  body: { color: '#263342', backgroundColor: '#ffffff', fontSize: 17, lineHeight: 1.9, letterSpacing: 0.2, paddingInline: 18 },
  paragraph: { marginBottom: 22 },
  heading: { color: '#183b63', marginTop: 30 },
  h2: { fontSize: 23, marginBottom: 16 },
  link: { color: '#185a9d' },
  strong: { color: '#b94020', backgroundColor: '#fff1dc', fontSize: 18, fontWeight: 800 },
  blockquote: { color: '#294664', backgroundColor: '#eef5fc', borderColor: '#1b64a8', borderWidth: 4,
    fontSize: 16, lineHeight: 1.8, padding: 16, borderRadius: 8, marginTop: 26, marginBottom: 28 },
};
afterEach(async () => {
  for (const win of windows.splice(0)) await win.happyDOM.close();
  for (const a of articles.splice(0)) a.cleanup();
  // Edge child processes can briefly hold the isolated Windows profile after browser exit.
  for (const dir of dirs.splice(0)) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('article layout rendering', () => {
  test('real Markdown bold and nested quote/list nodes receive inline styles in both themes', async () => {
    const d = temp(), md = source(d), layout = json(d, design);
    for (const theme of ['warm', 'cool'] as const) {
      const a = await render({ theme, layout, runDir: d }, md), w = dom(a), doc = w.document;
      const style = (selector: string) => doc.querySelector(selector)!.getAttribute('style')!;
      expect(style('#nice')).toContain('background-color: #ffffff');
      expect(style('#nice')).toContain('padding-left: 18px');
      expect(style('#nice > section > p')).toContain('font-size: 17px');
      expect(style('#nice > section > p')).toContain('line-height: 1.9');
      expect(style('#nice > section > p')).toContain('margin-bottom: 22px');
      expect(style('h2')).toContain('font-size: 23px');
      expect(style('h2')).toContain('color: #183b63');
      expect(style('strong')).toContain('font-weight: 800');
      expect(style('strong')).toContain('color: #b94020');
      expect(style('strong')).toContain('background-color: #fff1dc');
      expect(style('a')).toContain('color: #185a9d');
      expect(style('blockquote')).toContain('background-color: #eef5fc');
      expect(style('blockquote')).toContain('border-left-width: 4px');
      expect(style('blockquote')).toContain('border-left-color: #1b64a8');
      expect(style('blockquote')).toContain('padding: 16px');
      for (const el of doc.querySelectorAll('blockquote p,blockquote li section')) {
        expect(el.getAttribute('style')).toContain('color: #294664');
        expect(el.getAttribute('style')).toContain('font-size: 16px');
        expect(el.getAttribute('style')).toContain('line-height: 1.8');
      }
      expect(style('blockquote strong')).toContain('font-weight: 800');
      expect(doc.querySelector('meta[name=viewport]')?.getAttribute('content')).toContain('width=device-width');
      expect(doc.querySelector('style,script,link')).toBeNull();
      expect(a.html).not.toMatch(/url\s*\(|@import/);
      expect(loadLayout(a.layoutPath)).toEqual(a.layout);
      expect(JSON.parse(JSON.stringify(a.layout))).toEqual(a.layout);
    }
  });

  test('formatting changes neither visible text nor image sequence nor the source Markdown', async () => {
    const d = temp(), md = source(d), before = fs.readFileSync(md, 'utf8');
    const base = await render({}, md), styled = await render({ layout: json(d, design) }, md);
    expect(styled.bodyText).toBe(base.bodyText);
    const body = (a: PreparedArticle) => dom(a).document.querySelector('#nice')!;
    expect(body(styled).textContent).toBe(body(base).textContent);
    const sequence = (a: PreparedArticle) => [...body(a).querySelectorAll('h2,p,li section,img')].map(el =>
      el.tagName === 'IMG' ? `image:${el.getAttribute('src')}` : el.textContent);
    expect(sequence(styled)).toEqual(sequence(base));
    expect(styled.contentImages.map(i => [i.placeholder, i.originalPath, i.name])).toEqual(
      base.contentImages.map(i => [i.placeholder, i.originalPath, i.name]));
    expect(fs.readFileSync(md, 'utf8')).toBe(before);
  });

  test('default and empty layout agree byte for byte with only cover auto caption removed', async () => {
    for (const theme of ['warm', 'cool'] as const) {
      const a = await render({ theme }), b = await render({ theme, layout: json(temp(), { version: 1, strong: {} }) });
      const doc=dom(a).document;
      expect(doc.querySelector('figure')?.querySelector('figcaption')).toBeNull();
      expect([...doc.querySelectorAll('figcaption')].map(el=>el.textContent)).toEqual(['正文图注']);
      expect(a.html).toBe(b.html);
      expect(a.styleDigest).toBe(b.styleDigest);
      expect(a.layout).toEqual({ version: 1 });
    }
  });
  test('first-cover renders independently without caption or extra empty blocks, explicit body captions survive',async()=>{
    const d=temp(),image=path.join(fixtures,'封面 空格.png'),md=path.join(d,'first-cover.md');
    fs.writeFileSync(md,`![封面](<${image}>)\n\n正文接续。\n\n<figure><img src="${image}" alt="示意图"><figcaption>关键结果：正文实质图注。</figcaption></figure>`);
    const a=await render({},md),doc=dom(a).document,first=doc.querySelector('figure')!;
    expect(first.querySelector('figcaption')).toBeNull();expect(first.nextElementSibling?.textContent).toBe('正文接续。');
    expect(doc.querySelector('figcaption')?.textContent).toBe('关键结果：正文实质图注。');
    expect(a.contentImages.map(i=>i.placeholder)).toEqual(['WECHATIMGPH_1','WECHATIMGPH_2']);
  });
});

describe('layout validation and fingerprints', () => {
  test('legacy matching can identify default normalized layout without treating all objects as overrides', () => {
    expect(isDefaultLayout()).toBe(true);
    expect(isDefaultLayout(null)).toBe(true);
    expect(isDefaultLayout(loadLayout())).toBe(true);
    expect(isDefaultLayout(parseLayout({ version: 1, strong: {} }))).toBe(true);
    expect(isDefaultLayout(parseLayout({ strong: { fontWeight: 700 } }))).toBe(false);
  });

  test('digest is independent of JSON order, whitespace, color shorthand and file/run paths', async () => {
    const d = temp(), other = temp();
    const first = json(d, { strong: { fontWeight: 700, color: '#ABC' }, body: { paddingInline: 16 } });
    const second = path.join(other, '同样式.json');
    fs.writeFileSync(second, '\uFEFF{ "version": 1, "body": {"paddingInline":16}, "strong":{"color":"#aabbcc", "fontWeight":700} }');
    const a = await render({ layout: first, runDir: d }), b = await render({ layout: second, runDir: other });
    expect(a.layout).toEqual(b.layout); expect(a.styleDigest).toBe(b.styleDigest);
    expect(a.styleDigest).toMatch(/^[a-f0-9]{64}$/); expect(a.layoutPath).not.toBe(b.layoutPath);
    expect((await render({ layout: json(temp(), { strong: { color: '#aabbcd', fontWeight: 700 }, body: { paddingInline: 16 } }) })).styleDigest).not.toBe(a.styleDigest);
    expect((await render({ theme: 'cool', layout: first })).styleDigest).not.toBe(a.styleDigest);
    const base = compileLayout('warm', '#nice{color:#123456}', a.layout);
    expect(compileLayout('warm', '#nice{color:#123457}', a.layout).styleDigest).not.toBe(base.styleDigest);
  });

  test('unknown properties and external resources/scripts cannot enter CSS through JSON', async () => {
    const bad: unknown[] = [null, [], 'color:red', { version: 2 }, { body: [] }, { strong: null },
      { body: { backgroundImage: 'url(https://evil.invalid/x)' } }, { css: '@import "https://evil.invalid";' },
      { selectors: { '*': { color: '#fff' } } }, { strong: { style: 'color:red' } },
      { strong: { color: 'red; background:url(https://evil.invalid)' } },
      { blockquote: { backgroundColor: 'url(data:text/html,<script>alert(1)</script>)' } },
      { body: { color: 'var(--external)' } }, { body: { color: '#fff!important' } },
      { body: { color: 'expression(alert(1))' } }, { body: { fontSize: '17px' } },
      { body: { paddingInline: -1 } }, { strong: { fontWeight: 400 } }, { paragraph: { lineHeight: 0 } },
      { body: { width: 900 } }, { body: { position: 'fixed' } }, { blockquote: { overflow: 'hidden' } },
      JSON.parse('{"__proto__":{"color":"#fff"}}'), JSON.parse('{"strong":{"constructor":"x"}}')];
    const d = temp(), md = source(d);
    for (const input of bad) {
      const file = json(d, input);
      await expect(render({ layout: file, runDir: d }, md)).rejects.toThrow('Invalid layout');
      expect(fs.readdirSync(d).some(n => n.startsWith('wechat-bridge-'))).toBe(false);
    }
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY]) expect(() => parseLayout({ body: { fontSize: n } })).toThrow();
    expect(() => parseLayout({ body: new Date() })).toThrow();
    const broken = path.join(d, 'broken.json'); fs.writeFileSync(broken, '{');
    await expect(render({ layout: broken })).rejects.toThrow('malformed JSON');
    fs.writeFileSync(broken, ' '.repeat(64 * 1024 + 1));
    await expect(render({ layout: broken })).rejects.toThrow('64 KiB');
    await expect(render({ layout: path.join(d, 'missing.json') })).rejects.toThrow();
  });
});

describe('per-run renderer ownership', () => {
  test('cleanup deletes only its child, preserves siblings, and is idempotent', async () => {
    const d = temp(); fs.writeFileSync(path.join(d, 'research.md'), 'keep');
    const a = await render({ runDir: d }), b = await render({ runDir: d });
    expect(path.dirname(path.dirname(a.htmlPath))).toBe(fs.realpathSync(d));
    expect(fs.existsSync(a.layoutPath)).toBe(true);
    expect(a.contentImages.every(i => path.dirname(i.localPath) === path.dirname(a.htmlPath))).toBe(true);
    a.cleanup(); a.cleanup();
    expect(fs.existsSync(a.htmlPath)).toBe(false); expect(fs.existsSync(a.layoutPath)).toBe(false);
    expect(fs.existsSync(b.htmlPath)).toBe(true); expect(fs.readFileSync(path.join(d, 'research.md'), 'utf8')).toBe('keep');
  });

  test('render failure removes only its own temporary subdirectory', async () => {
    const d = temp(), bad = path.join(d, 'missing-image.md'); fs.writeFileSync(bad, '![missing](missing.png)');
    const other = await render({ runDir: d });
    const before = fs.readdirSync(d);
    await expect(convertMarkdown(bad, { title: '坏图', theme: 'warm', runDir: d })).rejects.toThrow();
    expect(fs.readdirSync(d)).toEqual(before); expect(fs.existsSync(other.htmlPath)).toBe(true);
  });

  test('cleanup refuses a replaced child or a junction to an unrelated directory', async () => {
    const d = temp(), a = await render({ runDir: d }), child = path.dirname(a.htmlPath);
    const moved = child + '-original', outside = temp();
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep'); fs.renameSync(child, moved);
    try {
      fs.symlinkSync(outside, child, process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => a.cleanup()).toThrow('ownership changed');
      expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    } finally { if (fs.existsSync(child)) fs.unlinkSync(child); fs.renameSync(moved, child); }
  });
});

// Use an isolated, headless browser and local files only, never the signed-in WeChat profile.
const browser = findChromeExecutable();
test.skipIf(!browser)('390px browser render: bold/quote styles compute, long prompts wrap, images stay in order', async () => {
  const d = temp(), md = source(d);
  fs.appendFileSync(md, '\n\n> 复制提示词：' + 'long-copyable-prompt'.repeat(40));
  const a = await render({ layout: json(d, design), runDir: d }, md);
  const profile = path.join(d, 'isolated-browser');
  const child = spawn(browser!, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--window-size=390,844', pathToFileURL(a.htmlPath).href], { windowsHide: true, stdio: 'ignore' });
  let cdp: CdpConnection | undefined;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  try {
    const active = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !fs.existsSync(active); i++) await sleep(100);
    const [port, ws] = fs.readFileSync(active, 'utf8').trim().split('\n');
    cdp = await CdpConnection.connect(`ws://127.0.0.1:${port}${ws}`, 5000);
    const session = await getPageSession(cdp, 'file:');
    // A file target may be discoverable before its document has finished parsing.
    let ready = false;
    for (let i = 0; i < 100; i++) {
      const state = await cdp.send<any>('Runtime.evaluate', { returnByValue: true,
        expression: `document.readyState !== 'loading' && !!document.querySelector('strong') && !!document.querySelector('blockquote p')` }, { sessionId: session.sessionId });
      if (state.result?.value === true) { ready = true; break; }
      await sleep(50);
    }
    expect(ready).toBe(true);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, { sessionId: session.sessionId });
    // Substitute known local image files, as the production bridge substitutes uploaded URLs.
    const images = a.contentImages.map(i => pathToFileURL(i.localPath).href);
    const result = await cdp.send<any>('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression: `(async () => {
      const imgs = [...document.querySelectorAll('img')], sources = ${JSON.stringify(images)};
      await Promise.all(imgs.map((img, i) => new Promise(resolve => {
        img.onload = img.onerror = resolve; img.src = sources[i];
      })));
      const strong = getComputedStyle(document.querySelector('strong'));
      const quote = getComputedStyle(document.querySelector('blockquote'));
      const quoteP = getComputedStyle(document.querySelector('blockquote p'));
      return { viewport: innerWidth, width: document.documentElement.scrollWidth,
        color: strong.color, weight: strong.fontWeight, quoteColor: quoteP.color, quoteBackground: quote.backgroundColor,
        border: quote.borderLeftWidth, images: imgs.map(i => ({ alt: i.alt, loaded: i.naturalWidth > 0 })),
        overflow: [...document.querySelectorAll('#nice,p,blockquote,strong,img')].some(el => {
          const r = el.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < -1;
        }) };
    })()` }, { sessionId: session.sessionId });
    expect(result.exceptionDetails).toBeUndefined();
    expect(result.result.value).toMatchObject({ viewport: 390, width: 390, color: 'rgb(185, 64, 32)', weight: '800',
      quoteColor: 'rgb(41, 70, 100)', quoteBackground: 'rgb(238, 245, 252)', border: '4px', overflow: false });
    expect(result.result.value.images).toEqual([{ alt: '封面', loaded: true }, { alt: '解释图', loaded: true }]);
  } finally {
    if (cdp) { await cdp.send('Browser.close').catch(() => {}); cdp.close(); }
    child.kill(); await Promise.race([exited, sleep(3000)]);
  }
}, 25000);
