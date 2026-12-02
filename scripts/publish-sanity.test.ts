import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  assertNoSecrets,
  buildSanityTransaction,
  classifyAttemptForPublish,
  OUTCOME_REASONS,
  preparePublishBundle,
  publishBundleToSanity,
  SAFE_DOC_ID_RE,
  validatePublishBundle,
  WEEKLY_V1_EXPERIMENTS,
  WEEKLY_V1_TASK_IDS,
  writeSanitizedDiagnostics,
  type PublishBundle,
} from './publish-sanity.ts';

const SHA_40 = 'a'.repeat(40);
const PROMPT_SHA = createHash('sha256').update('prompt').digest('hex');

const EXPERIMENT_META: Record<string, { agent: string; model: string; sandbox: string }> = {
  'claude-haiku-5.5-claude-code': {
    agent: 'openrouter/claude-code',
    model: 'anthropic/claude-haiku-5.5',
    sandbox: 'docker',
  },
  'claude-sonnet-5.5-claude-code': {
    agent: 'openrouter/claude-code',
    model: 'anthropic/claude-sonnet-5.5',
    sandbox: 'docker',
  },
  'gpt-6.1-terra-codex': { agent: 'openrouter/codex', model: 'openai/gpt-6.1-terra', sandbox: 'docker' },
  'gemini-4-hydrogen': {
    agent: 'vercel-ai-gateway/opencode',
    model: 'openrouter/google/gemini-4-hydrogen',
    sandbox: 'docker',
  },
};

interface SyntheticAttemptOverride {
  status?: string;
  error?: string;
  attemptError?: string;
  invocationError?: string;
  invocations?: Array<{ status: string; seconds: number; costUsd?: number; error?: string }>;
  evalTxt?: string | null;
  transcriptLines?: string[];
  verifier?: string | null;
  sandboxBackend?: string | null;
  omitProvenance?: boolean;
  omitResultJson?: boolean;
  agentCliVersion?: string | null;
  skipped?: string;
  outputDir?: string | null;
  o11y?: { shellCommands?: unknown[] };
  usage?: { totalTokens?: number; inputTokens?: number; outputTokens?: number; costUsd?: number } | null;
}

function createSyntheticBatch(options?: {
  runId?: string;
  experiments?: string[];
  experimentSandbox?: string;
  evals?: string[];
  runsPerEval?: number;
  gitDirty?: boolean;
  stopped?: string | null;
  agentEvalVersion?: string;
  usageStart?: number | null;
  usageEnd?: number | null;
  overrides?: Record<string, SyntheticAttemptOverride>;
}): string {
  const runDir = mkdtempSync(join(tmpdir(), 'publish-sanity-test-'));
  const runId = options?.runId ?? '2026-11-30T06-00-00-000Z';
  const experiments = options?.experiments ?? [...WEEKLY_V1_EXPERIMENTS];
  const evals = options?.evals ?? [...WEEKLY_V1_TASK_IDS];
  const runsPerEval = options?.runsPerEval ?? 1;
  const overrides = options?.overrides ?? {};

  const attempts: object[] = [];
  for (const expName of experiments) {
    for (const evalName of evals) {
      for (let run = 1; run <= runsPerEval; run++) {
        const key = `${expName}/${evalName}/${run}`;
        const ov = overrides[key] ?? {};
        const relOutputDir = ov.outputDir === null ? undefined : (ov.outputDir ?? `${expName}/${evalName}-run-${run}`);
        if (relOutputDir && !ov.skipped && !relOutputDir.startsWith('..') && !ov.omitResultJson) {
          const attemptRunDir = join(runDir, relOutputDir, evalName, 'run-1');
          mkdirSync(join(attemptRunDir, 'outputs'), { recursive: true });
          const resultObj: Record<string, unknown> = {
            status: ov.status ?? 'passed',
            ...(ov.error !== undefined ? { error: ov.error } : {}),
            ...(ov.verifier === null ? {} : { verifier: ov.verifier ?? 'separate' }),
            duration: 42.5,
            ...(ov.usage === null ? {} : { usage: ov.usage ?? { totalTokens: 1234, costUsd: 0.05 } }),
            ...(ov.omitProvenance
              ? {}
              : {
                  provenance: {
                    ...(ov.sandboxBackend === null ? {} : { sandboxBackend: ov.sandboxBackend ?? 'docker' }),
                    ...(ov.agentCliVersion === null ? {} : { agentCliVersion: ov.agentCliVersion ?? '2.1.322' }),
                  },
                }),
            ...(ov.o11y ? { o11y: ov.o11y } : {}),
          };
          writeFileSync(join(attemptRunDir, 'result.json'), JSON.stringify(resultObj));
          if (ov.evalTxt !== null) {
            writeFileSync(
              join(attemptRunDir, 'outputs', 'eval.txt'),
              ov.evalTxt ?? ' Test Files  1 passed (1)\n Tests  4 passed (4)\n',
            );
          }
          if (ov.transcriptLines) {
            writeFileSync(join(attemptRunDir, 'transcript-raw.jsonl'), `${ov.transcriptLines.join('\n')}\n`);
          }
        }
        attempts.push({
          experiment: expName,
          eval: evalName,
          run,
          promptSha256: PROMPT_SHA,
          invocations: ov.invocations ?? [
            {
              status: ov.status ?? 'passed',
              seconds: 42.5,
              costUsd: 0.05,
              ...(ov.invocationError ? { error: ov.invocationError } : {}),
            },
          ],
          ...(relOutputDir !== undefined ? { outputDir: relOutputDir } : {}),
          ...(ov.skipped ? { skipped: ov.skipped } : {}),
          ...(ov.attemptError ? { error: ov.attemptError } : {}),
        });
      }
    }
  }

  writeFileSync(
    join(runDir, 'manifest.json'),
    JSON.stringify({
      runId,
      gitCommit: SHA_40,
      gitDirty: options?.gitDirty ?? false,
      skillsRef: '3ed3a143c5bc7041bc95154a562b4f212f8a1e72',
      agentEvalVersion: options?.agentEvalVersion ?? '2.6.0',
      evals,
      runsPerEval,
      experiments: experiments.map((name) => {
        const meta = EXPERIMENT_META[name] ?? {
          agent: 'openrouter/claude-code',
          model: 'anthropic/claude-haiku-5.5',
          sandbox: 'docker',
        };
        return {
          name,
          agent: meta.agent,
          model: meta.model,
          sandbox: options?.experimentSandbox ?? meta.sandbox,
        };
      }),
      attempts,
      openRouterUsageAtStart: options?.usageStart === undefined ? 100.0 : options.usageStart,
      openRouterUsageAtEnd: options?.usageEnd === undefined ? 105.25 : options.usageEnd,
      stopped: options?.stopped ?? null,
      startedAt: '2026-11-30T06:00:00.000Z',
      endedAt: '2026-11-30T08:40:00.000Z',
    }),
  );

  return runDir;
}

describe('classifyAttemptForPublish', () => {
  test('maps exact runner eval timeout to agent failure', () => {
    const res = classifyAttemptForPublish({
      result: { status: 'failed', error: 'Eval timed out after 1800s' },
      attemptError: undefined,
      invocationError: 'Eval timed out after 1800s',
      evalTxt: undefined,
      transcriptHasBytes: true,
    });
    expect(res).toEqual({ outcome: 'agent', reason: OUTCOME_REASONS.AGENT_TIMEOUT });
  });

  test('keeps Docker command timeout and arbitrary timed-out strings as unknown (Probe M1)', () => {
    for (const error of [
      'Command timed out after 600000ms',
      'verifier failed: Command timed out after 300000ms',
      'agent output said Eval timed out after 1800s in logs',
    ]) {
      const res = classifyAttemptForPublish({
        result: { status: 'failed', error },
        attemptError: undefined,
        invocationError: undefined,
        evalTxt: undefined,
        transcriptHasBytes: true,
      });
      expect(res.outcome).toBe('unknown');
    }
  });

  test('never classifies post-agent failures as infra even when error tail matches network/5xx/429 (Probe H1 A1-A4)', () => {
    const postAgentErrors = [
      '{"type":"item.completed","item":{"aggregated_output":"Error: connect ECONNREFUSED 127.0.0.1:80"}}',
      'Claude finished with: TypeError: fetch failed while hitting mock endpoint',
      'Tool stderr: HTTP status 503 Service Unavailable from local test server',
      'Verifier apply error: upstream returned too many requests (429)',
    ];
    for (const error of postAgentErrors) {
      const byTranscript = classifyAttemptForPublish({
        result: { status: 'failed', error },
        attemptError: undefined,
        invocationError: undefined,
        evalTxt: undefined,
        transcriptHasBytes: true,
      });
      expect(byTranscript.outcome).toBe('unknown');

      const byTokens = classifyAttemptForPublish({
        result: { status: 'failed', error, usage: { totalTokens: 1500 } },
        attemptError: undefined,
        invocationError: undefined,
        evalTxt: undefined,
        transcriptHasBytes: false,
      });
      expect(byTokens.outcome).toBe('unknown');

      const byShell = classifyAttemptForPublish({
        result: { status: 'failed', error, o11y: { shellCommands: [{ command: 'npm test' }] } },
        attemptError: undefined,
        invocationError: undefined,
        evalTxt: undefined,
        transcriptHasBytes: false,
      });
      expect(byShell.outcome).toBe('unknown');
    }
  });

  test('keeps verifier-phase npm install E404/ETARGET and 503 as unknown when agent ran', () => {
    for (const error of [
      'npm install failed: npm error code E404 Not Found',
      'npm install failed: npm error code ETARGET no matching version',
      'npm install failed: HTTP 503 Service Unavailable',
    ]) {
      const res = classifyAttemptForPublish({
        result: { status: 'failed', error, usage: { totalTokens: 500 } },
        attemptError: undefined,
        invocationError: undefined,
        evalTxt: undefined,
        transcriptHasBytes: false,
      });
      expect(res.outcome).toBe('unknown');
    }
  });

  test('classifies pre-agent fixture npm install 503 as infra and pre-agent E404 as unknown', () => {
    const infraRes = classifyAttemptForPublish({
      result: { status: 'failed', error: 'npm install failed: HTTP 503 Service Unavailable' },
      attemptError: undefined,
      invocationError: undefined,
      evalTxt: undefined,
      transcriptHasBytes: false,
    });
    expect(infraRes).toEqual({ outcome: 'infra', reason: OUTCOME_REASONS.INFRA_FIXTURE_INSTALL });

    const notFoundRes = classifyAttemptForPublish({
      result: { status: 'failed', error: 'npm install failed: npm error code E404 Not Found' },
      attemptError: undefined,
      invocationError: undefined,
      evalTxt: undefined,
      transcriptHasBytes: false,
    });
    expect(notFoundRes.outcome).toBe('unknown');
  });

  test('keeps Grader refused errors as unknown even when eval.txt exists or error mentions 503/ECONNRESET', () => {
    for (const evalTxt of [undefined, ' Test Files  1 failed (1)\n Tests  1 failed (1)\n']) {
      const res = classifyAttemptForPublish({
        result: { status: 'failed', error: 'Grader refused: npm registry returned 503 / ECONNRESET' },
        attemptError: undefined,
        invocationError: undefined,
        evalTxt,
        transcriptHasBytes: false,
      });
      expect(res.outcome).toBe('unknown');
    }
  });

  test('treats empty outputs/eval.txt as no tests ran so pre-agent 429 stays infra', () => {
    const res = classifyAttemptForPublish({
      result: { status: 'failed', error: 'HTTP status 429: Too Many Requests' },
      attemptError: undefined,
      invocationError: undefined,
      evalTxt: '   \n',
      transcriptHasBytes: false,
    });
    expect(res).toEqual({ outcome: 'infra', reason: OUTCOME_REASONS.INFRA_RATE_LIMIT });
  });

  test('rejects spoofed multi-Tests-line vitest output where a later summary fails (Critic #3 / Probe L1)', () => {
    const res = classifyAttemptForPublish({
      result: { status: 'passed' },
      attemptError: undefined,
      invocationError: undefined,
      evalTxt: ' Tests  6 passed (6)\n Test Files  1 failed (1)\n Tests  1 failed | 1 passed (2)\n',
      transcriptHasBytes: true,
    });
    expect(res.outcome).toBe('unknown');
  });

  test('treats GRADER_UNKNOWN in eval.txt as unknown even if result.status says passed', () => {
    const res = classifyAttemptForPublish({
      result: { status: 'passed' },
      attemptError: undefined,
      invocationError: undefined,
      evalTxt: '\u001b[31mAssertionError: UNKNOWN (protected file modified)\u001b[0m\n Tests  1 passed (1)\n',
      transcriptHasBytes: false,
    });
    expect(res.outcome).toBe('unknown');
  });

  test('classifies pre-agent 429 rate limits as infra with normalized reason (never raw error text)', () => {
    const res = classifyAttemptForPublish({
      result: { status: 'failed', error: 'OpenRouter HTTP status 429 Too Many Requests for Bearer secret' },
      attemptError: undefined,
      invocationError: undefined,
      evalTxt: undefined,
      transcriptHasBytes: false,
    });
    expect(res).toEqual({ outcome: 'infra', reason: OUTCOME_REASONS.INFRA_RATE_LIMIT });
  });
});

describe('preparePublishBundle', () => {
  test('prepares a valid 32-attempt weekly-v1 bundle including real agent-eval 2.6.0 timeout and pre-verifier 429 shapes', () => {
    const runDir = createSyntheticBatch({
      overrides: {
        // Real @vercel/agent-eval@2.6.0 timeout: status='failed', no verifier, no provenance, no eval.txt
        'gpt-6.1-terra-codex/sanity-schema/1': {
          status: 'failed',
          error: 'Eval timed out after 1800s',
          invocationError: 'Eval timed out after 1800s',
          verifier: null,
          omitProvenance: true,
          usage: null,
          evalTxt: null,
        },
        // Real @vercel/agent-eval@2.6.0 pre-verifier 429: no verifier, no provenance, no usage, no transcript
        'gemini-4-hydrogen/sanity-astro/1': {
          status: 'failed',
          error: 'OpenRouter HTTP 429 Too Many Requests',
          verifier: null,
          omitProvenance: true,
          usage: null,
          evalTxt: null,
        },
        // Real failed test run with verifier='separate' and provenance.sandboxBackend='docker'
        'claude-haiku-5.5-claude-code/sanity-singletons/1': {
          status: 'failed',
          evalTxt: ' Test Files  1 failed (1)\n Tests  2 failed | 2 passed (4)\n',
        },
      },
    });

    const bundle = preparePublishBundle({
      runDir,
      suite: 'weekly-v1',
      trigger: 'schedule',
      workflowRunUrl: 'https://github.com/sanity-labs/agent-e2e-evals/actions/runs/12345',
    });

    expect(bundle.tasks).toHaveLength(8);
    expect(bundle.models).toHaveLength(4);
    expect(bundle.harnesses).toHaveLength(3);
    expect(bundle.attempts).toHaveLength(32);
    expect(bundle.run.passCount).toBe(29);
    expect(bundle.run.agentFailCount).toBe(2);
    expect(bundle.run.infraFailCount).toBe(1);
    expect(bundle.run.gradedCount).toBe(31);
    expect(bundle.run.skillsRef).toBeUndefined();
    expect(bundle.run.openRouterUsageDeltaUsd).toBe(5.25);

    const ptTask = bundle.tasks.find((task) => task.taskId === 'sanity-portable-text');
    expect(ptTask).toMatchObject({ title: 'Portable Text Schema', category: 'schema' });

    const allIds = [
      bundle.run._id,
      ...bundle.tasks.map((doc) => doc._id),
      ...bundle.models.map((doc) => doc._id),
      ...bundle.harnesses.map((doc) => doc._id),
      ...bundle.attempts.map((doc) => doc._id),
    ];
    for (const id of allIds) {
      expect(id).not.toContain('.');
      expect(SAFE_DOC_ID_RE.test(id)).toBe(true);
    }
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  test('blocks lane with 6/8 post-agent ECONNREFUSED/503 failures instead of masking them as infra (Probe H1 A5)', () => {
    const postAgentOverrides: Record<string, SyntheticAttemptOverride> = {};
    for (const task of WEEKLY_V1_TASK_IDS.slice(0, 6)) {
      postAgentOverrides[`gpt-6.1-terra-codex/${task}/1`] = {
        status: 'failed',
        error: '{"item":{"output":"Error: connect ECONNREFUSED 127.0.0.1:443 / HTTP status 503"}}',
        verifier: null,
        omitProvenance: true,
        evalTxt: null,
        transcriptLines: ['{"type":"turn.completed","usage":{"input_tokens":500,"output_tokens":50}}'],
      };
    }
    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({ overrides: postAgentOverrides }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/unknown \(agent ran but produced no grading output\)/);
  });

  test('accepts pre-sandbox thrown attempt error (invocations=[]) as infra when no artifacts exist, and blocks without error', () => {
    const validDir = createSyntheticBatch({
      overrides: {
        'gemini-4-hydrogen/sanity-astro/1': {
          invocations: [],
          attemptError: 'Cannot connect to the Docker daemon',
          outputDir: null,
        },
      },
    });
    const bundle = preparePublishBundle({ runDir: validDir, suite: 'weekly-v1', trigger: 'schedule' });
    expect(bundle.run.infraFailCount).toBe(1);

    const invalidDir = createSyntheticBatch({
      experiments: ['claude-haiku-5.5-claude-code'],
      evals: ['sanity-groq-cursor'],
      overrides: {
        'claude-haiku-5.5-claude-code/sanity-groq-cursor/1': {
          invocations: [],
          outputDir: null,
        },
      },
    });
    expect(() => preparePublishBundle({ runDir: invalidDir, suite: 'smoke', trigger: 'manual' })).toThrow(
      /got 0 without attempt error/,
    );
  });

  test('blocks dirty git tree, truncated batch, missing usage, wrong sandbox, or missing/wrong verifier', () => {
    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({ gitDirty: true }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/gitDirty/);

    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({ stopped: 'batch spend reached cap' }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/truncated/);

    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({ usageEnd: null }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/OpenRouter start\/end usage/);

    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({ experimentSandbox: 'vercel' }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/sandbox "vercel" !== "docker"/);

    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({
          overrides: { 'claude-haiku-5.5-claude-code/sanity-schema/1': { verifier: 'same' } },
        }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/verifier "same" !== "separate"/);

    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({
          overrides: { 'claude-haiku-5.5-claude-code/sanity-schema/1': { verifier: null } },
        }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/graded attempt missing verifier="separate"/);
  });

  test('blocks when any attempt is unknown, or infra exceeds 20%, or a lane has 0 graded attempts', () => {
    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({
          overrides: {
            'claude-haiku-5.5-claude-code/sanity-schema/1': {
              status: 'failed',
              error: 'mystery crash',
              verifier: null,
              omitProvenance: true,
              usage: null,
              evalTxt: null,
            },
          },
        }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/unknown/);

    // 7/32 = 21.9% > 20%
    const tooManyInfra: Record<string, SyntheticAttemptOverride> = {};
    for (const task of WEEKLY_V1_TASK_IDS.slice(0, 7)) {
      tooManyInfra[`gemini-4-hydrogen/${task}/1`] = {
        status: 'failed',
        error: 'OpenRouter HTTP 429 rate limit exceeded',
        verifier: null,
        omitProvenance: true,
        usage: null,
        evalTxt: null,
      };
    }
    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({ overrides: tooManyInfra }),
        suite: 'weekly-v1',
        trigger: 'schedule',
      }),
    ).toThrow(/exceeds 20% threshold/);

    // Single-lane smoke with 1/1 infra -> 0 graded (and >20%)
    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({
          experiments: ['claude-haiku-5.5-claude-code'],
          evals: ['sanity-groq-cursor'],
          overrides: {
            'claude-haiku-5.5-claude-code/sanity-groq-cursor/1': {
              status: 'failed',
              error: 'ECONNRESET',
              verifier: null,
              omitProvenance: true,
              usage: null,
              evalTxt: null,
            },
          },
        }),
        suite: 'smoke',
        trigger: 'manual',
      }),
    ).toThrow(/exceeds 20% threshold|0 graded/);
  });

  test('blocks outputDir path traversal and rejects silent retries (invocations.length > 1)', () => {
    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({
          experiments: ['claude-haiku-5.5-claude-code'],
          evals: ['sanity-groq-cursor'],
          overrides: { 'claude-haiku-5.5-claude-code/sanity-groq-cursor/1': { outputDir: '../../etc' } },
        }),
        suite: 'smoke',
        trigger: 'manual',
      }),
    ).toThrow(/escapes batch directory/);

    expect(() =>
      preparePublishBundle({
        runDir: createSyntheticBatch({
          experiments: ['claude-haiku-5.5-claude-code'],
          evals: ['sanity-groq-cursor'],
          overrides: {
            'claude-haiku-5.5-claude-code/sanity-groq-cursor/1': {
              invocations: [
                { status: 'failed', seconds: 2 },
                { status: 'passed', seconds: 40 },
              ],
            },
          },
        }),
        suite: 'smoke',
        trigger: 'manual',
      }),
    ).toThrow(/expected 1 invocation/);
  });
});

describe('validatePublishBundle, secret scan, transaction ordering, and diagnostics sanitization', () => {
  function makeValidSmokeBundle(workflowRunUrl?: string): PublishBundle {
    const runDir = createSyntheticBatch({
      experiments: ['claude-haiku-5.5-claude-code'],
      evals: ['sanity-groq-cursor'],
    });
    return preparePublishBundle({
      runDir,
      suite: 'smoke',
      trigger: 'manual',
      ...(workflowRunUrl ? { workflowRunUrl } : {}),
    });
  }

  test('rejects Sanity token patterns, sk-or- keys, Bearer tokens, and literal env secrets', () => {
    const fakeSanityToken = `sk${'A1b2C3d4E5'.repeat(5)}`;
    expect(() => assertNoSecrets(JSON.stringify({ x: fakeSanityToken }))).toThrow(/Secret scan failed/);
    expect(() => assertNoSecrets(JSON.stringify({ x: 'sk-or-v1-abcdef123456' }))).toThrow(/Secret scan failed/);
    expect(() => assertNoSecrets(JSON.stringify({ x: 'Bearer abcdef1234567890' }))).toThrow(/Secret scan failed/);
    expect(() =>
      assertNoSecrets(JSON.stringify({ x: 'my-super-secret-value' }), {
        SANITY_EVALS_WRITE_TOKEN: 'my-super-secret-value',
      }),
    ).toThrow(/SANITY_EVALS_WRITE_TOKEN/);
  });

  test('independently rejects corrupted catalog metadata and unknown fields in validatePublishBundle (Critic #6)', () => {
    const mutations: Array<(bundle: PublishBundle) => void> = [
      (bundle) => ((bundle.tasks[0] as unknown as Record<string, unknown>).title = 12345),
      (bundle) => ((bundle.tasks[0] as unknown as Record<string, unknown>).category = 'invalid-category'),
      (bundle) => ((bundle.tasks[0] as unknown as Record<string, unknown>).active = 'yes'),
      (bundle) => (bundle.tasks[0]!.sourceUrl = 'https://evil.example.com/phish'),
      (bundle) => ((bundle.models[0] as unknown as Record<string, unknown>).provider = 999),
      (bundle) => ((bundle.models[0] as unknown as Record<string, unknown>).displayName = null),
      (bundle) => ((bundle.harnesses[0] as unknown as Record<string, unknown>).description = 42),
      (bundle) => ((bundle.attempts[0] as unknown as Record<string, unknown>).rawTranscript = 'leaked'),
    ];
    for (const corrupt of mutations) {
      const bundle = makeValidSmokeBundle();
      corrupt(bundle);
      expect(() => validatePublishBundle(bundle)).toThrow();
    }
  });

  test('orders catalog -> evalRun createIfNotExists + patch -> evalAttempt createOrReplace and unsets omitted optional fields', () => {
    const withoutUrl = makeValidSmokeBundle();
    const { transactionId, mutations } = buildSanityTransaction(withoutUrl);
    expect(transactionId).toMatch(/^evals-[0-9a-f]{32}$/);

    const runCreateIdx = mutations.findIndex(
      (mutation) => 'createIfNotExists' in mutation && mutation.createIfNotExists._id === withoutUrl.run._id,
    );
    const runPatchIdx = mutations.findIndex(
      (mutation) => 'patch' in mutation && mutation.patch.id === withoutUrl.run._id,
    );
    const attemptIdx = mutations.findIndex(
      (mutation) => 'createOrReplace' in mutation && mutation.createOrReplace._id === withoutUrl.attempts[0]!._id,
    );
    expect(runCreateIdx).toBeGreaterThan(-1);
    expect(runPatchIdx).toBe(runCreateIdx + 1);
    expect(attemptIdx).toBeGreaterThan(runPatchIdx);

    const patch = mutations[runPatchIdx] as { patch: { id: string; set: Record<string, unknown>; unset?: string[] } };
    expect('notes' in patch.patch.set).toBe(false);
    expect(patch.patch.unset).toEqual(['skillsRef', 'workflowRunUrl']);

    const withUrl = makeValidSmokeBundle('https://github.com/sanity-labs/agent-e2e-evals/actions/runs/99');
    const withUrlPatch = buildSanityTransaction(withUrl).mutations.find((mutation) => 'patch' in mutation) as {
      patch: { unset?: string[] };
    };
    expect(withUrlPatch.patch.unset).toEqual(['skillsRef']);
  });

  test('retries transient 503 and treats matching 409 conflict as idempotent success', async () => {
    const bundle = makeValidSmokeBundle();
    let calls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      calls++;
      const url = String(input);
      if (url.includes('/data/mutate/') && calls === 1) {
        return new Response('Service Unavailable', { status: 503 });
      }
      if (url.includes('/data/mutate/') && calls === 2) {
        return new Response('Transaction already exists', { status: 409 });
      }
      if (url.includes('/data/doc/')) {
        return new Response(JSON.stringify({ documents: [bundle.run] }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const res = await publishBundleToSanity({
      bundle,
      token: 'test-token-not-real',
      fetchImpl: fakeFetch,
      sleepImpl: async () => {},
    });
    expect(res.alreadyCommitted).toBe(true);
    expect(calls).toBe(3);
  });

  test('fails on 409 conflict when stored evalRun does not match bundle', async () => {
    const bundle = makeValidSmokeBundle();
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/data/mutate/')) {
        return new Response('Conflict', { status: 409 });
      }
      return new Response(JSON.stringify({ documents: [{ ...bundle.run, passCount: 999 }] }), { status: 200 });
    };

    await expect(
      publishBundleToSanity({
        bundle,
        token: 'test-token-not-real',
        fetchImpl: fakeFetch,
        sleepImpl: async () => {},
      }),
    ).rejects.toThrow(/409 Conflict/);
  });

  test('writeSanitizedDiagnostics strips raw agent errors and never copies result.json or transcripts (Probe M2)', () => {
    const dir = createSyntheticBatch({
      experiments: ['claude-haiku-5.5-claude-code'],
      evals: ['sanity-groq-cursor'],
      overrides: {
        'claude-haiku-5.5-claude-code/sanity-groq-cursor/1': {
          status: 'failed',
          attemptError: 'base64-encoded-secret-c2stb3ItdjEtZmFrZQ==',
          invocationError: 'reversed-secret-ekaf-1v-ro-ks',
          transcriptLines: ['{"secret":"never-copy-transcript"}'],
        },
      },
    });
    writeFileSync(
      join(dir, 'report.json'),
      JSON.stringify({
        runId: '2026-11-30T06-00-00-000Z',
        rows: [{ group: 'a', infraFailures: [{ run: 1, reason: 'leaked-reason-payload' }] }],
        attempts: [{ experiment: 'claude-haiku-5.5-claude-code', outcome: 'unknown', reason: 'leaked-attempt-reason' }],
      }),
    );

    const outDir = mkdtempSync(join(tmpdir(), 'publish-sanity-diag-'));
    const { evalTxtCount } = writeSanitizedDiagnostics(dir, outDir);
    expect(evalTxtCount).toBe(1);

    const sanitizedManifest = readFileSync(join(outDir, 'manifest.json'), 'utf8');
    expect(sanitizedManifest).not.toContain('c2stb3ItdjEtZmFrZQ==');
    expect(sanitizedManifest).not.toContain('ekaf-1v-ro-ks');

    const sanitizedReport = readFileSync(join(outDir, 'report.json'), 'utf8');
    expect(sanitizedReport).not.toContain('leaked-reason-payload');
    expect(sanitizedReport).not.toContain('leaked-attempt-reason');

    const attemptOutDir = join(
      outDir,
      'claude-haiku-5.5-claude-code',
      'sanity-groq-cursor-run-1',
      'sanity-groq-cursor',
      'run-1',
    );
    expect(existsSync(join(attemptOutDir, 'outputs', 'eval.txt'))).toBe(true);
    expect(existsSync(join(attemptOutDir, 'result.json'))).toBe(false);
    expect(existsSync(join(attemptOutDir, 'transcript-raw.jsonl'))).toBe(false);
  });
});

describe('hardening edge cases', () => {
  test('rejects weekly-v1 bundle missing cells or using wrong task/lane set', () => {
    const dir = createSyntheticBatch({
      experiments: ['claude-haiku-5.5-claude-code'],
      evals: ['sanity-schema'],
    });
    const bundle = preparePublishBundle({ runDir: dir, suite: 'smoke', trigger: 'manual' });
    bundle.run.suite = 'weekly-v1';
    expect(() => validatePublishBundle(bundle)).toThrow(/weekly-v1 suite must contain exact 8 tasks/);
  });

  test('blocks symlinked outputs/eval.txt escaping batch directory', () => {
    const outside = join(mkdtempSync(join(tmpdir(), 'publish-sanity-outside-')), 'fake-eval.txt');
    writeFileSync(outside, ' Test Files  1 passed (1)\n      Tests  2 passed (2)\n');
    const dir = createSyntheticBatch({
      experiments: ['claude-haiku-5.5-claude-code'],
      evals: ['sanity-schema'],
    });
    const evalPath = join(
      dir,
      'claude-haiku-5.5-claude-code',
      'sanity-schema-run-1',
      'sanity-schema',
      'run-1',
      'outputs',
      'eval.txt',
    );
    unlinkSync(evalPath);
    symlinkSync(outside, evalPath);
    expect(() => preparePublishBundle({ runDir: dir, suite: 'smoke', trigger: 'manual' })).toThrow(
      /escapes batch directory via symlink/,
    );
  });

  test('blocks passed result when vitest reports skipped tests', () => {
    const dir = createSyntheticBatch({
      experiments: ['claude-haiku-5.5-claude-code'],
      evals: ['sanity-schema'],
      overrides: {
        'claude-haiku-5.5-claude-code/sanity-schema/1': {
          evalTxt: ' Test Files  1 passed (1)\n      Tests  1 passed | 1 skipped (2)\n',
        },
      },
    });
    expect(() => preparePublishBundle({ runDir: dir, suite: 'smoke', trigger: 'manual' })).toThrow(
      /vitest summary did not cleanly pass all tests/,
    );
  });

  test('blocks manifest.runId with traversal characters or dots (Probe L4)', () => {
    for (const runId of ['../escape', 'drafts.2026-11-30']) {
      const dir = createSyntheticBatch({
        runId,
        experiments: ['claude-haiku-5.5-claude-code'],
        evals: ['sanity-schema'],
      });
      expect(() => preparePublishBundle({ runDir: dir, suite: 'smoke', trigger: 'manual' })).toThrow(
        /Invalid manifest\.runId/,
      );
    }
  });

  test('treats agentCliVersion or observedModel as evidence agent ran (Probe H2)', () => {
    // Agent ran mkdir -p __agent_eval__/agent-result.json so runner fell back to marker line
    // with no transcript, usage, or o11y, while agentCliVersion was already recorded in step 4.
    for (const [label, extra] of [
      [
        'agentCliVersion + ECONNRESET',
        { provenance: { sandboxBackend: 'docker', agentCliVersion: 'codex-cli 0.167.0' }, error: 'ECONNRESET' },
      ],
      [
        'agentCliVersion + HTTP 503',
        { provenance: { sandboxBackend: 'docker', agentCliVersion: '2.1.322' }, error: 'HTTP status 503\nKilled' },
      ],
      ['observedModel + 429', { observedModel: 'openai/gpt-6.1-terra', error: 'HTTP status 429 too many requests' }],
    ] as const) {
      const cls = classifyAttemptForPublish({
        result: { status: 'failed', ...extra },
        attemptError: undefined,
        invocationError: extra.error,
        evalTxt: undefined,
        transcriptHasBytes: false,
      });
      expect(cls.outcome, label).toBe('unknown');
      expect(cls.reason, label).toMatch(/agent ran/);
    }

    // End-to-end: blocks preparePublishBundle when agentCliVersion is set
    const blockedDir = createSyntheticBatch({
      experiments: ['gpt-6.1-terra-codex'],
      evals: ['sanity-schema', 'sanity-singletons', 'sanity-portable-text', 'sanity-draft-preview', 'sanity-webhook'],
      overrides: {
        'gpt-6.1-terra-codex/sanity-schema/1': {
          status: 'failed',
          error: 'ECONNRESET',
          invocationError: 'ECONNRESET',
          verifier: null,
          usage: null,
          evalTxt: null,
          agentCliVersion: 'codex-cli 0.167.0',
        },
      },
    });
    expect(() => preparePublishBundle({ runDir: blockedDir, suite: 'smoke', trigger: 'manual' })).toThrow(
      /unknown \(agent ran but produced no grading output\)/,
    );

    // Control: pre-CLI failure without agentCliVersion or observedModel still classifies as infra
    const preCliDir = createSyntheticBatch({
      experiments: ['gpt-6.1-terra-codex'],
      evals: ['sanity-schema', 'sanity-singletons', 'sanity-portable-text', 'sanity-draft-preview', 'sanity-webhook'],
      overrides: {
        'gpt-6.1-terra-codex/sanity-schema/1': {
          status: 'failed',
          error: 'sandbox failed to start',
          invocationError: 'sandbox failed to start',
          verifier: null,
          usage: null,
          evalTxt: null,
          agentCliVersion: null,
        },
      },
    });
    const bundle = preparePublishBundle({ runDir: preCliDir, suite: 'smoke', trigger: 'manual' });
    expect(bundle.run.infraFailCount).toBe(1);
    expect(bundle.run.gradedCount).toBe(4);
  });

  test('writeSanitizedDiagnostics allowlists fields and ignores in-batch eval.txt symlinks (Probe L6 & L7)', () => {
    const dir = createSyntheticBatch({
      experiments: ['claude-haiku-5.5-claude-code'],
      evals: ['sanity-groq-cursor'],
      overrides: {
        'claude-haiku-5.5-claude-code/sanity-groq-cursor/1': {
          transcriptLines: ['{"type":"secret-transcript-line"}'],
        },
      },
    });
    const manifestPath = join(dir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.stopped = 'secret-stop-reason';
    manifest.unknownManifestField = 'should-not-copy';
    manifest.attempts[0].skipped = 'secret-skip-reason';
    manifest.attempts[0].timeoutDiagnostic = { status: 'secret-diag-tail' };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    writeFileSync(
      join(dir, 'report.json'),
      JSON.stringify({
        runId: '2026-11-30T06-00-00-000Z',
        stopped: 'secret-report-stop',
        unknownReportField: 'should-not-copy-report',
        rows: [],
        attempts: [
          { experiment: 'claude-haiku-5.5-claude-code', outcome: 'pass', reason: 'drop', extraSecret: 'nope' },
        ],
      }),
    );

    // Replace outputs/eval.txt with an in-batch symlink pointing to an existing transcript-raw.jsonl
    const run1Dir = join(
      dir,
      'claude-haiku-5.5-claude-code',
      'sanity-groq-cursor-run-1',
      'sanity-groq-cursor',
      'run-1',
    );
    const evalPath = join(run1Dir, 'outputs', 'eval.txt');
    unlinkSync(evalPath);
    symlinkSync(join(run1Dir, 'transcript-raw.jsonl'), evalPath);

    const outDir = mkdtempSync(join(tmpdir(), 'publish-sanity-diag-l67-'));
    const { evalTxtCount } = writeSanitizedDiagnostics(dir, outDir);
    expect(evalTxtCount).toBe(0);

    const outManifest = readFileSync(join(outDir, 'manifest.json'), 'utf8');
    expect(outManifest).not.toContain('secret-stop-reason');
    expect(outManifest).not.toContain('should-not-copy');
    expect(outManifest).not.toContain('secret-skip-reason');
    expect(outManifest).not.toContain('secret-diag-tail');

    const outReport = readFileSync(join(outDir, 'report.json'), 'utf8');
    expect(outReport).not.toContain('secret-report-stop');
    expect(outReport).not.toContain('should-not-copy-report');
    expect(outReport).not.toContain('nope');
  });
});
