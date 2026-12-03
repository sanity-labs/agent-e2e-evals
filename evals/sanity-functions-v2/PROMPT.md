This is a Sanity Blueprints TypeScript project (`sanity.blueprint.ts`, with shared types in `src/types.ts`). Its dependencies are already installed; do not modify `package.json`, `tsconfig.json`, `npm-shrinkwrap.json`, or `src/types.ts`, and do not make real network calls.

Build a scheduled editorial digest pipeline using Sanity Functions (`@sanity/blueprints`, `@sanity/functions`, and `@sanity/client`):

1. **Blueprint (`sanity.blueprint.ts`)**
   - Define a robot token resource granting `editor` membership on the Sanity project identified by `process.env.SANITY_PROJECT_ID` (falling back to `'project-placeholder'` if unset).
   - Define three Sanity Functions in `resources`:
     - **`digest-coordinator`** — a scheduled Function running every weekday (Monday through Friday) at `09:00` UTC, configured with `robotToken: '$.resources.<robotName>.token'` and code at `functions/digest-coordinator/index.ts`.
     - **`score-article`** — a PubSub Function with code at `functions/score-article/index.ts`.
     - **`dispatch-alert`** — a PubSub Function configured with `robotToken: '$.resources.<robotName>.token'` and code at `functions/dispatch-alert/index.ts`.

2. **Policy gate (`functions/score-article/index.ts`)**
   - Export a named `handler` using `pubSubEventHandler` that evaluates the article payload in `event.data` and returns a `PolicyVerdict` (from `src/types.ts`):
     - Return `{ approved: false, reason }` (with a non-empty `reason`) if `title` is missing or whitespace-only, `wordCount` is missing or less than `200`, or `channels` is missing or empty.
     - Otherwise return `{ approved: true, priority }`, where `priority` is `'high'` when `urgent === true` or `wordCount >= 1000`, and `'normal'` otherwise.

3. **Scheduled coordinator (`functions/digest-coordinator/index.ts`)**
   - Export a named `handler` using `scheduledEventHandler`.
   - Scheduled Functions are organization-scoped, so `context.clientOptions` provides the robot `token` but not `projectId` or `dataset`. Create a `@sanity/client` using `process.env.SANITY_PROJECT_ID`, `process.env.SANITY_DATASET` (default `'production'`), `apiVersion: '2025-05-01'` (or newer), `useCdn: false`, and `token: context.clientOptions?.token`.
   - Query published `article` documents (`_type == "article"`) that do not yet have `digestDispatchedAt` defined.
   - For each eligible article:
     - Invoke `score-article` **synchronously** using `invoke` from `@sanity/functions` (`{ sync: true }`) with `{ context, event: { data: article } }`.
     - If `approved` is `false`, do not invoke `dispatch-alert` and do not set `digestDispatchedAt`.
     - If `approved` is `true`, invoke `dispatch-alert` **asynchronously** (fire-and-forget, not `sync: true`) once per channel in `article.channels`, **in parallel** across channels, passing `{ articleId: article._id, title: article.title, channel, priority: verdict.priority }` in `event.data`. Then patch the article in Sanity to set `digestDispatchedAt` (ISO-8601 UTC timestamp, e.g. `new Date().toISOString()`) and `digestPriority: verdict.priority` so subsequent runs do not re-dispatch it.

4. **Idempotent alert worker (`functions/dispatch-alert/index.ts`)**
   - Export a named `handler` using `pubSubEventHandler` that reads `AlertPayload` from `event.data`.
   - Create a `@sanity/client` using `process.env.SANITY_PROJECT_ID || context.clientOptions?.projectId`, `process.env.SANITY_DATASET || context.clientOptions?.dataset || 'production'`, `apiVersion: '2025-05-01'` (or newer), `useCdn: false`, and `token: context.clientOptions?.token`.
   - Record the delivery idempotently in Sanity using deterministic document ID `` `alertDelivery-${articleId}-${channel}` `` via `createIfNotExists` (with `_type: 'alertDelivery'`, `articleId`, `channel`, `priority`, `title`, and ISO-8601 UTC `deliveredAt`), so duplicate deliveries for the same `(articleId, channel)` succeed without creating duplicates or overwriting the existing delivery record.

Only edit `sanity.blueprint.ts` and files under `functions/`.
