import { stripVTControlCharacters } from 'node:util';
import { GRADER_UNKNOWN, totalTokens } from '../export-results.ts';
import { OUTCOME_REASONS, type OutcomeReason } from './catalog.ts';
import type { PublishOutcome } from './schema.ts';

const EVAL_TIMEOUT_RE = /^Eval timed out after \d+s$/;
const COMMAND_TIMEOUT_RE = /\bCommand timed out after\b/i;
const GRADER_REFUSED_RE = /grader refused:/i;
const NPM_INSTALL_FAILED_RE = /npm install failed/i;
const NPM_CLIENT_NOT_FOUND_RE = /\b(?:E404|ETARGET)\b/i;
const NPM_REGISTRY_5XX_RE =
  /\bE503\b|(?:HTTP(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*5(?:00|02|03|04)\b|5(?:00|02|03|04)\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)/i;

const INFRA_PATTERNS: ReadonlyArray<readonly [RegExp, OutcomeReason]> = [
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

export interface AttemptResultJson {
  status?: string;
  error?: string;
  verifier?: string;
  observedModel?: string;
  usage?: { totalTokens?: number; inputTokens?: number; outputTokens?: number; costUsd?: number };
  provenance?: { sandboxBackend?: string; agentCliVersion?: string };
  o11y?: { shellCommands?: unknown[]; totalTurns?: number; totalToolCalls?: number };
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
}): { outcome: PublishOutcome; reason: OutcomeReason } | { outcome: 'unknown'; reason: string } {
  const { result, attemptError, invocationError, evalTxt, transcriptHasBytes } = input;
  const testsRan = evalTxt !== undefined && evalTxt.trim().length > 0;
  const rawError = result?.error ?? attemptError ?? invocationError ?? '';

  if (GRADER_REFUSED_RE.test(rawError)) return { outcome: 'unknown', reason: 'grader refused verification' };
  if (COMMAND_TIMEOUT_RE.test(rawError)) return { outcome: 'unknown', reason: 'sandbox command timed out' };
  if (testsRan && GRADER_UNKNOWN.test(stripVTControlCharacters(evalTxt))) {
    return { outcome: 'unknown', reason: 'grader reported UNKNOWN' };
  }
  if (result?.status === 'passed') {
    if (!testsRan) return { outcome: 'unknown', reason: 'saved as passed without outputs/eval.txt' };
    if (!vitestPassedStrict(evalTxt)) {
      return { outcome: 'unknown', reason: 'vitest summary did not cleanly pass all tests' };
    }
    return { outcome: 'pass', reason: OUTCOME_REASONS.PASS };
  }
  if (EVAL_TIMEOUT_RE.test((result?.error ?? '').trim()) || EVAL_TIMEOUT_RE.test((invocationError ?? '').trim())) {
    return { outcome: 'agent', reason: OUTCOME_REASONS.AGENT_TIMEOUT };
  }
  if (testsRan) {
    if (!result || result.status !== 'failed') {
      return { outcome: 'unknown', reason: 'eval.txt without failed result.json' };
    }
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
  for (const [pattern, reason] of INFRA_PATTERNS) {
    if (pattern.test(rawError)) return { outcome: 'infra', reason };
  }
  return { outcome: 'unknown', reason: 'unclassified pre-test failure' };
}
