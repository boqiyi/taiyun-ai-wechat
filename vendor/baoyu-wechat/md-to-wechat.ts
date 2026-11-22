// Adapted from JimLiu/baoyu-skills; see SOURCE_MANIFEST.json and MIT license.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import juice from 'juice';
import { load } from 'cheerio';
import type { MarkdownApi } from './baoyu-md.d.ts';
// The package's official CJS export has the same runtime API without importing its broken source type tree.
const { parseFrontmatter, renderMarkdownDocument } = createRequire(import.meta.url)('baoyu-md') as MarkdownApi;
import { loadUploadAsset } from './wechat-image-loader.ts';
import { loadImageForProcessing, prepareWechatBodyImageUpload } from './wechat-image-processor.ts';
import { compileLayout, isDefaultLayout, loadLayout, type ArticleLayout, type ArticleTheme } from './layout.ts';

export interface ContentImage { placeholder: string; localPath: string; originalPath: string; name: string }
export interface PreparedArticle {
  title: string; htmlPath: string; html: string; bodyText: string;
  /** Validated JSON layout, independently persistable sidecar, and effective-style SHA-256. */
  layout: ArticleLayout; layoutPath: string; styleDigest: string;
  contentImages: ContentImage[]; cleanup(): void;
}
export interface ConvertMarkdownOptions {
  title: string; theme: ArticleTheme;
  /** Optional JSON file supplied by the caller's --layout flag. */
  layout?: string;
  /** Existing per-run work directory; cleanup owns only its mkdtemp child. */
  runDir?: string;
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function convertMarkdown(markdownPath: string, options: ConvertMarkdownOptions): Promise<PreparedArticle> {
  // Validate before allocating renderer files or decoding images.
  const themeCss = fs.readFileSync(path.join(root, 'themes', options.theme === 'warm' ? 'warm-wabi.css' : 'cool-tech.css'), 'utf8');
  const { layout, css, styleDigest } = compileLayout(options.theme, themeCss, loadLayout(options.layout));
  const runRoot = fs.realpathSync(options.runDir ?? os.tmpdir());
  const tempDir = fs.mkdtempSync(path.join(runRoot, 'wechat-bridge-'));
  const owned = fs.lstatSync(tempDir);
  const cleanup = () => {
    if (!fs.existsSync(tempDir)) return;
    const current = fs.lstatSync(tempDir);
    if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino ||
        path.dirname(tempDir) !== runRoot || fs.realpathSync(tempDir) !== tempDir) {
      throw new Error('Refusing to clean a renderer directory whose ownership changed');
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  };
  try {
    const { body } = parseFrontmatter(fs.readFileSync(markdownPath, 'utf8'));
    if (/^\s*```mermaid\b/m.test(body)) throw new Error('Export Mermaid to a local image before publishing');
    const rendered = await renderMarkdownDocument(body, {
      defaultTitle: options.title, theme: 'default', keepTitle: false,
      citeStatus: false, countStatus: false, legend: 'alt', isMacCodeBlock: false, isShowLineNumber: false,
    });
    const $ = load(rendered.contentHtml, null, false);
    $('style').remove();
    // Delivery contract: first image is the cover. Only its renderer-generated
    // caption is removed; subsequent figures and explicit body annotations stay.
    const firstImage=$('img').first();
    const firstFigure=firstImage.closest('figure');
    if(firstFigure.length && firstFigure.find('img').length===1)firstFigure.children('figcaption').filter((_,el)=>$(el).text().trim()===(firstImage.attr('alt') || '').trim()).remove();
    $('h1,h2,h3,h4,h5,h6').each((_, el) => { if (!$(el).find('.content').length) $(el).wrapInner('<span class="content"></span>'); });
    $('table').each((_, el) => { $(el).parent().addClass('table-container'); });
    $('li').each((_, el) => {
      const li = $(el);
      const nodes = li.contents().filter((_, n) => n.type !== 'tag' || !['ul', 'ol', 'section', 'p'].includes(n.tagName));
      const first = nodes[0];
      if (first?.type === 'text') first.data = first.data.replace(/^(?:•|\d+\.)\s+/, '');
      if (nodes.length) { const section = $('<section></section>'); nodes.remove(); section.append(nodes); li.prepend(section); }
    });
    let html = $.html();
    // Render first: reference-style images, HTML, spaces and parentheses in local paths remain valid.
    const contentImages: ContentImage[] = [];
    const tags = [...html.matchAll(/<img\b[^>]*>/gi)];
    for (const [index, match] of tags.entries()) {
      const tag = match[0];
      const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
      if (!src) throw new Error('Image src missing');
      const decoded = src.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
      if (/^(?:https?:|data:|\/\/)/i.test(decoded)) throw new Error('Images must be local files: ' + decoded);
      let localPath = decoded.startsWith('file:') ? fileURLToPath(decoded) : decodeURIComponent(decoded);
      localPath = path.resolve(path.dirname(markdownPath), localPath);
      const asset = await loadUploadAsset(localPath);
      await loadImageForProcessing(asset); // Full decode even for small PNG/JPEG.
      const prepared = await prepareWechatBodyImageUpload(asset);
      const uploadPath = path.join(tempDir, `${index + 1}${path.extname(prepared.filename)}`);
      fs.writeFileSync(uploadPath, prepared.buffer);
      const placeholder = `WECHATIMGPH_${index + 1}`;
      contentImages.push({ placeholder, localPath: uploadPath, originalPath: localPath, name: path.basename(localPath) });
      html = html.replace(tag, tag.replace(/\bsrc\s*=\s*["'][^"']*["']/i, `src="${placeholder}"`));
    }
    if (/<(?:script|iframe|object|embed|form|input|video|audio)\b|\son\w+\s*=|javascript:|url\s*\(/i.test(html)) throw new Error('Active or externally loaded HTML is unsupported');
    html = `<section id="output"><section id="nice">${html}</section></section>`;
    html = juice.inlineContent(html, css, { applyStyleTags: false, removeStyleTags: true, preserveMediaQueries: false });
    const bodyText = html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
    const htmlPath = path.join(tempDir, 'article.html');
    const viewport = isDefaultLayout(layout) ? '' : '<meta name="viewport" content="width=device-width, initial-scale=1">';
    const document = `<!doctype html><html><head><meta charset="utf-8">${viewport}<title>${escape(options.title)}</title></head><body>${html}</body></html>`;
    fs.writeFileSync(htmlPath, document, 'utf8');
    const layoutPath = path.join(tempDir, 'layout.json');
    fs.writeFileSync(layoutPath, JSON.stringify(layout, null, 2) + '\n', 'utf8');
    return { title: options.title, htmlPath, html: document, bodyText, contentImages, layout, layoutPath, styleDigest, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
