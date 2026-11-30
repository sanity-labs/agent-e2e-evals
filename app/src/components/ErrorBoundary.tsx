import { Card, Stack, Text } from '@sanity/ui';
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode;
  label?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is rendered in fallback UI; avoid leaking noisy stack traces to console.
  }

  override render() {
    if (this.state.error) {
      if (this.props.fallback !== undefined) {
        return this.props.fallback;
      }
      return (
        <Card padding={4} radius={2} tone="critical" border>
          <Stack gap={2}>
            <Text size={1} weight="semibold">
              {this.props.label ?? 'Unable to load this section'}
            </Text>
            <Text size={1} muted>
              {this.state.error.message}
            </Text>
          </Stack>
        </Card>
      );
    }
    return this.props.children;
  }
}
