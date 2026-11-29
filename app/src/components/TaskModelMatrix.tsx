import { Badge, Box, Button, Card, Flex, Stack, Text } from '@sanity/ui';
import {
  filterMatrixTasks,
  makeCellKey,
  type EvalMatrix,
  type MatrixCell,
  type MatrixFilter,
} from '../lib/stats';

interface TaskModelMatrixProps {
  matrix: EvalMatrix;
  filter: MatrixFilter;
  onFilterChange: (filter: MatrixFilter) => void;
  selectedCellKey: string | null;
  onSelectCell: (cellKey: string) => void;
}

function cellLabel(cell: MatrixCell | undefined): string {
  if (!cell || cell.attempts.length === 0) return '—';
  if (cell.gradedCount === 0) {
    return cell.infraFailCount === 1 ? 'INFRA' : `INFRA ×${cell.infraFailCount}`;
  }
  if (cell.attempts.length === 1) {
    return cell.passCount === 1 ? 'PASS' : 'FAIL';
  }
  const base = `${cell.passCount}/${cell.gradedCount}`;
  return cell.infraFailCount > 0 ? `${base} (+${cell.infraFailCount}i)` : base;
}

function cellTone(cell: MatrixCell | undefined): 'positive' | 'caution' | 'critical' | 'default' {
  if (!cell) return 'default';
  switch (cell.status) {
    case 'pass':
      return 'positive';
    case 'partial':
    case 'infra':
      return 'caution';
    case 'fail':
      return 'critical';
    default:
      return 'default';
  }
}

export function TaskModelMatrix({
  matrix,
  filter,
  onFilterChange,
  selectedCellKey,
  onSelectCell,
}: TaskModelMatrixProps) {
  const visibleTasks = filterMatrixTasks(matrix, filter);

  return (
    <Card padding={4} radius={2} border shadow={1}>
      <Stack gap={4}>
        <Flex align="center" justify="space-between" wrap="wrap" gap={3}>
          <Stack gap={1}>
            <Text size={2} weight="semibold">
              Task × Model matrix
            </Text>
            <Text size={1} muted>
              Click any cell to inspect attempt reasons, versions, and open in Studio
            </Text>
          </Stack>

          <Flex gap={2} wrap="wrap">
            <Button
              mode={filter === 'all' ? 'default' : 'ghost'}
              tone={filter === 'all' ? 'primary' : 'default'}
              text={`All (${matrix.tasks.length})`}
              fontSize={1}
              padding={2}
              onClick={() => onFilterChange('all')}
            />
            <Button
              mode={filter === 'failures' ? 'default' : 'ghost'}
              tone={filter === 'failures' ? 'critical' : 'default'}
              text="Model failures"
              fontSize={1}
              padding={2}
              onClick={() => onFilterChange('failures')}
            />
            <Button
              mode={filter === 'infra' ? 'default' : 'ghost'}
              tone={filter === 'infra' ? 'caution' : 'default'}
              text="Infra failures"
              fontSize={1}
              padding={2}
              onClick={() => onFilterChange('infra')}
            />
          </Flex>
        </Flex>

        {visibleTasks.length === 0 ? (
          <Card padding={4} radius={2} tone="transparent" border>
            <Text size={1} muted>
              {filter === 'all'
                ? 'No tasks recorded for this run.'
                : `No tasks match the "${filter === 'failures' ? 'Model failures' : 'Infra failures'}" filter.`}
            </Text>
          </Card>
        ) : (
          <Box style={{ overflowX: 'auto' }}>
            <table
              style={{
                width: '100%',
                borderCollapse: 'collapse',
                fontSize: '0.875rem',
              }}
            >
              <thead>
                <tr>
                  <th
                    style={{
                      textAlign: 'left',
                      padding: '8px 10px',
                      borderBottom: '1px solid var(--card-border-color)',
                      minWidth: 200,
                    }}
                  >
                    <Text size={1} weight="semibold">
                      Task
                    </Text>
                  </th>
                  {matrix.lanes.map((lane) => (
                    <th
                      key={lane.laneKey}
                      style={{
                        textAlign: 'center',
                        padding: '8px 10px',
                        borderBottom: '1px solid var(--card-border-color)',
                        minWidth: 120,
                      }}
                    >
                      <Stack gap={1}>
                        <Text size={1} weight="semibold">
                          {lane.modelName}
                        </Text>
                        <Text size={0} muted>
                          {lane.harnessName}{lane.skillsInstalled ? ' + skills' : ''}
                        </Text>
                      </Stack>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleTasks.map((task) => (
                  <tr key={task.taskKey}>
                    <td
                      style={{
                        padding: '8px 10px',
                        borderBottom: '1px solid var(--card-border-color)',
                        verticalAlign: 'middle',
                      }}
                    >
                      <Stack gap={1}>
                        <Flex align="center" gap={2} wrap="wrap">
                          <Text size={1} weight="medium">
                            {task.title}
                          </Text>
                          <Badge fontSize={0}>{task.category}</Badge>
                        </Flex>
                        <Text size={0} muted>
                          {task.taskId}
                        </Text>
                      </Stack>
                    </td>
                    {matrix.lanes.map((lane) => {
                      const key = makeCellKey(task.taskKey, lane.laneKey);
                      const cell = matrix.cells[key];
                      const isSelected = selectedCellKey === key;

                      return (
                        <td
                          key={lane.laneKey}
                          style={{
                            padding: '6px 8px',
                            borderBottom: '1px solid var(--card-border-color)',
                            textAlign: 'center',
                            verticalAlign: 'middle',
                          }}
                        >
                          <Button
                            mode={isSelected ? 'default' : 'bleed'}
                            tone={cellTone(cell)}
                            disabled={!cell || cell.attempts.length === 0}
                            text={cellLabel(cell)}
                            fontSize={1}
                            padding={2}
                            style={{ width: '100%', justifyContent: 'center' }}
                            onClick={() => onSelectCell(key)}
                          />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </Box>
        )}
      </Stack>
    </Card>
  );
}
