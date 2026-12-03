You are building a Sanity Dashboard application in this repository.

Complete three parts:

1. **Application configuration (`sanity.cli.ts`)**
   - Configure the Sanity CLI file for a Dashboard application using `defineApplication` from `sanity/cli`:
     - `title`: `"Editorial Overview"`
     - `slug`: `"editorial-overview"`
     - `organizationId`: `"oEditorialOrg"`
     - `entry`: `"./src/App.tsx"`
     - `visibility`: `"default"`
     - Register a panel view using `definePanelView` from `sanity/cli` with `name: "inspector"`, `title: "Article Inspector"`, and `src: "./src/InspectorPanel.tsx"`.
   - Set `deployment` with `appId: "app-editorial-overview"` and `autoUpdates: true`.

2. **Main Dashboard view (`src/EditorialOverview.tsx`)**
   - Export `EditorialOverview` as a named export (`export function EditorialOverview()`). Do not modify `src/App.tsx`; the app mounts `<EditorialOverview />` inside `<SanityApp>`, and you should read the active dataset from context rather than hardcoding `projectId` or `dataset`.
   - Use the Dashboard hooks from `@sanity/sdk-react/dashboard` and document hooks from `@sanity/sdk-react` (do not import internal SDK entry points or call `@sanity/client` directly):
     - Display the active organization ID from `useOrganizationId()` inside an element with `data-org-id` (handle the initial `undefined` value cleanly while the organization loads).
     - Display the organization's deployed **Studio** applications (`type === "studio"`) from `useApplications()` — show each Studio's title inside an element with `data-studio-app`, excluding non-Studio apps.
     - List all `article` documents (excluding other document types) from the active dataset. Each article must render its title and an `"Open in Studio"` `<button>` that navigates to that article in Studio using `useNavigateToStudioDocument()`.
     - Render cleanly while Dashboard topics and dataset queries resolve asynchronously.

3. **Inspector panel view (`src/InspectorPanel.tsx`)**
   - Default-export a plain React component `InspectorPanel` (the Dashboard mounts it inside the SDK provider).
   - Use `useView()` and `usePanel()` from `@sanity/sdk-react/dashboard`:
     - Render the current view's title from `useView()` in an element with `data-panel-title`.
     - Render an `"Expand"` `<button>` that switches the panel mode to `"full"` using the active view's `name` from `useView()` (e.g. `usePanel().setMode({ name: view.name, mode: 'full' })`).
     - Render a `"Close"` `<button>` that closes the panel via `usePanel().onClose()`.

Keep your changes in `sanity.cli.ts` and `src/` (excluding `src/App.tsx`). Make sure `npm run build` passes.
