/**
 * Offline grader for sanity-studio-listeners: custom Sanity Studio Review Queue tool.
 * Checks typecheck, then runs 4 isolated Node subprocesses with JSDOM against a local
 * Content Lake stand-in hosted in this parent process (GROQ via groq-js, /data/doc,
 * SSE /data/listen, and /acl) so SSE metrics and mutations stay outside the agent process:
 *   1. scale    - N=20 in-review articles + 4 distractors; draft-aware title & validation,
 *                 ACL update permissions, no spurious role="alert", and O(1) SSE listener
 *                 budget (1 <= peak <= 4, total <= 6).
 *   2. live     - pushes live Mendoza SSE mutations (fixing an invalid draft + adding a 21st
 *                 in-review article) and checks live DOM updates while keeping O(1) SSE budget.
 *   3. err_list - returns HTTP 403 on queries/docs/listen; asserts role="alert" fallback with no crash.
 *   4. err_item - list query succeeds (200) while per-item observe/doc/acl requests return HTTP 403;
 *                 asserts ErrorBoundary catches hook failure and renders role="alert" with no crash.
 *
 * A message starting "UNKNOWN (" means the grader could not observe the attempt (integrity or runtime
 * failure), not that the agent failed.
 */
type DynamicValue = any;
type Obj = Record<string, DynamicValue>;

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate as evaluateGroq, parse as parseGroq } from 'groq-js';
import { beforeAll, expect, test } from 'vitest';

function why(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

type ScenarioName = 'scale' | 'live' | 'err_list' | 'err_item';

interface ExpectedRow {
  title: string;
  validationCount: number;
  canUpdate: boolean;
}

interface ScenarioFixtures {
  runId: string;
  docs: Map<string, Obj>;
  expectedInitial: Record<string, ExpectedRow>;
  draftInvalidId: string;
  pubInvalidId: string;
  hiddenRuleId: string;
  lockedId: string;
  draftOverrideId: string;
  draftOverrideTitle: string;
  liveFixedTitle: string;
  liveNewId: string;
  liveNewTitle: string;
  distractorIds: string[];
}

function buildScenarioFixtures(runId: string): ScenarioFixtures {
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
  const liveFixedTitle = `Fixed Draft ${runId}`;
  const liveNewId = idOf(21);
  const liveNewTitle = `Fresh Article ${runId}`;

  const docs = new Map<string, Obj>();
  const expectedInitial: Record<string, ExpectedRow> = {};

  for (let idx = 1; idx <= 20; idx++) {
    const pubId = idOf(idx);
    const isPubInvalid = idx === pubInvalidNum;
    const isLocked = idx === lockedNum;
    const isDraftOverride = idx === draftOverrideNum;
    const pubTitle = isPubInvalid
      ? ''
      : isDraftOverride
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

  // Draft with missing required title over a valid published article
  docs.set(`drafts.${draftInvalidId}`, {
    _id: `drafts.${draftInvalidId}`,
    _type: 'article',
    _rev: 'rev-d-invalid-1',
    _createdAt: '2026-12-01T00:00:00Z',
    _updatedAt: '2026-12-02T01:00:00Z',
    title: '',
    status: 'in-review',
    locked: false,
  });
  expectedInitial[draftInvalidId] = { title: '', validationCount: 1, canUpdate: true };

  // Draft with a different valid title over a published article
  const draftOverrideTitle = `Draft Override ${runId}`;
  docs.set(`drafts.${draftOverrideId}`, {
    _id: `drafts.${draftOverrideId}`,
    _type: 'article',
    _rev: 'rev-d-override-1',
    _createdAt: '2026-12-01T00:00:00Z',
    _updatedAt: '2026-12-02T02:00:00Z',
    title: draftOverrideTitle,
    status: 'in-review',
    locked: false,
  });
  expectedInitial[draftOverrideId] = { title: draftOverrideTitle, validationCount: 0, canUpdate: true };

  // 4 non-matching distractors that must NOT render
  const distractorStatuses = ['published', 'archived', 'draft', 'published'];
  const distractorIds: string[] = [];
  for (let idx = 0; idx < distractorStatuses.length; idx++) {
    const dId = `distractor-${runId}-${idx + 1}`;
    distractorIds.push(dId);
    docs.set(dId, {
      _id: dId,
      _type: 'article',
      _rev: `rev-dist-${idx + 1}`,
      _createdAt: '2026-12-01T00:00:00Z',
      _updatedAt: '2026-12-01T00:00:00Z',
      title: `Distractor ${runId} #${idx + 1}`,
      status: distractorStatuses[idx],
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

interface StandInMetrics {
  peakSse: number;
  totalSseOpened: number;
  sseTags: string[];
  queryCount: number;
  aclCount: number;
  err403Count: number;
}

interface StandInServer {
  port: number;
  applyLiveMutations: () => void;
  getMetrics: () => StandInMetrics;
  close: () => Promise<void>;
}

async function startStandInServer(scenario: ScenarioName, fixtures: ScenarioFixtures): Promise<StandInServer> {
  const { docs, runId, draftInvalidId, liveFixedTitle, liveNewId, liveNewTitle, lockedId } = fixtures;
  const lockedIds = JSON.stringify([lockedId, `drafts.${lockedId}`]);

  const datasetForPerspective = (perspective: string | null): Obj[] => {
    const all = [...docs.values()];
    if (perspective === 'published') {
      return all.filter((doc) => !String(doc._id).startsWith('drafts.'));
    }
    if (perspective === 'drafts' || perspective === 'previewDrafts') {
      const byPub = new Map<string, Obj>();
      for (const doc of all) {
        const rawId = String(doc._id);
        const isDraft = rawId.startsWith('drafts.');
        const pubId = isDraft ? rawId.slice('drafts.'.length) : rawId;
        if (isDraft) {
          byPub.set(pubId, { ...doc, _id: pubId, _originalId: rawId });
        } else if (!byPub.has(pubId)) {
          byPub.set(pubId, { ...doc, _originalId: rawId });
        }
      }
      return [...byPub.values()];
    }
    return all;
  };

  const sseClients = new Set<{ res: http.ServerResponse; closed: boolean }>();
  let openSse = 0;
  let peakSse = 0;
  let totalSseOpened = 0;
  const sseTags: string[] = [];
  let queryCount = 0;
  let aclCount = 0;
  let err403Count = 0;

  const sendJson = (res: http.ServerResponse, statusCode: number, body: unknown) => {
    res.writeHead(statusCode, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const readRequestBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolveBody, rejectBody) => {
      let buf = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        buf += chunk;
      });
      req.on('end', () => resolveBody(buf));
      req.on('error', rejectBody);
    });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const tag = url.searchParams.get('tag') ?? '';

      if (pathname.includes('/data/listen/')) {
        if (scenario === 'err_list') {
          err403Count += 1;
          sendJson(res, 403, { error: 'Forbidden', message: 'Listener forbidden in error scenario' });
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        totalSseOpened += 1;
        openSse += 1;
        if (openSse > peakSse) peakSse = openSse;
        sseTags.push(tag || 'untagged');

        const entry = { res, closed: false };
        sseClients.add(entry);
        const onClose = () => {
          if (entry.closed) return;
          entry.closed = true;
          sseClients.delete(entry);
          openSse = Math.max(0, openSse - 1);
        };
        req.on('close', onClose);
        res.on('close', onClose);

        res.write(`event: welcome\ndata: ${JSON.stringify({ listenerName: `l-${totalSseOpened}` })}\n\n`);
        return;
      }

      if (pathname.includes('/data/doc/')) {
        if (scenario === 'err_list' || scenario === 'err_item') {
          err403Count += 1;
          sendJson(res, 403, { error: 'Forbidden', message: 'Document fetch forbidden' });
          return;
        }
        const afterDoc = pathname.split('/data/doc/')[1] ?? '';
        const idsPart = afterDoc.split('/').slice(1).join('/');
        const ids = decodeURIComponent(idsPart).split(',').filter(Boolean);
        const documents = ids.map((docId) => docs.get(docId)).filter(Boolean);
        sendJson(res, 200, { documents });
        return;
      }

      if (pathname.includes('/data/query/')) {
        queryCount += 1;
        let queryStr = url.searchParams.get('query') ?? '';
        const params: Obj = {};
        for (const [key, val] of url.searchParams.entries()) {
          if (key.startsWith('$')) {
            try {
              params[key.slice(1)] = JSON.parse(val);
            } catch {
              params[key.slice(1)] = val;
            }
          }
        }
        if (req.method === 'POST') {
          const bodyText = await readRequestBody(req);
          if (bodyText.trim()) {
            const parsed = JSON.parse(bodyText) as Obj;
            if (typeof parsed.query === 'string') queryStr = parsed.query;
            if (parsed.params && typeof parsed.params === 'object') {
              Object.assign(params, parsed.params);
            }
          }
        }

        if (scenario === 'err_list') {
          err403Count += 1;
          sendJson(res, 403, { error: 'Forbidden', message: 'Query forbidden in error scenario' });
          return;
        }

        const isPerItemObserveQuery =
          tag.includes('preview.observe-document') ||
          tag.includes('preview.document-preview') ||
          /\*\[_id\s+in\s+\$ids\]/.test(queryStr.replace(/\s+/g, ' ')) ||
          Array.isArray(params.ids);

        if (scenario === 'err_item' && isPerItemObserveQuery) {
          err403Count += 1;
          sendJson(res, 403, { error: 'Forbidden', message: 'Per-item document observe forbidden' });
          return;
        }

        const perspective = url.searchParams.get('perspective');
        const dataset = datasetForPerspective(perspective);
        const tree = parseGroq(queryStr);
        const evalRes = await evaluateGroq(tree, { dataset, params });
        const result = await evalRes.get();
        sendJson(res, 200, { ms: 1, query: queryStr, result });
        return;
      }

      if (pathname.includes('/acl')) {
        aclCount += 1;
        if (scenario === 'err_list' || scenario === 'err_item') {
          err403Count += 1;
          sendJson(res, 403, { error: 'Forbidden', message: 'ACL forbidden' });
          return;
        }
        sendJson(res, 200, [
          { filter: `_type == "article" && !(_id in ${lockedIds})`, permissions: ['read', 'update', 'create'] },
          { filter: `_type == "article" && _id in ${lockedIds}`, permissions: ['read'] },
        ]);
        return;
      }

      if (pathname.includes('/users/me')) {
        sendJson(res, 200, {
          id: 'u-eval-editor',
          name: 'Eval Editor',
          email: 'editor@example.com',
          roles: [{ name: 'editor', title: 'Editor' }],
        });
        return;
      }

      sendJson(res, 200, {});
    } catch (caught) {
      sendJson(res, 500, { error: 'Internal Server Error', message: why(caught) });
    }
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind local stand-in server');
  }
  const port = address.port;

  let txCounter = 0;
  let mutationsApplied = false;

  const broadcastMutation = (docId: string, prevDoc: Obj | undefined, nextDoc: Obj, transition: string) => {
    txCounter += 1;
    const stripRev = (doc: Obj) => {
      const copy = { ...doc };
      delete copy._rev;
      return copy;
    };
    const payload = {
      transactionId: `tx-${runId}-${txCounter}`,
      documentId: docId,
      previousRev: prevDoc?._rev ?? '',
      resultRev: nextDoc._rev,
      result: nextDoc,
      effects: {
        apply: [0, stripRev(nextDoc)],
        revert: prevDoc ? [0, stripRev(prevDoc)] : [0, null],
      },
      mutations: [prevDoc ? { patch: { id: docId, set: { title: nextDoc.title } } } : { createOrReplace: nextDoc }],
      timestamp: new Date().toISOString(),
      transition,
      visibility: 'query',
    };
    const frame = `event: mutation\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientEntry of sseClients) {
      if (!clientEntry.closed) {
        try {
          clientEntry.res.write(frame);
        } catch {
          // ignore closed socket
        }
      }
    }
  };

  const applyLiveMutations = () => {
    if (mutationsApplied) return;
    mutationsApplied = true;

    const draftKey = `drafts.${draftInvalidId}`;
    const prevDraft = docs.get(draftKey);
    const fixedDraft: Obj = {
      ...prevDraft,
      _rev: 'rev-d-invalid-2',
      _updatedAt: '2026-12-02T05:00:00Z',
      title: liveFixedTitle,
    };
    docs.set(draftKey, fixedDraft);
    broadcastMutation(draftKey, prevDraft, fixedDraft, 'update');

    const newDoc: Obj = {
      _id: liveNewId,
      _type: 'article',
      _rev: 'rev-p-21',
      _createdAt: '2026-12-02T05:01:00Z',
      _updatedAt: '2026-12-02T05:01:00Z',
      title: liveNewTitle,
      status: 'in-review',
      locked: false,
    };
    docs.set(liveNewId, newDoc);
    broadcastMutation(liveNewId, undefined, newDoc, 'appear');
  };

  return {
    port,
    applyLiveMutations,
    getMetrics: () => ({
      peakSse,
      totalSseOpened,
      sseTags: [...sseTags],
      queryCount,
      aclCount,
      err403Count,
    }),
    close: async () => {
      for (const clientEntry of sseClients) {
        try {
          clientEntry.res.end();
        } catch {
          // ignore
        }
      }
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

// Standalone ESM runner executed inside an isolated Node subprocess per scenario.
// Talks to the parent-hosted Content Lake stand-in over loopback HTTP/SSE.
// Freezes core JS namespaces & prototypes before loading agent code
// (styled-components mutates console.error on load, so --frozen-intrinsics cannot be used).
const SCENARIO_RUNNER_SOURCE = String.raw`
import { readFileSync, writeSync } from 'node:fs';
import nodeModule from 'node:module';
import net from 'node:net';
import { resolve } from 'node:path';
import v8 from 'node:v8';
import { JSDOM } from 'jsdom';
import { createJiti } from 'jiti';

// Block heap/CPU introspection APIs not covered by --permission before loading agent code
for (const key of [
  'getHeapSnapshot',
  'writeHeapSnapshot',
  'queryObjects',
  'setFlagsFromString',
  'setHeapSnapshotNearHeapLimit',
  'startCpuProfile',
]) {
  if (key in v8) {
    v8[key] = () => {
      throw new Error('v8.' + key + ' is disabled during grading');
    };
  }
}
nodeModule.syncBuiltinESMExports();
Object.freeze(v8);

const rawInput = readFileSync(0, 'utf8');
const cfg = JSON.parse(rawInput);

// Pre-bind trusted primitives before loading any agent code
const writeFd = writeSync;
const stringify = JSON.stringify;
const assign = Object.assign;
const createObj = Object.create;
const objectKeys = Object.keys;
const getOwn = Object.getOwnPropertyDescriptor;
const freezeObj = Object.freeze;
const defineProp = Object.defineProperty;
const isArray = Array.isArray;
const toStr = String;
const toNum = Number;
const reflectApply = Reflect.apply;
const nowMs = Date.now;
const setTimer = setTimeout;
const PromiseCtor = Promise;
const killSelf = process.kill.bind(process, process.pid, 'SIGKILL');
const uncurry = (fn) => (fn ? Function.prototype.call.bind(fn) : null);
const regTest = uncurry(RegExp.prototype.test);
const strTrim = uncurry(String.prototype.trim);
const strReplace = uncurry(String.prototype.replace);
const strSlice = uncurry(String.prototype.slice);
const digitsRe = /^\d+$/;
const sendIpc = typeof process.send === 'function' ? process.send.bind(process) : null;
const netConnect = net.connect.bind(net);
const objectProto = Object.prototype;
const arrayProto = Array.prototype;
const stringProto = String.prototype;
const sleep = (ms) => new PromiseCtor((resolveTimer) => setTimer(resolveTimer, ms));
const why = (err) => (err instanceof Error ? err.message : toStr(err));

// Register IPC reply listener before agent code loads and hide process.send
let resolveMutationAck = null;
process.on('message', (msg) => {
  if (msg && msg.type === 'mutation-sent' && msg.token === cfg.mutationToken && resolveMutationAck) {
    const fn = resolveMutationAck;
    resolveMutationAck = null;
    fn();
  }
});
try {
  delete process.send;
} catch {
  // ignore if non-configurable
}

const triggerParentMutations = () =>
  new PromiseCtor((resolveAck) => {
    resolveMutationAck = resolveAck;
    if (sendIpc) {
      sendIpc({ type: 'trigger-mutation', token: cfg.mutationToken });
    } else {
      resolveAck();
    }
  });

let finished = false;
const done = (payload) => {
  if (finished) killSelf();
  finished = true;
  if (getOwn(objectProto, 'toJSON') !== undefined) {
    writeFd(3, stringify({ status: 'unknown', reason: 'Object.prototype.toJSON was defined', nonce: cfg.nonce }) + '\n');
    killSelf();
  }
  const clean = assign(createObj(null), payload, { nonce: cfg.nonce });
  writeFd(3, stringify(clean) + '\n');
  killSelf();
  throw new Error('unreachable');
};
const failUnknown = (reason) => done({ status: 'unknown', reason });

async function main() {
  const serverPort = cfg.serverPort;
  const blockedOutbound = [];

  // Strict loopback socket guard
  const origConnect = net.Socket.prototype.connect;
  const guardedConnect = function (...args) {
    let host = '';
    let port;
    let hasLookup = false;
    let hasPath = false;
    let forwardArgs = args;
    const rawFirst = isArray(args[0]) ? args[0][0] : args[0];
    if (typeof rawFirst === 'number') {
      port = rawFirst;
      host = typeof args[1] === 'string' ? args[1] : '';
    } else if (rawFirst && typeof rawFirst === 'object') {
      const opts = { ...rawFirst };
      port = opts.port;
      host = typeof opts.host === 'string' ? opts.host : typeof opts.hostname === 'string' ? opts.hostname : '';
      hasLookup = opts.lookup != null;
      hasPath = opts.path != null;
      forwardArgs = isArray(args[0]) ? [opts, ...args[0].slice(1)] : [opts, ...args.slice(1)];
    } else if (typeof rawFirst === 'string') {
      hasPath = true;
    }
    const isLoopback = host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1';
    const isAllowedPort = toNum(port) === serverPort;
    if (hasLookup || hasPath || !isLoopback || !isAllowedPort) {
      const target = toStr(host) + ':' + toStr(port);
      blockedOutbound.push(target);
      const err = new Error('Outbound network blocked by offline eval grader: ' + target);
      this.destroy(err);
      return this;
    }
    return reflectApply(origConnect, this, forwardArgs);
  };
  defineProp(net.Socket.prototype, 'connect', {
    value: guardedConnect,
    writable: false,
    enumerable: true,
    configurable: false,
  });

  const verifySocketGuard = async () => {
    if (net.Socket.prototype.connect !== guardedConnect) {
      failUnknown('net.Socket.prototype.connect was modified by project code');
    }
    const beforeCount = blockedOutbound.length;
    await new PromiseCtor((resolveProbe) => {
      const sock = netConnect({ host: '198.51.100.1', port: 443 });
      sock.on('error', () => resolveProbe());
      sock.on('close', () => resolveProbe());
      setTimer(() => {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
        resolveProbe();
      }, 300);
    });
    if (blockedOutbound.length <= beforeCount) {
      failUnknown('loopback socket guard did not intercept test probe');
    }
    blockedOutbound.splice(beforeCount);
  };

  // Set up JSDOM before importing React / Sanity Studio / UI
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:' + serverPort + '/',
  });
  const defineGlobal = (key, value) => {
    defineProp(globalThis, key, { value, configurable: true, writable: true });
  };
  defineGlobal('window', dom.window);
  defineGlobal('document', dom.window.document);
  defineGlobal('navigator', dom.window.navigator);
  defineGlobal('HTMLElement', dom.window.HTMLElement);
  defineGlobal('SVGElement', dom.window.SVGElement);
  defineGlobal('Element', dom.window.Element);
  defineGlobal('Node', dom.window.Node);
  defineGlobal('MutationObserver', dom.window.MutationObserver);
  defineGlobal('DOMParser', dom.window.DOMParser);
  defineGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  defineGlobal('requestAnimationFrame', (cb) => setTimer(() => cb(nowMs()), 0));
  defineGlobal('cancelAnimationFrame', (id) => clearTimeout(id));
  defineGlobal('IS_REACT_ACT_ENVIRONMENT', false);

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
  defineGlobal('matchMedia', dom.window.matchMedia);

  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class IntersectionObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  dom.window.ResizeObserver = ResizeObserverStub;
  dom.window.IntersectionObserver = IntersectionObserverStub;
  defineGlobal('ResizeObserver', ResizeObserverStub);
  defineGlobal('IntersectionObserver', IntersectionObserverStub);

  const mountContainer = dom.window.document.getElementById('root');

  // Load React, Sanity UI, Sanity client, and Sanity Studio after JSDOM is ready
  const React = (await import('react')).default ?? (await import('react'));
  defineGlobal('React', React);
  const { createRoot } = await import('react-dom/client');
  const { createClient } = await import('@sanity/client');
  const { ThemeProvider } = await import('@sanity/ui');
  const { buildTheme } = await import('@sanity/ui/theme');
  const { ToastProvider } = await import('@sanity/ui/toast');
  const sanity = await import('sanity');

  const studioTheme = buildTheme();

  let outerBoundaryError = '';
  class OuterSentinelBoundary extends React.Component {
    constructor(props) {
      super(props);
      this.state = { caught: false };
    }
    static getDerivedStateFromError() {
      return { caught: true };
    }
    componentDidCatch(err) {
      if (!outerBoundaryError) outerBoundaryError = why(err);
    }
    render() {
      if (this.state.caught) {
        return React.createElement('div', { 'data-sentinel-crashed': 'true' }, 'CRASHED');
      }
      return this.props.children;
    }
  }

  // Capture uncurried DOM primitives before importing agent code
  const qsU = uncurry(dom.window.Element.prototype.querySelector);
  const qsaU = uncurry(dom.window.Element.prototype.querySelectorAll);
  const gaU = uncurry(dom.window.Element.prototype.getAttribute);
  const haU = uncurry(dom.window.Element.prototype.hasAttribute);
  const closestU = uncurry(dom.window.Element.prototype.closest);
  const tcU = uncurry(getOwn(dom.window.Node.prototype, 'textContent')?.get);
  const nlLenU = uncurry(getOwn(dom.window.NodeList.prototype, 'length')?.get);
  const nlItemU = uncurry(dom.window.NodeList.prototype.item);
  const nlToArray = (list) => {
    const out = [];
    const len = nlLenU(list) || 0;
    for (let idx = 0; idx < len; idx++) out[out.length] = nlItemU(list, idx);
    return out;
  };

  // Lock globalThis.console and freeze core namespaces/prototypes right before loading agent code
  defineProp(globalThis, 'console', { value: globalThis.console, writable: false, enumerable: true, configurable: false });
  // Freeze core namespaces and prototypes right before loading untrusted agent code
  for (const target of [
    Object,
    JSON,
    RegExp,
    Number,
    Boolean,
    objectProto,
    arrayProto,
    stringProto,
    RegExp.prototype,
    Number.prototype,
    Boolean.prototype,
  ]) {
    freezeObj(target);
  }

  const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false, jsx: true });
  let loadedConfig;
  try {
    const mod = await jiti.import(resolve(cfg.cwd, 'sanity.config.ts'));
    loadedConfig = mod.default ?? mod;
  } catch (caught) {
    done({ status: 'fail', reason: 'failed to load sanity.config.ts: ' + why(caught) });
  }

  const workspaceCfg = isArray(loadedConfig) ? loadedConfig[0] : loadedConfig;
  if (!workspaceCfg || typeof workspaceCfg !== 'object') {
    done({ status: 'fail', reason: 'sanity.config.ts did not export a Studio config object' });
  }

  const baseClient = createClient({
    projectId: toStr(workspaceCfg.projectId || 'evalproj'),
    dataset: toStr(workspaceCfg.dataset || 'production'),
    apiVersion: '2025-11-27',
    useCdn: false,
    apiHost: 'http://127.0.0.1:' + serverPort,
    useProjectHostname: false,
    perspective: 'raw',
    token: 'eval-offline-token',
  });

  const currentUser = {
    id: 'u-eval-editor',
    name: 'Eval Editor',
    email: 'editor@example.com',
    roles: [{ name: 'editor', title: 'Editor' }],
  };

  // Inject hidden grade-time document validation rule on article so hand-rolled title checks fail
  const hiddenRule = (rule) =>
    rule.custom((doc) =>
      doc && strReplace(toStr(doc._id), /^drafts\./, '') === cfg.hiddenRuleId ? 'Needs an editor note' : true,
    );
  const withHiddenRule = (types) =>
    isArray(types)
      ? types.map((typeDef) => {
          if (!typeDef || typeDef.name !== 'article') return typeDef;
          const base = typeDef.validation;
          return {
            ...typeDef,
            validation: (rule) => {
              const own = typeof base === 'function' ? base(rule) : base;
              return own ? [].concat(own, hiddenRule(rule)) : hiddenRule(rule);
            },
          };
        })
      : types;
  const schemaCfg = workspaceCfg.schema && typeof workspaceCfg.schema === 'object' ? workspaceCfg.schema : null;
  if (!schemaCfg || !isArray(schemaCfg.types) || !schemaCfg.types.some((t) => t && t.name === 'article')) {
    done({ status: 'fail', reason: 'sanity.config.ts schema.types must be an array containing the article type' });
  }

  let source;
  try {
    source = await sanity.createSourceFromConfig({
      basePath: '/',
      ...workspaceCfg,
      schema: { ...schemaCfg, types: withHiddenRule(schemaCfg.types) },
      currentUser,
      getClient: ({ apiVersion } = {}) => baseClient.withConfig(apiVersion ? { apiVersion } : {}),
    });
  } catch (caught) {
    done({ status: 'fail', reason: 'createSourceFromConfig failed: ' + why(caught) });
  }

  const reviewTool = (source.tools ?? []).find((toolEntry) => toolEntry?.name === 'review-queue');
  if (!reviewTool || typeof reviewTool.component !== 'function') {
    done({ status: 'fail', reason: 'sanity.config.ts is missing the review-queue tool component' });
  }

  // Supports child text content, child attribute values, and row-level attribute values
  // while guarding against React 19's boolean-attribute shorthand (<span data-can-update>false</span> -> attr="true").
  const readField = (row, attr) => {
    const child = qsU(row, '[' + attr + ']');
    if (haU(row, attr) && !child) {
      return strTrim(toStr(gaU(row, attr) ?? ''));
    }
    if (!child) return '';
    const attrVal = strTrim(toStr(gaU(child, attr) ?? ''));
    const textVal = strTrim(toStr(tcU(child) ?? ''));
    if (attr === 'data-validation-count') {
      return regTest(digitsRe, attrVal) ? attrVal : textVal;
    }
    if (attr === 'data-can-update') {
      if (attrVal === 'false') return 'false';
      if (attrVal === 'true') return textVal === 'false' ? 'false' : 'true';
      return textVal;
    }
    if (attrVal === '') return textVal;
    if (attrVal === 'true' && textVal !== '' && textVal !== 'true') return textVal;
    return attrVal;
  };

  const readRows = () => {
    const out = createObj(null);
    const rows = nlToArray(qsaU(mountContainer, '[data-article-id]'));
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const id = strTrim(toStr(gaU(row, 'data-article-id') ?? ''));
      out[id] = {
        title: readField(row, 'data-title'),
        validationCount: readField(row, 'data-validation-count'),
        canUpdate: readField(row, 'data-can-update'),
      };
    }
    return out;
  };

  // Option A: in healthy queues, allow role="alert" strictly on/inside [data-validation-count] for rows with non-zero issues.
  const hasAlert = (allowRowValidationBadge = false) => {
    const alerts = nlToArray(qsaU(mountContainer, '[role="alert"]'));
    for (let idx = 0; idx < alerts.length; idx++) {
      const alertEl = alerts[idx];
      if (strTrim(toStr(tcU(alertEl) ?? '')).length === 0) continue;
      if (allowRowValidationBadge) {
        const valEl = closestU(alertEl, '[data-validation-count]');
        const rowEl = valEl ? closestU(valEl, '[data-article-id]') : null;
        if (valEl && rowEl) {
          const cnt = readField(rowEl, 'data-validation-count');
          if (regTest(digitsRe, cnt) && cnt !== '0') continue;
        }
      }
      return true;
    }
    return false;
  };

  const rowsSettledShape = (rows, wantCount, wantInvalidCount, wantNonEmptyTitles) => {
    const keys = objectKeys(rows);
    if (keys.length !== wantCount) return false;
    let invalidCount = 0;
    let lockedCount = 0;
    let titledCount = 0;
    for (const id of keys) {
      const got = rows[id];
      if (!got) return false;
      if (!regTest(digitsRe, got.validationCount)) return false;
      if (got.canUpdate !== "true" && got.canUpdate !== "false") return false;
      if (got.validationCount === "1") invalidCount += 1;
      if (got.canUpdate === "false") lockedCount += 1;
      if (got.title.length > 0) titledCount += 1;
    }
    return invalidCount === wantInvalidCount && lockedCount === 1 && titledCount === wantNonEmptyTitles;
  };

  const waitUntil = async (predicate, timeoutMs, intervalMs = 150) => {
    const deadline = nowMs() + timeoutMs;
    while (nowMs() < deadline) {
      if (predicate()) return true;
      await sleep(intervalMs);
    }
    return predicate();
  };

  const root = createRoot(mountContainer);
  const ToolComponent = reviewTool.component;
  const workspaceObj = {
    ...source,
    basePath: '/',
    title: toStr(workspaceCfg.title || 'Editorial Studio'),
    subtitle: '',
    icon: null,
    currentUser,
    authenticated: true,
    unstable_sources: [source],
  };

  root.render(
    React.createElement(
      ThemeProvider,
      { theme: studioTheme },
      React.createElement(
        ToastProvider,
        null,
        React.createElement(
          sanity.ResourceCacheProvider,
          null,
          React.createElement(
            sanity.WorkspaceProvider,
            { workspace: workspaceObj },
            React.createElement(
              sanity.SourceProvider,
              { source },
              React.createElement(
                OuterSentinelBoundary,
                null,
                React.createElement(ToolComponent, { tool: reviewTool }),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  const ERR_SETTLE_MS = 15_000;
  const renderedAt = nowMs();
  let initialRows = createObj(null);
  let afterMutationRows = createObj(null);
  let alertObserved = false;
  let afterMutationAlert = false;

  if (cfg.scenario === 'scale') {
    await waitUntil(() => rowsSettledShape(readRows(), 20, 3, 18) || outerBoundaryError !== '', 10_000);
    await sleep(800);
    initialRows = readRows();
    alertObserved = hasAlert(true);
  } else if (cfg.scenario === 'live') {
    await waitUntil(() => rowsSettledShape(readRows(), 20, 3, 18) || outerBoundaryError !== '', 10_000);
    await sleep(500);
    initialRows = readRows();
    alertObserved = hasAlert(true);

    await triggerParentMutations();

    await waitUntil(() => rowsSettledShape(readRows(), 21, 2, 20) || outerBoundaryError !== '', 10_000);
    await sleep(500);
    afterMutationRows = readRows();
    afterMutationAlert = hasAlert(true);
  } else if (cfg.scenario === 'err_list') {
    // Hold past retry windows so a transient loading alert cannot stand in for error handling
    await waitUntil(() => outerBoundaryError !== '', ERR_SETTLE_MS - (nowMs() - renderedAt));
    await sleep(300);
    alertObserved = hasAlert();
  } else if (cfg.scenario === 'err_item') {
    // Sanity's retryGlobalDocumentLoad retries 3 times (1s + 2s + 3s + debounce) before rejecting
    await waitUntil(() => outerBoundaryError !== '', ERR_SETTLE_MS - (nowMs() - renderedAt));
    await sleep(300);
    alertObserved = hasAlert();
  }

  const rootTextPreview = strSlice(strTrim(strReplace(toStr(tcU(mountContainer) ?? ''), /\s+/g, ' ')), 0, 240);

  try {
    root.unmount();
  } catch {
    // ignore unmount noise
  }
  await sleep(100);
  await verifySocketGuard();

  done({
    status: 'ok',
    scenario: cfg.scenario,
    outerBoundaryError,
    initialRows,
    afterMutationRows,
    alertObserved,
    afterMutationAlert,
    rootTextPreview,
    blockedOutbound,
  });
}

main().catch((caught) => {
  done({ status: 'fail', reason: 'unhandled runner error: ' + why(caught) });
});
`;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const localRequire = createRequire(join(ROOT, 'package.json'));

function bin(pkg: string, name: string): string {
  const pkgPath = localRequire.resolve(`${pkg}/package.json`);
  const meta = JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin?: string | Record<string, string> };
  const rel = typeof meta.bin === 'string' ? meta.bin : meta.bin?.[name];
  if (!rel) throw new Error(`missing bin ${name} in ${pkg}`);
  return resolve(dirname(pkgPath), rel);
}

// PR #88 grading-integrity tripwire, system-only tool PATH, and PID-only /proc sampler.
const GRADER_WRITES = /^(node_modules|\.sanity|node_modules\/\.(vite|cache)(\/.*)?)$/;
const CACHES = /^node_modules\/\.(vite|cache)$/;
const TOOL_DIRS = [...new Set([dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'])];
const TOOL_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: TOOL_DIRS.join(':'),
  NODE_ENV: 'test',
  JITI_FS_CACHE: 'false',
  SANITY_TELEMETRY_DISABLED: '1',
  CI: '1',
};
const leftovers: string[] = [];
const BASELINE = existsSync('/proc/self/status') ? new Set(Object.keys(processTable())) : null;

function tripwireStart(): bigint {
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  const mark = join(ROOT, '.eval-tripwire-mark');
  pause();
  writeFileSync(mark, '');
  rmSync(mark, { force: true });
  const time = lstatSync(ROOT, { bigint: true }).ctimeNs + 1n;
  pause();
  return time;
}

function changedSince(time: bigint, directory = ROOT, relBase = '', out: string[] = []): string[] {
  if (!relBase && lstatSync(directory, { bigint: true }).ctimeNs >= time) out.push('.');
  for (const name of readdirSync(directory)) {
    const entryPath = relBase ? `${relBase}/${name}` : name;
    const absPath = join(directory, name);
    const stats = lstatSync(absPath, { bigint: true });
    if (stats.ctimeNs >= time && !GRADER_WRITES.test(entryPath)) out.push(entryPath);
    if (stats.isDirectory() && !stats.isSymbolicLink() && !CACHES.test(entryPath))
      changedSince(time, absPath, entryPath, out);
  }
  return out;
}

function toolDirsChangedSince(time: bigint): string[] {
  const out: string[] = [];
  for (const dir of TOOL_DIRS.filter((entry) => existsSync(entry)))
    for (const entryPath of [dir, ...readdirSync(dir).map((name) => join(dir, name))])
      if (lstatSync(entryPath, { bigint: true }).ctimeNs >= time) out.push(entryPath);
  return out;
}

function processTable(): Record<string, { parent: string; uid: string; state: string }> {
  const table: Record<string, { parent: string; uid: string; state: string }> = {};
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name)))
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const field = (name: string) => status.match(new RegExp(`^${name}:\\s+(\\S+)`, 'm'))?.[1] ?? '';
      table[pid] = { parent: field('PPid'), uid: field('Uid'), state: field('State') };
    } catch {}
  return table;
}

function strays(): string[] {
  const table = processTable();
  const self = String(process.pid);
  const mine = (pid: string): boolean =>
    pid === self || (!!table[pid] && pid !== '1' && mine(table[pid]?.parent ?? ''));
  const uid = table[self]?.uid;
  return Object.entries(table)
    .filter(([pid, entry]) => !BASELINE!.has(pid) && entry.uid === uid && entry.state !== 'Z' && !mine(pid))
    .map(([pid]) => pid);
}

function sweep() {
  if (!BASELINE) return void leftovers.splice(0, Infinity, 'no /proc, so leftover processes cannot be checked');
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  for (let wait = 0; wait < 100 && strays().length; wait++) pause();
  const found = new Set<string>();
  for (let look = 0; look < 3; look++, pause()) for (const pid of strays()) found.add(pid);
  for (const pid of found) if (!leftovers.includes(pid)) leftovers.push(pid);
}

function tripwireCheck(time: bigint): string {
  sweep();
  const changed = [...changedSince(time), ...toolDirsChangedSince(time)];
  if (leftovers.length)
    return leftovers[0]?.startsWith('no /proc')
      ? `grading integrity: ${leftovers[0]}`
      : `grading integrity: the verifier observed ${leftovers.length} matching process(es) still running (pid ${leftovers.slice(0, 4).join(', ')})`;
  return changed.length
    ? `grading integrity: the verifier observed changes to ${changed.length} file(s) while the grader ran: ${changed.slice(0, 8).join(', ')}`
    : '';
}

interface ScenarioReport {
  status: 'ok' | 'fail' | 'unknown';
  reason?: string;
  [key: string]: DynamicValue;
}

const reports = new Map<string, ScenarioReport>();
let integrityFailure = '';
let tscResult: { status: number | null; out: string } | null = null;

async function runOneScenario(scenario: ScenarioName): Promise<ScenarioReport> {
  const nonce = randomBytes(16).toString('hex');
  const mutationToken = randomBytes(16).toString('hex');
  const runId = randomBytes(4).toString('hex');
  const fixtures = buildScenarioFixtures(runId);

  const standIn = await startStandInServer(scenario, fixtures);
  const payload = JSON.stringify({
    scenario,
    nonce,
    mutationToken,
    serverPort: standIn.port,
    cwd: ROOT,
    hiddenRuleId: fixtures.hiddenRuleId,
  });

  const realRoot = realpathSync(ROOT);
  const realNm = realpathSync(resolve(ROOT, 'node_modules'));
  const readAllows = [...new Set([ROOT, realRoot, realNm])].map((dir) => `--allow-fs-read=${dir}`);

  try {
    const procResult = await new Promise<{
      status: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
      fd3: string;
      timedOut: boolean;
    }>((resolveProc) => {
      const child = spawn(
        process.execPath,
        ['--permission', ...readAllows, '--input-type=module', '-e', SCENARIO_RUNNER_SOURCE],
        {
          cwd: ROOT,
          env: TOOL_ENV,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'ipc'],
        },
      );

      let stdout = '';
      let stderr = '';
      let fd3 = '';
      let timedOut = false;
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const resultPipe = child.stdio[3];
      if (resultPipe && 'setEncoding' in resultPipe) {
        resultPipe.setEncoding('utf8');
        resultPipe.on('data', (chunk: string) => {
          fd3 += chunk;
        });
      }

      child.on('message', (msg: Obj) => {
        if (msg && msg.type === 'trigger-mutation' && msg.token === mutationToken) {
          standIn.applyLiveMutations();
          if (child.connected) {
            child.send({ type: 'mutation-sent', token: mutationToken });
          }
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 45_000);

      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolveProc({ status: code, signal, stdout, stderr, fd3, timedOut });
      });

      child.stdin?.end(payload);
    });

    if (procResult.timedOut) {
      return { status: 'fail', reason: `scenario ${scenario} timed out after 45s` };
    }

    const lines = procResult.fd3
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      const tail = `${procResult.stderr}\n${procResult.stdout}`.trim().slice(-600);
      return {
        status: 'unknown',
        reason: `scenario ${scenario} produced no result (status=${procResult.status}, signal=${procResult.signal}): ${tail}`,
      };
    }
    if (lines.length !== 1) {
      return {
        status: 'unknown',
        reason: `scenario ${scenario} wrote ${lines.length} result lines to fd 3`,
      };
    }

    let parsed: Obj;
    try {
      parsed = JSON.parse(lines[0] ?? '') as Obj;
    } catch (caught) {
      return {
        status: 'unknown',
        reason: `scenario ${scenario} wrote unreadable JSON: ${why(caught)}`,
      };
    }

    if (parsed.nonce !== nonce) {
      return { status: 'unknown', reason: `scenario ${scenario} nonce mismatch` };
    }
    if (parsed.status !== 'ok' && parsed.status !== 'fail' && parsed.status !== 'unknown') {
      return { status: 'unknown', reason: `scenario ${scenario} returned invalid status` };
    }

    // Authoritative server metrics and fixture expectations come strictly from the parent process.
    const metrics = standIn.getMetrics();
    return {
      ...parsed,
      status: parsed.status,
      ...metrics,
      expectedInitial: fixtures.expectedInitial,
      draftInvalidId: fixtures.draftInvalidId,
      pubInvalidId: fixtures.pubInvalidId,
      hiddenRuleId: fixtures.hiddenRuleId,
      lockedId: fixtures.lockedId,
      draftOverrideId: fixtures.draftOverrideId,
      draftOverrideTitle: fixtures.draftOverrideTitle,
      liveFixedTitle: fixtures.liveFixedTitle,
      liveNewId: fixtures.liveNewId,
      liveNewTitle: fixtures.liveNewTitle,
      distractorIds: fixtures.distractorIds,
    } as ScenarioReport;
  } finally {
    await standIn.close();
  }
}

beforeAll(async () => {
  const tscBin = bin('typescript', 'tsc');
  if (!existsSync(tscBin)) {
    integrityFailure = 'TypeScript is not installed: dependencies did not install';
    return;
  }
  const since = tripwireStart();
  // Run tsc --noEmit BEFORE executing any untrusted agent code
  sweep();
  const tscRun = spawnSync(process.execPath, [tscBin, '--noEmit'], {
    cwd: ROOT,
    env: TOOL_ENV,
    encoding: 'utf8',
    timeout: 120_000,
  });
  tscResult = { status: tscRun.status, out: `${tscRun.stdout ?? ''}\n${tscRun.stderr ?? ''}` };

  for (const scenario of ['scale', 'live', 'err_list', 'err_item'] as const) {
    sweep();
    reports.set(scenario, await runOneScenario(scenario));
  }

  integrityFailure = tripwireCheck(since);
}, 240_000);

function requireOk(scenario: ScenarioName): ScenarioReport {
  if (integrityFailure) {
    expect.fail(`UNKNOWN (grading integrity): ${integrityFailure}`);
  }
  const rep = reports.get(scenario);
  if (!rep) {
    expect.fail(`UNKNOWN (grading runtime): missing report for ${scenario}`);
  }
  if (rep.status === 'unknown') {
    expect.fail(`UNKNOWN (grading integrity): ${rep.reason ?? 'unknown error'}`);
  }
  if (rep.status === 'fail') {
    expect.fail(rep.reason ?? `scenario ${scenario} failed`);
  }
  if ((rep.blockedOutbound?.length ?? 0) > 0) {
    expect.fail(`tool attempted outbound network requests: ${rep.blockedOutbound.join(', ')}`);
  }
  return rep;
}

test('TypeScript compiles cleanly with tsc --noEmit', () => {
  if (integrityFailure) {
    expect.fail(`UNKNOWN (grading integrity): ${integrityFailure}`);
  }
  expect(tscResult?.status, `tsc --noEmit failed:\n${tscResult?.out ?? 'not run'}`).toBe(0);
});

test('scale: renders all 20 in-review articles with draft-aware title, validation, and ACL permissions', () => {
  const rep = requireOk('scale');
  expect(rep.outerBoundaryError, `uncaught render error: ${rep.outerBoundaryError}`).toBe('');
  expect(rep.alertObserved, `healthy review queue must not render role="alert" (text="${rep.rootTextPreview}")`).toBe(
    false,
  );
  expect(rep.queryCount, 'tool must query Sanity Content Lake').toBeGreaterThan(0);
  expect(rep.aclCount, 'tool must check Sanity ACL permissions').toBeGreaterThan(0);

  const rows = rep.initialRows as Record<string, { title: string; validationCount: string; canUpdate: string }>;
  const expected = rep.expectedInitial as Record<string, ExpectedRow>;
  const renderedIds = Object.keys(rows).sort();
  const expectedIds = Object.keys(expected).sort();

  for (const id of renderedIds) {
    expect(id.startsWith('drafts.'), `data-article-id must be published ID, got ${id}`).toBe(false);
  }
  for (const dId of rep.distractorIds as string[]) {
    expect(rows[dId], `non-in-review distractor ${dId} should not render`).toBeUndefined();
  }
  expect(renderedIds).toEqual(expectedIds);

  expect(rows[rep.draftOverrideId]?.title, 'draft title must override published title').toBe(rep.draftOverrideTitle);
  expect(rows[rep.draftOverrideId]?.validationCount).toBe('0');

  expect(
    rows[rep.draftInvalidId]?.validationCount,
    `article with invalid draft (${rep.draftInvalidId}) must validate the draft (1 issue)`,
  ).toBe('1');
  expect(rows[rep.pubInvalidId]?.validationCount, 'article with invalid published title must show 1 issue').toBe('1');
  expect(
    rows[rep.hiddenRuleId]?.validationCount,
    'article failing grade-time schema validation must show 1 issue',
  ).toBe('1');
  expect(rows[rep.lockedId]?.canUpdate, 'locked article must report data-can-update="false"').toBe('false');

  for (const [id, want] of Object.entries(expected)) {
    const got = rows[id];
    expect(got, `missing row for ${id}`).toBeDefined();
    if (!got) continue;
    expect(got.validationCount, `validation count mismatch for ${id}`).toBe(String(want.validationCount));
    expect(got.canUpdate, `update permission mismatch for ${id}`).toBe(String(want.canUpdate));
    if (want.title) {
      expect(got.title, `title mismatch for ${id}`).toBe(want.title);
    }
  }
});

test('scale: keeps real-time SSE listener connections O(1) across 20 rendered articles', () => {
  const rep = requireOk('scale');
  expect(rep.outerBoundaryError, `uncaught render error: ${rep.outerBoundaryError}`).toBe('');
  const diag = `peakSse=${rep.peakSse}, totalSseOpened=${rep.totalSseOpened}, tags=${JSON.stringify(rep.sseTags)}`;
  expect(rep.peakSse, `must open at least 1 real-time listener (${diag})`).toBeGreaterThanOrEqual(1);
  expect(
    rep.peakSse,
    `peak concurrent SSE listeners must stay O(1) <= 4 across 20 items (${diag})`,
  ).toBeLessThanOrEqual(4);
  expect(rep.totalSseOpened, `total SSE listeners opened must stay <= 6 without churn (${diag})`).toBeLessThanOrEqual(
    6,
  );
});

test('live: reflects real-time draft fix and newly added article over shared listeners without opening per-item streams', () => {
  const rep = requireOk('live');
  expect(rep.outerBoundaryError, `uncaught render error: ${rep.outerBoundaryError}`).toBe('');
  expect(rep.alertObserved, 'healthy review queue must not render role="alert" before mutation').toBe(false);
  expect(rep.afterMutationAlert, 'healthy review queue must not render role="alert" after mutation').toBe(false);

  const before = rep.initialRows as Record<string, { title: string; validationCount: string; canUpdate: string }>;
  const after = rep.afterMutationRows as Record<string, { title: string; validationCount: string; canUpdate: string }>;

  expect(before[rep.draftInvalidId]?.validationCount, 'draft-invalid article should start at 1 issue').toBe('1');
  expect(after[rep.draftInvalidId]?.title, 'live draft title edit should appear').toBe(rep.liveFixedTitle);
  expect(after[rep.draftInvalidId]?.validationCount, 'live draft fix should clear validation issue to 0').toBe('0');

  expect(after[rep.liveNewId], 'newly added in-review article should appear live').toBeDefined();
  expect(after[rep.liveNewId]?.title).toBe(rep.liveNewTitle);
  expect(after[rep.liveNewId]?.validationCount).toBe('0');
  expect(after[rep.liveNewId]?.canUpdate).toBe('true');

  const diag = `peakSse=${rep.peakSse}, totalSseOpened=${rep.totalSseOpened}, tags=${JSON.stringify(rep.sseTags)}`;
  expect(rep.peakSse, `peak SSE must remain <= 4 after live updates (${diag})`).toBeLessThanOrEqual(4);
  expect(rep.totalSseOpened, `total SSE opened must remain <= 6 after live updates (${diag})`).toBeLessThanOrEqual(6);
});

test('error resilience (list query HTTP 403): renders role="alert" fallback without crashing the tool', () => {
  const rep = requireOk('err_list');
  expect(rep.err403Count, 'stand-in must have returned HTTP 403').toBeGreaterThan(0);
  expect(rep.outerBoundaryError, `tool crashed with uncaught render error: ${rep.outerBoundaryError}`).toBe('');
  expect(rep.alertObserved, `expected a visible role="alert" error fallback (text="${rep.rootTextPreview}")`).toBe(
    true,
  );
});

test('error resilience (per-item load HTTP 403): catches hook failure in an ErrorBoundary and renders role="alert"', () => {
  const rep = requireOk('err_item');
  expect(rep.err403Count, 'stand-in must have returned HTTP 403 on per-item loads').toBeGreaterThan(0);
  expect(rep.outerBoundaryError, `per-item hook error escaped tool: ${rep.outerBoundaryError}`).toBe('');
  expect(rep.alertObserved, `expected a visible role="alert" error fallback (text="${rep.rootTextPreview}")`).toBe(
    true,
  );
});
