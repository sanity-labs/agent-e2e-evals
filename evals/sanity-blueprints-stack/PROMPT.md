This repository contains a deployed Sanity Blueprint stack (`sanity.blueprint.ts`) managing a production dataset and a Studio CORS origin, plus an article indexing Function in `functions/index-article/index.ts`.

Update `sanity.blueprint.ts` without breaking or recreating the existing deployed resources:

1. **Protect existing resources:** Keep `production-data` and `studio-cors` with their existing names, and protect `production-data` from accidental destruction or replacement.
2. **Public website CORS:** Allow `https://news.editorial.example` without credentials.
3. **Scoped robot access:** Grant the indexing Function write/publish access only to `article` documents in the `production` dataset, using a robot-only role (not human users or other types/datasets). Retain the robot token rather than deleting it if removed from the stack.
4. **Indexing Function:** Register `functions/index-article` using the new robot token, triggering only for published `article` documents with a non-empty `slug.current`, projecting `_id`, `title`, and `slug`.
5. **Revalidation webhook:** Add a POST webhook to `https://news.editorial.example/api/revalidate` for published `article` creates, updates, and deletes in `production`, projecting `_id` and `slug`, provisioned after `production-data`.

Keep all changes in `sanity.blueprint.ts`.
