This TypeScript project reads and stages product catalog content in Sanity (`product` documents with `_id`, `_type: "product"`, `title`, `slug.current`, and `price`). Read `src/types.ts` for the shared types and implement the three exported functions in `src/releases.ts` using `@sanity/client`.

Environment variables available at runtime:
- `SANITY_PROJECT_ID` — Sanity project ID
- `SANITY_DATASET` — Sanity dataset name (default `'production'`)
- `SANITY_API_READ_TOKEN` — read token for previewing drafts/releases and inspecting releases
- `SANITY_API_WRITE_TOKEN` — write token for creating releases and staging document versions

All release IDs passed to and returned from these functions are bare release names (for example `'rSummer'`), not `_.releases.*` document IDs.

Requirements:

1. **`listCatalog(options?: PreviewOptions): Promise<Product[]>`**
   - Return `product` documents that have a defined `slug.current`, ordered by `_id` ascending, shaped as `{ _id, title, slug, price }` (where `slug` is the `slug.current` string).
   - For public requests (no `releaseIds` and `includeDrafts` not enabled): query only published content, use Sanity's CDN, and do not send an authentication token.
   - For preview requests (`releaseIds` and/or `includeDrafts: true`): query the live API (not CDN) with `SANITY_API_READ_TOKEN` using a layered Sanity perspective stack in precedence order: `releaseIds` first (in the order given), followed by drafts if `includeDrafts` is true, falling back to published content.
   - Reject `'raw'` if it appears in `releaseIds` (throw an error).

2. **`stageLaunchRelease(input: StageReleaseInput): Promise<StageReleaseResult>`**
   - Use `SANITY_API_WRITE_TOKEN` against the live API.
   - Create a new Sanity Content Release with `input.releaseId` and metadata (`title`, optional `description`, `releaseType: input.publishAt ? 'scheduled' : 'asap'`).
   - Stage every entry in `input.updates` as a version in that release without modifying the live published document, preserving untouched fields such as `slug`.
   - Stage every entry in `input.newProducts` as a new version document in that release (`slug: { _type: 'slug', current: item.slug }`) without publishing it.
   - Mark every published ID in `input.unpublishIds` to be unpublished when the release publishes, without deleting the live published document.
   - If `input.publishAt` is provided, schedule the release for that timestamp after all version changes are staged.
   - Return `{ releaseId, versionIds }` containing all staged version document IDs (`versions.<releaseId>.<publishedId>`).

3. **`inspectRelease(releaseId: string): Promise<ReleaseSummary | null>`**
   - Use `SANITY_API_READ_TOKEN` against the live API (not CDN).
   - Return `null` if the release does not exist.
   - Otherwise return the release's metadata (`releaseId`, `state`, `title`, `releaseType`, optional `publishAt`) and all version documents belonging to the release, sorted by `publishedId` ascending, including `willUnpublish: true` for versions marked to be unpublished on release publish.

Only modify files under `src/` (keep `src/types.ts` unchanged). Do not make real network calls while working.
