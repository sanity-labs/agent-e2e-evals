import { defineApplication, defineCliConfig } from 'sanity/cli';

export default defineCliConfig({
  app: defineApplication({
    title: 'Agent E2E Evals',
    slug: 'agent-e2e-evals',
    organizationId: 'oSyH1iET5',
    entry: './src/App.tsx',
  }),
  deployment: {
    autoUpdates: false,
    // Populate appId after the first `pnpm run deploy` creates the Dashboard app.
  },
});
