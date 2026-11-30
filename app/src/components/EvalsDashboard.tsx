import { type DocumentHandle } from '@sanity/sdk-react';
import { useWindowTitle } from '@sanity/sdk-react/dashboard';
import { Box, Card, Container, Flex, Spinner, Stack, Text } from '@sanity/ui';
import { Suspense, useCallback, useState } from 'react';
import type { SANITY_DATASET, SANITY_PROJECT_ID } from '../lib/queries';
import { ErrorBoundary } from './ErrorBoundary';
import { RunList } from './RunList';
import { SelectedRunView } from './SelectedRunView';

export type EvalRunHandle = DocumentHandle<'evalRun', typeof SANITY_DATASET, typeof SANITY_PROJECT_ID>;

function WindowTitleSync() {
  useWindowTitle('Agent E2E Evals');
  return null;
}

export function EvalsDashboard() {
  const [selectedHandle, setSelectedHandle] = useState<EvalRunHandle | null>(null);

  const handleSelect = useCallback((handle: EvalRunHandle) => {
    setSelectedHandle(handle);
  }, []);

  return (
    <Box padding={[3, 4, 5]} style={{ minHeight: '100vh' }}>
      <ErrorBoundary fallback={null}>
        <WindowTitleSync />
      </ErrorBoundary>

      <Container width={4}>
        <Stack gap={4}>
          <Stack gap={1}>
            <Text size={4} weight="bold">
              Sanity Agent E2E Evals
            </Text>
            <Text size={1} muted>
              Published weekly eval runs across models and native agent harnesses · project f32zcp0u (production)
            </Text>
          </Stack>

          <Flex gap={4} direction={['column', 'column', 'row']} align="flex-start">
            <Box style={{ width: '100%', maxWidth: 300, flexShrink: 0 }}>
              <ErrorBoundary label="Unable to load eval runs">
                <Suspense
                  fallback={
                    <Card padding={4} radius={2} border>
                      <Flex align="center" gap={2}>
                        <Spinner muted />
                        <Text size={1} muted>
                          Loading runs...
                        </Text>
                      </Flex>
                    </Card>
                  }
                >
                  <RunList selectedHandle={selectedHandle} onSelect={handleSelect} />
                </Suspense>
              </ErrorBoundary>
            </Box>

            <Box flex={1} style={{ minWidth: 0, width: '100%' }}>
              {selectedHandle ? (
                <ErrorBoundary key={selectedHandle.documentId} label="Unable to load selected run">
                  <Suspense
                    fallback={
                      <Card padding={5} radius={2} border>
                        <Flex align="center" gap={3}>
                          <Spinner muted />
                          <Text size={1} muted>
                            Loading run details...
                          </Text>
                        </Flex>
                      </Card>
                    }
                  >
                    <SelectedRunView handle={selectedHandle} />
                  </Suspense>
                </ErrorBoundary>
              ) : (
                <Card padding={5} radius={2} border tone="transparent">
                  <Text size={1} muted>
                    Select a run from the list to inspect model scorecards, task results, and suite trends.
                  </Text>
                </Card>
              )}
            </Box>
          </Flex>
        </Stack>
      </Container>
    </Box>
  );
}
