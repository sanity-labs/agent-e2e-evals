import { defineProjection } from '@sanity/sdk-react';
import { defineQuery } from 'groq';
import type {
  RUN_ATTEMPTS_QUERY_RESULT,
  RUN_DETAIL_PROJECTION_RESULT,
  RUN_LIST_ITEM_PROJECTION_RESULT,
  SUITE_TREND_QUERY_RESULT,
} from '../sanity.types';
export { EVALS_RESOURCE, SANITY_DATASET, SANITY_PROJECT_ID } from './resources';

export const REPO_URL = 'https://github.com/sanity-labs/agent-e2e-evals';

export type AttemptOutcome = 'pass' | 'agent' | 'infra';

export const RUN_LIST_ITEM_PROJECTION = defineProjection(
  'evalRun',
  `{
  _id,
  runId,
  suite,
  startedAt,
  passCount,
  gradedCount,
  infraFailCount,
  completedCount,
  plannedCount,
  openRouterUsageDeltaUsd
}`,
);

export const RUN_DETAIL_PROJECTION = defineProjection(
  'evalRun',
  `{
  _id,
  runId,
  suite,
  trigger,
  startedAt,
  endedAt,
  gitCommit,
  agentEvalVersion,
  skillsRef,
  runsPerTask,
  workflowRunUrl,
  openRouterUsageDeltaUsd,
  plannedCount,
  completedCount,
  passCount,
  agentFailCount,
  infraFailCount,
  gradedCount,
  notes
}`,
);

export const RUN_ATTEMPTS_QUERY = defineQuery(
  `*[_type == "evalAttempt" && run._ref == $runId] | order(task->taskId asc, model->displayName asc, attemptNumber asc) {
  _id,
  experimentName,
  attemptNumber,
  outcome,
  outcomeReason,
  agentCliVersion,
  verifier,
  skillsInstalled,
  skillUsed,
  durationSeconds,
  totalTokens,
  estimatedCostUsd,
  "task": task->{
    _id,
    taskId,
    title,
    category,
    sourceUrl
  },
  "model": model->{
    _id,
    modelId,
    displayName,
    provider
  },
  "harness": harness->{
    _id,
    harnessId,
    displayName
  }
}`,
);

export const SUITE_TREND_QUERY = defineQuery(
  `*[_type == "evalRun" && suite == $suite] | order(startedAt desc)[0...12] {
  _id,
  runId,
  startedAt,
  openRouterUsageDeltaUsd,
  infraFailCount,
  "attempts": *[_type == "evalAttempt" && run._ref == ^._id] {
    outcome,
    "modelId": model->modelId,
    "modelName": model->displayName,
    "harnessId": harness->harnessId,
    "harnessName": harness->displayName,
    skillsInstalled
  }
}`,
);

export type RunListItemProjection = RUN_LIST_ITEM_PROJECTION_RESULT;
export type EvalRunDetail = RUN_DETAIL_PROJECTION_RESULT;
export type EvalAttemptRecord = RUN_ATTEMPTS_QUERY_RESULT[number];
export type TrendRunRecord = SUITE_TREND_QUERY_RESULT[number];
export type TrendAttemptRecord = TrendRunRecord['attempts'][number];
