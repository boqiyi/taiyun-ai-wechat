import fs from 'node:fs';
import { createHash } from 'node:crypto';

export type ArticleTheme = 'warm' | 'cool';

/** Sizes and distances are numbers in px; lineHeight is unitless. No arbitrary CSS. */
export interface TextStyle {
  color?: string;
  fontSize?: number;
  lineHeight?: number;
  letterSpacing?: number;
}
export interface HeadingStyle extends TextStyle { marginTop?: number; marginBottom?: number }
export interface ArticleLayout {
  version: 1;
  body?: TextStyle & { backgroundColor?: string; paddingInline?: number };
  paragraph?: TextStyle & { marginBottom?: number };
  heading?: HeadingStyle;
  h1?: HeadingStyle; h2?: HeadingStyle; h3?: HeadingStyle;
  h4?: HeadingStyle; h5?: HeadingStyle; h6?: HeadingStyle;
  link?: { color?: string };
  strong?: TextStyle & { backgroundColor?: string; fontWeight?: 600 | 700 | 800 | 900 };
  blockquote?: TextStyle & {
    backgroundColor?: string; borderColor?: string; borderWidth?: number;
    borderRadius?: number; padding?: number; marginTop?: number; marginBottom?: number;
  };
}

type Group = Exclude<keyof ArticleLayout, 'version'>;
type Validator = (value: unknown, field: string) => string | number;
const invalid = (field: string): never => { throw new Error(`Invalid layout: ${field}`); };
const range = (min: number, max: number): Validator => (v, field) =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? (Object.is(v, -0) ? 0 : v) : invalid(field);
const color: Validator = (v, field) => {
  if (typeof v !== 'string' || !/^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(v)) return invalid(field);
  const hex = v.slice(1).toLowerCase();
  return '#' + (hex.length === 3 ? [...hex].map(c => c + c).join('') : hex);
};
const background: Validator = (v, field) => v === 'transparent' ? v : color(v, field);
const text = { color, fontSize: range(14, 22), lineHeight: range(1.2, 2.5), letterSpacing: range(0, 2) };
const heading = { ...text, fontSize: range(14, 36), marginTop: range(0, 64), marginBottom: range(0, 64) };
const rules: Record<Group, Record<string, Validator>> = {
  body: { ...text, backgroundColor: background, paddingInline: range(0, 24) },
  paragraph: { ...text, marginBottom: range(0, 64) },
  heading, h1: heading, h2: heading, h3: heading, h4: heading, h5: heading, h6: heading,
  link: { color },
  strong: { ...text, backgroundColor: background, fontSize: range(14, 28),
    fontWeight: (v, field) => typeof v === 'number' && [600, 700, 800, 900].includes(v) ? v : invalid(field) },
  blockquote: { ...text, backgroundColor: background, borderColor: color, borderWidth: range(0, 6),
    borderRadius: range(0, 20), padding: range(0, 24), marginTop: range(0, 64), marginBottom: range(0, 64) },
};

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(field);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return invalid(field);
  return value as Record<string, unknown>;
}
const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/** Reject unknown keys and unsafe values; normalize key order, colors and empty groups. */
export function parseLayout(input: unknown): ArticleLayout {
  const source = object(input, 'root');
  if (own(source, 'version') && source.version !== 1) invalid('version (expected 1)');
  const result: Record<string, unknown> = { version: 1 };
  for (const group of Object.keys(source).sort()) {
    if (group === 'version') continue;
    if (!own(rules, group)) invalid(group);
    const values = object(source[group], group), validated: Record<string, string | number> = {};
    for (const key of Object.keys(values).sort()) {
      if (!own(rules[group as Group], key)) invalid(`${group}.${key}`);
      validated[key] = rules[group as Group][key](values[key], `${group}.${key}`);
    }
    if (Object.keys(validated).length) result[group] = validated;
  }
  return result as unknown as ArticleLayout;
}

/** JSON sidecar is intentionally independent of Markdown and its source file path. */
export function loadLayout(layoutPath?: string): ArticleLayout {
  if (layoutPath === undefined) return { version: 1 };
  if (!layoutPath.trim()) return invalid('file path');
  const info = fs.statSync(layoutPath);
  if (!info.isFile()) return invalid('expected a JSON file');
  if (info.size > 64 * 1024) return invalid('file exceeds 64 KiB');
  const file = fs.readFileSync(layoutPath);
  if (file.length > 64 * 1024) return invalid('file exceeds 64 KiB');
  try { return parseLayout(JSON.parse(file.toString('utf8').replace(/^\uFEFF/, ''))); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('Invalid layout: malformed JSON', { cause: error });
    throw error;
  }
}

/** Legacy operations without layout metadata may match only this default layout. */
export function isDefaultLayout(layout?: ArticleLayout | null): boolean {
  return layout == null || Object.keys(parseLayout(layout)).length === 1;
}

const heads = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(h => `#nice ${h}`).join(',');
const quotes = ['blockquote', '.multiquote-1', '.multiquote-2', '.multiquote-3'].map(q => `#nice ${q}`);
const quoteText = quotes.flatMap(q => ['p', 'ul', 'ol', 'li section', 'li p'].map(t => `${q} ${t}`)).join(',');
const bodyText = '#nice,#nice p,#nice ul,#nice ol,#nice li section,#nice li p';
const paragraphs = '#nice p,#nice li section,#nice li p';
const quoteParagraphs = quotes.flatMap(q => ['p', 'li section', 'li p'].map(t => `${q} ${t}`)).join(',');
const cssNames: Record<string, string> = {
  color: 'color', backgroundColor: 'background-color', fontSize: 'font-size', lineHeight: 'line-height',
  letterSpacing: 'letter-spacing', paddingInline: 'padding-inline', marginTop: 'margin-top', marginBottom: 'margin-bottom',
  fontWeight: 'font-weight', borderColor: 'border-left-color', borderWidth: 'border-left-width',
  borderRadius: 'border-radius', padding: 'padding',
};
const unitless = new Set(['color', 'backgroundColor', 'borderColor', 'fontWeight', 'lineHeight']);
function rule(selector: string, values: object): string {
  const declarations = Object.entries(values).map(([key, value]) => `${cssNames[key]}:${value}${unitless.has(key) ? '' : 'px'}`).join(';');
  return declarations ? `${selector}{${declarations}}\n` : '';
}
function overrides(layout: ArticleLayout): string {
  if (Object.keys(layout).length === 1) return '';
  // A narrow screen and long copyable prompts must remain usable without clipping text.
  let css = `${['#nice', ...quotes].join(',')}{box-sizing:border-box;max-width:100%;min-width:0;overflow-wrap:anywhere}\n`;
  css += `${paragraphs}{overflow-wrap:anywhere}\n`;
  if (layout.body) {
    const { paddingInline, backgroundColor, ...inherited } = layout.body;
    css += rule(bodyText + ',' + quoteText, inherited);
    if (paddingInline !== undefined) css += `#nice{padding-left:${paddingInline}px;padding-right:${paddingInline}px}\n`;
    if (backgroundColor !== undefined) css += rule('#nice', { backgroundColor });
  }
  if (layout.paragraph) css += rule(paragraphs + ',' + quoteParagraphs, layout.paragraph);
  if (layout.heading) css += rule(heads, layout.heading);
  for (const h of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const) if (layout[h]) css += rule(`#nice ${h}`, layout[h]);
  if (layout.link) css += rule('#nice a', layout.link);
  if (layout.strong) css += rule('#nice strong', layout.strong);
  if (layout.blockquote) {
    const { color, fontSize, lineHeight, letterSpacing, ...box } = layout.blockquote;
    const inherited = Object.fromEntries(Object.entries({ color, fontSize, lineHeight, letterSpacing }).filter(([, v]) => v !== undefined));
    css += rule(quotes.join(','), box);
    css += rule(quotes.join(',') + ',' + quoteText, inherited);
  }
  return css;
}

/** Digest includes the actual base CSS and renderer style version, never paths/timestamps. */
export function compileLayout(theme: ArticleTheme, themeCss: string, input: ArticleLayout) {
  if (theme !== 'warm' && theme !== 'cool') throw new Error('Unknown article theme');
  const layout = parseLayout(input);
  const css = themeCss + overrides(layout);
  const styleDigest = createHash('sha256').update(JSON.stringify({ rendererStyleVersion: 1, theme, css, layout })).digest('hex');
  return { layout, css, styleDigest };
}
