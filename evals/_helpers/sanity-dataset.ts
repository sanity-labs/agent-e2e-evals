import { AssertionError } from 'node:assert';
import { randomBytes } from 'node:crypto';

export type SeedDoc = Record<string, unknown> & { _id: string; _type: string };

export interface EvalDataset {
  projectId: string;
  dataset: string;
  readToken: string;
  writeToken: string;
  apiVersion: string;
  /** Runs one or more Sanity Content Lake actions (e.g. releases/versions) using the write token. */
  action: (actions: unknown | readonly unknown[]) => Promise<unknown>;
  /** Executes a GROQ query against this dataset using the read token. */
  query: <TResult = unknown>(
    groq: string,
    params?: Record<string, unknown>,
    perspective?: string | readonly string[],
  ) => Promise<TResult>;
  cleanup: () => Promise<void>;
}

export interface CreateEvalDatasetOptions {
  prefix?: string;
  aclMode?: 'public' | 'private';
  apiVersion?: string;
  staleMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export const SANITY_EVAL_ENV_KEYS = [
  'SANITY_EVAL_PROJECT_ID',
  'SANITY_EVAL_DEV_TOKEN',
  'SANITY_EVAL_READ_TOKEN',
  'SANITY_EVAL_WRITE_TOKEN',
] as const;

const DEFAULT_API_VERSION = '2025-02-19';
const DEFAULT_STALE_MS = 30 * 60_000;
const EPHEMERAL_DATASET_RE = /^eval-[a-z0-9-]+$/;

function unknownError(reason: string): AssertionError {
  return new AssertionError({ message: `UNKNOWN (${reason})` });
}

function isTransientStatus(status: number): boolean {
  return status === 402 || status === 408 || status === 429 || status >= 500;
}

/**
 * Rethrows Sanity API rate-limit, 5xx, or network errors as `AssertionError('UNKNOWN (...)')`
 * so infra outages are never scored as model failures.
 */
export function rethrowInfraAsUnknown(err: unknown, context = 'Sanity API request'): never {
  if (err instanceof AssertionError && err.message.startsWith('UNKNOWN (')) throw err;
  const status =
    typeof err === 'object' && err !== null
      ? Number(
          (err as { statusCode?: unknown; status?: unknown }).statusCode ?? (err as { status?: unknown }).status ?? NaN,
        )
      : NaN;
  const message = err instanceof Error ? err.message : String(err);
  if (Number.isFinite(status) && isTransientStatus(status)) {
    throw unknownError(`${context}: HTTP ${status}: ${message}`);
  }
  if (
    /\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b|socket hang up|fetch failed/i.test(
      message,
    )
  ) {
    throw unknownError(`${context}: network error: ${message}`);
  }
  throw err;
}

async function apiRequest(fetchImpl: typeof fetch, url: string, init: RequestInit, context: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    throw unknownError(`${context}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    throw unknownError(`${context}: HTTP ${res.status}${body ? ` ${body}` : ''}`);
  }
  return res;
}

async function sweepStaleDatasets(
  fetchImpl: typeof fetch,
  baseUrl: string,
  devToken: string,
  staleMs: number,
): Promise<void> {
  const res = await fetchImpl(`${baseUrl}/datasets`, {
    headers: { Authorization: `Bearer ${devToken}` },
  }).catch(() => null);
  if (!res?.ok) return;
  const list = (await res.json().catch(() => null)) as Array<{ name?: string; createdAt?: string }> | null;
  if (!Array.isArray(list)) return;
  const cutoff = Date.now() - staleMs;
  for (const ds of list) {
    if (!ds.name || !EPHEMERAL_DATASET_RE.test(ds.name)) continue;
    const createdAt = ds.createdAt ? Date.parse(ds.createdAt) : NaN;
    if (Number.isFinite(createdAt) && createdAt < cutoff) {
      await fetchImpl(`${baseUrl}/datasets/${encodeURIComponent(ds.name)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${devToken}` },
      }).catch(() => {});
    }
  }
}

/**
 * Creates a fresh ephemeral Sanity dataset on the configured eval sandbox project,
 * seeds any initial documents with synchronous visibility, and returns a cleanup handle.
 *
 * Missing credentials or Sanity API infrastructure errors throw `AssertionError('UNKNOWN (...)')`
 * so the publish classifier marks the attempt `unknown` rather than a model failure.
 */
export async function createEvalDataset(
  seedDocs: readonly SeedDoc[] = [],
  options: CreateEvalDatasetOptions = {},
): Promise<EvalDataset> {
  const env = options.env ?? process.env;
  const projectId = env.SANITY_EVAL_PROJECT_ID?.trim();
  const devToken = env.SANITY_EVAL_DEV_TOKEN?.trim();
  const readToken = env.SANITY_EVAL_READ_TOKEN?.trim();
  const writeToken = env.SANITY_EVAL_WRITE_TOKEN?.trim();

  const missing = SANITY_EVAL_ENV_KEYS.filter((key) => !env[key]?.trim());
  if (missing.length > 0 || !projectId || !devToken || !readToken || !writeToken) {
    throw unknownError(`missing Sanity eval credentials: ${missing.join(', ')}`);
  }

  if (env === process.env) {
    for (const key of SANITY_EVAL_ENV_KEYS) delete process.env[key];
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
  const prefix = (options.prefix ?? 'eval').toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const dataset = `${prefix.startsWith('eval-') ? prefix : `eval-${prefix}`}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const baseUrl = `https://${projectId}.api.sanity.io/v${apiVersion}`;

  await sweepStaleDatasets(fetchImpl, baseUrl, devToken, options.staleMs ?? DEFAULT_STALE_MS);

  await apiRequest(
    fetchImpl,
    `${baseUrl}/datasets/${encodeURIComponent(dataset)}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${devToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ aclMode: options.aclMode ?? 'public' }),
    },
    `create dataset ${dataset}`,
  );

  const cleanup = async (): Promise<void> => {
    await fetchImpl(`${baseUrl}/datasets/${encodeURIComponent(dataset)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${devToken}` },
    }).catch(() => {});
  };

  if (seedDocs.length > 0) {
    try {
      await apiRequest(
        fetchImpl,
        `${baseUrl}/data/mutate/${encodeURIComponent(dataset)}?visibility=sync`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${writeToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            mutations: seedDocs.map((doc) => ({ createOrReplace: doc })),
          }),
        },
        `seed dataset ${dataset}`,
      );
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  const action = async (actions: unknown | readonly unknown[]): Promise<unknown> => {
    const list = Array.isArray(actions) ? actions : [actions];
    const res = await apiRequest(
      fetchImpl,
      `${baseUrl}/data/actions/${encodeURIComponent(dataset)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${writeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ actions: list }),
      },
      `run actions on ${dataset}`,
    );
    return res.json();
  };

  const query = async <TResult = unknown>(
    groq: string,
    params: Record<string, unknown> = {},
    perspective?: string | readonly string[],
  ): Promise<TResult> => {
    const qs = new URLSearchParams();
    if (perspective) qs.set('perspective', Array.isArray(perspective) ? perspective.join(',') : String(perspective));
    const suffix = qs.size > 0 ? `?${qs.toString()}` : '';
    const res = await apiRequest(
      fetchImpl,
      `${baseUrl}/data/query/${encodeURIComponent(dataset)}${suffix}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${readToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: groq, params }),
      },
      `query ${dataset}`,
    );
    const body = (await res.json()) as { result: TResult };
    return body.result;
  };

  return { projectId, dataset, readToken, writeToken, apiVersion, action, query, cleanup };
}
