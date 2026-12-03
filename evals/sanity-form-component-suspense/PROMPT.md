Fix the custom Sanity Studio form input `CampaignCreativesInput` in `components/CampaignCreativesInput.tsx` (wired onto `campaign.creatives` in `schemaTypes/campaign.ts`).

Editors report three problems with this custom input:
1. Opening an existing `campaign` logs a Studio warning about the input suspending without its own `<Suspense>` boundary, hides the built-in `creatives` array editor while the alt-text count loads, and causes layout shift when the summary card appears below it.
2. Creating a brand-new `campaign` (before it has ever been saved to Content Lake) leaves the input stuck loading instead of letting editors add creatives immediately.
3. The live alt-text summary must work accurately for both published campaigns and draft-only campaigns, update live when a referenced `creative` gets its `altText` filled in, and render nothing extra when `creatives` is empty.

Requirements:
- Keep the built-in array input (`props.renderDefault(props)`) immediately mounted and interactive at all times, without unmounting or remounting when the alt-text summary loads or resolves.
- While the alt-text summary is loading for a saved campaign with creatives, render a visible loading placeholder below the built-in array input that reserves vertical space (preventing layout shift).
- Once loaded for a saved campaign with at least one creative, render the summary card below the built-in array input with `data-missing-alt-text` set to the integer count of referenced `creative` documents missing `altText` (including `"0"` when all creatives have `altText`).
- On an unsaved new document (before it has been saved to Content Lake), render only the built-in array input: do not hang, query for the unsaved document, or show a summary card or loading placeholder; once the document is saved, show the summary normally without remounting the built-in array input.
- When `creatives` is empty, render only the built-in array input with no summary card or loading placeholder.

Keep your changes, including any new helper files, in `sanity.config.ts`, `schemaTypes/`, and `components/`.
