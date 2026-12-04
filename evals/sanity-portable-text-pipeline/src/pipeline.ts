import type { ArticleBlock, MarkdownConversionResult, PortableTextInputBlock } from './types.ts';

export function convertHtmlToPortableText(_html: string): ArticleBlock[] {
  throw new Error('Not implemented');
}

export function convertMarkdownToPortableText(_markdown: string): MarkdownConversionResult {
  throw new Error('Not implemented');
}

export function renderPortableTextToHtml(_blocks: ReadonlyArray<PortableTextInputBlock>): string {
  throw new Error('Not implemented');
}
