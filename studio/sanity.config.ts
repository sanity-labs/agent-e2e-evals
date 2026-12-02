import { visionTool } from '@sanity/vision';
import { defineConfig } from 'sanity';
import { structureTool } from 'sanity/structure';
import { schemaTypes } from './schemaTypes';
import { structure } from './structure';

export default defineConfig({
  name: 'default',
  title: 'Agent E2E Evals',
  projectId: 'f32zcp0u',
  dataset: 'production',
  auth: {
    loginMethod: 'dual',
    redirectOnSingle: true,
    providers: [
      {
        name: 'saml',
        title: 'Sanity SSO',
        url: 'https://api.sanity.io/v2021-10-01/auth/saml/login/a9fd8216',
      },
    ],
  },
  plugins: [structureTool({ structure }), visionTool()],
  schema: {
    types: schemaTypes,
  },
});
