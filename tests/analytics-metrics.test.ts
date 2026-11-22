import { describe, test, expect } from 'bun:test';
import {
  articleKey, parsePublishInfo, publishedArticles, publishedArticleInventory, bindPublishedArticle, parseBackendPublishedCards, refreshArticleFromPublicPage,
  csvMetrics, parseCsv, sixMetricRecord, sixMetricUnits,
} from '../vendor/baoyu-wechat/analytics.ts';

// All values and account/article identities below are synthetic parser fixtures.
// These explicit field labels exercise the contract; they do not verify a live account or export endpoint.
const retrievedAt = '2026-11-02T03:04:05.000Z';
const later = '2026-11-02T04:00:00.000Z';
const window = { start: '2026-10-31', end: '2026-11-02' };
const url = 'https://mp.weixin.qq.com/s?__biz=synthetic&mid=1234&idx=1';
const article = { id: '1234_1', url };
const labels = ['阅读人数', '点赞人数', '分享人数', '推荐人数', '留言条数', '划线人数'];
const names = Object.keys(sixMetricUnits) as (keyof typeof sixMetricUnits)[];
const csv = (headers: string[], values: string[], rowUrl = url) =>
  ['内容URL,' + headers.join(','), rowUrl + ',' + values.join(',')].join('\n');
const parse = (text: string) => csvMetrics(text, article, window, retrievedAt);
const record = (text: string) => sixMetricRecord(parse(text), article.id, retrievedAt);
const published = (mid: number, idx: number, time: number, extra: Record<string, unknown> = {}) => ({
  publish_info: JSON.stringify({ sent_info: { time }, appmsg_info: [{
    appmsgid: mid, itemidx: idx, title: `模拟文章 ${mid}/${idx}`,
    content_url: `https://mp.weixin.qq.com/s?__biz=synthetic&mid=${mid}&idx=${idx}`,
    read_num: 123, old_like_num: 6, like_num: 45, ...extra,
  }] }),
});

// Minimized from the observed home card classes/nesting; all identities/counts are fictional.
const tooltip = (label: string, value: string) => `<div class="weui-desktop-tooltip__wrp">
  <div class="weui-desktop-mass-media__data"><span class="weui-desktop-mass-media__data__inner"><span class="weui-desktop-link">${value}</span></span></div>
  <span class="weui-desktop-tooltip" style="display:none"><span>${label}</span></span></div>`;
const card = (cardUrl: string, title: string, stats: string) => `<div class="weui-desktop-mass-appmsg__bd_container">
  <a class="weui-desktop-mass-appmsg__title" href="${cardUrl.replace(/&/g, '&amp;')}">${title}</a>${stats}</div>`;

describe('observed home published-card HTML', () => {
  test('six exact tooltip labels bind independent counts to each card URL in DOM order', () => {
    const other = url.replace('idx=1', 'idx=2');
    const html = card(other, '模拟第二篇', labels.map((label, i) => tooltip(label, String(20 + i))).join(''))
      + card(url, '模拟第一篇', labels.map((label, i) => tooltip(label, String(i))).join(''));
    const cards = parseBackendPublishedCards(html, retrievedAt);
    expect(cards.map(c => [c.url, c.title])).toEqual([[other, '模拟第二篇'], [url, '模拟第一篇']]);
    expect(cards[0]!.metrics.map(m => m.value)).toEqual([20, 21, 22, 23, 24, 25]);
    expect(cards[1]!.metrics.map(m => m.label)).toEqual(names);
    for (const [i, m] of cards[1]!.metrics.entries()) {
      expect(m).toEqual({ label: names[i], value: i, article_url: url, scope: 'article', unit: i === 4 ? '条' : '人',
        source: `backend_dom:home:published_card:${labels[i]}`, retrieved_at: retrievedAt, window: 'visible_backend_snapshot' });
      expect(m).not.toHaveProperty('article_id');
    }
  });

  test('nested comment/underline values and an escaped title URL parse without following action links', () => {
    const stats = `<div class="weui-desktop-tooltip__wrp"><span class="appmsg-comment"><span class="js_comment_info weui-desktop-mass-media__data__inner"><span class="weui-desktop-link">3</span></span></span><span class="weui-desktop-tooltip">留言条数</span></div>
      <div class="weui-desktop-tooltip__wrp"><a class="appmsg-underline" href="/cgi-bin/mpunderline?action=underline&amp;send_time=999"><span class="weui-desktop-mass-media__data__inner"><span class="weui-desktop-link">4</span></span></a><span class="weui-desktop-tooltip">划线人数</span></div>`;
    const parsed = parseBackendPublishedCards(card(url, '模拟 &amp; 旧文', stats), retrievedAt)[0]!;
    expect(parsed.url).toBe(url);
    expect(parsed.title).toBe('模拟 & 旧文');
    expect(parsed.metrics.map(m => [m.label, m.value])).toEqual([['comments', 3], ['highlights', 4]]);
  });

  test('counts use exact labels; unknown, duplicate and rounded values remain absent', () => {
    const stats = tooltip('阅读次数', '999') + tooltip('在看人数', '888') + tooltip('分享次数', '777')
      + tooltip('分享人数', '1') + tooltip('分享人数', '1') + tooltip('阅读人数', '10万+')
      + tooltip('推荐人数', '0') + tooltip('点赞人数', '1.5') + tooltip('留言条数', '-') + tooltip('划线人数', '1,234');
    const metrics = parseBackendPublishedCards(card(url, '模拟旧文', stats), retrievedAt)[0]!.metrics;
    expect(metrics.map(m => [m.label, m.value])).toEqual([['recommendations', 0], ['highlights', 1234]]);
    const six = sixMetricRecord(metrics.map(m => ({ ...m, article_id: article.id })), article.id, retrievedAt);
    expect(six.shares).toMatchObject({ status: 'unknown', value: null });
    expect(six.recommendations).toMatchObject({ status: 'known', value: 0 });
  });

  test('a wrapper with ambiguous value nodes and generic invented data attributes supply no metrics', () => {
    const stats = `<div class="weui-desktop-tooltip__wrp"><span class="weui-desktop-tooltip">分享人数</span>
      <span class="weui-desktop-mass-media__data__inner">5</span><span class="weui-desktop-mass-media__data__inner">6</span></div>
      <span data-metric="likes" data-value="999">点赞人数 999</span>`;
    expect(parseBackendPublishedCards(card(url, '模拟旧文', stats), retrievedAt)[0]!.metrics).toEqual([]);
    expect(parseBackendPublishedCards('<div>账号汇总：阅读人数999</div>', retrievedAt)).toEqual([]);
  });

  test('missing/ambiguous first-card identity is an error rather than silently promoting the next card', () => {
    const good = card(url, '模拟旧文', tooltip('阅读人数', '1'));
    const broken = card('https://example.invalid/s/slug', '坏链接', '');
    expect(() => parseBackendPublishedCards(broken + good, retrievedAt)).toThrow('card identity');
    expect(() => parseBackendPublishedCards(card(url, '', ''), retrievedAt)).toThrow('card identity');
    expect(() => parseBackendPublishedCards(card(url, '歧义卡片', '<a class="weui-desktop-mass-appmsg__title" href="' + url + '">另一篇</a>'), retrievedAt)).toThrow('card identity');
  });
});

describe('explicit six-metric CSV evidence', () => {
  test('six exact field labels retain independent values, units, provenance and request window', () => {
    const text = csv([...labels, '阅读次数', '阅读后关注人数', '阅读完成率', '推荐阅读', '新增关注人数'],
      ['100', '6', '5', '4', '3', '2', '180', '1', '65%', '999', '888']);
    const metrics = parse(text);
    const six = sixMetricRecord(metrics, article.id, later);
    expect(Object.keys(six)).toEqual(names);
    for (const [i, name] of names.entries()) {
      expect(six[name]).toEqual({
        status: 'known', value: [100, 6, 5, 4, 3, 2][i], unit: name === 'comments' ? '条' : '人', scope: 'article',
        source: `backend_csv:appmsganalysis/report:${labels[i]}`, retrieved_at: retrievedAt,
        window: { ...window, aggregation: 'exported_row' },
      });
    }
    expect(metrics.find(m => m.label === 'reads')).toMatchObject({ value: 180, unit: '次' });
    expect(metrics.find(m => m.label === 'article_follows')).toMatchObject({ value: 1, unit: '人' });
    expect(metrics.find(m => m.label === 'completion_rate')).toMatchObject({ value: 0.65, unit: 'ratio' });
    expect(metrics.some(m => ['impressions', 'account_follows'].includes(m.label))).toBe(false);
  });

  test('only explicit zero is known; absent fields have null values and all provenance slots', () => {
    const six = record(csv(['阅读人数', '留言条数'], ['0', '0']));
    expect(six.readers).toMatchObject({ status: 'known', value: 0, unit: '人' });
    expect(six.comments).toMatchObject({ status: 'known', value: 0, unit: '条' });
    for (const name of ['likes', 'shares', 'recommendations', 'highlights'] as const) {
      expect(six[name]).toEqual({ status: 'unknown', value: null, unit: '人', scope: 'article',
        source: null, retrieved_at: retrievedAt, window: null });
    }
  });

  test('times, ambiguous labels, 在看 and guessed JSON field names never become people metrics', () => {
    const six = record(csv(['阅读次数', '点赞次数', '分享次数', '推荐次数', '留言人数', '划线次数',
      '在看人数', '推荐阅读', '分享', 'like_num', 'share_num', 'recommend_num', 'comment_num', 'highlight_num'],
    ['800', '70', '60', '50', '40', '30', '20', '10', '9', '8', '7', '6', '5', '4']));
    expect(Object.values(six).every(m => m.status === 'unknown' && m.value === null)).toBe(true);
    expect(parse(csv(['阅读次数', '分享次数'], ['800', '60'])).map(m => m.label)).toEqual(['reads']);
  });

  test.each(['', '-', 'unknown', '1万+', '10+', '-1', '1.5', 'NaN', 'Infinity', '12%', '"1,2"', '9007199254740992'])(
    'invalid/rounded count %j remains unknown', value => {
      expect(record(csv(['分享人数'], [value])).shares).toMatchObject({ status: 'unknown', value: null });
    });

  test('quoted thousands, BOM, CRLF and TSV preserve exact counts', () => {
    expect(record('\uFEFF' + csv(['分享人数'], ['"1,234"']).replace(/\n/g, '\r\n')).shares.value).toBe(1234);
    expect(record(`内容URL\t留言条数\t划线人数\n${url}\t12\t13`).comments.value).toBe(12);
    expect(record(`内容URL\t留言条数\t划线人数\n${url}\t12\t13`).highlights.value).toBe(13);
    expect(parseCsv('"标题\t备注",内容URL,分享人数\n模拟标题,' + url + ',9')).toEqual([
      ['标题\t备注', '内容URL', '分享人数'], ['模拟标题', url, '9'],
    ]);
  });

  test('duplicate columns and legacy reader aliases are ambiguous independently of other metrics', () => {
    const six = record(csv(['阅读人数', '阅读用户数', '分享人数', '分享人数', '推荐人数'], ['11', '11', '2', '2', '3']));
    expect(six.readers.value).toBeNull();
    expect(six.shares.value).toBeNull();
    expect(six.recommendations.value).toBe(3);
    expect(record(csv(['阅读用户数'], ['7'])).readers.value).toBe(7);
  });

  test('short rows skip absent cells while truly truncated quoted CSV fails', () => {
    const six = record(`内容URL,分享人数,划线人数\n${url},5`);
    expect(six.shares.value).toBe(5);
    expect(six.highlights.value).toBeNull();
    expect(() => parse(`内容URL,分享人数\n${url},"5`)).toThrow('CSV truncated');
  });

  test('extra delimiters cannot silently shift counts into a different metric', () => {
    expect(parse(`内容URL,分享人数,推荐人数\n${url},1,234,5`)).toEqual([]);
  });

  test('invalid quote boundaries cannot concatenate digits into a fabricated count', () => {
    expect(() => parse(csv(['分享人数'], ['1"2"3']))).toThrow('CSV invalid quoting');
    expect(() => parse(csv(['分享人数'], ['"12"3']))).toThrow('CSV invalid quoting');
    expect(parseCsv('a,b\n"多行\n正文","say ""hi"""')).toEqual([['a', 'b'], ['多行\n正文', 'say "hi"']]);
  });

  test('binding never accepts invalid URLs, an empty ID, title totals or ambiguous URL columns', () => {
    expect(csvMetrics('内容URL,分享人数\ninvalid,99', { id: article.id, url: 'invalid' }, window)).toEqual([]);
    expect(csvMetrics(csv(['分享人数'], ['9']), { id: '', url }, window)).toEqual([]);
    expect(parse('标题,分享人数\n模拟文章,99')).toEqual([]);
    expect(parse(`内容URL,链接,分享人数\n${url},${url},9`)).toEqual([]);
  });

  test('another article index is distinct and multiple daily rows are never summed', () => {
    const text = csv(['分享人数'], ['9']);
    expect(parse(text.replace('idx=1', 'idx=2'))).toEqual([]);
    expect(parse(text + `\n${url},10`)).toEqual([]);
    expect(parse(text + `\n${url.replace('idx=1', 'idx=2')},999`).find(m => m.label === 'shares')?.value).toBe(9);
  });

  test('old completion-rate scales and article follow attribution remain conservative', () => {
    expect(parse(csv(['完成阅读率', '阅读后关注人数', '新增关注人数'], ['0.75', '3', '999']))
      .map(m => [m.label, m.value])).toEqual([['article_follows', 3], ['completion_rate', 0.75]]);
    expect(parse(csv(['读完率'], ['75']))).toEqual([]);
    expect(parse(csv(['阅读完成率'], ['101%']))).toEqual([]);
  });
});

describe('six-metric view rejects uncertain provenance', () => {
  const good = () => parse(csv(['分享人数'], ['9']))[0]!;

  test.each([
    { unit: '次' }, { scope: 'account' }, { article_id: 'different' }, { value: null }, { value: 1.5 },
    { source: '' }, { retrieved_at: '' }, { retrieved_at: 'invalid' }, { window: null }, { window: {} },
    { window: { start: '', end: 'retrieval' } },
  ])('invalid provenance %j remains unknown', change => {
    expect(sixMetricRecord([{ ...good(), ...change }], article.id, retrievedAt).shares.value).toBeNull();
  });

  test('duplicate evidence stays unknown; another article cannot contaminate a single matching record', () => {
    expect(sixMetricRecord([good(), good()], article.id, retrievedAt).shares.value).toBeNull();
    expect(sixMetricRecord([null, good(), { ...good(), article_id: 'different' }], article.id, retrievedAt).shares.value).toBe(9);
    expect(sixMetricRecord([good()], null, retrievedAt).shares.value).toBeNull();
  });

  test('normalization does not mutate observations or expose their window object for mutation', () => {
    const m = good();
    const before = JSON.stringify(m);
    const six = sixMetricRecord([m], article.id, later);
    expect(six.shares.window).not.toBe(m.window);
    (six.shares.window as { start: string }).start = 'changed';
    expect(JSON.stringify(m)).toBe(before);
    expect(() => sixMetricRecord([], article.id, 'invalid')).toThrow('Invalid retrieval time');
  });
});

describe('stored old-article identity and read-only refresh', () => {
  const raw = { publish_list: [published(1234, 1, 1793433600), published(9999, 1, 1793606400)] };

  test('legacy published metrics remain readers/read_num and likes/old_like_num, with metadata', () => {
    const a = publishedArticles({ publish_list: [published(1234, 1, 1793433600, {
      shares: 999, share_num: 999, recommend_num: 999, comment_num: 999, highlight_num: 999,
    })] }, retrievedAt)[0]!;
    expect(a.metrics.map(m => [m.label, m.value])).toEqual([['readers', 123], ['likes', 6]]);
    expect(a.metrics[0]).toMatchObject({ unit: '人', retrieved_at: retrievedAt,
      source: 'backend:appmsgpublish/appmsg_info.read_num',
      window: { start: a.published_at, end: 'retrieval', aggregation: 'backend_snapshot' } });
    expect(sixMetricRecord(a.metrics, a.id, retrievedAt).recommendations.value).toBeNull();
  });

  test('one entity-encoded JSON layer preserves title text and sent_info.time', () => {
    const data = JSON.parse(published(1234, 1, 1793433600).publish_info);
    data.appmsg_info[0].title = '模拟 "引号" <标记> & literal &quot;';
    const plain = JSON.stringify(data);
    const encoded = plain.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    expect(parsePublishInfo(plain)).toEqual(data);
    expect(parsePublishInfo(encoded)).toEqual(data);
    const parsed = publishedArticles({ publish_list: [{ publish_info: encoded }] }, retrievedAt)[0]!;
    expect(parsed.title).toBe(data.appmsg_info[0].title);
    expect(parsed.published_at).toBe(new Date(data.sent_info.time * 1000).toISOString());
    expect(parsePublishInfo(encoded.replace(/&quot;/g, '&#34;'))).toEqual(data);
    expect(parsePublishInfo(encoded.replace(/&quot;/g, '&#x22;'))).toEqual(data);
  });

  test('mixed real-response shape reports untimed rows without substituting creation/update times', () => {
    // Shape observed in the authorized response; article IDs, values and title remain synthetic.
    const noSentTime = JSON.parse(published(4321, 1, 1793433600).publish_info);
    noSentTime.type = 10002;
    delete noSentTime.sent_info;
    noSentTime.publish_info = { create_time: 1793433600, update_time: 1793433700 };
    noSentTime.sent_result = { update_time: 1793433800 };
    const mixed = { publish_list: [raw.publish_list[0], { publish_info: JSON.stringify(noSentTime).replace(/"/g, '&quot;') }] };
    const inventory = publishedArticleInventory(mixed, retrievedAt);
    expect(inventory.articles.map(a => a.id)).toEqual(['1234_1']);
    expect(inventory.unresolved).toEqual([{ row_index: 1, reason: 'publication_time_missing',
      article_keys: [articleKey(noSentTime.appmsg_info[0].content_url)] }]);
    expect(() => publishedArticles(mixed, retrievedAt)).toThrow('Explicit publication identity/time missing');
    expect(bindPublishedArticle(mixed, url, retrievedAt)?.id).toBe('1234_1');
    expect(bindPublishedArticle(mixed, noSentTime.appmsg_info[0].content_url, retrievedAt)).toBeNull();
    noSentTime.appmsg_info[0].content_url = url;
    mixed.publish_list[1] = { publish_info: JSON.stringify(noSentTime) };
    expect(bindPublishedArticle(mixed, url, retrievedAt)).toBeNull();
  });

  test('stored URL binds the older item including idx, independent of list order and tracking', () => {
    const before = JSON.stringify(raw);
    const bound = bindPublishedArticle(raw, url.replace(/&/g, '&amp;') + '&amp;scene=1#wechat_redirect', retrievedAt);
    expect(publishedArticles(raw, retrievedAt)[0]!.id).toBe('9999_1');
    expect(bound).toMatchObject({ id: '1234_1', url });
    expect(bindPublishedArticle(raw, url.replace('idx=1', 'idx=2'), retrievedAt)).toBeNull();
    expect(JSON.stringify(raw)).toBe(before);
  });

  test('duplicate identities, title-only matches and unverified short/long aliases do not bind', () => {
    expect(bindPublishedArticle({ publish_list: [raw.publish_list[0], raw.publish_list[0]] }, url, retrievedAt)).toBeNull();
    expect(bindPublishedArticle(raw, '模拟文章 1234/1', retrievedAt)).toBeNull();
    expect(bindPublishedArticle(raw, 'https://mp.weixin.qq.com/s/synthetic-slug', retrievedAt)).toBeNull();
    expect(() => bindPublishedArticle({ publish_list: [{ publish_info: {} }] }, url, retrievedAt)).toThrow();
  });

  test('public-only URL can refresh a readable body with unknown backend ID/publication time', () => {
    const saved = { url: 'https://mp.weixin.qq.com/s/synthetic-slug' };
    const page = { url: saved.url + '?scene=1', title: ' 模拟旧文 ', content: ' 完整旧文正文 ' };
    const before = JSON.stringify([saved, page]);
    const refreshed = refreshArticleFromPublicPage(saved, page, retrievedAt);
    expect(refreshed).toEqual({ id: null, url: saved.url, title: '模拟旧文', content: '完整旧文正文',
      published_at: null, metrics: [], retrieved_at: retrievedAt, source: 'public_page:' + saved.url });
    expect(JSON.stringify([saved, page])).toBe(before);
    expect(refreshed).not.toHaveProperty('latest_confirmed');
  });

  test('bound publication retains identity/time but drops stale metrics on public body refresh', () => {
    const saved = bindPublishedArticle(raw, url, retrievedAt)!;
    const refreshed = refreshArticleFromPublicPage(saved, { url: url + '&scene=1', title: saved.title, content: '新采集的正文' }, later)!;
    expect(refreshed).toMatchObject({ id: saved.id, published_at: saved.published_at, content: '新采集的正文', retrieved_at: later });
    expect(refreshed.metrics).toEqual([]);
    expect(saved.metrics).toHaveLength(2);
  });

  test('public snapshots need matching final URL, readable title/body and any known title', () => {
    const saved = { ...article, title: '模拟旧文', published_at: 'unknown' };
    const page = { url, title: saved.title, content: '完整正文' };
    expect(refreshArticleFromPublicPage(saved, page, retrievedAt)?.published_at).toBeNull();
    for (const change of [{ url: url.replace('idx=1', 'idx=2') }, { url: 'https://example.invalid/s' },
      { title: '别篇文章' }, { title: ' ' }, { content: '' }]) {
      expect(refreshArticleFromPublicPage(saved, { ...page, ...change }, retrievedAt)).toBeNull();
    }
  });

  test.each([
    'http://mp.weixin.qq.com/s/slug', 'https://mp.weixin.qq.com.evil.invalid/s/slug',
    'https://user:pass@mp.weixin.qq.com/s/slug', 'https://mp.weixin.qq.com:444/s/slug',
    'https://mp.weixin.qq.com/s/', 'https://mp.weixin.qq.com/cgi-bin/appmsg?__biz=synthetic&mid=1234&idx=1',
    url + '&idx=2',
  ])('non-public or ambiguous URL %s cannot be used for read-only article identity', invalid => {
    expect(articleKey(invalid)).toBeNull();
    expect(refreshArticleFromPublicPage({ url: invalid }, { url: invalid, title: 't', content: 'body' }, retrievedAt)).toBeNull();
  });
});
