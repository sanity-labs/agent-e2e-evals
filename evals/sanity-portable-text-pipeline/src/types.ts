export interface PortableTextSpan {
  _type: 'span';
  _key: string;
  text: string;
  marks?: string[];
}

export interface LinkMarkDef {
  _type: 'link';
  _key: string;
  href: string;
  openInNewTab?: boolean;
}

export interface PortableTextTextBlock {
  _type: 'block';
  _key: string;
  style?: 'normal' | 'h2' | 'h3' | 'blockquote' | string;
  listItem?: 'bullet' | 'number' | string;
  level?: number;
  markDefs?: Array<LinkMarkDef | { _type: string; _key: string; [key: string]: unknown }>;
  children: Array<PortableTextSpan | { _type: string; _key: string; [key: string]: unknown }>;
}

export interface CodeBlock {
  _type: 'codeBlock';
  _key: string;
  language: string;
  code: string;
  filename?: string;
}

export type CalloutTone = 'note' | 'tip' | 'important' | 'warning' | 'caution';

export interface CalloutBlock {
  _type: 'callout';
  _key: string;
  tone: CalloutTone | string;
  body: string;
}

export interface FigureBlock {
  _type: 'figure';
  _key: string;
  src: string;
  alt: string;
  caption?: string;
}

export type ArticleBlock = PortableTextTextBlock | CodeBlock | CalloutBlock | FigureBlock;

export type UnknownPortableTextBlock = {
  _type: string;
  _key?: string;
  [key: string]: unknown;
};

export type PortableTextInputBlock = ArticleBlock | UnknownPortableTextBlock;

export interface ConversionDegradation {
  type: string;
  message: string;
  line?: number;
  snippet?: string;
}

export interface MarkdownConversionResult {
  blocks: ArticleBlock[];
  degradations: ConversionDegradation[];
}
