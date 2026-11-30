import { Badge, Box, Button, Card, Flex, Stack, Text } from '@sanity/ui';
import { type EvalRunDetail } from '../lib/queries';
import { formatPercent, formatShortDate, githubCommitUrl, safeHttpsUrl } from '../lib/stats';
import { OpenInStudioButton } from './OpenInStudioButton';

interface RunHeaderProps {
  run: EvalRunDetail;
  showStudioLinks?: boolean;
}

export function RunHeader({ run, showStudioLinks = true }: RunHeaderProps) {
  const passCount = run.passCount ?? 0;
  const gradedCount = run.gradedCount ?? 0;
  const infraFailCount = run.infraFailCount ?? 0;
  const completedCount = run.completedCount ?? 0;
  const plannedCount = run.plannedCount ?? 0;
  const isPartial = plannedCount > 0 && completedCount < plannedCount;
  const overallRate = gradedCount > 0 ? passCount / gradedCount : null;
  const workflowUrl = safeHttpsUrl(run.workflowRunUrl);
  const commitUrl = githubCommitUrl(run.gitCommit);

  return (
    <Card padding={4} radius={2} border shadow={1}>
      <Stack gap={3}>
        <Flex align="flex-start" justify="space-between" wrap="wrap" gap={3}>
          <Stack gap={2}>
            <Flex align="center" gap={2} wrap="wrap">
              <Text size={3} weight="bold">
                {run.suite ?? 'eval'} — {formatShortDate(run.startedAt)}
              </Text>
              {run.trigger && (
                <Badge tone="primary" fontSize={1}>
                  {run.trigger}
                </Badge>
              )}
              {isPartial && (
                <Badge tone="caution" fontSize={1}>
                  Partial run ({completedCount}/{plannedCount})
                </Badge>
              )}
              {infraFailCount > 0 && (
                <Badge tone="caution" fontSize={1}>
                  {infraFailCount} infra excluded
                </Badge>
              )}
            </Flex>
            <Text size={1} muted>
              Run ID: {run.runId ?? run._id}
            </Text>
          </Stack>

          <Flex align="center" gap={2} wrap="wrap">
            {workflowUrl && (
              <Button
                as="a"
                href={workflowUrl}
                target="_blank"
                rel="noopener noreferrer"
                mode="ghost"
                text="GitHub run"
                fontSize={1}
                padding={2}
              />
            )}
            {commitUrl && run.gitCommit && (
              <Button
                as="a"
                href={commitUrl}
                target="_blank"
                rel="noopener noreferrer"
                mode="ghost"
                text={`Commit ${run.gitCommit.slice(0, 7)}`}
                fontSize={1}
                padding={2}
              />
            )}
            {showStudioLinks && (
              <OpenInStudioButton
                documentId={run._id}
                documentType="evalRun"
                label="Open run in Studio"
              />
            )}
          </Flex>
        </Flex>

        <Flex gap={4} wrap="wrap">
          <Stack gap={1}>
            <Text size={0} muted>
              Overall pass@1
            </Text>
            <Text size={2} weight="semibold">
              {formatPercent(overallRate)} ({passCount}/{gradedCount})
            </Text>
          </Stack>
          <Stack gap={1}>
            <Text size={0} muted>
              OpenRouter spend
            </Text>
            <Text size={2} weight="semibold">
              {typeof run.openRouterUsageDeltaUsd === 'number'
                ? `$${run.openRouterUsageDeltaUsd.toFixed(2)}`
                : '—'}
            </Text>
          </Stack>
          <Stack gap={1}>
            <Text size={0} muted>
              Runs / task
            </Text>
            <Text size={2} weight="semibold">
              {run.runsPerTask ?? '—'}
            </Text>
          </Stack>
          <Stack gap={1}>
            <Text size={0} muted>
              agent-eval
            </Text>
            <Text size={2} weight="semibold">
              {run.agentEvalVersion ?? '—'}
            </Text>
          </Stack>
          {run.skillsRef && (
            <Stack gap={1}>
              <Text size={0} muted>
                Skills ref
              </Text>
              <Text size={2} weight="semibold">
                {run.skillsRef.slice(0, 10)}
              </Text>
            </Stack>
          )}
        </Flex>

        {run.notes && run.notes.trim().length > 0 && (
          <Box paddingTop={2} style={{ borderTop: '1px solid var(--card-border-color)' }}>
            <Stack gap={1}>
              <Text size={0} weight="semibold" muted>
                Notes (edit in Studio)
              </Text>
              <Text size={1} style={{ whiteSpace: 'pre-wrap' }}>
                {run.notes}
              </Text>
            </Stack>
          </Box>
        )}
      </Stack>
    </Card>
  );
}
