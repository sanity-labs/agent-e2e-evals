import {defineBlueprint, defineCorsOrigin, defineDataset} from '@sanity/blueprints'

const projectId = process.env.SANITY_PROJECT_ID ?? 'demo1234'

export default defineBlueprint({
  values: {
    projectId,
  },
  resources: [
    defineDataset({
      name: 'production-data',
      datasetName: 'production',
      aclMode: 'public',
    }),
    defineCorsOrigin({
      name: 'studio-cors',
      origin: 'https://studio.editorial.example',
      allowCredentials: true,
    }),
  ],
})
