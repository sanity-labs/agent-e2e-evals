Wire Sanity Live Content API and Visual Editing (Presentation tool) into this Next.js App Router project (`next-sanity` 13 / Next.js 16 / Sanity 6).

The starter already defines the `post` document schema (`title`, `slug`, `summary`, `alignment`: `'left' | 'center' | 'right'`), a basic `src/sanity/lib/client.ts`, and `sanity.config.ts`. Environment variables in `.env.example` are `NEXT_PUBLIC_SANITY_PROJECT_ID`, `NEXT_PUBLIC_SANITY_DATASET`, `NEXT_PUBLIC_SANITY_STUDIO_URL`, and server-only `SANITY_API_READ_TOKEN`.

Requirements:

1. **Sanity client & Live Content (`src/sanity/lib/client.ts`, `src/sanity/lib/live.ts`)**:
   - Configure `client` in `src/sanity/lib/client.ts` with `apiVersion` `2025-02-19` (or later), `useCdn: true`, and `stega: { studioUrl: process.env.NEXT_PUBLIC_SANITY_STUDIO_URL }` (defaulting to `'http://localhost:3333'` when unset). Keep the shared `client` unauthenticated (do not pass `SANITY_API_READ_TOKEN` to the shared client) so published requests go to the CDN without an `Authorization` header.
   - Export `sanityFetch` and `SanityLive` from `src/sanity/lib/live.ts` using `defineLive` from `next-sanity/live`, passing `serverToken: process.env.SANITY_API_READ_TOKEN`. Never expose `SANITY_API_READ_TOKEN` in client JS bundles or public (non-Draft-Mode) HTML.

2. **Root layout (`src/app/layout.tsx`)**:
   - Render `<SanityLive />` on every page.
   - Render `<VisualEditing />` from `next-sanity/visual-editing` **only** when Next.js `draftMode()` is enabled.

3. **Draft Mode enable route (`src/app/api/draft-mode/enable/route.ts`)**:
   - Export `GET` using `defineEnableDraftMode` from `next-sanity/draft-mode`, passing `client.withConfig({ token: process.env.SANITY_API_READ_TOKEN })` so Sanity Presentation preview URL secrets are validated before enabling Draft Mode and redirecting safely.

4. **Pages (`src/app/page.tsx`, `src/app/posts/[slug]/page.tsx`)**:
   - Home page (`/`): fetch published (or draft/release in Draft Mode) `post` documents via `sanityFetch` ordered by `title asc`, and render links to `/posts/<slug>` with each post's `title`.
   - Post detail page (`/posts/[slug]`): fetch the matching `post` via `sanityFetch` (return `notFound()` if missing).
   - Render the post `title` inside `<h1>` and `summary` inside `<p>` so Visual Editing stega encoding is preserved in Draft Mode.
   - Render an element with `data-alignment="<left|center|right>"` derived from the post's `alignment` field (falling back to `'left'` if absent or unrecognized). Clean the value with `stegaClean` before comparing/branching so stega zero-width characters in Draft Mode do not break the alignment check or pollute the `data-alignment` attribute.
   - Export `generateMetadata` on `/posts/[slug]` using `sanityFetch` with `stega: false` so the HTML `<title>` contains the clean post title without stega characters.

5. **Sanity Studio Presentation tool (`sanity.config.ts`)**:
   - Add `presentationTool` from `sanity/presentation` to `plugins`.
   - Configure `previewUrl` using `initial` (from `process.env.NEXT_PUBLIC_SITE_URL` or `'http://localhost:3000'`) and `previewMode: { enable: '/api/draft-mode/enable' }` — do not use deprecated `previewUrl.origin` or `previewUrl.draftMode`.
   - Configure `resolve.locations` for the `post` document type using `defineLocations` so a post resolves to `/posts/<slug>` (and `/`).

Keep existing schema fields intact, make sure `npm run typecheck` and `npm run build` pass, and do not hardcode sample data.
