import { z as zod } from 'zod';
import { LABEL_ONLY_EVALS } from '../export-results.ts';
import {
  assertNoSecrets,
  check,
  EXPECTED_AGENT_EVAL_VERSION,
  GIT_SHA_RE,
  HARNESS_CATALOG,
  makeAttemptDocId,
  makeHarnessId,
  makeModelId,
  makeRunDocId,
  makeTaskId,
  MAX_INFRA_FAILURE_RATIO,
  MODEL_CATALOG,
  OUTCOME_REASON_VALUES,
  OUTCOME_REASONS,
  REPO_URL,
  SAFE_DOC_ID_RE,
  SHA256_HEX_RE,
  TASK_CATALOG,
  TASK_CATEGORIES,
  WEEKLY_V1_EXPERIMENTS,
  WEEKLY_V1_TASK_IDS,
} from './catalog.ts';

const nonEmptyString = zod.string().refine((val) => val.trim().length > 0, 'Must be a non-empty string');
const safeDocId = zod.string().regex(SAFE_DOC_ID_RE, 'Invalid Sanity document _id');
const isoDateString = zod
  .string()
  .min(20)
  .refine((val) => !Number.isNaN(Date.parse(val)), 'Must be a valid ISO timestamp');
const httpUrlString = zod.url({ protocol: /^https?$/ });

const sanityRefSchema = zod.strictObject({
  _type: zod.literal('reference'),
  _ref: safeDocId,
});

const evalTaskSchema = zod
  .strictObject({
    _id: safeDocId,
    _type: zod.literal('evalTask'),
    taskId: zod
      .string()
      .refine((id) => id in TASK_CATALOG && !LABEL_ONLY_EVALS.has(id), 'Disallowed or unknown taskId'),
    title: nonEmptyString,
    description: nonEmptyString,
    category: zod.enum(TASK_CATEGORIES),
    active: zod.boolean(),
    sourceUrl: httpUrlString,
  })
  .refine((task) => task.sourceUrl === `${REPO_URL}/tree/main/evals/${task.taskId}`, {
    message: 'sourceUrl does not match expected task path',
    path: ['sourceUrl'],
  });

const evalModelSchema = zod.strictObject({
  _id: safeDocId,
  _type: zod.literal('evalModel'),
  modelId: zod.string().refine((id) => id in MODEL_CATALOG, 'Unknown modelId'),
  displayName: nonEmptyString,
  provider: nonEmptyString,
  active: zod.boolean(),
});

const evalHarnessSchema = zod.strictObject({
  _id: safeDocId,
  _type: zod.literal('evalHarness'),
  harnessId: zod.string().refine((id) => id in HARNESS_CATALOG, 'Unknown harnessId'),
  displayName: nonEmptyString,
  description: nonEmptyString,
});

const evalRunSchema = zod
  .strictObject({
    _id: safeDocId,
    _type: zod.literal('evalRun'),
    runId: safeDocId,
    suite: zod.enum(['weekly-v1', 'smoke']),
    trigger: zod.enum(['schedule', 'manual']),
    startedAt: isoDateString,
    endedAt: isoDateString,
    gitCommit: zod.string().regex(GIT_SHA_RE, 'gitCommit must be a 40-char lowercase SHA'),
    agentEvalVersion: zod.literal(EXPECTED_AGENT_EVAL_VERSION),
    skillsRef: nonEmptyString.optional(),
    runsPerTask: zod.int().min(1),
    workflowRunUrl: httpUrlString.optional(),
    openRouterUsageDeltaUsd: zod.number().min(0),
    plannedCount: zod.int().min(1),
    completedCount: zod.int().min(1),
    passCount: zod.int().min(0),
    agentFailCount: zod.int().min(0),
    infraFailCount: zod.int().min(0),
    gradedCount: zod.int().min(0),
  })
  .refine((run) => Date.parse(run.endedAt) >= Date.parse(run.startedAt), {
    message: 'endedAt must be greater than or equal to startedAt',
    path: ['endedAt'],
  });

const evalAttemptSchema = zod
  .strictObject({
    _id: safeDocId,
    _type: zod.literal('evalAttempt'),
    run: sanityRefSchema,
    task: sanityRefSchema,
    model: sanityRefSchema,
    harness: sanityRefSchema,
    experimentName: nonEmptyString,
    attemptNumber: zod.int().min(1),
    outcome: zod.enum(['pass', 'agent', 'infra']),
    outcomeReason: zod.enum(OUTCOME_REASON_VALUES),
    promptSha256: zod.string().regex(SHA256_HEX_RE, 'promptSha256 must be a 64-char hex digest'),
    agentCliVersion: nonEmptyString.optional(),
    verifier: zod.literal('separate'),
    skillsInstalled: zod.boolean(),
    skillUsed: zod.boolean().optional(),
    durationSeconds: zod.number().min(0).optional(),
    totalTokens: zod.int().min(0).optional(),
    estimatedCostUsd: zod.number().min(0).optional(),
  })
  .superRefine((att, ctx) => {
    const validReason =
      (att.outcome === 'pass' && att.outcomeReason === OUTCOME_REASONS.PASS) ||
      (att.outcome === 'agent' &&
        (att.outcomeReason === OUTCOME_REASONS.AGENT_FAILED || att.outcomeReason === OUTCOME_REASONS.AGENT_TIMEOUT)) ||
      (att.outcome === 'infra' && att.outcomeReason.startsWith('infra: '));
    if (!validReason) {
      ctx.addIssue({
        code: 'custom',
        path: ['outcomeReason'],
        message: `Mismatched outcomeReason "${att.outcomeReason}" for outcome "${att.outcome}"`,
      });
    }
  });

const publishBundleSchema = zod.strictObject({
  schemaVersion: zod.literal(1),
  tasks: zod.array(evalTaskSchema),
  models: zod.array(evalModelSchema),
  harnesses: zod.array(evalHarnessSchema),
  run: evalRunSchema,
  attempts: zod.array(evalAttemptSchema).min(1, 'Publish bundle contains zero attempts'),
});

export type PublishBundle = zod.infer<typeof publishBundleSchema>;
export type PublishOutcome = PublishBundle['attempts'][number]['outcome'];
export type SuiteName = PublishBundle['run']['suite'];
export type TriggerName = PublishBundle['run']['trigger'];

function registerUniqueId(actualId: string, expectedId: string, allIds: Set<string>, ctx: string): void {
  check(actualId === expectedId, `Invalid _id "${actualId}" for ${ctx} (expected "${expectedId}")`);
  check(!allIds.has(actualId), `Duplicate _id "${actualId}" (${ctx})`);
  allIds.add(actualId);
}

/** Independently validates a PublishBundle (called by both `prepare` and `publish`). */
export function validatePublishBundle(bundle: PublishBundle, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = publishBundleSchema.safeParse(bundle);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || 'bundle'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid publish bundle: ${detail}`);
  }

  const allIds = new Set<string>();
  const taskIdToSlug = new Map<string, string>();
  for (const task of bundle.tasks) {
    registerUniqueId(task._id, makeTaskId(task.taskId), allIds, `evalTask ${task.taskId}`);
    taskIdToSlug.set(task._id, task.taskId);
  }

  const modelIds = new Set<string>();
  for (const model of bundle.models) {
    registerUniqueId(model._id, makeModelId(model.modelId), allIds, `evalModel ${model.modelId}`);
    modelIds.add(model._id);
  }

  const harnessIds = new Set<string>();
  for (const harness of bundle.harnesses) {
    registerUniqueId(harness._id, makeHarnessId(harness.harnessId), allIds, `evalHarness ${harness.harnessId}`);
    harnessIds.add(harness._id);
  }

  const { run } = bundle;
  registerUniqueId(run._id, makeRunDocId(run.runId), allIds, `evalRun ${run.runId}`);

  let passCount = 0;
  let agentFailCount = 0;
  let infraFailCount = 0;
  let anySkillsInstalled = false;
  const taskSlugs = new Set(taskIdToSlug.values());
  const experimentsSeen = new Set<string>();
  const gradedByExperiment = new Map<string, number>();
  const attemptCells = new Set<string>();

  for (const att of bundle.attempts) {
    check(att.run._ref === run._id, `Dangling run ref on ${att._id}`);
    const taskSlug = taskIdToSlug.get(att.task._ref);
    check(taskSlug !== undefined, `Dangling task ref on ${att._id}`);
    check(modelIds.has(att.model._ref), `Dangling model ref on ${att._id}`);
    check(harnessIds.has(att.harness._ref), `Dangling harness ref on ${att._id}`);

    const cellKey = `${att.experimentName}/${taskSlug}/${att.attemptNumber}`;
    check(
      att.attemptNumber <= run.runsPerTask && !attemptCells.has(cellKey),
      `Invalid or duplicate attempt cell "${cellKey}"`,
    );
    attemptCells.add(cellKey);
    registerUniqueId(
      att._id,
      makeAttemptDocId(run.runId, att.experimentName, taskSlug, att.attemptNumber),
      allIds,
      `evalAttempt ${cellKey}`,
    );

    if (att.skillsInstalled) anySkillsInstalled = true;
    experimentsSeen.add(att.experimentName);
    const prev = gradedByExperiment.get(att.experimentName) ?? 0;
    if (att.outcome === 'pass') {
      passCount++;
      gradedByExperiment.set(att.experimentName, prev + 1);
    } else if (att.outcome === 'agent') {
      agentFailCount++;
      gradedByExperiment.set(att.experimentName, prev + 1);
    } else {
      infraFailCount++;
      gradedByExperiment.set(att.experimentName, prev);
    }
  }

  const total = bundle.attempts.length;
  check(
    run.skillsRef === undefined || anySkillsInstalled,
    'skillsRef must be omitted when no attempt installed skills',
  );
  check(
    run.plannedCount === total &&
      run.completedCount === total &&
      run.passCount === passCount &&
      run.agentFailCount === agentFailCount &&
      run.infraFailCount === infraFailCount &&
      run.gradedCount === passCount + agentFailCount,
    `evalRun count mismatch (completed=${total}, pass=${passCount}, agent=${agentFailCount}, infra=${infraFailCount})`,
  );

  if (run.suite === 'weekly-v1') {
    check(
      taskSlugs.size === WEEKLY_V1_TASK_IDS.length && WEEKLY_V1_TASK_IDS.every((id) => taskSlugs.has(id)),
      'weekly-v1 suite must contain exact 8 tasks',
    );
    check(
      experimentsSeen.size === WEEKLY_V1_EXPERIMENTS.length &&
        WEEKLY_V1_EXPERIMENTS.every((exp) => experimentsSeen.has(exp)),
      'weekly-v1 suite must contain exact 4 lanes',
    );
    for (const exp of WEEKLY_V1_EXPERIMENTS) {
      for (const slug of WEEKLY_V1_TASK_IDS) {
        for (let num = 1; num <= run.runsPerTask; num++) {
          check(attemptCells.has(`${exp}/${slug}/${num}`), `weekly-v1 missing cell "${exp}/${slug}/${num}"`);
        }
      }
    }
  }

  const infraRatio = infraFailCount / run.plannedCount;
  check(
    infraRatio <= MAX_INFRA_FAILURE_RATIO,
    `Infra failure ratio ${(infraRatio * 100).toFixed(1)}% exceeds 20% threshold`,
  );
  for (const [exp, graded] of gradedByExperiment.entries()) {
    check(graded >= 1, `Lane "${exp}" has 0 graded attempts (outage block)`);
  }
  assertNoSecrets(JSON.stringify(bundle), env);
}
