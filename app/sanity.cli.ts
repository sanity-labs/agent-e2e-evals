import { defineApplication, defineCliConfig } from 'sanity/cli';
import { EVALS_RESOURCE } from './src/lib/resources';

export default defineCliConfig({
  app: defineApplication({
    title: 'Agent E2E Evals',
    slug: 'agent-e2e-evals',
    organizationId: 'oSyH1iET5',
    entry: './src/App.tsx',
  }),
  typegen: {
    resources: [
      {
        ...EVALS_RESOURCE,
        schema: '../studio/.sanity/schema.json',
        generates: './src/sanity.types.ts',
      },
    ],
  },
  deployment: {
    autoUpdates: true,
    // Populate appId after the first `pnpm run deploy` creates the Dashboard app.
  },
});
