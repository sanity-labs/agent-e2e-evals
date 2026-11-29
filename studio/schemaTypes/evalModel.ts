import { RobotIcon } from '@sanity/icons/Robot';
import { defineField, defineType } from 'sanity';

export const evalModel = defineType({
  name: 'evalModel',
  title: 'Eval Model',
  type: 'document',
  icon: RobotIcon,
  fields: [
    defineField({
      name: 'modelId',
      title: 'Model ID',
      type: 'string',
      description: 'Canonical OpenRouter model identifier (e.g. anthropic/claude-sonnet-5.5).',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'displayName',
      title: 'Display Name',
      type: 'string',
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'provider',
      title: 'Provider',
      type: 'string',
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'active',
      title: 'Active in weekly suite',
      type: 'boolean',
      initialValue: true,
    }),
  ],
  preview: {
    select: {
      title: 'displayName',
      modelId: 'modelId',
      provider: 'provider',
    },
    prepare({ title, modelId, provider }) {
      return {
        title: title ?? modelId ?? 'Untitled model',
        subtitle: [provider, modelId].filter(Boolean).join(' · '),
      };
    },
  },
});
