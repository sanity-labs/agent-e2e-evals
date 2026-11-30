import type { DocumentResource } from '@sanity/sdk-react';

export const SANITY_PROJECT_ID = 'f32zcp0u';
export const SANITY_DATASET = 'production';

export const EVALS_RESOURCE = {
  projectId: SANITY_PROJECT_ID,
  dataset: SANITY_DATASET,
} as const satisfies DocumentResource;
