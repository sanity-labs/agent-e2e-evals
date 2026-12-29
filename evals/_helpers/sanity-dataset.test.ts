import { AssertionError } from 'node:assert';
import { describe, expect, test } from 'vitest';
import { GRADER_UNKNOWN } from '../../scripts/export-results.ts';
import { createEvalDataset, rethrowInfraAsUnknown, SANITY_EVAL_ENV_KEYS } from './sanity-dataset.ts';

const VALID_ENV = {
  SANITY_EVAL_PROJECT_ID: 'proj1234',
  SANITY_EVAL_DEV_TOKEN: 'sk-dev-token',
  SANITY_EVAL_READ_TOKEN: 'sk-read-token',
  SANITY_EVAL_WRITE_TOKEN: 'sk-write-token',
};

describe('sanity-dataset helper', () => {
  test('throws GRADER_UNKNOWN-compatible AssertionError when credentials are missing', async () => {
    let caught: unknown;
    try {
      await createEvalDataset([], { env: {} });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AssertionError);
    expect(GRADER_UNKNOWN.test(`AssertionError: ${(caught as Error).message}`)).toBe(true);
  });

  test('sweeps stale eval-* datasets, creates dataset, seeds docs synchronously, and deletes on cleanup', async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body?: unknown }> = [];
    const oldDate = new Date(Date.now() - 60 * 60_000).toISOString();
    const recentDate = new Date(Date.now() - 60_000).toISOString();

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, auth: headers.get('authorization'), body });

      if (method === 'GET' && url.endsWith('/datasets')) {
        return new Response(
          JSON.stringify([
            { name: 'production', createdAt: oldDate },
            { name: 'eval-stale-1', createdAt: oldDate },
            { name: 'eval-fresh-1', createdAt: recentDate },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const ds = await createEvalDataset([{ _id: 'p1', _type: 'product', title: 'Mug' }], {
      prefix: 'releases',
      env: VALID_ENV,
      fetchImpl,
    });

    expect(ds.projectId).toBe('proj1234');
    expect(ds.dataset).toMatch(/^eval-releases-[a-z0-9]+-[a-f0-9]{6}$/);
    expect(ds.readToken).toBe('sk-read-token');
    expect(ds.writeToken).toBe('sk-write-token');

    await ds.cleanup();

    expect(calls.map((call) => `${call.method} ${call.url.replace(/^https:\/\/[^/]+/, '')}`)).toEqual([
      'GET /v2025-02-19/datasets',
      'DELETE /v2025-02-19/datasets/eval-stale-1',
      `PUT /v2025-02-19/datasets/${ds.dataset}`,
      `POST /v2025-02-19/data/mutate/${ds.dataset}?visibility=sync`,
      `DELETE /v2025-02-19/datasets/${ds.dataset}`,
    ]);
    expect(calls[2]?.auth).toBe('Bearer sk-dev-token');
    expect(calls[2]?.body).toEqual({ aclMode: 'public' });
    expect(calls[3]?.auth).toBe('Bearer sk-write-token');
    expect(calls[3]?.body).toEqual({ mutations: [{ createOrReplace: { _id: 'p1', _type: 'product', title: 'Mug' } }] });
    expect(calls[4]?.auth).toBe('Bearer sk-dev-token');

    await ds.action({ actionType: 'sanity.action.release.create', releaseId: 'rA' });
    const rows = await ds.query<string[]>('*[_type == "product"]._id', { limit: 5 }, ['rA', 'drafts']);
    expect(rows).toBeUndefined();
    expect(calls.slice(5).map((call) => `${call.method} ${call.url.replace(/^https:\/\/[^/]+/, '')}`)).toEqual([
      `POST /v2025-02-19/data/actions/${ds.dataset}`,
      `POST /v2025-02-19/data/query/${ds.dataset}?perspective=rA%2Cdrafts`,
    ]);
    expect(calls[5]?.auth).toBe('Bearer sk-write-token');
    expect(calls[6]?.auth).toBe('Bearer sk-read-token');
  });

  test('cleans up created dataset and throws UNKNOWN when seeding fails', async () => {
    const methods: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      methods.push(`${method} ${url.includes('/data/mutate/') ? 'mutate' : url.split('/').at(-1)}`);
      if (method === 'GET') return new Response('[]', { status: 200 });
      if (url.includes('/data/mutate/')) return new Response('rate limited', { status: 429 });
      return new Response('{}', { status: 200 });
    };

    let caught: unknown;
    try {
      await createEvalDataset([{ _id: 'p1', _type: 'product' }], { env: VALID_ENV, fetchImpl });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AssertionError);
    expect((caught as Error).message).toMatch(/^UNKNOWN \(seed dataset .+: HTTP 429/);
    expect(methods.at(-1)).toMatch(/^DELETE eval-/);
  });

  test('rethrowInfraAsUnknown converts 429/5xx/network errors to UNKNOWN and preserves normal agent failures', () => {
    expect(() => rethrowInfraAsUnknown({ statusCode: 429, message: 'Too Many Requests' })).toThrow(
      /^UNKNOWN \(Sanity API request: HTTP 429/,
    );
    expect(() => rethrowInfraAsUnknown({ statusCode: 503, message: 'Unavailable' })).toThrow(
      /^UNKNOWN \(Sanity API request: HTTP 503/,
    );
    expect(() => rethrowInfraAsUnknown(new Error('fetch failed: ECONNRESET'))).toThrow(
      /^UNKNOWN \(Sanity API request: network error/,
    );
    const agentErr = Object.assign(new Error('Invalid GROQ query'), { statusCode: 400 });
    expect(() => rethrowInfraAsUnknown(agentErr)).toThrow(agentErr);
  });

  test('removes SANITY_EVAL_* keys from process.env once captured', async () => {
    const saved = Object.fromEntries(SANITY_EVAL_ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.SANITY_EVAL_PROJECT_ID = 'proj1234';
    process.env.SANITY_EVAL_DEV_TOKEN = 'sk-dev-secret-value';
    process.env.SANITY_EVAL_READ_TOKEN = 'sk-read-secret-value';
    process.env.SANITY_EVAL_WRITE_TOKEN = 'sk-write-secret-value';
    try {
      const fetchImpl: typeof fetch = async () =>
        new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      const ds = await createEvalDataset([], { prefix: 'scrub', fetchImpl });
      for (const key of SANITY_EVAL_ENV_KEYS) {
        expect(process.env[key]).toBeUndefined();
      }
      expect(ds.projectId).toBe('proj1234');
      await ds.cleanup();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
