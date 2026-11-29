#!/usr/bin/env node
/**
 * Build a verified publish bundle from a scripts/run.ts batch, export sanitized
 * public diagnostics, or publish a bundle atomically into Sanity.
 *
 *   node scripts/publish-sanity.ts prepare --run-dir DIR --out FILE --suite weekly-v1|smoke --trigger schedule|manual [--workflow-url URL]
 *   node scripts/publish-sanity.ts diagnostics --run-dir DIR --out-dir DIR
 *   node scripts/publish-sanity.ts publish --bundle FILE [--project-id ID] [--dataset NAME] [--dry-run]
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { attemptDir, GRADER_UNKNOWN, LABEL_ONLY_EVALS, readTranscript, totalTokens } from './export-results.ts';

export const DEFAULT_PROJECT_ID = 'f32zcp0u';
export const DEFAULT_DATASET = 'production';
export const SANITY_API_VERSION = '2025-02-19';
export const MAX_INFRA_FAILURE_RATIO = 0.2;

const REPO_URL = 'https://github.com/sanity-labs/agent-e2e-evals';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_AGENT_EVAL_VERSION =
  (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { devDependencies?: Record<string, string> })
    .devDependencies?.['@vercel/agent-eval'] ?? '2.6.0';

/** Sanity treats any `_id` containing a dot as private (not publicly readable). */
export const SAFE_DOC_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const EVAL_TIMEOUT_RE = /^Eval timed out after \d+s$/;
const COMMAND_TIMEOUT_RE = /\bCommand timed out after\b/i;
const GRADER_REFUSED_RE = /grader refused:/i;
const NPM_INSTALL_FAILED_RE = /npm install failed/i;
const NPM_CLIENT_NOT_FOUND_RE = /\b(?:E404|ETARGET)\b/i;
const NPM_REGISTRY_5XX_RE =
  /\bE503\b|(?:HTTP(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*5(?:00|02|03|04)\b|5(?:00|02|03|04)\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)/i;

export const OUTCOME_REASONS = {
  PASS: 'pass: typecheck and core checks passed',
  AGENT_FAILED: 'agent: typecheck or core check failed',
  AGENT_TIMEOUT: 'agent: timed out',
  INFRA_RATE_LIMIT: 'infra: provider rate limit (429)',
  INFRA_UPSTREAM_5XX: 'infra: provider upstream error (5xx)',
  INFRA_NETWORK: 'infra: network error',
  INFRA_SANDBOX: 'infra: sandbox startup error',
  INFRA_FIXTURE_INSTALL: 'infra: fixture dependency install error',
} as const;
const ALLOWED_OUTCOME_REASONS = new Set<string>(Object.values(OUTCOME_REASONS));

const INFRA_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?:HTTP(?:\s+status)?|status(?:\s+code)?|error(?:\s+code)?)\s*[:=]?\s*429\b|rate[_ -]?limit(?:ed| exceeded)?|too many requests/i,
    OUTCOME_REASONS.INFRA_RATE_LIMIT,
  ],
  [
    /(?:HTTP(?:\s+status)?|status(?:\s+code)?|error(?:\s+code)?)\s*[:=]?\s*5(?:00|02|03|04|29)\b|\b(?:bad gateway|service unavailable|gateway timeout|overloaded_error)\b/i,
    OUTCOME_REASONS.INFRA_UPSTREAM_5XX,
  ],
  [
    /\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b|socket hang up|fetch failed/i,
    OUTCOME_REASONS.INFRA_NETWORK,
  ],
  [
    /(?:docker|container|sandbox)\s+(?:failed|error|start|create|daemon|not running|exited)|Cannot connect to the Docker daemon|No space left on device/i,
    OUTCOME_REASONS.INFRA_SANDBOX,
  ],
];
const SECRET_PATTERNS = [
  /\bsk[A-Za-z0-9]{40,}\b/,
  /\b(?:sk-or-|sk-ant-|ghp_|ghs_|github_pat_)/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
];
const SECRET_ENV_NAMES =
  'SANITY_EVALS_WRITE_TOKEN SANITY_EVALS_DEPLOY_TOKEN SANITY_AUTH_TOKEN OPENROUTER_API_KEY OPENROUTER_EVALS_KEY GITHUB_TOKEN GH_TOKEN'.split(
    ' ',
  );

export type PublishOutcome = 'pass' | 'agent' | 'infra';
export type SuiteName = 'weekly-v1' | 'smoke';
export type TriggerName = 'schedule' | 'manual';
type TaskCategory = 'schema' | 'studio' | 'groq' | 'nextjs' | 'astro' | 'app-sdk' | 'migration' | 'typegen';
const ALLOWED_TASK_CATEGORIES = new Set<string>('schema studio groq nextjs astro app-sdk migration typegen'.split(' '));

const TASK_CATALOG: Record<string, readonly [string, TaskCategory, string]> = {
  'sanity-schema': [
    'Sanity Schema & Validation',
    'schema',
    'Author schema types and Studio validation rules including language-scoped slug uniqueness.',
  ],
  'sanity-singletons': [
    'Studio Singletons & Structure',
    'studio',
    'Configure singleton documents alongside shared document types in Sanity Studio structure.',
  ],
  'sanity-portable-text': [
    'Portable Text Schema',
    'schema',
    'Configure Portable Text schema fields with restricted styles, marks, annotations, and image alt text.',
  ],
  'sanity-draft-preview': [
    'Next.js Draft Preview',
    'nextjs',
    'Implement Next.js draft mode preview backed by Sanity perspectives.',
  ],
  'sanity-webhook': [
    'Webhook Signature Verification',
    'nextjs',
    'Verify signed Sanity webhook payloads and trigger on-demand revalidation.',
  ],
  'sanity-astro': ['Astro Content Integration', 'astro', 'Query and render Sanity content in an Astro site.'],
  'sanity-appsdk-read': [
    'App SDK Paginated Read',
    'app-sdk',
    'Build a paginated read view using @sanity/sdk-react hooks.',
  ],
  'sanity-groq-cursor': [
    'GROQ Cursor Pagination',
    'groq',
    'Write keyset cursor GROQ pagination with tie-breaks and undated items last.',
  ],
};
export const WEEKLY_V1_TASK_IDS = Object.keys(TASK_CATALOG);
export const WEEKLY_V1_EXPERIMENTS = [
  'claude-haiku-5.5-claude-code',
  'claude-sonnet-5.5-claude-code',
  'gpt-6.1-terra-codex',
  'gemini-4-hydrogen',
] as const;
const MODEL_CATALOG: Record<string, readonly [string, string]> = {
  'anthropic/claude-haiku-5.5': ['Claude Haiku 5.5', 'Anthropic'],
  'anthropic/claude-sonnet-5.5': ['Claude Sonnet 5.5', 'Anthropic'],
  'openai/gpt-6.1-terra': ['GPT-6.1 Terra', 'OpenAI'],
  'google/gemini-4-hydrogen': ['Gemini 4 Hydrogen', 'Google'],
};
const HARNESS_CATALOG: Record<string, readonly [string, string, string]> = {
  'openrouter/claude-code': ['claude-code', 'Claude Code', 'Anthropic Claude Code CLI routed through OpenRouter.'],
  'openrouter/codex': ['codex', 'Codex', 'OpenAI Codex CLI routed through OpenRouter.'],
  'vercel-ai-gateway/opencode': ['opencode', 'OpenCode', 'OpenCode CLI routed through OpenRouter.'],
};
const DOC_ALLOWED_KEYS: Record<string, ReadonlySet<string>> = {
  evalTask: new Set('_id _type taskId title description category active sourceUrl'.split(' ')),
  evalModel: new Set('_id _type modelId displayName provider active'.split(' ')),
  evalHarness: new Set('_id _type harnessId displayName description'.split(' ')),
  evalRun: new Set(
    '_id _type runId suite trigger startedAt endedAt gitCommit agentEvalVersion skillsRef runsPerTask workflowRunUrl openRouterUsageDeltaUsd plannedCount completedCount passCount agentFailCount infraFailCount gradedCount'.split(
      ' ',
    ),
  ),
  evalAttempt: new Set(
    '_id _type run task model harness experimentName attemptNumber outcome outcomeReason promptSha256 agentCliVersion verifier skillsInstalled skillUsed durationSeconds totalTokens estimatedCostUsd'.split(
      ' ',
    ),
  ),
};

interface ManifestAttempt {
  experiment: string;
  eval: string;
  run: number;
  promptSha256?: string;
  invocations: Array<{ status: string; seconds: number; costUsd?: number; error?: string }>;
  outputDir?: string;
  skipped?: string;
  error?: string;
}
interface Manifest {
  runId: string;
  gitCommit: string;
  gitDirty: boolean;
  skillsRef?: string;
  agentEvalVersion: string;
  evals?: string[];
  runsPerEval?: number;
  experiments: Array<{ name: string; agent: string; model: string; sandbox?: string }>;
  attempts: ManifestAttempt[];
  openRouterUsageAtStart: number | null;
  openRouterUsageAtEnd: number | null;
  stopped: string | null;
  startedAt: string;
  endedAt: string;
  stagingProjectsError?: string;
}
interface AttemptResultJson {
  status?: string;
  error?: string;
  verifier?: string;
  observedModel?: string;
  usage?: { totalTokens?: number; inputTokens?: number; outputTokens?: number; costUsd?: number };
  provenance?: { sandboxBackend?: string; agentCliVersion?: string };
  o11y?: { shellCommands?: unknown[]; totalTurns?: number; totalToolCalls?: number };
}

type SanityRef = { _type: 'reference'; _ref: string };
export interface PublishBundle {
  schemaVersion: 1;
  tasks: Array<{
    _id: string;
    _type: 'evalTask';
    taskId: string;
    title: string;
    description: string;
    category: TaskCategory;
    active: boolean;
    sourceUrl: string;
  }>;
  models: Array<{
    _id: string;
    _type: 'evalModel';
    modelId: string;
    displayName: string;
    provider: string;
    active: boolean;
  }>;
  harnesses: Array<{ _id: string; _type: 'evalHarness'; harnessId: string; displayName: string; description: string }>;
  run: {
    _id: string;
    _type: 'evalRun';
    runId: string;
    suite: SuiteName;
    trigger: TriggerName;
    startedAt: string;
    endedAt: string;
    gitCommit: string;
    agentEvalVersion: string;
    skillsRef?: string;
    runsPerTask: number;
    workflowRunUrl?: string;
    openRouterUsageDeltaUsd: number;
    plannedCount: number;
    completedCount: number;
    passCount: number;
    agentFailCount: number;
    infraFailCount: number;
    gradedCount: number;
  };
  attempts: Array<{
    _id: string;
    _type: 'evalAttempt';
    run: SanityRef;
    task: SanityRef;
    model: SanityRef;
    harness: SanityRef;
    experimentName: string;
    attemptNumber: number;
    outcome: PublishOutcome;
    outcomeReason: string;
    promptSha256: string;
    agentCliVersion?: string;
    verifier: 'separate';
    skillsInstalled: boolean;
    skillUsed?: boolean;
    durationSeconds?: number;
    totalTokens?: number;
    estimatedCostUsd?: number;
  }>;
}
export type SanityMutation =
  | { createIfNotExists: Record<string, unknown> }
  | { createOrReplace: Record<string, unknown> }
  | { patch: { id: string; set: Record<string, unknown>; unset?: string[] } };

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const isNonEmpty = (val: unknown): val is string => typeof val === 'string' && val.trim().length > 0;
const isFiniteNonNeg = (val: unknown): val is number => typeof val === 'number' && Number.isFinite(val) && val >= 0;
const isIsoDate = (val: unknown): val is string =>
  typeof val === 'string' && val.length >= 20 && !Number.isNaN(Date.parse(val));
const isHttpUrl = (val: unknown): val is string => {
  try {
    return typeof val === 'string' && ['https:', 'http:'].includes(new URL(val).protocol);
  } catch {
    return false;
  }
};
const sanitizeSeg = (raw: string) =>
  raw
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
const normalizeModelId = (raw: string) => (raw.startsWith('openrouter/') ? raw.slice('openrouter/'.length) : raw);
const makeDocId = (prefix: string, seg: string, ctx: string) => {
  const id = `${prefix}-${seg}`;
  check(SAFE_DOC_ID_RE.test(id), `Invalid Sanity _id for ${ctx}: "${id}"`);
  return id;
};
const makeTaskId = (slug: string) => makeDocId('evalTask', sanitizeSeg(slug), `task ${slug}`);
const makeModelId = (id: string) => makeDocId('evalModel', sanitizeSeg(normalizeModelId(id)), `model ${id}`);
const makeHarnessId = (id: string) =>
  makeDocId('evalHarness', HARNESS_CATALOG[id]?.[0] ?? sanitizeSeg(id), `harness ${id}`);
const makeRunDocId = (runId: string) => {
  check(SAFE_DOC_ID_RE.test(runId), `Invalid manifest.runId: "${runId}"`);
  return makeDocId('evalRun', runId, `run ${runId}`);
};
const makeAttemptDocId = (runId: string, exp: string, ev: string, num: number) =>
  makeDocId(
    'evalAttempt',
    `${runId.slice(0, 40)}-${createHash('sha256').update(`${exp}/${ev}/${num}`).digest('hex').slice(0, 12)}`,
    `attempt ${exp}/${ev}/${num}`,
  );
const byId = (left: { _id: string }, right: { _id: string }) => left._id.localeCompare(right._id);

function assertWithinRoot(rootReal: string, filePath: string): void {
  const rel = relative(rootReal, realpathSync(filePath));
  check(
    rel !== '' && !rel.startsWith('..') && !isAbsolute(rel),
    `Path escapes batch directory via symlink: ${filePath}`,
  );
}

function resolveAttemptRunDir(batchDir: string, runId: string, outputDir: string, evalName: string): string {
  const root = resolve(batchDir);
  check(!isAbsolute(outputDir) || outputDir.includes(`/${runId}/`), `outputDir escapes batch directory: ${outputDir}`);
  const runDir = resolve(attemptDir(root, runId, outputDir), evalName, 'run-1');
  const rel = relative(root, runDir);
  check(rel !== '' && !rel.startsWith('..') && !isAbsolute(rel), `outputDir escapes batch directory: ${outputDir}`);
  return runDir;
}

function readAttemptArtifacts(
  batchDir: string,
  rootReal: string,
  runId: string,
  outputDir: string | undefined,
  evalName: string,
) {
  if (!outputDir)
    return {
      result: undefined,
      evalTxt: undefined,
      transcript: { tokens: null, skillUsed: null },
      transcriptHasBytes: false,
    };
  const runDir = resolveAttemptRunDir(batchDir, runId, outputDir, evalName);
  const readSafe = (filePath: string) => {
    if (!existsSync(filePath)) return undefined;
    assertWithinRoot(rootReal, filePath);
    return readFileSync(filePath, 'utf8');
  };
  const resultRaw = readSafe(join(runDir, 'result.json'));
  const evalTxt = readSafe(join(runDir, 'outputs', 'eval.txt'));
  const transcriptPath = join(runDir, 'transcript-raw.jsonl');
  const transcriptExists = existsSync(transcriptPath);
  if (transcriptExists) assertWithinRoot(rootReal, transcriptPath);
  return {
    result: resultRaw ? (JSON.parse(resultRaw) as AttemptResultJson) : undefined,
    evalTxt,
    transcript: transcriptExists ? readTranscript(runDir) : { tokens: null, skillUsed: null },
    transcriptHasBytes: transcriptExists && statSync(transcriptPath).size > 0,
  };
}

/** Strict vitest summary: >=1 Tests line, zero failed/skipped/todo, >=1 passed on final line, zero Test Files failures/skips, no Errors N. */
function vitestPassedStrict(output: string): boolean {
  const clean = stripVTControlCharacters(output);
  if (/^\s*Errors\s+[1-9]\d*/m.test(clean)) return false;
  const testsLines = [...clean.matchAll(/^\s*Tests\s+(.*)$/gm)].map((match) => match[1] ?? '');
  if (testsLines.length === 0 || testsLines.some((line) => /\b\d+ (?:failed|skipped|todo)\b/.test(line))) return false;
  if (!/\b[1-9]\d* passed\b/.test(testsLines.at(-1)!)) return false;
  return ![...clean.matchAll(/^\s*Test Files\s+(.*)$/gm)].some((match) =>
    /\b\d+ (?:failed|skipped)\b/.test(match[1] ?? ''),
  );
}

/** Strict publish-gate classifier; any ambiguity fails closed as `unknown`. */
export function classifyAttemptForPublish(input: {
  result: AttemptResultJson | undefined;
  attemptError: string | undefined;
  invocationError: string | undefined;
  evalTxt: string | undefined;
  transcriptHasBytes: boolean;
}): { outcome: PublishOutcome | 'unknown'; reason: string } {
  const { result, attemptError, invocationError, evalTxt, transcriptHasBytes } = input;
  const testsRan = evalTxt !== undefined && evalTxt.trim().length > 0;
  const rawError = result?.error ?? attemptError ?? invocationError ?? '';

  if (GRADER_REFUSED_RE.test(rawError)) return { outcome: 'unknown', reason: 'grader refused verification' };
  if (COMMAND_TIMEOUT_RE.test(rawError)) return { outcome: 'unknown', reason: 'sandbox command timed out' };
  if (testsRan && GRADER_UNKNOWN.test(stripVTControlCharacters(evalTxt)))
    return { outcome: 'unknown', reason: 'grader reported UNKNOWN' };
  if (result?.status === 'passed') {
    if (!testsRan) return { outcome: 'unknown', reason: 'saved as passed without outputs/eval.txt' };
    if (!vitestPassedStrict(evalTxt))
      return { outcome: 'unknown', reason: 'vitest summary did not cleanly pass all tests' };
    return { outcome: 'pass', reason: OUTCOME_REASONS.PASS };
  }
  if (EVAL_TIMEOUT_RE.test((result?.error ?? '').trim()) || EVAL_TIMEOUT_RE.test((invocationError ?? '').trim()))
    return { outcome: 'agent', reason: OUTCOME_REASONS.AGENT_TIMEOUT };
  if (testsRan) {
    if (!result || result.status !== 'failed')
      return { outcome: 'unknown', reason: 'eval.txt without failed result.json' };
    return { outcome: 'agent', reason: OUTCOME_REASONS.AGENT_FAILED };
  }
  if (!rawError.trim()) return { outcome: 'unknown', reason: 'no test output and no error string' };
  const agentRan =
    transcriptHasBytes ||
    Boolean(result?.provenance?.agentCliVersion) ||
    Boolean(result?.observedModel) ||
    (result?.o11y?.shellCommands?.length ?? 0) > 0 ||
    (result?.o11y?.totalTurns ?? 0) > 0 ||
    (result?.o11y?.totalToolCalls ?? 0) > 0 ||
    (totalTokens(result?.usage) ?? 0) > 0 ||
    (result?.usage?.costUsd ?? 0) > 0;
  if (agentRan) return { outcome: 'unknown', reason: 'agent ran but produced no grading output' };

  if (NPM_INSTALL_FAILED_RE.test(rawError)) {
    return !NPM_CLIENT_NOT_FOUND_RE.test(rawError) && NPM_REGISTRY_5XX_RE.test(rawError)
      ? { outcome: 'infra', reason: OUTCOME_REASONS.INFRA_FIXTURE_INSTALL }
      : { outcome: 'unknown', reason: 'npm install failed outside pre-agent registry 5xx allowlist' };
  }
  for (const [pattern, reason] of INFRA_PATTERNS) if (pattern.test(rawError)) return { outcome: 'infra', reason };
  return { outcome: 'unknown', reason: 'unclassified pre-test failure' };
}

export function assertNoSecrets(serialized: string, env: NodeJS.ProcessEnv = process.env): void {
  for (const pat of SECRET_PATTERNS)
    check(!pat.test(serialized), `Secret scan failed: matched pattern (${pat.source})`);
  for (const name of SECRET_ENV_NAMES) {
    const val = env[name]?.trim();
    check(!val || val.length < 8 || !serialized.includes(val), `Secret scan failed: contains ${name}`);
  }
}

function assertDocShape(doc: unknown, typeName: string, expectedId: string, allIds: Set<string>, ctx: string): void {
  const obj = doc as Record<string, unknown> | undefined;
  check(obj && typeof obj === 'object' && obj._type === typeName, `Invalid ${typeName} document`);
  for (const key of Object.keys(obj))
    check(DOC_ALLOWED_KEYS[typeName]!.has(key), `Disallowed field "${key}" on ${typeName} "${String(obj._id ?? '')}"`);
  const id = obj._id;
  check(
    typeof id === 'string' && SAFE_DOC_ID_RE.test(id) && id === expectedId,
    `Invalid _id "${String(id)}" for ${ctx}`,
  );
  check(!allIds.has(id), `Duplicate _id "${id}" (${ctx})`);
  allIds.add(id);
}

function checkRef(ref: SanityRef | undefined, allowed: ReadonlySet<string>, ctx: string): void {
  check(
    ref?._type === 'reference' &&
      typeof ref._ref === 'string' &&
      allowed.has(ref._ref) &&
      SAFE_DOC_ID_RE.test(ref._ref),
    `Invalid or dangling ${ctx}`,
  );
}

/** Independently validates a PublishBundle (called by both `prepare` and `publish`). */
export function validatePublishBundle(bundle: PublishBundle, env: NodeJS.ProcessEnv = process.env): void {
  check(
    bundle?.schemaVersion === 1 &&
      [bundle.tasks, bundle.models, bundle.harnesses, bundle.attempts].every(Array.isArray) &&
      bundle.run &&
      typeof bundle.run === 'object',
    'Invalid publish bundle structure',
  );

  const allIds = new Set<string>();
  const taskIdToSlug = new Map<string, string>();
  for (const task of bundle.tasks) {
    check(
      typeof task?.taskId === 'string' && task.taskId in TASK_CATALOG && !LABEL_ONLY_EVALS.has(task.taskId),
      `Disallowed task "${String(task?.taskId)}"`,
    );
    assertDocShape(task, 'evalTask', makeTaskId(task.taskId), allIds, `evalTask ${task.taskId}`);
    check(
      isNonEmpty(task.title) &&
        isNonEmpty(task.description) &&
        ALLOWED_TASK_CATEGORIES.has(task.category) &&
        typeof task.active === 'boolean' &&
        task.sourceUrl === `${REPO_URL}/tree/main/evals/${task.taskId}`,
      `Invalid catalog fields on evalTask ${task.taskId}`,
    );
    taskIdToSlug.set(task._id, task.taskId);
  }
  const modelIds = new Set(
    bundle.models.map((model) => {
      check(
        typeof model?.modelId === 'string' && model.modelId in MODEL_CATALOG,
        `Unknown model "${String(model?.modelId)}"`,
      );
      assertDocShape(model, 'evalModel', makeModelId(model.modelId), allIds, `evalModel ${model.modelId}`);
      check(
        isNonEmpty(model.displayName) && isNonEmpty(model.provider) && typeof model.active === 'boolean',
        `Invalid catalog fields on evalModel ${model.modelId}`,
      );
      return model._id;
    }),
  );
  const harnessIds = new Set(
    bundle.harnesses.map((harness) => {
      check(
        typeof harness?.harnessId === 'string' && harness.harnessId in HARNESS_CATALOG,
        `Unknown harness "${String(harness?.harnessId)}"`,
      );
      assertDocShape(
        harness,
        'evalHarness',
        makeHarnessId(harness.harnessId),
        allIds,
        `evalHarness ${harness.harnessId}`,
      );
      check(
        isNonEmpty(harness.displayName) && isNonEmpty(harness.description),
        `Invalid catalog fields on evalHarness ${harness.harnessId}`,
      );
      return harness._id;
    }),
  );

  const { run } = bundle;
  assertDocShape(run, 'evalRun', makeRunDocId(run.runId), allIds, `evalRun ${run.runId}`);
  const runOk =
    (run.suite === 'weekly-v1' || run.suite === 'smoke') &&
    (run.trigger === 'schedule' || run.trigger === 'manual') &&
    isIsoDate(run.startedAt) &&
    isIsoDate(run.endedAt) &&
    Date.parse(run.endedAt) >= Date.parse(run.startedAt) &&
    GIT_SHA_RE.test(run.gitCommit) &&
    run.agentEvalVersion === EXPECTED_AGENT_EVAL_VERSION &&
    Number.isInteger(run.runsPerTask) &&
    run.runsPerTask >= 1 &&
    (run.workflowRunUrl === undefined || isHttpUrl(run.workflowRunUrl)) &&
    isFiniteNonNeg(run.openRouterUsageDeltaUsd);
  check(runOk, `Invalid metadata on evalRun ${run._id}`);
  check(bundle.attempts.length > 0, 'Publish bundle contains zero attempts');

  let passCount = 0;
  let agentFailCount = 0;
  let infraFailCount = 0;
  let anySkillsInstalled = false;
  const taskIds = new Set(taskIdToSlug.keys());
  const taskSlugs = new Set(taskIdToSlug.values());
  const runIdSet = new Set([run._id]);
  const experimentsSeen = new Set<string>();
  const gradedByExperiment = new Map<string, number>();
  const attemptCells = new Set<string>();

  for (const att of bundle.attempts) {
    checkRef(att?.run, runIdSet, `run ref on ${String(att?._id)}`);
    checkRef(att?.task, taskIds, `task ref on ${String(att?._id)}`);
    checkRef(att?.model, modelIds, `model ref on ${String(att?._id)}`);
    checkRef(att?.harness, harnessIds, `harness ref on ${String(att?._id)}`);
    const taskSlug = taskIdToSlug.get(att.task._ref)!;
    const cellKey = `${att.experimentName}/${taskSlug}/${att.attemptNumber}`;
    check(
      isNonEmpty(att.experimentName) &&
        Number.isInteger(att.attemptNumber) &&
        att.attemptNumber >= 1 &&
        att.attemptNumber <= run.runsPerTask &&
        !attemptCells.has(cellKey),
      `Invalid or duplicate attempt cell "${cellKey}"`,
    );
    attemptCells.add(cellKey);
    assertDocShape(
      att,
      'evalAttempt',
      makeAttemptDocId(run.runId, att.experimentName, taskSlug, att.attemptNumber),
      allIds,
      `evalAttempt ${cellKey}`,
    );
    const attOk =
      att.verifier === 'separate' &&
      SHA256_HEX_RE.test(att.promptSha256) &&
      ALLOWED_OUTCOME_REASONS.has(att.outcomeReason) &&
      typeof att.skillsInstalled === 'boolean' &&
      (att.skillUsed === undefined || typeof att.skillUsed === 'boolean') &&
      (att.durationSeconds === undefined || isFiniteNonNeg(att.durationSeconds)) &&
      (att.totalTokens === undefined || (Number.isInteger(att.totalTokens) && att.totalTokens >= 0)) &&
      (att.estimatedCostUsd === undefined || isFiniteNonNeg(att.estimatedCostUsd)) &&
      (att.agentCliVersion === undefined || isNonEmpty(att.agentCliVersion));
    check(attOk, `Invalid fields on evalAttempt ${att._id}`);
    if (att.skillsInstalled) anySkillsInstalled = true;
    experimentsSeen.add(att.experimentName);
    const prev = gradedByExperiment.get(att.experimentName) ?? 0;
    if (att.outcome === 'pass') {
      check(att.outcomeReason === OUTCOME_REASONS.PASS, `Mismatched outcomeReason on ${att._id}`);
      passCount++;
      gradedByExperiment.set(att.experimentName, prev + 1);
    } else if (att.outcome === 'agent') {
      check(
        att.outcomeReason === OUTCOME_REASONS.AGENT_FAILED || att.outcomeReason === OUTCOME_REASONS.AGENT_TIMEOUT,
        `Mismatched outcomeReason on ${att._id}`,
      );
      agentFailCount++;
      gradedByExperiment.set(att.experimentName, prev + 1);
    } else {
      check(att.outcome === 'infra' && att.outcomeReason.startsWith('infra: '), `Invalid outcome on ${att._id}`);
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
    for (const exp of WEEKLY_V1_EXPERIMENTS)
      for (const slug of WEEKLY_V1_TASK_IDS)
        for (let num = 1; num <= run.runsPerTask; num++)
          check(attemptCells.has(`${exp}/${slug}/${num}`), `weekly-v1 missing cell "${exp}/${slug}/${num}"`);
  }
  const infraRatio = infraFailCount / run.plannedCount;
  check(
    infraRatio <= MAX_INFRA_FAILURE_RATIO,
    `Infra failure ratio ${(infraRatio * 100).toFixed(1)}% exceeds 20% threshold`,
  );
  for (const [exp, graded] of gradedByExperiment.entries())
    check(graded >= 1, `Lane "${exp}" has 0 graded attempts (outage block)`);
  assertNoSecrets(JSON.stringify(bundle), env);
}

function loadManifest(runDir: string): { batchDir: string; rootReal: string; manifest: Manifest } {
  const batchDir = resolve(runDir);
  check(existsSync(batchDir), `Run directory does not exist: ${batchDir}`);
  const rootReal = realpathSync(batchDir);
  const manifestPath = join(batchDir, 'manifest.json');
  check(existsSync(manifestPath), `Missing manifest.json in ${batchDir}`);
  assertWithinRoot(rootReal, manifestPath);
  return { batchDir, rootReal, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest };
}

export function preparePublishBundle(options: {
  runDir: string;
  suite: SuiteName;
  trigger: TriggerName;
  workflowRunUrl?: string;
  env?: NodeJS.ProcessEnv;
}): PublishBundle {
  const { runDir, suite, trigger, workflowRunUrl, env = process.env } = options;
  const { batchDir, rootReal, manifest } = loadManifest(runDir);
  check(manifest.gitDirty === false, 'Refusing to publish: manifest.gitDirty is not false');
  check(manifest.stopped === null, `Refusing to publish truncated batch: manifest.stopped = "${manifest.stopped}"`);
  const { openRouterUsageAtStart: usageStart, openRouterUsageAtEnd: usageEnd } = manifest;
  check(
    typeof usageStart === 'number' &&
      Number.isFinite(usageStart) &&
      typeof usageEnd === 'number' &&
      Number.isFinite(usageEnd),
    'Refusing to publish: OpenRouter start/end usage is missing or non-finite',
  );
  const evalNames = manifest.evals ?? [];
  const runsPerEval = manifest.runsPerEval ?? 0;
  check(
    evalNames.length > 0 && manifest.experiments.length > 0 && Number.isInteger(runsPerEval) && runsPerEval >= 1,
    'Manifest missing evals, experiments, or runsPerEval',
  );

  const runDocId = makeRunDocId(manifest.runId);
  const experimentByName = new Map<string, Manifest['experiments'][number]>();
  const expectedCells = new Set<string>();
  for (const exp of manifest.experiments) {
    check(!experimentByName.has(exp.name), `Duplicate experiment "${exp.name}"`);
    check(exp.sandbox === 'docker', `Experiment "${exp.name}" sandbox "${String(exp.sandbox)}" !== "docker"`);
    experimentByName.set(exp.name, exp);
    for (const ev of evalNames)
      for (let num = 1; num <= runsPerEval; num++) expectedCells.add(`${exp.name}/${ev}/${num}`);
  }

  const taskDocs = new Map<string, PublishBundle['tasks'][number]>();
  const modelDocs = new Map<string, PublishBundle['models'][number]>();
  const harnessDocs = new Map<string, PublishBundle['harnesses'][number]>();
  const attemptDocs: PublishBundle['attempts'] = [];
  const seenCells = new Set<string>();
  const blockingIssues: string[] = [];
  let passCount = 0;
  let agentFailCount = 0;
  let infraFailCount = 0;
  let anySkillsInstalled = false;

  for (const attempt of manifest.attempts) {
    const cellKey = `${attempt.experiment}/${attempt.eval}/${attempt.run}`;
    const invCount = Array.isArray(attempt.invocations) ? attempt.invocations.length : -1;
    const preErr =
      (seenCells.has(cellKey) && 'duplicate attempt') ||
      (!expectedCells.has(cellKey) && 'unexpected attempt') ||
      (attempt.skipped && `skipped (${attempt.skipped})`) ||
      (!(attempt.eval in TASK_CATALOG) && 'eval not allowed') ||
      (invCount > 1 && `expected 1 invocation (no silent retries), got ${invCount}`) ||
      (invCount === 0 && !attempt.error && 'expected 1 invocation, got 0 without attempt error') ||
      (invCount < 0 && 'missing invocations array') ||
      ((!attempt.promptSha256 || !SHA256_HEX_RE.test(attempt.promptSha256)) && 'invalid promptSha256');
    seenCells.add(cellKey);
    if (preErr) {
      blockingIssues.push(`${cellKey}: ${preErr}`);
      continue;
    }

    let artifacts: ReturnType<typeof readAttemptArtifacts>;
    try {
      artifacts = readAttemptArtifacts(batchDir, rootReal, manifest.runId, attempt.outputDir, attempt.eval);
    } catch (error) {
      blockingIssues.push(`${cellKey}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const { result, evalTxt, transcript, transcriptHasBytes } = artifacts;
    const testsRan = evalTxt !== undefined && evalTxt.trim().length > 0;
    const verErr =
      (invCount === 0 && (result !== undefined || testsRan) && '0 invocations but saved artifacts exist') ||
      (invCount === 1 && result === undefined && 'missing result.json') ||
      (result?.verifier !== undefined &&
        result.verifier !== 'separate' &&
        `verifier "${String(result.verifier)}" !== "separate"`) ||
      (result?.provenance?.sandboxBackend !== undefined &&
        result.provenance.sandboxBackend !== 'docker' &&
        `sandboxBackend "${String(result.provenance.sandboxBackend)}" !== "docker"`) ||
      ((result?.status === 'passed' || testsRan) &&
        (result?.verifier !== 'separate' || result?.provenance?.sandboxBackend !== 'docker') &&
        'graded attempt missing verifier="separate" or sandboxBackend="docker"');
    if (verErr) {
      blockingIssues.push(`${cellKey}: ${verErr}`);
      continue;
    }

    const expMeta = experimentByName.get(attempt.experiment)!;
    const invocation = attempt.invocations[0];
    const cls = classifyAttemptForPublish({
      result,
      attemptError: attempt.error,
      invocationError: invocation?.error,
      evalTxt,
      transcriptHasBytes,
    });
    const modelId = normalizeModelId(expMeta.model);
    const modelMeta = MODEL_CATALOG[modelId];
    const harnessMeta = HARNESS_CATALOG[expMeta.agent];
    if (cls.outcome === 'unknown' || !modelMeta || !harnessMeta) {
      blockingIssues.push(
        `${cellKey}: ${cls.outcome === 'unknown' ? `unknown (${cls.reason})` : !modelMeta ? `unknown model "${modelId}"` : `unknown harness "${expMeta.agent}"`}`,
      );
      continue;
    }

    if (cls.outcome === 'pass') passCount++;
    else if (cls.outcome === 'agent') agentFailCount++;
    else infraFailCount++;

    const taskDocId = makeTaskId(attempt.eval);
    const [title, category, description] = TASK_CATALOG[attempt.eval]!;
    if (!taskDocs.has(taskDocId))
      taskDocs.set(taskDocId, {
        _id: taskDocId,
        _type: 'evalTask',
        taskId: attempt.eval,
        title,
        description,
        category,
        active: true,
        sourceUrl: `${REPO_URL}/tree/main/evals/${attempt.eval}`,
      });
    const modelDocId = makeModelId(modelId);
    if (!modelDocs.has(modelDocId))
      modelDocs.set(modelDocId, {
        _id: modelDocId,
        _type: 'evalModel',
        modelId,
        displayName: modelMeta[0],
        provider: modelMeta[1],
        active: true,
      });
    const harnessDocId = makeHarnessId(expMeta.agent);
    if (!harnessDocs.has(harnessDocId))
      harnessDocs.set(harnessDocId, {
        _id: harnessDocId,
        _type: 'evalHarness',
        harnessId: expMeta.agent,
        displayName: harnessMeta[1],
        description: harnessMeta[2],
      });

    const skillsInstalled = attempt.experiment.endsWith('-skills');
    if (skillsInstalled) anySkillsInstalled = true;
    const tokens = totalTokens(result?.usage) ?? transcript.tokens;
    const durationSeconds = isFiniteNonNeg(invocation?.seconds) ? Number(invocation.seconds.toFixed(2)) : undefined;
    const estimatedCostUsd = isFiniteNonNeg(invocation?.costUsd) ? Number(invocation.costUsd.toFixed(6)) : undefined;
    const agentCliVersion = isNonEmpty(result?.provenance?.agentCliVersion)
      ? result.provenance.agentCliVersion.trim()
      : undefined;

    attemptDocs.push({
      _id: makeAttemptDocId(manifest.runId, attempt.experiment, attempt.eval, attempt.run),
      _type: 'evalAttempt',
      run: { _type: 'reference', _ref: runDocId },
      task: { _type: 'reference', _ref: taskDocId },
      model: { _type: 'reference', _ref: modelDocId },
      harness: { _type: 'reference', _ref: harnessDocId },
      experimentName: attempt.experiment,
      attemptNumber: attempt.run,
      outcome: cls.outcome,
      outcomeReason: cls.reason,
      promptSha256: attempt.promptSha256!,
      ...(agentCliVersion !== undefined ? { agentCliVersion } : {}),
      verifier: 'separate',
      skillsInstalled,
      ...(transcript.skillUsed !== null ? { skillUsed: transcript.skillUsed } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(tokens !== null && Number.isFinite(tokens) && tokens >= 0 ? { totalTokens: Math.round(tokens) } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    });
  }

  for (const cell of expectedCells) if (!seenCells.has(cell)) blockingIssues.push(`${cell}: missing planned attempt`);
  check(
    blockingIssues.length === 0,
    `Publish gate blocked (${blockingIssues.length} issue(s)):\n- ${blockingIssues.join('\n- ')}`,
  );

  const bundle: PublishBundle = {
    schemaVersion: 1,
    tasks: [...taskDocs.values()].sort(byId),
    models: [...modelDocs.values()].sort(byId),
    harnesses: [...harnessDocs.values()].sort(byId),
    run: {
      _id: runDocId,
      _type: 'evalRun',
      runId: manifest.runId,
      suite,
      trigger,
      startedAt: manifest.startedAt,
      endedAt: manifest.endedAt,
      gitCommit: manifest.gitCommit,
      agentEvalVersion: manifest.agentEvalVersion,
      ...(anySkillsInstalled && manifest.skillsRef ? { skillsRef: manifest.skillsRef } : {}),
      runsPerTask: runsPerEval,
      ...(workflowRunUrl ? { workflowRunUrl } : {}),
      openRouterUsageDeltaUsd: Number((usageEnd - usageStart).toFixed(6)),
      plannedCount: expectedCells.size,
      completedCount: attemptDocs.length,
      passCount,
      agentFailCount,
      infraFailCount,
      gradedCount: passCount + agentFailCount,
    },
    attempts: attemptDocs.sort(byId),
  };
  validatePublishBundle(bundle, env);
  return bundle;
}

/** Copies allowlisted manifest.json, report.json, and regular-file outputs/eval.txt for public workflow artifacts. */
export function writeSanitizedDiagnostics(runDir: string, outDir: string): { evalTxtCount: number } {
  const { batchDir, rootReal, manifest } = loadManifest(runDir);
  const destDir = resolve(outDir);
  mkdirSync(destDir, { recursive: true });
  const REDACTED = '[redacted in public artifact]';
  const sanitizedManifest = {
    runId: manifest.runId,
    gitCommit: manifest.gitCommit,
    gitDirty: manifest.gitDirty,
    ...(manifest.skillsRef !== undefined ? { skillsRef: manifest.skillsRef } : {}),
    agentEvalVersion: manifest.agentEvalVersion,
    ...(manifest.evals !== undefined ? { evals: manifest.evals } : {}),
    ...(manifest.runsPerEval !== undefined ? { runsPerEval: manifest.runsPerEval } : {}),
    experiments: (manifest.experiments ?? []).map(({ name, agent, model, sandbox }) => ({
      name,
      agent,
      model,
      ...(sandbox !== undefined ? { sandbox } : {}),
    })),
    openRouterUsageAtStart: manifest.openRouterUsageAtStart,
    openRouterUsageAtEnd: manifest.openRouterUsageAtEnd,
    stopped: manifest.stopped !== null && manifest.stopped !== undefined ? REDACTED : null,
    startedAt: manifest.startedAt,
    endedAt: manifest.endedAt,
    ...(manifest.stagingProjectsError !== undefined ? { stagingProjectsError: REDACTED } : {}),
    attempts: (manifest.attempts ?? []).map((att) => ({
      experiment: att.experiment,
      eval: att.eval,
      run: att.run,
      ...(att.promptSha256 !== undefined ? { promptSha256: att.promptSha256 } : {}),
      ...(att.outputDir !== undefined ? { outputDir: att.outputDir } : {}),
      ...(att.skipped !== undefined ? { skipped: REDACTED } : {}),
      ...(att.error !== undefined ? { error: REDACTED } : {}),
      invocations: (att.invocations ?? []).map((inv) => ({
        status: inv.status,
        seconds: inv.seconds,
        ...(inv.costUsd !== undefined ? { costUsd: inv.costUsd } : {}),
        ...(inv.error !== undefined ? { error: REDACTED } : {}),
      })),
    })),
  };
  writeFileSync(join(destDir, 'manifest.json'), `${JSON.stringify(sanitizedManifest, null, 2)}\n`);

  const reportPath = join(batchDir, 'report.json');
  if (existsSync(reportPath) && lstatSync(reportPath).isFile()) {
    assertWithinRoot(rootReal, reportPath);
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
    const rawRows = Array.isArray(report.rows) ? (report.rows as Array<Record<string, unknown>>) : [];
    const rawAttempts = Array.isArray(report.attempts) ? (report.attempts as Array<Record<string, unknown>>) : [];
    const sanitizedReport = {
      runId: report.runId,
      gitCommit: report.gitCommit,
      gitDirty: report.gitDirty,
      agentEvalVersion: report.agentEvalVersion,
      experiments: sanitizedManifest.experiments,
      stopped: report.stopped !== null && report.stopped !== undefined ? REDACTED : null,
      skipped: report.skipped,
      incomplete: report.incomplete,
      valid: report.valid,
      openRouterUsageDeltaUsd: report.openRouterUsageDeltaUsd,
      rows: rawRows.map((row) => ({
        group: row.group,
        planned: row.planned,
        saved: row.saved,
        completed: row.completed,
        pass: row.pass,
        graded: row.graded,
        wilson95: row.wilson95,
        agent: row.agent,
        infra: row.infra,
        infraFailures: Array.isArray(row.infraFailures)
          ? (row.infraFailures as Array<{ run?: unknown }>).map(({ run }) => ({ run }))
          : [],
        unknown: row.unknown,
        meanSeconds: row.meanSeconds,
        meanOpenCodeEstUsd: row.meanOpenCodeEstUsd,
        meanTokens: row.meanTokens,
        costUsd: row.costUsd,
        tokens: row.tokens,
        seconds: row.seconds,
        skillsInstalled: row.skillsInstalled,
        skillUsed: row.skillUsed,
        skillUsedKnown: row.skillUsedKnown,
        filesCaptured: row.filesCaptured,
        retriedAttempts: row.retriedAttempts,
      })),
      attempts: rawAttempts.map((att) => ({
        experiment: att.experiment,
        eval: att.eval,
        run: att.run,
        outcome: att.outcome,
        invocations: att.invocations,
        seconds: att.seconds,
        tokens: att.tokens,
        openCodeEstUsd: att.openCodeEstUsd,
        skillUsed: att.skillUsed,
        filesCaptured: att.filesCaptured,
      })),
    };
    writeFileSync(join(destDir, 'report.json'), `${JSON.stringify(sanitizedReport, null, 2)}\n`);
  }

  let evalTxtCount = 0;
  for (const att of manifest.attempts ?? []) {
    if (!att.outputDir) continue;
    try {
      const evalPath = join(
        resolveAttemptRunDir(batchDir, manifest.runId, att.outputDir, att.eval),
        'outputs',
        'eval.txt',
      );
      if (!existsSync(evalPath) || !lstatSync(evalPath).isFile()) continue;
      assertWithinRoot(rootReal, evalPath);
      const target = join(destDir, relative(batchDir, evalPath));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(evalPath, target);
      evalTxtCount++;
    } catch {
      /* skip malformed/escaping paths */
    }
  }
  return { evalTxtCount };
}

/** Builds one atomic Sanity mutation array (catalog createIfNotExists, evalRun patch preserving notes, attempts after run). */
export function buildSanityTransaction(bundle: PublishBundle): { transactionId: string; mutations: SanityMutation[] } {
  const mutations: SanityMutation[] = [
    ...bundle.tasks.map((task) => ({ createIfNotExists: { ...task } })),
    ...bundle.models.map((model) => ({ createIfNotExists: { ...model } })),
    ...bundle.harnesses.map((harness) => ({ createIfNotExists: { ...harness } })),
  ];
  const { _id, _type, ...machineFields } = bundle.run;
  const unset = ['skillsRef', 'workflowRunUrl'].filter((field) => !(field in machineFields));
  mutations.push(
    { createIfNotExists: { _id, _type } },
    { patch: { id: _id, set: { ...machineFields }, ...(unset.length > 0 ? { unset } : {}) } },
  );
  for (const att of bundle.attempts) mutations.push({ createOrReplace: { ...att } });
  return {
    transactionId: `evals-${createHash('sha256').update(JSON.stringify(mutations)).digest('hex').slice(0, 32)}`,
    mutations,
  };
}

export async function publishBundleToSanity(options: {
  bundle: PublishBundle;
  projectId?: string;
  dataset?: string;
  token?: string;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}) {
  const {
    bundle,
    projectId = DEFAULT_PROJECT_ID,
    dataset = DEFAULT_DATASET,
    token,
    dryRun = false,
    env = process.env,
    fetchImpl = fetch,
    sleepImpl = (ms) => new Promise((done) => setTimeout(done, ms)),
  } = options;
  validatePublishBundle(bundle, env);
  const { transactionId, mutations } = buildSanityTransaction(bundle);
  const body = JSON.stringify({ transactionId, mutations });
  assertNoSecrets(body, env);
  const payloadBytes = Buffer.byteLength(body, 'utf8');
  if (dryRun)
    return { transactionId, mutationCount: mutations.length, payloadBytes, dryRun: true, alreadyCommitted: false };

  const authToken = token?.trim();
  check(authToken, 'Missing SANITY_EVALS_WRITE_TOKEN for publish');
  const base = `https://${projectId}.api.sanity.io/v${SANITY_API_VERSION}/data`;
  const auth = { Authorization: `Bearer ${authToken}` };

  for (let attempt = 1; attempt <= 3; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(`${base}/mutate/${dataset}?visibility=sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body,
      });
    } catch (error) {
      if (attempt < 3) {
        await sleepImpl(500 * 2 ** (attempt - 1));
        continue;
      }
      throw new Error(`Sanity mutate network error after 3 attempts: ${String(error)}`);
    }
    if (response.ok)
      return { transactionId, mutationCount: mutations.length, payloadBytes, dryRun: false, alreadyCommitted: false };
    if (response.status === 409) {
      const checkRes = await fetchImpl(`${base}/doc/${dataset}/${encodeURIComponent(bundle.run._id)}`, {
        method: 'GET',
        headers: auth,
      });
      const stored = checkRes.ok
        ? ((await checkRes.json()) as { documents?: Array<Partial<PublishBundle['run']>> }).documents?.[0]
        : undefined;
      const matches = (
        ['runId', 'gitCommit', 'completedCount', 'passCount', 'agentFailCount', 'infraFailCount'] as const
      ).every((key) => stored?.[key] === bundle.run[key]);
      if (stored?._id === bundle.run._id && matches)
        return { transactionId, mutationCount: mutations.length, payloadBytes, dryRun: false, alreadyCommitted: true };
      throw new Error('Sanity mutate returned 409 Conflict and stored evalRun does not match bundle');
    }
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await sleepImpl(500 * 2 ** (attempt - 1));
      continue;
    }
    throw new Error(`Sanity mutate failed with HTTP ${response.status}: ${detail}`);
  }
  throw new Error('Sanity mutate exhausted retries');
}

const USAGE =
  'Usage:\n  node scripts/publish-sanity.ts prepare --run-dir DIR --out FILE --suite weekly-v1|smoke --trigger schedule|manual [--workflow-url URL]\n  node scripts/publish-sanity.ts diagnostics --run-dir DIR --out-dir DIR\n  node scripts/publish-sanity.ts publish --bundle FILE [--project-id ID] [--dataset NAME] [--dry-run]';

export async function main(argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'prepare') {
    const { values } = parseArgs({
      args: rest,
      options: {
        'run-dir': { type: 'string' },
        out: { type: 'string' },
        suite: { type: 'string', default: 'weekly-v1' },
        trigger: { type: 'string', default: 'manual' },
        'workflow-url': { type: 'string' },
      },
    });
    check(values['run-dir'] && values.out, USAGE);
    check(values.suite === 'weekly-v1' || values.suite === 'smoke', `Invalid --suite: ${values.suite}`);
    check(values.trigger === 'schedule' || values.trigger === 'manual', `Invalid --trigger: ${values.trigger}`);
    const bundle = preparePublishBundle({
      runDir: values['run-dir'],
      suite: values.suite,
      trigger: values.trigger,
      ...(values['workflow-url'] ? { workflowRunUrl: values['workflow-url'] } : {}),
    });
    writeFileSync(resolve(values.out), `${JSON.stringify(bundle, null, 2)}\n`);
    console.log(
      `Prepared ${bundle.run._id} (${bundle.run.suite}): ${bundle.run.passCount}/${bundle.run.gradedCount} passed, ${bundle.run.infraFailCount} infra, $${bundle.run.openRouterUsageDeltaUsd.toFixed(4)} -> ${values.out}`,
    );
    return;
  }
  if (subcommand === 'diagnostics') {
    const { values } = parseArgs({
      args: rest,
      options: { 'run-dir': { type: 'string' }, 'out-dir': { type: 'string' } },
    });
    check(values['run-dir'] && values['out-dir'], USAGE);
    const { evalTxtCount } = writeSanitizedDiagnostics(values['run-dir'], values['out-dir']);
    console.log(`Wrote sanitized diagnostics (${evalTxtCount} eval.txt file(s)) -> ${values['out-dir']}`);
    return;
  }
  if (subcommand === 'publish') {
    const { values } = parseArgs({
      args: rest,
      options: {
        bundle: { type: 'string' },
        'project-id': { type: 'string', default: DEFAULT_PROJECT_ID },
        dataset: { type: 'string', default: DEFAULT_DATASET },
        'dry-run': { type: 'boolean', default: false },
      },
    });
    check(values.bundle, USAGE);
    const bundle = JSON.parse(readFileSync(resolve(values.bundle), 'utf8')) as PublishBundle;
    const res = await publishBundleToSanity({
      bundle,
      projectId: values['project-id'],
      dataset: values.dataset,
      ...(process.env.SANITY_EVALS_WRITE_TOKEN ? { token: process.env.SANITY_EVALS_WRITE_TOKEN } : {}),
      dryRun: values['dry-run'],
    });
    console.log(
      `${res.dryRun ? '[DRY RUN] Validated' : res.alreadyCommitted ? 'Already committed' : 'Published'} ${bundle.run._id} (${res.mutationCount} mutations, ${res.payloadBytes} bytes, tx=${res.transactionId}) to ${values['project-id']}/${values.dataset}`,
    );
    return;
  }
  throw new Error(USAGE);
}

if (import.meta.main) await main(process.argv.slice(2));
