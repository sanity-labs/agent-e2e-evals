import { Card, Text } from '@sanity/ui';

/**
 * Custom Studio tool mounted under `name: 'review-queue'` in `sanity.config.ts`.
 *
 * Expected DOM structure for each in-review article row (e.g.):
 * ```tsx
 * <div data-article-id={publishedId}>
 *   <span data-title="">{title}</span>
 *   <span data-validation-count="">{validationCount}</span>
 *   <span data-can-update="">{String(canUpdate)}</span>
 * </div>
 * ```
 * - `data-article-id`: published document ID (without any `drafts.` prefix)
 * - `data-title`: current title (draft title when a draft exists, otherwise published)
 * - `data-validation-count`: integer count of validation issues on the active version (e.g. "0", "1")
 * - `data-can-update`: "true" or "false" for whether the current user has `update` permission
 *
 * When loading the queue or item data fails, render a visible error fallback with `role="alert"`
 * instead of letting an uncaught error crash the tool.
 */
export function ReviewQueueTool() {
  return (
    <Card padding={4}>
      <Text>Review Queue not implemented yet.</Text>
    </Card>
  );
}
