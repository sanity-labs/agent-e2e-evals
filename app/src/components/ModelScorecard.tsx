import { Badge, Box, Card, Flex, Grid, Stack, Text } from '@sanity/ui';
import {
  formatDuration,
  formatPercent,
  formatSkillUsage,
  formatTokens,
  formatWilsonRange,
  type LaneSummary,
} from '../lib/stats';

interface ModelScorecardProps {
  lanes: LaneSummary[];
}

function passRateTone(rate: number | null): 'positive' | 'caution' | 'critical' | 'default' {
  if (rate === null) return 'default';
  if (rate >= 0.8) return 'positive';
  if (rate >= 0.5) return 'caution';
  return 'critical';
}

export function ModelScorecard({ lanes }: ModelScorecardProps) {
  if (lanes.length === 0) {
    return (
      <Card padding={4} radius={2} border tone="transparent">
        <Text size={1} muted>
          No attempts recorded for this run yet.
        </Text>
      </Card>
    );
  }

  return (
    <Stack gap={3}>
      <Flex align="center" justify="space-between" wrap="wrap" gap={2}>
        <Text size={2} weight="semibold">
          Model &amp; harness scorecard
        </Text>
        <Text size={1} muted>
          pass@1 excludes infrastructure failures · 95% Wilson CI shown beside raw counts
        </Text>
      </Flex>

      <Grid gridTemplateColumns={[1, 2, Math.min(lanes.length, 4)]} gap={3}>
        {lanes.map((lane) => (
          <Card key={lane.laneKey} padding={4} radius={2} border shadow={1}>
            <Stack gap={3}>
              <Stack gap={1}>
                <Flex align="center" justify="space-between" gap={2}>
                  <Text size={2} weight="semibold" textOverflow="ellipsis">
                    {lane.modelName}
                  </Text>
                  <Badge tone={passRateTone(lane.passRate)} fontSize={1}>
                    {formatPercent(lane.passRate)}
                  </Badge>
                </Flex>
                <Text size={1} muted textOverflow="ellipsis">
                  {lane.harnessName}{lane.skillsInstalled ? ' + skills' : ''} · {lane.provider}
                </Text>
              </Stack>

              <Flex align="baseline" justify="space-between" gap={2} wrap="wrap">
                <Text size={3} weight="bold">
                  {lane.passCount}/{lane.gradedCount}
                </Text>
                <Text size={1} muted>
                  95% CI {formatWilsonRange(lane.wilson95)}
                </Text>
              </Flex>

              <Flex gap={2} wrap="wrap">
                {lane.agentFailCount > 0 && (
                  <Badge tone="critical" fontSize={0}>
                    {lane.agentFailCount} model fail
                  </Badge>
                )}
                {lane.infraFailCount > 0 && (
                  <Badge tone="caution" fontSize={0}>
                    {lane.infraFailCount} infra (excluded)
                  </Badge>
                )}
                {lane.gradedCount === 0 && (
                  <Badge tone="caution" fontSize={0}>
                    No graded attempts
                  </Badge>
                )}
              </Flex>

              <Box paddingTop={2} style={{ borderTop: '1px solid var(--card-border-color)' }}>
                <Stack gap={2}>
                  <Flex justify="space-between" gap={2}>
                    <Text size={1} muted>
                      Tokens
                    </Text>
                    <Text size={1}>{formatTokens(lane.totalTokens)}</Text>
                  </Flex>
                  <Flex justify="space-between" gap={2}>
                    <Text size={1} muted>
                      Total time
                    </Text>
                    <Text size={1}>{formatDuration(lane.totalDurationSeconds)}</Text>
                  </Flex>
                  <Flex justify="space-between" gap={2}>
                    <Text size={1} muted>
                      Skills
                    </Text>
                    <Text size={1}>{formatSkillUsage(lane)}</Text>
                  </Flex>
                </Stack>
              </Box>
            </Stack>
          </Card>
        ))}
      </Grid>
    </Stack>
  );
}
