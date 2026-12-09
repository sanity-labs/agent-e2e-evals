Implement the three functions in `src/releases.ts` using `@sanity/client` and `src/types.ts` (leave `src/types.ts` unchanged). `product` docs have `_type: "product"`, `title`, `slug.current`, and `price`.

Env vars: `SANITY_PROJECT_ID`, `SANITY_DATASET` (default `'production'`), `SANITY_API_READ_TOKEN`, `SANITY_API_WRITE_TOKEN`. Release IDs are bare names (e.g. `'rSummer'`), not `_.releases.*`.

1. **`listCatalog(options?: PreviewOptions): Promise<Product[]>`**
   - Return `product` docs with a defined `slug.current`, ordered by `_id` asc, as `{ _id, title, slug, price }`.
   - Public (no `releaseIds`, drafts off): read published docs via CDN without a token.
   - Preview: read live API (no CDN) with `SANITY_API_READ_TOKEN` using a layered Sanity perspective stack (`releaseIds` in order, then drafts if enabled, then published). Throw if `'raw'` is in `releaseIds`.

2. **`stageLaunchRelease(input: StageReleaseInput): Promise<StageReleaseResult>`**
   - Use `SANITY_API_WRITE_TOKEN` on the live API.
   - Create the release (`releaseType`: `'scheduled'` if `publishAt` set, else `'asap'`), stage partial updates preserving untouched fields, stage new products, and mark `unpublishIds` to unpublish without changing published docs.
   - Schedule for `publishAt` after staging. Throw if the release exists or an update/unpublish target lacks a published doc.

3. **`inspectRelease(releaseId: string): Promise<ReleaseSummary | null>`**
   - Use `SANITY_API_READ_TOKEN` on the live API. Return `null` if missing; else release metadata and all version docs sorted by `publishedId` asc.

Edit only `src/`. No network calls.
