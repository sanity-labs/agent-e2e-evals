import { TaskIcon } from '@sanity/icons/Task';
import { defineField, defineType } from 'sanity';

export const evalTask = defineType({
  name: 'evalTask',
  title: 'Eval Task',
  type: 'document',
  icon: TaskIcon,
  fields: [
    defineField({
      name: 'taskId',
      title: 'Task ID',
      type: 'string',
      description: 'Folder slug under evals/ in sanity-labs/agent-e2e-evals.',
      readOnly: true,
      validation: (rule) => rule.required().regex(/^[a-z0-9][a-z0-9-]*$/, { name: 'task slug' }),
    }),
    defineField({
      name: 'title',
      title: 'Title',
      type: 'string',
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'description',
      title: 'Description',
      type: 'text',
      rows: 3,
    }),
    defineField({
      name: 'category',
      title: 'Category',
      type: 'string',
      options: {
        list: [
          { title: 'Schema', value: 'schema' },
          { title: 'Studio', value: 'studio' },
          { title: 'GROQ', value: 'groq' },
          { title: 'Next.js', value: 'nextjs' },
          { title: 'Astro', value: 'astro' },
          { title: 'App SDK', value: 'app-sdk' },
          { title: 'Migration', value: 'migration' },
          { title: 'TypeGen', value: 'typegen' },
        ],
      },
    }),
    defineField({
      name: 'active',
      title: 'Active in weekly suite',
      type: 'boolean',
      initialValue: true,
    }),
    defineField({
      name: 'sourceUrl',
      title: 'Source URL',
      type: 'url',
      readOnly: true,
    }),
  ],
  preview: {
    select: {
      title: 'title',
      taskId: 'taskId',
      category: 'category',
      active: 'active',
    },
    prepare({ title, taskId, category, active }) {
      const parts = [taskId, category, active === false ? 'inactive' : undefined].filter(Boolean);
      return {
        title: title ?? taskId ?? 'Untitled task',
        subtitle: parts.join(' · '),
      };
    },
  },
});
