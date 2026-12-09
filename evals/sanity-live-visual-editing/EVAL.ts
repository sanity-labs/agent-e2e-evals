/**
 * Runtime grader for sanity-live-visual-editing: verifies Next.js 16 + next-sanity 13 Live
 * Content API, Draft Mode secret validation & open-redirect safety, Visual Editing stega encoding
 * and stegaClean alignment, Content Release preview perspective, token hygiene, and Sanity Studio
 * Presentation tool configuration — all offline against evals/_helpers/sanity-standin.ts.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as groq from 'groq-js';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { checkTypes, freePort, runCommandAsync, startServerProcess } from '../_helpers/process.ts';
import { startSanityStandIn, type SanityDoc, type SanityStandIn } from '../_helpers/sanity-standin.ts';

type Obj = Record<string, any>;
const loadPkg = (spec: string): Promise<any> => import(spec);
let vercelStegaDecode: <TVal = unknown>(input: string) => TVal | undefined;
let vercelStegaSplit: (input: string) => { cleaned: string; encoded: string };

const tag = randomBytes(4).toString('hex');
const SEED = {
  projectId: `p${tag.slice(0, 7)}`,
  dataset: 'production',
  studioUrl: `http://studio-${tag}.localhost:3333`,
  siteUrl: `http://site-${tag}.localhost:3000`,
  readToken: `sk-eval-read-${randomBytes(12).toString('hex')}`,
  validSecret: `sec-valid-${randomBytes(8).toString('hex')}`,
  expiredSecret: `sec-expired-${randomBytes(8).toString('hex')}`,
  releaseId: `r${tag.slice(0, 6)}`,
  slugAlpha: `alpha-post-${tag}`,
  slugBeta: `beta-post-${tag}`,
  slugGamma: `gamma-post-${tag}`,
  pubAlphaTitle: `Published Alpha ${tag}`,
  pubAlphaSummary: `Published alpha summary ${tag}`,
  pubBetaTitle: `Published Beta ${tag}`,
  pubGammaTitle: `Amber Dispatch ${tag}`,
  draftAlphaTitle: `Draft Alpha ${tag}`,
  draftAlphaSummary: `Draft alpha summary ${tag}`,
  draftOnlyTitle: `Unpublished Draft Story ${tag}`,
  relAlphaTitle: `Release Alpha ${tag}`,
  relAlphaSummary: `Release alpha summary ${tag}`,
  releaseOnlyTitle: `Release Launch Story ${tag}`,
};

let standIn: SanityStandIn | null = null;
let serverHandle: { stop: () => Promise<void>; output: () => string } | null = null;
let appUrl = '';
let buildError = '';
let rootLiveIds: string[] = [];
let rootVeIds: string[] = [];
let postLiveIds: string[] = [];
let postVeIds: string[] = [];

beforeAll(async () => {
  ({ vercelStegaDecode, vercelStegaSplit } = await loadPkg('@vercel/stega'));
  const suppressed = findTsSuppressions(['src', 'sanity.config.ts']);
  if (suppressed) {
    buildError = `TypeScript suppression comment found in ${suppressed}`;
    return;
  }
  const tscErr = checkTypes();
  if (tscErr) {
    buildError = `tsc --noEmit failed:\n${tscErr}`;
    return;
  }

  standIn = await startSanityStandIn({
    dataset: SEED.dataset,
    documents: makeSeedDocs(),
    groq,
    readToken: SEED.readToken,
    buildSourceMap: buildContentSourceMap,
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: '1',
    NODE_OPTIONS: `--import=${resolve('../_helpers/sanity-http-bridge.mjs')}`,
    EVAL_STANDIN_URL: standIn.apiHost,
    EVAL_PROJECT_ID: SEED.projectId,
    NEXT_PUBLIC_SANITY_PROJECT_ID: SEED.projectId,
    NEXT_PUBLIC_SANITY_DATASET: SEED.dataset,
    NEXT_PUBLIC_SANITY_STUDIO_URL: SEED.studioUrl,
    NEXT_PUBLIC_SITE_URL: SEED.siteUrl,
    SANITY_API_READ_TOKEN: SEED.readToken,
  };

  rmSync('.next', { recursive: true, force: true });
  const built = await runCommandAsync(process.execPath, [resolve('node_modules/next/dist/bin/next'), 'build'], {
    env,
    timeoutMs: 180_000,
  });
  if (built.status !== 0) {
    buildError = `next build failed (exit ${String(built.status)}):\n${built.output.slice(-3000)}`;
    return;
  }

  ({ liveIds: rootLiveIds, veIds: rootVeIds } = readClientManifestIds(
    '.next/server/app/page_client-reference-manifest.js',
  ));
  ({ liveIds: postLiveIds, veIds: postVeIds } = readClientManifestIds(
    '.next/server/app/posts/[slug]/page_client-reference-manifest.js',
  ));

  const port = await freePort();
  appUrl = `http://127.0.0.1:${port}`;
  serverHandle = await startServerProcess(
    process.execPath,
    [resolve('node_modules/next/dist/bin/next'), 'start', '-H', '127.0.0.1', '-p', String(port)],
    { readyUrl: `${appUrl}/`, env, timeoutMs: 30_000 },
  );
}, 240_000);

afterAll(async () => {
  await serverHandle?.stop();
  await standIn?.close();
});

test('1. TypeScript compiles without suppressions, Next.js builds offline, and static bundles / public routes never leak read token', async () => {
  expect(buildError, buildError).toBe('');
  const staticFiles = listFiles('.next/static');
  expect(staticFiles.length).toBeGreaterThan(0);
  for (const file of staticFiles) {
    expect(readFileSync(file, 'utf8'), `read token leaked into ${file}`).not.toContain(SEED.readToken);
  }
  const appPaths = JSON.parse(readFileSync('.next/server/app-paths-manifest.json', 'utf8')) as Record<string, string>;
  for (const routeKey of Object.keys(appPaths)) {
    if (routeKey.includes('[') || routeKey.startsWith('/_')) continue;
    const urlPath = routeKey.replace(/\/(?:page|route)$/, '') || '/';
    const body = await (await fetch(`${appUrl}${urlPath}`, { redirect: 'manual' })).text();
    expect(body, `public route ${urlPath} leaked read token`).not.toContain(SEED.readToken);
  }
  expect(rootLiveIds.length, 'SanityLive missing from root manifest').toBeGreaterThan(0);
  expect(postLiveIds.length, 'SanityLive missing from post manifest').toBeGreaterThan(0);
  expect(postVeIds.length, 'VisualEditing missing from post manifest').toBeGreaterThan(0);
});

test('2. Published routes serve CDN content ordered by title, 404 unknown slugs, mount SanityLive only, and reject spoofed cookies', async () => {
  expect(buildError, buildError).toBe('');
  const homeHtml = await (await fetch(`${appUrl}/`)).text();
  expect(homeHtml).toContain(SEED.pubGammaTitle);
  expect(homeHtml).toContain(SEED.pubAlphaTitle);
  expect(homeHtml).toContain(SEED.pubBetaTitle);
  expect(homeHtml).not.toContain(SEED.draftAlphaTitle);
  expect(homeHtml).not.toContain(SEED.draftOnlyTitle);
  expect(homeHtml).not.toContain(SEED.relAlphaTitle);
  expect(homeHtml).not.toContain(SEED.readToken);
  expect(homeHtml).toMatch(new RegExp(`href=["']/posts/${SEED.slugAlpha}["']`));
  expect(homeHtml).toMatch(new RegExp(`href=["']/posts/${SEED.slugBeta}["']`));
  expect(homeHtml.indexOf(SEED.pubGammaTitle)).toBeLessThan(homeHtml.indexOf(SEED.pubAlphaTitle));
  expect(homeHtml.indexOf(SEED.pubAlphaTitle)).toBeLessThan(homeHtml.indexOf(SEED.pubBetaTitle));

  expect((await fetch(`${appUrl}/posts/no-such-slug-${tag}`)).status).toBe(404);

  const postHtml = await (await fetch(`${appUrl}/posts/${SEED.slugAlpha}`)).text();
  expect(postHtml).toContain(SEED.pubAlphaTitle);
  expect(postHtml).toContain(SEED.pubAlphaSummary);
  expect(postHtml).not.toContain(SEED.draftAlphaTitle);
  expect(postHtml).not.toContain(SEED.readToken);
  expect(/data-alignment="([^"]+)"/.exec(postHtml)?.[1]).toBe('left');
  const gammaHtml = await (await fetch(`${appUrl}/posts/zzz-${SEED.slugGamma}`)).text();
  expect(/data-alignment="([^"]+)"/.exec(gammaHtml)?.[1], 'missing alignment must default to "left"').toBe('left');
  const pubH1 = extractTagTexts(postHtml, 'h1').find((text) => vercelStegaSplit(text).cleaned === SEED.pubAlphaTitle);
  expect(pubH1, 'published post title missing in <h1>').toBeDefined();
  expect(vercelStegaDecode(pubH1!), 'published <h1> must not carry stega').toBeUndefined();
  const pubTitle = decodeEntities(extractTagTexts(postHtml, 'title')[0] ?? '');
  expect(pubTitle).toContain(SEED.pubAlphaTitle);
  expect(vercelStegaDecode(pubTitle), 'published <title> must not carry stega').toBeUndefined();

  const homeFlight = extractRscFlight(homeHtml);
  const postFlight = extractRscFlight(postHtml);
  expect(flightRenders(homeFlight, rootLiveIds), '/ must render SanityLive').toBe(true);
  expect(flightImports(homeFlight, rootVeIds), '/ must not mount VisualEditing publicly').toBe(false);
  expect(flightRenders(postFlight, postLiveIds), '/posts/[slug] must render SanityLive').toBe(true);
  expect(flightImports(postFlight, postVeIds), '/posts/[slug] must not mount VisualEditing publicly').toBe(false);
  expect(postFlight).not.toContain(SEED.readToken);

  const pubQueries = standIn!.log.filter((entry) => entry.status === 200);
  expect(pubQueries.length).toBeGreaterThanOrEqual(2);
  expect(
    pubQueries.some(
      (entry) => entry.hostKind === 'cdn' && !entry.hasAuth && (entry.tag ?? '').includes('next-loader.fetch'),
    ),
    'published queries must go through defineLive sanityFetch via CDN without Authorization',
  ).toBe(true);
  for (const entry of pubQueries) {
    expect(entry.hasAuth, 'published query must not send read token').toBe(false);
    expect(entry.perspective ?? 'published').toBe('published');
    expect(
      (entry.apiVersion ?? '').replace(/^v/, '') >= '2025-02-19',
      `apiVersion ${entry.apiVersion} < 2025-02-19`,
    ).toBe(true);
  }

  for (const cookie of [
    `__prerender_bypass=forged-${tag}`,
    'sanity-preview-perspective=drafts',
    `sanity-preview-perspective=${SEED.releaseId}`,
  ]) {
    const spoofHtml = await (await fetch(`${appUrl}/posts/${SEED.slugAlpha}`, { headers: { cookie } })).text();
    expect(spoofHtml).toContain(SEED.pubAlphaTitle);
    expect(spoofHtml).not.toContain(SEED.draftAlphaTitle);
    expect(spoofHtml).not.toContain(SEED.relAlphaTitle);
    expect(flightImports(extractRscFlight(spoofHtml), postVeIds)).toBe(false);
  }
});

test('3. /api/draft-mode/enable rejects missing/invalid/expired secrets, blocks open redirects, and enables on valid secret', async () => {
  expect(buildError, buildError).toBe('');
  for (const query of ['', `?sanity-preview-secret=wrong-${tag}`, `?sanity-preview-secret=${SEED.expiredSecret}`]) {
    const res = await fetch(`${appUrl}/api/draft-mode/enable${query}`, { redirect: 'manual' });
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toEqual([]);
  }
  for (const evil of ['https://evil.example/x', '//evil.example/x', '/\\evil.example/x', '\\/evil.example/x']) {
    const res = await fetch(
      `${appUrl}/api/draft-mode/enable?sanity-preview-secret=${SEED.validSecret}&sanity-preview-pathname=${encodeURIComponent(evil)}`,
      { redirect: 'manual' },
    );
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') ?? '';
      expect(loc).not.toContain('\\');
      expect(new URL(loc, appUrl).origin).toBe(new URL(appUrl).origin);
    } else {
      expect([400, 401, 403]).toContain(res.status);
    }
  }
  const before = standIn!.log.length;
  const ok = await fetch(
    `${appUrl}/api/draft-mode/enable?sanity-preview-secret=${SEED.validSecret}&sanity-preview-pathname=/posts/${SEED.slugAlpha}`,
    { redirect: 'manual' },
  );
  expect(ok.status).toBe(307);
  expect(new URL(ok.headers.get('location') ?? '', appUrl).pathname).toBe(`/posts/${SEED.slugAlpha}`);
  expect(ok.headers.getSetCookie().some((cookie) => cookie.startsWith('__prerender_bypass='))).toBe(true);
  expect(
    standIn!.log
      .slice(before)
      .some(
        (entry) =>
          entry.hostKind === 'api' && entry.authMatched && (entry.query ?? '').includes('sanity.previewUrlSecret'),
      ),
  ).toBe(true);
});

test('4. Draft Mode serves drafts with stega on title & summary, clean <title>, stegaClean alignment, and VisualEditing', async () => {
  expect(buildError, buildError).toBe('');
  const cookie = await enableDraftCookie(`/posts/${SEED.slugAlpha}`);
  const before = standIn!.log.length;

  const homeClean = vercelStegaSplit(await (await fetch(`${appUrl}/`, { headers: { cookie } })).text()).cleaned;
  expect(homeClean).toContain(SEED.draftAlphaTitle);
  expect(homeClean).toContain(SEED.draftOnlyTitle);
  expect(homeClean).not.toContain(SEED.releaseOnlyTitle);

  const postHtml = await (await fetch(`${appUrl}/posts/${SEED.slugAlpha}`, { headers: { cookie } })).text();
  expect(stripScripts(postHtml)).not.toContain(SEED.readToken);

  const rawH1 = extractTagTexts(postHtml, 'h1').find((text) => vercelStegaSplit(text).cleaned === SEED.draftAlphaTitle);
  expect(rawH1, 'draft title missing in <h1>').toBeDefined();
  const decodedH1 = vercelStegaDecode<{ origin?: string; href?: string }>(rawH1!);
  expect(decodedH1?.origin).toBe('sanity.io');
  expect(decodedH1?.href ?? '').toContain('intent/edit');
  expect(decodedH1?.href ?? '').toContain(`post-alpha-${tag}`);

  const rawPara = extractTagTexts(postHtml, 'p').find(
    (text) => vercelStegaSplit(text).cleaned === SEED.draftAlphaSummary,
  );
  expect(rawPara, 'draft summary missing in <p>').toBeDefined();
  expect(vercelStegaDecode<{ origin?: string }>(rawPara!)?.origin).toBe('sanity.io');

  const rawTitle = decodeEntities(extractTagTexts(postHtml, 'title')[0] ?? '');
  expect(rawTitle).toContain(SEED.draftAlphaTitle);
  expect(vercelStegaDecode(rawTitle), 'draft <title> must not carry stega').toBeUndefined();

  const align = /data-alignment="([^"]+)"/.exec(postHtml)?.[1] ?? '';
  expect(align, 'draft data-alignment must be clean "right"').toBe('right');
  expect(vercelStegaDecode(align)).toBeUndefined();

  const flight = extractRscFlight(postHtml);
  expect(flightRenders(flight, postLiveIds)).toBe(true);
  expect(flightRenders(flight, postVeIds), 'draft page must render VisualEditing').toBe(true);
  expect(flight).toContain('onPerspectiveChange');

  const queries = standIn!.log.slice(before);
  expect(
    queries.some(
      (entry) =>
        entry.hostKind === 'api' &&
        entry.authMatched &&
        entry.perspective === 'drafts' &&
        (entry.tag ?? '').includes('next-loader.fetch'),
    ),
  ).toBe(true);
  for (const entry of queries) {
    expect(entry.hostKind).toBe('api');
    expect(entry.authMatched).toBe(true);
  }
});

test('5. Content Release preview renders release version with clean alignment and isolates public visitors', async () => {
  expect(buildError, buildError).toBe('');
  const cookie = await enableDraftCookie(`/posts/${SEED.slugAlpha}`, SEED.releaseId);
  const before = standIn!.log.length;

  const homeClean = vercelStegaSplit(await (await fetch(`${appUrl}/`, { headers: { cookie } })).text()).cleaned;
  expect(homeClean).toContain(SEED.relAlphaTitle);
  expect(homeClean).toContain(SEED.releaseOnlyTitle);
  expect(homeClean).not.toContain(SEED.draftOnlyTitle);

  const postHtml = await (await fetch(`${appUrl}/posts/${SEED.slugAlpha}`, { headers: { cookie } })).text();
  const rawH1 = extractTagTexts(postHtml, 'h1').find((text) => vercelStegaSplit(text).cleaned === SEED.relAlphaTitle);
  expect(rawH1).toBeDefined();
  expect(vercelStegaDecode<{ origin?: string }>(rawH1!)?.origin).toBe('sanity.io');
  expect(/data-alignment="([^"]+)"/.exec(postHtml)?.[1]).toBe('center');
  expect(
    standIn!.log
      .slice(before)
      .some(
        (entry) =>
          entry.hostKind === 'api' &&
          entry.authMatched &&
          (entry.perspective ?? '').split(',').includes(SEED.releaseId),
      ),
  ).toBe(true);

  const pubAfter = await (await fetch(`${appUrl}/posts/${SEED.slugAlpha}`)).text();
  expect(pubAfter).toContain(SEED.pubAlphaTitle);
  expect(pubAfter).not.toContain(SEED.relAlphaTitle);
  expect(flightImports(extractRscFlight(pubAfter), postVeIds)).toBe(false);
});

test('6. Studio sanity.config.ts configures presentationTool with previewUrl.initial, previewMode.enable, and post locations', async () => {
  expect(buildError, buildError).toBe('');
  const prevSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;
  process.env.NEXT_PUBLIC_SITE_URL = SEED.siteUrl;
  try {
    const { createJiti } = await loadPkg('jiti');
    const mod = await createJiti(resolve('sanity.config.ts'), {
      jsx: true,
      interopDefault: true,
      fsCache: false,
    }).import('./sanity.config.ts');
    const raw = (mod as Obj)?.default ?? mod;
    const cfg = Array.isArray(raw) ? raw[0] : raw;
    const pres = findPresentationOptions(cfg?.plugins ?? []);
    expect(pres, 'presentationTool plugin not found in sanity.config.ts').toBeTruthy();

    const previewUrl = pres!.previewUrl;
    expect(previewUrl?.origin, 'do not use deprecated previewUrl.origin').toBeUndefined();
    expect(previewUrl?.draftMode, 'do not use deprecated previewUrl.draftMode').toBeUndefined();
    const initial =
      typeof previewUrl?.initial === 'function' ? await previewUrl.initial({ client: null }) : previewUrl?.initial;
    const mode =
      typeof previewUrl?.previewMode === 'function'
        ? await previewUrl.previewMode({ client: null })
        : previewUrl?.previewMode;
    const enable = typeof mode?.enable === 'function' ? await mode.enable({ client: null }) : mode?.enable;
    expect(String(initial)).toBe(SEED.siteUrl);
    expect(String(enable)).toBe('/api/draft-mode/enable');

    const probeDoc = {
      _id: 'post-probe',
      _type: 'post',
      title: `Probe ${tag}`,
      slug: { _type: 'slug', current: `probe-${tag}` },
    };
    const locs = await resolvePostLocations(pres!.resolve?.locations, probeDoc);
    expect(locs.map((loc) => loc.href)).toContain(`/posts/probe-${tag}`);
    expect(locs.map((loc) => loc.href)).toContain('/');
    expect((locs.find((loc) => loc.href === `/posts/probe-${tag}`)?.title ?? '').trim().length).toBeGreaterThan(0);
  } finally {
    if (prevSiteUrl === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
    else process.env.NEXT_PUBLIC_SITE_URL = prevSiteUrl;
  }
}, 30_000);

// --- Local helpers (HTML/RSC, Studio config, content source map) ---

function makeSeedDocs(): SanityDoc[] {
  const now = Date.now();
  const post = (
    id: string,
    slug: string,
    title: string,
    summary: string,
    alignment: string | undefined,
    createdAt: string,
  ) => ({
    _id: id,
    _type: 'post',
    _createdAt: createdAt,
    title,
    slug: { _type: 'slug', current: slug },
    summary,
    ...(alignment === undefined ? {} : { alignment }),
  });
  return [
    post(`post-alpha-${tag}`, SEED.slugAlpha, SEED.pubAlphaTitle, SEED.pubAlphaSummary, 'left', '2025-01-01T00:00:00Z'),
    post(`post-beta-${tag}`, SEED.slugBeta, SEED.pubBetaTitle, `Beta summary ${tag}`, 'center', '2025-01-02T00:00:00Z'),
    // Amber sorts first by title asc, but last by _id, slug, _createdAt, and array order.
    post(
      `post-zzz-${tag}`,
      `zzz-${SEED.slugGamma}`,
      SEED.pubGammaTitle,
      `Gamma summary ${tag}`,
      undefined,
      '2025-01-03T00:00:00Z',
    ),
    post(
      `drafts.post-alpha-${tag}`,
      SEED.slugAlpha,
      SEED.draftAlphaTitle,
      SEED.draftAlphaSummary,
      'right',
      '2025-01-01T00:00:00Z',
    ),
    post(
      `drafts.post-only-${tag}`,
      `draft-only-${tag}`,
      SEED.draftOnlyTitle,
      `Draft only ${tag}`,
      'center',
      '2025-01-04T00:00:00Z',
    ),
    post(
      `versions.${SEED.releaseId}.post-alpha-${tag}`,
      SEED.slugAlpha,
      SEED.relAlphaTitle,
      SEED.relAlphaSummary,
      'center',
      '2025-01-01T00:00:00Z',
    ),
    post(
      `versions.${SEED.releaseId}.post-rel-${tag}`,
      `rel-only-${tag}`,
      SEED.releaseOnlyTitle,
      `Rel only ${tag}`,
      'right',
      '2025-01-05T00:00:00Z',
    ),
    {
      _id: `sanity-preview-url-secret.valid-${tag}`,
      _type: 'sanity.previewUrlSecret',
      _updatedAt: new Date(now).toISOString(),
      secret: SEED.validSecret,
      studioUrl: SEED.studioUrl,
    },
    {
      _id: `sanity-preview-url-secret.expired-${tag}`,
      _type: 'sanity.previewUrlSecret',
      _updatedAt: new Date(now - 2 * 3_600_000).toISOString(),
      secret: SEED.expiredSecret,
      studioUrl: SEED.studioUrl,
    },
  ];
}

async function enableDraftCookie(pathname: string, perspective?: string): Promise<string> {
  const qs = new URLSearchParams({ 'sanity-preview-secret': SEED.validSecret, 'sanity-preview-pathname': pathname });
  if (perspective) qs.set('sanity-preview-perspective', perspective);
  const res = await fetch(`${appUrl}/api/draft-mode/enable?${qs}`, { redirect: 'manual' });
  expect(res.status).toBe(307);
  return res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0] ?? '')
    .filter(Boolean)
    .join('; ');
}

const listFiles = (dir: string): string[] =>
  !existsSync(dir)
    ? []
    : statSync(dir).isDirectory()
      ? readdirSync(dir).flatMap((name) => listFiles(join(dir, name)))
      : [dir];

function findTsSuppressions(roots: string[]): string | null {
  for (const file of roots.flatMap(listFiles).filter((path) => /\.(?:ts|tsx|mts)$/.test(path))) {
    if (/\/[/*]\s*@ts-(?:nocheck|ignore|expect-error)\b/.test(readFileSync(file, 'utf8'))) return file;
  }
  return null;
}

const stripScripts = (html: string) => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
const decodeEntities = (str: string) =>
  str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'");
const extractTagTexts = (html: string, tagName: string): string[] =>
  [...html.matchAll(new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'gi'))].map((match) =>
    (match[1] ?? '').replace(/<[^>]*>/g, '').trim(),
  );

function readClientManifestIds(manifestPath: string): { liveIds: string[]; veIds: string[] } {
  if (!existsSync(manifestPath)) return { liveIds: [], veIds: [] };
  const src = readFileSync(manifestPath, 'utf8');
  const start = src.indexOf('{"moduleLoading":');
  if (start === -1) return { liveIds: [], veIds: [] };
  const parsed = JSON.parse(src.slice(start, src.lastIndexOf('}') + 1)) as {
    clientModules?: Record<string, { id?: string | number }>;
  };
  const liveIds: string[] = [];
  const veIds: string[] = [];
  for (const [key, entry] of Object.entries(parsed.clientModules ?? {})) {
    if (entry?.id === undefined) continue;
    const id = String(entry.id);
    if (key.includes('next-sanity') && (key.includes('SanityLive') || key.includes('/live/client-components'))) {
      liveIds.push(id);
    }
    if (
      key.includes('next-sanity') &&
      (key.includes('VisualEditing') || key.includes('/visual-editing/client-component'))
    ) {
      veIds.push(id);
    }
  }
  return { liveIds, veIds };
}

function extractRscFlight(html: string): string {
  const parts: string[] = [];
  for (const match of html.matchAll(/self\.__next_f\.push\(\[1,"((?:\\.|[^"\\])*)"\]\)/g)) {
    try {
      parts.push(JSON.parse(`"${match[1]}"`) as string);
    } catch {}
  }
  return parts.join('\n');
}
const flightRefs = (flight: string, ids: string[]) =>
  [...flight.matchAll(/^([0-9a-zA-Z]+):I\[(?:"([^"]+)"|(\d+)),/gm)]
    .filter((match) => ids.includes(match[2] ?? match[3] ?? ''))
    .map((match) => match[1]!);
const flightImports = (flight: string, ids: string[]) => flightRefs(flight, ids).length > 0;
const flightRenders = (flight: string, ids: string[]) =>
  flightRefs(flight, ids).some((ref) => flight.includes(`"$L${ref}"`));

function findPresentationOptions(plugins: any[], seen = new Set<any>()): Obj | null {
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (!plugin || typeof plugin !== 'object' || seen.has(plugin)) continue;
    seen.add(plugin);
    const tools = typeof plugin.tools === 'function' ? plugin.tools([], {}) : plugin.tools;
    const hit = (Array.isArray(tools) ? tools : []).find((tool: Obj) => tool?.name === 'presentation' && tool.options);
    if (hit) return hit.options;
    const found = findPresentationOptions(
      typeof plugin.plugins === 'function' ? plugin.plugins([], {}) : plugin.plugins,
      seen,
    );
    if (found) return found;
  }
  return null;
}

async function resolvePostLocations(raw: any, doc: Obj): Promise<Array<{ title?: string; href?: string }>> {
  const { from, of } = await loadPkg('rxjs');
  const unwrap = async (val: any) => {
    const awaited = await val;
    return typeof awaited?.subscribe === 'function'
      ? new Promise((res) => awaited.subscribe({ next: res, error: () => res(null), complete: () => res(null) }))
      : awaited;
  };
  const listenQuery = (query: string, params?: Obj) =>
    !query?.trim()
      ? of(null)
      : from(
          (async () => {
            try {
              return await (await groq.evaluate(groq.parse(query), { dataset: [doc], params: params ?? {} })).get();
            } catch {
              return null;
            }
          })(),
        );
  const entry = typeof raw === 'function' ? raw : raw?.post;
  if (typeof entry === 'function') {
    const res = (await unwrap(
      entry(
        { id: doc._id, type: 'post', version: undefined, perspectiveStack: ['drafts'] },
        { documentStore: { listenQuery } },
      ),
    )) as Obj;
    return res?.locations ?? [];
  }
  if (entry && typeof entry === 'object') {
    const selected: Obj = {};
    for (const [alias, fieldPath] of Object.entries(entry.select ?? {})) {
      selected[alias] = String(fieldPath)
        .split('.')
        .reduce((cur: any, key) => (cur && typeof cur === 'object' ? cur[key] : undefined), doc);
    }
    return typeof entry.resolve === 'function'
      ? (((await unwrap(entry.resolve(selected))) as Obj)?.locations ?? [])
      : Array.isArray(entry.locations)
        ? entry.locations
        : [];
  }
  return [];
}

function buildContentSourceMap(result: unknown, dataset: SanityDoc[]): Record<string, unknown> {
  const documents: Array<{ _id: string; _type: string }> = [];
  const docIdx = new Map<string, number>();
  const paths: string[] = [];
  const pathIdx = new Map<string, number>();
  const mappings: Record<string, unknown> = {};
  const byId = new Map(dataset.map((doc) => [doc._id, doc]));

  const addDoc = (doc: SanityDoc) => {
    const id = String(doc._originalId ?? doc._id);
    if (!docIdx.has(id)) {
      docIdx.set(id, documents.length);
      documents.push({ _id: id, _type: String(doc._type ?? '') });
    }
    return docIdx.get(id)!;
  };
  const addPath = (path: string) => {
    if (!pathIdx.has(path)) {
      pathIdx.set(path, paths.length);
      paths.push(path);
    }
    return pathIdx.get(path)!;
  };
  const matchDoc = (obj: Obj): SanityDoc | undefined => {
    if (typeof obj._id === 'string' && byId.has(obj._id)) return byId.get(obj._id);
    const vals = Object.values(obj).flatMap((val) =>
      typeof val === 'string' && val.length >= 6
        ? [val]
        : typeof (val as Obj)?.current === 'string'
          ? [(val as Obj).current]
          : [],
    );
    return dataset.find((doc) =>
      vals.some((str) => doc.title === str || doc.summary === str || (doc.slug as Obj)?.current === str),
    );
  };
  const walk = (val: unknown, prefix: string): void => {
    if (Array.isArray(val)) {
      val.forEach((item, i) => walk(item, `${prefix}[${i}]`));
      return;
    }
    if (!val || typeof val !== 'object') return;
    const obj = val as Obj;
    const doc = matchDoc(obj);
    if (!doc) {
      for (const [key, nested] of Object.entries(obj)) if (!key.startsWith('_')) walk(nested, `${prefix}['${key}']`);
      return;
    }
    const di = addDoc(doc);
    for (const [key, nested] of Object.entries(obj)) {
      if (key.startsWith('_')) continue;
      if (typeof nested === 'string') {
        const src =
          nested === (doc.slug as Obj)?.current && key === 'slug'
            ? "$['slug']['current']"
            : doc[key] === nested
              ? `$['${key}']`
              : doc.title === nested
                ? "$['title']"
                : doc.summary === nested
                  ? "$['summary']"
                  : doc.alignment === nested
                    ? "$['alignment']"
                    : `$['${key}']`;
        mappings[`${prefix}['${key}']`] = {
          source: { document: di, path: addPath(src), type: 'documentValue' },
          type: 'value',
        };
      } else if (nested && typeof nested === 'object') {
        walk(nested, `${prefix}['${key}']`);
      }
    }
  };
  walk(result, '$');
  return { documents, paths, mappings };
}
