export const SANITY_PROJECT_ID = 'f32zcp0u';
export const SANITY_DATASET = 'production';
export const REPO_URL = 'https://github.com/sanity-labs/agent-e2e-evals';

export type AttemptOutcome = 'pass' | 'agent' | 'infra';

export interface RunListItemProjection {
  _id: string;
  runId?: string;
  suite?: string;
  startedAt?: string;
  passCount?: number;
  gradedCount?: number;
  infraFailCount?: number;
  completedCount?: number;
  plannedCount?: number;
  openRouterUsageDeltaUsd?: number;
}

export interface EvalRunDetail {
  _id: string;
  runId: string;
  suite: string;
  trigger: 'schedule' | 'manual' | string;
  startedAt: string;
  endedAt?: string;
  gitCommit?: string;
  agentEvalVersion?: string;
  skillsRef?: string;
  runsPerTask?: number;
  workflowRunUrl?: string;
  openRouterUsageDeltaUsd?: number;
  plannedCount?: number;
  completedCount?: number;
  passCount?: number;
  agentFailCount?: number;
  infraFailCount?: number;
  gradedCount?: number;
  notes?: string;
}

export interface EvalAttemptRecord {
  _id: string;
  experimentName: string;
  attemptNumber: number;
  outcome: AttemptOutcome | string;
  outcomeReason: string;
  agentCliVersion?: string;
  verifier?: string;
  skillsInstalled?: boolean;
  skillUsed?: boolean;
  durationSeconds?: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
  task: {
    _id: string;
    taskId?: string;
    title?: string;
    category?: string;
    sourceUrl?: string;
  } | null;
  model: {
    _id: string;
    modelId?: string;
    displayName?: string;
    provider?: string;
  } | null;
  harness: {
    _id: string;
    harnessId?: string;
    displayName?: string;
  } | null;
}

export interface TrendAttemptRecord {
  outcome: AttemptOutcome | string;
  modelId?: string | null;
  modelName?: string | null;
  harnessId?: string | null;
  harnessName?: string | null;
  skillsInstalled?: boolean | null;
}

export interface TrendRunRecord {
  _id: string;
  runId: string;
  startedAt: string;
  openRouterUsageDeltaUsd?: number;
  infraFailCount?: number;
  attempts: TrendAttemptRecord[];
}

export const RUN_LIST_ITEM_PROJECTION = `{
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
}`;

export const RUN_DETAIL_PROJECTION = `{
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
}`;

export const RUN_ATTEMPTS_QUERY = `*[_type == "evalAttempt" && run._ref == $runId] | order(task->taskId asc, model->displayName asc, attemptNumber asc) {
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
}`;

export const SUITE_TREND_QUERY = `*[_type == "evalRun" && suite == $suite] | order(startedAt desc)[0...12] {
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
}`;
