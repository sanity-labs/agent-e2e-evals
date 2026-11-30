import { WarningOutlineIcon } from '@sanity/icons/WarningOutline';
import type { StructureResolver } from 'sanity/structure';

export const structure: StructureResolver = (S) =>
  S.list()
    .title('Agent E2E Evals')
    .items([
      S.documentTypeListItem('evalRun').title('Weekly Runs'),
      S.documentTypeListItem('evalAttempt').title('Attempts'),
      S.listItem()
        .title('Infra Failures')
        .icon(WarningOutlineIcon)
        .child(
          S.documentList()
            .title('Infrastructure Failures (excluded from pass@1)')
            .filter('_type == "evalAttempt" && outcome == "infra"')
            .defaultOrdering([{ field: '_createdAt', direction: 'desc' }]),
        ),
      S.divider(),
      S.documentTypeListItem('evalTask').title('Tasks'),
      S.documentTypeListItem('evalModel').title('Models'),
      S.documentTypeListItem('evalHarness').title('Harnesses'),
    ]);
