import { defineConfig } from 'sanity';
import { schemaTypes } from './schemaTypes';

export default defineConfig({
  name: 'default',
  title: 'Marketing Studio',
  projectId: 'evalproj',
  dataset: 'production',
  schema: {
    types: schemaTypes,
  },
});
