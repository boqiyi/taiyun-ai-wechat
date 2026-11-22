// Consumer declarations for the two public APIs used from baoyu-md@0.1.1.
// Its published types point at all source extensions, including an undeclared optional
// @antv/infographic dependency and an invalid @ts-expect-error. This changes types only.
export interface MarkdownApi {
  parseFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string };
  renderMarkdownDocument(markdown: string, options?: {
    defaultTitle?: string; theme?: 'default' | 'grace' | 'simple' | 'modern'; keepTitle?: boolean;
    citeStatus?: boolean; countStatus?: boolean; legend?: string; isMacCodeBlock?: boolean; isShowLineNumber?: boolean;
  }): Promise<{ html: string; contentHtml: string }>;
}
