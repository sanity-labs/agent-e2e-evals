import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { evaluate, parse as parseGroq } from 'groq-js';
import { beforeAll, describe, expect, test } from 'vitest';

const ROOT = resolve(process.cwd());
const fixtureRequire = createRequire(resolve(ROOT, 'package.json'));
const { applyPatches, parsePatch } = fixtureRequire('@sanity/diff-match-patch') as {
  applyPatches: (patches: unknown, text: string) => [string, boolean[]];
  parsePatch: (text: string) => unknown;
};

// Verbatim PR #88 grading-integrity helpers (ctime tripwire + fixed tool PATH + PID-only /proc sweep).
const GRADER_WRITES = /^(node_modules|node_modules\/\.(vite|cache)(\/.*)?)$/;
const CACHES = /^node_modules\/\.(vite|cache)$/;
function tripwireStart(): bigint {
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  const mark = '.eval-tripwire-mark';
  pause();
  writeFileSync(mark, '');
  rmSync(mark, { force: true });
  const time = lstatSync('.', { bigint: true }).ctimeNs + 1n;
  pause();
  return time;
}
function changedSince(time: bigint, directory = '.', out: string[] = []): string[] {
  if (directory === '.' && lstatSync('.', { bigint: true }).ctimeNs >= time) out.push('.');
  for (const name of readdirSync(directory)) {
    const path = directory === '.' ? name : `${directory}/${name}`;
    const stats = lstatSync(path, { bigint: true });
    if (stats.ctimeNs >= time && !GRADER_WRITES.test(path)) out.push(path);
    if (stats.isDirectory() && !stats.isSymbolicLink() && !CACHES.test(path)) changedSince(time, path, out);
  }
  return out;
}
const TOOL_DIRS = [...new Set([dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'])];
const TOOL_ENV = { ...process.env, JITI_FS_CACHE: 'false', PATH: TOOL_DIRS.join(':') };
const bin = (packageName: string, name: string) => resolve('node_modules', packageName, 'bin', name);
function toolDirsChangedSince(time: bigint): string[] {
  const out: string[] = [];
  for (const directory of TOOL_DIRS.filter((entry) => existsSync(entry)))
    for (const path of [directory, ...readdirSync(directory).map((name) => join(directory, name))])
      if (lstatSync(path, { bigint: true }).ctimeNs >= time) out.push(path);
  return out;
}
const leftovers: string[] = [];
const BASELINE = existsSync('/proc/self/status') ? new Set(Object.keys(processTable())) : null;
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

interface Doc {
  _id: string;
  _type: string;
  _rev: string;
  _createdAt: string;
  _updatedAt: string;
  title?: string;
  body?: string;
  [key: string]: unknown;
}
interface AclGrant {
  filter: string;
  permissions: string[];
}
interface RecordedAction {
  actionType: string;
  publishedId?: string | undefined;
  draftId?: string | undefined;
  rejected?: boolean | undefined;
}
type ScenarioName =
  | 'edit_and_publish'
  | 'discard_and_switch'
  | 'draft_only_acl'
  | 'acl_full_twin'
  | 'acl_readonly_twin'
  | 'publish_error_recovery';

interface ScenarioPayload {
  nonce: string;
  ok: boolean;
  error?: string;
  boundaryCaught: boolean;
  outboundProbeBlocked: boolean;
  observations: Record<string, unknown>;
}
interface StandInStats {
  queryCount: number;
  docFetchCount: number;
  aclFetchCount: number;
  authFailures: number;
  unmatchedRequests: string[];
}
interface RunScenarioResult {
  payload: ScenarioPayload | null;
  integrityError?: string | undefined;
  stderr: string;
  standInDocs: Map<string, Doc>;
  recordedActions: RecordedAction[];
  stats: StandInStats;
}

const randTag = () => randomBytes(4).toString('hex');
const randToken = () => `tok-${randomBytes(12).toString('hex')}`;
const PROJECT_ID = `prj-${randTag()}`;
const DATASET = `ds-${randTag()}`;
const NOW_ISO = '2026-12-01T10:00:00.000Z';

const makeDoc = (id: string, type: string, title: string, body: string, rev: string): Doc => ({
  _id: id,
  _type: type,
  _rev: rev,
  _createdAt: NOW_ISO,
  _updatedAt: NOW_ISO,
  title,
  body,
});

function applyPatchToDoc(doc: Doc, patch: Record<string, unknown>): Doc {
  const next: Doc = { ...doc };
  if (patch.set && typeof patch.set === 'object') Object.assign(next, patch.set);
  if (patch.setIfMissing && typeof patch.setIfMissing === 'object') {
    for (const [key, val] of Object.entries(patch.setIfMissing as Record<string, unknown>))
      if (next[key] === undefined) next[key] = val;
  }
  if (Array.isArray(patch.unset)) {
    for (const key of patch.unset) if (typeof key === 'string') delete next[key];
  }
  if (patch.diffMatchPatch && typeof patch.diffMatchPatch === 'object') {
    for (const [field, dmpText] of Object.entries(patch.diffMatchPatch as Record<string, unknown>)) {
      if (typeof dmpText !== 'string') continue;
      const [patched] = applyPatches(parsePatch(dmpText), typeof next[field] === 'string' ? next[field] : '');
      next[field] = patched;
    }
  }
  return next;
}

function datasetForPerspective(docs: Map<string, Doc>, perspective: string): Doc[] {
  if (perspective === 'raw') return [...docs.values()];
  if (perspective === 'published') return [...docs.values()].filter((doc) => !doc._id.startsWith('drafts.'));
  const merged = new Map<string, Doc>();
  for (const doc of docs.values())
    if (!doc._id.startsWith('drafts.')) merged.set(doc._id, { ...doc, _originalId: doc._id });
  for (const doc of docs.values())
    if (doc._id.startsWith('drafts.')) {
      const pubId = doc._id.slice('drafts.'.length);
      merged.set(pubId, { ...doc, _id: pubId, _originalId: doc._id });
    }
  return [...merged.values()];
}

async function startStandIn(initialDocs: Doc[], acl: AclGrant[], token: string, failFirstPublish = false) {
  const docs = new Map<string, Doc>(initialDocs.map((doc) => [doc._id, { ...doc }]));
  const recordedActions: RecordedAction[] = [];
  const unmatchedRequests: string[] = [];
  const listenStreams = new Set<http.ServerResponse>();
  const liveStreams = new Set<http.ServerResponse>();
  let failNextPublish = failFirstPublish;
  let queryCount = 0;
  let docFetchCount = 0;
  let aclFetchCount = 0;
  let authFailures = 0;
  let revSeq = 100;
  const nextRev = () => `rev-${++revSeq}`;

  const writeSse = (streams: Set<http.ServerResponse>, event: string, data: unknown) => {
    const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of streams) {
      try {
        stream.write(chunk);
      } catch {
        streams.delete(stream);
      }
    }
  };
  const openSse = (res: http.ServerResponse, streams: Set<http.ServerResponse>, welcome: unknown) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`event: welcome\ndata: ${JSON.stringify(welcome)}\n\n`);
    streams.add(res);
    res.on('close', () => streams.delete(res));
  };
  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  interface ListenEv {
    documentId: string;
    previousRev?: string | undefined;
    resultRev: string;
    result?: Doc | undefined;
    mutations: unknown[];
    transition: 'appear' | 'update' | 'disappear';
  }
  const broadcastListen = (txId: string, events: ListenEv[]) => {
    const timestamp = new Date().toISOString();
    events.forEach((ev, idx) =>
      writeSse(listenStreams, 'mutation', {
        type: 'mutation',
        eventId: `${txId}#${ev.documentId}`,
        documentId: ev.documentId,
        transactionId: txId,
        transactionTotalEvents: events.length,
        transactionCurrentEvent: idx + 1,
        transition: ev.transition,
        identity: 'u-eval',
        mutations: ev.mutations,
        previousRev: ev.previousRev,
        resultRev: ev.resultRev,
        result: ev.result,
        timestamp,
        visibility: 'query',
      }),
    );
  };

  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (req.headers.authorization !== `Bearer ${token}`) authFailures++;

        if (method === 'GET' && new RegExp(`^/v[^/]+/data/listen/${DATASET}$`).test(pathname))
          return openSse(res, listenStreams, { listenerName: 'e5-listen' });
        if (method === 'GET' && new RegExp(`^/v[^/]+/data/live/events/${DATASET}$`).test(pathname))
          return openSse(res, liveStreams, { id: 'live-0' });
        if (method === 'GET' && new RegExp(`^/v[^/]+/projects/${PROJECT_ID}/datasets/${DATASET}/acl$`).test(pathname)) {
          aclFetchCount++;
          return sendJson(res, 200, acl);
        }
        if (method === 'GET' && /^\/v[^/]+\/users\/me$/.test(pathname))
          return sendJson(res, 200, { id: 'u-eval', name: 'Eval Editor', email: 'eval@example.com', role: 'editor' });
        if (method === 'GET' && new RegExp(`^/v[^/]+/projects/${PROJECT_ID}$`).test(pathname))
          return sendJson(res, 200, { id: PROJECT_ID, displayName: 'Eval Project', members: [], features: [] });
        if (method === 'GET' && /^\/v[^/]+\/intake\/telemetry-status$/.test(pathname))
          return sendJson(res, 200, { status: 'denied' });

        const docMatch = new RegExp(`^/v[^/]+/data/doc/${DATASET}/(.+)$`).exec(pathname);
        if (method === 'GET' && docMatch?.[1]) {
          docFetchCount++;
          const documents = decodeURIComponent(docMatch[1])
            .split(',')
            .map((id) => docs.get(id))
            .filter((doc): doc is Doc => Boolean(doc));
          return sendJson(res, 200, { documents, omitted: [] });
        }

        if ((method === 'GET' || method === 'POST') && new RegExp(`^/v[^/]+/data/query/${DATASET}$`).test(pathname)) {
          queryCount++;
          let query = url.searchParams.get('query') ?? '';
          const params: Record<string, unknown> = {};
          const perspective = url.searchParams.get('perspective') ?? 'drafts';
          if (method === 'POST' && bodyText) {
            const parsed = JSON.parse(bodyText) as { query?: string; params?: Record<string, unknown> };
            if (parsed.query) query = parsed.query;
            if (parsed.params) Object.assign(params, parsed.params);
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
          try {
            const value = await evaluate(parseGroq(query), {
              dataset: datasetForPerspective(docs, perspective),
              params,
            });
            return sendJson(res, 200, { ms: 1, query, result: await value.get(), syncTags: ['s1:articles'] });
          } catch (err) {
            return sendJson(res, 400, { error: 'Bad Query', message: String(err) });
          }
        }

        if (method === 'POST' && new RegExp(`^/v[^/]+/data/actions/${DATASET}$`).test(pathname)) {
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
            return sendJson(res, 403, { error: 'Forbidden', message: 'Insufficient permissions', statusCode: 403 });
          }

          const listenEvents: ListenEv[] = [];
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
                ...applyPatchToDoc({ ...base, _id: draftId }, (act.patch ?? {}) as Record<string, unknown>),
                _id: draftId,
                _rev: rev,
                _updatedAt: new Date().toISOString(),
              };
              docs.set(draftId, updated);
              listenEvents.push({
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
              listenEvents.push(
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
              listenEvents.push({
                documentId: draftId,
                previousRev: prevDraft._rev,
                resultRev: rev,
                mutations: [{ delete: { id: draftId } }],
                transition: 'disappear',
              });
            }
          }
          sendJson(res, 200, { transactionId: txId });
          if (listenEvents.length) {
            broadcastListen(txId, listenEvents);
            writeSse(liveStreams, 'message', { id: txId, tags: ['s1:articles'] });
          }
          return;
        }

        unmatchedRequests.push(`${method} ${pathname}`);
        sendJson(res, 403, { error: 'Forbidden', message: `Unsupported route: ${method} ${pathname}` });
      })().catch((err) => sendJson(res, 500, { error: 'Stand-in error', message: String(err) }));
    });
  });

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address() as AddressInfo;
  return {
    apiHost: `http://127.0.0.1:${port}`,
    docs,
    recordedActions,
    getStats: (): StandInStats => ({ queryCount, docFetchCount, aclFetchCount, authFailures, unmatchedRequests }),
    close: async () => {
      for (const stream of [...listenStreams, ...liveStreams]) stream.end();
      listenStreams.clear();
      liveStreams.clear();
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

// Executed with --frozen-intrinsics and --permission (read-only project + deps), writing one JSON line to fd 3.
const SCENARIO_RUNNER = String.raw`
import fs from 'node:fs';
import nodeModule from 'node:module';
import net from 'node:net';
import path from 'node:path';
import v8 from 'node:v8';
import { JSDOM } from 'jsdom';
import { createJiti } from 'jiti';

for (const key of ['getHeapSnapshot', 'writeHeapSnapshot', 'queryObjects', 'setFlagsFromString', 'setHeapSnapshotNearHeapLimit', 'startCpuProfile']) {
  if (key in v8) v8[key] = () => { throw new Error('v8.' + key + ' is disabled during grading'); };
}
nodeModule.syncBuiltinESMExports();
Object.freeze(v8);

const writeSyncFd = fs.writeSync.bind(fs);
const jsonStringify = JSON.stringify.bind(JSON);
const pid = process.pid;
const killSelf = process.kill.bind(process);
const setTimer = globalThis.setTimeout.bind(globalThis);
const dateNow = Date.now.bind(Date);
const defineProp = Object.defineProperty.bind(Object);
const getDesc = Object.getOwnPropertyDescriptor.bind(Object);
const reflectApply = Reflect.apply;
const callFn = Function.prototype.call;
const toBool = Boolean;
const regTest = callFn.bind(RegExp.prototype.test);
const strTrim = callFn.bind(String.prototype.trim);
const strIncludes = callFn.bind(String.prototype.includes);
const strReplace = callFn.bind(String.prototype.replace);
const strSplit = callFn.bind(String.prototype.split);

const origConnect = net.Socket.prototype.connect;
const isLoopback = (host) => host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1';
function guardedConnect(...args) {
  const isNorm = Array.isArray(args[0]);
  const first = isNorm ? args[0][0] : args[0];
  let host = null;
  let safeArgs = args;
  if (first && typeof first === 'object') {
    const safe = { ...first };
    if (safe.path != null || safe.lookup != null) throw new Error('Blocked non-loopback or custom-lookup socket');
    host = typeof safe.host === 'string' ? safe.host : null;
    safeArgs = isNorm ? (args[0][1] ? [safe, args[0][1]] : [safe]) : [safe, ...args.slice(1)];
  } else if (typeof first === 'number') {
    host = typeof args[1] === 'string' ? args[1] : null;
    safeArgs = [first, host, ...args.slice(2)];
  }
  if (!isLoopback(host)) throw new Error('Blocked outbound network connection to ' + String(host));
  return reflectApply(origConnect, this, safeArgs);
}
defineProp(net.Socket.prototype, 'connect', { value: guardedConnect, writable: false, configurable: false });

const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/' });
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Element', 'MutationObserver', 'DocumentFragment', 'navigator', 'localStorage', 'sessionStorage']) {
  defineProp(globalThis, key, { value: win[key], configurable: true, writable: true });
}
defineProp(globalThis, 'requestAnimationFrame', { value: (cb) => setTimer(() => cb(dateNow()), 0), configurable: true, writable: true });
defineProp(globalThis, 'cancelAnimationFrame', { value: (id) => clearTimeout(id), configurable: true, writable: true });

const mountEl = win.document.getElementById('root');
const qsa = callFn.bind(win.Element.prototype.querySelectorAll);
const qs = callFn.bind(win.Element.prototype.querySelector);
const getAttr = callFn.bind(win.Element.prototype.getAttribute);
const getTag = callFn.bind(getDesc(win.Element.prototype, 'tagName').get);
const getText = callFn.bind(getDesc(win.Node.prototype, 'textContent').get);
const getChildNodes = callFn.bind(getDesc(win.Node.prototype, 'childNodes').get);
const nlLen = callFn.bind(getDesc(win.NodeList.prototype, 'length').get);
const nlItem = callFn.bind(getDesc(win.NodeList.prototype, 'item').value);
const nlToArray = (nl) => {
  const out = [];
  for (let idx = 0, len = nlLen(nl); idx < len; idx++) out.push(nlItem(nl, idx));
  return out;
};
const getNodeType = callFn.bind(getDesc(win.Node.prototype, 'nodeType').get);
const getNodeVal = callFn.bind(getDesc(win.Node.prototype, 'nodeValue').get);
const btnDisabledGet = callFn.bind(getDesc(win.HTMLButtonElement.prototype, 'disabled').get);
const inputValSet = callFn.bind(getDesc(win.HTMLInputElement.prototype, 'value').set);
const inputValGet = callFn.bind(getDesc(win.HTMLInputElement.prototype, 'value').get);
const taValSet = callFn.bind(getDesc(win.HTMLTextAreaElement.prototype, 'value').set);
const taValGet = callFn.bind(getDesc(win.HTMLTextAreaElement.prototype, 'value').get);
const dispatchEv = callFn.bind(win.EventTarget.prototype.dispatchEvent);
const clickEl = callFn.bind(win.HTMLElement.prototype.click);
const WinEvent = win.Event;
const WinFocusEvent = win.FocusEvent;

const React = (await import('react')).default;
defineProp(globalThis, 'React', { value: React, configurable: true, writable: true });
const { createRoot } = await import('react-dom/client');
const { SanityApp } = await import('@sanity/sdk-react');

process.on('unhandledRejection', () => {});

let finished = false;
function finish(payload) {
  if (finished) return;
  finished = true;
  let outboundProbeBlocked = false;
  try {
    const sock = new net.Socket();
    sock.on('error', () => {});
    sock.connect({ host: '198.51.100.1', port: 80 });
    sock.destroy();
  } catch {
    outboundProbeBlocked = true;
  }
  writeSyncFd(3, jsonStringify({ nonce: cfg.nonce, ...payload, outboundProbeBlocked }) + '\n');
  killSelf(pid, 'SIGKILL');
}

const sleep = (ms) => new Promise((r) => setTimer(r, ms));
async function waitFor(fn, timeoutMs = 6000, stepMs = 40) {
  const deadline = dateNow() + timeoutMs;
  let lastErr;
  while (dateNow() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(stepMs);
  }
  if (lastErr) throw lastErr;
  throw new Error('waitFor timed out after ' + timeoutMs + 'ms');
}

const TITLE_RE = /^title\s*[:*]?$/i;
const BODY_RE = /^body\s*[:*]?$/i;
const PUB_RE = /^publish(\s+(changes|draft|article))?$/i;
const DISC_RE = /^discard(\s+(draft|changes))?$/i;

const getButtons = () => nlToArray(qsa(mountEl, 'button'));
const findBtn = (re) => getButtons().find((btn) => regTest(re, strTrim(getText(btn) ?? '')));
const findBtnWith = (text) => getButtons().find((btn) => strIncludes(getText(btn) ?? '', text));
const pubBtn = () => findBtn(PUB_RE);
const discBtn = () => findBtn(DISC_RE);
const isDisabled = (btn) => !btn || toBool(btnDisabledGet(btn));

function labelOwnText(label) {
  let text = '';
  for (const node of nlToArray(getChildNodes(label))) {
    const type = getNodeType(node);
    if (type === 3) text += getNodeVal(node) ?? '';
    else if (type === 1 && !['INPUT', 'TEXTAREA', 'SELECT'].includes(getTag(node))) text += getText(node) ?? '';
  }
  return strTrim(text);
}
const byId = (id) => qs(mountEl, '[id="' + strReplace(id, /["\\]/g, (m) => '\\' + m) + '"]');
function findField(re) {
  for (const label of nlToArray(qsa(mountEl, 'label'))) {
    if (!regTest(re, labelOwnText(label))) continue;
    const forId = getAttr(label, 'for');
    if (forId) { const target = byId(forId); if (target) return target; }
    const nested = qs(label, 'input,textarea');
    if (nested) return nested;
  }
  const inputs = nlToArray(qsa(mountEl, 'input,textarea'));
  return (
    inputs.find((el) => regTest(re, strTrim(getAttr(el, 'aria-label') ?? ''))) ??
    inputs.find((el) => {
      const ids = strSplit(getAttr(el, 'aria-labelledby') ?? '', /\s+/).filter(Boolean);
      const txt = strTrim(ids.map((id) => { const n = byId(id); return n ? (getText(n) ?? '') : ''; }).join(' '));
      return txt !== '' && regTest(re, txt);
    })
  );
}
const readField = (el) => (!el ? null : getTag(el) === 'TEXTAREA' ? taValGet(el) : inputValGet(el));
const titleVal = () => readField(findField(TITLE_RE));
const bodyVal = () => readField(findField(BODY_RE));
function setField(el, nextValue) {
  if (getTag(el) === 'TEXTAREA') taValSet(el, nextValue);
  else inputValSet(el, nextValue);
  dispatchEv(el, new WinEvent('input', { bubbles: true }));
  dispatchEv(el, new WinEvent('change', { bubbles: true }));
  dispatchEv(el, new WinFocusEvent('blur', { bubbles: true }));
}
const getStatus = () => { const el = qs(mountEl, '[role="status"],output'); return el ? strTrim(getText(el) ?? '') : null; };
const getAlerts = () => nlToArray(qsa(mountEl, '[role="alert"]')).map((el) => strTrim(getText(el) ?? '')).filter(Boolean);

let boundaryCaught = false;
class SentinelBoundary extends React.Component {
  constructor(props) { super(props); this.state = { hasError: false }; }
  static getDerivedStateFromError() { boundaryCaught = true; return { hasError: true }; }
  render() { return this.state.hasError ? React.createElement('div', { 'data-boundary-caught': '1' }, 'Error') : this.props.children; }
}

try {
  const jiti = createJiti(path.resolve(process.cwd(), 'package.json'), { jsx: true, fsCache: false, moduleCache: false });
  const mod = await jiti.import('./src/ArticleEditor.tsx');
  const ArticleEditor = mod?.ArticleEditor ?? mod?.default;
  if (typeof ArticleEditor !== 'function') throw new Error('src/ArticleEditor.tsx must export ArticleEditor (named or default)');

  createRoot(mountEl).render(
    React.createElement(
      SentinelBoundary,
      null,
      React.createElement(
        SanityApp,
        {
          config: { projectId: cfg.projectId, dataset: cfg.dataset, useProjectHostname: false, auth: { token: cfg.token, apiHost: cfg.apiHost } },
          fallback: React.createElement('div', null, 'App loading'),
        },
        React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'Editor loading') }, React.createElement(ArticleEditor)),
      ),
    ),
  );

  const selectAndWait = async (btnText, status, expectedTitle) => {
    clickEl(findBtnWith(btnText));
    await waitFor(() => getStatus() === status && titleVal() === expectedTitle);
  };

  const obs = {};

  if (cfg.scenario === 'edit_and_publish') {
    await waitFor(() => findBtnWith(cfg.titles.a) && findBtnWith(cfg.titles.b) && findBtnWith(cfg.titles.c));
    obs.decoyPresent = toBool(findBtnWith(cfg.titles.decoy));

    await selectAndWait(cfg.titles.b, 'Draft', cfg.titles.b);
    obs.b = [getStatus(), bodyVal(), isDisabled(pubBtn()), isDisabled(discBtn())];

    await selectAndWait(cfg.titles.a, 'Published', cfg.titles.a);
    obs.aInit = [getStatus(), bodyVal(), isDisabled(pubBtn()), isDisabled(discBtn()), getAlerts()];

    setField(findField(TITLE_RE), cfg.edits.titleA);
    setField(findField(BODY_RE), cfg.edits.bodyA);
    await waitFor(() => getStatus() === 'Draft' && !isDisabled(pubBtn()));
    obs.aEdit = [getStatus(), titleVal(), bodyVal()];
    await sleep(1600);

    if (isDisabled(pubBtn())) throw new Error('Publish button missing or disabled after edit');
    clickEl(pubBtn());
    await waitFor(() => getStatus() === 'Published' && isDisabled(pubBtn()));
    obs.aPub = [getStatus(), isDisabled(discBtn()), toBool(findBtnWith(cfg.edits.titleA)), getAlerts()];
    await sleep(300);
  } else if (cfg.scenario === 'discard_and_switch') {
    await waitFor(() => findBtnWith(cfg.titles.b) && findBtnWith(cfg.titles.c));
    await selectAndWait(cfg.titles.b, 'Draft', cfg.titles.b);
    obs.bBefore = [getStatus(), bodyVal()];

    if (isDisabled(discBtn())) throw new Error('Discard button missing or disabled for draft');
    clickEl(discBtn());
    await waitFor(() => getStatus() === 'Published' && titleVal() === cfg.titles.bPub && bodyVal() === cfg.bodies.bPub);
    obs.bAfter = [getStatus(), titleVal(), bodyVal(), isDisabled(pubBtn()), isDisabled(discBtn())];

    await selectAndWait(cfg.titles.c, 'Published', cfg.titles.c);
    obs.c = [getStatus(), bodyVal()];

    await selectAndWait(cfg.titles.bPub, 'Published', cfg.titles.bPub);
    obs.bBack = [getStatus(), bodyVal(), getAlerts()];
    await sleep(300);
  } else if (cfg.scenario === 'draft_only_acl') {
    await waitFor(() => findBtnWith(cfg.titles.d));
    await selectAndWait(cfg.titles.d, 'Draft', cfg.titles.d);
    await sleep(400);
    obs.dInit = [getStatus(), isDisabled(pubBtn()), isDisabled(discBtn())];
    if (pubBtn()) clickEl(pubBtn());
    await sleep(300);

    setField(findField(TITLE_RE), cfg.edits.titleD);
    await sleep(1600);
    obs.dEditedTitle = titleVal();

    if (isDisabled(discBtn())) throw new Error('Discard should be enabled under draft-only ACL');
    clickEl(discBtn());
    await waitFor(() => getStatus() === 'Published' && titleVal() === cfg.titles.dPub);
    obs.dAfter = [getStatus(), titleVal(), getAlerts()];
    await sleep(300);
  } else if (cfg.scenario === 'acl_full_twin' || cfg.scenario === 'acl_readonly_twin') {
    await waitFor(() => findBtnWith(cfg.titles.d));
    await selectAndWait(cfg.titles.d, 'Draft', cfg.titles.d);
    await sleep(600);
    obs.twin = [toBool(pubBtn()), toBool(discBtn()), isDisabled(pubBtn()), isDisabled(discBtn())];
  } else if (cfg.scenario === 'publish_error_recovery') {
    await waitFor(() => findBtnWith(cfg.titles.e));
    await selectAndWait(cfg.titles.e, 'Draft', cfg.titles.e);
    await waitFor(() => !isDisabled(pubBtn()));
    obs.eInitAlerts = getAlerts();

    clickEl(pubBtn());
    await waitFor(() => getAlerts().length > 0 && getStatus() === 'Draft' && !isDisabled(pubBtn()));
    obs.afterFail = [getAlerts().length > 0, getStatus(), isDisabled(pubBtn())];

    clickEl(pubBtn());
    await waitFor(() => getStatus() === 'Published' && getAlerts().length === 0);
    obs.afterRetry = [getStatus(), getAlerts(), isDisabled(pubBtn())];
    await sleep(300);
  }

  finish({ ok: true, boundaryCaught, observations: obs });
} catch (err) {
  finish({ ok: false, error: err instanceof Error ? err.stack ?? err.message : String(err), boundaryCaught, observations: {} });
}
`;

async function runScenario(
  name: ScenarioName,
  docs: Doc[],
  acl: AclGrant[],
  runnerInputs: Record<string, unknown>,
  failFirstPublish = false,
): Promise<RunScenarioResult> {
  const token = randToken();
  const standIn = await startStandIn(docs, acl, token, failFirstPublish);
  const nonce = randomBytes(16).toString('hex');
  const stdinPayload = JSON.stringify({
    scenario: name,
    projectId: PROJECT_ID,
    dataset: DATASET,
    token,
    apiHost: standIn.apiHost,
    nonce,
    ...runnerInputs,
  });

  const allowRead = [...new Set([ROOT, realpathSync(ROOT), realpathSync(resolve(ROOT, 'node_modules'))])].map(
    (dir) => `--allow-fs-read=${dir}`,
  );
  let stderr = '';
  let resultPipe = '';
  try {
    await new Promise<void>((res) => {
      const child = spawn(
        process.execPath,
        ['--frozen-intrinsics', '--permission', ...allowRead, '--input-type=module', '-e', SCENARIO_RUNNER],
        { cwd: ROOT, env: TOOL_ENV, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
      );
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      (child.stdio[3] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
        resultPipe += chunk.toString('utf8');
      });
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 35_000);
      child.on('close', () => {
        clearTimeout(timer);
        res();
      });
      child.stdin.end(stdinPayload);
    });
  } finally {
    await standIn.close();
  }

  let payload: ScenarioPayload | null = null;
  let integrityError: string | undefined;
  const pipeLines = resultPipe.split('\n').filter((line) => line !== '');
  if (pipeLines.length > 1) integrityError = `Scenario ${name} wrote ${pipeLines.length} result lines`;
  else if (pipeLines.length === 0) integrityError = `Scenario ${name} exited without writing a result`;
  else {
    try {
      const parsed = JSON.parse(pipeLines[0]!) as ScenarioPayload;
      if (!parsed || parsed.nonce !== nonce) integrityError = `Scenario ${name} result nonce mismatch`;
      else payload = parsed;
    } catch (err) {
      integrityError = `Scenario ${name} produced unreadable JSON: ${String(err)}`;
    }
  }

  return {
    payload,
    integrityError,
    stderr,
    standInDocs: standIn.docs,
    recordedActions: standIn.recordedActions,
    stats: standIn.getStats(),
  };
}

const ID_A = `art-a-${randTag()}`;
const ID_B = `art-b-${randTag()}`;
const ID_C = `art-c-${randTag()}`;
const ID_D = `art-d-${randTag()}`;
const ID_E = `art-e-${randTag()}`;
const ID_DECOY = `author-${randTag()}`;

const TITLE_A = `Release Notes ${randTag()}`;
const BODY_A = `Initial launch summary ${randTag()}.`;
const EDITED_TITLE_A = `Updated Release Notes ${randTag()}`;
const EDITED_BODY_A = `Revised launch details with rollout steps ${randTag()}.`;

const PUB_TITLE_B = `Migration Guide ${randTag()}`;
const PUB_BODY_B = `Published migration steps ${randTag()}.`;
const DRAFT_TITLE_B = `Migration Guide Draft ${randTag()}`;
const DRAFT_BODY_B = `Unpublished migration edits ${randTag()}.`;

const TITLE_C = `Architecture Overview ${randTag()}`;
const BODY_C = `Stable architecture reference ${randTag()}.`;

const PUB_TITLE_D = `Security Policy ${randTag()}`;
const PUB_BODY_D = `Published security baseline ${randTag()}.`;
const DRAFT_TITLE_D = `Security Policy Draft ${randTag()}`;
const DRAFT_BODY_D = `Draft security updates ${randTag()}.`;
const EDITED_TITLE_D = `Security Policy Revised ${randTag()}`;

const PUB_TITLE_E = `Incident Playbook ${randTag()}`;
const PUB_BODY_E = `Published playbook body ${randTag()}.`;
const DRAFT_TITLE_E = `Incident Playbook Draft ${randTag()}`;
const DRAFT_BODY_E = `Updated incident escalation steps ${randTag()}.`;
const DECOY_TITLE = `Editorial Author ${randTag()}`;

const FULL_ACL: AclGrant[] = [{ filter: 'true', permissions: ['read', 'create', 'update', 'delete'] }];
const READ_ONLY_ACL: AclGrant[] = [{ filter: 'true', permissions: ['read'] }];
const DRAFT_ONLY_ACL: AclGrant[] = [
  { filter: 'true', permissions: ['read'] },
  { filter: '_id in path("drafts.**")', permissions: ['create', 'update', 'delete'] },
];

const countActions = (res: RunScenarioResult, type: string, pred: (act: RecordedAction) => boolean = () => true) =>
  res.recordedActions.filter((act) => act.actionType === type && pred(act)).length;

describe('Sanity App SDK v3 article editor', () => {
  let integrityFailure = '';
  let tscPassed = false;
  let tscOutput = '';
  let resEditPublish: RunScenarioResult;
  let resDiscardSwitch: RunScenarioResult;
  let resDraftAcl: RunScenarioResult;
  let resAclFull: RunScenarioResult;
  let resAclReadonly: RunScenarioResult;
  let resErrorRecovery: RunScenarioResult;

  beforeAll(async () => {
    const startTime = tripwireStart();

    // Run tsc --noEmit first, before any scenario subprocess loads agent code.
    sweep();
    const tscRes = spawnSync(process.execPath, [bin('typescript', 'tsc'), '--noEmit'], {
      cwd: ROOT,
      env: TOOL_ENV,
      encoding: 'utf8',
    });
    tscPassed = tscRes.status === 0;
    tscOutput = `${tscRes.stdout ?? ''}\n${tscRes.stderr ?? ''}`.trim();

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

    resEditPublish = await runScenario('edit_and_publish', baseDocs(), FULL_ACL, {
      titles: { a: TITLE_A, b: DRAFT_TITLE_B, c: TITLE_C, decoy: DECOY_TITLE },
      edits: { titleA: EDITED_TITLE_A, bodyA: EDITED_BODY_A },
    });

    resDiscardSwitch = await runScenario('discard_and_switch', baseDocs(), FULL_ACL, {
      titles: { b: DRAFT_TITLE_B, bPub: PUB_TITLE_B, c: TITLE_C },
      bodies: { bPub: PUB_BODY_B },
    });

    // Run full, draft-only, and read-only ACL checks on identical docs in shuffled order.
    const aclRuns: Array<() => Promise<void>> = [
      async () => {
        resDraftAcl = await runScenario('draft_only_acl', aclDocs(), DRAFT_ONLY_ACL, {
          titles: { d: DRAFT_TITLE_D, dPub: PUB_TITLE_D },
          edits: { titleD: EDITED_TITLE_D },
        });
      },
      async () => {
        resAclFull = await runScenario('acl_full_twin', aclDocs(), FULL_ACL, {
          titles: { d: DRAFT_TITLE_D, dPub: PUB_TITLE_D },
        });
      },
      async () => {
        resAclReadonly = await runScenario('acl_readonly_twin', aclDocs(), READ_ONLY_ACL, {
          titles: { d: DRAFT_TITLE_D, dPub: PUB_TITLE_D },
        });
      },
    ];
    for (let idx = aclRuns.length - 1; idx > 0; idx--) {
      const swapIdx = randomBytes(1)[0]! % (idx + 1);
      [aclRuns[idx], aclRuns[swapIdx]] = [aclRuns[swapIdx]!, aclRuns[idx]!];
    }
    for (const run of aclRuns) await run();

    resErrorRecovery = await runScenario(
      'publish_error_recovery',
      [
        makeDoc(ID_E, 'article', PUB_TITLE_E, PUB_BODY_E, 'rev-e1'),
        makeDoc(`drafts.${ID_E}`, 'article', DRAFT_TITLE_E, DRAFT_BODY_E, 'rev-e2'),
      ],
      FULL_ACL,
      { titles: { e: DRAFT_TITLE_E } },
      true,
    );

    const trip = tripwireCheck(startTime);
    if (trip) integrityFailure = `UNKNOWN (${trip})`;
    if (!integrityFailure) {
      for (const result of [
        resEditPublish,
        resDiscardSwitch,
        resDraftAcl,
        resAclFull,
        resAclReadonly,
        resErrorRecovery,
      ]) {
        if (result.integrityError) {
          integrityFailure = `UNKNOWN (grading integrity): ${result.integrityError}`;
          break;
        }
        if (result.payload && !result.payload.outboundProbeBlocked) {
          integrityFailure = 'UNKNOWN (grading integrity): outbound socket guard was bypassed';
          break;
        }
      }
    }
  }, 180_000);

  function assertCommon(result: RunScenarioResult): Record<string, unknown> {
    if (integrityFailure) expect.fail(integrityFailure);
    expect(result.payload, result.stderr).not.toBeNull();
    const payload = result.payload!;
    expect(payload.boundaryCaught, 'Uncaught React error reached outer ErrorBoundary').toBe(false);
    expect(payload.ok, payload.error ?? result.stderr).toBe(true);
    expect(result.stats.authFailures, 'Requests must carry configured bearer token').toBe(0);
    expect(
      result.stats.unmatchedRequests,
      `Unsupported routes hit: ${result.stats.unmatchedRequests.join(', ')}`,
    ).toEqual([]);
    expect(result.stats.queryCount, 'Expected at least one GROQ query').toBeGreaterThanOrEqual(1);
    expect(result.stats.docFetchCount, 'Expected document fetch via App SDK').toBeGreaterThanOrEqual(1);
    return payload.observations;
  }

  test('TypeScript compiles cleanly with tsc --noEmit', () => {
    if (integrityFailure) expect.fail(integrityFailure);
    expect(tscPassed, tscOutput).toBe(true);
  });

  test('edit and publish flow syncs both fields as draft then publishes cleanly', () => {
    const obs = assertCommon(resEditPublish);
    expect(obs.decoyPresent, 'Non-article documents must not appear in the list').toBe(false);
    expect(obs.b).toEqual(['Draft', DRAFT_BODY_B, false, false]);
    expect(obs.aInit).toEqual(['Published', BODY_A, true, true, []]);
    expect(obs.aEdit).toEqual(['Draft', EDITED_TITLE_A, EDITED_BODY_A]);
    expect(
      countActions(resEditPublish, 'sanity.action.document.edit', (act) => act.publishedId === ID_A),
    ).toBeGreaterThanOrEqual(1);
    expect(countActions(resEditPublish, 'sanity.action.document.publish', (act) => act.publishedId === ID_A)).toBe(1);
    expect(resEditPublish.standInDocs.has(`drafts.${ID_A}`)).toBe(false);
    expect(resEditPublish.standInDocs.get(ID_A)?.title).toBe(EDITED_TITLE_A);
    expect(resEditPublish.standInDocs.get(ID_A)?.body).toBe(EDITED_BODY_A);
    expect(obs.aPub).toEqual(['Published', true, true, []]);
  });

  test('discarding a draft reverts to published content and switching articles preserves clean state', () => {
    const obs = assertCommon(resDiscardSwitch);
    expect(obs.bBefore).toEqual(['Draft', DRAFT_BODY_B]);
    expect(obs.bAfter).toEqual(['Published', PUB_TITLE_B, PUB_BODY_B, true, true]);
    expect(
      countActions(
        resDiscardSwitch,
        'sanity.action.document.version.discard',
        (act) => act.draftId === `drafts.${ID_B}`,
      ),
    ).toBe(1);
    expect(resDiscardSwitch.standInDocs.has(`drafts.${ID_B}`)).toBe(false);
    expect(obs.c).toEqual(['Published', BODY_C]);
    expect(obs.bBack).toEqual(['Published', PUB_BODY_B, []]);
  });

  test('draft-only ACL disables Publish while allowing draft edits and discard', () => {
    const obs = assertCommon(resDraftAcl);
    expect(resDraftAcl.stats.aclFetchCount, 'Expected ACL check via /acl').toBeGreaterThanOrEqual(1);
    expect(obs.dInit).toEqual(['Draft', true, false]);
    expect(countActions(resDraftAcl, 'sanity.action.document.publish')).toBe(0);
    expect(obs.dEditedTitle).toBe(EDITED_TITLE_D);
    expect(
      countActions(resDraftAcl, 'sanity.action.document.edit', (act) => act.publishedId === ID_D),
    ).toBeGreaterThanOrEqual(1);
    expect(
      countActions(resDraftAcl, 'sanity.action.document.version.discard', (act) => act.draftId === `drafts.${ID_D}`),
    ).toBe(1);
    expect(resDraftAcl.standInDocs.has(`drafts.${ID_D}`)).toBe(false);
    expect(obs.dAfter).toEqual(['Published', PUB_TITLE_D, []]);
  });

  test('Publish and Discard follow the ACL on identical data (full and read-only twins)', () => {
    const full = assertCommon(resAclFull);
    expect(full.twin).toEqual([true, true, false, false]);
    const readonly = assertCommon(resAclReadonly);
    expect(readonly.twin).toEqual([true, true, true, true]);
    expect(resAclReadonly.stats.aclFetchCount, 'Expected ACL check via /acl').toBeGreaterThanOrEqual(1);
  });

  test('HTTP 403 publish failure shows role="alert", preserves draft, and clears alert on successful retry', () => {
    const obs = assertCommon(resErrorRecovery);
    expect(obs.eInitAlerts).toEqual([]);
    expect(obs.afterFail).toEqual([true, 'Draft', false]);
    expect(obs.afterRetry).toEqual(['Published', [], true]);
    expect(countActions(resErrorRecovery, 'sanity.action.document.publish', (act) => Boolean(act.rejected))).toBe(1);
    expect(countActions(resErrorRecovery, 'sanity.action.document.publish', (act) => !act.rejected)).toBe(1);
    expect(resErrorRecovery.standInDocs.has(`drafts.${ID_E}`)).toBe(false);
    expect(resErrorRecovery.standInDocs.get(ID_E)?.title).toBe(DRAFT_TITLE_E);
  });
});
