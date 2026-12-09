/**
 * Offline grader for sanity-studio-listeners: custom Sanity Studio Review Queue tool.
 * Runs tsc --noEmit, then mounts the Studio tool in JSDOM against evals/_helpers/sanity-standin.ts
 * across 4 scenarios (scale, live, err_list, err_item). Runs offline under Docker verifier network isolation.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { evaluate as evaluateGroq, parse as parseGroq } from 'groq-js';
import { beforeAll, expect, test } from 'vitest';
import { checkTypes } from '../_helpers/process.ts';
import { startSanityStandIn, type SanityDoc } from '../_helpers/sanity-standin.ts';

type DynamicValue = any;
type Obj = Record<string, DynamicValue>;
type ScenarioName = 'scale' | 'live' | 'err_list' | 'err_item';
type RowView = { title: string; validationCount: string; canUpdate: string };
type ExpectedRow = { title: string; validationCount: number; canUpdate: boolean };

interface ScenarioReport {
  status: 'ok' | 'fail';
  reason?: string;
  outerBoundaryError: string;
  initialRows: Record<string, RowView>;
  afterMutationRows: Record<string, RowView>;
  alertObserved: boolean;
  afterMutationAlert: boolean;
  rootTextPreview: string;
  peakSse: number;
  totalSseOpened: number;
  sseTags: string[];
  queryCount: number;
  aclCount: number;
  err403Count: number;
  fixtures: ReturnType<typeof buildScenarioFixtures>;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'eval-offline-token';
const DIGITS_RE = /^\d+$/;
const CURRENT_USER = {
  id: 'u-eval-editor',
  name: 'Eval Editor',
  email: 'editor@example.com',
  roles: [{ name: 'editor', title: 'Editor' }],
};
const loadPkg = (specifier: string): Promise<DynamicValue> => import(specifier);

let tscError = '';
let harnessError = '';
const reports = new Map<ScenarioName, ScenarioReport>();

beforeAll(async () => {
  if (!existsSync(resolve(ROOT, 'node_modules/typescript/package.json'))) {
    harnessError = 'TypeScript is not installed: dependencies did not install';
    return;
  }
  tscError = checkTypes({ cwd: ROOT });
  const env = await prepareDomAndPackages();
  for (const scenario of ['scale', 'live', 'err_list', 'err_item'] as const) {
    reports.set(scenario, await runScenario(scenario, env));
  }
}, 240_000);

function requireOk(scenario: ScenarioName): ScenarioReport {
  expect(harnessError, `UNKNOWN (harness): ${harnessError}`).toBe('');
  const rep = reports.get(scenario);
  if (!rep) expect.fail(`UNKNOWN (grader): missing report for ${scenario}`);
  if (rep.status === 'fail') expect.fail(rep.reason ?? `scenario ${scenario} failed`);
  return rep;
}

test('TypeScript compiles cleanly with tsc --noEmit', () => {
  expect(harnessError, `UNKNOWN (harness): ${harnessError}`).toBe('');
  expect(tscError, `tsc --noEmit failed:\n${tscError}`).toBe('');
});

test('scale: renders all 20 in-review articles with draft-aware title, validation, and ACL permissions', () => {
  const rep = requireOk('scale');
  const { fixtures } = rep;
  expect(rep.outerBoundaryError, `uncaught render error: ${rep.outerBoundaryError}`).toBe('');
  expect(rep.alertObserved, `healthy queue must not render role="alert" (text="${rep.rootTextPreview}")`).toBe(false);
  expect(rep.queryCount, 'tool must query Sanity Content Lake').toBeGreaterThan(0);
  expect(rep.aclCount, 'tool must check Sanity ACL permissions').toBeGreaterThan(0);

  const renderedIds = Object.keys(rep.initialRows).sort();
  for (const id of renderedIds) {
    expect(id.startsWith('drafts.'), `data-article-id must be published ID, got ${id}`).toBe(false);
  }
  for (const distId of fixtures.distractorIds) {
    expect(rep.initialRows[distId], `non-in-review distractor ${distId} should not render`).toBeUndefined();
  }
  expect(renderedIds).toEqual(Object.keys(fixtures.expectedInitial).sort());

  expect(rep.initialRows[fixtures.draftOverrideId]?.title, 'draft title must override published title').toBe(
    fixtures.draftOverrideTitle,
  );
  expect(rep.initialRows[fixtures.draftOverrideId]?.validationCount).toBe('0');
  expect(rep.initialRows[fixtures.draftInvalidId]?.validationCount, 'invalid draft must show 1 issue').toBe('1');
  expect(rep.initialRows[fixtures.pubInvalidId]?.validationCount, 'invalid published title must show 1 issue').toBe(
    '1',
  );
  expect(rep.initialRows[fixtures.hiddenRuleId]?.validationCount, 'grade-time rule must show 1 issue').toBe('1');
  expect(rep.initialRows[fixtures.lockedId]?.canUpdate, 'locked article must be data-can-update="false"').toBe('false');

  for (const [id, want] of Object.entries(fixtures.expectedInitial)) {
    const got = rep.initialRows[id];
    expect(got, `missing row for ${id}`).toBeDefined();
    if (!got) continue;
    expect(got.validationCount, `validation count mismatch for ${id}`).toBe(String(want.validationCount));
    expect(got.canUpdate, `update permission mismatch for ${id}`).toBe(String(want.canUpdate));
    if (want.title) expect(got.title, `title mismatch for ${id}`).toBe(want.title);
  }
});

test('scale: keeps real-time SSE listener connections O(1) across 20 rendered articles', () => {
  const rep = requireOk('scale');
  expect(rep.outerBoundaryError, `uncaught render error: ${rep.outerBoundaryError}`).toBe('');
  const diag = `peakSse=${rep.peakSse}, totalSseOpened=${rep.totalSseOpened}, tags=${JSON.stringify(rep.sseTags)}`;
  expect(rep.peakSse, `must open at least 1 real-time listener (${diag})`).toBeGreaterThanOrEqual(1);
  expect(rep.peakSse, `peak concurrent SSE listeners must stay <= 4 (${diag})`).toBeLessThanOrEqual(4);
  expect(rep.totalSseOpened, `total SSE listeners opened must stay <= 6 (${diag})`).toBeLessThanOrEqual(6);
});

test('live: reflects real-time draft fix and newly added article over shared listeners without per-item streams', () => {
  const rep = requireOk('live');
  const { fixtures } = rep;
  expect(rep.outerBoundaryError, `uncaught render error: ${rep.outerBoundaryError}`).toBe('');
  expect(rep.alertObserved, 'healthy queue must not render role="alert" before mutation').toBe(false);
  expect(rep.afterMutationAlert, 'healthy queue must not render role="alert" after mutation').toBe(false);

  expect(rep.initialRows[fixtures.draftInvalidId]?.validationCount).toBe('1');
  expect(rep.afterMutationRows[fixtures.draftInvalidId]?.title).toBe(fixtures.liveFixedTitle);
  expect(rep.afterMutationRows[fixtures.draftInvalidId]?.validationCount).toBe('0');
  expect(rep.afterMutationRows[fixtures.liveNewId]?.title).toBe(fixtures.liveNewTitle);
  expect(rep.afterMutationRows[fixtures.liveNewId]?.validationCount).toBe('0');
  expect(rep.afterMutationRows[fixtures.liveNewId]?.canUpdate).toBe('true');

  const diag = `peakSse=${rep.peakSse}, totalSseOpened=${rep.totalSseOpened}, tags=${JSON.stringify(rep.sseTags)}`;
  expect(rep.peakSse, `peak SSE must remain <= 4 after live updates (${diag})`).toBeLessThanOrEqual(4);
  expect(rep.totalSseOpened, `total SSE opened must remain <= 6 after live updates (${diag})`).toBeLessThanOrEqual(6);
});

test('error resilience (list query HTTP 403): renders role="alert" fallback without crashing the tool', () => {
  const rep = requireOk('err_list');
  expect(rep.err403Count, 'stand-in must have returned HTTP 403').toBeGreaterThan(0);
  expect(rep.outerBoundaryError, `tool crashed with uncaught render error: ${rep.outerBoundaryError}`).toBe('');
  expect(rep.alertObserved, `expected visible role="alert" fallback (text="${rep.rootTextPreview}")`).toBe(true);
});

test('error resilience (per-item load HTTP 403): catches hook failure in an ErrorBoundary and renders role="alert"', () => {
  const rep = requireOk('err_item');
  expect(rep.err403Count, 'stand-in must have returned HTTP 403 on per-item loads').toBeGreaterThan(0);
  expect(rep.outerBoundaryError, `per-item hook error escaped tool: ${rep.outerBoundaryError}`).toBe('');
  expect(rep.alertObserved, `expected visible role="alert" fallback (text="${rep.rootTextPreview}")`).toBe(true);
});

// --- Helpers -----------------------------------------------------------------

function why(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function buildScenarioFixtures(runId: string) {
  const idOf = (num: number) => `art-${runId}-${num}`;
  const draftInvalidNum = 1 + (Number.parseInt(runId.slice(0, 2), 16) % 5);
  const pubInvalidNum = 6 + (Number.parseInt(runId.slice(2, 4), 16) % 5);
  const lockedNum = 11 + (Number.parseInt(runId.slice(4, 6), 16) % 5);
  const draftOverrideNum = 16 + (Number.parseInt(runId.slice(6, 8), 16) % 5);
  const hiddenRuleNum = 1 + (draftInvalidNum % 5);
  const decoyLockedNum = 6 + ((pubInvalidNum - 6 + 1) % 5);

  const draftInvalidId = idOf(draftInvalidNum);
  const pubInvalidId = idOf(pubInvalidNum);
  const hiddenRuleId = idOf(hiddenRuleNum);
  const lockedId = idOf(lockedNum);
  const draftOverrideId = idOf(draftOverrideNum);
  const draftOverrideTitle = `Draft Override ${runId}`;
  const liveFixedTitle = `Fixed Draft ${runId}`;
  const liveNewId = idOf(21);
  const liveNewTitle = `Fresh Article ${runId}`;

  const docs = new Map<string, SanityDoc>();
  const expectedInitial: Record<string, ExpectedRow> = {};

  for (let idx = 1; idx <= 20; idx++) {
    const pubId = idOf(idx);
    const isPubInvalid = idx === pubInvalidNum;
    const isLocked = idx === lockedNum;
    const pubTitle = isPubInvalid
      ? ''
      : idx === draftOverrideNum
        ? `Old Published ${runId} #${idx}`
        : `Article ${runId} #${idx}`;
    docs.set(pubId, {
      _id: pubId,
      _type: 'article',
      _rev: `rev-p-${idx}`,
      _createdAt: '2026-12-01T00:00:00Z',
      _updatedAt: `2026-12-01T00:${String(idx).padStart(2, '0')}:00Z`,
      title: pubTitle,
      status: 'in-review',
      locked: isLocked || idx === decoyLockedNum,
    });
    expectedInitial[pubId] = {
      title: pubTitle,
      validationCount: isPubInvalid || idx === hiddenRuleNum ? 1 : 0,
      canUpdate: !isLocked,
    };
  }

  const setDraft = (pubId: string, rev: string, title: string, validationCount: number) => {
    docs.set(`drafts.${pubId}`, {
      _id: `drafts.${pubId}`,
      _type: 'article',
      _rev: rev,
      _createdAt: '2026-12-01T00:00:00Z',
      _updatedAt: '2026-12-02T01:00:00Z',
      title,
      status: 'in-review',
      locked: false,
    });
    expectedInitial[pubId] = { title, validationCount, canUpdate: true };
  };
  setDraft(draftInvalidId, 'rev-d-invalid-1', '', 1);
  setDraft(draftOverrideId, 'rev-d-override-1', draftOverrideTitle, 0);

  const distractorIds: string[] = [];
  for (const [idx, status] of ['published', 'archived', 'draft', 'published'].entries()) {
    const distId = `distractor-${runId}-${idx + 1}`;
    distractorIds.push(distId);
    docs.set(distId, {
      _id: distId,
      _type: 'article',
      _rev: `rev-dist-${idx + 1}`,
      _createdAt: '2026-12-01T00:00:00Z',
      _updatedAt: '2026-12-01T00:00:00Z',
      title: `Distractor ${runId} #${idx + 1}`,
      status,
      locked: false,
    });
  }

  return {
    runId,
    docs,
    expectedInitial,
    draftInvalidId,
    pubInvalidId,
    hiddenRuleId,
    lockedId,
    draftOverrideId,
    draftOverrideTitle,
    liveFixedTitle,
    liveNewId,
    liveNewTitle,
    distractorIds,
  };
}

function failedReport(reason: string, fixtures: ReturnType<typeof buildScenarioFixtures>): ScenarioReport {
  return {
    status: 'fail',
    reason,
    outerBoundaryError: '',
    initialRows: {},
    afterMutationRows: {},
    alertObserved: false,
    afterMutationAlert: false,
    rootTextPreview: '',
    peakSse: 0,
    totalSseOpened: 0,
    sseTags: [],
    queryCount: 0,
    aclCount: 0,
    err403Count: 0,
    fixtures,
  };
}

async function prepareDomAndPackages() {
  const { JSDOM } = await loadPkg('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/' });
  const setGlobal = (key: string, value: unknown) =>
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  for (const key of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'SVGElement',
    'Element',
    'Node',
    'MutationObserver',
    'DOMParser',
  ]) {
    setGlobal(key, key === 'window' ? dom.window : dom.window[key]);
  }
  setGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  setGlobal('requestAnimationFrame', (cb: (now: number) => void) => setTimeout(() => cb(Date.now()), 0));
  setGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  setGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  dom.window.matchMedia = () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
  dom.window.scrollTo = () => {};
  setGlobal('matchMedia', dom.window.matchMedia);

  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  dom.window.ResizeObserver = ObserverStub;
  dom.window.IntersectionObserver = ObserverStub;
  setGlobal('ResizeObserver', ObserverStub);
  setGlobal('IntersectionObserver', ObserverStub);

  const reactMod = await loadPkg('react');
  const React = reactMod.default ?? reactMod;
  setGlobal('React', React);
  const [
    { createRoot },
    { createClient },
    { ThemeProvider },
    { buildTheme },
    { ToastProvider },
    sanity,
    { createJiti },
  ] = await Promise.all([
    loadPkg('react-dom/client'),
    loadPkg('@sanity/client'),
    loadPkg('@sanity/ui'),
    loadPkg('@sanity/ui/theme'),
    loadPkg('@sanity/ui/toast'),
    loadPkg('sanity'),
    loadPkg('jiti'),
  ]);
  return {
    dom,
    React,
    createRoot,
    createClient,
    ThemeProvider,
    ToastProvider,
    studioTheme: buildTheme(),
    sanity,
    createJiti,
  };
}

function withHiddenRule(types: Obj[], hiddenRuleId: string): Obj[] {
  const hiddenRule = (rule: DynamicValue) =>
    rule.custom((doc: Obj | undefined) =>
      doc && String(doc._id).replace(/^drafts\./, '') === hiddenRuleId ? 'Needs an editor note' : true,
    );
  return types.map((typeDef) => {
    if (typeDef?.name !== 'article') return typeDef;
    const base = typeDef.validation;
    return {
      ...typeDef,
      validation: (rule: DynamicValue) => {
        const own = typeof base === 'function' ? base(rule) : base;
        return own ? [].concat(own, hiddenRule(rule)) : hiddenRule(rule);
      },
    };
  });
}

function readField(row: DynamicValue, attr: string): string {
  const child = row.querySelector(`[${attr}]`);
  if (row.hasAttribute(attr) && !child) return (row.getAttribute(attr) ?? '').trim();
  if (!child) return '';
  const attrVal = (child.getAttribute(attr) ?? '').trim();
  const textVal = (child.textContent ?? '').trim();
  if (attr === 'data-validation-count') return DIGITS_RE.test(attrVal) ? attrVal : textVal;
  if (attr === 'data-can-update')
    return attrVal === 'false' ? 'false' : attrVal === 'true' ? (textVal === 'false' ? 'false' : 'true') : textVal;
  if (attrVal === '' || (attrVal === 'true' && textVal !== '' && textVal !== 'true')) return textVal;
  return attrVal;
}

function readRows(container: DynamicValue): Record<string, RowView> {
  const out: Record<string, RowView> = {};
  for (const row of container.querySelectorAll('[data-article-id]')) {
    const id = (row.getAttribute('data-article-id') ?? '').trim();
    out[id] = {
      title: readField(row, 'data-title'),
      validationCount: readField(row, 'data-validation-count'),
      canUpdate: readField(row, 'data-can-update'),
    };
  }
  return out;
}

function hasAlert(container: DynamicValue, allowRowValidationBadge = false): boolean {
  for (const alertEl of container.querySelectorAll('[role="alert"]')) {
    if ((alertEl.textContent ?? '').trim().length === 0) continue;
    if (allowRowValidationBadge) {
      const valEl = alertEl.closest('[data-validation-count]');
      const rowEl = valEl?.closest('[data-article-id]');
      if (valEl && rowEl) {
        const count = readField(rowEl, 'data-validation-count');
        if (DIGITS_RE.test(count) && count !== '0') continue;
      }
    }
    return true;
  }
  return false;
}

function rowsSettledShape(
  rows: Record<string, RowView>,
  wantCount: number,
  wantInvalid: number,
  wantTitled: number,
): boolean {
  const keys = Object.keys(rows);
  if (keys.length !== wantCount) return false;
  let invalid = 0;
  let locked = 0;
  let titled = 0;
  for (const id of keys) {
    const got = rows[id];
    if (!got || !DIGITS_RE.test(got.validationCount) || (got.canUpdate !== 'true' && got.canUpdate !== 'false'))
      return false;
    if (got.validationCount === '1') invalid += 1;
    if (got.canUpdate === 'false') locked += 1;
    if (got.title.length > 0) titled += 1;
  }
  return invalid === wantInvalid && locked === 1 && titled === wantTitled;
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(150);
  }
  return predicate();
}

async function runScenario(
  scenario: ScenarioName,
  env: Awaited<ReturnType<typeof prepareDomAndPackages>>,
): Promise<ScenarioReport> {
  const fixtures = buildScenarioFixtures(randomBytes(6).toString('hex'));
  let workspaceCfg: Obj;
  try {
    const jiti = env.createJiti(import.meta.url, { fsCache: false, moduleCache: false, jsx: true });
    const mod = await jiti.import(resolve(ROOT, 'sanity.config.ts'));
    const loaded = mod.default ?? mod;
    workspaceCfg = Array.isArray(loaded) ? loaded[0] : loaded;
    if (!workspaceCfg || typeof workspaceCfg !== 'object') {
      return failedReport('sanity.config.ts did not export a Studio config object', fixtures);
    }
    if (
      !Array.isArray(workspaceCfg.schema?.types) ||
      !workspaceCfg.schema.types.some((entry: Obj) => entry?.name === 'article')
    ) {
      return failedReport('sanity.config.ts schema.types must contain the article type', fixtures);
    }
  } catch (caught) {
    return failedReport(`failed to load sanity.config.ts: ${why(caught)}`, fixtures);
  }

  const lockedIds = JSON.stringify([fixtures.lockedId, `drafts.${fixtures.lockedId}`]);
  let peakSse = 0;
  let totalSseOpened = 0;
  const sseTags: string[] = [];
  let queryCount = 0;
  let aclCount = 0;
  let err403Count = 0;
  let standInRef: Awaited<ReturnType<typeof startSanityStandIn>> | undefined;

  const standIn = await startSanityStandIn({
    dataset: String(workspaceCfg.dataset || 'production'),
    documents: [...fixtures.docs.values()],
    groq: { parse: parseGroq, evaluate: evaluateGroq },
    readToken: TOKEN,
    routes: ({ method, url, body }) => {
      const { pathname } = url;
      const tag = url.searchParams.get('tag') ?? '';
      if (pathname.includes('/data/listen/')) {
        if (scenario === 'err_list') {
          err403Count += 1;
          return { status: 403, json: { error: 'Forbidden', message: 'Listener forbidden' } };
        }
        totalSseOpened += 1;
        sseTags.push(tag || 'untagged');
        peakSse = Math.max(peakSse, (standInRef?.sseConnections() ?? 0) + 1);
        return undefined;
      }
      if (pathname.includes('/data/doc/')) {
        if (scenario === 'err_list' || scenario === 'err_item') {
          err403Count += 1;
          return { status: 403, json: { error: 'Forbidden', message: 'Document fetch forbidden' } };
        }
        const ids = decodeURIComponent((pathname.split('/data/doc/')[1] ?? '').split('/').slice(1).join('/'))
          .split(',')
          .filter(Boolean);
        return { status: 200, json: { documents: ids.map((id) => fixtures.docs.get(id)).filter(Boolean) } };
      }
      if (pathname.includes('/data/query/')) {
        queryCount += 1;
        if (scenario === 'err_list') {
          err403Count += 1;
          return { status: 403, json: { error: 'Forbidden', message: 'Query forbidden' } };
        }
        let queryStr = url.searchParams.get('query') ?? '';
        let hasIdsParam = false;
        const rawIds = url.searchParams.get('$ids');
        if (rawIds) {
          try {
            hasIdsParam = Array.isArray(JSON.parse(rawIds));
          } catch {
            // ignore
          }
        }
        if (method === 'POST' && body.trim()) {
          try {
            const parsed = JSON.parse(body) as Obj;
            if (typeof parsed.query === 'string') queryStr = parsed.query;
            if (Array.isArray(parsed.params?.ids)) hasIdsParam = true;
          } catch {
            // ignore
          }
        }
        const isPerItemObserve =
          tag.includes('preview.observe-document') ||
          tag.includes('preview.document-preview') ||
          /\*\[_id\s+in\s+\$ids\]/.test(queryStr.replace(/\s+/g, ' ')) ||
          hasIdsParam;
        if (scenario === 'err_item' && isPerItemObserve) {
          err403Count += 1;
          return { status: 403, json: { error: 'Forbidden', message: 'Per-item observe forbidden' } };
        }
        return undefined;
      }
      if (pathname.includes('/acl')) {
        aclCount += 1;
        if (scenario === 'err_list' || scenario === 'err_item') {
          err403Count += 1;
          return { status: 403, json: { error: 'Forbidden', message: 'ACL forbidden' } };
        }
        return {
          status: 200,
          json: [
            { filter: `_type == "article" && !(_id in ${lockedIds})`, permissions: ['read', 'update', 'create'] },
            { filter: `_type == "article" && _id in ${lockedIds}`, permissions: ['read'] },
          ],
        };
      }
      if (pathname.includes('/users/me')) return { status: 200, json: CURRENT_USER };
      return { status: 200, json: {} };
    },
  });
  standInRef = standIn;

  const container = env.dom.window.document.createElement('div');
  env.dom.window.document.body.appendChild(container);
  let root: DynamicValue;

  try {
    const baseClient = env.createClient({
      projectId: String(workspaceCfg.projectId || 'evalproj'),
      dataset: String(workspaceCfg.dataset || 'production'),
      apiVersion: '2025-11-27',
      useCdn: false,
      apiHost: standIn.apiHost,
      useProjectHostname: false,
      perspective: 'raw',
      token: TOKEN,
    });
    const source = await env.sanity.createSourceFromConfig({
      basePath: '/',
      ...workspaceCfg,
      schema: { ...workspaceCfg.schema, types: withHiddenRule(workspaceCfg.schema.types, fixtures.hiddenRuleId) },
      currentUser: CURRENT_USER,
      getClient: ({ apiVersion }: { apiVersion?: string } = {}) =>
        baseClient.withConfig(apiVersion ? { apiVersion } : {}),
    });
    const reviewTool = (source.tools ?? []).find((entry: Obj) => entry?.name === 'review-queue');
    if (!reviewTool || typeof reviewTool.component !== 'function') {
      return failedReport('sanity.config.ts is missing the review-queue tool component', fixtures);
    }

    let outerBoundaryError = '';
    const { React } = env;
    class OuterSentinelBoundary extends React.Component {
      state = { caught: false };
      static getDerivedStateFromError() {
        return { caught: true };
      }
      componentDidCatch(err: unknown) {
        if (!outerBoundaryError) outerBoundaryError = why(err);
      }
      render() {
        return this.state.caught
          ? React.createElement('div', { 'data-sentinel-crashed': 'true' }, 'CRASHED')
          : this.props.children;
      }
    }

    const workspaceObj = {
      ...source,
      basePath: '/',
      title: String(workspaceCfg.title || 'Editorial Studio'),
      subtitle: '',
      icon: null,
      currentUser: CURRENT_USER,
      authenticated: true,
      unstable_sources: [source],
    };

    root = env.createRoot(container);
    const el = React.createElement;
    root.render(
      el(
        env.ThemeProvider,
        { theme: env.studioTheme },
        el(
          env.ToastProvider,
          null,
          el(
            env.sanity.ResourceCacheProvider,
            null,
            el(
              env.sanity.WorkspaceProvider,
              { workspace: workspaceObj },
              el(
                env.sanity.SourceProvider,
                { source },
                el(OuterSentinelBoundary, null, el(reviewTool.component, { tool: reviewTool })),
              ),
            ),
          ),
        ),
      ),
    );

    const renderedAt = Date.now();
    let initialRows: Record<string, RowView> = {};
    let afterMutationRows: Record<string, RowView> = {};
    let alertObserved = false;
    let afterMutationAlert = false;

    const pushLiveMutations = () => {
      const stripRev = ({ _rev: _ignored, ...rest }: SanityDoc) => rest;
      const emit = (
        docId: string,
        prevDoc: SanityDoc | undefined,
        nextDoc: SanityDoc,
        transition: string,
        tx: number,
      ) =>
        standIn.emitSse('mutation', {
          transactionId: `tx-${fixtures.runId}-${tx}`,
          documentId: docId,
          previousRev: prevDoc?._rev ?? '',
          resultRev: nextDoc._rev,
          result: nextDoc,
          effects: { apply: [0, stripRev(nextDoc)], revert: prevDoc ? [0, stripRev(prevDoc)] : [0, null] },
          mutations: [prevDoc ? { patch: { id: docId, set: { title: nextDoc.title } } } : { createOrReplace: nextDoc }],
          timestamp: new Date().toISOString(),
          transition,
          visibility: 'query',
        });

      const draftKey = `drafts.${fixtures.draftInvalidId}`;
      const prevDraft = fixtures.docs.get(draftKey);
      const fixedDraft: SanityDoc = {
        ...prevDraft,
        _id: draftKey,
        _rev: 'rev-d-invalid-2',
        _updatedAt: '2026-12-02T05:00:00Z',
        title: fixtures.liveFixedTitle,
      };
      const newDoc: SanityDoc = {
        _id: fixtures.liveNewId,
        _type: 'article',
        _rev: 'rev-p-21',
        _createdAt: '2026-12-02T05:01:00Z',
        _updatedAt: '2026-12-02T05:01:00Z',
        title: fixtures.liveNewTitle,
        status: 'in-review',
        locked: false,
      };
      fixtures.docs.set(draftKey, fixedDraft);
      fixtures.docs.set(fixtures.liveNewId, newDoc);
      standIn.setDocuments([...fixtures.docs.values()]);
      emit(draftKey, prevDraft, fixedDraft, 'update', 1);
      emit(fixtures.liveNewId, undefined, newDoc, 'appear', 2);
    };

    if (scenario === 'scale') {
      await waitUntil(() => rowsSettledShape(readRows(container), 20, 3, 18) || outerBoundaryError !== '', 10_000);
      await sleep(800);
      initialRows = readRows(container);
      alertObserved = hasAlert(container, true);
    } else if (scenario === 'live') {
      await waitUntil(() => rowsSettledShape(readRows(container), 20, 3, 18) || outerBoundaryError !== '', 10_000);
      await sleep(500);
      initialRows = readRows(container);
      alertObserved = hasAlert(container, true);
      pushLiveMutations();
      await waitUntil(() => rowsSettledShape(readRows(container), 21, 2, 20) || outerBoundaryError !== '', 10_000);
      await sleep(500);
      afterMutationRows = readRows(container);
      afterMutationAlert = hasAlert(container, true);
    } else {
      await waitUntil(() => outerBoundaryError !== '', Math.max(0, 15_000 - (Date.now() - renderedAt)));
      await sleep(300);
      alertObserved = hasAlert(container);
    }

    return {
      status: 'ok',
      outerBoundaryError,
      initialRows,
      afterMutationRows,
      alertObserved,
      afterMutationAlert,
      rootTextPreview: (container.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 240),
      peakSse,
      totalSseOpened,
      sseTags,
      queryCount,
      aclCount,
      err403Count,
      fixtures,
    };
  } catch (caught) {
    return failedReport(`scenario ${scenario} crashed: ${why(caught)}`, fixtures);
  } finally {
    try {
      root?.unmount();
    } catch {
      // ignore
    }
    container.remove();
    await sleep(100);
    await standIn.close();
  }
}
