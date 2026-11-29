import '@sanity/ui/styles.css';
import { SanityApp, type SanityConfig } from '@sanity/sdk-react';
import { Card, Flex, Spinner, Text, ThemeProvider } from '@sanity/ui';
import { buildTheme } from '@sanity/ui/theme';
import { ToastProvider } from '@sanity/ui/toast';
import { ErrorBoundary } from './components/ErrorBoundary';
import { EvalsDashboard } from './components/EvalsDashboard';
import { SANITY_DATASET, SANITY_PROJECT_ID } from './lib/queries';

const theme = buildTheme();

const SANITY_CONFIG: SanityConfig[] = [
  {
    projectId: SANITY_PROJECT_ID,
    dataset: SANITY_DATASET,
    perspective: 'published',
  },
];

function AppLoadingFallback() {
  return (
    <Flex align="center" justify="center" style={{ minHeight: '100vh' }}>
      <Card padding={4} radius={2} border>
        <Flex align="center" gap={3}>
          <Spinner muted />
          <Text size={1} muted>
            Connecting to Sanity Content Lake...
          </Text>
        </Flex>
      </Card>
    </Flex>
  );
}

export default function App() {
  return (
    <ThemeProvider theme={theme}>
      <ToastProvider>
        <ErrorBoundary label="Agent E2E Evals failed to initialize">
          <SanityApp config={SANITY_CONFIG} fallback={<AppLoadingFallback />}>
            <EvalsDashboard />
          </SanityApp>
        </ErrorBoundary>
      </ToastProvider>
    </ThemeProvider>
  );
}
