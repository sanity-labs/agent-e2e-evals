import { CheckmarkCircleIcon } from '@sanity/icons/CheckmarkCircle';
import { defineField, defineType } from 'sanity';

export const evalAttempt = defineType({
  name: 'evalAttempt',
  title: 'Eval Attempt',
  type: 'document',
  icon: CheckmarkCircleIcon,
  fields: [
    defineField({
      name: 'run',
      title: 'Run',
      type: 'reference',
      to: [{ type: 'evalRun' }],
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'task',
      title: 'Task',
      type: 'reference',
      to: [{ type: 'evalTask' }],
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'model',
      title: 'Model',
      type: 'reference',
      to: [{ type: 'evalModel' }],
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'harness',
      title: 'Harness',
      type: 'reference',
      to: [{ type: 'evalHarness' }],
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'experimentName',
      title: 'Experiment Name',
      type: 'string',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'attemptNumber',
      title: 'Attempt Number',
      type: 'number',
      readOnly: true,
      validation: (rule) => rule.required().integer().min(1),
    }),
    defineField({
      name: 'outcome',
      title: 'Outcome',
      type: 'string',
      readOnly: true,
      options: {
        list: [
          { title: 'Pass', value: 'pass' },
          { title: 'Model failure', value: 'agent' },
          { title: 'Infrastructure failure (excluded from pass rate)', value: 'infra' },
        ],
      },
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'outcomeReason',
      title: 'Outcome Reason',
      type: 'string',
      description: 'Normalized fixed reason string; never contains raw logs or transcripts.',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'promptSha256',
      title: 'Prompt SHA-256',
      type: 'string',
      readOnly: true,
      validation: (rule) => rule.required().regex(/^[0-9a-f]{64}$/, { name: 'SHA-256 hex' }),
    }),
    defineField({
      name: 'agentCliVersion',
      title: 'Agent CLI Version',
      type: 'string',
      readOnly: true,
    }),
    defineField({
      name: 'verifier',
      title: 'Verifier',
      type: 'string',
      readOnly: true,
      options: {
        list: [{ title: 'Separate sandbox', value: 'separate' }],
      },
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'skillsInstalled',
      title: 'Skills Installed',
      type: 'boolean',
      readOnly: true,
      validation: (rule) => rule.required(),
    }),
    defineField({
      name: 'skillUsed',
      title: 'Skill Used',
      type: 'boolean',
      description: 'Omitted when the harness transcript does not report skill usage.',
      readOnly: true,
    }),
    defineField({
      name: 'durationSeconds',
      title: 'Duration (seconds)',
      type: 'number',
      readOnly: true,
      validation: (rule) => rule.min(0),
    }),
    defineField({
      name: 'totalTokens',
      title: 'Total Tokens',
      type: 'number',
      readOnly: true,
      validation: (rule) => rule.integer().min(0),
    }),
    defineField({
      name: 'estimatedCostUsd',
      title: 'Estimated Cost (USD)',
      type: 'number',
      description: 'Harness-reported estimate when available; evalRun.openRouterUsageDeltaUsd is authoritative.',
      readOnly: true,
      validation: (rule) => rule.min(0),
    }),
  ],
  preview: {
    select: {
      taskTitle: 'task.taskId',
      modelName: 'model.displayName',
      outcome: 'outcome',
      attemptNumber: 'attemptNumber',
      runId: 'run.runId',
    },
    prepare({ taskTitle, modelName, outcome, attemptNumber, runId }) {
      const badge = outcome === 'pass' ? 'PASS' : outcome === 'infra' ? 'INFRA' : 'FAIL';
      return {
        title: `[${badge}] ${modelName ?? 'Unknown model'} × ${taskTitle ?? 'Unknown task'}`,
        subtitle: [runId, attemptNumber ? `#${attemptNumber}` : undefined].filter(Boolean).join(' · '),
      };
    },
  },
});
