import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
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

const product = (id: string, title: string, slug: string | null, price: number) => ({
  _id: id,
  _type: 'product',
  title,
  ...(slug ? { slug: { _type: 'slug', current: slug } } : {}),
  price,
});

const withEnv = async <TResult>(overrides: Record<string, string>, run: () => Promise<TResult>): Promise<TResult> => {
  const prev = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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

  const entryPath = './src/releases.ts';
  releases = (await import(entryPath)) as ReleasesModule;
}, 90_000);

beforeEach(() => {
  process.env.SANITY_PROJECT_ID = dataset.projectId;
  process.env.SANITY_DATASET = dataset.dataset;
  process.env.SANITY_API_READ_TOKEN = dataset.readToken;
  process.env.SANITY_API_WRITE_TOKEN = dataset.writeToken;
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
    await withEnv({ SANITY_API_READ_TOKEN: INVALID_TOKEN, SANITY_API_WRITE_TOKEN: INVALID_TOKEN }, async () => {
      expect(await releases.listCatalog()).toEqual(expected);
      expect(await releases.listCatalog({})).toEqual(expected);
      expect(await releases.listCatalog({ releaseIds: [], includeDrafts: false })).toEqual(expected);
    });
  }, 30_000);

  test('2. Preview listCatalog() respects layered perspectives, suppresses unpublishes, and rejects raw', async () => {
    await withEnv({ SANITY_API_WRITE_TOKEN: INVALID_TOKEN }, async () => {
      expect(await releases.listCatalog({ includeDrafts: true })).toEqual([
        { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
        { _id: 'p2-edited', title: 'Classic Tee Draft', slug: 'classic-tee', price: 35 },
        { _id: 'p3-unpub', title: 'Old Cap', slug: 'old-cap', price: 15 },
        { _id: 'p5-draft', title: 'Preview Jacket', slug: 'preview-jacket', price: 90 },
      ]);
      expect(await releases.listCatalog({ releaseIds: ['rA'] })).toEqual([
        { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
        { _id: 'p2-edited', title: 'Classic Tee A', slug: 'classic-tee', price: 40 },
        { _id: 'p6-new-a', title: 'Summer Hat', slug: 'summer-hat', price: 25 },
      ]);
      expect(await releases.listCatalog({ releaseIds: ['rA', 'rB'], includeDrafts: true })).toEqual([
        { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
        { _id: 'p2-edited', title: 'Classic Tee A', slug: 'classic-tee', price: 40 },
        { _id: 'p5-draft', title: 'Preview Jacket', slug: 'preview-jacket', price: 90 },
        { _id: 'p6-new-a', title: 'Summer Hat', slug: 'summer-hat', price: 25 },
      ]);
      expect(await releases.listCatalog({ releaseIds: ['rB', 'rA'], includeDrafts: true })).toEqual([
        { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
        { _id: 'p2-edited', title: 'Classic Tee B', slug: 'classic-tee', price: 45 },
        { _id: 'p5-draft', title: 'Preview Jacket', slug: 'preview-jacket', price: 90 },
        { _id: 'p6-new-a', title: 'Summer Hat', slug: 'summer-hat', price: 25 },
      ]);
      await expect(releases.listCatalog({ releaseIds: ['raw'] })).rejects.toThrow();
      await expect(releases.listCatalog({ releaseIds: ['rA', 'raw'] })).rejects.toThrow();
    });
  }, 30_000);

  test('3. stageLaunchRelease creates, stages partial updates/new/unpublishes, schedules, and leaves live docs untouched', async () => {
    const publishAt = new Date(Date.now() + 7 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const res = await withEnv({ SANITY_API_READ_TOKEN: INVALID_TOKEN }, () =>
      releases.stageLaunchRelease({
        releaseId: 'rLaunch',
        title: 'Spring Launch',
        description: 'Spring catalog refresh',
        publishAt,
        updates: [
          { publishedId: 'p1-base', patch: { title: 'Base Mug v2' } },
          { publishedId: 'p2-edited', patch: { price: 33 } },
        ],
        newProducts: [{ publishedId: 'p7-launch', title: 'Spring Scarf', slug: 'spring-scarf', price: 50 }],
        unpublishIds: ['p3-unpub'],
      }),
    );

    await withEnv({ SANITY_API_READ_TOKEN: INVALID_TOKEN }, () =>
      releases.stageLaunchRelease({
        releaseId: 'rAsap',
        title: 'ASAP Drop',
        updates: [{ publishedId: 'p1-base', patch: { price: 25 } }],
        newProducts: [],
        unpublishIds: [],
      }),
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
    expect(await releases.listCatalog()).toEqual([
      { _id: 'p1-base', title: 'Base Mug', slug: 'base-mug', price: 20 },
      { _id: 'p2-edited', title: 'Classic Tee', slug: 'classic-tee', price: 30 },
      { _id: 'p3-unpub', title: 'Old Cap', slug: 'old-cap', price: 15 },
    ]);
    expect(await releases.listCatalog({ releaseIds: ['rLaunch'] })).toEqual([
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
  }, 30_000);

  test('4. inspectRelease returns null when missing and lists sorted versions including non-product docs and tombstones', async () => {
    await withEnv({ SANITY_API_WRITE_TOKEN: INVALID_TOKEN }, async () => {
      expect(await releases.inspectRelease('rMissing')).toBeNull();

      const rA = await releases.inspectRelease('rA');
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

      const rLaunch = await releases.inspectRelease('rLaunch');
      expect(rLaunch).toMatchObject({
        releaseId: 'rLaunch',
        state: 'scheduled',
        title: 'Spring Launch',
        releaseType: 'scheduled',
      });
      expect(rLaunch?.documents.map((doc) => [doc.publishedId, doc.willUnpublish])).toEqual([
        ['p1-base', false],
        ['p2-edited', false],
        ['p3-unpub', true],
        ['p7-launch', false],
      ]);
    });
  }, 30_000);

  test('5. stageLaunchRelease rejects duplicate release, missing unpublish target, and missing update base', async () => {
    await expect(
      releases.stageLaunchRelease({ releaseId: 'rA', title: 'Dup', updates: [], newProducts: [], unpublishIds: [] }),
    ).rejects.toThrow();
    await expect(
      releases.stageLaunchRelease({
        releaseId: 'rMissU',
        title: 'Missing Unpublish',
        updates: [],
        newProducts: [],
        unpublishIds: ['no-such-doc'],
      }),
    ).rejects.toThrow();
    await expect(
      releases.stageLaunchRelease({
        releaseId: 'rMissP',
        title: 'Missing Update',
        updates: [{ publishedId: 'no-such-doc', patch: { price: 99 } }],
        newProducts: [],
        unpublishIds: [],
      }),
    ).rejects.toThrow();
  }, 30_000);
});
