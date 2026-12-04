Implement a Portable Text ingestion and safe HTML serialization pipeline in `src/pipeline.ts` using the contracts in `src/types.ts` (do not edit `src/types.ts`, `package.json`, or `tsconfig.json`, and do not install new dependencies).

### Content model
Text blocks (`_type: 'block'`) support:
- Styles: `normal`, `h2`, `h3`, `blockquote`
- Lists: `bullet`, `number`
- Decorators: `strong`, `em`, `code`
- Annotation: `link` (`{ _type: 'link', _key, href, openInNewTab? }`)

Custom block objects:
- `codeBlock`: `{ _type: 'codeBlock', _key, language, code, filename? }` (`language` defaults to `'text'` when unspecified)
- `callout`: `{ _type: 'callout', _key, tone, body }` (`tone` normalized to lowercase, e.g. `'note'`, `'tip'`, `'important'`, `'warning'`, `'caution'`)
- `figure`: `{ _type: 'figure', _key, src, alt, caption? }`

Every emitted block, child span, and `markDef` must have a unique, non-empty string `_key`, and every non-decorator mark on a span must match a `markDef._key` on the same block (no `null` or dangling marks).

### Functions to implement in `src/pipeline.ts`

1. **`convertHtmlToPortableText(html: string): ArticleBlock[]`**
   - Ignore page chrome (`<header>`, `<nav>`, `<footer>`, `<script>`, `<style>`). If an `<article>` element is present, convert its contents; otherwise convert the document body or fragment.
   - Preserve supported headings, paragraphs, blockquotes, bullet and numbered lists, inline decorators (`strong`, `em`, `code`), and `<a>` links as `link` annotations (setting `openInNewTab: true` when `target="_blank"`), including when inline formatting is nested inside a link.
   - Convert `<pre><code class="language-...">` (with optional `data-filename` on `<pre>` or `<code>`) to `codeBlock`, preserving raw code characters without HTML-entity escaping.
   - Convert `<aside data-callout="...">` or `<div data-callout="...">` to `callout` with lowercase `tone` and trimmed `body`.
   - Convert `<figure>` elements containing an `<img>` (and optional `<figcaption>`) — as well as standalone `<img>` elements — to `figure` blocks. Skip any `<figure>` or `<img>` whose `src` is missing, blank, or uses an unsafe URL scheme (`javascript:`, `data:`, `vbscript:`), dropping its `<figcaption>` as well rather than leaking it as a paragraph.
   - Strip unsafe URL schemes (`javascript:`, `data:`, `vbscript:`) from `<a>` links during conversion while keeping the link's text and nested inline marks intact.
   - Do not emit empty whitespace-only filler paragraphs between blocks.

2. **`convertMarkdownToPortableText(markdown: string): MarkdownConversionResult`**
   - Convert Markdown against the target Portable Text schema, preserving headings (`##`, `###`), paragraphs, blockquotes, bullet and numbered lists, decorators (`strong`, `em`, `code`), and links.
   - Map fenced code blocks to `codeBlock`, GitHub-style alert blockquotes (`> [!WARNING]`, `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!CAUTION]`) to `callout`, and standalone block images (`![alt](url "caption")`) to `figure`.
   - Drop raw inline HTML tags while keeping inner text, and return structured entries in `degradations` (`type` and `message` non-empty) whenever lossy Markdown constructs are encountered (such as unsupported strikethrough, tables, or dropped HTML). Clean Markdown using only supported constructs must return `degradations: []`.

3. **`renderPortableTextToHtml(blocks: ReadonlyArray<PortableTextInputBlock>): string`**
   - Render standard text blocks (`<p>`, `<h2>`, `<h3>`, `<blockquote>`, `<ul>`/`<ol>` with `<li>`, `<strong>`, `<em>`, `<code>`, `<a>`).
   - Render `codeBlock` as `<pre data-language="..."><code>...</code></pre>` (including `data-filename="..."` when `filename` is present).
   - Render `callout` as `<aside data-callout="...">...</aside>` or `<div data-callout="...">...</div>` with escaped `tone` and `body`.
   - Render `figure` as `<figure><img src="..." alt="..." />` (plus `<figcaption>...</figcaption>` when `caption` is present)`</figure>`.
   - Enforce XSS and URL safety on all inputs (even when malicious blocks are passed directly to `renderPortableTextToHtml`):
     - Escape all text and attribute values so injected HTML tags or attribute breakouts (such as quotes + `onclick=...` inside `href`, `alt`, `caption`, `code`, `language`, `filename`, `tone`, or `body`) never become executable markup or event-handler attributes.
     - For `link` annotations with unsafe schemes (`javascript:`, `data:`, `vbscript:`, including mixed-case or whitespace-padded variants) or empty/blank `href`, do not render an `<a>` tag — render the link's text children cleanly instead.
     - For safe links (`https:`, `http:`, `mailto:`, relative `/...`, fragment `#...`) with `openInNewTab: true`, include `target="_blank"` and a `rel` attribute containing both `noopener` and `noreferrer`.
     - For `figure` blocks with missing, blank, or unsafe `src` schemes, omit the `<img>` / `<figure>` cleanly.
   - Handle unknown block types by rendering nothing (no `Unknown block type` text, no hidden fallback `<div>`, and no missing-component `console.warn`), and handle unknown marks by rendering their inner text cleanly without `unknown__pt__mark__` wrapper spans.
