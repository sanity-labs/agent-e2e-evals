This repository contains a deployed Sanity Blueprint stack (`sanity.blueprint.ts`) managing a production dataset and a Studio CORS origin, plus an article indexing Function in `functions/index-article/index.ts`.

Update `sanity.blueprint.ts` to add the resources below without breaking or recreating the existing deployed resources:

1. **Protect existing deployed resources:** Keep the existing `production-data` dataset and `studio-cors` CORS origin with their exact resource names. Mark `production-data` so deployments cannot accidentally destroy or replace it.
2. **Public website CORS origin:** Define the public site origin `https://news.editorial.example` once in blueprint `values` and reference it from a new public CORS origin resource that does not allow credentials.
3. **Scoped access for the indexing Function:** Add a custom Access permission, a custom robot-only role, and a robot token so the indexing Function has write/publish access only to `article` documents in the `production` dataset (and no access to other document types or datasets). Reference the custom role from the robot token so they deploy in dependency order, and retain the robot token rather than deleting it if removed from the stack.
4. **Indexing Function:** Register `functions/index-article` as a document Function authenticated with the new robot token. Trigger it only for published `article` documents that have a non-empty `slug.current`, and project `_id`, `title`, and `slug`.
5. **Revalidation webhook:** Add a POST webhook to `https://news.editorial.example/api/revalidate` for published `article` creates, updates, and deletes in the `production` dataset, projecting `_id` and `slug`. Ensure the webhook depends on `production-data`.

Keep all your changes in `sanity.blueprint.ts`.
