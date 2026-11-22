// Independently implemented protocol readers. Reference schemas (not copied code) in SOURCE_MANIFEST.json.
import { load } from 'cheerio';

export const sixMetricUnits = {
  readers: '人', likes: '人', shares: '人', recommendations: '人', comments: '条', highlights: '人',
} as const;
export type SixMetricName = keyof typeof sixMetricUnits;
export type MetricUnit = '人' | '条' | '次' | 'ratio';
export type MetricWindow = string | { start: string; end: string; aggregation?: string };
export interface ArticleMetric {
  label: string; value: number; article_id: string; scope: 'article'; unit: MetricUnit;
  window: MetricWindow; source: string; retrieved_at: string;
}
export interface PublishedArticle {
  id: string; title: string; url: string; published_at: string; metrics: ArticleMetric[]; images?:string[];
}
export type UrlBoundArticleMetric = Omit<ArticleMetric, 'article_id'> & { article_url: string };
export interface BackendPublishedCard { url: string; title: string; metrics: UrlBoundArticleMetric[] }
export interface MetricReading {
  status: 'known' | 'unknown'; value: number | null; unit: MetricUnit; scope: 'article';
  source: string | null; retrieved_at: string; window: MetricWindow | null;
}

function retrievalTime(value: string): string {
  if (!value.trim() || !Number.isFinite(Date.parse(value))) throw new Error('Invalid retrieval time');
  return value;
}
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
function validWindow(value: any): value is MetricWindow {
  return nonempty(value) || !!value && typeof value === 'object' && !Array.isArray(value)
    && nonempty(value.start) && nonempty(value.end) && (value.aggregation === undefined || nonempty(value.aggregation));
}

// Decode one transport layer only. A valid raw JSON string may legitimately contain
// literal entity text in its title/digest, so try JSON first and never repeatedly unescape.
export function parsePublishInfo(input: any): any {
  if (typeof input !== 'string') return input;
  try { return JSON.parse(input); } catch {}
  const named: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" };
  const decoded = input.replace(/&(quot|amp|lt|gt|apos|#\d+|#x[\da-f]+);/gi, (entity, name: string) => {
    if (!name.startsWith('#')) return named[name.toLowerCase()]!;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
  });
  return JSON.parse(decoded);
}

export function parsePublishPage(input: any): any {
  if (typeof input !== 'string') return typeof input?.publish_page === 'string' ? JSON.parse(input.publish_page) : input?.publish_page || input;
  try { return parsePublishPage(JSON.parse(input)); } catch {}
  const match = /\bpublish_page\s*=\s*\{/.exec(input);
  if (!match) throw new Error('Published list schema unsupported');
  const start = match.index + match[0].length - 1;
  let depth = 0, quote = false, escaped = false;
  for (let i = start; i < input.length; i++) {
    const c = input[i];
    if (quote) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quote = false; }
    else if (c === '"') quote = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(input.slice(start, i + 1));
  }
  throw new Error('Published list JSON truncated');
}
export function articleKey(url: string): string | null {
  try {
    const u = new URL(url.replace(/&amp;/g, '&'));
    if (u.hostname !== 'mp.weixin.qq.com' || u.protocol !== 'https:' || u.username || u.password || u.port
      || !(u.pathname === '/s' || /^\/s\/[A-Za-z0-9_-]+$/.test(u.pathname))) return null;
    if (['mid', 'idx', '__biz'].some(name => u.searchParams.getAll(name).length > 1)) return null;
    const mid = u.searchParams.get('mid'), idx = u.searchParams.get('idx'), biz = u.searchParams.get('__biz');
    if (mid && idx && biz) return [biz, mid, idx].map(encodeURIComponent).join('/');
    return u.pathname.startsWith('/s/') ? u.origin + u.pathname : null;
  } catch { return null; }
}
export interface UnresolvedPublication {
  row_index: number; reason: 'publication_time_missing'; article_keys: string[];
}

// A real list can mix sent_info rows with publish-only rows that expose only create/update
// times. Inventory keeps those explicit unknowns for old-URL lookup/diagnostics. It does
// not assert which publication is latest; the strict legacy reader below rejects them.
export function publishedArticleInventory(input: any, retrievedAt = new Date().toISOString()) {
  retrievalTime(retrievedAt);
  const page = parsePublishPage(input);
  if (!Array.isArray(page?.publish_list)) throw new Error('Published list missing');
  const articles: PublishedArticle[] = [];
  const unresolved: UnresolvedPublication[] = [];
  for (const [rowIndex, row] of page.publish_list.entries()) {
    const info = parsePublishInfo(row.publish_info);
    if (!Array.isArray(info?.appmsg_info)) throw new Error('Explicit publication identity/time missing');
    if (!Number.isFinite(info.sent_info?.time) || info.sent_info.time <= 0 || info.sent_info.time * 1000 > 8.64e15) {
      unresolved.push({ row_index: rowIndex, reason: 'publication_time_missing',
        article_keys: info.appmsg_info.filter((a: any) => !a.is_deleted).map((a: any) => articleKey(a.content_url || '')).filter(nonempty) });
      continue;
    }
    for (const a of info.appmsg_info) {
      if (a.is_deleted) continue;
      const url = String(a.content_url || '').replace(/&amp;/g, '&');
      const key = articleKey(url);
      const idx = a.itemidx ?? (key ? new URL(url).searchParams.get('idx') : null);
      if (!a.appmsgid || !a.title || !key || idx == null) throw new Error('Article URL/appmsgid/index missing');
      const id = `${a.appmsgid}_${idx}`;
      const metrics: ArticleMetric[] = [];
      for (const [label, field] of [['readers', 'read_num'], ['likes', 'old_like_num']] as const) {
        if (count(a[field])) metrics.push({ label, value: a[field], article_id: id, unit: '人', retrieved_at: retrievedAt,
          scope: 'article', window: { start: new Date(info.sent_info.time * 1000).toISOString(), end: 'retrieval', aggregation: 'backend_snapshot' }, source: `backend:appmsgpublish/appmsg_info.${field}` });
      }
      articles.push({ id, title: a.title, url, published_at: new Date(info.sent_info.time * 1000).toISOString(), metrics, images: Array.isArray(a.share_imageinfo) ? a.share_imageinfo.map((i:any)=>i.cdn_url).filter((u:any)=>typeof u==='string' && /^https?:\/\//.test(u)) : [] });
    }
  }
  return { articles: articles.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at)), unresolved };
}

export function publishedArticles(input: any, retrievedAt = new Date().toISOString()): PublishedArticle[] {
  const inventory = publishedArticleInventory(input, retrievedAt);
  if (inventory.unresolved.length) throw new Error('Explicit publication identity/time missing');
  return inventory.articles;
}

// Bind a stored old URL to a unique publication, never to the latest item or a title match.
// A short /s/slug and a long /s?__biz=... URL are not treated as aliases without evidence.
export function bindPublishedArticle(input: any, url: string, retrievedAt = new Date().toISOString()): PublishedArticle | null {
  const key = articleKey(url);
  if (!key) return null;
  const inventory = publishedArticleInventory(input, retrievedAt);
  if (inventory.unresolved.some(row => row.article_keys.includes(key))) return null;
  const matches = inventory.articles.filter(article => articleKey(article.url) === key);
  return matches.length === 1 ? matches[0]! : null;
}

// Observed home-page HTML: each tooltip wrapper binds its exact label and inner value
// to one title URL in the surrounding published card. No JSON-counter aliases are inferred.
// Metrics are URL-bound, not assigned a guessed appmsg ID. The browser attaches article_id
// only after binding this URL to inventory. Card order is retained for DOM latest checks.
export function parseBackendPublishedCards(html: string, retrievedAt = new Date().toISOString()): BackendPublishedCard[] {
  retrievalTime(retrievedAt);
  const $ = load(html);
  const definitions: Record<string, SixMetricName> = {
    阅读人数: 'readers', 点赞人数: 'likes', 分享人数: 'shares', 推荐人数: 'recommendations', 留言条数: 'comments', 划线人数: 'highlights',
  };
  const cards: BackendPublishedCard[] = [];
  $('.weui-desktop-mass-appmsg__bd_container').each((_, element) => {
    const card = $(element);
    const titles = card.find('a.weui-desktop-mass-appmsg__title');
    const url = titles.first().attr('href') || '', title = titles.first().text().trim();
    // Never drop an invalid leading card and accidentally call the next card latest.
    if (titles.length !== 1 || !articleKey(url) || !title) throw new Error('Backend published card identity ambiguous or missing');
    const candidates = new Map<SixMetricName, string[]>();
    card.find('.weui-desktop-tooltip__wrp').each((_, wrapper) => {
      const tooltip = $(wrapper).find('.weui-desktop-tooltip');
      if (tooltip.length !== 1) return;
      const field = tooltip.text().trim();
      if (!Object.hasOwn(definitions, field)) return;
      const label = definitions[field]!;
      const values = $(wrapper).find('.weui-desktop-mass-media__data__inner');
      const collected = candidates.get(label) || [];
      collected.push(values.length === 1 ? values.text().trim() : '');
      candidates.set(label, collected);
    });
    const metrics: UrlBoundArticleMetric[] = [];
    for (const [field, label] of Object.entries(definitions)) {
      const values = candidates.get(label);
      if (values?.length !== 1 || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(values[0]!)) continue;
      const value = Number(values[0]!.replace(/,/g, ''));
      if (!count(value)) continue;
      metrics.push({ label, value, article_url: url, scope: 'article', unit: sixMetricUnits[label],
        source: `backend_dom:home:published_card:${field}`, retrieved_at: retrievedAt, window: 'visible_backend_snapshot' });
    }
    cards.push({ url, title, metrics });
  });
  return cards;
}

export interface SavedArticleIdentity {
  url: string; id?: string | null; title?: string | null; published_at?: string | null;
}
export interface PublicArticleSnapshot { url: string; title: string; content: string }

// Consume the final location/title/body read by the browser. No navigation, script execution,
// image extraction, publication-time inference or mutation of the saved record takes place here.
export function refreshArticleFromPublicPage(article: SavedArticleIdentity, page: PublicArticleSnapshot, retrievedAt = new Date().toISOString()) {
  retrievalTime(retrievedAt);
  const key = articleKey(article.url);
  if (!key || articleKey(page.url) !== key || !nonempty(page.title) || !nonempty(page.content)) return null;
  if (nonempty(article.title) && article.title.trim() !== page.title.trim()) return null;
  const publicUrl = new URL(page.url.replace(/&amp;/g, '&'));
  return {
    id: nonempty(article.id) ? article.id : null, title: page.title.trim(), url: article.url.replace(/&amp;/g, '&'),
    published_at: nonempty(article.published_at) && Number.isFinite(Date.parse(article.published_at)) ? article.published_at : null,
    content: page.content.trim(), metrics: [] as ArticleMetric[], retrieved_at: retrievedAt,
    source: 'public_page:' + publicUrl.origin + publicUrl.pathname,
  };
}

export function parseCsv(text: string): string[][] {
  // Only an unquoted tab in the header denotes TSV.
  let delimiter = ',', headerQuoted = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') { if (headerQuoted && text[i + 1] === '"') i++; else headerQuoted = !headerQuoted; }
    else if (!headerQuoted && (text[i] === '\r' || text[i] === '\n')) break;
    else if (!headerQuoted && text[i] === '\t') { delimiter = '\t'; break; }
  }
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false, closedQuote = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else if (quoted) { quoted = false; closedQuote = true; }
      else if (cell || closedQuote) throw new Error('CSV invalid quoting');
      else quoted = true;
    }
    else if (c === delimiter && !quoted) { row.push(cell); cell = ''; closedQuote = false; }
    else if ((c === '\r' || c === '\n') && !quoted) { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); if (row.some(Boolean)) rows.push(row); row = []; cell = ''; closedQuote = false; }
    else {
      if (closedQuote && !/\s/.test(c)) throw new Error('CSV invalid quoting');
      cell += c;
    }
  }
  if (quoted) throw new Error('CSV truncated');
  row.push(cell); if (row.some(Boolean)) rows.push(row);
  return rows;
}

export function csvMetrics(text: string, article: {id: string; url: string}, window: {start: string; end: string}, retrievedAt = new Date().toISOString()): ArticleMetric[] {
  retrievalTime(retrievedAt);
  const rows = parseCsv(text); const header = rows.shift()?.map(s => s.trim()) || [];
  const urlColumns = header.map((h, i) => ['内容url', '内容URL', '内容链接', '链接', 'url', 'link', 'content_url'].includes(h) ? i : -1).filter(i => i >= 0);
  if (urlColumns.length !== 1) return []; // Daily/account totals, ambiguous URLs and title-only exports never bind.
  const urlIndex = urlColumns[0]!;
  const key = articleKey(article.url);
  if (!key || !nonempty(article.id)) return [];
  const matches = rows.filter(row => articleKey(row[urlIndex] || '') === key);
  if (matches.length !== 1) return []; // Do not sum unique readers or average percentages across days.
  const row = matches[0]!;
  if (row.length > header.length) return []; // Unquoted thousands/extra delimiters can shift every later field.
  // New metrics require these explicit field labels; no guessed backend JSON aliases.
  // In particular, like_num means 在看 in the existing source, not 推荐人数.
  const definitions: Record<string, { names: string[]; unit: MetricUnit }> = {
    readers: { names: ['阅读人数', '阅读用户数'], unit: '人' }, reads: { names: ['阅读次数'], unit: '次' },
    likes: { names: ['点赞人数'], unit: '人' }, shares: { names: ['分享人数'], unit: '人' },
    recommendations: { names: ['推荐人数'], unit: '人' }, comments: { names: ['留言条数'], unit: '条' },
    highlights: { names: ['划线人数'], unit: '人' }, article_follows: { names: ['阅读后关注人数'], unit: '人' },
    completion_rate: { names: ['阅读完成率', '完成阅读率', '读完率'], unit: 'ratio' },
  };
  const output: ArticleMetric[] = [];
  for (const [label, { names, unit }] of Object.entries(definitions)) {
    const columns = header.map((h, i) => names.includes(h) ? i : -1).filter(i => i >= 0);
    if (columns.length !== 1) continue;
    const field = header[columns[0]!]!; const valueText = (row[columns[0]!] || '').trim();
    const percent = label === 'completion_rate' && valueText.endsWith('%');
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/.test(valueText) || (!percent && valueText.endsWith('%'))) continue;
    const value = Number(valueText.replace(/,/g, '').replace('%', '')) / (percent ? 100 : 1);
    // Unmarked values > 1 for a rate have an unknown scale and are not guessed to be percentages.
    if (label === 'completion_rate' ? !Number.isFinite(value) || value < 0 || value > 1 : !count(value)) continue;
    output.push({ label, value, article_id: article.id, scope: 'article', unit, retrieved_at: retrievedAt,
      window: { ...window, aggregation: 'exported_row' }, source: `backend_csv:appmsganalysis/report:${field}` });
  }
  return output;
}

// The legacy parsers remain sparse arrays for bridge compatibility. Use this exported view
// when a consumer needs all six keys, including explicit unknowns with provenance slots.
export function sixMetricRecord(metrics: readonly unknown[], articleId: string | null, retrievedAt = new Date().toISOString()): Record<SixMetricName, MetricReading> {
  retrievalTime(retrievedAt);
  return Object.fromEntries(Object.entries(sixMetricUnits).map(([label, unit]) => {
    const unknown: MetricReading = { status: 'unknown', value: null, unit, scope: 'article', source: null, retrieved_at: retrievedAt, window: null };
    const candidates = nonempty(articleId) ? metrics.filter((m: any) => m?.label === label && m.scope === 'article' && m.article_id === articleId) : [];
    if (candidates.length !== 1) return [label, unknown];
    const m = candidates[0] as ArticleMetric;
    if (!count(m.value) || m.unit !== unit || !nonempty(m.source) || !validWindow(m.window)
      || !nonempty(m.retrieved_at) || !Number.isFinite(Date.parse(m.retrieved_at))) return [label, unknown];
    return [label, { status: 'known', value: m.value, unit, scope: 'article', source: m.source, retrieved_at: m.retrieved_at,
      window: typeof m.window === 'string' ? m.window : { ...m.window } } satisfies MetricReading];
  })) as Record<SixMetricName, MetricReading>;
}
