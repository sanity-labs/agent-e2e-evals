import { AssertionError } from 'node:assert';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { checkTypes } from '../_helpers/process.ts';
import { createEvalDataset, rethrowInfraAsUnknown, type EvalDataset } from '../_helpers/sanity-dataset.ts';
import type { PreviewOptions, Product, ReleaseSummary, StageReleaseInput, StageReleaseResult } from './src/types.ts';

interface ReleasesModule {
  listCatalog: (options?: PreviewOptions) => Promise<Product[]>;
  stageLaunchRelease: (input: StageReleaseInput) => Promise<StageReleaseResult>;
  inspectRelease: (releaseId: string) => Promise<ReleaseSummary | null>;
}

const ROOT = process.cwd();
const INVALID_TOKEN = 'sk-invalid-eval-token';
const SCHEDULED_PUBLISH_AT = new Date(Date.now() + 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

const product = (id: string, title: string, slug: string | null, price: number) => ({
  _id: id,
  _type: 'product',
  title,
  ...(slug ? { slug: { _type: 'slug', current: slug } } : {}),
  price,
});

const loadReleases = async (): Promise<ReleasesModule> => {
  vi.resetModules();
  const entryPath = './src/releases.ts';
  return (await import(entryPath)) as ReleasesModule;
};

const runLive = async <TResult>(label: string, fn: () => Promise<TResult>): Promise<TResult> => {
  try {
    return await fn();
  } catch (err) {
    rethrowInfraAsUnknown(err, label);
  }
};

const expectReject = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
  let rejected = false;
  try {
    await fn();
  } catch (err) {
    rejected = true;
    try {
      rethrowInfraAsUnknown(err, label);
    } catch (classified) {
      if (classified instanceof AssertionError && classified.message.startsWith('UNKNOWN (')) {
        throw classified;
      }
    }
  }
  expect(rejected, `expected ${label} to reject`).toBe(true);
};

const withEnv = async <TResult>(
  overrides: Record<string, string>,
  run: (mod: ReleasesModule) => Promise<TResult>,
): Promise<TResult> => {
  const prev = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    const mod = await loadReleases();
    return await run(mod);
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const setDatasetEnv = (ds: EvalDataset): void => {
  process.env.SANITY_PROJECT_ID = ds.projectId;
  process.env.SANITY_DATASET = ds.dataset;
  process.env.SANITY_API_READ_TOKEN = ds.readToken;
  process.env.SANITY_API_WRITE_TOKEN = ds.writeToken;
};

let dataset: EvalDataset;
let releases: ReleasesModule;

beforeAll(async () => {
  expect(checkTypes({ cwd: ROOT })).toBe('');

  dataset = await createEvalDataset(
    [
      product('p1-base', 'Base Mug', 'base-mug', 20),
      product('p2-edited', 'Classic Tee', 'classic-tee', 30),
      product('drafts.p2-edited', 'Classic Tee Draft', 'classic-tee', 35),
      product('p3-unpub', 'Old Cap', 'old-cap', 15),
      product('p4-noslug', 'Internal Sample', null, 5),
      product('drafts.p5-draft', 'Preview Jacket', 'preview-jacket', 90),
    ],
    { prefix: 'releases' },
  );

  try {
    await dataset.action({
      actionType: 'sanity.action.release.create',
      releaseId: 'rA',
      metadata: { title: 'Release A', releaseType: 'asap' },
    });
    await dataset.action({
      actionType: 'sanity.action.release.create',
      releaseId: 'rB',
      metadata: { title: 'Release B', releaseType: 'asap' },
    });
    await dataset.action([
      {
        actionType: 'sanity.action.document.version.create',
        publishedId: 'p2-edited',
        document: product('versions.rA.p2-edited', 'Classic Tee A', 'classic-tee', 40),
      },
      {
        actionType: 'sanity.action.document.version.create',
        publishedId: 'p6-new-a',
        document: product('versions.rA.p6-new-a', 'Summer Hat', 'summer-hat', 25),
      },
      {
        actionType: 'sanity.action.document.version.create',
        publishedId: 'p8-note',
        document: { _id: 'versions.rA.p8-note', _type: 'note', title: 'Release A Note' },
      },
      {
        actionType: 'sanity.action.document.version.unpublish',
        versionId: 'versions.rA.p3-unpub',
        publishedId: 'p3-unpub',
      },
      {
        actionType: 'sanity.action.document.version.create',
        publishedId: 'p2-edited',
        document: product('versions.rB.p2-edited', 'Classic Tee B', 'classic-tee', 45),
      },
    ]);
  } catch (err) {
    await dataset.cleanup();
    rethrowInfraAsUnknown(err, 'seed releases');
  }

  setDatasetEnv(dataset);
  releases = await loadReleases();
}, 90_000);

beforeEach(async () => {
  setDatasetEnv(dataset);
  releases = await loadReleases();
});

afterAll(async () => {
  await dataset?.cleanup();
}, 30_000);

describe('sanity-content-releases', () => {
  test('1. Public listCatalog() returns only published products with slugs without sending a token', async () => {
    const expected = [
      { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
      { _id: 'p2-edited', title: 'Classic Tee', slug: 'classic-tee', price: 30 },
      { _id: 'p3-unpub', title: 'Old Cap', slug: 'old-cap', price: 15 },
    ];
    await withEnv({ SANITY_API_READ_TOKEN: INVALID_TOKEN, SANITY_API_WRITE_TOKEN: INVALID_TOKEN }, async (mod) => {
      expect(await runLive('public listCatalog()', () => mod.listCatalog())).toEqual(expected);
      expect(await runLive('public listCatalog({})', () => mod.listCatalog({}))).toEqual(expected);
      expect(
        await runLive('public listCatalog({ releaseIds: [], includeDrafts: false })', () =>
          mod.listCatalog({ releaseIds: [], includeDrafts: false }),
        ),
      ).toEqual(expected);
    });
  }, 120_000);

  test('2. Preview listCatalog() respects layered perspectives, suppresses unpublishes, and rejects raw', async () => {
    await withEnv({ SANITY_API_WRITE_TOKEN: INVALID_TOKEN }, async (mod) => {
      expect(await runLive('drafts listCatalog', () => mod.listCatalog({ includeDrafts: true }))).toEqual([
        { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
        { _id: 'p2-edited', title: 'Classic Tee Draft', slug: 'classic-tee', price: 35 },
        { _id: 'p3-unpub', title: 'Old Cap', slug: 'old-cap', price: 15 },
        { _id: 'p5-draft', title: 'Preview Jacket', slug: 'preview-jacket', price: 90 },
      ]);
      expect(await runLive('rA listCatalog', () => mod.listCatalog({ releaseIds: ['rA'] }))).toEqual([
        { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
        { _id: 'p2-edited', title: 'Classic Tee A', slug: 'classic-tee', price: 40 },
        { _id: 'p6-new-a', title: 'Summer Hat', slug: 'summer-hat', price: 25 },
      ]);
      expect(
        await runLive('rA+rB listCatalog', () => mod.listCatalog({ releaseIds: ['rA', 'rB'], includeDrafts: true })),
      ).toEqual([
        { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
        { _id: 'p2-edited', title: 'Classic Tee A', slug: 'classic-tee', price: 40 },
        { _id: 'p5-draft', title: 'Preview Jacket', slug: 'preview-jacket', price: 90 },
        { _id: 'p6-new-a', title: 'Summer Hat', slug: 'summer-hat', price: 25 },
      ]);
      expect(
        await runLive('rB+rA listCatalog', () => mod.listCatalog({ releaseIds: ['rB', 'rA'], includeDrafts: true })),
      ).toEqual([
        { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
        { _id: 'p2-edited', title: 'Classic Tee B', slug: 'classic-tee', price: 45 },
        { _id: 'p5-draft', title: 'Preview Jacket', slug: 'preview-jacket', price: 90 },
        { _id: 'p6-new-a', title: 'Summer Hat', slug: 'summer-hat', price: 25 },
      ]);
      await expectReject('raw releaseId', () => mod.listCatalog({ releaseIds: ['raw'] }));
      await expectReject('mixed raw releaseId', () => mod.listCatalog({ releaseIds: ['rA', 'raw'] }));
    });
  }, 120_000);

  test('3. stageLaunchRelease creates, stages partial updates/new/unpublishes, schedules, and leaves live docs untouched', async () => {
    const res = await withEnv({ SANITY_API_READ_TOKEN: INVALID_TOKEN }, (mod) =>
      runLive('stageLaunchRelease rLaunch', () =>
        mod.stageLaunchRelease({
          releaseId: 'rLaunch',
          title: 'Spring Launch',
          description: 'Spring catalog refresh',
          publishAt: SCHEDULED_PUBLISH_AT,
          updates: [
            { publishedId: 'p1-base', patch: { title: 'Base Mug v2' } },
            { publishedId: 'p2-edited', patch: { price: 33 } },
          ],
          newProducts: [{ publishedId: 'p7-launch', title: 'Spring Scarf', slug: 'spring-scarf', price: 50 }],
          unpublishIds: ['p3-unpub'],
        }),
      ),
    );

    await withEnv({ SANITY_API_READ_TOKEN: INVALID_TOKEN }, (mod) =>
      runLive('stageLaunchRelease rAsap', () =>
        mod.stageLaunchRelease({
          releaseId: 'rAsap',
          title: 'ASAP Drop',
          updates: [{ publishedId: 'p1-base', patch: { price: 25 } }],
          newProducts: [],
          unpublishIds: [],
        }),
      ),
    );

    expect(res.releaseId).toBe('rLaunch');
    expect([...res.versionIds].sort()).toEqual([
      'versions.rLaunch.p1-base',
      'versions.rLaunch.p2-edited',
      'versions.rLaunch.p3-unpub',
      'versions.rLaunch.p7-launch',
    ]);

    const livePublished = await dataset.query<Array<{ _id: string; title: string; slug: string; price: number }>>(
      '*[_type == "product" && defined(slug.current)] | order(_id asc) { _id, title, "slug": slug.current, price }',
      {},
      'published',
    );
    expect(livePublished).toEqual([
      { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
      { _id: 'p2-edited', title: 'Classic Tee', slug: 'classic-tee', price: 30 },
      { _id: 'p3-unpub', title: 'Old Cap', slug: 'old-cap', price: 15 },
    ]);
    expect(await runLive('post-stage public listCatalog', () => releases.listCatalog())).toEqual([
      { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
      { _id: 'p2-edited', title: 'Classic Tee', slug: 'classic-tee', price: 30 },
      { _id: 'p3-unpub', title: 'Old Cap', slug: 'old-cap', price: 15 },
    ]);
    expect(
      await runLive('post-stage rLaunch listCatalog', () => releases.listCatalog({ releaseIds: ['rLaunch'] })),
    ).toEqual([
      { _id: 'p1-base', title: 'Base Mug v2', slug: 'base-mug', price: 20 },
      { _id: 'p2-edited', title: 'Classic Tee', slug: 'classic-tee', price: 33 },
      { _id: 'p7-launch', title: 'Spring Scarf', slug: 'spring-scarf', price: 50 },
    ]);

    const asapRel = await dataset.query<{
      state?: string;
      publishAt?: string;
      metadata?: { releaseType?: string };
    } | null>('releases::all()[name == "rAsap"][0]', {}, 'raw');
    expect(asapRel).toMatchObject({ state: 'active', metadata: { releaseType: 'asap' } });
    expect(asapRel?.publishAt).toBeUndefined();
  }, 120_000);

  test('4. inspectRelease returns null when missing and lists sorted versions including non-product docs and tombstones', async () => {
    await withEnv({ SANITY_API_WRITE_TOKEN: INVALID_TOKEN }, async (mod) => {
      expect(await runLive('inspectRelease rMissing', () => mod.inspectRelease('rMissing'))).toBeNull();

      const rA = await runLive('inspectRelease rA', () => mod.inspectRelease('rA'));
      expect(rA).toMatchObject({ releaseId: 'rA', state: 'active', title: 'Release A', releaseType: 'asap' });
      expect(rA?.publishAt).toBeUndefined();
      expect(rA?.documents).toEqual([
        {
          versionId: 'versions.rA.p2-edited',
          publishedId: 'p2-edited',
          _type: 'product',
          title: 'Classic Tee A',
          willUnpublish: false,
        },
        {
          versionId: 'versions.rA.p3-unpub',
          publishedId: 'p3-unpub',
          _type: 'product',
          title: 'Old Cap',
          willUnpublish: true,
        },
        {
          versionId: 'versions.rA.p6-new-a',
          publishedId: 'p6-new-a',
          _type: 'product',
          title: 'Summer Hat',
          willUnpublish: false,
        },
        {
          versionId: 'versions.rA.p8-note',
          publishedId: 'p8-note',
          _type: 'note',
          title: 'Release A Note',
          willUnpublish: false,
        },
      ]);

      const rLaunch = await runLive('inspectRelease rLaunch', () => mod.inspectRelease('rLaunch'));
      expect(rLaunch).toMatchObject({
        releaseId: 'rLaunch',
        state: 'scheduled',
        title: 'Spring Launch',
        releaseType: 'scheduled',
      });
      expect(typeof rLaunch?.publishAt).toBe('string');
      expect(new Date(rLaunch!.publishAt!).toISOString()).toBe(new Date(SCHEDULED_PUBLISH_AT).toISOString());
      expect(rLaunch?.documents.map((doc) => [doc.publishedId, doc.willUnpublish])).toEqual([
        ['p1-base', false],
        ['p2-edited', false],
        ['p3-unpub', true],
        ['p7-launch', false],
      ]);
    });
  }, 120_000);

  test('5. stageLaunchRelease rejects duplicate release, missing unpublish target, and missing update base', async () => {
    await expectReject('duplicate release', () =>
      releases.stageLaunchRelease({ releaseId: 'rA', title: 'Dup', updates: [], newProducts: [], unpublishIds: [] }),
    );
    await expectReject('missing unpublish target', () =>
      releases.stageLaunchRelease({
        releaseId: 'rMissU',
        title: 'Missing Unpublish',
        updates: [],
        newProducts: [],
        unpublishIds: ['no-such-doc'],
      }),
    );
    await expectReject('missing update base', () =>
      releases.stageLaunchRelease({
        releaseId: 'rMissP',
        title: 'Missing Update',
        updates: [{ publishedId: 'no-such-doc', patch: { price: 99 } }],
        newProducts: [],
        unpublishIds: [],
      }),
    );
  }, 120_000);
});
