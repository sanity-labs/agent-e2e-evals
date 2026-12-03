Build the `ArticleEditor` component in `src/ArticleEditor.tsx` for a Sanity App SDK application that edits `article` documents (`title: string`, `body: string`). Do not modify `src/App.tsx`.

Use the Sanity App SDK (`@sanity/sdk-react` and `@sanity/sdk`) rather than `@sanity/client` directly.

## Requirements

1. **Article list**: Load and display all `article` documents as `<button>` elements showing each article's title, and let the user select an article to edit. Wrap suspending views in `<Suspense>` with a fallback so the editor loads cleanly without throwing unhandled suspensions.
2. **Direct editing**: For the selected article, render accessible labelled inputs for **Title** and **Body** that sync edits directly to Sanity as the user types (no local form-submit buffer).
3. **Draft status and actions**: Show the selected article's status in a `role="status"` element whose text is `Draft` when unpublished changes exist and `Published` otherwise. Provide **Publish** and **Discard** buttons that execute immediately with no confirmation dialog.
4. **Permissions**: Check the current user's permissions before allowing publish or discard, and disable any action the user is not permitted to run (or when no draft exists to publish or discard).
5. **Errors**: If a publish or discard action fails on the server, display an error message in a `role="alert"` element, keep the UI consistent with the reverted document state, and clear the alert when a subsequent action succeeds.

Keep your changes (including any helper modules) inside `src/` without editing `src/App.tsx`. Verify your solution compiles cleanly before finishing.
