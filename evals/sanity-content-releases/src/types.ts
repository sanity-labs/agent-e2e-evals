export interface Product {
  _id: string;
  title: string;
  slug: string;
  price: number;
}

export interface PreviewOptions {
  /** Bare Sanity release names in precedence order (highest priority first), e.g. ['rSummer']. */
  releaseIds?: string[];
  /** Include draft documents after any specified releases and before published content. */
  includeDrafts?: boolean;
}

export interface ProductUpdate {
  publishedId: string;
  patch: {
    title?: string;
    price?: number;
  };
}

export interface NewProductInput {
  publishedId: string;
  title: string;
  slug: string;
  price: number;
}

export interface StageReleaseInput {
  /** Bare release name (e.g. 'rLaunch'). */
  releaseId: string;
  title: string;
  description?: string;
  /** Optional ISO-8601 UTC timestamp; when provided, schedule the release after staging all versions. */
  publishAt?: string;
  updates: ProductUpdate[];
  newProducts: NewProductInput[];
  unpublishIds: string[];
}

export interface StageReleaseResult {
  releaseId: string;
  /** Version document IDs (`versions.<releaseId>.<publishedId>`) staged by this operation. */
  versionIds: string[];
}

export interface ReleaseInventoryItem {
  versionId: string;
  publishedId: string;
  _type: string;
  title?: string;
  willUnpublish: boolean;
}

export interface ReleaseSummary {
  releaseId: string;
  state: string;
  title: string;
  releaseType: string;
  publishAt?: string;
  documents: ReleaseInventoryItem[];
}
