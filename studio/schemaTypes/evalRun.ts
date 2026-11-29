import { CalendarIcon } from '@sanity/icons/Calendar';
import { defineField, defineType } from 'sanity';

export const evalRun = defineType({
  name: 'evalRun',
  title: 'Eval Run',
  type: 'document',
  icon: CalendarIcon,
  fields: [
    defineField({
      name: 'runId',
      title: 'Run ID',
      type: 'string',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'suite',
      title: 'Suite',
      type: 'string',
      description: 'Fixed task suite identifier (e.g. weekly-v1 or smoke).',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'trigger',
      title: 'Trigger',
      type: 'string',
      readOnly: true,
      options: {
        list: [
          { title: 'Scheduled', value: 'schedule' },
          { title: 'Manual', value: 'manual' },
        ],
      },
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'startedAt',
      title: 'Started At',
      type: 'datetime',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'endedAt',
      title: 'Ended At',
      type: 'datetime',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'gitCommit',
      title: 'Git Commit',
      type: 'string',
      description: '40-character commit SHA of sanity-labs/agent-e2e-evals.',
      readOnly: true,
      validation: (rule) => rule.required().regex(/^[0-9a-f]{40}$/, { name: 'git SHA' }),
    }),
    defineField({
      name: 'agentEvalVersion',
      title: 'agent-eval Version',
      type: 'string',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'skillsRef',
      title: 'Skills Ref',
      type: 'string',
      description: 'Pinned sanity-io/agent-toolkit ref, set only when at least one attempt installed skills.',
      readOnly: true,
    }),
    defineField({
      name: 'runsPerTask',
      title: 'Runs Per Task',
      type: 'number',
      readOnly: true,
      validation: (rule) => rule.required().integer().min(1),
    }),
    defineField({
      name: 'workflowRunUrl',
      title: 'Workflow Run URL',
      type: 'url',
      readOnly: true,
    }),
    defineField({
      name: 'openRouterUsageDeltaUsd',
      title: 'OpenRouter Spend (USD)',
      type: 'number',
      description: 'Observed OpenRouter key usage delta across the batch (authoritative spend).',
      readOnly: true,
      validation: (rule) => rule.required().min(0),
    }),
    defineField({
      name: 'plannedCount',
      title: 'Planned Attempts',
      type: 'number',
      readOnly: true,
      validation: (rule) => rule.required().integer().min(1),
    }),
    defineField({
      name: 'completedCount',
      title: 'Completed Attempts',
      type: 'number',
      readOnly: true,
      validation: (rule) => rule.required().integer().min(1),
    }),
    defineField({
      name: 'passCount',
      title: 'Passed',
      type: 'number',
      readOnly: true,
      validation: (rule) => rule.required().integer().min(0),
    }),
    defineField({
      name: 'agentFailCount',
      title: 'Model Failures',
      type: 'number',
      readOnly: true,
      validation: (rule) => rule.required().integer().min(0),
    }),
    defineField({
      name: 'infraFailCount',
      title: 'Infrastructure Failures',
      type: 'number',
      description: 'Excluded from gradedCount and pass@1 denominators.',
      readOnly: true,
      validation: (rule) => rule.required().integer().min(0),
    }),
    defineField({
      name: 'gradedCount',
      title: 'Graded Attempts',
      type: 'number',
      description: 'passCount + agentFailCount (excludes infrastructure failures).',
      readOnly: true,
      validation: (rule) => rule.required().integer().min(0),
    }),
    defineField({
      name: 'notes',
      title: 'Notes',
      type: 'text',
      rows: 4,
      description: 'Optional human annotations preserved across idempotent re-publishes.',
    }),
  ],
  orderings: [
    {
      title: 'Started At, Newest',
      name: 'startedAtDesc',
      by: [{ field: 'startedAt', direction: 'desc' }],
    },
  ],
  preview: {
    select: {
      suite: 'suite',
      startedAt: 'startedAt',
      passCount: 'passCount',
      gradedCount: 'gradedCount',
      infraFailCount: 'infraFailCount',
      spend: 'openRouterUsageDeltaUsd',
    },
    prepare({ suite, startedAt, passCount, gradedCount, infraFailCount, spend }) {
      const date = typeof startedAt === 'string' ? startedAt.slice(0, 10) : 'Unknown date';
      const infraPart = infraFailCount ? `, ${infraFailCount} infra` : '';
      const spendPart = typeof spend === 'number' ? ` · $${spend.toFixed(2)}` : '';
      return {
        title: `${suite ?? 'eval'} — ${date}`,
        subtitle: `${passCount ?? 0}/${gradedCount ?? 0} passed${infraPart}${spendPart}`,
      };
    },
  },
});
