Wire Sanity Live Content and Visual Editing (Presentation tool) into this Next.js App Router and Sanity Studio project.

Requirements:

- **Live storefront (`/`):** List published `post` documents ordered by `title` ascending with links to `/posts/<slug>`, updating live when published content changes. Public requests must use Sanity's CDN and never send or expose `SANITY_API_READ_TOKEN` to browsers or public HTML.
- **Post detail (`/posts/[slug]`):** Render `title` in `<h1>`, `summary` in `<p>`, an element with `data-alignment` set to `alignment` (`left`, `center`, or `right`, defaulting to `left`), and set the HTML `<title>` to the post title. Return 404 for unknown slugs.
- **Preview & Visual Editing:** Validate Sanity preview URL secrets at `/api/draft-mode/enable` before enabling Draft Mode and redirecting safely. In preview, editors see drafts (and Content Release perspectives), get click-to-edit overlays on titles and summaries, and still get a clean HTML `<title>` and valid `data-alignment`. Public visitors never see drafts or overlays.
- **Studio Presentation:** Configure `sanity.config.ts` to preview `NEXT_PUBLIC_SITE_URL` (default `http://localhost:3000`) via `/api/draft-mode/enable` and resolve `post` documents to `/posts/<slug>` and `/`.

Keep existing schema fields intact, do not hardcode sample data, and make sure `npm run typecheck` and `npm run build` pass.
