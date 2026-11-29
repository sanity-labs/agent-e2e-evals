import { defineCliConfig } from 'sanity/cli';

export default defineCliConfig({
  api: {
    projectId: 'f32zcp0u',
    dataset: 'production',
  },
  deployment: {
    autoUpdates: false,
  },
});
