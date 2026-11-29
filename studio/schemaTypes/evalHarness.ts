import { TerminalIcon } from '@sanity/icons/Terminal';
import { defineField, defineType } from 'sanity';

export const evalHarness = defineType({
  name: 'evalHarness',
  title: 'Eval Harness',
  type: 'document',
  icon: TerminalIcon,
  fields: [
    defineField({
      name: 'harnessId',
      title: 'Harness ID',
      type: 'string',
      description: 'Agent adapter identifier recorded by @vercel/agent-eval (e.g. openrouter/claude-code).',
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
      name: 'description',
      title: 'Description',
      type: 'text',
      rows: 2,
    }),
  ],
  preview: {
    select: {
      title: 'displayName',
      harnessId: 'harnessId',
    },
    prepare({ title, harnessId }) {
      return {
        title: title ?? harnessId ?? 'Untitled harness',
        subtitle: harnessId,
      };
    },
  },
});
