import type {
  PreviewOptions,
  Product,
  ReleaseSummary,
  StageReleaseInput,
  StageReleaseResult,
} from './types';

export async function listCatalog(_options?: PreviewOptions): Promise<Product[]> {
  throw new Error('Not implemented');
}

export async function stageLaunchRelease(_input: StageReleaseInput): Promise<StageReleaseResult> {
  throw new Error('Not implemented');
}

export async function inspectRelease(_releaseId: string): Promise<ReleaseSummary | null> {
  throw new Error('Not implemented');
}
