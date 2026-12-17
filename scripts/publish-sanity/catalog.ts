import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attemptDir } from '../export-results.ts';

export const DEFAULT_PROJECT_ID = 'f32zcp0u';
export const DEFAULT_DATASET = 'production';
export const SANITY_API_VERSION = '2025-02-19';
export const MAX_INFRA_FAILURE_RATIO = 0.2;

export const REPO_URL = 'https://github.com/sanity-labs/agent-e2e-evals';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const EXPECTED_AGENT_EVAL_VERSION =
  (
    JSON.parse(readFileSync(joinPath(REPO_ROOT, 'package.json'), 'utf8')) as {
      devDependencies?: Record<string, string>;
    }
  ).devDependencies?.['@vercel/agent-eval'] ?? '2.6.0';

function joinPath(base: string, file: string): string {
  return resolve(base, file);
}

/** Sanity treats any `_id` containing a dot as private (not publicly readable). */
export const SAFE_DOC_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const GIT_SHA_RE = /^[0-9a-f]{40}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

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

export type OutcomeReason = (typeof OUTCOME_REASONS)[keyof typeof OUTCOME_REASONS];

export const OUTCOME_REASON_VALUES = [
  OUTCOME_REASONS.PASS,
  OUTCOME_REASONS.AGENT_FAILED,
  OUTCOME_REASONS.AGENT_TIMEOUT,
  OUTCOME_REASONS.INFRA_RATE_LIMIT,
  OUTCOME_REASONS.INFRA_UPSTREAM_5XX,
  OUTCOME_REASONS.INFRA_NETWORK,
  OUTCOME_REASONS.INFRA_SANDBOX,
  OUTCOME_REASONS.INFRA_FIXTURE_INSTALL,
] as const;

const SECRET_PATTERNS = [
  /\bsk[A-Za-z0-9]{40,}\b/,
  /\b(?:sk-or-|sk-ant-|ghp_|ghs_|github_pat_)/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
];

const SECRET_ENV_NAMES = [
  'SANITY_EVALS_WRITE_TOKEN',
  'SANITY_EVALS_DEPLOY_TOKEN',
  'SANITY_EVAL_DEV_TOKEN',
  'SANITY_EVAL_READ_TOKEN',
  'SANITY_EVAL_WRITE_TOKEN',
  'SANITY_AUTH_TOKEN',
  'OPENROUTER_API_KEY',
  'OPENROUTER_EVALS_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
] as const;

export const TASK_CATEGORIES = [
  'schema',
  'studio',
  'groq',
  'nextjs',
  'astro',
  'app-sdk',
  'migration',
  'typegen',
] as const;

export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export const TASK_CATALOG: Record<string, readonly [string, TaskCategory, string]> = {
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

export const MODEL_CATALOG: Record<string, readonly [string, string]> = {
  'anthropic/claude-haiku-5.5': ['Claude Haiku 5.5', 'Anthropic'],
  'anthropic/claude-sonnet-5.5': ['Claude Sonnet 5.5', 'Anthropic'],
  'openai/gpt-6.1-terra': ['GPT-6.1 Terra', 'OpenAI'],
  'google/gemini-4-hydrogen': ['Gemini 4 Hydrogen', 'Google'],
};

export const HARNESS_CATALOG: Record<string, readonly [string, string, string]> = {
  'openrouter/claude-code': ['claude-code', 'Claude Code', 'Anthropic Claude Code CLI routed through OpenRouter.'],
  'openrouter/codex': ['codex', 'Codex', 'OpenAI Codex CLI routed through OpenRouter.'],
  'vercel-ai-gateway/opencode': ['opencode', 'OpenCode', 'OpenCode CLI routed through OpenRouter.'],
};

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export const isNonEmpty = (val: unknown): val is string => typeof val === 'string' && val.trim().length > 0;
export const isFiniteNonNeg = (val: unknown): val is number =>
  typeof val === 'number' && Number.isFinite(val) && val >= 0;

const sanitizeSeg = (raw: string) =>
  raw
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');

export const normalizeModelId = (raw: string) =>
  raw.startsWith('openrouter/') ? raw.slice('openrouter/'.length) : raw;

const makeDocId = (prefix: string, seg: string, ctx: string) => {
  const id = `${prefix}-${seg}`;
  check(SAFE_DOC_ID_RE.test(id), `Invalid Sanity _id for ${ctx}: "${id}"`);
  return id;
};

export const makeTaskId = (slug: string) => makeDocId('evalTask', sanitizeSeg(slug), `task ${slug}`);
export const makeModelId = (id: string) => makeDocId('evalModel', sanitizeSeg(normalizeModelId(id)), `model ${id}`);
export const makeHarnessId = (id: string) =>
  makeDocId('evalHarness', HARNESS_CATALOG[id]?.[0] ?? sanitizeSeg(id), `harness ${id}`);
export const makeRunDocId = (runId: string) => {
  check(SAFE_DOC_ID_RE.test(runId), `Invalid manifest.runId: "${runId}"`);
  return makeDocId('evalRun', runId, `run ${runId}`);
};
export const makeAttemptDocId = (runId: string, exp: string, ev: string, num: number) =>
  makeDocId(
    'evalAttempt',
    `${runId.slice(0, 40)}-${createHash('sha256').update(`${exp}/${ev}/${num}`).digest('hex').slice(0, 12)}`,
    `attempt ${exp}/${ev}/${num}`,
  );

export const byId = (left: { _id: string }, right: { _id: string }) => left._id.localeCompare(right._id);

export function assertNoSecrets(serialized: string, env: NodeJS.ProcessEnv = process.env): void {
  for (const pat of SECRET_PATTERNS) {
    check(!pat.test(serialized), `Secret scan failed: matched pattern (${pat.source})`);
  }
  for (const name of SECRET_ENV_NAMES) {
    const val = env[name]?.trim();
    check(!val || val.length < 8 || !serialized.includes(val), `Secret scan failed: contains ${name}`);
  }
}

export function assertWithinRoot(rootReal: string, filePath: string): void {
  const rel = relative(rootReal, realpathSync(filePath));
  check(
    rel !== '' && !rel.startsWith('..') && !isAbsolute(rel),
    `Path escapes batch directory via symlink: ${filePath}`,
  );
}

export function resolveAttemptRunDir(batchDir: string, runId: string, outputDir: string, evalName: string): string {
  const root = resolve(batchDir);
  check(!isAbsolute(outputDir) || outputDir.includes(`/${runId}/`), `outputDir escapes batch directory: ${outputDir}`);
  const runDir = resolve(attemptDir(root, runId, outputDir), evalName, 'run-1');
  const rel = relative(root, runDir);
  check(rel !== '' && !rel.startsWith('..') && !isAbsolute(rel), `outputDir escapes batch directory: ${outputDir}`);
  return runDir;
}
