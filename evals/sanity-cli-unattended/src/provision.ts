import type {
  ProvisionOptions,
  ProvisionResult,
  RotateOptions,
  RotateResult,
} from './types';

export async function provisionEnvironment(
  _options: ProvisionOptions,
): Promise<ProvisionResult> {
  throw new Error('Not implemented');
}

export async function rotateRobotToken(
  _options: RotateOptions,
): Promise<RotateResult> {
  throw new Error('Not implemented');
}
