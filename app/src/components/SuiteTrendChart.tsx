import { useQuery } from '@sanity/sdk-react';
import { Badge, Box, Card, Flex, Stack, Text } from '@sanity/ui';
import { EVALS_RESOURCE, SUITE_TREND_QUERY } from '../lib/queries';
import { buildTrendSeries, type SuiteTrendData } from '../lib/stats';

const PRIMARY_LANE_COLOR = '#2276fc';
const LANE_COLORS = [
  PRIMARY_LANE_COLOR,
  '#2a9d8f',
  '#e76f51',
  '#9b5de5',
  '#f4a261',
  '#264653',
] as const;
const GRID_STROKE_COLOR = '#d5d9e0';
const AXIS_TEXT_COLOR = '#667085';
const ACTIVE_LABEL_COLOR = '#101828';

function laneColor(index: number): string {
  return LANE_COLORS[index % LANE_COLORS.length] ?? PRIMARY_LANE_COLOR;
}

interface SuiteTrendChartViewProps {
  suite: string;
  currentRunId: string;
  trend: SuiteTrendData;
}

export function SuiteTrendChartView({ suite, currentRunId, trend }: SuiteTrendChartViewProps) {
  const { runs, series } = trend;

  if (runs.length === 0) {
    return (
      <Card padding={4} radius={2} border tone="transparent">
        <Text size={1} muted>
          No historical runs recorded for suite &ldquo;{suite}&rdquo;.
        </Text>
      </Card>
    );
  }

  const width = 760;
  const height = 220;
  const padLeft = 44;
  const padRight = 24;
  const padTop = 18;
  const padBottom = 38;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const xFor = (idx: number) => {
    if (runs.length === 1) return padLeft + plotW / 2;
    return padLeft + (idx / (runs.length - 1)) * plotW;
  };
  const yFor = (rate: number) => padTop + (1 - rate) * plotH;

  return (
    <Card padding={4} radius={2} border shadow={1}>
      <Stack gap={3}>
        <Flex align="center" justify="space-between" wrap="wrap" gap={2}>
          <Stack gap={1}>
            <Text size={2} weight="semibold">
              Suite trend — {suite}
            </Text>
            <Text size={1} muted>
              Latest {runs.length} {runs.length === 1 ? 'run' : 'runs'} (oldest → newest) · gaps indicate no graded attempts
            </Text>
          </Stack>

          <Flex gap={2} wrap="wrap">
            {series.map((lane, index) => {
              const color = laneColor(index);
              return (
                <Flex key={lane.laneKey} align="center" gap={1}>
                  <span
                    style={{
                      display: 'inline-block',
                      width: 10,
                      height: 10,
                      borderRadius: '50%',
                      backgroundColor: color,
                    }}
                  />
                  <Text size={0}>
                    {lane.modelName} ({lane.harnessName}{lane.skillsInstalled ? ' + skills' : ''})
                  </Text>
                </Flex>
              );
            })}
          </Flex>
        </Flex>

        <Box style={{ overflowX: 'auto' }}>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={`Pass rate trend for suite ${suite}`}
            style={{ width: '100%', maxWidth: width, height: 'auto', display: 'block' }}
          >
            {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
              const y = yFor(tick);
              return (
                <g key={tick}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    stroke={GRID_STROKE_COLOR}
                    strokeDasharray={tick === 0 ? undefined : '3 3'}
                    strokeWidth={1}
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 4}
                    textAnchor="end"
                    fontSize={10}
                    fill={AXIS_TEXT_COLOR}
                  >
                    {Math.round(tick * 100)}%
                  </text>
                </g>
              );
            })}

            {runs.map((run, idx) => {
              const x = xFor(idx);
              const isCurrent = run.runDocId === currentRunId;
              return (
                <g key={run.runDocId}>
                  {isCurrent && (
                    <line
                      x1={x}
                      y1={padTop}
                      x2={x}
                      y2={padTop + plotH}
                      stroke={PRIMARY_LANE_COLOR}
                      strokeOpacity={0.25}
                      strokeWidth={6}
                    />
                  )}
                  <text
                    x={x}
                    y={height - 20}
                    textAnchor="middle"
                    fontSize={10}
                    fontWeight={isCurrent ? 700 : 400}
                    fill={isCurrent ? ACTIVE_LABEL_COLOR : AXIS_TEXT_COLOR}
                  >
                    {run.label}
                  </text>
                  <text
                    x={x}
                    y={height - 6}
                    textAnchor="middle"
                    fontSize={9}
                    fill={AXIS_TEXT_COLOR}
                  >
                    {run.spendUsd !== null ? `$${run.spendUsd.toFixed(2)}` : '—'}
                    {run.infraFailCount > 0 ? ` · ${run.infraFailCount}i` : ''}
                  </text>
                </g>
              );
            })}

            {series.map((lane, laneIdx) => {
              const color = laneColor(laneIdx);
              const segments: string[] = [];
              let currentPath = '';

              lane.points.forEach((pt, idx) => {
                if (pt.passRate === null) {
                  if (currentPath) {
                    segments.push(currentPath);
                    currentPath = '';
                  }
                  return;
                }
                const x = xFor(idx);
                const y = yFor(pt.passRate);
                currentPath += currentPath ? ` L ${x} ${y}` : `M ${x} ${y}`;
              });
              if (currentPath) {
                segments.push(currentPath);
              }

              return (
                <g key={lane.laneKey}>
                  {segments.map((d, segIdx) => (
                    <path
                      key={segIdx}
                      d={d}
                      fill="none"
                      stroke={color}
                      strokeWidth={2}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                  ))}
                  {lane.points.map((pt, idx) => {
                    if (pt.passRate === null) return null;
                    const x = xFor(idx);
                    const y = yFor(pt.passRate);
                    return (
                      <circle key={pt.runDocId} cx={x} cy={y} r={3.5} fill={color}>
                        <title>
                          {`${lane.modelName} (${lane.harnessName}) on ${pt.label}: ${pt.passCount}/${pt.gradedCount} (${Math.round(pt.passRate * 100)}%)${pt.infraFailCount > 0 ? `, ${pt.infraFailCount} infra` : ''}`}
                        </title>
                      </circle>
                    );
                  })}
                </g>
              );
            })}
          </svg>
        </Box>

        {runs.some((run) => run.infraFailCount > 0) && (
          <Flex align="center" gap={2}>
            <Badge tone="caution" fontSize={0}>
              i = infra failures
            </Badge>
            <Text size={0} muted>
              Infra failures are marked under each date and excluded from pass rates.
            </Text>
          </Flex>
        )}
      </Stack>
    </Card>
  );
}

interface SuiteTrendChartProps {
  suite: string;
  currentRunId: string;
}

export function SuiteTrendChart({ suite, currentRunId }: SuiteTrendChartProps) {
  const { data } = useQuery({
    ...EVALS_RESOURCE,
    query: SUITE_TREND_QUERY,
    params: { suite },
  });

  const trend = buildTrendSeries(data ?? []);
  return <SuiteTrendChartView suite={suite} currentRunId={currentRunId} trend={trend} />;
}
