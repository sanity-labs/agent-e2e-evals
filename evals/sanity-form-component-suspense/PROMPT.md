Fix the custom Sanity Studio form input `CampaignCreativesInput` in `components/CampaignCreativesInput.tsx` (wired onto `campaign.creatives` in `schemaTypes/campaign.ts`).

Requirements:
- Keep the built-in array input (`props.renderDefault(props)`) immediately mounted and interactive at all times, without triggering Studio's missing-`<Suspense>` warning or remounting when the alt-text summary loads or updates.
- While the alt-text summary is loading for a saved campaign with creatives, show a visible loading placeholder below the built-in array input that reserves vertical space to avoid layout shift.
- Once loaded for a saved campaign (published or draft-only) with at least one creative, render the summary card below the built-in array input with `data-missing-alt-text` set to the count of referenced `creative` documents missing `altText` (including `"0"`), updating live when a creative's `altText` changes.
- On an unsaved new document or when `creatives` is empty, render only the built-in array input with no query, loading placeholder, or summary card; once an unsaved document is saved, show the summary without remounting the array input.

Keep all changes in `sanity.config.ts`, `schemaTypes/`, and `components/`.
