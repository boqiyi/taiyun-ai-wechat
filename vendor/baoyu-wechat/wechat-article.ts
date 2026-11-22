import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load } from 'cheerio';
import { uploadMaterialImages, type BoundMaterialAsset } from './material-upload.ts';
import { waitForNewTab, clickElement, typeText, evaluate, sleep, type ChromeSession } from './cdp.ts';
import { prepareWechatBodyImageUpload } from './wechat-image-processor.ts';

const WECHAT_URL = 'https://mp.weixin.qq.com/';
const BODY_EDITOR_SELECTOR = '.rich_media_content .ProseMirror';
const TITLE_EDITOR_SELECTOR = '.title-editor__input .ProseMirror[contenteditable=true][data-placeholder="请在这里输入标题"]';
export const EDITOR_BLOCKQUOTE_TIP_SELECTOR = 'p.ProseMirror-widget[contenteditable="false"]:has(.weui-desktop-msg_blockquote):has(.js_blockquote_tips_len):has(+ blockquote)';

export interface TitleEvidence { selector: string | null; visible: boolean; text: string; hidden_value: string | null; stored_title?: string }
// Shared DOM probe: evidence stays outside metadata so historical CAS hashes remain valid.
const titleProbe = `(() => {
  const visible = el => { if(!el || el.closest('[hidden]'))return false; const rect=el.getBoundingClientRect(),style=getComputedStyle(el);return rect.width>0 && rect.height>0 && style.display!=='none' && style.visibility!=='hidden'; };
  const modern = document.querySelector(${JSON.stringify(TITLE_EDITOR_SELECTOR)});
  const legacy = document.querySelector('textarea#title');
  const el = visible(modern) ? modern : visible(legacy) ? legacy : null;
  return {selector:el === modern && el ? ${JSON.stringify(TITLE_EDITOR_SELECTOR)} : el ? 'textarea#title' : null,
    visible:!!el, text:el ? (el === legacy ? el.value : el.innerText ?? el.textContent ?? '').trim() : '',
    hidden_value:document.querySelector('#title')?.value ?? null};
})()`;

export async function readTitleEvidence(session: ChromeSession): Promise<TitleEvidence> {
  return evaluate<TitleEvidence>(session, titleProbe);
}
export async function verifyVisibleTitle(session: ChromeSession, expected: string) {
  const evidence = await readTitleEvidence(session);
  if (!evidence.visible || evidence.text !== expected || (evidence.hidden_value !== null && evidence.hidden_value.trim() !== expected))
    throw new Error('Visible title or backing title differs from expected title');
  return evidence;
}
export async function fillVisibleTitle(session: ChromeSession, title: string) {
  if (!title.trim() || [...title].length > 64) throw new Error('Invalid title');
  const evidence = await readTitleEvidence(session);
  if (!evidence.visible || !evidence.selector) throw new Error('Visible title editor unavailable');
  if(evidence.text===title && (evidence.hidden_value===null || evidence.hidden_value.trim()===title))return;
  const hitTest = `(() => {
    const el=document.querySelector(${JSON.stringify(evidence.selector)});if(!el)return 'blocked';
    el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
    if(hit && el.contains(hit))return 'clear';
    const dialog=hit?.closest('.weui-desktop-dialog__wrp.education-dialog');
    const selector='.education-dialog .weui-desktop-dialog__ft button.weui-desktop-btn_primary[type=button]';
    const button=dialog?.querySelector('.weui-desktop-dialog__ft button.weui-desktop-btn_primary[type=button]');
    if(!button || button.disabled || document.querySelectorAll(selector).length!==1 ||
       dialog.querySelector('.weui-desktop-dialog__bd .title')?.textContent.trim()!=='路线指南' || button.textContent.trim()!=='我知道了')return 'blocked';
    const b=button.getBoundingClientRect(),buttonHit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
    return b.width>0 && b.height>0 && buttonHit && button.contains(buttonHit) ? 'known-education' : 'blocked';
  })()`;
  const obstruction=await evaluate<string>(session,hitTest);
  if(obstruction!=='clear') {
    if(obstruction!=='known-education')throw new Error('EDITOR_BLOCKED: Visible title editor is obscured');
    await clickElement(session,'.education-dialog .weui-desktop-dialog__ft button.weui-desktop-btn_primary[type=button]');
    for(let i=0;i<10 && await evaluate<string>(session,hitTest)!=='clear';i++)await sleep(100);
    if(await evaluate<string>(session,hitTest)!=='clear')throw new Error('EDITOR_BLOCKED: Visible title editor remains obscured');
  }
  await clickElement(session, evidence.selector);
  const focused=await evaluate<boolean>(session,`(() => {
    const el=document.querySelector(${JSON.stringify(evidence.selector)}),selection=window.getSelection();
    return !!el && (document.activeElement===el || el.contains(document.activeElement)) &&
      (el.tagName==='TEXTAREA' || !!selection?.anchorNode && !!selection?.focusNode && el.contains(selection.anchorNode) && el.contains(selection.focusNode));
  })()`);
  if(!focused)throw new Error('TITLE_FOCUS_MISMATCH: Native title input does not own focus and selection');
  // Native keyboard/input updates the ProseMirror model as well as the visible DOM.
  const send = (params: Record<string, unknown>) => session.cdp.send('Input.dispatchKeyEvent', params, {sessionId:session.sessionId});
  await send({type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:process.platform === 'darwin' ? 4 : 2});
  await send({type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:process.platform === 'darwin' ? 4 : 2});
  await session.cdp.send('Input.insertText', {text:title}, {sessionId:session.sessionId});
  await send({type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  await send({type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  for(let i=0;i<10;i++) {
    const current=await readTitleEvidence(session);
    if(current.visible && current.text===title && (current.hidden_value===null || current.hidden_value.trim()===title))return;
    await sleep(100);
  }
  await verifyVisibleTitle(session,title);
}

export async function fillDraftSummary(session:ChromeSession,text:string) {
  if(await evaluate<string>(session,`document.querySelector('#js_description')?.value`)===text)return;
  await evaluate(session,`document.querySelector('#js_description').scrollIntoView({block:'center'})`);
  await clickElement(session,'#js_description');
  await session.cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:process.platform==='darwin'?4:2},{sessionId:session.sessionId});
  await session.cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:process.platform==='darwin'?4:2},{sessionId:session.sessionId});
  await session.cdp.send('Input.insertText',{text},{sessionId:session.sessionId});
  await session.cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9},{sessionId:session.sessionId});
  await session.cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9},{sessionId:session.sessionId});
  if(await evaluate<string>(session,`document.querySelector('#js_description')?.value`)!==text)throw new Error('Could not preserve draft summary through native input');
}

export async function verifyLoadedDraftImages(session:ChromeSession,count:number,timeoutMs=15000) {
  const end=Date.now()+timeoutMs;
  // WeChat defers images outside the editor viewport; loading=eager alone does
  // not trigger its own lazy loader. Visit every image in the same editor tab.
  try {for(let index=0;index<count && Date.now()<end;index++) {
    await evaluate(session,`(() => {const images=Array.from(document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)}).querySelectorAll('img')).filter(i=>!i.classList.contains('ProseMirror-separator'));images[${index}]?.scrollIntoView({block:'center'});})()`);
    while(Date.now()<end) {
      const loaded=await evaluate<boolean>(session,`(() => {const i=Array.from(document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)}).querySelectorAll('img')).filter(i=>!i.classList.contains('ProseMirror-separator'))[${index}];return !!i && i.complete && i.naturalWidth>0 && i.naturalHeight>0;})()`);
      if(loaded)break;
      await sleep(Math.min(100,Math.max(1,end-Date.now())));
    }
  }} catch(error) {throw new Error('Reused images are not complete loaded WeChat assets: '+String(error));}
  do {
    let state:{count:number;loaded:boolean;placeholder:boolean};
    try {
      const response=await session.cdp.send<any>('Runtime.evaluate',{returnByValue:true,awaitPromise:true,expression:`(()=>{const root=document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});const images=Array.from(root.querySelectorAll('img')).filter(i=>!i.classList.contains('ProseMirror-separator'));return{count:images.length,placeholder:/WECHATIMGPH_\\d+/.test(root.innerText),loaded:images.every(i=>{const src=i.getAttribute('data-src') || i.getAttribute('src') || '';try{const u=new URL(src);return i.complete&&i.naturalWidth>0&&i.naturalHeight>0&&!/^data:|^blob:/.test(i.getAttribute('src') || '')&&u.protocol==='https:'&&/^(mmbiz\\.qpic\\.cn|mmbiz\\.qlogo\\.cn)$/.test(u.hostname);}catch{return false;}})}})()`},{sessionId:session.sessionId,timeoutMs:Math.max(1,end-Date.now())});
      if(response.exceptionDetails)throw new Error('Image state unavailable');
      state=response.result.value;
    } catch(error) {throw new Error('Reused images are not complete loaded WeChat assets: '+String(error));}
    if(state.count===count&&state.loaded&&!state.placeholder)return;
    if(Date.now()<end)await sleep(Math.min(150,Math.max(1,end-Date.now())));
  }while(Date.now()<end);
  throw new Error('Reused images are not complete loaded WeChat assets');
}

interface ImageInfo {
  placeholder: string;
  localPath: string;
  originalPath: string;
}

interface ArticleOptions {
  title: string;
  content?: string;
  htmlFile?: string;
  markdownFile?: string;
  theme?: string;
  color?: string;
  citeStatus?: boolean;
  author?: string;
  summary?: string;
  images?: string[];
  contentImages?: ImageInfo[];
  submit?: boolean;
  profileDir?: string;
  cdpPort?: number;
  session: ChromeSession;
  beforeSave: (session: ChromeSession) => Promise<void>;
  deadlineMs?: number;
  imageUploaded?: (index: number) => void;
}

async function waitForElement(session: ChromeSession, selector: string, timeoutMs = 10_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await evaluate<boolean>(session, `!!document.querySelector(${JSON.stringify(selector)})`);
    if (found) return true;
    await sleep(500);
  }
  return false;
}

async function clickMenuByText(session: ChromeSession, text: string, maxRetries = 5): Promise<void> {
  console.log(`[wechat] Clicking "${text}" menu...`);
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const posResult = await session.cdp.send<{ result: { value: string } }>('Runtime.evaluate', {
      expression: `
        (function() {
          const items = document.querySelectorAll('.new-creation__menu .new-creation__menu-item');
          for (const item of items) {
            const title = item.querySelector('.new-creation__menu-title');
            if (title && title.textContent?.trim() === '${text}') {
              item.scrollIntoView({ block: 'center' });
              const rect = item.getBoundingClientRect();
              return JSON.stringify({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
            }
          }
          return 'null';
        })()
      `,
      returnByValue: true,
    }, { sessionId: session.sessionId });

    if (posResult.result.value !== 'null') {
      const pos = JSON.parse(posResult.result.value);
      await session.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 }, { sessionId: session.sessionId });
      await sleep(100);
      await session.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 }, { sessionId: session.sessionId });
      return;
    }

    if (attempt < maxRetries) {
      const delay = Math.min(1000 * attempt, 3000);
      console.log(`[wechat] Menu "${text}" not found, retrying in ${delay}ms (${attempt}/${maxRetries})...`);
      await sleep(delay);
    }
  }
  throw new Error(`Menu "${text}" not found after ${maxRetries} attempts`);
}

async function insertHtmlIntoEditorFromFile(
  session: ChromeSession,
  htmlFilePath: string,
  contentImages: ImageInfo[] = [],
  htmlOverride?: string,
): Promise<void> {
  const absolutePath = path.isAbsolute(htmlFilePath) ? htmlFilePath : path.resolve(process.cwd(), htmlFilePath);
  const html = htmlOverride ?? fs.readFileSync(absolutePath, 'utf8');
  const replacements = contentImages.map(img => ({ placeholder: img.placeholder, localPath: img.localPath }));

  const result = await session.cdp.send<{ result: { value: string } }>('Runtime.evaluate', {
    expression: `
      (function() {
        const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
        if (!editor) return JSON.stringify({ ok: false, reason: 'editor-missing' });

        const template = document.createElement('template');
        template.innerHTML = ${JSON.stringify(html)};
        const replacements = ${JSON.stringify(replacements)};

        for (const img of Array.from(template.content.querySelectorAll('img'))) {
          const src = img.getAttribute('src') || '';
          const localPath = img.getAttribute('data-local-path') || '';
          const replacement = replacements.find((item) => item.placeholder === src || item.localPath === localPath);
          if (replacement) {
            img.replaceWith(document.createTextNode(replacement.placeholder));
          }
        }

        const output = template.content.querySelector('#output');
        const wrapper = document.createElement('div');
        if (output) {
          wrapper.innerHTML = output.innerHTML;
        } else {
          wrapper.appendChild(template.content.cloneNode(true));
        }

        editor.focus();
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.deleteContents();
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);

        const inserted = document.execCommand('insertHTML', false, wrapper.innerHTML);
        editor.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          inputType: 'insertHTML',
          data: wrapper.innerText || ''
        }));

        return JSON.stringify({
          ok: inserted || (editor.innerText || '').trim().length > 0,
          textLength: (editor.innerText || '').trim().length
        });
      })()
    `,
    returnByValue: true,
  }, { sessionId: session.sessionId });

  const parsed = JSON.parse(result.result.value || '{}') as { ok?: boolean; reason?: string; textLength?: number };
  if (!parsed.ok) {
    throw new Error(`Failed to insert HTML into body editor${parsed.reason ? `: ${parsed.reason}` : ''}`);
  }
}

async function verifyTitleUnchangedBeforeSave(session: ChromeSession, expectedTitle: string): Promise<void> {
  if (!expectedTitle) return;

  await verifyVisibleTitle(session, expectedTitle);
}

async function prepareEditorPasteTarget(
  session: ChromeSession,
  context: string,
  options: { clickEditor?: boolean } = {},
): Promise<void> {
  await session.cdp.send('Target.activateTarget', { targetId: session.targetId }).catch(() => {});
  await sleep(100);

  if (options.clickEditor) {
    await clickElement(session, BODY_EDITOR_SELECTOR);
    await sleep(200);
  }

  const ready = await evaluate<boolean>(session, `
    (function() {
      const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
      if (!editor) return false;

      const active = document.activeElement;
      const selection = window.getSelection();
      const selectionInEditor = !!selection && selection.rangeCount > 0 && !!selection.anchorNode && editor.contains(selection.anchorNode);
      const focusInEditor = !!active && (active === editor || editor.contains(active));
      const activeIsUnsafeInput = !!active && (
        active.matches?.('#title, #author, #js_description') ||
        ((active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && !editor.contains(active))
      );
      if (activeIsUnsafeInput) return false;
      if (selectionInEditor || focusInEditor) return true;

      if (${JSON.stringify(Boolean(options.clickEditor))}) {
        editor.focus();
        const nextActive = document.activeElement;
        return nextActive === editor || editor.contains(nextActive);
      }

      return false;
    })()
  `);

  if (ready) return;

  const activeElement = await evaluate<string>(session, `
    (function() {
      const el = document.activeElement;
      if (!el) return '(none)';
      const id = el.id ? '#' + el.id : '';
      const className = typeof el.className === 'string' && el.className ? '.' + el.className.split(/\\s+/).join('.') : '';
      return el.tagName.toLowerCase() + id + className;
    })()
  `);
  throw new Error(`Body editor is not focused before ${context}; active element: ${activeElement}`);
}

async function selectAndReplacePlaceholder(session: ChromeSession, placeholder: string): Promise<boolean> {
  const result = await session.cdp.send<{ result: { value: boolean } }>('Runtime.evaluate', {
    expression: `
      (function() {
        const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
        if (!editor) return false;

        const placeholder = ${JSON.stringify(placeholder)};
        const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, null, false);
        let node;

        while ((node = walker.nextNode())) {
          const text = node.textContent || '';
          let searchStart = 0;
          let idx;
          // Search for exact match (not prefix of longer placeholder like XIMGPH_1 in XIMGPH_10)
          while ((idx = text.indexOf(placeholder, searchStart)) !== -1) {
            const afterIdx = idx + placeholder.length;
            const charAfter = text[afterIdx];
            // Exact match if next char is not a digit
            if (charAfter === undefined || !/\\d/.test(charAfter)) {
              node.parentElement.scrollIntoView({ behavior: 'smooth', block: 'center' });
              editor.focus();

              const range = document.createRange();
              range.setStart(node, idx);
              range.setEnd(node, idx + placeholder.length);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
              return true;
            }
            searchStart = afterIdx;
          }
        }
        return false;
      })()
    `,
    returnByValue: true,
  }, { sessionId: session.sessionId });

  return result.result.value;
}

async function pressDeleteKey(session: ChromeSession): Promise<void> {
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, { sessionId: session.sessionId });
  await sleep(50);
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, { sessionId: session.sessionId });
}

async function removeExtraEmptyLineAfterImage(session: ChromeSession): Promise<boolean> {
  const removed = await evaluate<boolean>(session, `
    (function() {
      const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
      if (!editor) return false;

      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return false;

      let node = sel.anchorNode;
      if (!node) return false;
      let element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
      if (!element || !editor.contains(element)) return false;

      const isEmptyParagraph = (el) => {
        if (!el || el.tagName !== 'P') return false;
        const text = (el.textContent || '').trim();
        if (text.length > 0) return false;
        return el.querySelectorAll('img, figure, video, iframe').length === 0;
      };

      const hasImage = (el) => {
        if (!el) return false;
        return !!el.querySelector('img, figure img, picture img');
      };

      const placeCursorAfter = (el) => {
        if (!el) return;
        const range = document.createRange();
        range.setStartAfter(el);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      };

      // Case 1: caret is inside an empty paragraph right after an image block.
      const emptyPara = element.closest('p');
      if (emptyPara && editor.contains(emptyPara) && isEmptyParagraph(emptyPara)) {
        const prev = emptyPara.previousElementSibling;
        if (prev && hasImage(prev)) {
          emptyPara.remove();
          placeCursorAfter(prev);
          return true;
        }
      }

      // Case 2: caret is on the image block itself; remove the next empty paragraph.
      const imageBlock = element.closest('figure, p');
      if (imageBlock && editor.contains(imageBlock) && hasImage(imageBlock)) {
        const next = imageBlock.nextElementSibling;
        if (next && isEmptyParagraph(next)) {
          next.remove();
          placeCursorAfter(imageBlock);
          return true;
        }
      }

      return false;
    })()
  `);

  if (removed) console.log('[wechat] Removed extra empty line after image.');
  return removed;
}

async function getBodyImageCount(session: ChromeSession): Promise<number> {
  return await evaluate<number>(session, `
    (function() {
      const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
      if (!editor) return 0;
      return Array.from(editor.querySelectorAll('img')).filter((img) => !img.classList.contains('ProseMirror-separator')).length;
    })()
  `);
}

async function waitForBodyImageCount(session: ChromeSession, minimumCount: number, timeoutMs = 45_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const count = await getBodyImageCount(session);
    if (count >= minimumCount) return true;
    await sleep(500);
  }
  return false;
}

function inferImageContentType(imagePath: string): string {
  const ext = path.extname(imagePath).toLowerCase();
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.bmp':
      return 'image/bmp';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}

export async function uploadImagePathThroughFileInput(
  session: ChromeSession,
  absolutePath: string,
  beforeCount: number,
): Promise<void> {
  const documentNode = await session.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', {
    depth: -1,
    pierce: true,
  }, { sessionId: session.sessionId });
  const inputNode = await session.cdp.send<{ nodeId: number }>('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '#js_editor_insertimage input[type="file"][accept*="image"]',
  }, { sessionId: session.sessionId });

  if (!inputNode.nodeId) throw new Error('WeChat local image upload input not found');

  await session.cdp.send('DOM.setFileInputFiles', {
    nodeId: inputNode.nodeId,
    files: [absolutePath],
  }, { sessionId: session.sessionId });

  const inserted = await waitForBodyImageCount(session, beforeCount + 1);
  if (!inserted) {
    const afterCount = await getBodyImageCount(session);
    throw new Error(`Image upload did not insert into editor: ${path.basename(absolutePath)} (${beforeCount} -> ${afterCount})`);
  }
}

interface FallbackUploadImage {
  uploadPath: string;
  wasProcessed: boolean;
  processingNotes: string[];
  cleanup: () => void;
}

async function prepareFallbackWechatBodyImageUpload(absolutePath: string): Promise<FallbackUploadImage> {
  const buffer = fs.readFileSync(absolutePath);
  const prepared = await prepareWechatBodyImageUpload({
    buffer,
    filename: path.basename(absolutePath),
    contentType: inferImageContentType(absolutePath),
    fileExt: path.extname(absolutePath).toLowerCase(),
    fileSize: buffer.length,
  });

  if (!prepared.wasProcessed) {
    return {
      uploadPath: absolutePath,
      wasProcessed: false,
      processingNotes: [],
      cleanup: () => {},
    };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-body-image-'));
  const uploadPath = path.join(tempDir, prepared.filename);
  fs.writeFileSync(uploadPath, prepared.buffer);

  return {
    uploadPath,
    wasProcessed: true,
    processingNotes: prepared.processingNotes,
    cleanup: () => fs.rmSync(tempDir, { recursive: true, force: true }),
  };
}

async function uploadImageThroughFileInput(session: ChromeSession, imagePath: string): Promise<void> {
  const absolutePath = path.isAbsolute(imagePath) ? imagePath : path.resolve(process.cwd(), imagePath);
  if (!fs.existsSync(absolutePath)) throw new Error(`Image file not found: ${absolutePath}`);

  const beforeCount = await getBodyImageCount(session);
  try {
    await uploadImagePathThroughFileInput(session, absolutePath, beforeCount);
    return;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('local image upload input not found')) throw err;

    const currentCount = await getBodyImageCount(session);
    if (currentCount > beforeCount) throw new Error('Image insertion is incomplete; inspect the existing preview before retrying');

    console.warn(`[wechat] Raw image upload failed, retrying with fallback processing: ${message}`);
    const fallback = await prepareFallbackWechatBodyImageUpload(absolutePath);
    const notes = fallback.processingNotes.length > 0 ? ` (${fallback.processingNotes.join('; ')})` : '';
    console.log(`[wechat] Retrying image upload with ${fallback.wasProcessed ? 'processed' : 'original'} file: ${path.basename(fallback.uploadPath)}${notes}`);

    try {
      await uploadImagePathThroughFileInput(session, fallback.uploadPath, currentCount);
    } finally {
      fallback.cleanup();
    }
  }
}

interface DraftSaveStatus {
  appmsgid: string;
  isLoading: boolean;
  submitText: string;
  url: string;
  messages: string[];
}

export async function getDraftSaveStatus(session: ChromeSession): Promise<DraftSaveStatus> {
  const raw = await evaluate<string>(session, `
    (function() {
      const submit = document.querySelector('#js_submit');
      const button = submit?.querySelector('button');
      const url = location.href;
      const appmsgid = new URL(url).searchParams.get('appmsgid') || '';
      const messages = Array.from(document.querySelectorAll('.weui-desktop-toast, .weui-desktop-toptips, .js_tips'))
        .map((el) => (el.innerText || el.textContent || '').trim())
        .filter(Boolean);
      return JSON.stringify({
        appmsgid,
        isLoading: !!submit?.classList.contains('btn_loading') || !!button?.disabled,
        submitText: (submit?.innerText || '').trim(),
        url,
        messages
      });
    })()
  `);
  return JSON.parse(raw || '{}') as DraftSaveStatus;
}

async function waitForDraftSaved(session: ChromeSession, timeoutMs = 60_000): Promise<string> {
  const start = Date.now();
  let lastStatus: DraftSaveStatus | null = null;

  while (Date.now() - start < timeoutMs) {
    lastStatus = await getDraftSaveStatus(session);
    const relevantFailure = lastStatus.messages.find((message) => /保存.*失败|草稿.*失败|save.*fail/i.test(message));
    if (relevantFailure) throw new Error(`Draft save failed: ${relevantFailure}`);
    if (lastStatus.appmsgid && lastStatus.appmsgid !== '0' && !lastStatus.isLoading) return lastStatus.appmsgid;

    await sleep(Math.min(200, Math.max(1, timeoutMs - (Date.now() - start))));
  }

  throw new Error(`Draft save did not complete${lastStatus ? `: ${JSON.stringify(lastStatus)}` : ''}`);
}

export async function saveDraftVerified(session: ChromeSession, submit: boolean, beforeSave: () => Promise<void>, timeoutMs = 60000, deadlineMs = Date.now()+timeoutMs) {
  if (!submit) throw new Error('Saving requires --submit');
  const previous = await getDraftSaveStatus(session);
  if (previous.appmsgid && previous.appmsgid !== '0') throw new Error('Refusing to overwrite existing draft');
  await beforeSave();
  const clicked = await evaluate<boolean>(session, `(() => { if(Date.now() >= ${deadlineMs}) return false; const b = document.querySelector('#js_submit button'); if (!b || b.disabled) return false; b.click(); return true; })()`);
  if (!clicked) throw new Error('Save button unavailable');
  const draft_id = await waitForDraftSaved(session, timeoutMs);
  return { draft_id, url: (await getDraftSaveStatus(session)).url };
}

// Deliberately separate from the new-draft helper above: an existing ID is never proof of a save.
// Caller must reread this exact ID from the server and verify content AND styles after this returns.
export async function saveDraftUpdateVerified(session: ChromeSession, draftId: string, beforeSave: () => Promise<void>, timeoutMs = 60000, deadlineMs = Date.now()+timeoutMs) {
  const previous = await getDraftSaveStatus(session);
  if (!draftId || draftId === '0' || previous.appmsgid !== draftId) throw new Error('Update target ID mismatch');
  await beforeSave();
  const clicked = await evaluate<boolean>(session, `(() => {
    if (new URL(location.href).searchParams.get('appmsgid') !== ${JSON.stringify(draftId)}) return false;
    if(Date.now() >= ${deadlineMs}) return false; const b = document.querySelector('#js_submit button'); if (!b || b.disabled) return false;
    b.click(); return true;
  })()`);
  if (!clicked) throw new Error('Update save button unavailable or target changed');
  const end = Math.min(deadlineMs,Date.now() + timeoutMs);
  do {
    const status = await getDraftSaveStatus(session);
    if (status.appmsgid !== draftId) throw new Error('Update navigated to another draft');
    if (status.messages.some(m => /保存.*失败|草稿.*失败|save.*fail/i.test(m))) throw new Error('Draft update rejected');
    if (!status.isLoading) return { draft_id: draftId, url: status.url };
    await sleep(Math.min(100, Math.max(1, end - Date.now())));
  } while (Date.now() < end);
  throw new Error('Draft update timed out; reconcile the same ID before retrying');
}

export async function readDraftEditorSnapshot(session: ChromeSession, draftId: string) {
  return await evaluate<{id: string; title: string; titleEvidence: TitleEvidence; content: string; computedHtml: string; summary: string; author: string; url: string; metadata: Record<string, unknown>; imageDimensions: Array<{src:string; currentSrc:string; width:number; height:number; loaded:boolean}>; figureVisibility:Array<{figure:boolean;caption:boolean;contents:boolean;figureStyles:Record<string,string>;captionStyles:Record<string,string>;captionChildStyles:Array<Record<string,string>>}>}>(session, `(() => {
    const id = new URL(location.href).searchParams.get('appmsgid');
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const title = document.querySelector('#title');
    const titleEvidence = ${titleProbe};
    const summary = document.querySelector('#js_description'), author = document.querySelector('#author');
    if (id !== ${JSON.stringify(draftId)} || !editor || (!title && !titleEvidence.selector) || !summary || !author) throw new Error('Draft editor snapshot incomplete');
    const controls = Array.from(document.querySelectorAll('input[id],textarea[id],select[id]'))
      .filter(el => !editor.contains(el) && !['title','js_description','author'].includes(el.id) && !['file','hidden','password','search'].includes(el.type))
      .map(el => ({id:el.id,value:el.value,checked:!!el.checked})).sort((a,b) => a.id.localeCompare(b.id));
    const cover_images = Array.from(document.querySelectorAll('#js_cover img, #js_cover_area img, .js_cover img'))
      .map(el => el.getAttribute('src') || '');
    const clean = root => {
      root.querySelectorAll(${JSON.stringify(EDITOR_BLOCKQUOTE_TIP_SELECTOR)}).forEach(el=>el.remove());
      root.querySelectorAll('.ProseMirror-separator,.ProseMirror-trailingBreak,.ProseMirror-gapcursor').forEach(el=>el.remove());
      root.querySelectorAll('*').forEach(el=>{
        ['contenteditable','draggable','spellcheck','nodeleaf','data-pm-slice'].forEach(key=>el.removeAttribute(key));
        Array.from(el.classList).filter(c=>c.startsWith('ProseMirror')).forEach(c=>el.classList.remove(c));
        if(!el.className)el.removeAttribute('class');
      });
      return root.innerHTML;
    };
    const plain=editor.cloneNode(true), computed=editor.cloneNode(true),nodes=Array.from(computed.querySelectorAll('*'));
    Array.from(editor.querySelectorAll('*')).forEach((el,i)=>{
      const style=getComputedStyle(el);
      ['color','font-weight','font-size','line-height','background-color','border-left-width','border-left-color'].forEach(key=>{
        const value=style.getPropertyValue(key); if(value)nodes[i].style.setProperty(key,value);
      });
    });
    // WeChat may clear a body's explicit white background; the editor's white
    // ancestor still paints behind transparent descendants. Include that actual
    // backdrop in computed-style evidence without changing stored article HTML.
    let backdrop = '';
    for (let el = editor; el; el = el.parentElement) {
      const color = getComputedStyle(el).backgroundColor;
      if (color && color !== 'transparent' && !/^rgba\\([^)]*,\\s*0\\s*\\)$/.test(color)) { backdrop = color; break; }
    }
    const context = document.createElement('section');
    if (backdrop) context.style.backgroundColor = backdrop;
    context.innerHTML = clean(computed);
    const imageDimensions=Array.from(editor.querySelectorAll('img')).filter(i=>!i.classList.contains('ProseMirror-separator')).map(i=>({src:i.getAttribute('src') || '',currentSrc:i.currentSrc || '',width:i.naturalWidth,height:i.naturalHeight,loaded:i.complete && i.naturalWidth>0 && i.naturalHeight>0}));
    const visible=el=>{if(!el || !el.getBoundingClientRect().width || !el.getBoundingClientRect().height)return false;for(let p=el;p;p=p.parentElement){const s=getComputedStyle(p);if(p.hidden || p.getAttribute('aria-hidden')==='true' || s.display==='none' || s.visibility!=='visible' || Number(s.opacity)===0 || s.contentVisibility==='hidden' || s.clipPath!=='none' && s.clipPath!=='' || s.clip!=='auto' && s.clip!=='')return false;}return true;};
    const allStyles=el=>{if(!el)return {};const s=getComputedStyle(el);return Object.fromEntries(Array.from(s).map(k=>[k,s.getPropertyValue(k)]));};
    const figureVisibility=Array.from(editor.querySelectorAll('figure')).map(f=>{const c=f.querySelector('figcaption');return {figure:visible(f),caption:visible(c),contents:Array.from(f.querySelectorAll('*')).every(el=>!((el.textContent || '').trim() || el.tagName==='IMG') || visible(el)),figureStyles:allStyles(f),captionStyles:allStyles(c),captionChildStyles:c?Array.from(c.querySelectorAll('*')).map(allStyles):[]};});
    return {id,title:(title?.value ?? titleEvidence.text).trim(),titleEvidence,content:clean(plain),computedHtml:context.outerHTML,summary:summary.value,author:author.value,url:location.href,metadata:{controls,cover_images},imageDimensions,figureVisibility};
  })()`);
}

export async function replaceDraftBody(session: ChromeSession, html: string) {
  await insertHtmlIntoEditorFromFile(session,'',[],html);
}

// Both creation and same-ID content updates use the native placeholder/file-input path.
export async function uploadPlaceholderImages(session: ChromeSession, images: ImageInfo[], title: string, uploaded?: (index:number)=>void) {
  const sources: string[] = [];
  for (const [index,img] of images.entries()) {
    if (!await selectAndReplacePlaceholder(session,img.placeholder)) throw new Error('Placeholder not found: '+img.placeholder);
    await pressDeleteKey(session);
    await prepareEditorPasteTarget(session,'inline image upload');
    const prior = await evaluate<string[]>(session, `Array.from(document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)}).querySelectorAll('img')).filter(i=>!i.classList.contains('ProseMirror-separator')).map(i=>i.getAttribute('data-src') || i.getAttribute('src') || '')`);
    await uploadImageThroughFileInput(session,img.localPath);
    let source = '';
    const end = Date.now()+15000;
    do {
      source = await evaluate<string>(session, `(() => {
        const prior=${JSON.stringify(prior)}, imgs=Array.from(document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)}).querySelectorAll('img')).filter(i=>!i.classList.contains('ProseMirror-separator'));
        if(imgs.length !== prior.length+1)return '';
        const remaining=[...prior]; let added=null;
        for(const i of imgs){const src=i.getAttribute('data-src') || i.getAttribute('src') || '',n=remaining.indexOf(src);if(n>=0)remaining.splice(n,1);else if(added)return '';else added=i;}
        if(remaining.length || !added || !added.complete || added.naturalWidth<=0)return '';
        const src=added.getAttribute('data-src') || added.getAttribute('src') || '';
        try {const u=new URL(src);return u.protocol==='https:' && /^(mmbiz\\.qpic\\.cn|mmbiz\\.qlogo\\.cn)$/.test(u.hostname) && u.pathname.length>1 ? src : '';}catch{return '';}
      })()`);
      if(source)break;
      await sleep(200);
    } while(Date.now()<end);
    if(!source)throw new Error('Uploaded image has no verified loaded WeChat asset');
    sources.push(source); uploaded?.(index);
    await verifyVisibleTitle(session,title);
    await removeExtraEmptyLineAfterImage(session);
  }
  return sources;
}

export function materialDraftHtml(html:string,sources:string[]) {
  const $=load(html,null,false),images=$('img');
  if(images.length!==sources.length)throw new Error('Material image count differs from requested body');
  images.each((index,image)=>{$(image).attr('src',sources[index]!).removeAttr('data-src').removeAttr('data-local-path');});
  return $.html();
}
export async function replaceDraftContent(session: ChromeSession, html: string, images: ImageInfo[], title: string, deadline=Date.now()+120000, checkpoint?:(asset:BoundMaterialAsset)=>Promise<void>, existing:BoundMaterialAsset[]=[]) {
  const sources=await uploadMaterialImages(session,images,deadline,checkpoint,existing);
  await verifyVisibleTitle(session,title);
  await insertHtmlIntoEditorFromFile(session,'',[],materialDraftHtml(html,sources));
  await verifyLoadedDraftImages(session,sources.length,Math.min(30000,Math.max(1,deadline-Date.now())));
  return sources;
}

export async function postArticle(options: ArticleOptions): Promise<{ draft_id: string; url: string }> {
  const { title, content, htmlFile, markdownFile, theme, color, citeStatus = true, author, summary, images = [], submit = false, profileDir, cdpPort } = options;
  let { contentImages = [] } = options;
  let effectiveTitle = title || '';
  let effectiveAuthor = author || '';
  let effectiveSummary = summary || '';
  let effectiveHtmlFile = htmlFile;

  if (effectiveTitle && effectiveTitle.length > 64) throw new Error(`Title too long: ${effectiveTitle.length} chars (max 64)`);
  if (!content && !effectiveHtmlFile) throw new Error('Either --content, --html, or --markdown is required');

  const cdp = options.session.cdp;
  let session = options.session;
  try {
    // Wait for menu to be ready
    const menuReady = await waitForElement(session, '.new-creation__menu', 40_000);
    if (!menuReady) throw new Error('Home page menu did not load');

    const targets = await cdp.send<{ targetInfos: Array<{ targetId: string; url: string; type: string }> }>('Target.getTargets');
    const initialIds = new Set(targets.targetInfos.map(t => t.targetId));

    await clickMenuByText(session, '文章');
    await sleep(3000);

    const editorTargetId = await waitForNewTab(cdp, initialIds, 'mp.weixin.qq.com');
    console.log('[wechat] Editor tab opened.');

    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: editorTargetId, flatten: true });
    session = { cdp, sessionId, targetId: editorTargetId };

    await cdp.send('Page.enable', {}, { sessionId });
    await cdp.send('Runtime.enable', {}, { sessionId });
    await cdp.send('DOM.enable', {}, { sessionId });

    // Wait for editor elements to fully load
    console.log('[wechat] Waiting for editor to load...');
    const editorLoaded = await waitForElement(session, TITLE_EDITOR_SELECTOR+', textarea#title', 30_000);
    if (!editorLoaded) throw new Error('Editor did not load (#title not found)');
    await waitForElement(session, BODY_EDITOR_SELECTOR, 15_000);
    await sleep(2000);

    if (effectiveTitle) {
      console.log('[wechat] Filling title...');
      await fillVisibleTitle(session, effectiveTitle);
    }

    if (effectiveAuthor) {
      console.log('[wechat] Filling author...');
      await evaluate(session, `(function() { const el = document.querySelector('#author'); el.focus(); el.value = ${JSON.stringify(effectiveAuthor)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    }

    await sleep(500);

    if (effectiveTitle) {
      await verifyVisibleTitle(session, effectiveTitle);
    }

    console.log('[wechat] Clicking on editor...');
    await clickElement(session, BODY_EDITOR_SELECTOR);
    await sleep(1000);

    console.log('[wechat] Ensuring editor focus...');
    await clickElement(session, BODY_EDITOR_SELECTOR);
    await sleep(500);

    if (effectiveHtmlFile && fs.existsSync(effectiveHtmlFile)) {
      console.log(`[wechat] Inserting HTML content from: ${effectiveHtmlFile}`);
      await prepareEditorPasteTarget(session, 'body content paste', { clickEditor: true });
      const materialSources=await uploadMaterialImages(session,contentImages,options.deadlineMs ?? Date.now()+120000,async asset=>{options.imageUploaded?.(asset.index);});
      await insertHtmlIntoEditorFromFile(session,effectiveHtmlFile,[],materialDraftHtml(fs.readFileSync(effectiveHtmlFile,'utf8'),materialSources));
      await sleep(3000);
      await verifyTitleUnchangedBeforeSave(session, effectiveTitle);

      const editorHasContent = await evaluate<boolean>(session, `
        (function() {
          const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
          if (!editor) return false;
          const text = editor.innerText?.trim() || '';
          return text.length > 0;
        })()
      `);
      if (editorHasContent) {
        console.log('[wechat] Body content verified OK.');
      } else {
        throw new Error('Body content empty after paste');
      }

      if (contentImages.length > 0) {
        console.log(`[wechat] Inserting ${contentImages.length} images...`);
        await verifyLoadedDraftImages(session,contentImages.length,Math.min(30000,Math.max(1,(options.deadlineMs ?? Date.now()+30000)-Date.now())));
        console.log('[wechat] All images inserted.');
      }
    } else if (content) {
      for (const img of images) {
        if (fs.existsSync(img)) {
          console.log(`[wechat] Uploading image: ${img}`);
          await prepareEditorPasteTarget(session, 'leading image upload');
          await uploadImageThroughFileInput(session, img);
          await sleep(1000);
          await removeExtraEmptyLineAfterImage(session);
        }
      }

      console.log('[wechat] Typing content...');
      await prepareEditorPasteTarget(session, 'content typing');
      await typeText(session, content);
      await sleep(1000);

      const editorHasContent = await evaluate<boolean>(session, `
        (function() {
          const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
          if (!editor) return false;
          const text = editor.innerText?.trim() || '';
          return text.length > 0;
        })()
      `);
      if (editorHasContent) {
        console.log('[wechat] Body content verified OK.');
      } else {
        console.warn('[wechat] Body content verification failed: editor appears empty after typing.');
      }
    }

    if (effectiveSummary) {
      console.log(`[wechat] Filling summary (after content paste): ${effectiveSummary}`);
      await evaluate(session, `
        (function() {
          const el = document.querySelector('#js_description');
          if (!el) return;
          el.focus();
          el.select();
          el.value = ${JSON.stringify(effectiveSummary)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        })()
      `);
      await sleep(500);

      const actualSummary = await evaluate<string>(session, `document.querySelector('#js_description')?.value || ''`);
      if (actualSummary === effectiveSummary) {
        console.log('[wechat] Summary verified OK.');
      } else {
        console.warn(`[wechat] Summary verification failed. Expected: "${effectiveSummary}", got: "${actualSummary}"`);
      }
    }

    await verifyTitleUnchangedBeforeSave(session, effectiveTitle);

    const finalBody = await evaluate<string>(session, `document.querySelector('.rich_media_content .ProseMirror')?.innerHTML || ''`);
    if (!finalBody || /WECHATIMGPH_\d+/.test(finalBody)) throw new Error('Body contains unresolved image placeholders');
    const finalImages = await getBodyImageCount(session);
    if (finalImages !== contentImages.length + images.length) throw new Error('Body image count mismatch');
    return await saveDraftVerified(session, submit, () => options.beforeSave(session), Math.max(1,(options.deadlineMs ?? Date.now()+60000)-Date.now()), options.deadlineMs);
  } finally {
    // Connection is owned and closed by the bridge.
  }
}
