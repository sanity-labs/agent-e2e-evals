import { LaunchIcon } from '@sanity/icons/Launch';
import { useNavigateToStudioDocument } from '@sanity/sdk-react/dashboard';
import { Button } from '@sanity/ui';
import { Suspense } from 'react';
import { SANITY_DATASET, SANITY_PROJECT_ID } from '../lib/queries';
import { ErrorBoundary } from './ErrorBoundary';

interface OpenInStudioButtonProps {
  documentId: string;
  documentType: 'evalRun' | 'evalAttempt' | 'evalTask' | 'evalModel' | 'evalHarness';
  label?: string;
  fontSize?: number;
}

function OpenInStudioButtonInner({
  documentId,
  documentType,
  label = 'Open in Studio',
  fontSize = 1,
}: OpenInStudioButtonProps) {
  const { navigateToStudioDocument } = useNavigateToStudioDocument({
    documentId,
    documentType,
    projectId: SANITY_PROJECT_ID,
    dataset: SANITY_DATASET,
  });

  return (
    <Button
      mode="ghost"
      icon={LaunchIcon}
      text={label}
      fontSize={fontSize}
      padding={2}
      onClick={navigateToStudioDocument}
    />
  );
}

export function OpenInStudioButton(props: OpenInStudioButtonProps) {
  const label = props.label ?? 'Open in Studio';
  const disabledFallback = (
    <Button
      mode="ghost"
      icon={LaunchIcon}
      text={label}
      fontSize={props.fontSize ?? 1}
      padding={2}
      disabled
      title="Open inside the Sanity Dashboard to jump to Studio"
    />
  );

  return (
    <ErrorBoundary key={`${props.documentType}:${props.documentId}`} fallback={disabledFallback}>
      <Suspense fallback={disabledFallback}>
        <OpenInStudioButtonInner {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
