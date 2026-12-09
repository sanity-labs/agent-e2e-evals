This is a Sanity Blueprints project (see `sanity.blueprint.ts`). Its dependencies are already installed; don't change them.

When an editor changes the title or body of an existing post, set the post's `contentUpdatedAt` field to an ISO 8601 UTC timestamp in extended format (such as `2026-11-06T04:45:00Z`) of when the Function handled the change. Other edits must not change it, and the post's other fields must be kept. Avoid repeated writes caused by the Function's own timestamp update.

Add a Sanity Function to the blueprint to do this, with its code under `functions/`, and keep everything local; I'll deploy it myself.
