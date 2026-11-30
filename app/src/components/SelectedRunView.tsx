import { useDocumentProjection } from '@sanity/sdk-react';
import { Card, Spinner, Stack, Text } from '@sanity/ui';
import { Suspense } from 'react';
import { RUN_DETAIL_PROJECTION } from '../lib/queries';
import { ErrorBoundary } from './ErrorBoundary';
import type { EvalRunHandle } from './EvalsDashboard';
import { RunDetail } from './RunDetail';
import { RunHeader } from './RunHeader';
import { SuiteTrendChart } from './SuiteTrendChart';

interface SelectedRunViewProps {
  handle: EvalRunHandle;
}

function SectionLoading({ label }: { label: string }) {
  return (
    <Card padding={4} radius={2} border tone="transparent">
      <Stack gap={3} style={{ alignItems: 'center' }}>
        <Spinner muted />
        <Text size={1} muted>
          {label}
        </Text>
      </Stack>
    </Card>
  );
}

export function SelectedRunView({ handle }: SelectedRunViewProps) {
  const { data: run } = useDocumentProjection({
    ...handle,
    projection: RUN_DETAIL_PROJECTION,
  });

  if (!run) {
    return (
      <Card padding={4} radius={2} border tone="transparent">
        <Text size={1} muted>
          Selected run document could not be loaded.
        </Text>
      </Card>
    );
  }

  return (
    <Stack gap={4}>
      <RunHeader run={run} />

      <ErrorBoundary key={run._id} label="Unable to load attempts for this run">
        <Suspense fallback={<SectionLoading label="Loading run attempts..." />}>
          <RunDetail run={run} />
        </Suspense>
      </ErrorBoundary>

      {run.suite && (
        <ErrorBoundary key={run.suite} label="Unable to load suite trend">
          <Suspense fallback={<SectionLoading label="Loading suite trend..." />}>
            <SuiteTrendChart suite={run.suite} currentRunId={run._id} />
          </Suspense>
        </ErrorBoundary>
      )}
    </Stack>
  );
}
