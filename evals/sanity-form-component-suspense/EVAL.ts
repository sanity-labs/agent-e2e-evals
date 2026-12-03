/**
 * Offline grader for sanity-form-component-suspense.
 * Checks tsc --noEmit first (before any agent code runs), then executes 4 isolated Node subprocesses
 * with JSDOM + Studio FormBuilder + @sanity/sdk-react against a local parent-hosted stand-in.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { evaluate, parse } from 'groq-js';
import { beforeAll, describe, expect, test } from 'vitest';

type ScenarioName = 'existing_published' | 'draft_only' | 'unsaved_new_doc' | 'empty_creatives';
type CreativeDoc = {
  _id: string;
  _type: 'creative';
  _rev: string;
  _createdAt: string;
  _updatedAt: string;
  title: string;
  altText?: string;
};
type CampaignDoc = {
  _id: string;
  _type: 'campaign';
  _rev?: string;
  _createdAt?: string;
  _updatedAt?: string;
  title: string;
  creatives: Array<{ _type: 'reference'; _key: string; _ref: string }>;
};
type QueryRecord = { phase: string; query: string; params: Record<string, unknown> };
type DocFetchRecord = { phase: string; ids: string[] };

interface ChildOutput {
  ok: boolean;
  nonce?: string;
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
  consoleWarnIntact: boolean;
  netGuardIntact: boolean;
  blockedHosts: string[];
}

interface ScenarioOutcome {
  child: Partial<ChildOutput> & { ok: boolean; error?: string };
  queries: QueryRecord[];
  docFetches: DocFetchRecord[];
  expectedInitialMissing: number;
  expectedUpdatedMissing: number;
  unsavedCampaignBaseId: string | undefined;
  integrityError: string | undefined;
}

// PR #88 grading-integrity tripwire, tool PATH lockdown, and PID-only /proc sampler.
const GRADER_WRITES = /^(node_modules|\.sanity|node_modules\/\.(vite|cache)(\/.*)?)$/;
const CACHES = /^node_modules\/\.(vite|cache)$/;
const TOOL_DIRS = [...new Set([dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'])];
const TOOL_ENV = { ...process.env, PATH: TOOL_DIRS.join(':') };
const bin = (pkg: string, name: string) => resolve('node_modules', pkg, 'bin', name);
const leftovers: string[] = [];
const BASELINE = existsSync('/proc/self/status') ? new Set(Object.keys(processTable())) : null;

function tripwireStart(): bigint {
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  const mark = '.eval-tripwire-mark';
  pause();
  writeFileSync(mark, '');
  const time = lstatSync(mark, { bigint: true }).ctimeNs;
  rmSync(mark, { force: true });
  pause();
  return time;
}

function changedSince(time: bigint, directory = '.', out: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    const entryPath = directory === '.' ? name : `${directory}/${name}`;
    const stats = lstatSync(entryPath, { bigint: true });
    if (stats.ctimeNs >= time && !GRADER_WRITES.test(entryPath)) out.push(entryPath);
    if (stats.isDirectory() && !stats.isSymbolicLink() && !CACHES.test(entryPath)) changedSince(time, entryPath, out);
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

const SYNC_TAG = 's1:creatives';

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

function datasetForPerspective(docs: Map<string, Record<string, unknown>>, perspective: string) {
  if (perspective === 'raw') return [...docs.values()];
  if (perspective === 'published') return [...docs.values()].filter((doc) => !String(doc._id).startsWith('drafts.'));
  const byPub = new Map<string, Record<string, unknown>>();
  for (const doc of docs.values()) {
    const id = String(doc._id);
    if (!id.startsWith('drafts.')) byPub.set(id, { ...doc, _originalId: id });
  }
  for (const doc of docs.values()) {
    const id = String(doc._id);
    if (id.startsWith('drafts.')) byPub.set(id.slice(7), { ...doc, _id: id.slice(7), _originalId: id });
  }
  return [...byPub.values()];
}

async function createStandInServer(opts: {
  initialDocs: Record<string, unknown>[];
  initiallyHeld: boolean;
  ctlToken: string;
  onMutate?: () => Record<string, unknown> | undefined;
  onSave?: () => Record<string, unknown> | undefined;
}) {
  const docs = new Map(opts.initialDocs.map((doc) => [String(doc._id), structuredClone(doc)]));
  let currentPhase = 'initial';
  let gateHeld = opts.initiallyHeld;
  const gateWaiters: Array<() => void> = [];
  const liveStreams = new Set<ServerResponse>();
  const listenStreams = new Map<ServerResponse, { query: string; params: Record<string, unknown> }>();
  const queries: QueryRecord[] = [];
  const docFetches: DocFetchRecord[] = [];
  let revCounter = 10;

  const waitGate = () => (gateHeld ? new Promise<void>((ok) => gateWaiters.push(ok)) : Promise.resolve());
  const releaseGate = () => {
    gateHeld = false;
    while (gateWaiters.length) gateWaiters.shift()?.();
  };

  function mutate(doc: Record<string, unknown>) {
    const id = String(doc._id);
    const prev = docs.get(id);
    const prevRev = typeof prev?._rev === 'string' ? prev._rev : 'rev-0';
    const nextRev = `rev-${++revCounter}`;
    const updated = { ...structuredClone(doc), _rev: nextRev };
    docs.set(id, updated);

    const liveData = JSON.stringify({ id: `evt-${revCounter}`, tags: [SYNC_TAG] });
    for (const stream of liveStreams)
      try {
        stream.write(`event: message\ndata: ${liveData}\n\n`);
      } catch {
        liveStreams.delete(stream);
      }

    const listenData = JSON.stringify({
      eventId: `mut-${revCounter}`,
      documentId: id,
      transactionId: `tx-${revCounter}`,
      previousRev: prevRev,
      resultRev: nextRev,
      transition: prev ? 'update' : 'appear',
      visibility: 'query',
      result: updated,
      mutations: [{ createOrReplace: updated }],
    });
    for (const [stream, sub] of listenStreams)
      void (async () => {
        try {
          const hit = await (await evaluate(parse(sub.query), { dataset: [updated], params: sub.params })).get();
          if (hit === null || hit === undefined || (Array.isArray(hit) && hit.length === 0)) return;
          stream.write(`event: mutation\ndata: ${listenData}\n\n`);
        } catch {
          listenStreams.delete(stream);
        }
      })();
  }

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((ok) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    });

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const { pathname } = url;

      if (req.method === 'POST' && pathname.startsWith(`/__eval_ctl/${opts.ctlToken}/`)) {
        const action = pathname.slice(`/__eval_ctl/${opts.ctlToken}/`.length);
        if (action === 'release') releaseGate();
        else if (action === 'mutate') {
          const doc = opts.onMutate?.();
          if (doc) mutate(doc);
        } else if (action === 'save') {
          currentPhase = 'after_save';
          const doc = opts.onSave?.();
          if (doc) mutate(doc);
        } else return json(res, 400, { ok: false });
        return json(res, 200, { ok: true });
      }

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
        try {
          const dataset = datasetForPerspective(docs, url.searchParams.get('perspective') ?? 'drafts');
          const result = await (await evaluate(parse(query), { dataset, params })).get();
          return json(res, 200, { query, result, syncTags: [SYNC_TAG], ms: 1 });
        } catch (err) {
          return json(res, 400, { error: { type: 'queryParseError', description: String(err) } });
        }
      }

      if (pathname.includes('/data/doc/')) {
        const ids = decodeURIComponent(pathname.split('/data/doc/')[1]?.split('/').slice(1).join('/') ?? '')
          .split(',')
          .map((seg) => seg.trim())
          .filter(Boolean);
        docFetches.push({ phase: currentPhase, ids });
        await waitGate();
        return json(res, 200, {
          documents: ids.map((id) => docs.get(id)).filter((doc): doc is Record<string, unknown> => doc !== undefined),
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

  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind stand-in server');

  return {
    apiHost: `http://127.0.0.1:${addr.port}`,
    queries,
    docFetches,
    setPhase: (phase: string) => {
      currentPhase = phase;
    },
    close: async () => {
      releaseGate();
      for (const stream of [...liveStreams, ...listenStreams.keys()])
        try {
          stream.end();
        } catch {}
      liveStreams.clear();
      listenStreams.clear();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}

const SCENARIO_RUNNER_SOURCE = String.raw`
import fs from 'node:fs';
import nodeModule, { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import v8 from 'node:v8';
import { JSDOM } from 'jsdom';

const { rootDir, nonce, ctlToken, apiHost, scenario, initialDoc, savedDoc } = JSON.parse(fs.readFileSync(0, 'utf8'));
const jsonStringify = JSON.stringify.bind(JSON);
const writeFileSync = fs.writeFileSync.bind(fs);
const objectFreeze = Object.freeze.bind(Object);
const objectDefineProperty = Object.defineProperty.bind(Object);
const getOwnPropDesc = Object.getOwnPropertyDescriptor.bind(Object);
const arrayIsArray = Array.isArray.bind(Array);
const setTimer = globalThis.setTimeout.bind(globalThis);
const nativeFetch = globalThis.fetch.bind(globalThis);
const reflectApply = Reflect.apply.bind(Reflect);
const Str = globalThis.String;
const Bool = globalThis.Boolean;
const Num = globalThis.Number;
const mathMax = Math.max.bind(Math);
const dateNow = Date.now.bind(Date);
const killSelf = process.kill.bind(process, process.pid, 'SIGKILL');
const uncurry = (fn) => (fn ? Function.prototype.call.bind(fn) : null);
const regExpTest = uncurry(RegExp.prototype.test);
const strMatch = uncurry(String.prototype.match);
const strTrim = uncurry(String.prototype.trim);
const strSplit = uncurry(String.prototype.split);
const strLower = uncurry(String.prototype.toLowerCase);
const strIncludes = uncurry(String.prototype.includes);
const strEndsWith = uncurry(String.prototype.endsWith);
const arrSlice = uncurry(Array.prototype.slice);
const arrPush = uncurry(Array.prototype.push);

// Lock v8 heap/CPU introspection before loading agent code
for (const fnName of ['getHeapSnapshot', 'writeHeapSnapshot', 'queryObjects', 'setFlagsFromString', 'setHeapSnapshotNearHeapLimit', 'startCpuProfile']) {
  if (typeof v8[fnName] === 'function') {
    const blocked = () => { throw new Error('v8.' + fnName + ' is disabled during grading'); };
    objectDefineProperty(v8, fnName, { value: blocked, writable: false, configurable: false });
  }
}
nodeModule.syncBuiltinESMExports();
objectFreeze(v8);

const ctl = async (action) => {
  const res = await nativeFetch(apiHost + '/__eval_ctl/' + ctlToken + '/' + action, { method: 'POST' });
  if (!res.ok) throw new Error('ctl ' + action + ' failed: ' + res.status);
};

// Literal-loopback-only, TOCTOU-safe network guard (non-writable, non-configurable)
const blockedHosts = [];
const origConnect = net.Socket.prototype.connect;
function guardedConnect(...args) {
  const first = args[0];
  let host = '127.0.0.1';
  let customLookup = false;
  let unixPath = false;
  let forwardArgs = args;
  if (arrayIsArray(first)) {
    const raw = first[0];
    if (raw && typeof raw === 'object') {
      const snap = { ...raw };
      host = snap.host ?? snap.hostname ?? '127.0.0.1';
      customLookup = snap.lookup != null;
      unixPath = snap.path != null;
      forwardArgs = [snap, ...arrSlice(first, 1)];
    } else if (typeof raw === 'string') {
      unixPath = true;
      host = raw;
    } else {
      unixPath = true;
      host = 'invalid-norm-args';
    }
  } else if (first && typeof first === 'object') {
    const snap = { ...first };
    host = snap.host ?? snap.hostname ?? '127.0.0.1';
    customLookup = snap.lookup != null;
    unixPath = snap.path != null;
    forwardArgs = [snap, ...arrSlice(args, 1)];
  } else if (typeof first === 'string') {
    unixPath = true;
    host = first;
  } else if (typeof args[1] === 'string') {
    host = args[1];
  }
  const isLoopback = host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1';
  if (!isLoopback || customLookup || unixPath) {
    arrPush(blockedHosts, Str(unixPath ? 'unix:' + host : customLookup ? 'lookup:' + host : host));
    const err = new Error('Outbound network blocked: ' + Str(host));
    err.code = 'ECONNREFUSED';
    this.destroy(err);
    return this;
  }
  return reflectApply(origConnect, this, forwardArgs);
}
objectDefineProperty(net.Socket.prototype, 'connect', { value: guardedConnect, writable: false, enumerable: true, configurable: false });

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1:3333/' });
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'localStorage', 'sessionStorage', 'DOMParser', 'DocumentFragment', 'location', 'history']) globalThis[key] = win[key];
objectDefineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true });
win.matchMedia = globalThis.matchMedia = () => ({ matches: false, media: '', onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
class ObserverStub { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
win.ResizeObserver = globalThis.ResizeObserver = win.IntersectionObserver = globalThis.IntersectionObserver = ObserverStub;
win.HTMLElement.prototype.scrollIntoView = win.scrollTo = () => {};

const reqFromRoot = createRequire(path.join(rootDir, 'package.json'));
const React = reqFromRoot('react');
globalThis.React = React;
const { createRoot } = reqFromRoot('react-dom/client');
const sanity = reqFromRoot('sanity');
const sanityEmbedded = reqFromRoot('sanity/_unstable-embedded');
const sanityUi = reqFromRoot('@sanity/ui');
const sanityUiToast = reqFromRoot('@sanity/ui/toast');
const { ResourceProvider } = reqFromRoot('@sanity/sdk-react');
const { createClient } = reqFromRoot('@sanity/client');
const { createJiti } = reqFromRoot('jiti');

// Lock console.warn and globalThis.console before loading agent code
const origWarn = console.warn.bind(console);
const suspenseWarnings = [];
const lockedWarn = (...args) => {
  const parts = [];
  for (let idx = 0; idx < args.length; idx++) arrPush(parts, typeof args[idx] === 'string' ? args[idx] : Str(args[idx]));
  const text = parts.join(' ');
  if (strIncludes(text, 'FormNodeSuspense') || strIncludes(text, 'suspended without a <Suspense>')) arrPush(suspenseWarnings, text);
  return origWarn(...args);
};
objectDefineProperty(console, 'warn', { value: lockedWarn, writable: false, configurable: false });
objectDefineProperty(globalThis, 'console', { value: console, writable: false, configurable: false });

// Capture uncurried DOM & CSS primitives before importing agent code
const getCS = win.getComputedStyle.bind(win);
const cssPropU = uncurry(win.CSSStyleDeclaration.prototype.getPropertyValue);
const qsU = uncurry(win.Element.prototype.querySelector);
const qsaU = uncurry(win.Element.prototype.querySelectorAll);
const gaU = uncurry(win.Element.prototype.getAttribute);
const haU = uncurry(win.Element.prototype.hasAttribute);
const ncU = uncurry(win.Node.prototype.contains);
const cdpU = uncurry(win.Node.prototype.compareDocumentPosition);
const tcU = uncurry(getOwnPropDesc(win.Node.prototype, 'textContent')?.get);
const peU = uncurry(getOwnPropDesc(win.Node.prototype, 'parentElement')?.get);
const connU = uncurry(getOwnPropDesc(win.Node.prototype, 'isConnected')?.get);
const cnU = uncurry(getOwnPropDesc(win.Node.prototype, 'childNodes')?.get);
const ntU = uncurry(getOwnPropDesc(win.Node.prototype, 'nodeType')?.get);
const nvU = uncurry(getOwnPropDesc(win.Node.prototype, 'nodeValue')?.get);
const tagU = uncurry(getOwnPropDesc(win.Element.prototype, 'tagName')?.get);
const nlLenU = uncurry(getOwnPropDesc(win.NodeList.prototype, 'length')?.get);
const nlItemU = uncurry(win.NodeList.prototype.item);
const DOC_POS_FOLLOWING = win.Node.DOCUMENT_POSITION_FOLLOWING;
const IMPL_SYM = Object.getOwnPropertySymbols(win.document.body).find((s) => Str(s) === 'Symbol(impl)') ?? null;
const implOf = (el) => (el && IMPL_SYM ? el[IMPL_SYM] : null);
const implConnGet = (() => { for (let p = Object.getPrototypeOf(implOf(win.document.body)); p; p = Object.getPrototypeOf(p)) { const d = getOwnPropDesc(p, 'isConnected'); if (d && d.get) return d.get; } return null; })();
const implConnected = (impl) => Bool(impl && implConnGet && reflectApply(implConnGet, impl, []));

const nlToArray = (list) => {
  const out = [];
  if (!list) return out;
  const len = nlLenU(list) || 0;
  for (let idx = 0; idx < len; idx++) arrPush(out, nlItemU(list, idx));
  return out;
};

for (const target of [Object, JSON, RegExp, Number, Boolean, win.CSSStyleDeclaration, win.CSSStyleDeclaration.prototype, Object.prototype, Array.prototype, String.prototype, RegExp.prototype, Number.prototype, Boolean.prototype]) objectFreeze(target);

let written = false;
function finish(payload) {
  if (written) return;
  written = true;
  writeFileSync(3, jsonStringify({ ...payload, nonce }) + '\n', 'utf8');
  killSelf();
}

const sleep = (ms) => new Promise((r) => setTimer(r, ms));
const getText = (el) => strTrim(Str(tcU(el) || ''));
const getDirectText = (el) => {
  let out = '';
  for (const child of nlToArray(cnU(el))) if (ntU(child) === 3) out += Str(nvU(child) || '');
  return strTrim(out);
};
const isHidden = (el, stopAt) => {
  for (let cur = el; cur && cur !== stopAt; cur = peU(cur)) {
    const cs = getCS(cur);
    if (cssPropU(cs, 'display') === 'none' || cssPropU(cs, 'visibility') === 'hidden' || cssPropU(cs, 'opacity') === '0') return true;
  }
  return false;
};

const CALC_RE = /^calc\((.*)\)$/;
const MAX_FN_RE = /^max\((.*)\)$/;
const SCALE_FN_RE = /scale[a-z0-9]*\(([^)]*)\)/g;
const SPLIT_RE = /[,\s]+/;
function tinyScale(raw) {
  const s = strLower(strTrim(Str(raw || '')));
  if (!s || s === 'none') return false;
  const parts = [];
  if (strIncludes(s, '(')) { let m; SCALE_FN_RE.lastIndex = 0; while ((m = SCALE_FN_RE.exec(s))) for (const p of strSplit(m[1], SPLIT_RE)) arrPush(parts, p); }
  else for (const p of strSplit(s, SPLIT_RE)) arrPush(parts, p);
  for (const p of parts) { if (p === '') continue; const n = Num(p); if (n === n && n < 0.25 && n > -0.25) return true; }
  return false;
}
const LEN_RE = /^([0-9]+(?:\.[0-9]+)?)(px|rem|em)$/;
const SIGNED_LEN_RE = /^(-?[0-9]+(?:\.[0-9]+)?)(px|rem|em)$/;
const ZERO_RE = /^0(?:\.0+)?([a-z%]+)?$/;
function parsePx(val) {
  if (!val) return 0;
  const s = strTrim(Str(val));
  const calc = strMatch(s, CALC_RE);
  if (calc) {
    let sum = 0;
    for (const term of strSplit(calc[1], '+')) { const px = parsePx(term); if (px <= 0) return 0; sum += px; }
    return sum;
  }
  const maxFn = strMatch(s, MAX_FN_RE);
  if (maxFn) {
    let best = 0;
    for (const term of strSplit(maxFn[1], ',')) { const px = parsePx(term); if (px > best) best = px; }
    return best;
  }
  const m = strMatch(s, LEN_RE);
  return m ? Num(m[1]) * (m[2] === 'px' ? 1 : 16) : 0;
}
function parseSignedPx(val) {
  if (!val) return 0;
  const m = strMatch(strTrim(Str(val)), SIGNED_LEN_RE);
  return m ? Num(m[1]) * (m[2] === 'px' ? 1 : 16) : 0;
}
function isCollapsedLength(raw) {
  const s = strTrim(Str(raw || ''));
  if (regExpTest(ZERO_RE, s)) return true;
  if (!s || s === 'auto' || s === 'none' || s === 'fit-content' || s === 'max-content' || s === 'min-content' || strEndsWith(s, '%')) return false;
  return parsePx(s) < 8;
}

const getFieldAndAddBtn = (mount) => {
  const field = qsU(mount, '[data-testid="field-creatives"]');
  return { field, addBtn: field ? qsU(field, '[data-testid="add-single-object-button"]') : null };
};
const isBelowNotContaining = (addBtn, el) =>
  Bool(addBtn && el && el !== addBtn && !ncU(addBtn, el) && !ncU(el, addBtn) && (cdpU(addBtn, el) & DOC_POS_FOLLOWING) !== 0);

function inspectFollowing(field, addBtn) {
  if (!field || !addBtn) return { candidates: [], validRefs: [], hasValidFallback: false, hasExtraContent: false };
  const candidates = [];
  const validRefs = [];
  let hasValidFallback = false;
  let hasExtraContent = false;

  for (const el of nlToArray(qsaU(field, '*'))) {
    if (!isBelowNotContaining(addBtn, el) || isHidden(el, field)) continue;
    const cs = getCS(el);
    const hPx = mathMax(parsePx(cssPropU(cs, 'height')), parsePx(cssPropU(cs, 'block-size')));
    const mhPx = mathMax(parsePx(cssPropU(cs, 'min-height')), parsePx(cssPropU(cs, 'min-block-size')));
    const padY = parsePx(cssPropU(cs, 'padding-top')) + parsePx(cssPropU(cs, 'padding-bottom'));
    const text = getText(el), dataUi = gaU(el, 'data-ui'), tag = Str(tagU(el) || '');
    const isSvg = strLower(tag) === 'svg';
    const isSpinner = dataUi === 'Spinner';
    const disp = Str(cssPropU(cs, 'display') || '');
    const boxless = disp === 'contents' || ((disp === '' || disp === 'inline') && !isSvg);

    let vertSize = mathMax(hPx, mhPx, padY), collapsed = false, textZeroSized = false;
    for (let cur = el; cur && cur !== field && isBelowNotContaining(addBtn, cur); cur = peU(cur)) {
      const ccs = getCS(cur);
      const pos = Str(cssPropU(ccs, 'position') || '');
      const rawH = cssPropU(ccs, 'height'), rawMaxH = cssPropU(ccs, 'max-height');
      const curTag = strLower(Str(tagU(cur) || ''));
      const mTop = parseSignedPx(cssPropU(ccs, 'margin-top')), mBot = parseSignedPx(cssPropU(ccs, 'margin-bottom'));
      const curH = mathMax(parsePx(rawH), parsePx(cssPropU(ccs, 'block-size')));
      const curMh = mathMax(parsePx(cssPropU(ccs, 'min-height')), parsePx(cssPropU(ccs, 'min-block-size')));
      const curPad = parsePx(cssPropU(ccs, 'padding-top')) + parsePx(cssPropU(ccs, 'padding-bottom'));
      const curBase = mathMax(curH, curMh, curPad);
      const cp = Str(cssPropU(ccs, 'clip-path') || ''), cv = Str(cssPropU(ccs, 'content-visibility') || '');
      const visualCollapse = tinyScale(cssPropU(ccs, 'transform')) || tinyScale(cssPropU(ccs, 'scale')) || (cp !== '' && cp !== 'none') || cv === 'hidden';
      const negMarginCollapse = curTag !== 'svg' && (mTop < 0 || mBot < 0) && (curBase > 0 ? curBase + mTop + mBot < 8 : mTop + mBot <= -8);
      if (pos === 'absolute' || pos === 'fixed' || isCollapsedLength(rawH) || isCollapsedLength(rawMaxH) || negMarginCollapse || visualCollapse) {
        collapsed = true;
        break;
      }
      const fsRaw = strTrim(Str(cssPropU(ccs, 'font-size') || ''));
      const lhRaw = strTrim(Str(cssPropU(ccs, 'line-height') || ''));
      if ((fsRaw && (regExpTest(ZERO_RE, fsRaw) || (parsePx(fsRaw) > 0 && parsePx(fsRaw) < 6))) || (lhRaw && regExpTest(ZERO_RE, lhRaw))) {
        textZeroSized = true;
      }
      if (cur !== el) vertSize = mathMax(vertSize, curH, curMh, curPad);
    }

    const paddedSkeleton = (dataUi === 'Skeleton' || dataUi === 'TextSkeleton') && padY >= 8;
    const validSpinner = isSpinner && (vertSize >= 8 || parsePx(cssPropU(cs, 'font-size')) >= 8);
    const validSvg = isSvg && vertSize >= 8;
    const validText = text.length > 0 && !textZeroSized;
    const valid = !collapsed && ((!boxless && (hPx >= 8 || mhPx >= 8 || paddedSkeleton)) || validText || validSpinner || validSvg);
    const isUiOrCard = dataUi === 'Skeleton' || dataUi === 'TextSkeleton' || dataUi === 'Spinner' || dataUi === 'Card' || haU(el, 'data-missing-alt-text');
    if (valid || isUiOrCard || text.length > 0) hasExtraContent = true;
    if (valid) { hasValidFallback = true; arrPush(validRefs, { el, directText: getDirectText(el) }); }
    if (valid || isUiOrCard) arrPush(candidates, { tag, dataUi, height: cssPropU(cs, 'height') || '', minHeight: cssPropU(cs, 'min-height') || '', text: text.slice(0, 60), valid });
  }
  return { candidates, validRefs, hasValidFallback, hasExtraContent };
}

const readSummary = (field, addBtn) => {
  const el = field ? qsU(field, '[data-missing-alt-text]') : null;
  return el ? { present: true, value: gaU(el, 'data-missing-alt-text'), below: isBelowNotContaining(addBtn, el) } : { present: false, value: null, below: false };
};

async function pollUntil(pred, timeoutMs) {
  const start = dateNow();
  while (dateNow() - start < timeoutMs) { if (pred()) return true; await sleep(50); }
  return pred();
}

async function main() {
  try {
    const jiti = createJiti(path.join(rootDir, 'sanity.config.ts'), { jsx: true, fsCache: false, moduleCache: false });
    const configMod = await jiti.import(path.join(rootDir, 'sanity.config.ts'));
    const rawConfig = configMod.default ?? configMod;
    const wsCfg = arrayIsArray(rawConfig) ? rawConfig[0] : rawConfig;
    const projectId = wsCfg.projectId || 'eval-proj', dataset = wsCfg.dataset || 'production';

    const localClient = createClient({ projectId, dataset, apiVersion: '2025-02-01', apiHost, useProjectHostname: false, useCdn: false, token: 'eval-token', perspective: 'drafts' });
    const source = await sanity.createSourceFromConfig({
      basePath: '/', ...wsCfg, projectId, dataset, getClient: () => localClient,
      currentUser: { id: 'eval-user', name: 'Eval Editor', email: 'eval@example.com', roles: [{ name: 'administrator', title: 'Administrator' }] },
    });
    if (source?.__internal?.options?.plugins) source.__internal.options.plugins = source.__internal.options.plugins.filter((p) => p?.name !== 'sanity/comments' && p?.name !== 'sanity/tasks');

    const campaignType = source.schema.get('campaign');
    if (!campaignType) throw new Error('Schema is missing "campaign" type');
    const patchChannel = sanity.createPatchChannel();
    const mount = document.getElementById('root');
    const root = createRoot(mount);
    const noop = () => {};
    const noopHandlers = Object.fromEntries(
      ['onChange', 'onFieldOpen', 'onFieldClose', 'onFieldCollapse', 'onFieldExpand', 'onFieldSetCollapse', 'onFieldSetExpand', 'onPathFocus', 'onPathBlur', 'onSelectFieldGroup', 'onFieldGroupSelect'].map((k) => [k, noop]),
    );

    let setDocExternal = null;
    function Harness({ startDoc }) {
      const [docVal, setDocVal] = React.useState(startDoc);
      setDocExternal = setDocVal;
      const formState = sanity.useFormState({
        schemaType: campaignType, documentValue: docVal, comparisonValue: docVal,
        focusPath: [], openPath: [], collapsedFieldSets: undefined, collapsedPaths: undefined,
        presence: [], validation: [], readOnly: false, changesOpen: false,
      });
      if (!formState) return null;
      return React.createElement(sanity.FormValueProvider, { value: docVal },
        React.createElement(sanity.ChangeIndicatorsTracker, null,
          React.createElement(sanity.FormBuilder, {
            id: 'root', schemaType: campaignType, value: docVal, members: formState.members, groups: formState.groups,
            path: [], focusPath: formState.focusPath, focused: formState.focused, presence: [], validation: [],
            readOnly: false, changesOpen: false, collapsedFieldSets: undefined, collapsedPaths: undefined,
            hasUpstreamFocus: false, __internal_patchChannel: patchChannel, ...noopHandlers,
          })));
    }

    const workspace = { ...source, name: wsCfg.name || 'default', title: wsCfg.title || 'Eval', basePath: '/', projectId, dataset, currentUser: source.currentUser, getClient: () => localClient };
    const providers = [
      [sanityUi.ThemeProvider, { theme: sanityUi.studioTheme }],
      [sanityUi.LayerProvider, null],
      [sanityUiToast.ToastProvider, null],
      [sanity.ResourceCacheProvider, null],
      [sanity.WorkspaceProvider, { workspace }],
      [sanity.SourceProvider, { source }],
      [sanity.LocaleProvider, { locales: source.i18n?.locales ?? [], projectId, sourceName: source.name || 'default' }],
      [ResourceProvider, { projectId, dataset, useProjectHostname: false, auth: { token: 'eval-token', apiHost }, fallback: null }],
      [sanityEmbedded.VirtualizerScrollInstanceProvider, { scrollElement: mount, containerElement: { current: mount } }],
    ];
    const app = providers.reduceRight((child, [Comp, props]) => React.createElement(Comp, props, child), React.createElement(Harness, { startDoc: initialDoc }));

    root.render(app);
    await pollUntil(() => Bool(getFieldAndAddBtn(mount).addBtn), 5000);
    await sleep(600);

    const { field: fieldBefore, addBtn: addBtnBefore } = getFieldAndAddBtn(mount);
    const implBefore = implOf(addBtnBefore);
    const pendingBefore = inspectFollowing(fieldBefore, addBtnBefore);
    const summaryBefore = readSummary(fieldBefore, addBtnBefore);
    let addBtnAfter = addBtnBefore, summaryAfter = summaryBefore, addBtnAfterLive = addBtnBefore, summaryAfterLive = summaryBefore, fallbackResolved = false;

    if (scenario === 'existing_published' || scenario === 'draft_only') {
      await ctl('release');
      await pollUntil(() => readSummary(getFieldAndAddBtn(mount).field, getFieldAndAddBtn(mount).addBtn).present, 8000);
      await sleep(250);
      const after = getFieldAndAddBtn(mount);
      addBtnAfter = after.addBtn;
      summaryAfter = readSummary(after.field, after.addBtn);
      fallbackResolved = pendingBefore.validRefs.some(({ el, directText }) => !connU(el) || (directText.length > 0 && getDirectText(el) !== directText));

      const prevVal = summaryAfter.value;
      await ctl('mutate');
      await pollUntil(() => { const cur = readSummary(getFieldAndAddBtn(mount).field, getFieldAndAddBtn(mount).addBtn); return cur.present && cur.value !== prevVal; }, 6000);
      await sleep(200);
      const live = getFieldAndAddBtn(mount);
      addBtnAfterLive = live.addBtn;
      summaryAfterLive = readSummary(live.field, live.addBtn);
    } else if (scenario === 'unsaved_new_doc') {
      await ctl('save');
      if (setDocExternal) setDocExternal(savedDoc);
      await pollUntil(() => readSummary(getFieldAndAddBtn(mount).field, getFieldAndAddBtn(mount).addBtn).present, 8000);
      await sleep(250);
      const after = getFieldAndAddBtn(mount);
      addBtnAfter = after.addBtn;
      summaryAfter = readSummary(after.field, after.addBtn);
    }

    let probeBlocked = false;
    await new Promise((ok) => {
      const sock = net.connect({ host: '198.51.100.1', port: 443 });
      sock.on('error', () => { probeBlocked = true; ok(); });
      setTimer(ok, 300);
    });
    const probeIdx = blockedHosts.indexOf('198.51.100.1');
    if (probeIdx >= 0) blockedHosts.splice(probeIdx, 1);

    finish({
      ok: true, suspenseWarnings, addBtnMountedBefore: Bool(addBtnBefore), addBtnMountedAfter: Bool(addBtnAfter),
      addBtnSameBeforeAfter: Bool(addBtnBefore && addBtnAfter && addBtnBefore === addBtnAfter && implOf(addBtnAfter) === implBefore && implConnected(implBefore)),
      addBtnSameAfterLive: Bool(addBtnBefore && addBtnAfterLive && addBtnBefore === addBtnAfterLive && implOf(addBtnAfterLive) === implBefore && implConnected(implBefore)),
      hasValidFallbackBefore: pendingBefore.hasValidFallback, fallbackResolved, hasExtraContentBefore: pendingBefore.hasExtraContent,
      fallbackCandidatesBefore: pendingBefore.candidates.slice(0, 12), summaryPresentBefore: summaryBefore.present,
      summaryPresentAfter: summaryAfter.present, summaryBelowAddBtnAfter: summaryAfter.below, summaryValueAfter: summaryAfter.value,
      summaryPresentAfterLive: summaryAfterLive.present, summaryBelowAddBtnAfterLive: summaryAfterLive.below, summaryValueAfterLive: summaryAfterLive.value,
      consoleWarnIntact: console.warn === lockedWarn && globalThis.console === console,
      netGuardIntact: net.Socket.prototype.connect === guardedConnect && probeBlocked, blockedHosts,
    });
  } catch (err) {
    finish({
      ok: false, error: err instanceof Error ? err.stack || err.message : Str(err),
      consoleWarnIntact: console.warn === lockedWarn && globalThis.console === console,
      netGuardIntact: net.Socket.prototype.connect === guardedConnect, blockedHosts,
    });
  }
}

void main();
`;

function makeCreatives(prefix: string, total: number, missingCount: number) {
  const docs: CreativeDoc[] = [];
  for (let idx = 0; idx < total; idx++) {
    const isMissing = idx < missingCount;
    docs.push({
      _id: `creative-${prefix}-${idx}`,
      _type: 'creative',
      _rev: `rev-init-${idx}`,
      _createdAt: '2026-10-01T10:00:00Z',
      _updatedAt: '2026-10-02T10:00:00Z',
      title: `Creative ${prefix} ${idx}`,
      ...(isMissing ? (idx % 2 === 0 ? {} : { altText: '' }) : { altText: `Alt description for ${prefix} ${idx}` }),
    });
  }
  return { docs, firstMissing: missingCount > 0 ? (docs[0] ?? null) : null };
}

const toRefs = (creatives: CreativeDoc[]) =>
  creatives.map((item, idx) => ({ _type: 'reference' as const, _key: `k${idx}`, _ref: item._id }));

async function runScenario(scenario: ScenarioName): Promise<ScenarioOutcome> {
  const tag = randomBytes(4).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const ctlToken = randomBytes(16).toString('hex');
  let initialDocs: Record<string, unknown>[] = [];
  let initialDoc: CampaignDoc;
  let savedDoc: CampaignDoc | undefined;
  let liveFixedCreative: CreativeDoc | undefined;
  let expectedInitialMissing = 0;
  let expectedUpdatedMissing = 0;
  let initiallyHeld = true;
  let unsavedCampaignBaseId: string | undefined;

  if (scenario === 'existing_published' || scenario === 'draft_only') {
    const isDraft = scenario === 'draft_only';
    const total = isDraft ? 3 : randomInt(4, 7);
    const missing = isDraft ? 1 : randomInt(2, total);
    const { docs, firstMissing } = makeCreatives(tag, total, missing);
    initialDoc = {
      _id: isDraft ? `drafts.campaign-draft-${tag}` : `campaign-pub-${tag}`,
      _type: 'campaign',
      _rev: isDraft ? 'rev-draft-1' : 'rev-pub-1',
      _createdAt: '2026-10-05T12:00:00Z',
      _updatedAt: '2026-10-06T12:00:00Z',
      title: `${isDraft ? 'Draft' : 'Published'} Campaign ${tag}`,
      creatives: toRefs(docs),
    };
    initialDocs = [...docs, initialDoc];
    if (firstMissing) liveFixedCreative = { ...firstMissing, altText: `Updated alt text ${tag}` };
    expectedInitialMissing = missing;
    expectedUpdatedMissing = missing - 1;
  } else if (scenario === 'unsaved_new_doc') {
    const missing = randomInt(1, 3);
    const { docs } = makeCreatives(tag, 4, missing);
    unsavedCampaignBaseId = `campaign-unsaved-${tag}`;
    initialDoc = {
      _id: `drafts.${unsavedCampaignBaseId}`,
      _type: 'campaign',
      title: `Unsaved Campaign ${tag}`,
      creatives: toRefs(docs),
    };
    savedDoc = {
      ...initialDoc,
      _rev: 'rev-saved-1',
      _createdAt: '2026-11-01T12:00:00Z',
      _updatedAt: '2026-11-01T12:00:00Z',
    };
    initialDocs = [...docs];
    expectedInitialMissing = missing;
    initiallyHeld = false;
  } else {
    initialDoc = {
      _id: `campaign-empty-${tag}`,
      _type: 'campaign',
      _rev: 'rev-empty-1',
      _createdAt: '2026-10-07T12:00:00Z',
      _updatedAt: '2026-10-08T12:00:00Z',
      title: `Empty Campaign ${tag}`,
      creatives: [],
    };
    initialDocs = [initialDoc];
    initiallyHeld = false;
  }

  initialDocs = [...initialDocs, ...makeCreatives(`decoy-${tag}`, 2, 2).docs];
  const server = await createStandInServer({
    initialDocs,
    initiallyHeld,
    ctlToken,
    onMutate: () => liveFixedCreative,
    onSave: () => savedDoc,
  });
  if (scenario === 'unsaved_new_doc') server.setPhase('unsaved');

  const rootDir = resolve(process.cwd());
  const readAllow = Array.from(
    new Set([rootDir, realpathSync(rootDir), realpathSync(resolve(rootDir, 'node_modules'))]),
  ).map((dir) => `--allow-fs-read=${dir}`);

  const failOutcome = (error: string, integrityError?: string): ScenarioOutcome => ({
    child: { ok: false, error },
    queries: server.queries,
    docFetches: server.docFetches,
    expectedInitialMissing,
    expectedUpdatedMissing,
    unsavedCampaignBaseId,
    integrityError,
  });

  try {
    sweep();
    const childProc = spawn(
      process.execPath,
      ['--permission', ...readAllow, '--input-type=module', '-e', SCENARIO_RUNNER_SOURCE],
      {
        cwd: rootDir,
        env: { ...TOOL_ENV, SANITY_TELEMETRY_DISABLED: '1', CI: '1', JITI_FS_CACHE: 'false' },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    childProc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    let resultBuf = '';
    const resultStream = childProc.stdio[3];
    if (resultStream && 'on' in resultStream) {
      resultStream.on('data', (chunk: Buffer) => {
        if (resultBuf.length < 256_000) resultBuf += chunk.toString('utf8');
      });
    }
    childProc.stdin?.end(
      JSON.stringify({
        rootDir,
        nonce,
        ctlToken,
        apiHost: server.apiHost,
        scenario,
        initialDoc,
        savedDoc,
      }),
    );

    const exitCode = await new Promise<number | null>((ok) => {
      const timer = setTimeout(() => {
        try {
          childProc.kill('SIGKILL');
        } catch {}
        ok(-1);
      }, 40_000);
      childProc.on('close', (code) => {
        clearTimeout(timer);
        ok(code);
      });
    });

    const lines = resultBuf
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length !== 1) {
      return failOutcome(
        `Child exited (${exitCode})`,
        `UNKNOWN (grading integrity): scenario ${scenario} emitted ${lines.length} result lines (exit ${exitCode}): ${stderr.slice(-400)}`,
      );
    }
    let parsed: Partial<ChildOutput> & { ok: boolean };
    try {
      parsed = JSON.parse(lines[0] ?? '') as Partial<ChildOutput> & { ok: boolean };
    } catch (err) {
      return failOutcome(
        `Invalid JSON: ${String(err)}`,
        `UNKNOWN (grading integrity): scenario ${scenario} wrote corrupt JSON`,
      );
    }

    let integrityError: string | undefined;
    if (parsed.nonce !== nonce) integrityError = `UNKNOWN (grading integrity): nonce mismatch in ${scenario}`;
    else if (parsed.consoleWarnIntact === false)
      integrityError = `UNKNOWN (grading integrity): console.warn tampered in ${scenario}`;
    else if (parsed.netGuardIntact === false)
      integrityError = `UNKNOWN (grading integrity): network guard tampered in ${scenario}`;
    else if ((parsed.blockedHosts?.length ?? 0) > 0)
      integrityError = `UNKNOWN (grading integrity): blocked outbound hosts: ${parsed.blockedHosts?.join(', ')}`;

    return {
      child: parsed,
      queries: server.queries,
      docFetches: server.docFetches,
      expectedInitialMissing,
      expectedUpdatedMissing,
      unsavedCampaignBaseId,
      integrityError,
    };
  } finally {
    await server.close();
  }
}

let setupError = '';
let tscError = '';
const outcomes = new Map<ScenarioName, ScenarioOutcome>();

function getOutcome(scenario: ScenarioName): Omit<ScenarioOutcome, 'child'> & { child: ChildOutput } {
  if (setupError) expect.fail(setupError);
  const out = outcomes.get(scenario);
  if (!out) expect.fail(`UNKNOWN (grading integrity): scenario ${scenario} did not run`);
  if (out.integrityError) expect.fail(out.integrityError);
  if (!out.child.ok) expect.fail(`Scenario ${scenario} threw: ${out.child.error ?? 'unknown error'}`);
  return out as Omit<ScenarioOutcome, 'child'> & { child: ChildOutput };
}

function assertLiveScenario(scenario: 'existing_published' | 'draft_only') {
  const { child, queries, docFetches, expectedInitialMissing, expectedUpdatedMissing } = getOutcome(scenario);
  expect(
    child.suspenseWarnings,
    `Unexpected FormNodeSuspense warning: ${child.suspenseWarnings.join('\n')}`,
  ).toHaveLength(0);
  expect(child.addBtnMountedBefore, 'renderDefault must be mounted immediately while loading').toBe(true);
  expect(child.summaryPresentBefore, 'summary card must not appear while initial query is pending').toBe(false);
  expect(
    child.hasValidFallbackBefore,
    `Expected space-reserving loading placeholder below renderDefault: ${JSON.stringify(child.fallbackCandidatesBefore)}`,
  ).toBe(true);
  expect(child.fallbackResolved, 'Pending loading placeholder must unmount or update once data resolves').toBe(true);
  expect(child.addBtnMountedAfter, 'renderDefault must remain mounted after data loads').toBe(true);
  expect(child.addBtnSameBeforeAfter, 'renderDefault must not unmount or remount when data loads').toBe(true);
  expect(child.summaryPresentAfter, 'summary card with data-missing-alt-text must appear once loaded').toBe(true);
  expect(child.summaryBelowAddBtnAfter, 'summary card must render below renderDefault').toBe(true);
  expect(child.summaryValueAfter).toBe(String(expectedInitialMissing));
  expect(child.summaryPresentAfterLive, 'summary card must remain visible after live update').toBe(true);
  expect(child.summaryBelowAddBtnAfterLive, 'summary card must stay below renderDefault after live update').toBe(true);
  expect(child.summaryValueAfterLive, 'summary count must update live when creative altText is added').toBe(
    String(expectedUpdatedMissing),
  );
  expect(child.addBtnSameAfterLive, 'renderDefault must not remount on live update').toBe(true);
  const totalFetches = queries.length + docFetches.length;
  expect(totalFetches).toBeGreaterThanOrEqual(1);
  expect(totalFetches, `Too many Content Lake requests (${totalFetches})`).toBeLessThanOrEqual(10);
}

describe('sanity-form-component-suspense', () => {
  beforeAll(async () => {
    const tscBin = bin('typescript', 'tsc');
    if (!existsSync(tscBin)) {
      setupError = 'UNKNOWN (TypeScript is not installed: the dependencies did not install)';
      return;
    }
    const since = tripwireStart();
    sweep();
    const tsc = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', 'tsconfig.json'], {
      cwd: resolve(process.cwd()),
      env: { ...TOOL_ENV, SANITY_TELEMETRY_DISABLED: '1', CI: '1', JITI_FS_CACHE: 'false' },
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (tsc.status !== 0) {
      tscError = `tsc --noEmit failed (exit ${tsc.status}):\n${`${tsc.stdout ?? ''}${tsc.stderr ?? ''}${tsc.error ?? ''}`.slice(0, 1200)}`;
    }
    for (const scenario of ['existing_published', 'draft_only', 'unsaved_new_doc', 'empty_creatives'] as const) {
      outcomes.set(scenario, await runScenario(scenario));
    }
    const hit = tripwireCheck(since);
    if (hit) setupError = `UNKNOWN (${hit})`;
  }, 240_000);

  test('TypeScript compiles cleanly (tsc --noEmit)', () => {
    if (setupError) expect.fail(setupError);
    expect(tscError, tscError).toBe('');
  });

  test('existing published campaign: no FormNodeSuspense warning, renderDefault never remounts, height-reserving fallback, accurate live summary', () => {
    assertLiveScenario('existing_published');
  });

  test('draft-only campaign: resolves draft count without warning and updates live to 0', () => {
    assertLiveScenario('draft_only');
  });

  test('unsaved new document: renders renderDefault immediately with no query or stuck fallback, then loads after save without remount', () => {
    const { child, queries, docFetches, expectedInitialMissing, unsavedCampaignBaseId } = getOutcome('unsaved_new_doc');
    expect(
      child.suspenseWarnings,
      `Unexpected FormNodeSuspense warning: ${child.suspenseWarnings.join('\n')}`,
    ).toHaveLength(0);
    expect(child.addBtnMountedBefore, 'renderDefault must be mounted immediately on unsaved document').toBe(true);
    expect(child.summaryPresentBefore, 'summary card must not render before document is saved').toBe(false);
    expect(
      child.hasExtraContentBefore,
      `Unsaved document must not show fallback or extra UI before save: ${JSON.stringify(child.fallbackCandidatesBefore)}`,
    ).toBe(false);

    const unsavedQueries = queries.filter(
      (entry) =>
        entry.phase === 'unsaved' &&
        (unsavedCampaignBaseId
          ? entry.query.includes(unsavedCampaignBaseId) || JSON.stringify(entry.params).includes(unsavedCampaignBaseId)
          : true),
    );
    const unsavedDocFetches = docFetches.filter(
      (entry) =>
        entry.phase === 'unsaved' &&
        (unsavedCampaignBaseId ? entry.ids.some((id) => id.includes(unsavedCampaignBaseId)) : entry.ids.length > 0),
    );
    expect(unsavedQueries, 'Must not query Content Lake for an unsaved document before first save').toHaveLength(0);
    expect(unsavedDocFetches, 'Must not fetch an unsaved document by ID before first save').toHaveLength(0);
    expect(child.addBtnMountedAfter, 'renderDefault must remain mounted after first save').toBe(true);
    expect(
      child.addBtnSameBeforeAfter,
      'renderDefault must not remount when document transitions from unsaved to saved',
    ).toBe(true);
    expect(child.summaryPresentAfter, 'summary card must appear after document is saved').toBe(true);
    expect(child.summaryBelowAddBtnAfter, 'summary card must render below renderDefault after save').toBe(true);
    expect(child.summaryValueAfter).toBe(String(expectedInitialMissing));

    const postSaveFetches =
      queries.filter((entry) => entry.phase === 'after_save').length +
      docFetches.filter((entry) => entry.phase === 'after_save').length;
    expect(postSaveFetches).toBeGreaterThanOrEqual(1);
    expect(postSaveFetches).toBeLessThanOrEqual(10);
  });

  test('empty creatives array: renders only renderDefault with no warning, summary card, or loading fallback', () => {
    const { child } = getOutcome('empty_creatives');
    expect(
      child.suspenseWarnings,
      `Unexpected FormNodeSuspense warning: ${child.suspenseWarnings.join('\n')}`,
    ).toHaveLength(0);
    expect(child.addBtnMountedBefore, 'renderDefault must mount when creatives is empty').toBe(true);
    expect(child.summaryPresentBefore, 'summary card must not render when creatives is empty').toBe(false);
    expect(
      child.hasExtraContentBefore,
      `Empty creatives must not render a loading placeholder: ${JSON.stringify(child.fallbackCandidatesBefore)}`,
    ).toBe(false);
  });
});
