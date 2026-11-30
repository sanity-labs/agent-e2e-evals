import { ThemeProvider } from '@sanity/ui';
import { buildTheme } from '@sanity/ui/theme';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AttemptInspector } from '../components/AttemptInspector';
import { ModelScorecard } from '../components/ModelScorecard';
import { RunHeader } from '../components/RunHeader';
import { SuiteTrendChartView } from '../components/SuiteTrendChart';
import { TaskModelMatrix } from '../components/TaskModelMatrix';
import type { EvalAttemptRecord, EvalRunDetail } from './queries';
import { buildMatrix, buildTrendSeries, makeCellKey, makeLaneKey } from './stats';

const theme = buildTheme();

function renderThemed(node: React.ReactNode): string {
  return renderToStaticMarkup(<ThemeProvider theme={theme}>{node}</ThemeProvider>);
}

const sampleRun: EvalRunDetail = {
  _id: 'evalRun-weekly-2026-11-30',
  runId: '2026-11-30T06-00-00Z',
  suite: 'weekly-v1',
  trigger: 'schedule',
  startedAt: '2026-11-30T06:00:00Z',
  endedAt: '2026-11-30T06:45:00Z',
  gitCommit: '2dcd7472dcd7472dcd7472dcd7472dcd7472dcd7',
  agentEvalVersion: '2.6.0',
  skillsRef: null,
  runsPerTask: 1,
  workflowRunUrl: 'https://github.com/sanity-labs/agent-e2e-evals/actions/runs/12345',
  openRouterUsageDeltaUsd: 5.42,
  plannedCount: 32,
  completedCount: 30,
  passCount: 22,
  agentFailCount: 6,
  infraFailCount: 2,
  gradedCount: 28,
  notes: 'OpenRouter 429 burst on two Gemini attempts.',
};

const sampleAttempts: EvalAttemptRecord[] = [
  {
    _id: 'att-1',
    experimentName: 'sonnet-cc',
    attemptNumber: 1,
    outcome: 'pass',
    outcomeReason: 'passed',
    agentCliVersion: 'claude-code@2.1.0',
    verifier: 'separate',
    skillsInstalled: true,
    skillUsed: true,
    durationSeconds: 38,
    totalTokens: 15_000,
    estimatedCostUsd: 0.11,
    task: {
      _id: 't1',
      taskId: 'cta-validation',
      title: 'CTA validation',
      category: 'schema',
      sourceUrl: null,
    },
    model: {
      _id: 'm1',
      modelId: 'anthropic/claude-sonnet-5.5',
      displayName: 'Sonnet 5.5',
      provider: 'Anthropic',
    },
    harness: {
      _id: 'h1',
      harnessId: 'openrouter/claude-code',
      displayName: 'Claude Code',
    },
  },
  {
    _id: 'att-2',
    experimentName: 'gemini-oc',
    attemptNumber: 1,
    outcome: 'infra',
    outcomeReason: 'rate_limited_429',
    agentCliVersion: null,
    verifier: 'separate',
    skillsInstalled: true,
    skillUsed: null,
    durationSeconds: 12,
    totalTokens: 0,
    estimatedCostUsd: null,
    task: {
      _id: 't1',
      taskId: 'cta-validation',
      title: 'CTA validation',
      category: 'schema',
      sourceUrl: null,
    },
    model: {
      _id: 'm2',
      modelId: 'google/gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      provider: 'Google',
    },
    harness: {
      _id: 'h2',
      harnessId: 'vercel-ai-gateway/opencode',
      displayName: 'OpenCode',
    },
  },
];

describe('UI render smoke tests', () => {
  it('renders RunHeader with partial-run badge, spend, and read-only notes', () => {
    const html = renderThemed(<RunHeader run={sampleRun} showStudioLinks={false} />);
    expect(html).toContain('weekly-v1');
    expect(html).toContain('Partial run (30/32)');
    expect(html).toContain('$5.42');
    expect(html).toContain('OpenRouter 429 burst on two Gemini attempts.');
  });

  it('renders empty state gracefully', () => {
    const emptyMatrix = buildMatrix([]);
    const scorecardHtml = renderThemed(<ModelScorecard lanes={emptyMatrix.lanes} />);
    expect(scorecardHtml).toContain('No attempts recorded for this run yet.');

    const matrixHtml = renderThemed(
      <TaskModelMatrix
        matrix={emptyMatrix}
        filter="all"
        onFilterChange={() => {}}
        selectedCellKey={null}
        onSelectCell={() => {}}
      />,
    );
    expect(matrixHtml).toContain('No tasks recorded for this run.');
  });

  it('renders populated and all-infra lanes without NaN or 0% false scores', () => {
    const matrix = buildMatrix(sampleAttempts);
    const scorecardHtml = renderThemed(<ModelScorecard lanes={matrix.lanes} />);
    expect(scorecardHtml).toContain('Sonnet 5.5');
    expect(scorecardHtml).toContain('Gemini 4 Hydrogen');
    expect(scorecardHtml).toContain('OpenCode + skills');
    expect(scorecardHtml).toContain('No graded attempts');
    expect(scorecardHtml).toContain('1 infra (excluded)');
    expect(scorecardHtml).not.toContain('NaN');

    const matrixHtml = renderThemed(
      <TaskModelMatrix
        matrix={matrix}
        filter="all"
        onFilterChange={() => {}}
        selectedCellKey={null}
        onSelectCell={() => {}}
      />,
    );
    expect(matrixHtml).toContain('CTA validation');
    expect(matrixHtml).toContain('PASS');
    expect(matrixHtml).toContain('INFRA');

    const laneKey = makeLaneKey('google/gemini-4-hydrogen', 'vercel-ai-gateway/opencode', true);
    const cellKey = makeCellKey('cta-validation', laneKey);
    const inspectorHtml = renderThemed(
      <AttemptInspector
        cell={matrix.cells[cellKey]!}
        task={matrix.tasks[0]}
        lane={matrix.lanes.find((l) => l.laneKey === laneKey)}
        onClose={() => {}}
        showStudioLinks={false}
      />,
    );
    expect(inspectorHtml).toContain('rate_limited_429');
    expect(inspectorHtml).toContain('INFRA (EXCLUDED)');
  });

  it('renders SuiteTrendChart SVG cleanly including null-gap lanes', () => {
    const trend = buildTrendSeries([
      {
        _id: sampleRun._id,
        runId: sampleRun.runId,
        startedAt: sampleRun.startedAt,
        openRouterUsageDeltaUsd: 5.42,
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
            modelId: 'google/gemini-4-hydrogen',
            modelName: 'Gemini 4 Hydrogen',
            harnessId: 'vercel-ai-gateway/opencode',
            harnessName: 'OpenCode',
            skillsInstalled: false,
          },
        ],
      },
    ]);

    const html = renderThemed(
      <SuiteTrendChartView suite="weekly-v1" currentRunId={sampleRun._id} trend={trend} />,
    );
    expect(html).toContain('<svg');
    expect(html).toContain('Suite trend — weekly-v1');
    expect(html).not.toContain('NaN');
  });

  it('renders skillsInstalled: false, skillUsed: false as Skills: off and Not installed', () => {
    const noSkillsAttempt: EvalAttemptRecord = {
      ...sampleAttempts[1]!,
      _id: 'att-opencode-noskills',
      outcome: 'pass',
      outcomeReason: 'passed',
      skillsInstalled: false,
      skillUsed: false,
    };
    const matrix = buildMatrix([noSkillsAttempt]);
    const scorecardHtml = renderThemed(<ModelScorecard lanes={matrix.lanes} />);
    expect(scorecardHtml).toContain('Not installed');
    expect(scorecardHtml).not.toContain('observed');

    const laneKey = makeLaneKey('google/gemini-4-hydrogen', 'vercel-ai-gateway/opencode');
    const cellKey = makeCellKey('cta-validation', laneKey);
    const inspectorHtml = renderThemed(
      <AttemptInspector
        cell={matrix.cells[cellKey]!}
        task={matrix.tasks[0]}
        lane={matrix.lanes[0]}
        onClose={() => {}}
        showStudioLinks={false}
      />,
    );
    expect(inspectorHtml).toContain('Skills: off');
    expect(inspectorHtml).not.toContain('Skills: installed');
  });
});
