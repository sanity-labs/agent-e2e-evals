import { evaluate, parse } from 'groq-js';
import { afterEach, describe, expect, test } from 'vitest';
import { startSanityStandIn, type SanityDoc, type SanityStandIn } from './sanity-standin.ts';

const standIns: SanityStandIn[] = [];
afterEach(async () => {
  for (const standIn of standIns.splice(0)) await standIn.close();
});

const DOCS: SanityDoc[] = [
  { _id: 'post-1', _type: 'post', title: 'Published Title', slug: { current: 'hello' } },
  { _id: 'drafts.post-1', _type: 'post', title: 'Draft Title', slug: { current: 'hello' } },
  { _id: 'versions.r1.post-1', _type: 'post', title: 'Release Title', slug: { current: 'hello' } },
  { _id: 'drafts.post-only', _type: 'post', title: 'Draft Only', slug: { current: 'draft-only' } },
  { _id: 'sanity.previewUrlSecret.s1', _type: 'sanity.previewUrlSecret', secret: 'sec-123' },
];

describe('sanity-standin helper', () => {
  test('serves GET and POST GROQ queries with perspective resolution and bearer token checks', async () => {
    const standIn = await startSanityStandIn({
      dataset: 'production',
      documents: DOCS,
      groq: { parse, evaluate },
      readToken: 'tok-valid',
      buildSourceMap: (result) => ({ mapped: Array.isArray(result) ? result.length : 1 }),
    });
    standIns.push(standIn);

    // Unauthenticated published query hides drafts, versions, and private sanity.* docs
    const pubRes = await fetch(
      `${standIn.apiHost}/v2025-02-19/data/query/production?query=${encodeURIComponent('*[_type in ["post","sanity.previewUrlSecret"]]|order(_id){_id,title}')}&tag=pub`,
      { headers: { 'x-eval-host-kind': 'cdn' } },
    );
    expect(pubRes.status).toBe(200);
    const pubJson = (await pubRes.json()) as { result: Array<{ _id: string; title: string }> };
    expect(pubJson.result).toEqual([{ _id: 'post-1', title: 'Published Title' }]);

    // Bad bearer token returns 401
    const badAuth = await fetch(
      `${standIn.apiHost}/v2025-02-19/data/query/production?query=${encodeURIComponent('*[_type=="post"]')}`,
      { headers: { authorization: 'Bearer wrong-token' } },
    );
    expect(badAuth.status).toBe(401);

    // Authenticated drafts perspective overlays drafts and exposes private secret docs
    const draftRes = await fetch(
      `${standIn.apiHost}/v2025-02-19/data/query/production?perspective=drafts&resultSourceMap=true&query=${encodeURIComponent('*[_type=="post"]|order(_id){_id,_originalId,title}')}`,
      { headers: { authorization: 'Bearer tok-valid' } },
    );
    expect(draftRes.status).toBe(200);
    const draftJson = (await draftRes.json()) as {
      result: Array<{ _id: string; _originalId?: string; title: string }>;
      resultSourceMap?: { mapped: number };
    };
    expect(draftJson.result).toEqual([
      { _id: 'post-1', _originalId: 'drafts.post-1', title: 'Draft Title' },
      { _id: 'post-only', _originalId: 'drafts.post-only', title: 'Draft Only' },
    ]);
    expect(draftJson.resultSourceMap).toEqual({ mapped: 2 });

    // Authenticated release perspective stacks release over drafts over published via POST + params
    const relRes = await fetch(`${standIn.apiHost}/v2025-02-19/data/query/production?perspective=r1,drafts`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-valid', 'content-type': 'application/json' },
      body: JSON.stringify({ query: '*[_type=="post" && slug.current == $slug][0].title', params: { slug: 'hello' } }),
    });
    expect(relRes.status).toBe(200);
    const relJson = (await relRes.json()) as { result: string };
    expect(relJson.result).toBe('Release Title');

    // Request log captures hostKind, perspective, tag, authMatched, query, and status
    expect(standIn.log).toHaveLength(4);
    expect(standIn.log[0]).toMatchObject({
      hostKind: 'cdn',
      tag: 'pub',
      hasAuth: false,
      authMatched: false,
      status: 200,
    });
    expect(standIn.log[1]).toMatchObject({ hasAuth: true, authMatched: false, status: 401 });
    expect(standIn.log[2]).toMatchObject({ hostKind: 'api', perspective: 'drafts', authMatched: true, status: 200 });
    expect(standIn.log[3]).toMatchObject({
      method: 'POST',
      perspective: 'r1,drafts',
      params: { slug: 'hello' },
      status: 200,
    });
  });

  test('supports SSE /data/live/events and /data/listen connections and event emission', async () => {
    const standIn = await startSanityStandIn({
      dataset: 'production',
      documents: DOCS,
      groq: { parse, evaluate },
    });
    standIns.push(standIn);

    const controller = new AbortController();
    const response = await fetch(`${standIn.apiHost}/v2025-02-19/data/live/events/production`, {
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();

    const firstChunk = await reader!.read();
    expect(decoder.decode(firstChunk.value)).toContain('event: welcome');
    expect(standIn.sseConnections()).toBe(1);

    standIn.emitSse('message', { tags: ['s1:updated'] });
    const secondChunk = await reader!.read();
    expect(decoder.decode(secondChunk.value)).toContain('s1:updated');

    controller.abort();
  });

  test('supports per-eval route overrides and document mutation via setDocuments', async () => {
    const standIn = await startSanityStandIn({
      dataset: 'production',
      documents: [{ _id: 'doc-1', _type: 'note', text: 'before' }],
      groq: { parse, evaluate },
      routes: ({ method, url, setDocuments }) => {
        if (method === 'GET' && url.pathname === '/v2025-02-19/users/me') {
          return { status: 200, json: { id: 'u1', name: 'Eval User' } };
        }
        if (method === 'POST' && url.pathname === '/v2025-02-19/data/mutate/production') {
          setDocuments([{ _id: 'doc-1', _type: 'note', text: 'after' }]);
          return { status: 200, json: { transactionId: 'tx-1' } };
        }
        return undefined;
      },
    });
    standIns.push(standIn);

    const meRes = await fetch(`${standIn.apiHost}/v2025-02-19/users/me`);
    expect(await meRes.json()).toEqual({ id: 'u1', name: 'Eval User' });

    const mutRes = await fetch(`${standIn.apiHost}/v2025-02-19/data/mutate/production`, { method: 'POST', body: '{}' });
    expect(mutRes.status).toBe(200);
    expect(standIn.getDocuments()).toEqual([{ _id: 'doc-1', _type: 'note', text: 'after' }]);

    const queryRes = await fetch(
      `${standIn.apiHost}/v2025-02-19/data/query/production?query=${encodeURIComponent('*[_id=="doc-1"][0].text')}`,
    );
    expect(((await queryRes.json()) as { result: string }).result).toBe('after');
  });
});
