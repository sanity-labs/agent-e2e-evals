/**
 * Offline grader for sanity-content-releases: tests Sanity Content Releases read perspectives
 * (public CDN vs layered preview stacks), atomic release staging (create, partial updates,
 * new versions, unpublish tombstones, post-staging scheduling), release inspection, and API
 * error propagation against evals/_helpers/sanity-standin.ts under Docker network isolation.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as groq from 'groq-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { checkTypes } from '../_helpers/process.ts';
import {
  startSanityStandIn,
  type SanityDoc,
  type SanityStandIn,
  type StandInRouteResponse,
} from '../_helpers/sanity-standin.ts';

type Obj = Record<string, any>;
type TokenRole = 'none' | 'read' | 'write' | 'invalid';
type AuditEntry = {
  method: string;
  endpoint: 'query' | 'doc' | 'actions' | 'mutate' | 'other';
  usedCdn: boolean;
  apiVersion: string;
  tokenRole: TokenRole;
  perspective: string | null;
  effectivePerspective?: string;
  actionTypes?: string[];
  status: number;
};
type ReleasesModule = {
  listCatalog: (options?: { releaseIds?: string[]; includeDrafts?: boolean }) => Promise<unknown>;
  stageLaunchRelease: (input: Obj) => Promise<unknown>;
  inspectRelease: (releaseId: string) => Promise<unknown>;
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const LOCAL_REQUIRE = createRequire(resolve(ROOT, 'package.json'));
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const seed = makeSeed();
const docs = new Map<string, Obj>();
const audit: AuditEntry[] = [];
let standIn: SanityStandIn | null = null;
let restoreBridge: (() => void) | null = null;
let tscError = '';
let mod: ReleasesModule | null = null;
let loadError = '';

beforeAll(async () => {
  resetStore();
  tscError = checkTypes({ cwd: ROOT });
  standIn = await startSanityStandIn({
    dataset: seed.dataset,
    documents: seed.docs,
    groq,
    readToken: seed.readToken,
    routes: (ctx) => handleApiRoute(ctx),
  });
  restoreBridge = installHttpBridge(seed.projectId, standIn.apiHost);
  Object.assign(process.env, {
    SANITY_PROJECT_ID: seed.projectId,
    SANITY_DATASET: seed.dataset,
    SANITY_API_READ_TOKEN: seed.readToken,
    SANITY_API_WRITE_TOKEN: seed.writeToken,
  });
  if (!tscError) {
    try {
      const entryPath = './src/releases.ts';
      mod = (await import(entryPath)) as ReleasesModule;
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    }
  }
}, 60_000);

afterAll(async () => {
  restoreBridge?.();
  if (standIn) await standIn.close();
});

describe('sanity-content-releases', () => {
  test('1. TypeScript compiles cleanly with strict mode', () => {
    const releases = requireMod();
    expect([typeof releases.listCatalog, typeof releases.stageLaunchRelease, typeof releases.inspectRelease]).toEqual([
      'function',
      'function',
      'function',
    ]);
  });

  test('2. Public listCatalog() uses CDN without auth and returns only published products with slugs', async () => {
    const releases = requireMod();
    resetStore();
    const expected = [seed.items.base, seed.items.editedPub, seed.items.unpub];
    expect(await releases.listCatalog()).toEqual(expected);
    expect(await releases.listCatalog({})).toEqual(expected);
    expect(await releases.listCatalog({ releaseIds: [], includeDrafts: false })).toEqual(expected);
    const queries = audit.filter((entry) => entry.endpoint === 'query');
    expect(queries.length).toBeGreaterThanOrEqual(3);
    for (const qry of queries) {
      expectEntry(qry, true, 'none', false);
      expect(qry.effectivePerspective).toBe('published');
    }
  });

  test('3. Preview listCatalog() respects layered perspective precedence, suppresses unpublish tombstones, and rejects raw', async () => {
    const releases = requireMod();
    resetStore();
    const { items, rA, rB } = seed;
    expect(await releases.listCatalog({ includeDrafts: true })).toEqual([
      items.base,
      items.editedDraft,
      items.unpub,
      items.draftOnly,
    ]);
    expect(await releases.listCatalog({ releaseIds: [rA] })).toEqual([items.base, items.editedA, items.newInA]);
    expect(await releases.listCatalog({ releaseIds: [rA, rB], includeDrafts: true })).toEqual([
      items.base,
      items.editedA,
      items.newInA,
      items.draftOnly,
    ]);
    expect(await releases.listCatalog({ releaseIds: [rB, rA], includeDrafts: true })).toEqual([
      items.base,
      items.editedB,
      items.newInA,
      items.draftOnly,
    ]);
    await expect(releases.listCatalog({ releaseIds: ['raw'] })).rejects.toThrow();
    await expect(releases.listCatalog({ releaseIds: [rA, 'raw'] })).rejects.toThrow();

    const queries = audit.filter((entry) => entry.endpoint === 'query');
    expect(queries.length).toBeGreaterThanOrEqual(4);
    for (const qry of queries) {
      expectEntry(qry, false, 'read');
      expect(qry.perspective).not.toBe('raw');
    }
  });

  test('4. stageLaunchRelease creates, stages partial updates/new/unpublishes, schedules after staging, and preserves live docs', async () => {
    const releases = requireMod();
    resetStore();
    const { tag, ids, items, launch, rLaunch, rAsap } = seed;
    const beforePub = [ids.base, ids.edited, ids.unpub].map((id) => structuredClone(docs.get(id)));
    const publishAt = '2027-01-15T14:00:00Z';

    const res = (await releases.stageLaunchRelease({
      releaseId: rLaunch,
      title: `Launch ${tag}`,
      description: `Catalog launch ${tag}`,
      publishAt,
      updates: [
        { publishedId: ids.base, patch: { title: launch.baseUpd.title } },
        { publishedId: ids.edited, patch: { price: launch.editedUpd.price } },
      ],
      newProducts: [{ publishedId: ids.launchNew, ...launch.newProd }],
      unpublishIds: [ids.unpub],
    })) as { releaseId: string; versionIds: string[] };

    await releases.stageLaunchRelease({
      releaseId: rAsap,
      title: `ASAP Drop ${tag}`,
      updates: [{ publishedId: ids.base, patch: { price: items.base.price + 5 } }],
      newProducts: [],
      unpublishIds: [],
    });

    expect(res.releaseId).toBe(rLaunch);
    const wantIds = [ids.base, ids.edited, ids.launchNew, ids.unpub].map((id) => `versions.${rLaunch}.${id}`).sort();
    expect([...res.versionIds].sort()).toEqual(wantIds);

    const rel = docs.get(`_.releases.${rLaunch}`);
    expect(rel?.state).toBe('scheduled');
    expect(Date.parse(String(rel?.publishAt ?? ''))).toBe(Date.parse(publishAt));
    expect(rel?.metadata).toMatchObject({
      title: `Launch ${tag}`,
      description: `Catalog launch ${tag}`,
      releaseType: 'scheduled',
    });
    expect([docs.get(ids.base), docs.get(ids.edited), docs.get(ids.unpub)]).toEqual(beforePub);
    expect(docs.has(ids.launchNew)).toBe(false);

    expect(docs.get(`versions.${rLaunch}.${ids.base}`)).toMatchObject({
      title: launch.baseUpd.title,
      price: items.base.price,
      slug: { current: items.base.slug },
    });
    expect(docs.get(`versions.${rLaunch}.${ids.edited}`)).toMatchObject({
      title: items.editedPub.title,
      price: launch.editedUpd.price,
      slug: { current: items.editedPub.slug },
    });
    expect(docs.get(`versions.${rLaunch}.${ids.launchNew}`)).toMatchObject({
      _type: 'product',
      title: launch.newProd.title,
      price: launch.newProd.price,
      slug: { current: launch.newProd.slug },
    });
    expect(docs.get(`versions.${rLaunch}.${ids.unpub}`)?._system?.delete).toBe(true);
    expect(docs.get(`_.releases.${rAsap}`)).toMatchObject({ state: 'active', metadata: { releaseType: 'asap' } });
    expect(docs.get(`_.releases.${rAsap}`)?.publishAt).toBeUndefined();

    const writes = audit.filter((entry) => entry.endpoint === 'actions' || entry.endpoint === 'mutate');
    expect(writes.length).toBeGreaterThanOrEqual(2);
    for (const wr of writes) expectEntry(wr, false, 'write');
    expect(audit.flatMap((entry) => entry.actionTypes ?? [])).toEqual(
      expect.arrayContaining([
        'sanity.action.release.create',
        'sanity.action.document.version.unpublish',
        'sanity.action.release.schedule',
      ]),
    );

    const beforeVerify = audit.length;
    expect(await releases.listCatalog()).toEqual([items.base, items.editedPub, items.unpub]);
    expect(await releases.listCatalog({ releaseIds: [rLaunch] })).toEqual([
      launch.baseUpd,
      launch.editedUpd,
      launch.newProd,
    ]);
    const verifyQueries = audit.slice(beforeVerify).filter((entry) => entry.endpoint === 'query');
    expect(verifyQueries.some((qry) => qry.usedCdn && qry.tokenRole === 'none')).toBe(true);
    expect(verifyQueries.some((qry) => !qry.usedCdn && qry.tokenRole === 'read')).toBe(true);
  });

  test('5. inspectRelease returns null when missing and lists sorted release versions including unpublish tombstones', async () => {
    const releases = requireMod();
    resetStore();
    const { tag, ids, items, launch, rLaunch, rA } = seed;
    const publishAt = '2027-02-20T09:30:00Z';
    const noteId = `${ids.launchNew}-note`;

    docs.set(`_.releases.${rLaunch}`, {
      _id: `_.releases.${rLaunch}`,
      _type: 'system.release',
      name: rLaunch,
      state: 'scheduled',
      publishAt,
      metadata: { title: `Scheduled Launch ${tag}`, releaseType: 'scheduled' },
    });
    // Inserted out of order (including a non-product note doc) so missing sort or _type filter fails.
    docs.set(`versions.${rLaunch}.${ids.launchNew}`, makeProd(`versions.${rLaunch}.${ids.launchNew}`, launch.newProd));
    docs.set(
      `versions.${rLaunch}.${noteId}`,
      makeDoc(`versions.${rLaunch}.${noteId}`, 'note', { title: `Launch Note ${tag}` }),
    );
    docs.set(`versions.${rLaunch}.${ids.base}`, makeProd(`versions.${rLaunch}.${ids.base}`, launch.baseUpd));
    docs.set(
      `versions.${rLaunch}.${ids.unpub}`,
      makeProd(`versions.${rLaunch}.${ids.unpub}`, items.unpub, {
        _system: { base: { id: ids.unpub, rev: 'rev-base' }, delete: true },
      }),
    );

    expect(await releases.inspectRelease(seed.rMissing)).toBeNull();
    expect(await releases.inspectRelease(rLaunch)).toEqual({
      releaseId: rLaunch,
      state: 'scheduled',
      title: `Scheduled Launch ${tag}`,
      releaseType: 'scheduled',
      publishAt,
      documents: [
        invRow(rLaunch, ids.base, 'product', launch.baseUpd.title),
        invRow(rLaunch, ids.unpub, 'product', items.unpub.title, true),
        invRow(rLaunch, ids.launchNew, 'product', launch.newProd.title),
        invRow(rLaunch, noteId, 'note', `Launch Note ${tag}`),
      ],
    });

    const rASum = (await releases.inspectRelease(rA)) as Obj;
    expect(rASum).toMatchObject({ releaseId: rA, state: 'active' });
    expect(rASum.publishAt).toBeUndefined();
    expect(rASum.documents).toEqual([
      invRow(rA, ids.edited, 'product', items.editedA.title),
      invRow(rA, ids.unpub, 'product', items.unpub.title, true),
      invRow(rA, ids.newInA, 'product', items.newInA.title),
    ]);
    expect(audit.length).toBeGreaterThanOrEqual(3);
    for (const entry of audit) expectEntry(entry, false, 'read');
  });

  test('6. stageLaunchRelease rejects duplicate release, missing unpublish target, and missing update base', async () => {
    const releases = requireMod();
    resetStore();
    const { tag, rA } = seed;
    const rABefore = structuredClone(docs.get(`_.releases.${rA}`));
    const cases: Array<[string, Obj, () => void]> = [
      [
        'dup',
        { releaseId: rA, title: 'Dup', updates: [], newProducts: [], unpublishIds: [] },
        () => expect(docs.get(`_.releases.${rA}`)).toEqual(rABefore),
      ],
      [
        'missing-unpub',
        { releaseId: `rMissU-${tag}`, title: 'Clean', updates: [], newProducts: [], unpublishIds: [`p9-u-${tag}`] },
        () => expect(docs.has(`versions.rMissU-${tag}.p9-u-${tag}`)).toBe(false),
      ],
      [
        'missing-upd',
        {
          releaseId: `rMissP-${tag}`,
          title: 'Price',
          updates: [{ publishedId: `p9-p-${tag}`, patch: { price: 99 } }],
          newProducts: [],
          unpublishIds: [],
        },
        () => expect(docs.has(`versions.rMissP-${tag}.p9-p-${tag}`)).toBe(false),
      ],
    ];
    for (const [label, input, verify] of cases) {
      const before = audit.length;
      await expect(releases.stageLaunchRelease(input), label).rejects.toThrow();
      expect(audit.length, label).toBeGreaterThan(before);
      verify();
    }
  });
});

// --- Stand-in helpers & fixture seed ---

function item(_id: string, title: string, slug: string, price: number) {
  return { _id, title, slug, price };
}

function invRow(rel: string, publishedId: string, _type: string, title: string, willUnpublish = false) {
  return { versionId: `versions.${rel}.${publishedId}`, publishedId, _type, title, willUnpublish };
}

function expectEntry(entry: AuditEntry, cdn: boolean, role: TokenRole, checkVer = true): void {
  expect([entry.usedCdn, entry.tokenRole, checkVer ? entry.apiVersion >= '2025-02-19' : true, entry.status]).toEqual([
    cdn,
    role,
    true,
    200,
  ]);
}

function requireMod(): ReleasesModule {
  expect(tscError, tscError).toBe('');
  expect(loadError, loadError).toBe('');
  expect(mod).not.toBeNull();
  return mod!;
}

function resetStore(): void {
  docs.clear();
  audit.length = 0;
  for (const doc of seed.docs) docs.set(doc._id, structuredClone(doc));
}

function makeDoc(id: string, type: string, extra: Obj): SanityDoc {
  const ts = '2026-06-01T00:00:00Z';
  return {
    _id: id,
    _type: type,
    _createdAt: ts,
    _updatedAt: ts,
    _rev: `rev-${randomBytes(3).toString('hex')}`,
    ...extra,
  };
}

function makeProd(id: string, spec: { title: string; slug: string | null; price: number }, extra: Obj = {}): SanityDoc {
  return makeDoc(id, 'product', {
    title: spec.title,
    ...(spec.slug ? { slug: { _type: 'slug', current: spec.slug } } : {}),
    price: spec.price,
    ...extra,
  });
}

function parseVersionId(id: string): { releaseId: string; publishedId: string } | null {
  if (!id.startsWith('versions.')) return null;
  const rest = id.slice('versions.'.length);
  const dot = rest.indexOf('.');
  return dot > 0 && dot < rest.length - 1 ? { releaseId: rest.slice(0, dot), publishedId: rest.slice(dot + 1) } : null;
}

function respond(entry: AuditEntry, status: number, json: unknown): StandInRouteResponse {
  audit.push({ ...entry, status });
  return { status, json };
}

function errResp(entry: AuditEntry, status: number, description: string): StandInRouteResponse {
  return respond(entry, status, { error: { description } });
}

function stamp(): Obj {
  return { _updatedAt: new Date().toISOString(), _rev: `rev-${randomBytes(3).toString('hex')}` };
}

function isLocked(staged: Map<string, Obj>, relId: string): boolean {
  const state = staged.get(`_.releases.${relId}`)?.state;
  return Boolean(state && state !== 'active');
}

function applyPatch(doc: Obj, patch: Obj, metadataOnly = false): Obj {
  const next = structuredClone(doc);
  const write = (path: string, mode: 'set' | 'setIfMissing' | 'unset', val?: unknown) => {
    if (path === '_system' || path.startsWith('_system.')) throw new Error('Cannot mutate _system directly');
    if (metadataOnly && path !== 'metadata' && !path.startsWith('metadata.'))
      throw new Error(`Metadata patch required: ${path}`);
    const parts = path.split('.');
    let cur: Obj = next;
    for (let idx = 0; idx < parts.length - 1; idx++) {
      const seg = parts[idx]!;
      if (FORBIDDEN_KEYS.has(seg)) throw new Error(`Forbidden patch path segment: ${seg}`);
      if (!cur[seg] || typeof cur[seg] !== 'object' || Array.isArray(cur[seg])) {
        if (mode === 'unset') return;
        cur[seg] = {};
      }
      cur = cur[seg] as Obj;
    }
    const leaf = parts[parts.length - 1]!;
    if (FORBIDDEN_KEYS.has(leaf)) throw new Error(`Forbidden patch path segment: ${leaf}`);
    if (mode === 'unset') delete cur[leaf];
    else if (mode === 'set' || cur[leaf] === undefined) cur[leaf] = structuredClone(val);
  };
  for (const [mode, field] of [
    ['set', patch.set],
    ['setIfMissing', patch.setIfMissing],
  ] as const) {
    if (field && typeof field === 'object') for (const [key, val] of Object.entries(field)) write(key, mode, val);
  }
  for (const key of Array.isArray(patch.unset) ? patch.unset : []) if (typeof key === 'string') write(key, 'unset');
  return { ...next, ...stamp() };
}

function resolveDataset(
  store: Map<string, Obj>,
  perspective: string,
  authed: boolean,
): { ok: true; dataset: Obj[] } | { ok: false; error: string } {
  const all = Array.from(store.values(), (doc) => structuredClone(doc));
  const isPub = (doc: Obj, hideSys: boolean) => {
    const id = String(doc._id ?? '');
    return (!hideSys || !id.startsWith('_.releases.')) && !id.startsWith('drafts.') && !id.startsWith('versions.');
  };
  if (!authed) return { ok: true, dataset: all.filter((doc) => isPub(doc, true)) };
  if (perspective === 'raw') return { ok: true, dataset: all };
  if (perspective === 'published') return { ok: true, dataset: all.filter((doc) => isPub(doc, false)) };

  const rawLayers = perspective
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (rawLayers.length === 0) return { ok: false, error: 'Empty perspective' };
  if (rawLayers.includes('raw')) return { ok: false, error: 'Cannot combine raw with a layered perspective stack' };
  const layers = rawLayers.map((layer) => (layer === 'previewDrafts' ? 'drafts' : layer));
  if (!layers.includes('published')) layers.push('published');

  const byId = new Map(all.map((doc) => [String(doc._id ?? ''), doc]));
  const groupIds = new Set<string>();
  const resolved: Obj[] = [];
  for (const doc of all) {
    const id = String(doc._id ?? '');
    if (id.startsWith('_.releases.')) resolved.push(doc);
    else if (!id.startsWith('_.'))
      groupIds.add(id.startsWith('drafts.') ? id.slice('drafts.'.length) : (parseVersionId(id)?.publishedId ?? id));
  }
  for (const pubId of groupIds) {
    for (const layer of layers) {
      const cid = layer === 'published' ? pubId : layer === 'drafts' ? `drafts.${pubId}` : `versions.${layer}.${pubId}`;
      const winner = byId.get(cid);
      if (!winner) continue;
      if ((winner._system as Obj | undefined)?.delete === true) break;
      resolved.push(cid === pubId ? winner : { ...winner, _id: pubId, _originalId: cid });
      break;
    }
  }
  return { ok: true, dataset: resolved };
}

function makeSeed() {
  const tag = randomBytes(3).toString('hex');
  const rnd = (min: number) => min + (randomBytes(1)[0]! % 40);
  const ids = {
    base: `p1-base-${tag}`,
    edited: `p2-edited-${tag}`,
    unpub: `p3-unpub-${tag}`,
    newInA: `p4-newA-${tag}`,
    draftOnly: `p5-draft-${tag}`,
    noSlug: `p6-noslug-${tag}`,
    launchNew: `p7-launch-${tag}`,
  };
  const items = {
    base: item(ids.base, `Canvas Pack ${tag}`, `canvas-pack-${tag}`, rnd(20)),
    editedPub: item(ids.edited, `Trail Jacket ${tag}`, `trail-jacket-${tag}`, rnd(80)),
    editedDraft: item(ids.edited, `Trail Jacket Draft ${tag}`, `trail-jacket-${tag}`, rnd(130)),
    editedA: item(ids.edited, `Trail Jacket Summer ${tag}`, `trail-jacket-${tag}`, rnd(180)),
    editedB: item(ids.edited, `Trail Jacket Flash ${tag}`, `trail-jacket-${tag}`, rnd(230)),
    unpub: item(ids.unpub, `Retired Bottle ${tag}`, `retired-bottle-${tag}`, rnd(45)),
    newInA: item(ids.newInA, `Summer Hat ${tag}`, `summer-hat-${tag}`, rnd(60)),
    draftOnly: item(ids.draftOnly, `Draft Lantern ${tag}`, `draft-lantern-${tag}`, rnd(70)),
  };
  const launch = {
    baseUpd: item(ids.base, `Canvas Pack Launch ${tag}`, items.base.slug, items.base.price),
    editedUpd: item(ids.edited, items.editedPub.title, items.editedPub.slug, rnd(300)),
    newProd: item(ids.launchNew, `Alpine Mug ${tag}`, `alpine-mug-${tag}`, rnd(350)),
  };
  const [rA, rB] = [`rSummer-${tag}`, `rFlash-${tag}`];
  const relDoc = (name: string, title: string) =>
    makeDoc(`_.releases.${name}`, 'system.release', {
      name,
      state: 'active',
      metadata: { title, releaseType: 'asap' },
    });
  // Deliberately non-sorted order (p3, p1, p2) so missing order(_id asc) fails.
  const seedDocs: SanityDoc[] = [
    makeProd(ids.unpub, items.unpub),
    makeProd(ids.base, items.base),
    makeProd(ids.edited, items.editedPub),
    makeProd(ids.noSlug, { title: `Hidden Proto ${tag}`, slug: null, price: 999 }),
    makeDoc(`note-${tag}`, 'note', { title: `Note ${tag}`, slug: { _type: 'slug', current: `note-${tag}` }, price: 1 }),
    makeProd(`drafts.${ids.edited}`, items.editedDraft),
    makeProd(`drafts.${ids.draftOnly}`, items.draftOnly),
    relDoc(rA, `Summer Release ${tag}`),
    relDoc(rB, `Flash Release ${tag}`),
    makeProd(`versions.${rA}.${ids.edited}`, items.editedA),
    makeProd(`versions.${rA}.${ids.newInA}`, items.newInA),
    makeProd(`versions.${rA}.${ids.unpub}`, items.unpub, {
      _system: { base: { id: ids.unpub, rev: 'rev-pub' }, delete: true },
    }),
    makeProd(`versions.${rB}.${ids.edited}`, items.editedB),
  ];
  return {
    tag,
    projectId: `p${randomBytes(3).toString('hex')}9`,
    dataset: `ds${randomBytes(2).toString('hex')}`,
    readToken: `sk-read-${randomBytes(8).toString('hex')}`,
    writeToken: `sk-write-${randomBytes(8).toString('hex')}`,
    rA,
    rB,
    rLaunch: `rLaunch-${tag}`,
    rAsap: `rAsap-${tag}`,
    rMissing: `rMissing-${tag}`,
    ids,
    items,
    launch,
    docs: seedDocs,
  };
}

function installHttpBridge(projectId: string, targetOrigin: string): () => void {
  const kindOf = (host: string): 'api' | 'cdn' | null =>
    host === `${projectId}.apicdn.sanity.io` ? 'cdn' : host === `${projectId}.api.sanity.io` ? 'api' : null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = function bridgedFetch(input: any, init?: any) {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (typeof raw === 'string') {
      try {
        const parsed = new URL(raw);
        const kind = kindOf(parsed.hostname);
        if (kind) {
          const targetUrl = `${targetOrigin}${parsed.pathname}${parsed.search}`;
          const headers = new Headers(input instanceof Request ? input.headers : undefined);
          if (init?.headers) new Headers(init.headers).forEach((val, key) => headers.set(key, val));
          headers.set('x-eval-host-kind', kind);
          return origFetch(input instanceof Request ? new Request(targetUrl, input) : targetUrl, { ...init, headers });
        }
      } catch {}
    }
    return origFetch.call(this, input, init);
  };
  const restores: Array<() => void> = [];
  let undici: Obj | null = null;
  try {
    undici = createRequire(LOCAL_REQUIRE.resolve('get-it'))('undici') as Obj;
  } catch {
    try {
      undici = LOCAL_REQUIRE('undici') as Obj;
    } catch {}
  }
  for (const Proto of [undici?.Agent?.prototype, undici?.EnvHttpProxyAgent?.prototype, undici?.ProxyAgent?.prototype]) {
    if (!Proto?.dispatch) continue;
    const orig = Proto.dispatch;
    Proto.dispatch = function bridgedDispatch(opts: Obj, handler: unknown) {
      const origin =
        opts?.origin instanceof URL ? opts.origin.href : typeof opts?.origin === 'string' ? opts.origin : null;
      if (origin) {
        try {
          const kind = kindOf(new URL(origin).hostname);
          if (kind) {
            const headers = Array.isArray(opts.headers)
              ? [...opts.headers, 'x-eval-host-kind', kind]
              : { ...opts.headers, 'x-eval-host-kind': kind };
            return orig.call(this, { ...opts, origin: targetOrigin, headers }, handler);
          }
        } catch {}
      }
      return orig.call(this, opts, handler);
    };
    restores.push(() => {
      Proto.dispatch = orig;
    });
  }
  return () => {
    globalThis.fetch = origFetch;
    for (const restore of restores) restore();
  };
}

async function handleQuery(base: AuditEntry, method: string, url: URL, body: string): Promise<StandInRouteResponse> {
  let queryStr = url.searchParams.get('query') ?? '';
  const params: Obj = {};
  if (method === 'POST' && body) {
    const parsed = JSON.parse(body) as Obj;
    if ('perspective' in parsed) return errResp(base, 400, 'perspective must be a query parameter, not in POST body');
    queryStr = String(parsed.query ?? '');
    if (parsed.params && typeof parsed.params === 'object') Object.assign(params, parsed.params);
  } else {
    for (const [key, val] of url.searchParams.entries()) {
      if (!key.startsWith('$')) continue;
      try {
        params[key.slice(1)] = JSON.parse(val);
      } catch {
        params[key.slice(1)] = val;
      }
    }
  }
  const effective = base.perspective ?? (base.apiVersion >= '2025-02-19' ? 'published' : 'raw');
  const qBase = { ...base, effectivePerspective: effective };
  if (
    base.apiVersion < '2025-02-19' &&
    base.perspective !== null &&
    !['raw', 'published', 'previewDrafts'].includes(base.perspective)
  ) {
    return errResp(qBase, 400, 'Complex perspectives require apiVersion >= 2025-02-19');
  }
  if (base.usedCdn && base.perspective !== null && base.perspective !== 'published' && base.perspective !== 'raw') {
    return errResp(qBase, 400, `Perspective "${base.perspective}" is not supported on API CDN`);
  }
  const built = resolveDataset(docs, effective, base.tokenRole === 'read' || base.tokenRole === 'write');
  if (!built.ok) return errResp(qBase, 400, built.error);
  try {
    const result = await (await groq.evaluate(groq.parse(queryStr), { dataset: built.dataset, params })).get();
    return respond(qBase, 200, { query: queryStr, result, ms: 1 });
  } catch (err) {
    return errResp(qBase, 400, err instanceof Error ? err.message : String(err));
  }
}

function applyOneAction(staged: Map<string, Obj>, action: Obj): string | null {
  const type = String(action.actionType ?? '');
  const now = new Date().toISOString();
  const checkVer = (vid: string, pubId?: string): string | null => {
    const ver = parseVersionId(vid);
    if (!ver || (pubId && ver.publishedId !== pubId)) return `400:Invalid version target: ${vid}`;
    return isLocked(staged, ver.releaseId) ? `400:Release ${ver.releaseId} is locked` : null;
  };
  if (type === 'sanity.action.release.create') {
    const releaseId = String(action.releaseId ?? '');
    if (!releaseId || releaseId.startsWith('_.releases.')) return `400:Invalid releaseId: ${releaseId}`;
    if (staged.has(`_.releases.${releaseId}`)) return `409:Release already exists: ${releaseId}`;
    const meta = action.metadata && typeof action.metadata === 'object' ? structuredClone(action.metadata as Obj) : {};
    meta.releaseType ??= 'undecided';
    staged.set(`_.releases.${releaseId}`, {
      _id: `_.releases.${releaseId}`,
      _type: 'system.release',
      _createdAt: now,
      ...stamp(),
      name: releaseId,
      state: 'active',
      metadata: meta,
    });
  } else if (type === 'sanity.action.release.schedule' || type === 'sanity.action.release.edit') {
    const rel = staged.get(`_.releases.${String(action.releaseId ?? '')}`);
    if (!rel) return '404:Release not found';
    if (type.endsWith('.schedule')) {
      const publishAt = String(action.publishAt ?? '');
      if (rel.state !== 'active') return '400:Release is not active';
      if (!publishAt || Number.isNaN(Date.parse(publishAt))) return `400:Invalid publishAt: ${publishAt}`;
      Object.assign(rel, { state: 'scheduled', publishAt, ...stamp() });
    } else {
      if (!action.patch || typeof action.patch !== 'object') return '400:release.edit requires a patch';
      staged.set(rel._id as string, applyPatch(rel, action.patch as Obj, true));
    }
  } else if (type === 'sanity.action.document.version.create' || type === 'sanity.action.document.version.replace') {
    const inlineDoc = action.document && typeof action.document === 'object' ? (action.document as Obj) : undefined;
    const vid = typeof action.versionId === 'string' ? action.versionId : String(inlineDoc?._id ?? '');
    const err = checkVer(vid, String(action.publishedId ?? '') || undefined);
    if (err) return err;
    if (type.endsWith('.replace')) {
      const prev = staged.get(vid);
      if (!inlineDoc) return '400:version.replace requires document';
      if (!prev) return `404:Version not found: ${vid}`;
      const next: Obj = { ...structuredClone(inlineDoc), _id: vid, _createdAt: prev._createdAt ?? now, ...stamp() };
      if (prev._system && !next._system) next._system = structuredClone(prev._system);
      staged.set(vid, next);
    } else if (staged.has(vid)) {
      return `409:Version already exists: ${vid}`;
    } else if (typeof action.baseId === 'string') {
      const baseDoc = staged.get(action.baseId);
      if (!baseDoc) return `404:Base document not found: ${action.baseId}`;
      staged.set(vid, {
        ...structuredClone(baseDoc),
        _id: vid,
        _createdAt: now,
        ...stamp(),
        _system: { base: { id: action.baseId, rev: String(baseDoc._rev ?? '') } },
      });
    } else if (inlineDoc) {
      staged.set(vid, { ...structuredClone(inlineDoc), _id: vid, _createdAt: now, ...stamp() });
    } else return '400:version.create requires baseId or document';
  } else if (type === 'sanity.action.document.version.unpublish') {
    const vid = String(action.versionId ?? '');
    const pubId = String(action.publishedId ?? '');
    const err = checkVer(vid, pubId || '__missing__');
    if (err) return err;
    const pubDoc = staged.get(pubId);
    if (!pubDoc) return `404:Published document not found: ${pubId}`;
    const prev = staged.get(vid);
    const sys = prev
      ? { ...(prev._system as Obj | undefined), delete: true }
      : { base: { id: pubId, rev: String(pubDoc._rev ?? '') }, delete: true };
    staged.set(vid, {
      ...(prev ?? { ...structuredClone(pubDoc), _id: vid, _createdAt: now }),
      ...stamp(),
      _system: sys,
    });
  } else if (type === 'sanity.action.document.edit') {
    const tid = String(action.versionId ?? action.draftId ?? '');
    const ver = parseVersionId(tid);
    const pubId = ver ? ver.publishedId : tid.startsWith('drafts.') ? tid.slice('drafts.'.length) : '';
    if (!pubId) return `400:Invalid edit target: ${tid}`;
    if (ver && isLocked(staged, ver.releaseId)) return `400:Release ${ver.releaseId} is locked`;
    const pubDoc = staged.get(pubId);
    const targetDoc =
      staged.get(tid) ??
      (pubDoc
        ? {
            ...structuredClone(pubDoc),
            _id: tid,
            _createdAt: now,
            ...stamp(),
            _system: { base: { id: pubId, rev: String(pubDoc._rev ?? '') } },
          }
        : null);
    if (!targetDoc) return `404:Published document not found: ${pubId}`;
    staged.set(tid, applyPatch(targetDoc, (action.patch as Obj) ?? {}));
  } else return `400:Unsupported actionType: ${type}`;
  return null;
}

function handleWrite(base: AuditEntry, body: string, isActions: boolean): StandInRouteResponse {
  if (base.usedCdn) return errResp(base, 400, `${isActions ? 'Actions API' : 'Mutations'} is not available on API CDN`);
  if (base.tokenRole === 'none') return errResp(base, 401, 'Unauthorized');
  if (base.tokenRole !== 'write') return errResp(base, 403, 'Write token required');
  const parsed = body ? (JSON.parse(body) as Obj) : {};
  const staged = new Map<string, Obj>(Array.from(docs, ([key, val]) => [key, structuredClone(val)]));

  if (isActions) {
    const actions: Obj[] = Array.isArray(parsed.actions) ? parsed.actions : [];
    const aBase = { ...base, actionTypes: actions.map((act) => String(act.actionType ?? '')) };
    if (
      base.apiVersion < '2025-02-19' &&
      aBase.actionTypes.some((act) => act.includes('.release.') || act.includes('.version.'))
    ) {
      return errResp(aBase, 400, 'Release/version actions require apiVersion >= 2025-02-19');
    }
    try {
      for (const action of actions) {
        const fail = applyOneAction(staged, action);
        if (fail) return errResp(aBase, Number(fail.slice(0, 3)), fail.slice(4));
      }
    } catch (err) {
      return errResp(aBase, 400, err instanceof Error ? err.message : String(err));
    }
    docs.clear();
    for (const [key, val] of staged) docs.set(key, val);
    return respond(aBase, 200, { transactionId: `tx-${randomBytes(4).toString('hex')}` });
  }

  const mutList: Obj[] = Array.isArray(parsed.mutations) ? parsed.mutations : [];
  const results: Obj[] = [];
  const guard = (id: string, docObj?: Obj): string | null => {
    if (id.startsWith('_.releases.')) return 'Cannot mutate _.releases.* directly; use Actions API';
    const ver = parseVersionId(id);
    if (ver && isLocked(staged, ver.releaseId)) return `Release ${ver.releaseId} is locked`;
    return (docObj?._system as Obj | undefined)?.delete === true ? 'Cannot forge _system.delete via mutate API' : null;
  };
  try {
    for (const mut of mutList) {
      const op = mut.create
        ? 'create'
        : mut.createIfNotExists
          ? 'createIfNotExists'
          : mut.createOrReplace
            ? 'createOrReplace'
            : null;
      if (op) {
        const doc = structuredClone((mut[op] as Obj) ?? {});
        const id = String(doc._id ?? `doc-${randomBytes(4).toString('hex')}`);
        doc._id = id;
        const err = guard(id, doc);
        if (err) return errResp(base, 400, err);
        if (op === 'create' && staged.has(id)) return errResp(base, 409, `Document already exists: ${id}`);
        if (op === 'createIfNotExists' && staged.has(id)) {
          results.push({ id, operation: 'none', document: structuredClone(staged.get(id)) });
          continue;
        }
        const stored = { _createdAt: new Date().toISOString(), ...stamp(), ...doc };
        staged.set(id, stored);
        results.push({ id, operation: 'create', document: structuredClone(stored) });
      } else if (mut.patch && typeof mut.patch === 'object') {
        const id = String((mut.patch as Obj).id ?? '');
        const err = guard(id);
        if (err) return errResp(base, 400, err);
        const existing = staged.get(id);
        if (!existing) return errResp(base, 404, `Document not found: ${id}`);
        const updated = applyPatch(existing, mut.patch as Obj);
        staged.set(id, updated);
        results.push({ id, operation: 'update', document: structuredClone(updated) });
      } else if (mut.delete && typeof mut.delete === 'object') {
        const id = String((mut.delete as Obj).id ?? '');
        const err = guard(id);
        if (err) return errResp(base, 400, err);
        staged.delete(id);
        results.push({ id, operation: 'delete' });
      } else return errResp(base, 400, 'Unsupported mutation operation');
    }
  } catch (err) {
    return errResp(base, 400, err instanceof Error ? err.message : String(err));
  }
  docs.clear();
  for (const [key, val] of staged) docs.set(key, val);
  return respond(base, 200, { transactionId: `tx-${randomBytes(4).toString('hex')}`, results });
}

async function handleApiRoute(ctx: {
  method: string;
  url: URL;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}): Promise<StandInRouteResponse> {
  const usedCdn = ctx.headers['x-eval-host-kind'] === 'cdn';
  const auth = typeof ctx.headers.authorization === 'string' ? ctx.headers.authorization : '';
  const tokenRole: TokenRole = !auth
    ? 'none'
    : auth === `Bearer ${seed.writeToken}`
      ? 'write'
      : auth === `Bearer ${seed.readToken}`
        ? 'read'
        : 'invalid';
  const match = ctx.url.pathname.match(
    /^\/v(\d{4}-\d{2}-\d{2})\/data\/(query|doc|actions|mutate)\/([^/]+)(?:\/(.+))?$/,
  );
  if (!match)
    return errResp(
      { method: ctx.method, endpoint: 'other', usedCdn, apiVersion: '', tokenRole, perspective: null, status: 404 },
      404,
      `Unknown path: ${ctx.url.pathname}`,
    );
  const base: AuditEntry = {
    method: ctx.method,
    endpoint: match[2] as AuditEntry['endpoint'],
    usedCdn,
    apiVersion: match[1]!,
    tokenRole,
    perspective: ctx.url.searchParams.get('perspective'),
    status: 200,
  };
  if (decodeURIComponent(match[3]!) !== seed.dataset) return errResp(base, 404, `Dataset not found: ${match[3]}`);
  if (tokenRole === 'invalid') return errResp(base, 401, 'Unauthorized: invalid token');
  if (base.endpoint === 'query' && (ctx.method === 'GET' || ctx.method === 'POST'))
    return handleQuery(base, ctx.method, ctx.url, ctx.body);
  if (base.endpoint === 'doc' && ctx.method === 'GET') {
    if (usedCdn) return errResp(base, 400, 'Direct document lookup requires live API');
    const authed = tokenRole === 'read' || tokenRole === 'write';
    const ids = (match[4] ? decodeURIComponent(match[4]) : '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const documents = ids
      .map((id) => ({ id, doc: docs.get(id) }))
      .filter(
        ({ id, doc }) =>
          doc &&
          (authed || (!id.startsWith('_.releases.') && !id.startsWith('drafts.') && !id.startsWith('versions.'))),
      )
      .map(({ doc }) => structuredClone(doc));
    return respond(base, 200, { documents });
  }
  if ((base.endpoint === 'actions' || base.endpoint === 'mutate') && ctx.method === 'POST')
    return handleWrite(base, ctx.body, base.endpoint === 'actions');
  return errResp(base, 405, `Unsupported method ${ctx.method} for ${base.endpoint}`);
}
