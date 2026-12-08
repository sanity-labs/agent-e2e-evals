import { defineConfig, defineField, defineType } from 'sanity';
import { ReviewQueueTool } from './src/ReviewQueueTool';

export const articleSchema = defineType({
  name: 'article',
  title: 'Article',
  type: 'document',
  fields: [
    defineField({
      name: 'title',
      title: 'Title',
      type: 'string',
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'status',
      title: 'Status',
      type: 'string',
      options: {
        list: [
          { title: 'Draft', value: 'draft' },
          { title: 'In Review', value: 'in-review' },
          { title: 'Published', value: 'published' },
          { title: 'Archived', value: 'archived' },
        ],
      },
    }),
    defineField({
      name: 'locked',
      title: 'Locked',
      type: 'boolean',
    }),
  ],
});

export default defineConfig({
  name: 'default',
  title: 'Editorial Studio',
  projectId: 'evalproj',
  dataset: 'production',
  schema: {
    types: [articleSchema],
  },
  tools: [
    {
      name: 'review-queue',
      title: 'Review Queue',
      component: ReviewQueueTool,
    },
  ],
});
