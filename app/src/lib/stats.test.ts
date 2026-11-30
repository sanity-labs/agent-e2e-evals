import { describe, expect, it } from 'vitest';
import type { EvalAttemptRecord, EvalRunDetail, TrendRunRecord } from './queries';
import {
  buildMatrix,
  buildTrendSeries,
  checkRunCountConsistency,
  classifyCellStatus,
  filterMatrixTasks,
  formatDuration,
  formatPercent,
  formatSkillUsage,
  formatTokens,
  formatWilsonRange,
  githubCommitUrl,
  makeCellKey,
  makeLaneKey,
  safeHttpsUrl,
  summarizeLanes,
  wilsonInterval,
} from './stats';

function makeAttempt(overrides: Partial<EvalAttemptRecord> = {}): EvalAttemptRecord {
  return {
    _id: 'attempt-1',
    experimentName: 'sonnet-5-5-claude-code',
    attemptNumber: 1,
    outcome: 'pass',
    outcomeReason: 'passed',
    agentCliVersion: 'claude-code@2.1.0',
    verifier: 'separate',
    skillsInstalled: false,
    skillUsed: null,
    durationSeconds: 42,
    totalTokens: 12000,
    estimatedCostUsd: 0.08,
    task: {
      _id: 'task-groq',
      taskId: 'groq-cursor',
      title: 'GROQ cursor pagination',
      category: 'groq',
      sourceUrl: 'https://github.com/sanity-labs/agent-e2e-evals/tree/main/evals/groq-cursor',
    },
    model: {
      _id: 'model-sonnet',
      modelId: 'anthropic/claude-sonnet-5.5',
      displayName: 'Claude Sonnet 5.5',
      provider: 'Anthropic',
    },
    harness: {
      _id: 'harness-cc',
      harnessId: 'openrouter/claude-code',
      displayName: 'Claude Code',
    },
    ...overrides,
  };
}

describe('wilsonInterval', () => {
  it('returns null when trials is 0, out of bounds, or non-finite', () => {
    expect(wilsonInterval(0, 0)).toBeNull();
    expect(wilsonInterval(-1, 5)).toBeNull();
    expect(wilsonInterval(6, 5)).toBeNull();
    expect(wilsonInterval(Number.NaN, 5)).toBeNull();
    expect(wilsonInterval(1, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('bounds 0/n and n/n strictly within [0, 1]', () => {
    const zero = wilsonInterval(0, 8);
    expect(zero).not.toBeNull();
    expect(zero!.lower).toBe(0);
    expect(zero!.upper).toBeGreaterThan(0.25);
    expect(zero!.upper).toBeLessThan(0.45);

    const perfect = wilsonInterval(8, 8);
    expect(perfect).not.toBeNull();
    expect(perfect!.lower).toBeGreaterThan(0.6);
    expect(perfect!.lower).toBeLessThan(0.75);
    expect(perfect!.upper).toBe(1);
  });

  it('matches known 50/100 Wilson 95% interval', () => {
    const ci = wilsonInterval(50, 100);
    expect(ci).not.toBeNull();
    expect(ci!.lower).toBeCloseTo(0.4038, 3);
    expect(ci!.upper).toBeCloseTo(0.5962, 3);
  });
});

describe('summarizeLanes', () => {
  it('excludes infra failures from pass@1 denominator and keeps harnesses separate', () => {
    const attempts: EvalAttemptRecord[] = [
      makeAttempt({ _id: 'a1', outcome: 'pass' }),
      makeAttempt({ _id: 'a2', outcome: 'agent', outcomeReason: 'vitest_failed' }),
      makeAttempt({ _id: 'a3', outcome: 'infra', outcomeReason: 'rate_limited_429' }),
      // Same model on a different harness must stay a separate lane
      makeAttempt({
        _id: 'a4',
        outcome: 'pass',
        harness: { _id: 'harness-oc', harnessId: 'vercel-ai-gateway/opencode', displayName: 'OpenCode' },
      }),
    ];

    const lanes = summarizeLanes(attempts);
    expect(lanes).toHaveLength(2);

    const ocLane = lanes.find((l) => l.harnessId === 'vercel-ai-gateway/opencode')!;
    expect(ocLane.passCount).toBe(1);
    expect(ocLane.gradedCount).toBe(1);
    expect(ocLane.passRate).toBe(1);

    const ccLane = lanes.find((l) => l.harnessId === 'openrouter/claude-code')!;
    expect(ccLane.passCount).toBe(1);
    expect(ccLane.agentFailCount).toBe(1);
    expect(ccLane.infraFailCount).toBe(1);
    expect(ccLane.gradedCount).toBe(2);
    expect(ccLane.passRate).toBe(0.5);
  });

  it('returns null passRate and wilson95 when all attempts in a lane are infra failures', () => {
    const lanes = summarizeLanes([
      makeAttempt({ _id: 'a1', outcome: 'infra', outcomeReason: 'sandbox_timeout' }),
      makeAttempt({ _id: 'a2', outcome: 'infra', outcomeReason: 'provider_502' }),
    ]);

    expect(lanes).toHaveLength(1);
    expect(lanes[0]!.gradedCount).toBe(0);
    expect(lanes[0]!.infraFailCount).toBe(2);
    expect(lanes[0]!.passRate).toBeNull();
    expect(lanes[0]!.wilson95).toBeNull();
    expect(formatPercent(lanes[0]!.passRate)).toBe('—');
    expect(formatWilsonRange(lanes[0]!.wilson95)).toBe('—');
  });

  it('tracks skillUsed tri-state without folding null into false', () => {
    const lanes = summarizeLanes([
      makeAttempt({ _id: 'a1', skillsInstalled: true, skillUsed: true }),
      makeAttempt({ _id: 'a2', skillsInstalled: true, skillUsed: false }),
      makeAttempt({ _id: 'a3', skillsInstalled: true, skillUsed: null }),
    ]);

    expect(lanes[0]!.skillsInstalledCount).toBe(3);
    expect(lanes[0]!.skillObservedCount).toBe(2);
    expect(lanes[0]!.skillUsedCount).toBe(1);
    expect(lanes[0]!.skillUnreportedCount).toBe(1);
    expect(formatSkillUsage(lanes[0]!)).toBe('1/2 observed (+1 unreported)');

    const allUnreported = summarizeLanes([
      makeAttempt({ _id: 'b1', skillsInstalled: true, skillUsed: null }),
    ]);
    expect(formatSkillUsage(allUnreported[0]!)).toBe('— (1 unreported)');
  });

  it('treats skillsInstalled: false with skillUsed: false as Not installed and ignores negative metrics', () => {
    const lanes = summarizeLanes([
      makeAttempt({
        _id: 'oc-1',
        skillsInstalled: false,
        skillUsed: false,
        totalTokens: -100,
        durationSeconds: -5,
      }),
      makeAttempt({
        _id: 'oc-2',
        skillsInstalled: false,
        skillUsed: false,
        totalTokens: 500,
        durationSeconds: 10,
      }),
    ]);

    expect(lanes[0]!.skillsInstalledCount).toBe(0);
    expect(lanes[0]!.skillObservedCount).toBe(0);
    expect(lanes[0]!.skillUsedCount).toBe(0);
    expect(lanes[0]!.skillUnreportedCount).toBe(0);
    expect(formatSkillUsage(lanes[0]!)).toBe('Not installed');
    expect(lanes[0]!.totalTokens).toBe(500);
    expect(lanes[0]!.totalDurationSeconds).toBe(10);
  });

  it('keeps skillsInstalled: true and false as separate lanes and matrix cells', () => {
    const attempts: EvalAttemptRecord[] = [
      makeAttempt({ _id: 'ns-1', attemptNumber: 1, outcome: 'agent', skillsInstalled: false }),
      makeAttempt({ _id: 'sk-1', attemptNumber: 1, outcome: 'pass', skillsInstalled: true, skillUsed: true }),
    ];

    const matrix = buildMatrix(attempts);
    expect(matrix.lanes).toHaveLength(2);

    const noSkills = matrix.lanes.find((l) => !l.skillsInstalled)!;
    const withSkills = matrix.lanes.find((l) => l.skillsInstalled)!;
    expect(noSkills.passCount).toBe(0);
    expect(noSkills.gradedCount).toBe(1);
    expect(withSkills.passCount).toBe(1);
    expect(withSkills.gradedCount).toBe(1);
    expect(withSkills.skillUsedCount).toBe(1);

    const nsCell = matrix.cells[makeCellKey('groq-cursor', noSkills.laneKey)]!;
    const skCell = matrix.cells[makeCellKey('groq-cursor', withSkills.laneKey)]!;
    expect(nsCell.attempts).toHaveLength(1);
    expect(skCell.attempts).toHaveLength(1);
  });

  it('does not crash when dereferenced task, model, or harness refs are null', () => {
    const attempts = [makeAttempt({ _id: 'orphan', task: null, model: null, harness: null })];
    const matrix = buildMatrix(attempts);
    expect(matrix.lanes).toHaveLength(1);
    expect(matrix.lanes[0]!.modelId).toBe('unknown-model');
    expect(matrix.lanes[0]!.harnessId).toBe('unknown-harness');
    expect(matrix.tasks).toHaveLength(1);
    expect(matrix.tasks[0]!.taskId).toBe('unknown-task');
  });
});

describe('buildMatrix & filtering', () => {
  it('aggregates multi-attempt cells and filters failures vs infra separately', () => {
    const taskB: NonNullable<EvalAttemptRecord['task']> = {
      _id: 'task-cta',
      taskId: 'cta-validation',
      title: 'CTA validation',
      category: 'schema',
      sourceUrl: null,
    };
    const attempts: EvalAttemptRecord[] = [
      makeAttempt({ _id: 'a1', attemptNumber: 2, outcome: 'pass' }),
      makeAttempt({ _id: 'a2', attemptNumber: 1, outcome: 'agent' }),
      makeAttempt({ _id: 'a3', attemptNumber: 3, outcome: 'infra' }),
      makeAttempt({ _id: 'b1', attemptNumber: 1, outcome: 'pass', task: taskB }),
    ];

    const matrix = buildMatrix(attempts);
    const laneKey = makeLaneKey('anthropic/claude-sonnet-5.5', 'openrouter/claude-code');
    const groqCell = matrix.cells[makeCellKey('groq-cursor', laneKey)]!;

    expect(groqCell.status).toBe('partial');
    expect(groqCell.passCount).toBe(1);
    expect(groqCell.agentFailCount).toBe(1);
    expect(groqCell.infraFailCount).toBe(1);
    expect(groqCell.gradedCount).toBe(2);
    expect(groqCell.attempts.map((a) => a.attemptNumber)).toEqual([1, 2, 3]);

    expect(filterMatrixTasks(matrix, 'all')).toHaveLength(2);
    expect(filterMatrixTasks(matrix, 'failures').map((t) => t.taskId)).toEqual(['groq-cursor']);
    expect(filterMatrixTasks(matrix, 'infra').map((t) => t.taskId)).toEqual(['groq-cursor']);
  });

  it('classifies cell statuses accurately', () => {
    expect(classifyCellStatus(0, 0, 0)).toBe('empty');
    expect(classifyCellStatus(0, 0, 2)).toBe('infra');
    expect(classifyCellStatus(2, 0, 1)).toBe('pass');
    expect(classifyCellStatus(0, 2, 0)).toBe('fail');
    expect(classifyCellStatus(1, 1, 0)).toBe('partial');
  });
});

describe('checkRunCountConsistency', () => {
  it('returns empty array when run summary matches fetched attempts', () => {
    const run: Pick<
      EvalRunDetail,
      'completedCount' | 'passCount' | 'agentFailCount' | 'infraFailCount' | 'gradedCount'
    > = {
      completedCount: 3,
      passCount: 1,
      agentFailCount: 1,
      infraFailCount: 1,
      gradedCount: 2,
    };
    const attempts = [
      makeAttempt({ _id: '1', outcome: 'pass' }),
      makeAttempt({ _id: '2', outcome: 'agent' }),
      makeAttempt({ _id: '3', outcome: 'infra' }),
    ];
    expect(checkRunCountConsistency(run, attempts)).toEqual([]);
  });

  it('flags mismatches when run summary differs from fetched attempts', () => {
    const run = {
      completedCount: 4,
      passCount: 2,
      agentFailCount: 1,
      infraFailCount: 1,
      gradedCount: 3,
    };
    const attempts = [makeAttempt({ _id: '1', outcome: 'pass' })];
    const mismatches = checkRunCountConsistency(run, attempts);
    expect(mismatches.map((m) => m.field)).toContain('completedCount');
    expect(mismatches.map((m) => m.field)).toContain('passCount');
  });
});

describe('buildTrendSeries', () => {
  it('reverses desc runs to chronological order and emits null gaps when a lane has no graded attempts', () => {
    const descRuns: TrendRunRecord[] = [
      {
        _id: 'run-new',
        runId: '2026-11-23',
        startedAt: '2026-11-23T06:00:00Z',
        openRouterUsageDeltaUsd: 5.1,
        infraFailCount: 1,
        attempts: [
          {
            outcome: 'pass',
            modelId: 'anthropic/claude-sonnet-5.5',
            modelName: 'Sonnet 5.5',
            harnessId: 'openrouter/claude-code',
            harnessName: 'Claude Code',
            skillsInstalled: false,
          },
          {
            outcome: 'infra',
            modelId: 'openai/gpt-6.1-terra',
            modelName: 'GPT 6.1 Terra',
            harnessId: 'openrouter/codex',
            harnessName: 'Codex',
            skillsInstalled: false,
          },
        ],
      },
      {
        _id: 'run-old',
        runId: '2026-11-16',
        startedAt: '2026-11-16T06:00:00Z',
        openRouterUsageDeltaUsd: 4.8,
        infraFailCount: 0,
        attempts: [
          {
            outcome: 'agent',
            modelId: 'anthropic/claude-sonnet-5.5',
            modelName: 'Sonnet 5.5',
            harnessId: 'openrouter/claude-code',
            harnessName: 'Claude Code',
            skillsInstalled: false,
          },
          {
            outcome: 'pass',
            modelId: 'openai/gpt-6.1-terra',
            modelName: 'GPT 6.1 Terra',
            harnessId: 'openrouter/codex',
            harnessName: 'Codex',
            skillsInstalled: false,
          },
        ],
      },
    ];

    const trend = buildTrendSeries(descRuns);
    expect(trend.runs.map((r) => r.runDocId)).toEqual(['run-old', 'run-new']);

    const gpt = trend.series.find((s) => s.modelName === 'GPT 6.1 Terra')!;
    expect(gpt.points[0]!.passRate).toBe(1);
    expect(gpt.points[1]!.passRate).toBeNull();
    expect(gpt.points[1]!.infraFailCount).toBe(1);
  });

  it('keeps skills and non-skills trend series separate on the same model and harness', () => {
    const trend = buildTrendSeries([
      {
        _id: 'run-1',
        runId: '2026-11-30',
        startedAt: '2026-11-30T06:00:00Z',
        openRouterUsageDeltaUsd: null,
        infraFailCount: 0,
        attempts: [
          {
            outcome: 'agent',
            modelId: 'google/gemini-4-hydrogen',
            modelName: 'Gemini 4 Hydrogen',
            harnessId: 'vercel-ai-gateway/opencode',
            harnessName: 'OpenCode',
            skillsInstalled: false,
          },
          {
            outcome: 'pass',
            modelId: 'google/gemini-4-hydrogen',
            modelName: 'Gemini 4 Hydrogen',
            harnessId: 'vercel-ai-gateway/opencode',
            harnessName: 'OpenCode',
            skillsInstalled: true,
          },
        ],
      },
    ]);

    expect(trend.series).toHaveLength(2);
    const noSkills = trend.series.find((s) => !s.skillsInstalled)!;
    const withSkills = trend.series.find((s) => s.skillsInstalled)!;
    expect(noSkills.points[0]!.passRate).toBe(0);
    expect(withSkills.points[0]!.passRate).toBe(1);
  });
});

describe('URL & formatting helpers', () => {
  it('allows only https URLs and valid 40-char lowercase hex git commits', () => {
    expect(safeHttpsUrl('https://github.com/sanity-labs/agent-e2e-evals')).toBe(
      'https://github.com/sanity-labs/agent-e2e-evals',
    );
    expect(safeHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpsUrl('http://example.com')).toBeNull();
    expect(safeHttpsUrl('not-a-url')).toBeNull();

    const validSha = '2dcd7472dcd7472dcd7472dcd7472dcd7472dcd7';
    expect(githubCommitUrl(validSha)).toBe(
      `https://github.com/sanity-labs/agent-e2e-evals/commit/${validSha}`,
    );
    expect(githubCommitUrl('short')).toBeNull();
    expect(githubCommitUrl('ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ')).toBeNull();
  });

  it('formats durations and tokens readably without 60s overflow', () => {
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(59.6)).toBe('1m');
    expect(formatDuration(119.6)).toBe('2m');
    expect(formatDuration(125)).toBe('2m 5s');
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(12_500)).toBe('12.5k');
    expect(formatTokens(1_500_000)).toBe('1.50M');
  });
});
