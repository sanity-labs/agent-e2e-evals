import { defineApplication, defineCliConfig } from 'sanity/cli';
import { EVALS_RESOURCE } from './src/lib/resources';

export default defineCliConfig({
  app: defineApplication({
    title: 'Agent E2E Evals',
    slug: 'agent-e2e-evals-app',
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
    appId: 'lzt9kkvuw6osllkodgy8t570',
    autoUpdates: true,
  },
});
