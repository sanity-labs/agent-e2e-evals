/**
 * Offline grader for sanity-form-component-suspense.
 * Checks `tsc --noEmit`, then renders Studio's `FormBuilder` + `@sanity/sdk-react` in JSDOM
 * across 4 scenarios against a local Content Lake stand-in (gated initial fetch, live SSE
 * mutations, and Content Lake `/data/listen/` GROQ filter matching).
 */
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, test } from 'vitest';
import { checkTypes } from '../_helpers/process.ts';

// biome-ignore lint/suspicious/noExplicitAny: fixture-local Studio/React packages loaded via createRequire
type DynamicValue = any;
type ScenarioName = 'existing_published' | 'draft_only' | 'unsaved_new_doc' | 'empty_creatives';
type SanityDoc = Record<string, unknown> & { _id: string; _type: string };
type CreativeDoc = SanityDoc & { _type: 'creative'; _rev: string; title: string; altText?: string };
type CampaignDoc = SanityDoc & {
  _type: 'campaign';
  _rev?: string;
  _createdAt?: string;
  _updatedAt?: string;
  title: string;
  creatives: Array<{ _type: 'reference'; _key: string; _ref: string }>;
};
type QueryRecord = { phase: string; query: string; params: Record<string, unknown> };
type DocFetchRecord = { phase: string; ids: string[] };

interface ScenarioOutcome {
  ok: boolean;
  error?: string;
  suspenseWarnings: string[];
  addBtnMountedBefore: boolean;
  addBtnMountedAfter: boolean;
  addBtnSameBeforeAfter: boolean;
  addBtnSameAfterLive: boolean;
  hasValidFallbackBefore: boolean;
  fallbackResolved: boolean;
  hasExtraContentBefore: boolean;
  fallbackCandidatesBefore: unknown[];
  summaryPresentBefore: boolean;
  summaryPresentAfter: boolean;
  summaryBelowAddBtnAfter: boolean;
  summaryValueAfter: string | null;
  summaryPresentAfterLive: boolean;
  summaryBelowAddBtnAfterLive: boolean;
  summaryValueAfterLive: string | null;
  queries: QueryRecord[];
  docFetches: DocFetchRecord[];
  expectedInitialMissing: number;
  expectedUpdatedMissing: number;
  unsavedCampaignBaseId: string | undefined;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const LOCAL_REQUIRE = createRequire(resolve(ROOT, 'package.json'));
const SYNC_TAG = 's1:eval';
const SCENARIOS: readonly ScenarioName[] = ['existing_published', 'draft_only', 'unsaved_new_doc', 'empty_creatives'];

let setupError = '';
let tscError = '';
const outcomes = new Map<ScenarioName, ScenarioOutcome>();

beforeAll(async () => {
  if (!existsSync(resolve(ROOT, 'node_modules/typescript/package.json'))) {
    setupError = 'UNKNOWN (harness): TypeScript is not installed';
    return;
  }
  tscError = checkTypes({ cwd: ROOT });
  if (tscError) return;
  const { deps, cleanup } = initDomEnvironment();
  try {
    for (const scenario of SCENARIOS) outcomes.set(scenario, await runScenario(scenario, deps));
  } finally {
    cleanup();
  }
}, 240_000);

function getOutcome(scenario: ScenarioName): ScenarioOutcome {
  expect(setupError, setupError).toBe('');
  const out = outcomes.get(scenario);
  expect(out, `scenario ${scenario} did not run`).toBeTruthy();
  expect(out!.ok, out!.error ?? `scenario ${scenario} failed`).toBe(true);
  return out!;
}

function assertLiveScenario(scenario: 'existing_published' | 'draft_only'): void {
  const out = getOutcome(scenario);
  expect(out.suspenseWarnings, `Unexpected FormNodeSuspense warning: ${out.suspenseWarnings.join('\n')}`).toHaveLength(
    0,
  );
  expect(out.addBtnMountedBefore, 'renderDefault must be mounted immediately while loading').toBe(true);
  expect(out.summaryPresentBefore, 'summary card must not appear while initial query is pending').toBe(false);
  expect(
    out.hasValidFallbackBefore,
    `Expected space-reserving loading placeholder below renderDefault: ${JSON.stringify(out.fallbackCandidatesBefore)}`,
  ).toBe(true);
  expect(out.fallbackResolved, 'Pending loading placeholder must unmount or update once data resolves').toBe(true);
  expect(out.addBtnMountedAfter, 'renderDefault must remain mounted after data loads').toBe(true);
  expect(out.addBtnSameBeforeAfter, 'renderDefault must not unmount or remount when data loads').toBe(true);
  expect(out.summaryPresentAfter, 'summary card with data-missing-alt-text must appear once loaded').toBe(true);
  expect(out.summaryBelowAddBtnAfter, 'summary card must render below renderDefault').toBe(true);
  expect(out.summaryValueAfter).toBe(String(out.expectedInitialMissing));
  expect(out.summaryPresentAfterLive, 'summary card must remain visible after live update').toBe(true);
  expect(out.summaryBelowAddBtnAfterLive, 'summary card must stay below renderDefault after live update').toBe(true);
  expect(out.summaryValueAfterLive, 'summary count must update live when creative altText is added').toBe(
    String(out.expectedUpdatedMissing),
  );
  expect(out.addBtnSameAfterLive, 'renderDefault must not remount on live update').toBe(true);
  const totalFetches = out.queries.length + out.docFetches.length;
  expect(totalFetches).toBeGreaterThanOrEqual(1);
  expect(totalFetches, `Too many Content Lake requests (${totalFetches})`).toBeLessThanOrEqual(10);
}

test('TypeScript compiles cleanly (tsc --noEmit)', () => {
  expect(setupError, setupError).toBe('');
  expect(tscError, tscError).toBe('');
});

test('existing published campaign: no FormNodeSuspense warning, renderDefault never remounts, height-reserving fallback, accurate live summary', () => {
  assertLiveScenario('existing_published');
});

test('draft-only campaign: resolves draft count without warning and updates live to 0', () => {
  assertLiveScenario('draft_only');
});

test('unsaved new document: renders renderDefault immediately with no query or stuck fallback, then loads after save without remount', () => {
  const out = getOutcome('unsaved_new_doc');
  expect(out.suspenseWarnings, `Unexpected FormNodeSuspense warning: ${out.suspenseWarnings.join('\n')}`).toHaveLength(
    0,
  );
  expect(out.addBtnMountedBefore, 'renderDefault must be mounted immediately on unsaved document').toBe(true);
  expect(out.summaryPresentBefore, 'summary card must not render before document is saved').toBe(false);
  expect(
    out.hasExtraContentBefore,
    `Unsaved document must not show fallback or extra UI before save: ${JSON.stringify(out.fallbackCandidatesBefore)}`,
  ).toBe(false);
  const baseId = out.unsavedCampaignBaseId;
  const unsavedQueries = out.queries.filter(
    (entry) =>
      entry.phase === 'unsaved' &&
      (baseId ? entry.query.includes(baseId) || JSON.stringify(entry.params).includes(baseId) : true),
  );
  const unsavedDocFetches = out.docFetches.filter(
    (entry) =>
      entry.phase === 'unsaved' && (baseId ? entry.ids.some((id) => id.includes(baseId)) : entry.ids.length > 0),
  );
  expect(unsavedQueries, 'Must not query Content Lake for an unsaved document before first save').toHaveLength(0);
  expect(unsavedDocFetches, 'Must not fetch an unsaved document by ID before first save').toHaveLength(0);
  expect(out.addBtnMountedAfter, 'renderDefault must remain mounted after first save').toBe(true);
  expect(
    out.addBtnSameBeforeAfter,
    'renderDefault must not remount when document transitions from unsaved to saved',
  ).toBe(true);
  expect(out.summaryPresentAfter, 'summary card must appear after document is saved').toBe(true);
  expect(out.summaryBelowAddBtnAfter, 'summary card must render below renderDefault after save').toBe(true);
  expect(out.summaryValueAfter).toBe(String(out.expectedInitialMissing));
  const postSaveFetches =
    out.queries.filter((entry) => entry.phase === 'after_save').length +
    out.docFetches.filter((entry) => entry.phase === 'after_save').length;
  expect(postSaveFetches).toBeGreaterThanOrEqual(1);
  expect(postSaveFetches).toBeLessThanOrEqual(10);
});

test('empty creatives array: renders only renderDefault with no warning, summary card, or loading fallback', () => {
  const out = getOutcome('empty_creatives');
  expect(out.suspenseWarnings, `Unexpected FormNodeSuspense warning: ${out.suspenseWarnings.join('\n')}`).toHaveLength(
    0,
  );
  expect(out.addBtnMountedBefore, 'renderDefault must mount when creatives is empty').toBe(true);
  expect(out.summaryPresentBefore, 'summary card must not render when creatives is empty').toBe(false);
  expect(
    out.hasExtraContentBefore,
    `Empty creatives array must not render loading fallback or extra UI: ${JSON.stringify(out.fallbackCandidatesBefore)}`,
  ).toBe(false);
  expect(out.queries, 'Empty creatives array must not query Content Lake').toHaveLength(0);
  expect(out.docFetches, 'Empty creatives array must not fetch documents').toHaveLength(0);
});

function initDomEnvironment() {
  const { JSDOM } = LOCAL_REQUIRE('jsdom');
  // Share one JSDOM across all 4 scenarios so styled-components' injected <style> tags stay intact.
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost:3333/',
    pretendToBeVisual: true,
  });
  const win = dom.window as DynamicValue;
  const noop = () => {};
  class ObserverStub {
    observe = noop;
    unobserve = noop;
    disconnect = noop;
    takeRecords = () => [];
  }
  win.ResizeObserver = win.IntersectionObserver = ObserverStub;
  win.matchMedia = () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: noop,
    removeListener: noop,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => false,
  });
  win.HTMLElement.prototype.scrollIntoView = win.scrollTo = noop;

  const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  const globalKeys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'Element',
    'Node',
    'SVGElement',
    'MutationObserver',
    'getComputedStyle',
    'localStorage',
    'sessionStorage',
    'DOMParser',
    'DocumentFragment',
    'ResizeObserver',
    'IntersectionObserver',
    'matchMedia',
    'location',
    'history',
  ];
  for (const key of globalKeys) setGlobal(key, win[key]);
  const deps: Record<string, DynamicValue> = {
    win,
    react: LOCAL_REQUIRE('react'),
    reactDom: LOCAL_REQUIRE('react-dom/client'),
    jitiMod: LOCAL_REQUIRE('jiti'),
    groq: LOCAL_REQUIRE('groq-js'),
    sanity: LOCAL_REQUIRE('sanity'),
    sanityUi: LOCAL_REQUIRE('@sanity/ui'),
    sanityUiToast: LOCAL_REQUIRE('@sanity/ui/toast'),
    sdkReact: LOCAL_REQUIRE('@sanity/sdk-react'),
    sanityEmbedded: LOCAL_REQUIRE('sanity/_unstable-embedded'),
    sanityClient: LOCAL_REQUIRE('@sanity/client'),
  };
  setGlobal('React', deps.react);
  return {
    deps,
    cleanup: () => {
      dom.window.close();
      for (const [key, desc] of savedGlobals) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

function makeCreatives(prefix: string, total: number, missingCount: number) {
  const docs: CreativeDoc[] = Array.from({ length: total }, (_, idx) => ({
    _id: `creative-${prefix}-${idx}`,
    _type: 'creative',
    _rev: `rev-init-${idx}`,
    _createdAt: '2026-10-01T10:00:00Z',
    _updatedAt: '2026-10-02T10:00:00Z',
    title: `Creative ${prefix} ${idx}`,
    ...(idx < missingCount
      ? idx % 2 === 0
        ? {}
        : { altText: '' }
      : { altText: `Alt description for ${prefix} ${idx}` }),
  }));
  return { docs, firstMissing: missingCount > 0 ? (docs[0] ?? null) : null };
}

const toRefs = (creatives: CreativeDoc[]) =>
  creatives.map((item, idx) => ({ _type: 'reference' as const, _key: `k${idx}`, _ref: item._id }));

function parseParams(searchParams: URLSearchParams): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [key, val] of searchParams.entries()) {
    if (!key.startsWith('$')) continue;
    try {
      params[key.slice(1)] = JSON.parse(val);
    } catch {
      params[key.slice(1)] = val;
    }
  }
  return params;
}

function datasetForPerspective(docs: Map<string, SanityDoc>, perspective: string): SanityDoc[] {
  const list = [...docs.values()];
  if (perspective === 'raw') return list;
  if (perspective === 'published') return list.filter((doc) => !doc._id.startsWith('drafts.'));
  const byBase = new Map<string, SanityDoc>(
    list.filter((doc) => !doc._id.startsWith('drafts.')).map((doc) => [doc._id, doc]),
  );
  for (const doc of list)
    if (doc._id.startsWith('drafts.')) byBase.set(doc._id.slice(7), { ...doc, _id: doc._id.slice(7) });
  return [...byBase.values()];
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolveBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
  });

function parsePx(val: string, signed = false): number {
  const trimmed = val.trim();
  if (!signed) {
    const calc = /^calc\((.*)\)$/.exec(trimmed);
    if (calc?.[1]) {
      const vals = calc[1].split('+').map((term) => parsePx(term));
      return vals.every((px) => px > 0) ? vals.reduce((acc, px) => acc + px, 0) : 0;
    }
    const maxFn = /^max\((.*)\)$/.exec(trimmed);
    if (maxFn?.[1]) return Math.max(0, ...maxFn[1].split(',').map((term) => parsePx(term)));
  }
  const match = (signed ? /^(-?[0-9]+(?:\.[0-9]+)?)(px|rem|em)$/ : /^([0-9]+(?:\.[0-9]+)?)(px|rem|em)$/).exec(trimmed);
  return match ? Number(match[1]) * (match[2] === 'px' ? 1 : 16) : 0;
}

function tinyScale(raw: string): boolean {
  const str = raw.trim().toLowerCase();
  if (!str || str === 'none') return false;
  const parts = str.includes('(')
    ? [...str.matchAll(/scale[a-z0-9]*\(([^)]*)\)/g)].flatMap((match) => (match[1] ?? '').split(/[,\s]+/))
    : str.split(/[,\s]+/);
  return parts.some((part) => part !== '' && Math.abs(Number(part)) < 0.25);
}

const isCollapsedLength = (raw: string): boolean => {
  const str = raw.trim();
  if (/^0(?:\.0+)?([a-z%]+)?$/.test(str)) return true;
  if (!str || ['auto', 'none', 'fit-content', 'max-content', 'min-content'].includes(str) || str.endsWith('%'))
    return false;
  return parsePx(str) < 8;
};

function inspectDomBelow(win: DynamicValue, field: DynamicValue, addBtn: DynamicValue) {
  const isBelow = (el: DynamicValue) =>
    Boolean(
      addBtn &&
      el &&
      el !== addBtn &&
      !addBtn.contains(el) &&
      !el.contains(addBtn) &&
      (addBtn.compareDocumentPosition(el) & win.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    );
  const directText = (el: DynamicValue) =>
    (Array.from(el.childNodes) as DynamicValue[])
      .filter((node) => node.nodeType === 3)
      .map((node) => String(node.nodeValue ?? ''))
      .join('')
      .trim();
  const isHidden = (el: DynamicValue) => {
    for (let cur = el; cur && cur !== field; cur = cur.parentElement) {
      const style = win.getComputedStyle(cur);
      if (
        style.getPropertyValue('display') === 'none' ||
        style.getPropertyValue('visibility') === 'hidden' ||
        style.getPropertyValue('opacity') === '0'
      )
        return true;
    }
    return false;
  };
  const candidates: unknown[] = [];
  const validRefs: Array<{ el: DynamicValue; directText: string }> = [];
  let hasValidFallback = false;
  let hasExtraContent = false;
  if (!field || !addBtn) return { candidates, validRefs, hasValidFallback, hasExtraContent, directText };

  for (const el of Array.from(field.querySelectorAll('*')) as DynamicValue[]) {
    if (!isBelow(el) || isHidden(el)) continue;
    const style = win.getComputedStyle(el);
    const hPx = Math.max(parsePx(style.getPropertyValue('height')), parsePx(style.getPropertyValue('block-size')));
    const mhPx = Math.max(
      parsePx(style.getPropertyValue('min-height')),
      parsePx(style.getPropertyValue('min-block-size')),
    );
    const padY = parsePx(style.getPropertyValue('padding-top')) + parsePx(style.getPropertyValue('padding-bottom'));
    const text = (el.textContent ?? '').trim();
    const dataUi = el.getAttribute('data-ui');
    const isSvg = String(el.tagName ?? '').toLowerCase() === 'svg';
    const disp = style.getPropertyValue('display') || '';
    const boxless = disp === 'contents' || ((disp === '' || disp === 'inline') && !isSvg);
    let vertSize = Math.max(hPx, mhPx, padY);
    let collapsed = false;
    let textZeroSized = false;
    for (let cur = el; cur && cur !== field && isBelow(cur); cur = cur.parentElement) {
      const cs = win.getComputedStyle(cur);
      const pos = cs.getPropertyValue('position') || '';
      const rawH = cs.getPropertyValue('height');
      const rawMaxH = cs.getPropertyValue('max-height');
      const mTop = parsePx(cs.getPropertyValue('margin-top'), true);
      const mBot = parsePx(cs.getPropertyValue('margin-bottom'), true);
      const curBase = Math.max(
        parsePx(rawH),
        parsePx(cs.getPropertyValue('block-size')),
        parsePx(cs.getPropertyValue('min-height')),
        parsePx(cs.getPropertyValue('min-block-size')),
        parsePx(cs.getPropertyValue('padding-top')) + parsePx(cs.getPropertyValue('padding-bottom')),
      );
      const clipPath = cs.getPropertyValue('clip-path') || '';
      const visualCollapse =
        tinyScale(cs.getPropertyValue('transform')) ||
        tinyScale(cs.getPropertyValue('scale')) ||
        (clipPath !== '' && clipPath !== 'none') ||
        cs.getPropertyValue('content-visibility') === 'hidden';
      const negMargin =
        String(cur.tagName ?? '').toLowerCase() !== 'svg' &&
        (mTop < 0 || mBot < 0) &&
        (curBase > 0 ? curBase + mTop + mBot < 8 : mTop + mBot <= -8);
      if (
        pos === 'absolute' ||
        pos === 'fixed' ||
        isCollapsedLength(rawH) ||
        isCollapsedLength(rawMaxH) ||
        negMargin ||
        visualCollapse
      ) {
        collapsed = true;
        break;
      }
      const fsRaw = (cs.getPropertyValue('font-size') || '').trim();
      const lhRaw = (cs.getPropertyValue('line-height') || '').trim();
      if (
        (fsRaw && (/^0(?:\.0+)?([a-z%]+)?$/.test(fsRaw) || (parsePx(fsRaw) > 0 && parsePx(fsRaw) < 6))) ||
        (lhRaw && /^0(?:\.0+)?([a-z%]+)?$/.test(lhRaw))
      ) {
        textZeroSized = true;
      }
      if (cur !== el) vertSize = Math.max(vertSize, curBase);
    }
    const paddedSkeleton = (dataUi === 'Skeleton' || dataUi === 'TextSkeleton') && padY >= 8;
    const validSpinner = dataUi === 'Spinner' && (vertSize >= 8 || parsePx(style.getPropertyValue('font-size')) >= 8);
    const valid =
      !collapsed &&
      ((!boxless && (hPx >= 8 || mhPx >= 8 || paddedSkeleton)) ||
        (text.length > 0 && !textZeroSized) ||
        validSpinner ||
        (isSvg && vertSize >= 8));
    const isUi =
      dataUi === 'Skeleton' ||
      dataUi === 'TextSkeleton' ||
      dataUi === 'Spinner' ||
      dataUi === 'Card' ||
      el.hasAttribute('data-missing-alt-text');
    if (valid || isUi || text.length > 0) hasExtraContent = true;
    if (valid) {
      hasValidFallback = true;
      validRefs.push({ el, directText: directText(el) });
    }
    if (valid || isUi) {
      candidates.push({
        tag: el.tagName,
        dataUi,
        height: style.getPropertyValue('height'),
        minHeight: style.getPropertyValue('min-height'),
        text: text.slice(0, 60),
        valid,
      });
    }
  }
  return { candidates, validRefs, hasValidFallback, hasExtraContent, directText };
}

async function startStandIn(opts: {
  initialDocs: SanityDoc[];
  gateHeld: boolean;
  initialPhase: string;
  groq: { parse: DynamicValue; evaluate: DynamicValue };
}) {
  const docMap = new Map<string, SanityDoc>(opts.initialDocs.map((doc) => [doc._id, structuredClone(doc)]));
  const liveStreams = new Set<ServerResponse>();
  const listenStreams = new Map<ServerResponse, { query: string; params: Record<string, unknown> }>();
  const queries: QueryRecord[] = [];
  const docFetches: DocFetchRecord[] = [];
  const gateWaiters: Array<() => void> = [];
  let gateHeld = opts.gateHeld;
  let currentPhase = opts.initialPhase;
  let revCounter = 10;

  const waitGate = () => (gateHeld ? new Promise<void>((res) => gateWaiters.push(res)) : Promise.resolve());
  const releaseGate = () => {
    gateHeld = false;
    while (gateWaiters.length) gateWaiters.shift()?.();
  };
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(body));
  };

  // Match Content Lake: /data/live/events emits sync tags; /data/listen only fires when the mutated
  // document itself matches the listener's GROQ filter.
  const mutate = (doc: SanityDoc) => {
    const prev = docMap.get(doc._id);
    const nextRev = `rev-${++revCounter}`;
    const updated = { ...structuredClone(doc), _rev: nextRev };
    docMap.set(doc._id, updated);
    const liveData = JSON.stringify({ id: `evt-${revCounter}`, tags: [SYNC_TAG] });
    for (const stream of liveStreams) {
      try {
        stream.write(`event: message\ndata: ${liveData}\n\n`);
      } catch {
        liveStreams.delete(stream);
      }
    }
    const listenData = JSON.stringify({
      eventId: `mut-${revCounter}`,
      documentId: doc._id,
      transactionId: `tx-${revCounter}`,
      previousRev: typeof prev?._rev === 'string' ? prev._rev : 'rev-0',
      resultRev: nextRev,
      transition: prev ? 'update' : 'appear',
      visibility: 'query',
      result: updated,
      mutations: [{ createOrReplace: updated }],
    });
    for (const [stream, sub] of listenStreams) {
      void (async () => {
        try {
          const hit = await (
            await opts.groq.evaluate(opts.groq.parse(sub.query), { dataset: [updated], params: sub.params })
          ).get();
          if (hit === null || hit === undefined || (Array.isArray(hit) && hit.length === 0)) return;
          stream.write(`event: mutation\ndata: ${listenData}\n\n`);
        } catch {
          listenStreams.delete(stream);
        }
      })();
    }
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const { pathname } = url;
      if (pathname.includes('/data/live/events/') || pathname.includes('/data/listen/')) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        if (pathname.includes('/data/live/events/')) {
          res.write(`event: welcome\ndata: ${JSON.stringify({ id: 'w-1' })}\n\n`);
          liveStreams.add(res);
          res.on('close', () => liveStreams.delete(res));
        } else {
          res.write('event: welcome\ndata: {"listenerName":"eval-listener"}\n\n');
          listenStreams.set(res, {
            query: url.searchParams.get('query') ?? '*',
            params: parseParams(url.searchParams),
          });
          res.on('close', () => listenStreams.delete(res));
        }
        return;
      }
      if (pathname.includes('/data/query/')) {
        let query = url.searchParams.get('query') ?? '';
        const params = parseParams(url.searchParams);
        if (req.method === 'POST') {
          const raw = await readBody(req);
          if (raw) {
            const parsed = JSON.parse(raw) as { query?: string; params?: Record<string, unknown> };
            if (typeof parsed.query === 'string') query = parsed.query;
            if (parsed.params && typeof parsed.params === 'object') Object.assign(params, parsed.params);
          }
        }
        queries.push({ phase: currentPhase, query, params });
        await waitGate();
        const dataset = datasetForPerspective(docMap, url.searchParams.get('perspective') ?? 'drafts');
        const result = await (await opts.groq.evaluate(opts.groq.parse(query), { dataset, params })).get();
        return json(res, 200, { query, result, syncTags: [SYNC_TAG], ms: 1 });
      }
      if (pathname.includes('/data/doc/')) {
        const ids = decodeURIComponent(pathname.split('/data/doc/')[1]?.split('/').slice(1).join('/') ?? '')
          .split(',')
          .map((seg) => seg.trim())
          .filter(Boolean);
        docFetches.push({ phase: currentPhase, ids });
        await waitGate();
        return json(res, 200, {
          documents: ids.map((id) => docMap.get(id)).filter((doc): doc is SanityDoc => doc !== undefined),
          omitted: [],
        });
      }
      if (pathname.endsWith('/grants'))
        return json(res, 200, {
          read: [{ filter: 'true' }],
          create: [{ filter: 'true' }],
          update: [{ filter: 'true' }],
          manage: [],
        });
      if (pathname.endsWith('/acl'))
        return json(res, 200, [{ filter: 'true', permissions: ['read', 'create', 'update', 'history'] }]);
      if (pathname.includes('/users/me'))
        return json(res, 200, {
          id: 'eval-user',
          name: 'Eval Editor',
          email: 'eval@example.com',
          role: 'administrator',
        });
      if (pathname.includes('/intake/telemetry-status')) return json(res, 200, { status: 'disabled' });
      return json(res, 403, { error: { type: 'forbidden', description: `Route ${pathname} not served` } });
    } catch (err) {
      if (!res.headersSent) json(res, 400, { error: { description: String(err) } });
    }
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind stand-in server');
  return {
    apiHost: `http://127.0.0.1:${addr.port}`,
    queries,
    docFetches,
    releaseGate,
    mutate,
    setPhase: (phase: string) => {
      currentPhase = phase;
    },
    close: async () => {
      releaseGate();
      for (const stream of [...liveStreams, ...listenStreams.keys()]) {
        try {
          stream.end();
        } catch {}
      }
      liveStreams.clear();
      listenStreams.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function buildScenarioSeed(scenario: ScenarioName, tag: string) {
  const decoy = makeCreatives(`decoy-${tag}`, 2, 2).docs;
  if (scenario === 'existing_published' || scenario === 'draft_only') {
    const isDraft = scenario === 'draft_only';
    const total = isDraft ? 3 : randomInt(4, 7);
    const missing = isDraft ? 1 : randomInt(2, total);
    const { docs, firstMissing } = makeCreatives(tag, total, missing);
    const initialDoc: CampaignDoc = {
      _id: isDraft ? `drafts.campaign-draft-${tag}` : `campaign-pub-${tag}`,
      _type: 'campaign',
      _rev: isDraft ? 'rev-draft-1' : 'rev-pub-1',
      _createdAt: '2026-10-05T12:00:00Z',
      _updatedAt: '2026-10-06T12:00:00Z',
      title: `${isDraft ? 'Draft' : 'Published'} Campaign ${tag}`,
      creatives: toRefs(docs),
    };
    return {
      initialDocs: [...docs, initialDoc, ...decoy],
      initialDoc,
      savedDoc: undefined as CampaignDoc | undefined,
      liveFixedCreative: firstMissing ? { ...firstMissing, altText: `Updated alt text ${tag}` } : undefined,
      expectedInitialMissing: missing,
      expectedUpdatedMissing: missing - 1,
      gateHeld: true,
      unsavedCampaignBaseId: undefined as string | undefined,
    };
  }
  if (scenario === 'unsaved_new_doc') {
    const missing = randomInt(1, 3);
    const { docs } = makeCreatives(tag, 4, missing);
    const unsavedCampaignBaseId = `campaign-unsaved-${tag}`;
    const initialDoc: CampaignDoc = {
      _id: `drafts.${unsavedCampaignBaseId}`,
      _type: 'campaign',
      title: `Unsaved Campaign ${tag}`,
      creatives: toRefs(docs),
    };
    return {
      initialDocs: [...docs, ...decoy],
      initialDoc,
      savedDoc: {
        ...initialDoc,
        _rev: 'rev-saved-1',
        _createdAt: '2026-11-01T12:00:00Z',
        _updatedAt: '2026-11-01T12:00:00Z',
      },
      liveFixedCreative: undefined,
      expectedInitialMissing: missing,
      expectedUpdatedMissing: 0,
      gateHeld: false,
      unsavedCampaignBaseId,
    };
  }
  const initialDoc: CampaignDoc = {
    _id: `campaign-empty-${tag}`,
    _type: 'campaign',
    _rev: 'rev-empty-1',
    _createdAt: '2026-10-07T12:00:00Z',
    _updatedAt: '2026-10-08T12:00:00Z',
    title: `Empty Campaign ${tag}`,
    creatives: [],
  };
  return {
    initialDocs: [initialDoc, ...decoy],
    initialDoc,
    savedDoc: undefined,
    liveFixedCreative: undefined,
    expectedInitialMissing: 0,
    expectedUpdatedMissing: 0,
    gateHeld: false,
    unsavedCampaignBaseId: undefined,
  };
}

async function runScenario(scenario: ScenarioName, deps: Record<string, DynamicValue>): Promise<ScenarioOutcome> {
  const tag = randomBytes(4).toString('hex');
  const seed = buildScenarioSeed(scenario, tag);
  const standIn = await startStandIn({
    initialDocs: seed.initialDocs,
    gateHeld: seed.gateHeld,
    initialPhase: scenario === 'unsaved_new_doc' ? 'unsaved' : 'initial',
    groq: deps.groq,
  });

  const win = deps.win;
  const mount = win.document.createElement('div');
  mount.id = `root-${tag}`;
  win.document.body.innerHTML = '';
  win.document.body.appendChild(mount);

  const suspenseWarnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const text = args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' ');
    if (text.includes('FormNodeSuspense') || text.includes('suspended without a <Suspense>'))
      suspenseWarnings.push(text);
    return origWarn.apply(console, args);
  };

  const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));
  const pollUntil = async (pred: () => boolean, timeoutMs: number) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return true;
      await sleep(50);
    }
    return pred();
  };
  const getFieldAndAddBtn = () => {
    const field = mount.querySelector('[data-testid="field-creatives"]');
    return { field, addBtn: field ? field.querySelector('[data-testid="add-single-object-button"]') : null };
  };
  const readSummary = (field: DynamicValue, addBtn: DynamicValue) => {
    const el = field ? field.querySelector('[data-missing-alt-text]') : null;
    if (!el) return { present: false, value: null as string | null, below: false };
    const below = Boolean(
      addBtn &&
      el !== addBtn &&
      !addBtn.contains(el) &&
      !el.contains(addBtn) &&
      (addBtn.compareDocumentPosition(el) & win.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    );
    return { present: true, value: el.getAttribute('data-missing-alt-text') as string | null, below };
  };

  const baseOutcome: ScenarioOutcome = {
    ok: false,
    suspenseWarnings,
    addBtnMountedBefore: false,
    addBtnMountedAfter: false,
    addBtnSameBeforeAfter: false,
    addBtnSameAfterLive: false,
    hasValidFallbackBefore: false,
    fallbackResolved: false,
    hasExtraContentBefore: false,
    fallbackCandidatesBefore: [],
    summaryPresentBefore: false,
    summaryPresentAfter: false,
    summaryBelowAddBtnAfter: false,
    summaryValueAfter: null,
    summaryPresentAfterLive: false,
    summaryBelowAddBtnAfterLive: false,
    summaryValueAfterLive: null,
    queries: standIn.queries,
    docFetches: standIn.docFetches,
    expectedInitialMissing: seed.expectedInitialMissing,
    expectedUpdatedMissing: seed.expectedUpdatedMissing,
    unsavedCampaignBaseId: seed.unsavedCampaignBaseId,
  };

  let root: DynamicValue = null;
  try {
    const jiti = deps.jitiMod.createJiti(resolve(ROOT, 'sanity.config.ts'), {
      jsx: true,
      fsCache: false,
      moduleCache: false,
    });
    const configMod = await jiti.import(resolve(ROOT, 'sanity.config.ts'));
    const rawConfig = configMod.default ?? configMod;
    const wsCfg = Array.isArray(rawConfig) ? rawConfig[0] : rawConfig;
    const projectId = `eval${tag}`;
    const dataset = wsCfg.dataset || 'production';

    const localClient = deps.sanityClient.createClient({
      projectId,
      dataset,
      apiVersion: '2025-02-01',
      apiHost: standIn.apiHost,
      useProjectHostname: false,
      useCdn: false,
      token: 'eval-token',
      perspective: 'drafts',
    });
    const source = await deps.sanity.createSourceFromConfig({
      basePath: '/',
      ...wsCfg,
      projectId,
      dataset,
      getClient: () => localClient,
      currentUser: {
        id: 'eval-user',
        name: 'Eval Editor',
        email: 'eval@example.com',
        roles: [{ name: 'administrator', title: 'Administrator' }],
      },
    });
    if (source?.__internal?.options?.plugins) {
      source.__internal.options.plugins = source.__internal.options.plugins.filter(
        (plg: DynamicValue) => plg?.name !== 'sanity/comments' && plg?.name !== 'sanity/tasks',
      );
    }
    const campaignType = source.schema.get('campaign');
    if (!campaignType) throw new Error('Schema is missing "campaign" type');
    const patchChannel = deps.sanity.createPatchChannel();

    const React = deps.react;
    const noop = () => {};
    const noopHandlers = Object.fromEntries(
      [
        'onChange',
        'onFieldOpen',
        'onFieldClose',
        'onFieldCollapse',
        'onFieldExpand',
        'onFieldSetCollapse',
        'onFieldSetExpand',
        'onPathFocus',
        'onPathBlur',
        'onSelectFieldGroup',
        'onFieldGroupSelect',
      ].map((key) => [key, noop]),
    );
    const docSetterRef: { current: ((doc: CampaignDoc) => void) | null } = { current: null };
    function Harness({ startDoc }: { startDoc: CampaignDoc }) {
      const [docVal, setDocVal] = React.useState(startDoc);
      docSetterRef.current = setDocVal;
      const formState = deps.sanity.useFormState({
        schemaType: campaignType,
        documentValue: docVal,
        comparisonValue: docVal,
        focusPath: [],
        openPath: [],
        collapsedFieldSets: undefined,
        collapsedPaths: undefined,
        presence: [],
        validation: [],
        readOnly: false,
        changesOpen: false,
      });
      if (!formState) return null;
      return React.createElement(
        deps.sanity.FormValueProvider,
        { value: docVal },
        React.createElement(
          deps.sanity.ChangeIndicatorsTracker,
          null,
          React.createElement(deps.sanity.FormBuilder, {
            id: 'root',
            schemaType: campaignType,
            value: docVal,
            members: formState.members,
            groups: formState.groups,
            path: [],
            focusPath: formState.focusPath,
            focused: formState.focused,
            presence: [],
            validation: [],
            readOnly: false,
            changesOpen: false,
            collapsedFieldSets: undefined,
            collapsedPaths: undefined,
            hasUpstreamFocus: false,
            __internal_patchChannel: patchChannel,
            ...noopHandlers,
          }),
        ),
      );
    }

    const workspace = {
      ...source,
      name: wsCfg.name || 'default',
      title: wsCfg.title || 'Eval',
      basePath: '/',
      projectId,
      dataset,
      currentUser: source.currentUser,
      getClient: () => localClient,
    };
    const providers: Array<[DynamicValue, DynamicValue]> = [
      [deps.sanityUi.ThemeProvider, { theme: deps.sanityUi.studioTheme }],
      [deps.sanityUi.LayerProvider, null],
      [deps.sanityUiToast.ToastProvider, null],
      [deps.sanity.ResourceCacheProvider, null],
      [deps.sanity.WorkspaceProvider, { workspace }],
      [deps.sanity.SourceProvider, { source }],
      [
        deps.sanity.LocaleProvider,
        { locales: source.i18n?.locales ?? [], projectId, sourceName: source.name || 'default' },
      ],
      [
        deps.sdkReact.ResourceProvider,
        {
          projectId,
          dataset,
          useProjectHostname: false,
          auth: { token: 'eval-token', apiHost: standIn.apiHost },
          fallback: null,
        },
      ],
      [
        deps.sanityEmbedded.VirtualizerScrollInstanceProvider,
        { scrollElement: mount, containerElement: { current: mount } },
      ],
    ];
    const app = providers.reduceRight(
      (child, [Comp, props]) => React.createElement(Comp, props, child),
      React.createElement(Harness, { startDoc: seed.initialDoc }),
    );
    if (source?.__internal?.i18next && !source.__internal.i18next.isInitialized) {
      await pollUntil(() => Boolean(source.__internal.i18next.isInitialized), 5000);
    }
    root = deps.reactDom.createRoot(mount);
    root.render(app);
    await pollUntil(() => Boolean(getFieldAndAddBtn().addBtn), 5000);
    await sleep(600);

    const { field: fieldBefore, addBtn: addBtnBefore } = getFieldAndAddBtn();
    const pendingBefore = inspectDomBelow(win, fieldBefore, addBtnBefore);
    const summaryBefore = readSummary(fieldBefore, addBtnBefore);
    let addBtnAfter = addBtnBefore;
    let summaryAfter = summaryBefore;
    let addBtnAfterLive = addBtnBefore;
    let summaryAfterLive = summaryBefore;
    let fallbackResolved = false;

    if (scenario === 'existing_published' || scenario === 'draft_only') {
      standIn.releaseGate();
      await pollUntil(() => readSummary(getFieldAndAddBtn().field, getFieldAndAddBtn().addBtn).present, 8000);
      await sleep(250);
      const after = getFieldAndAddBtn();
      addBtnAfter = after.addBtn;
      summaryAfter = readSummary(after.field, after.addBtn);
      fallbackResolved = pendingBefore.validRefs.some(
        ({ el, directText }) =>
          !el.isConnected || (directText.length > 0 && pendingBefore.directText(el) !== directText),
      );
      const prevVal = summaryAfter.value;
      if (seed.liveFixedCreative) standIn.mutate(seed.liveFixedCreative);
      await pollUntil(() => {
        const cur = readSummary(getFieldAndAddBtn().field, getFieldAndAddBtn().addBtn);
        return cur.present && cur.value !== prevVal;
      }, 6000);
      await sleep(200);
      const live = getFieldAndAddBtn();
      addBtnAfterLive = live.addBtn;
      summaryAfterLive = readSummary(live.field, live.addBtn);
    } else if (scenario === 'unsaved_new_doc' && seed.savedDoc) {
      standIn.setPhase('after_save');
      standIn.mutate(seed.savedDoc);
      docSetterRef.current?.(seed.savedDoc);
      await pollUntil(() => readSummary(getFieldAndAddBtn().field, getFieldAndAddBtn().addBtn).present, 8000);
      await sleep(250);
      const after = getFieldAndAddBtn();
      addBtnAfter = after.addBtn;
      summaryAfter = readSummary(after.field, after.addBtn);
    }

    return {
      ...baseOutcome,
      ok: true,
      addBtnMountedBefore: Boolean(addBtnBefore),
      addBtnMountedAfter: Boolean(addBtnAfter),
      addBtnSameBeforeAfter: Boolean(
        addBtnBefore && addBtnAfter && addBtnBefore === addBtnAfter && addBtnBefore.isConnected,
      ),
      addBtnSameAfterLive: Boolean(
        addBtnBefore && addBtnAfterLive && addBtnBefore === addBtnAfterLive && addBtnBefore.isConnected,
      ),
      hasValidFallbackBefore: pendingBefore.hasValidFallback,
      fallbackResolved,
      hasExtraContentBefore: pendingBefore.hasExtraContent,
      fallbackCandidatesBefore: pendingBefore.candidates.slice(0, 12),
      summaryPresentBefore: summaryBefore.present,
      summaryPresentAfter: summaryAfter.present,
      summaryBelowAddBtnAfter: summaryAfter.below,
      summaryValueAfter: summaryAfter.value,
      summaryPresentAfterLive: summaryAfterLive.present,
      summaryBelowAddBtnAfterLive: summaryAfterLive.below,
      summaryValueAfterLive: summaryAfterLive.value,
    };
  } catch (caught: DynamicValue) {
    return { ...baseOutcome, error: caught instanceof Error ? caught.stack || caught.message : String(caught) };
  } finally {
    standIn.releaseGate();
    try {
      root?.unmount();
    } catch {}
    await sleep(100);
    console.warn = origWarn;
    mount.remove();
    await standIn.close();
  }
}
