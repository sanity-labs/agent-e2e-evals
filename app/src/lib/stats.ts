import {
  REPO_URL,
  type AttemptOutcome,
  type EvalAttemptRecord,
  type EvalRunDetail,
  type TrendRunRecord,
} from './queries';

const WILSON_Z_95 = 1.959963984540054;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;

export interface ConfidenceInterval {
  lower: number;
  upper: number;
}

export interface LaneIdentity {
  laneKey: string;
  modelId: string;
  modelName: string;
  provider: string;
  harnessId: string;
  harnessName: string;
  skillsInstalled: boolean;
}

export interface LaneSummary extends LaneIdentity {
  passCount: number;
  agentFailCount: number;
  infraFailCount: number;
  gradedCount: number;
  totalAttempts: number;
  passRate: number | null;
  wilson95: ConfidenceInterval | null;
  totalTokens: number;
  totalDurationSeconds: number;
  skillsInstalledCount: number;
  skillObservedCount: number;
  skillUsedCount: number;
  skillUnreportedCount: number;
}

export interface MatrixTask {
  taskKey: string;
  taskDocId: string | null;
  taskId: string;
  title: string;
  category: string;
  sourceUrl: string | null;
}

export type CellStatus = 'pass' | 'partial' | 'fail' | 'infra' | 'empty';

export interface MatrixCell {
  taskKey: string;
  laneKey: string;
  attempts: EvalAttemptRecord[];
  passCount: number;
  agentFailCount: number;
  infraFailCount: number;
  gradedCount: number;
  status: CellStatus;
}

export interface EvalMatrix {
  lanes: LaneSummary[];
  tasks: MatrixTask[];
  cells: Record<string, MatrixCell>;
}

export type MatrixFilter = 'all' | 'failures' | 'infra';

export interface CountMismatch {
  field: 'completedCount' | 'passCount' | 'agentFailCount' | 'infraFailCount' | 'gradedCount';
  runValue: number;
  attemptValue: number;
}

export interface TrendPoint {
  runDocId: string;
  runId: string;
  startedAt: string;
  label: string;
  passCount: number;
  gradedCount: number;
  infraFailCount: number;
  passRate: number | null;
}

export interface TrendLaneSeries {
  laneKey: string;
  modelName: string;
  harnessName: string;
  skillsInstalled: boolean;
  points: TrendPoint[];
}

export interface SuiteTrendData {
  runs: Array<{
    runDocId: string;
    runId: string;
    startedAt: string;
    label: string;
    spendUsd: number | null;
    infraFailCount: number;
  }>;
  series: TrendLaneSeries[];
}

export function normalizeOutcome(outcome: string | null | undefined): AttemptOutcome {
  if (outcome === 'pass' || outcome === 'agent' || outcome === 'infra') {
    return outcome;
  }
  return 'infra';
}

export function safeHttpsUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function githubCommitUrl(sha?: string | null): string | null {
  if (!sha || !GIT_SHA_RE.test(sha)) return null;
  return `${REPO_URL}/commit/${sha}`;
}

export function wilsonInterval(successes: number, trials: number): ConfidenceInterval | null {
  if (
    !Number.isFinite(successes) ||
    !Number.isFinite(trials) ||
    trials <= 0 ||
    successes < 0 ||
    successes > trials
  ) {
    return null;
  }
  const z = WILSON_Z_95;
  const z2 = z * z;
  const p = successes / trials;
  const denom = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials)) / denom;

  return {
    lower: Math.max(0, center - margin),
    upper: Math.min(1, center + margin),
  };
}

export function makeLaneKey(modelId: string, harnessId: string, skillsInstalled = false): string {
  return `${modelId}::${harnessId}::${skillsInstalled ? 'skills' : 'noskills'}`;
}

export function makeCellKey(taskKey: string, laneKey: string): string {
  return `${taskKey}__${laneKey}`;
}

function resolveLane(attempt: EvalAttemptRecord): LaneIdentity {
  const modelId = attempt.model?.modelId || attempt.model?._id || 'unknown-model';
  const modelName = attempt.model?.displayName || modelId;
  const provider = attempt.model?.provider || 'Unknown';
  const harnessId = attempt.harness?.harnessId || attempt.harness?._id || 'unknown-harness';
  const harnessName = attempt.harness?.displayName || harnessId;
  const skillsInstalled = attempt.skillsInstalled === true;

  return {
    laneKey: makeLaneKey(modelId, harnessId, skillsInstalled),
    modelId,
    modelName,
    provider,
    harnessId,
    harnessName,
    skillsInstalled,
  };
}

function resolveTask(attempt: EvalAttemptRecord): MatrixTask {
  const taskId = attempt.task?.taskId || attempt.task?._id || 'unknown-task';
  return {
    taskKey: taskId,
    taskDocId: attempt.task?._id ?? null,
    taskId,
    title: attempt.task?.title || taskId,
    category: attempt.task?.category || 'other',
    sourceUrl: safeHttpsUrl(attempt.task?.sourceUrl),
  };
}

export function summarizeLanes(attempts: EvalAttemptRecord[]): LaneSummary[] {
  const byLane = new Map<string, LaneSummary>();

  for (const attempt of attempts) {
    const lane = resolveLane(attempt);
    let summary = byLane.get(lane.laneKey);
    if (!summary) {
      summary = {
        ...lane,
        passCount: 0,
        agentFailCount: 0,
        infraFailCount: 0,
        gradedCount: 0,
        totalAttempts: 0,
        passRate: null,
        wilson95: null,
        totalTokens: 0,
        totalDurationSeconds: 0,
        skillsInstalledCount: 0,
        skillObservedCount: 0,
        skillUsedCount: 0,
        skillUnreportedCount: 0,
      };
      byLane.set(lane.laneKey, summary);
    }

    const outcome = normalizeOutcome(attempt.outcome);
    summary.totalAttempts += 1;
    if (outcome === 'pass') {
      summary.passCount += 1;
    } else if (outcome === 'agent') {
      summary.agentFailCount += 1;
    } else {
      summary.infraFailCount += 1;
    }

    if (
      typeof attempt.totalTokens === 'number' &&
      Number.isFinite(attempt.totalTokens) &&
      attempt.totalTokens >= 0
    ) {
      summary.totalTokens += attempt.totalTokens;
    }
    if (
      typeof attempt.durationSeconds === 'number' &&
      Number.isFinite(attempt.durationSeconds) &&
      attempt.durationSeconds >= 0
    ) {
      summary.totalDurationSeconds += attempt.durationSeconds;
    }

    if (attempt.skillsInstalled === true) {
      summary.skillsInstalledCount += 1;
      if (typeof attempt.skillUsed === 'boolean') {
        summary.skillObservedCount += 1;
        if (attempt.skillUsed) {
          summary.skillUsedCount += 1;
        }
      } else {
        summary.skillUnreportedCount += 1;
      }
    }
  }

  const summaries = Array.from(byLane.values());
  for (const summary of summaries) {
    summary.gradedCount = summary.passCount + summary.agentFailCount;
    summary.passRate = summary.gradedCount > 0 ? summary.passCount / summary.gradedCount : null;
    summary.wilson95 = wilsonInterval(summary.passCount, summary.gradedCount);
  }

  summaries.sort((a, b) => {
    const rateA = a.passRate ?? -1;
    const rateB = b.passRate ?? -1;
    if (rateB !== rateA) return rateB - rateA;
    if (b.passCount !== a.passCount) return b.passCount - a.passCount;
    return (
      a.modelName.localeCompare(b.modelName) ||
      a.harnessName.localeCompare(b.harnessName) ||
      Number(a.skillsInstalled) - Number(b.skillsInstalled)
    );
  });

  return summaries;
}

export function classifyCellStatus(
  passCount: number,
  agentFailCount: number,
  infraFailCount: number,
): CellStatus {
  const graded = passCount + agentFailCount;
  if (graded === 0) {
    return infraFailCount > 0 ? 'infra' : 'empty';
  }
  if (passCount === graded) {
    return 'pass';
  }
  if (passCount === 0) {
    return 'fail';
  }
  return 'partial';
}

export function buildMatrix(attempts: EvalAttemptRecord[]): EvalMatrix {
  const lanes = summarizeLanes(attempts);
  const tasksMap = new Map<string, MatrixTask>();
  const cells: Record<string, MatrixCell> = {};

  for (const attempt of attempts) {
    const lane = resolveLane(attempt);
    const task = resolveTask(attempt);

    if (!tasksMap.has(task.taskKey)) {
      tasksMap.set(task.taskKey, task);
    }

    const cellKey = makeCellKey(task.taskKey, lane.laneKey);
    let cell = cells[cellKey];
    if (!cell) {
      cell = {
        taskKey: task.taskKey,
        laneKey: lane.laneKey,
        attempts: [],
        passCount: 0,
        agentFailCount: 0,
        infraFailCount: 0,
        gradedCount: 0,
        status: 'empty',
      };
      cells[cellKey] = cell;
    }

    cell.attempts.push(attempt);
    const outcome = normalizeOutcome(attempt.outcome);
    if (outcome === 'pass') {
      cell.passCount += 1;
    } else if (outcome === 'agent') {
      cell.agentFailCount += 1;
    } else {
      cell.infraFailCount += 1;
    }
    cell.gradedCount = cell.passCount + cell.agentFailCount;
    cell.status = classifyCellStatus(cell.passCount, cell.agentFailCount, cell.infraFailCount);
  }

  for (const cell of Object.values(cells)) {
    cell.attempts.sort((a, b) => (a.attemptNumber ?? 0) - (b.attemptNumber ?? 0));
  }

  const tasks = Array.from(tasksMap.values()).sort(
    (a, b) => a.category.localeCompare(b.category) || a.taskId.localeCompare(b.taskId),
  );

  return { lanes, tasks, cells };
}

export function filterMatrixTasks(matrix: EvalMatrix, filter: MatrixFilter): MatrixTask[] {
  if (filter === 'all') {
    return matrix.tasks;
  }
  return matrix.tasks.filter((task) =>
    matrix.lanes.some((lane) => {
      const cell = matrix.cells[makeCellKey(task.taskKey, lane.laneKey)];
      if (!cell) return false;
      if (filter === 'failures') return cell.agentFailCount > 0;
      return cell.infraFailCount > 0;
    }),
  );
}

export function checkRunCountConsistency(
  run: Pick<
    EvalRunDetail,
    'completedCount' | 'passCount' | 'agentFailCount' | 'infraFailCount' | 'gradedCount'
  >,
  attempts: EvalAttemptRecord[],
): CountMismatch[] {
  let passCount = 0;
  let agentFailCount = 0;
  let infraFailCount = 0;

  for (const attempt of attempts) {
    const outcome = normalizeOutcome(attempt.outcome);
    if (outcome === 'pass') passCount += 1;
    else if (outcome === 'agent') agentFailCount += 1;
    else infraFailCount += 1;
  }

  const gradedCount = passCount + agentFailCount;
  const completedCount = attempts.length;

  const comparisons: Array<[CountMismatch['field'], number | null | undefined, number]> = [
    ['completedCount', run.completedCount, completedCount],
    ['passCount', run.passCount, passCount],
    ['agentFailCount', run.agentFailCount, agentFailCount],
    ['infraFailCount', run.infraFailCount, infraFailCount],
    ['gradedCount', run.gradedCount, gradedCount],
  ];

  const mismatches: CountMismatch[] = [];
  for (const [field, runValue, attemptValue] of comparisons) {
    if (typeof runValue === 'number' && runValue !== attemptValue) {
      mismatches.push({ field, runValue, attemptValue });
    }
  }
  return mismatches;
}

export function formatShortDate(iso?: string | null): string {
  if (!iso || typeof iso !== 'string') return 'Unknown';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return iso.slice(0, 10);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthIdx = Number(match[2]) - 1;
  const month = months[monthIdx] ?? match[2];
  return `${Number(match[3])} ${month}`;
}

export function formatPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

export function formatWilsonRange(ci: ConfidenceInterval | null): string {
  if (!ci) return '—';
  return `${Math.round(ci.lower * 100)}–${Math.round(ci.upper * 100)}%`;
}

export function formatSkillUsage(lane: LaneSummary): string {
  if (lane.skillsInstalledCount === 0 && lane.skillObservedCount === 0) {
    return 'Not installed';
  }
  if (lane.skillObservedCount === 0) {
    return lane.skillUnreportedCount > 0 ? `— (${lane.skillUnreportedCount} unreported)` : '—';
  }
  const base = `${lane.skillUsedCount}/${lane.skillObservedCount} observed`;
  return lane.skillUnreportedCount > 0 ? `${base} (+${lane.skillUnreportedCount} unreported)` : base;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function buildTrendSeries(descRuns: TrendRunRecord[]): SuiteTrendData {
  // Query fetches latest 12 runs descending; plot oldest -> newest left to right.
  const chronological = [...descRuns].reverse();

  const laneMeta = new Map<string, { modelName: string; harnessName: string; skillsInstalled: boolean }>();
  for (const run of chronological) {
    for (const attempt of run.attempts ?? []) {
      const modelId = attempt.modelId || 'unknown-model';
      const harnessId = attempt.harnessId || 'unknown-harness';
      const skillsInstalled = attempt.skillsInstalled === true;
      const laneKey = makeLaneKey(modelId, harnessId, skillsInstalled);
      if (!laneMeta.has(laneKey)) {
        laneMeta.set(laneKey, {
          modelName: attempt.modelName || modelId,
          harnessName: attempt.harnessName || harnessId,
          skillsInstalled,
        });
      }
    }
  }

  const runs = chronological.map((run) => ({
    runDocId: run._id,
    runId: run.runId ?? run._id,
    startedAt: run.startedAt ?? '',
    label: formatShortDate(run.startedAt),
    spendUsd: typeof run.openRouterUsageDeltaUsd === 'number' ? run.openRouterUsageDeltaUsd : null,
    infraFailCount: typeof run.infraFailCount === 'number' ? run.infraFailCount : 0,
  }));

  const series: TrendLaneSeries[] = Array.from(laneMeta.entries())
    .sort(
      ([, a], [, b]) =>
        a.modelName.localeCompare(b.modelName) ||
        a.harnessName.localeCompare(b.harnessName) ||
        Number(a.skillsInstalled) - Number(b.skillsInstalled),
    )
    .map(([laneKey, meta]) => {
      const points: TrendPoint[] = chronological.map((run) => {
        let passCount = 0;
        let agentFailCount = 0;
        let infraFailCount = 0;

        for (const attempt of run.attempts ?? []) {
          const key = makeLaneKey(
            attempt.modelId || 'unknown-model',
            attempt.harnessId || 'unknown-harness',
            attempt.skillsInstalled === true,
          );
          if (key !== laneKey) continue;
          const outcome = normalizeOutcome(attempt.outcome);
          if (outcome === 'pass') passCount += 1;
          else if (outcome === 'agent') agentFailCount += 1;
          else infraFailCount += 1;
        }

        const gradedCount = passCount + agentFailCount;
        return {
          runDocId: run._id,
          runId: run.runId ?? run._id,
          startedAt: run.startedAt ?? '',
          label: formatShortDate(run.startedAt),
          passCount,
          gradedCount,
          infraFailCount,
          passRate: gradedCount > 0 ? passCount / gradedCount : null,
        };
      });

      return {
        laneKey,
        modelName: meta.modelName,
        harnessName: meta.harnessName,
        skillsInstalled: meta.skillsInstalled,
        points,
      };
    });

  return { runs, series };
}
