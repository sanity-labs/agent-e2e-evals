import { useDocumentProjection, useDocuments } from '@sanity/sdk-react';
import { Badge, Button, Card, Flex, Stack, Text } from '@sanity/ui';
import { Suspense, useEffect } from 'react';
import { EVALS_RESOURCE, RUN_LIST_ITEM_PROJECTION } from '../lib/queries';
import { formatPercent, formatShortDate } from '../lib/stats';
import type { EvalRunHandle } from './EvalsDashboard';

interface RunListItemProps {
  handle: EvalRunHandle;
  selected: boolean;
  onSelect: (handle: EvalRunHandle) => void;
}

function RunListItemInner({ handle, selected, onSelect }: RunListItemProps) {
  const { data } = useDocumentProjection({
    ...handle,
    projection: RUN_LIST_ITEM_PROJECTION,
  });

  if (!data) return null;

  const passCount = data.passCount ?? 0;
  const gradedCount = data.gradedCount ?? 0;
  const infraFailCount = data.infraFailCount ?? 0;
  const completedCount = data.completedCount ?? 0;
  const plannedCount = data.plannedCount ?? 0;
  const rate = gradedCount > 0 ? passCount / gradedCount : null;
  const isPartial = plannedCount > 0 && completedCount < plannedCount;

  return (
    <Card
      as="button"
      type="button"
      padding={3}
      radius={2}
      border
      tone={selected ? 'primary' : 'default'}
      style={{
        width: '100%',
        textAlign: 'left',
        cursor: 'pointer',
      }}
      onClick={() => onSelect(handle)}
    >
      <Stack gap={2}>
        <Flex align="center" justify="space-between" gap={2}>
          <Text size={1} weight="semibold" textOverflow="ellipsis">
            {data.suite ?? 'eval'} · {formatShortDate(data.startedAt)}
          </Text>
          <Badge tone={selected ? 'primary' : 'default'} fontSize={0}>
            {formatPercent(rate)}
          </Badge>
        </Flex>

        <Flex align="center" justify="space-between" gap={2} wrap="wrap">
          <Text size={0} muted>
            {passCount}/{gradedCount} passed
            {infraFailCount > 0 ? ` · ${infraFailCount} infra` : ''}
          </Text>
          <Text size={0} muted>
            {typeof data.openRouterUsageDeltaUsd === 'number'
              ? `$${data.openRouterUsageDeltaUsd.toFixed(2)}`
              : '—'}
          </Text>
        </Flex>

        {isPartial && (
          <Badge tone="caution" fontSize={0}>
            Partial ({completedCount}/{plannedCount})
          </Badge>
        )}
      </Stack>
    </Card>
  );
}

interface RunListProps {
  selectedHandle: EvalRunHandle | null;
  onSelect: (handle: EvalRunHandle) => void;
}

export function RunList({ selectedHandle, onSelect }: RunListProps) {
  const { data: handles, hasMore, loadMore, isPending } = useDocuments({
    ...EVALS_RESOURCE,
    documentType: 'evalRun',
    batchSize: 25,
    orderings: [{ field: 'startedAt', direction: 'desc' }],
  });

  useEffect(() => {
    const first = handles[0];
    if (!selectedHandle && first) {
      onSelect(first);
    }
  }, [handles, selectedHandle, onSelect]);

  if (handles.length === 0) {
    return (
      <Card padding={4} radius={2} border tone="transparent">
        <Stack gap={2}>
          <Text size={1} weight="semibold">
            No eval runs published yet
          </Text>
          <Text size={1} muted>
            Once the weekly workflow publishes its first run to project f32zcp0u, runs will appear here.
          </Text>
        </Stack>
      </Card>
    );
  }

  return (
    <Stack gap={2}>
      <Text size={1} weight="semibold" muted>
        Published runs ({handles.length}{hasMore ? '+' : ''})
      </Text>
      {handles.map((handle) => (
        <Suspense
          key={handle.documentId}
          fallback={
            <Card padding={3} radius={2} border tone="transparent">
              <Text size={1} muted>
                Loading run...
              </Text>
            </Card>
          }
        >
          <RunListItemInner
            handle={handle}
            selected={selectedHandle?.documentId === handle.documentId}
            onSelect={onSelect}
          />
        </Suspense>
      ))}
      {hasMore && (
        <Button
          mode="ghost"
          text={isPending ? 'Loading...' : 'Load older runs'}
          disabled={isPending}
          onClick={loadMore}
          fontSize={1}
        />
      )}
    </Stack>
  );
}
