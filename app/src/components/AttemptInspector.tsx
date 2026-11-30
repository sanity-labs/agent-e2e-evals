import { CloseIcon } from '@sanity/icons/Close';
import { Badge, Button, Card, Flex, Stack, Text } from '@sanity/ui';
import {
  formatDuration,
  formatTokens,
  normalizeOutcome,
  type LaneSummary,
  type MatrixCell,
  type MatrixTask,
} from '../lib/stats';
import { OpenInStudioButton } from './OpenInStudioButton';

interface AttemptInspectorProps {
  cell: MatrixCell;
  task: MatrixTask | undefined;
  lane: LaneSummary | undefined;
  onClose: () => void;
  showStudioLinks?: boolean;
}

function outcomeBadge(
  outcome: string | null | undefined,
): { text: string; tone: 'positive' | 'critical' | 'caution' } {
  const normalized = normalizeOutcome(outcome);
  if (normalized === 'pass') return { text: 'PASS', tone: 'positive' };
  if (normalized === 'agent') return { text: 'MODEL FAIL', tone: 'critical' };
  return { text: 'INFRA (EXCLUDED)', tone: 'caution' };
}

function formatSkillFlag(installed?: boolean | null, used?: boolean | null): string {
  if (!installed) {
    return used === true ? 'Skills: off (unexpected read)' : 'Skills: off';
  }
  if (used === true) return 'Skills: used';
  if (used === false) return 'Skills: installed, not used';
  return 'Skills: installed (usage unreported)';
}

export function AttemptInspector({
  cell,
  task,
  lane,
  onClose,
  showStudioLinks = true,
}: AttemptInspectorProps) {
  return (
    <Card padding={4} radius={2} border shadow={2} tone="transparent">
      <Stack gap={4}>
        <Flex align="flex-start" justify="space-between" gap={3}>
          <Stack gap={1}>
            <Text size={2} weight="semibold">
              {task?.title ?? cell.taskKey} × {lane?.modelName ?? cell.laneKey}
            </Text>
            <Text size={1} muted>
              {lane?.harnessName ?? 'Unknown harness'} · {cell.passCount}/{cell.gradedCount} graded passed
              {cell.infraFailCount > 0 ? ` · ${cell.infraFailCount} infra` : ''}
            </Text>
          </Stack>
          <Flex align="center" gap={2}>
            {task?.sourceUrl && (
              <Button
                as="a"
                href={task.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                mode="ghost"
                text="Task source"
                fontSize={1}
                padding={2}
              />
            )}
            <Button
              mode="bleed"
              icon={CloseIcon}
              aria-label="Close inspector"
              padding={2}
              onClick={onClose}
            />
          </Flex>
        </Flex>

        <Stack gap={3}>
          {cell.attempts.map((attempt) => {
            const badge = outcomeBadge(attempt.outcome);
            return (
              <Card key={attempt._id} padding={3} radius={2} border>
                <Stack gap={2}>
                  <Flex align="center" justify="space-between" wrap="wrap" gap={2}>
                    <Flex align="center" gap={2} wrap="wrap">
                      <Badge tone={badge.tone} fontSize={0}>
                        {badge.text}
                      </Badge>
                      <Text size={1} weight="semibold">
                        Attempt #{attempt.attemptNumber ?? '—'}
                      </Text>
                      <Text size={1} muted>
                        {attempt.experimentName ?? '—'}
                      </Text>
                    </Flex>
                    {showStudioLinks && (
                      <OpenInStudioButton
                        documentId={attempt._id}
                        documentType="evalAttempt"
                        label="Open attempt in Studio"
                        fontSize={0}
                      />
                    )}
                  </Flex>

                  <Text size={1}>
                    <strong>Reason:</strong> {attempt.outcomeReason || '—'}
                  </Text>

                  <Flex gap={3} wrap="wrap">
                    {attempt.agentCliVersion && (
                      <Text size={1} muted>
                        CLI: {attempt.agentCliVersion}
                      </Text>
                    )}
                    {typeof attempt.durationSeconds === 'number' && (
                      <Text size={1} muted>
                        Time: {formatDuration(attempt.durationSeconds)}
                      </Text>
                    )}
                    {typeof attempt.totalTokens === 'number' && (
                      <Text size={1} muted>
                        Tokens: {formatTokens(attempt.totalTokens)}
                      </Text>
                    )}
                    {typeof attempt.estimatedCostUsd === 'number' && (
                      <Text size={1} muted>
                        Est. cost: ${attempt.estimatedCostUsd.toFixed(4)} (harness est.)
                      </Text>
                    )}
                    <Text size={1} muted>
                      {formatSkillFlag(attempt.skillsInstalled, attempt.skillUsed)}
                    </Text>
                  </Flex>
                </Stack>
              </Card>
            );
          })}
        </Stack>
      </Stack>
    </Card>
  );
}
