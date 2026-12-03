Implement the `ReviewQueueTool` custom Sanity Studio tool in `src/ReviewQueueTool.tsx` (wired into `sanity.config.ts`).

The Review Queue shows all `article` documents whose `status` is `"in-review"`, updating live as documents are edited or added. For each article in review, render a row with:
- `data-article-id` set to the article's published ID (no `drafts.` prefix),
- `data-title` showing the current title (preferring the draft version when a draft exists),
- `data-validation-count` showing the integer count of validation issues for what editors currently see (validate the draft when a draft exists, otherwise the published document),
- `data-can-update` set to `"true"` or `"false"` reflecting whether the current user has `update` permission on that document.

For example:

```tsx
<div data-article-id={publishedId}>
  <span data-title="">{title}</span>
  <span data-validation-count="">{validationCount}</span>
  <span data-can-update="">{String(canUpdate)}</span>
</div>
```

(Providing those values as non-empty `data-title`, `data-validation-count`, and `data-can-update` attribute values on the row or child elements is also fine.)

Editors keep this queue open alongside dozens of articles across multiple Studio tabs, so the tool must keep its real-time listener connections constant as the list grows rather than opening listeners per article. Handle API and loading errors gracefully by rendering a visible fallback with `role="alert"` instead of crashing the tool.

Keep your changes, including any new helper files, in `sanity.config.ts` and `src/`.
