import { useQuery } from '@sanity/sdk-react';
import { Card, Stack, Text } from '@sanity/ui';
import { useEffect, useState } from 'react';
import { RUN_ATTEMPTS_QUERY, type EvalAttemptRecord, type EvalRunDetail } from '../lib/queries';
import {
  buildMatrix,
  checkRunCountConsistency,
  type MatrixFilter,
} from '../lib/stats';
import { AttemptInspector } from './AttemptInspector';
import { ModelScorecard } from './ModelScorecard';
import { TaskModelMatrix } from './TaskModelMatrix';

interface RunDetailProps {
  run: EvalRunDetail;
}

export function RunDetail({ run }: RunDetailProps) {
  const { data } = useQuery<EvalAttemptRecord[]>({
    query: RUN_ATTEMPTS_QUERY,
    params: { runId: run._id },
  });

  const [filter, setFilter] = useState<MatrixFilter>('all');
  const [selectedCellKey, setSelectedCellKey] = useState<string | null>(null);

  useEffect(() => {
    setSelectedCellKey(null);
    setFilter('all');
  }, [run._id]);

  const attempts = data ?? [];
  const matrix = buildMatrix(attempts);
  const mismatches = checkRunCountConsistency(run, attempts);

  const selectedCell = selectedCellKey ? matrix.cells[selectedCellKey] : undefined;
  const selectedTask = selectedCell
    ? matrix.tasks.find((task) => task.taskKey === selectedCell.taskKey)
    : undefined;
  const selectedLane = selectedCell
    ? matrix.lanes.find((lane) => lane.laneKey === selectedCell.laneKey)
    : undefined;

  return (
    <Stack gap={4}>
      {mismatches.length > 0 && (
        <Card padding={3} radius={2} tone="caution" border>
          <Stack gap={1}>
            <Text size={1} weight="semibold">
              Run summary differs from fetched attempt documents
            </Text>
            <Text size={1} muted>
              Scorecard and matrix below reflect the {attempts.length} fetched attempts.{' '}
              {mismatches
                .map((item) => `${item.field}: run=${item.runValue} vs attempts=${item.attemptValue}`)
                .join(' · ')}
            </Text>
          </Stack>
        </Card>
      )}

      <ModelScorecard lanes={matrix.lanes} />

      <TaskModelMatrix
        matrix={matrix}
        filter={filter}
        onFilterChange={setFilter}
        selectedCellKey={selectedCellKey}
        onSelectCell={(key) => setSelectedCellKey((prev) => (prev === key ? null : key))}
      />

      {selectedCell && (
        <AttemptInspector
          cell={selectedCell}
          task={selectedTask}
          lane={selectedLane}
          onClose={() => setSelectedCellKey(null)}
        />
      )}
    </Stack>
  );
}
