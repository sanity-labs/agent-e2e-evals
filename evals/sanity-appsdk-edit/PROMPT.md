Build `ArticleEditor` in `src/ArticleEditor.tsx` for a Sanity App SDK application that edits `article` documents (`title: string`, `body: string`). Use `@sanity/sdk-react` and `@sanity/sdk` rather than `@sanity/client`, and do not edit `src/App.tsx`.

- **Article list**: Load and display all `article` documents as `<button>` elements showing each title, letting the user switch between articles cleanly under `<Suspense>`.
- **Direct editing**: For the selected article, render accessible labelled inputs for **Title** and **Body** that sync edits directly to Sanity as the user types.
- **Draft status and actions**: Show `Draft` (when unpublished changes exist) or `Published` in a `role="status"` element, with **Publish** and **Discard** buttons that run immediately without confirmation.
- **Permissions**: Check the current user's permissions and disable **Publish** or **Discard** when not permitted or when no draft exists.
- **Errors**: If publish or discard fails on the server, show an error in `role="alert"`, reflect the reverted document state, and clear the alert once a later action succeeds.

Keep all changes in `src/` and ensure the project compiles cleanly.
