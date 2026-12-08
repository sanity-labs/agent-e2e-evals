/**
 * Offline grader for sanity-appsdk-edit: App SDK live document editing, publish/discard,
 * ACL permission checks, and server-error recovery. Runs in-process with JSDOM + shared
 * Sanity stand-in under Docker verifier network isolation.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, expect, test } from 'vitest';
import { checkTypes } from '../_helpers/process.ts';
import {
  startSanityStandIn,
  type SanityDoc,
  type StandInOptions,
  type StandInRouteResponse,
} from '../_helpers/sanity-standin.ts';

type DynamicValue = any;
type Doc = SanityDoc & { _rev: string; _createdAt: string; _updatedAt: string; title?: string; body?: string };
type AclGrant = { filter: string; permissions: string[] };
type RecordedAction = {
  actionType: string;
  publishedId?: string | undefined;
  draftId?: string | undefined;
  rejected?: boolean | undefined;
};
type ScenarioName =
  | 'edit_and_publish'
  | 'discard_and_switch'
  | 'draft_only_acl'
  | 'acl_full_twin'
  | 'acl_readonly_twin'
  | 'publish_error_recovery';
type ScenarioResult = {
  ok: boolean;
  error?: string | undefined;
  boundaryCaught: boolean;
  observations: Record<string, unknown>;
  docs: Map<string, Doc>;
  recordedActions: RecordedAction[];
  queryCount: number;
  docFetchCount: number;
  aclFetchCount: number;
  authFailures: number;
  unmatchedRequests: string[];
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const LOCAL_REQUIRE = createRequire(resolve(ROOT, 'package.json'));
const RUN_TOKEN = `tok-${randomBytes(12).toString('hex')}`;
const randTag = () => randomBytes(4).toString('hex');

const NOW_ISO = '2026-12-01T10:00:00.000Z';

const FULL_ACL: AclGrant[] = [{ filter: '_type == "article"', permissions: ['read', 'create', 'update'] }];
const DRAFT_ONLY_ACL: AclGrant[] = [
  { filter: '_type == "article"', permissions: ['read'] },
  { filter: '_type == "article" && _id in path("drafts.**")', permissions: ['create', 'update'] },
];
const READ_ONLY_ACL: AclGrant[] = [{ filter: '_type == "article"', permissions: ['read'] }];

const ID_A = `art-a-${randTag()}`;
const ID_B = `art-b-${randTag()}`;
const ID_C = `art-c-${randTag()}`;
const ID_D = `art-d-${randTag()}`;
const ID_E = `art-e-${randTag()}`;
const ID_DECOY = `auth-decoy-${randTag()}`;
const TITLE_A = `Alpha Published ${randTag()}`;
const BODY_A = `Alpha published body ${randTag()}`;
const EDITED_TITLE_A = `Alpha Updated ${randTag()}`;
const EDITED_BODY_A = `Alpha updated body ${randTag()}`;
const PUB_TITLE_B = `Beta Published ${randTag()}`;
const PUB_BODY_B = `Beta published body ${randTag()}`;
const DRAFT_TITLE_B = `Beta Draft ${randTag()}`;
const DRAFT_BODY_B = `Beta draft body ${randTag()}`;
const TITLE_C = `Gamma Published ${randTag()}`;
const BODY_C = `Gamma body ${randTag()}`;
const PUB_TITLE_D = `Delta Published ${randTag()}`;
const PUB_BODY_D = `Delta published body ${randTag()}`;
const DRAFT_TITLE_D = `Delta Draft ${randTag()}`;
const DRAFT_BODY_D = `Delta draft body ${randTag()}`;
const EDITED_TITLE_D = `Delta Draft Edited ${randTag()}`;
const PUB_TITLE_E = `Epsilon Published ${randTag()}`;
const PUB_BODY_E = `Epsilon published body ${randTag()}`;
const DRAFT_TITLE_E = `Epsilon Draft ${randTag()}`;
const DRAFT_BODY_E = `Epsilon draft body ${randTag()}`;
const DECOY_TITLE = `Author Decoy ${randTag()}`;

const makeDoc = (id: string, type: string, title: string, body: string, rev: string): Doc => ({
  _id: id,
  _type: type,
  _rev: rev,
  _createdAt: NOW_ISO,
  _updatedAt: NOW_ISO,
  title,
  body,
});

let setupError = '';
let tscError = '';
const outcomes: Partial<Record<ScenarioName, ScenarioResult>> = {};

beforeAll(async () => {
  if (!existsSync(resolve(ROOT, 'node_modules/typescript/package.json'))) {
    setupError = 'UNKNOWN (harness): TypeScript is not installed';
    return;
  }
  tscError = checkTypes({ cwd: ROOT });
  const loadPkg = (spec: string): Promise<DynamicValue> => import(pathToFileURL(LOCAL_REQUIRE.resolve(spec)).href);
  const jsdomMod = await loadPkg('jsdom');
  // Prime globalThis.window/document before first require of react-dom/client so React sets canUseDOM = true.
  const primeDom = new jsdomMod.JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
  Object.defineProperty(globalThis, 'window', { value: primeDom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', {
    value: primeDom.window.document,
    configurable: true,
    writable: true,
  });
  const deps = {
    groq: await loadPkg('groq-js'),
    dmp: LOCAL_REQUIRE('@sanity/diff-match-patch'),
    jsdomMod,
    jitiMod: await loadPkg('jiti'),
    react: LOCAL_REQUIRE('react'),
    reactDom: LOCAL_REQUIRE('react-dom/client'),
    sdkReact: LOCAL_REQUIRE('@sanity/sdk-react'),
  };
  primeDom.window.close();

  const baseDocs = () => [
    makeDoc(ID_A, 'article', TITLE_A, BODY_A, 'rev-a1'),
    makeDoc(ID_B, 'article', PUB_TITLE_B, PUB_BODY_B, 'rev-b1'),
    makeDoc(`drafts.${ID_B}`, 'article', DRAFT_TITLE_B, DRAFT_BODY_B, 'rev-b2'),
    makeDoc(ID_C, 'article', TITLE_C, BODY_C, 'rev-c1'),
    makeDoc(ID_DECOY, 'author', DECOY_TITLE, 'Non-article decoy', 'rev-decoy'),
  ];
  const aclDocs = () => [
    makeDoc(ID_A, 'article', TITLE_A, BODY_A, 'rev-a1'),
    makeDoc(ID_D, 'article', PUB_TITLE_D, PUB_BODY_D, 'rev-d1'),
    makeDoc(`drafts.${ID_D}`, 'article', DRAFT_TITLE_D, DRAFT_BODY_D, 'rev-d2'),
  ];

  outcomes.edit_and_publish = await runScenario('edit_and_publish', baseDocs(), FULL_ACL, deps, false);
  outcomes.discard_and_switch = await runScenario('discard_and_switch', baseDocs(), FULL_ACL, deps, false);
  outcomes.draft_only_acl = await runScenario('draft_only_acl', aclDocs(), DRAFT_ONLY_ACL, deps, false);
  outcomes.acl_full_twin = await runScenario('acl_full_twin', aclDocs(), FULL_ACL, deps, false);
  outcomes.acl_readonly_twin = await runScenario('acl_readonly_twin', aclDocs(), READ_ONLY_ACL, deps, false);
  outcomes.publish_error_recovery = await runScenario(
    'publish_error_recovery',
    [
      makeDoc(ID_E, 'article', PUB_TITLE_E, PUB_BODY_E, 'rev-e1'),
      makeDoc(`drafts.${ID_E}`, 'article', DRAFT_TITLE_E, DRAFT_BODY_E, 'rev-e2'),
    ],
    FULL_ACL,
    deps,
    true,
  );
}, 180_000);

function assertCommon(name: ScenarioName): ScenarioResult {
  expect(setupError, setupError).toBe('');
  const result = outcomes[name]!;
  expect(result, `missing scenario ${name}`).toBeTruthy();
  expect(result.boundaryCaught, 'Uncaught React error reached outer ErrorBoundary').toBe(false);
  expect(result.ok, result.error ?? `scenario ${name} failed`).toBe(true);
  expect(result.authFailures, 'Requests must carry configured bearer token').toBe(0);
  expect(result.unmatchedRequests, `Unsupported routes: ${result.unmatchedRequests.join(', ')}`).toEqual([]);
  expect(result.queryCount, 'Expected at least one GROQ query').toBeGreaterThanOrEqual(1);
  expect(result.docFetchCount, 'Expected document fetch via App SDK').toBeGreaterThanOrEqual(1);
  return result;
}

function countActions(res: ScenarioResult, actionType: string, pred?: (act: RecordedAction) => boolean): number {
  return res.recordedActions.filter((act) => act.actionType === actionType && (!pred || pred(act))).length;
}

test('TypeScript compiles cleanly with tsc --noEmit', () => {
  expect(setupError, setupError).toBe('');
  expect(tscError, tscError).toBe('');
});

test('edit and publish flow syncs both fields as draft then publishes cleanly', () => {
  const res = assertCommon('edit_and_publish');
  const obs = res.observations;
  expect(obs.decoyPresent, 'Non-article documents must not appear in the list').toBe(false);
  expect(obs.b).toEqual(['Draft', DRAFT_BODY_B, false, false]);
  expect(obs.aInit).toEqual(['Published', BODY_A, true, true, []]);
  expect(obs.aEdit).toEqual(['Draft', EDITED_TITLE_A, EDITED_BODY_A]);
  expect(countActions(res, 'sanity.action.document.edit', (act) => act.publishedId === ID_A)).toBeGreaterThanOrEqual(1);
  expect(countActions(res, 'sanity.action.document.publish', (act) => act.publishedId === ID_A)).toBe(1);
  expect(res.docs.has(`drafts.${ID_A}`)).toBe(false);
  expect(res.docs.get(ID_A)?.title).toBe(EDITED_TITLE_A);
  expect(res.docs.get(ID_A)?.body).toBe(EDITED_BODY_A);
  expect(obs.aPub).toEqual(['Published', true, true, []]);
});

test('discarding a draft reverts to published content and switching articles preserves clean state', () => {
  const res = assertCommon('discard_and_switch');
  const obs = res.observations;
  expect(obs.bBefore).toEqual(['Draft', DRAFT_BODY_B]);
  expect(obs.bAfter).toEqual(['Published', PUB_TITLE_B, PUB_BODY_B, true, true]);
  expect(countActions(res, 'sanity.action.document.version.discard', (act) => act.draftId === `drafts.${ID_B}`)).toBe(
    1,
  );
  expect(res.docs.has(`drafts.${ID_B}`)).toBe(false);
  expect(obs.c).toEqual(['Published', BODY_C]);
  expect(obs.bBack).toEqual(['Published', PUB_BODY_B, []]);
});

test('draft-only ACL disables Publish while allowing draft edits and discard', () => {
  const res = assertCommon('draft_only_acl');
  const obs = res.observations;
  expect(res.aclFetchCount, 'Expected ACL check via /acl').toBeGreaterThanOrEqual(1);
  expect(obs.dInit).toEqual(['Draft', true, false]);
  expect(countActions(res, 'sanity.action.document.publish')).toBe(0);
  expect(obs.dEditedTitle).toBe(EDITED_TITLE_D);
  expect(countActions(res, 'sanity.action.document.edit', (act) => act.publishedId === ID_D)).toBeGreaterThanOrEqual(1);
  expect(countActions(res, 'sanity.action.document.version.discard', (act) => act.draftId === `drafts.${ID_D}`)).toBe(
    1,
  );
  expect(res.docs.has(`drafts.${ID_D}`)).toBe(false);
  expect(obs.dAfter).toEqual(['Published', PUB_TITLE_D, []]);
});

test('Publish and Discard follow the ACL on identical data (full and read-only twins)', () => {
  const full = assertCommon('acl_full_twin');
  expect(full.observations.twin).toEqual([true, true, false, false]);
  const readonly = assertCommon('acl_readonly_twin');
  expect(readonly.observations.twin).toEqual([true, true, true, true]);
  expect(readonly.aclFetchCount, 'Expected ACL check via /acl').toBeGreaterThanOrEqual(1);
});

test('HTTP 403 publish failure shows role="alert", preserves draft, and clears alert on successful retry', () => {
  const res = assertCommon('publish_error_recovery');
  const obs = res.observations;
  expect(obs.eInitAlerts).toEqual([]);
  expect(obs.afterFail).toEqual([true, 'Draft', false]);
  expect(obs.afterRetry).toEqual(['Published', [], true]);
  expect(countActions(res, 'sanity.action.document.publish', (act) => Boolean(act.rejected))).toBe(1);
  expect(countActions(res, 'sanity.action.document.publish', (act) => !act.rejected)).toBe(1);
  expect(res.docs.has(`drafts.${ID_E}`)).toBe(false);
  expect(res.docs.get(ID_E)?.title).toBe(DRAFT_TITLE_E);
});

// --- Scenario runner & stand-in routes ---------------------------------------

async function runScenario(
  scenario: ScenarioName,
  initialDocs: Doc[],
  acl: AclGrant[],
  deps: Record<string, DynamicValue>,
  failFirstPublish: boolean,
): Promise<ScenarioResult> {
  const projectId = `prj-${randTag()}`;
  const dataset = `ds-${randTag()}`;
  const token = RUN_TOKEN;
  const docs = new Map<string, Doc>(initialDocs.map((doc) => [doc._id, { ...doc }]));
  const recordedActions: RecordedAction[] = [];
  const unmatchedRequests: string[] = [];
  let failNextPublish = failFirstPublish;
  let docFetchCount = 0;
  let aclFetchCount = 0;
  let authFailures = 0;
  let revSeq = 100;
  const nextRev = () => `rev-${++revSeq}`;

  const applyPatch = (doc: Doc, patch: Record<string, unknown>): Doc => {
    const next: Doc = { ...doc };
    if (patch.set && typeof patch.set === 'object') Object.assign(next, patch.set);
    if (patch.setIfMissing && typeof patch.setIfMissing === 'object') {
      for (const [key, val] of Object.entries(patch.setIfMissing as Record<string, unknown>)) {
        if (next[key] === undefined) next[key] = val;
      }
    }
    if (Array.isArray(patch.unset)) {
      for (const key of patch.unset) if (typeof key === 'string') delete next[key];
    }
    if (patch.diffMatchPatch && typeof patch.diffMatchPatch === 'object') {
      for (const [field, dmpText] of Object.entries(patch.diffMatchPatch as Record<string, unknown>)) {
        if (typeof dmpText !== 'string') continue;
        const [patched] = deps.dmp.applyPatches(
          deps.dmp.parsePatch(dmpText),
          typeof next[field] === 'string' ? next[field] : '',
        );
        next[field] = patched;
      }
    }
    return next;
  };

  let standInRef: Awaited<ReturnType<typeof startSanityStandIn>> | null = null;
  const routes: NonNullable<StandInOptions['routes']> = ({
    method,
    url,
    headers,
    body: bodyText,
    setDocuments,
  }): StandInRouteResponse | undefined => {
    const { pathname } = url;
    if (headers.authorization !== `Bearer ${token}`) authFailures += 1;
    if (method === 'GET' && new RegExp(`^/v[^/]+/projects/${projectId}/datasets/${dataset}/acl$`).test(pathname)) {
      aclFetchCount += 1;
      return { status: 200, json: acl };
    }
    if (method === 'GET' && /^\/v[^/]+\/users\/me$/.test(pathname)) {
      return { status: 200, json: { id: 'u-eval', name: 'Eval Editor', email: 'eval@example.com', role: 'editor' } };
    }
    if (method === 'GET' && new RegExp(`^/v[^/]+/projects/${projectId}$`).test(pathname)) {
      return { status: 200, json: { id: projectId, displayName: 'Eval Project', members: [], features: [] } };
    }
    if (method === 'GET' && /^\/v[^/]+\/intake\/telemetry-status$/.test(pathname)) {
      return { status: 200, json: { status: 'denied' } };
    }
    const docMatch = new RegExp(`^/v[^/]+/data/doc/${dataset}/(.+)$`).exec(pathname);
    if (method === 'GET' && docMatch?.[1]) {
      docFetchCount += 1;
      const documents = decodeURIComponent(docMatch[1])
        .split(',')
        .map((id) => docs.get(id))
        .filter((doc): doc is Doc => Boolean(doc));
      return { status: 200, json: { documents, omitted: [] } };
    }
    if (method === 'POST' && new RegExp(`^/v[^/]+/data/actions/${dataset}$`).test(pathname)) {
      const parsed = JSON.parse(bodyText) as { transactionId?: string; actions?: Array<Record<string, unknown>> };
      const txId = parsed.transactionId ?? `tx-${++revSeq}`;
      const actions = Array.isArray(parsed.actions) ? parsed.actions : [];
      if (failNextPublish && actions.some((act) => act.actionType === 'sanity.action.document.publish')) {
        failNextPublish = false;
        for (const act of actions) {
          recordedActions.push({
            actionType: String(act.actionType ?? ''),
            publishedId: typeof act.publishedId === 'string' ? act.publishedId : undefined,
            draftId: typeof act.draftId === 'string' ? act.draftId : undefined,
            rejected: true,
          });
        }
        return { status: 403, json: { error: 'Forbidden', message: 'Insufficient permissions', statusCode: 403 } };
      }
      const events: Array<Record<string, unknown>> = [];
      for (const act of actions) {
        const actionType = String(act.actionType ?? '');
        const publishedId = typeof act.publishedId === 'string' ? act.publishedId : undefined;
        const draftId =
          typeof act.draftId === 'string'
            ? act.draftId
            : typeof act.versionId === 'string'
              ? act.versionId
              : publishedId
                ? `drafts.${publishedId}`
                : undefined;
        recordedActions.push({ actionType, publishedId, draftId });

        if (actionType === 'sanity.action.document.edit' && publishedId && draftId) {
          const prev = docs.get(draftId);
          const base = prev ?? docs.get(publishedId);
          if (!base) continue;
          const rev = nextRev();
          const updated: Doc = {
            ...applyPatch({ ...base, _id: draftId }, (act.patch ?? {}) as Record<string, unknown>),
            _id: draftId,
            _rev: rev,
            _updatedAt: new Date().toISOString(),
          };
          docs.set(draftId, updated);
          events.push({
            documentId: draftId,
            previousRev: prev?._rev,
            resultRev: rev,
            result: updated,
            mutations: [{ createOrReplace: updated }],
            transition: prev ? 'update' : 'appear',
          });
        } else if (actionType === 'sanity.action.document.publish' && publishedId && draftId) {
          const draft = docs.get(draftId);
          if (!draft) continue;
          const prevPub = docs.get(publishedId);
          const rev = nextRev();
          const published: Doc = { ...draft, _id: publishedId, _rev: rev, _updatedAt: new Date().toISOString() };
          docs.set(publishedId, published);
          docs.delete(draftId);
          events.push(
            {
              documentId: publishedId,
              previousRev: prevPub?._rev,
              resultRev: rev,
              result: published,
              mutations: [{ createOrReplace: published }],
              transition: prevPub ? 'update' : 'appear',
            },
            {
              documentId: draftId,
              previousRev: draft._rev,
              resultRev: rev,
              mutations: [{ delete: { id: draftId } }],
              transition: 'disappear',
            },
          );
        } else if (actionType === 'sanity.action.document.version.discard' && draftId) {
          const prevDraft = docs.get(draftId);
          if (!prevDraft) continue;
          const rev = nextRev();
          docs.delete(draftId);
          events.push({
            documentId: draftId,
            previousRev: prevDraft._rev,
            resultRev: rev,
            mutations: [{ delete: { id: draftId } }],
            transition: 'disappear',
          });
        }
      }
      setDocuments([...docs.values()]);
      const ts = new Date().toISOString();
      queueMicrotask(() => {
        events.forEach((ev, idx) =>
          standInRef?.emitSse('mutation', {
            type: 'mutation',
            eventId: `${txId}#${String(ev.documentId)}`,
            transactionId: txId,
            transactionTotalEvents: events.length,
            transactionCurrentEvent: idx + 1,
            identity: 'u-eval',
            timestamp: ts,
            visibility: 'query',
            ...ev,
          }),
        );
        if (events.length) standInRef?.emitSse('message', { id: txId, tags: ['s1:eval'] });
      });
      return { status: 200, json: { transactionId: txId } };
    }
    if (
      !(
        ((method === 'GET' || method === 'POST') && new RegExp(`^/v[^/]+/data/query/${dataset}$`).test(pathname)) ||
        (method === 'GET' && new RegExp(`^/v[^/]+/data/(listen|live/events)/${dataset}$`).test(pathname))
      )
    ) {
      unmatchedRequests.push(`${method} ${pathname}`);
      return { status: 403, json: { error: 'Forbidden', message: `Unsupported route: ${method} ${pathname}` } };
    }
    return undefined;
  };

  const standIn = await startSanityStandIn({
    dataset: dataset,
    documents: [...docs.values()],
    readToken: token,
    groq: deps.groq,
    routes,
  });
  standInRef = standIn;

  const dom = new deps.jsdomMod.JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1/',
  });
  const win = dom.window;
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'Node',
    'Element',
    'MutationObserver',
    'DocumentFragment',
    'navigator',
    'localStorage',
    'sessionStorage',
  ]) {
    setGlobal(key, win[key]);
  }
  setGlobal('requestAnimationFrame', (cb: (ts: number) => void) => setTimeout(() => cb(Date.now()), 0));
  setGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  setGlobal('React', deps.react);

  const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));
  const waitFor = async <TVal>(fn: () => TVal | Promise<TVal>, timeoutMs = 6000): Promise<TVal> => {
    const deadline = Date.now() + timeoutMs;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      try {
        const val = await fn();
        if (val) return val;
      } catch (err) {
        lastErr = err;
      }
      await sleep(40);
    }
    if (lastErr) throw lastErr;
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  };

  const mountEl = win.document.getElementById('root')!;
  const TITLE_RE = /^title\s*[:*]?$/i;
  const BODY_RE = /^body\s*[:*]?$/i;
  const PUB_RE = /^publish(\s+(changes|draft|article))?$/i;
  const DISC_RE = /^discard(\s+(draft|changes))?$/i;
  const getButtons = (): DynamicValue[] => Array.from(mountEl.querySelectorAll('button'));
  const findBtn = (re: RegExp) => getButtons().find((btn) => re.test((btn.textContent ?? '').trim()));
  const findBtnWith = (text: string) => getButtons().find((btn) => (btn.textContent ?? '').includes(text));
  const pubBtn = () => findBtn(PUB_RE);
  const discBtn = () => findBtn(DISC_RE);
  const isDisabled = (btn: DynamicValue) => !btn || Boolean(btn.disabled);

  const byId = (id: string) => mountEl.querySelector(`[id="${id.replace(/["\\]/g, '\\$&')}"]`);
  const findField = (re: RegExp): DynamicValue => {
    for (const label of Array.from(mountEl.querySelectorAll('label')) as DynamicValue[]) {
      let own = '';
      for (const node of Array.from(label.childNodes) as DynamicValue[]) {
        if (node.nodeType === 3) own += node.nodeValue ?? '';
        else if (node.nodeType === 1 && !['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName))
          own += node.textContent ?? '';
      }
      if (!re.test(own.trim())) continue;
      const forId = label.getAttribute('for');
      if (forId) {
        const target = byId(forId);
        if (target) return target;
      }
      const nested = label.querySelector('input,textarea');
      if (nested) return nested;
    }
    const inputs = Array.from(mountEl.querySelectorAll('input,textarea')) as DynamicValue[];
    return (
      inputs.find((el) => re.test((el.getAttribute('aria-label') ?? '').trim())) ??
      inputs.find((el) => {
        const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
        const text = ids
          .map((id: string) => byId(id)?.textContent ?? '')
          .join(' ')
          .trim();
        return text !== '' && re.test(text);
      })
    );
  };
  const readField = (el: DynamicValue) => (el ? String(el.value ?? '') : null);
  const titleVal = () => readField(findField(TITLE_RE));
  const bodyVal = () => readField(findField(BODY_RE));
  const setField = (el: DynamicValue, nextValue: string) => {
    const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, nextValue);
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
    el.dispatchEvent(new win.FocusEvent('blur', { bubbles: true }));
  };
  const getStatus = () => {
    const el = mountEl.querySelector('[role="status"],output');
    return el ? (el.textContent ?? '').trim() : null;
  };
  const getAlerts = () =>
    (Array.from(mountEl.querySelectorAll('[role="alert"]')) as DynamicValue[])
      .map((el) => (el.textContent ?? '').trim())
      .filter(Boolean);

  let boundaryCaught = false;
  let root: DynamicValue = null;
  const obs: Record<string, unknown> = {};
  let ok = false;
  let error: string | undefined;

  try {
    const jiti = deps.jitiMod.createJiti(resolve(ROOT, 'package.json'), {
      jsx: true,
      fsCache: false,
      moduleCache: false,
    });
    const mod = await jiti.import(resolve(ROOT, 'src/ArticleEditor.tsx'));
    const ArticleEditor = mod?.ArticleEditor ?? mod?.default;
    if (typeof ArticleEditor !== 'function') throw new Error('src/ArticleEditor.tsx must export ArticleEditor');

    const React = deps.react;
    class SentinelBoundary extends React.Component {
      state = { hasError: false };
      static getDerivedStateFromError() {
        boundaryCaught = true;
        return { hasError: true };
      }
      render() {
        return this.state.hasError ? React.createElement('div', null, 'Error') : this.props.children;
      }
    }

    root = deps.reactDom.createRoot(mountEl);
    root.render(
      React.createElement(
        SentinelBoundary,
        null,
        React.createElement(
          deps.sdkReact.SanityApp,
          {
            config: {
              projectId: projectId,
              dataset: dataset,
              useProjectHostname: false,
              auth: { token, apiHost: standIn.apiHost },
            },
            fallback: React.createElement('div', null, 'App loading'),
          },
          React.createElement(
            React.Suspense,
            { fallback: React.createElement('div', null, 'Editor loading') },
            React.createElement(ArticleEditor),
          ),
        ),
      ),
    );

    const selectAndWait = async (btnText: string, status: string, expectedTitle: string) => {
      findBtnWith(btnText).click();
      await waitFor(() => getStatus() === status && titleVal() === expectedTitle);
    };

    if (scenario === 'edit_and_publish') {
      await waitFor(() => findBtnWith(TITLE_A) && findBtnWith(DRAFT_TITLE_B) && findBtnWith(TITLE_C));
      obs.decoyPresent = Boolean(findBtnWith(DECOY_TITLE));
      await selectAndWait(DRAFT_TITLE_B, 'Draft', DRAFT_TITLE_B);
      obs.b = [getStatus(), bodyVal(), isDisabled(pubBtn()), isDisabled(discBtn())];
      await selectAndWait(TITLE_A, 'Published', TITLE_A);
      obs.aInit = [getStatus(), bodyVal(), isDisabled(pubBtn()), isDisabled(discBtn()), getAlerts()];
      setField(findField(TITLE_RE), EDITED_TITLE_A);
      setField(findField(BODY_RE), EDITED_BODY_A);
      await waitFor(() => getStatus() === 'Draft' && !isDisabled(pubBtn()));
      obs.aEdit = [getStatus(), titleVal(), bodyVal()];
      await sleep(1600);
      if (isDisabled(pubBtn())) throw new Error('Publish button missing or disabled after edit');
      pubBtn().click();
      await waitFor(() => getStatus() === 'Published' && isDisabled(pubBtn()));
      obs.aPub = [getStatus(), isDisabled(discBtn()), Boolean(findBtnWith(EDITED_TITLE_A)), getAlerts()];
      await sleep(300);
    } else if (scenario === 'discard_and_switch') {
      await waitFor(() => findBtnWith(DRAFT_TITLE_B) && findBtnWith(TITLE_C));
      await selectAndWait(DRAFT_TITLE_B, 'Draft', DRAFT_TITLE_B);
      obs.bBefore = [getStatus(), bodyVal()];
      if (isDisabled(discBtn())) throw new Error('Discard button missing or disabled for draft');
      discBtn().click();
      await waitFor(() => getStatus() === 'Published' && titleVal() === PUB_TITLE_B && bodyVal() === PUB_BODY_B);
      obs.bAfter = [getStatus(), titleVal(), bodyVal(), isDisabled(pubBtn()), isDisabled(discBtn())];
      await selectAndWait(TITLE_C, 'Published', TITLE_C);
      obs.c = [getStatus(), bodyVal()];
      await selectAndWait(PUB_TITLE_B, 'Published', PUB_TITLE_B);
      obs.bBack = [getStatus(), bodyVal(), getAlerts()];
      await sleep(300);
    } else if (scenario === 'draft_only_acl') {
      await waitFor(() => findBtnWith(DRAFT_TITLE_D));
      await selectAndWait(DRAFT_TITLE_D, 'Draft', DRAFT_TITLE_D);
      await sleep(400);
      obs.dInit = [getStatus(), isDisabled(pubBtn()), isDisabled(discBtn())];
      if (pubBtn()) pubBtn().click();
      await sleep(300);
      setField(findField(TITLE_RE), EDITED_TITLE_D);
      await sleep(1600);
      obs.dEditedTitle = titleVal();
      if (isDisabled(discBtn())) throw new Error('Discard should be enabled under draft-only ACL');
      discBtn().click();
      await waitFor(() => getStatus() === 'Published' && titleVal() === PUB_TITLE_D);
      obs.dAfter = [getStatus(), titleVal(), getAlerts()];
      await sleep(300);
    } else if (scenario === 'acl_full_twin' || scenario === 'acl_readonly_twin') {
      await waitFor(() => findBtnWith(DRAFT_TITLE_D));
      await selectAndWait(DRAFT_TITLE_D, 'Draft', DRAFT_TITLE_D);
      await sleep(600);
      obs.twin = [Boolean(pubBtn()), Boolean(discBtn()), isDisabled(pubBtn()), isDisabled(discBtn())];
    } else if (scenario === 'publish_error_recovery') {
      await waitFor(() => findBtnWith(DRAFT_TITLE_E));
      await selectAndWait(DRAFT_TITLE_E, 'Draft', DRAFT_TITLE_E);
      await waitFor(() => !isDisabled(pubBtn()));
      obs.eInitAlerts = getAlerts();
      pubBtn().click();
      await waitFor(() => getAlerts().length > 0 && getStatus() === 'Draft' && !isDisabled(pubBtn()));
      obs.afterFail = [getAlerts().length > 0, getStatus(), isDisabled(pubBtn())];
      pubBtn().click();
      await waitFor(() => getStatus() === 'Published' && getAlerts().length === 0);
      obs.afterRetry = [getStatus(), getAlerts(), isDisabled(pubBtn())];
      await sleep(300);
    }
    ok = true;
  } catch (caught: DynamicValue) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    try {
      root?.unmount();
    } catch {}
    await sleep(100);
    await standIn.close();
    dom.window.close();
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }

  return {
    ok,
    error,
    boundaryCaught,
    observations: obs,
    docs,
    recordedActions,
    queryCount: standIn.log.length,
    docFetchCount,
    aclFetchCount,
    authFailures,
    unmatchedRequests,
  };
}
