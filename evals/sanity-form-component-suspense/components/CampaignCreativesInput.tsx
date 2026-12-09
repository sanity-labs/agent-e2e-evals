import { useDocumentProjection } from '@sanity/sdk-react';
import { Card, Stack, Text } from '@sanity/ui';
import { type ArrayOfObjectsInputProps, useFormValue } from 'sanity';

interface AltTextProjection {
  missingAltText: number;
}

const MISSING_ALT_PROJECTION = `{
  "missingAltText": count(creatives[!defined(@->altText) || @->altText == ""])
}`;

/**
 * Custom input for `campaign.creatives`.
 *
 * Shows the built-in array editor alongside a live summary card reporting how many
 * referenced `creative` documents are missing `altText`.
 *
 * Preserve `data-missing-alt-text={String(count)}` on the summary `<Card>` whenever
 * `creatives` is non-empty (including when `count` is `0`).
 */
export function CampaignCreativesInput(props: ArrayOfObjectsInputProps) {
  const documentId = useFormValue(['_id']) as string | undefined;
  const creatives = props.value;
  const hasCreatives = Array.isArray(creatives) && creatives.length > 0;

  const { data } = useDocumentProjection<AltTextProjection>({
    documentId: documentId ?? '',
    documentType: 'campaign',
    projection: MISSING_ALT_PROJECTION,
  });

  const missing = data?.missingAltText ?? 0;

  return (
    <Stack gap={3}>
      {props.renderDefault(props)}
      {hasCreatives ? (
        <Card
          padding={3}
          radius={2}
          tone={missing > 0 ? 'critical' : 'positive'}
          data-missing-alt-text={String(missing)}
        >
          <Text size={1}>
            {missing > 0
              ? `${missing} creative(s) missing alt text`
              : 'All creatives have alt text'}
          </Text>
        </Card>
      ) : null}
    </Stack>
  );
}
