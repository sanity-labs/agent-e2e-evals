import { evalAttempt } from './evalAttempt';
import { evalHarness } from './evalHarness';
import { evalModel } from './evalModel';
import { evalRun } from './evalRun';
import { evalTask } from './evalTask';

export const schemaTypes = [evalRun, evalAttempt, evalTask, evalModel, evalHarness];
