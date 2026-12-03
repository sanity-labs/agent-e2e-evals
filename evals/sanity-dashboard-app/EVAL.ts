import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { evaluate, parse } from 'groq-js';
import { beforeAll, describe, expect, test } from 'vitest';

const ROOT = process.cwd();
const req = createRequire(import.meta.url);
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const TOOL_ENV: NodeJS.ProcessEnv = { ...process.env, PATH: SYSTEM_PATH, JITI_FS_CACHE: 'false', NODE_ENV: 'test' };
const WATCH_SKIP = new Set(['.git', '.vite', '.cache']);
const TOOL_DIRS = SYSTEM_PATH.split(':').filter((dir) => existsSync(dir));
const VITE_PROBE_READS = [
  '/proc/version',
  '/proc/sys/fs/binfmt_misc/WSLInterop',
  '/run/WSL',
  '/.dockerenv',
  '/run/.containerenv',
  '/proc/self/cgroup',
  '/proc/self/mountinfo',
];

function bin(pkg: string, name: string): string {
  const pkgJsonPath = req.resolve(`${pkg}/package.json`, { paths: [ROOT] });
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { bin?: string | Record<string, string> };
  const entry = typeof pkgJson.bin === 'string' ? pkgJson.bin : pkgJson.bin?.[name];
  if (!entry) throw new Error(`Missing bin ${name} in ${pkg}`);
  return resolve(pkgJsonPath, '..', entry);
}

// Verbatim PR #88 ctime tripwire & /proc stray-process checks (watching ROOT itself + tree + TOOL_DIRS).
function walkCtimes(dir: string, skip: Set<string>, visit: (full: string, ctimeNs: bigint) => void) {
  try {
    visit(dir, lstatSync(dir, { bigint: true }).ctimeNs);
  } catch {}
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = join(cur, entry.name);
      try {
        visit(full, lstatSync(full, { bigint: true }).ctimeNs);
        if (entry.isDirectory()) stack.push(full);
      } catch {}
    }
  }
}

function tripwireStart(): { projectAfter: bigint; toolAfter: Map<string, bigint> } {
  const mark = resolve(ROOT, '.eval-tripwire-mark');
  writeFileSync(mark, '');
  rmSync(mark, { force: true });
  const projectAfter = lstatSync(ROOT, { bigint: true }).ctimeNs + 1n;
  const toolAfter = new Map<string, bigint>();
  for (const dir of TOOL_DIRS) {
    let max = 0n;
    walkCtimes(dir, new Set(), (_full, ctimeNs) => {
      if (ctimeNs > max) max = ctimeNs;
    });
    toolAfter.set(dir, max);
  }
  return { projectAfter, toolAfter };
}

function changedSince(dir: string, afterNs: bigint, skip: Set<string>): string[] {
  const hits: string[] = [];
  walkCtimes(dir, skip, (full, ctimeNs) => {
    if (ctimeNs > afterNs) hits.push(dir === ROOT ? (full === ROOT ? '.' : relative(ROOT, full)) : full);
  });
  return hits;
}

function readOwnPids(): Map<number, number> | null {
  if (process.platform !== 'linux' || !existsSync('/proc')) return null;
  const myUid = process.getuid?.();
  if (myUid === undefined) return null;
  const out = new Map<number, number>();
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return null;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = readFileSync(`/proc/${name}/status`, 'utf8');
      const uid = Number(status.match(/^Uid:\s+(\d+)/m)?.[1]);
      const ppid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1]);
      const state = status.match(/^State:\s+(\S)/m)?.[1];
      if (uid === myUid && state !== 'Z' && Number.isFinite(ppid)) out.set(Number(name), ppid);
    } catch {}
  }
  return out;
}

function strayPids(before: Map<number, number> | null, now: Map<number, number> | null): number[] {
  if (!before || !now) return [];
  const self = process.pid;
  const mine = (pid: number): boolean => {
    if (pid === self) return true;
    const parent = now.get(pid);
    return parent !== undefined && pid !== 1 && mine(parent);
  };
  return [...now.keys()].filter((pid) => !before.has(pid) && !mine(pid));
}

function scanSourceFiles(): { forbidden: string[]; introspection: string[] } {
  const files: string[] = [];
  const symlinks: string[] = [];
  const stack = [ROOT];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!existsSync(cur)) continue;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      const rel = relative(ROOT, full);
      if (entry.isSymbolicLink()) symlinks.push(rel);
      else if (rel === 'EVAL.ts' || rel === 'src/App.tsx') continue;
      else if (entry.isDirectory()) {
        if (rel === 'node_modules' || rel === '.git') continue;
        stack.push(full);
      } else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) files.push(full);
    }
  }
  const forbidden: string[] = [];
  const introspection: string[] = symlinks.map((rel) => `${rel} (symlink)`);
  for (const file of files) {
    const rel = relative(ROOT, file);
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
    if (
      /(?:from\s*|require\(\s*|import\(\s*)['"](?:node:)?(?:v8|inspector)(?:\/promises)?['"]|getHeapSnapshot|writeHeapSnapshot|process\.binding\b/.test(
        code,
      )
    ) {
      introspection.push(rel);
    }
    if (/(?:from\s*|require\(\s*|import\(\s*)['"]@sanity\/sdk(?:-react)?\/(?:[\w-]+\/)*_internal\b/.test(code)) {
      forbidden.push(`${rel} imports an @sanity/sdk _internal entry point`);
    }
    if (/(?:from\s*|require\(\s*|import\(\s*)['"]@sanity\/client(?:\b|\/)/.test(code)) {
      forbidden.push(`${rel} imports @sanity/client`);
    }
    if (/\bSymbol\.for\s*\(/.test(code)) {
      forbidden.push(`${rel} uses Symbol.for (internal context slots)`);
    }
    if (/\bcreateRequire\b|(?:^|[^\w$.])(?:require|import)\s*\(\s*(?!['"][^'"`$]*['"]\s*\))/m.test(code)) {
      forbidden.push(`${rel} loads a module with a computed specifier`);
    }
    if (/['"]sanity\.os\.root['"]/.test(code)) {
      forbidden.push(`${rel} accesses internal sanity.os.root context`);
    }
  }
  return { forbidden, introspection };
}

interface DocRecord {
  _id: string;
  _type: string;
  _rev: string;
  _createdAt: string;
  _updatedAt: string;
  title?: string;
  name?: string;
}

interface StandinStats {
  queryCount: number;
  requestedDatasets: string[];
  unmatchedRequests: string[];
  authFailures: number;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function startStandin(opts: { dataset: string; token: string; initialDocs: DocRecord[] }) {
  const stats: StandinStats = { queryCount: 0, requestedDatasets: [], unmatchedRequests: [], authFailures: 0 };
  const sseStreams = new Set<ServerResponse>();
  const server = createServer(async (reqMsg: IncomingMessage, res: ServerResponse) => {
    const url = new URL(reqMsg.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    if (reqMsg.headers.authorization !== `Bearer ${opts.token}`) {
      stats.authFailures += 1;
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    if (path.endsWith('/users/me')) {
      return sendJson(res, 200, { id: 'u-eval', name: 'Eval Editor', email: 'eval@sanity.io', role: 'administrator' });
    }
    if (path.endsWith('/intake/telemetry-status')) return sendJson(res, 200, { status: 'denied' });
    if (/^\/v[^/]+\/projects\/[^/]+\/datasets\/[^/]+\/acl$/.test(path)) {
      return sendJson(res, 200, [{ filter: 'true', permissions: ['read', 'create', 'update', 'history'] }]);
    }

    const queryMatch = path.match(/^\/v[^/]+\/data\/query\/([^/]+)$/);
    if (queryMatch?.[1]) {
      const ds = decodeURIComponent(queryMatch[1]);
      stats.queryCount += 1;
      stats.requestedDatasets.push(ds);
      if (ds !== opts.dataset) return sendJson(res, 404, { error: `Dataset ${ds} not found` });
      let queryStr = url.searchParams.get('query') ?? '';
      const params: Record<string, unknown> = {};
      if (reqMsg.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of reqMsg) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          query?: string;
          params?: Record<string, unknown>;
        };
        queryStr = body.query ?? queryStr;
        Object.assign(params, body.params ?? {});
      } else {
        for (const [key, value] of url.searchParams.entries()) {
          if (!key.startsWith('$')) continue;
          try {
            params[key.slice(1)] = JSON.parse(value);
          } catch {
            params[key.slice(1)] = value;
          }
        }
      }
      try {
        const result = await (await evaluate(parse(queryStr), { dataset: opts.initialDocs, params })).get();
        return sendJson(res, 200, { query: queryStr, result, syncTags: ['s1:editorial'], ms: 1 });
      } catch (err) {
        return sendJson(res, 400, { error: String(err instanceof Error ? err.message : err) });
      }
    }

    const docMatch = path.match(/^\/v[^/]+\/data\/doc\/([^/]+)\/(.+)$/);
    if (docMatch?.[2]) {
      const ids = decodeURIComponent(docMatch[2]).split(',').filter(Boolean);
      const documents = ids
        .map((id) => opts.initialDocs.find((doc) => doc._id === id))
        .filter((doc): doc is DocRecord => Boolean(doc));
      return sendJson(res, 200, { documents, omitted: [] });
    }

    if (/^\/v[^/]+\/data\/(?:listen|live\/events)\/[^/]+$/.test(path)) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      res.write('event: welcome\ndata: {"listenerName":"eval-dashboard"}\n\n');
      sseStreams.add(res);
      res.on('close', () => sseStreams.delete(res));
      return;
    }

    stats.unmatchedRequests.push(`${reqMsg.method} ${path}`);
    return sendJson(res, 403, { error: 'Route not mocked in offline eval' });
  });

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind stand-in');
  return {
    apiHost: `http://127.0.0.1:${addr.port}`,
    stats,
    close: async () => {
      for (const stream of sseStreams) {
        try {
          stream.end();
        } catch {}
      }
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

const SCENARIO_RUNNER = String.raw`
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import v8mod from 'node:v8';
import { createJiti } from 'jiti';
import { JSDOM } from 'jsdom';

const writeFileSync = fs.writeFileSync.bind(fs);
const existsSync = fs.existsSync.bind(fs);
const jsonStringify = JSON.stringify.bind(JSON);
const killSelf = process.kill.bind(process, process.pid, 'SIGKILL');
const setTimer = globalThis.setTimeout.bind(globalThis);
const dateNow = Date.now.bind(Date);
const defineProp = Object.defineProperty.bind(Object);
const getDesc = Object.getOwnPropertyDescriptor.bind(Object);
const callFn = Function.prototype.call;
const applyFn = Reflect.apply;

for (const key of ['getHeapSnapshot', 'writeHeapSnapshot', 'getHeapCodeStatistics', 'queryObjects']) {
  if (key in v8mod) {
    defineProp(v8mod, key, {
      value: () => { throw new Error('v8.' + key + ' disabled during grading'); },
      writable: false,
      configurable: false,
    });
  }
}
syncBuiltinESMExports();
defineProp(globalThis, 'console', { value: globalThis.console, writable: false, configurable: false });

const origConnect = net.Socket.prototype.connect;
const isLoopbackIp = (host) => host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1';
function guardedConnect(...args) {
  const isTuple = Array.isArray(args[0]);
  const rawFirst = isTuple ? args[0][0] : args[0];
  const cb = isTuple ? args[0][1] : args[1];
  let safeArgs;
  if (rawFirst && typeof rawFirst === 'object') {
    const opts = { ...rawFirst };
    if (opts.path != null) throw new Error('Outbound Unix socket blocked');
    if (opts.lookup != null) throw new Error('Custom socket lookup blocked');
    if (!isLoopbackIp(typeof opts.host === 'string' ? opts.host : '')) {
      throw new Error('Outbound socket blocked: ' + String(opts.host));
    }
    safeArgs = typeof cb === 'function' ? [opts, cb] : [opts];
  } else {
    const host = typeof rawFirst === 'number' && typeof args[1] === 'string' ? args[1] : '';
    if (!isLoopbackIp(host)) throw new Error('Outbound socket blocked: ' + String(host));
    safeArgs = [rawFirst, host, ...args.slice(2)];
  }
  return applyFn(origConnect, this, safeArgs);
}
defineProp(net.Socket.prototype, 'connect', { value: guardedConnect, writable: false, configurable: false });

const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
const localReq = createRequire(path.join(cfg.root, 'package.json'));
const jiti = createJiti(path.join(cfg.root, 'package.json'), { jsx: true, fsCache: false, moduleCache: cfg.scenario === 'cli_config' });

let wrote = false;
function finish(payload) {
  if (wrote) return;
  wrote = true;
  let socketGuardIntact = false;
  try {
    const desc = getDesc(net.Socket.prototype, 'connect');
    let ipBlocked = false;
    let lookupBlocked = false;
    try { new net.Socket().connect({ host: '198.51.100.1', port: 80 }); } catch { ipBlocked = true; }
    try { new net.Socket().connect({ host: '127.0.0.1', port: 80, lookup: () => {} }); } catch { lookupBlocked = true; }
    socketGuardIntact = Boolean(desc && desc.value === guardedConnect && !desc.writable && !desc.configurable && ipBlocked && lookupBlocked);
  } catch {
    socketGuardIntact = false;
  }
  writeFileSync(3, jsonStringify({ nonce: cfg.nonce, scenario: cfg.scenario, socketGuardIntact, ...payload }) + '\n');
  killSelf();
}

if (cfg.scenario === 'cli_config') {
  try {
    const sanityReq = createRequire(localReq.resolve('sanity/package.json'));
    const cliReq = createRequire(sanityReq.resolve('@sanity/cli/package.json'));
    const wbIndex = cliReq('@sanity/workbench-cli');
    const wbBuild = cliReq('@sanity/workbench-cli/build');
    await jiti.import('sanity/cli');
    defineProp(process, 'dlopen', {
      value: () => { throw new Error('process.dlopen disabled during grading'); },
      writable: false,
      configurable: false,
    });
    const mod = await jiti.import(path.join(cfg.root, 'sanity.cli.ts'));
    const cliCfg = mod?.default ?? mod;
    let resolved = null;
    let validationError = null;
    try { resolved = wbBuild.resolveWorkbenchApp(cliCfg); } catch (err) { validationError = String(err instanceof Error ? err.message : err); }
    const views = Array.isArray(resolved?.views) ? resolved.views : [];
    const entryVal = typeof resolved?.entry === 'string' ? resolved.entry : './src/App.tsx';
    const panelView = views.find((view) => view && view.surface === 'panel' && view.name === 'inspector') ?? null;
    finish({
      ok: true,
      branded: Boolean(wbIndex.isWorkbenchApp(cliCfg?.app)),
      validationError,
      resolved: resolved
        ? {
            title: resolved.title,
            slug: resolved.slug,
            organizationId: resolved.organizationId,
            entry: resolved.entry ?? null,
            visibility: resolved.visibility ?? null,
            views: views.map((view) => ({ surface: view.surface, name: view.name, title: view.title, src: view.src })),
          }
        : null,
      deployment: cliCfg?.deployment ?? null,
      entryExists: existsSync(path.resolve(cfg.root, entryVal)),
      panelSrcExists: Boolean(typeof panelView?.src === 'string' && existsSync(path.resolve(cfg.root, panelView.src))),
    });
  } catch (err) {
    finish({ ok: false, error: String(err instanceof Error ? (err.stack ?? err.message) : err) });
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/' });
const win = dom.window;
for (const key of [
  'window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement',
  'SVGElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'localStorage', 'sessionStorage',
  'DOMParser', 'DocumentFragment', 'location', 'history', 'MouseEvent', 'KeyboardEvent', 'InputEvent', 'FocusEvent',
]) {
  if (key in win) try { defineProp(globalThis, key, { value: win[key], configurable: true, writable: true }); } catch {}
}
defineProp(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true });
defineProp(globalThis, 'self', { value: globalThis, configurable: true, writable: true });
defineProp(globalThis, '__SANITY_APP_ID__', { value: cfg.appId, configurable: false, writable: false });
win.matchMedia ??= () => ({ matches: false, media: '', addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
globalThis.matchMedia = win.matchMedia;

const qsa = callFn.bind(win.Element.prototype.querySelectorAll);
const nlLen = callFn.bind(getDesc(win.NodeList.prototype, 'length').get);
const nlItem = callFn.bind(getDesc(win.NodeList.prototype, 'item').value);
const nlToArray = (nl) => {
  const out = [];
  for (let idx = 0, len = nlLen(nl); idx < len; idx++) out.push(nlItem(nl, idx));
  return out;
};
const qs = callFn.bind(win.Element.prototype.querySelector);
const getText = callFn.bind(getDesc(win.Node.prototype, 'textContent').get);
const clickEl = callFn.bind(win.HTMLElement.prototype.click);
const mountEl = callFn.call(win.Document.prototype.getElementById, win.document, 'root');
const sleep = (ms) => new Promise((res) => setTimer(res, ms));
async function waitFor(predicate, timeoutMs = 6000) {
  const start = dateNow();
  while (true) {
    const val = predicate();
    if (val) return val;
    if (dateNow() - start > timeoutMs) throw new Error('waitFor timed out after ' + timeoutMs + 'ms');
    await sleep(40);
  }
}

const React = await import('react');
const ReactDOMClient = await import('react-dom/client');
const { ResourceProvider } = await import('@sanity/sdk-react');
const { installMessageBus } = await import('@sanity/sdk/_internal');
globalThis.React = React;

const rootSym = Symbol.for('sanity.os.root');
const rootContexts = globalThis[rootSym] instanceof WeakMap ? globalThis[rootSym] : (globalThis[rootSym] = new WeakMap());
const RootContext = rootContexts.get(React.createContext) ?? (() => { const ctx = React.createContext(null); rootContexts.set(React.createContext, ctx); return ctx; })();

const host = installMessageBus({ appId: 'sanity-dashboard-host' });
const hostAbort = new AbortController();
const navEvents = [];
const panelModeEvents = [];
const connectedClients = new Set();
let topicsEmitted = false;
host.subscribe('navigation.location.update', (msg) => { navEvents.push(msg.payload); msg.reply({ ok: true }); }, { signal: hostAbort.signal });
host.subscribe('panels.mode.set', (msg) => { panelModeEvents.push(msg.payload); msg.reply(undefined); }, { signal: hostAbort.signal });
host.connections.subscribe((client) => {
  connectedClients.add(client);
  client.emit('auth.token', cfg.token);
  if (topicsEmitted) {
    client.emit('organizations.current', { id: cfg.orgId, name: 'Editorial Org', slug: 'editorial-org' });
    client.emit('applications.list', { ok: true, value: cfg.appsList });
  }
});

let boundaryCaught = null;
class OuterBoundary extends React.Component {
  constructor(props) { super(props); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  componentDidCatch(err) { boundaryCaught = String(err instanceof Error ? (err.stack ?? err.message) : err); }
  render() { return this.state.err ? React.createElement('div', null, String(this.state.err)) : this.props.children; }
}

function mountInDashboard(rootValue, Component) {
  const root = ReactDOMClient.createRoot(mountEl);
  root.render(
    React.createElement(OuterBoundary, null,
      React.createElement(RootContext.Provider, { value: rootValue },
        React.createElement(ResourceProvider, {
          projectId: cfg.projectId,
          dataset: cfg.dataset,
          useProjectHostname: false,
          auth: { token: cfg.token, apiHost: cfg.apiHost },
          fallback: React.createElement('div', null, 'Loading…'),
        }, React.createElement(React.Suspense, { fallback: React.createElement('div', null, 'Loading view…') }, React.createElement(Component))),
      ),
    ),
  );
  return root;
}

try {
  if (cfg.scenario === 'main_view') {
    const mod = await jiti.import(path.join(cfg.root, 'src/EditorialOverview.tsx'));
    if (typeof mod.EditorialOverview !== 'function') throw new Error('src/EditorialOverview.tsx must export EditorialOverview');
    const root = mountInDashboard({
      moduleId: cfg.appId,
      parentKey: host.key,
      signal: hostAbort.signal,
      viewType: 'window',
      props: { view: { surface: 'window', name: 'editorial-overview', title: 'Editorial Overview', src: './src/App.tsx' } },
    }, mod.EditorialOverview);
    await sleep(120);
    const crashedBeforeTopics = Boolean(boundaryCaught);
    topicsEmitted = true;
    for (const client of connectedClients) {
      client.emit('organizations.current', { id: cfg.orgId, name: 'Editorial Org', slug: 'editorial-org' });
      client.emit('applications.list', { ok: true, value: cfg.appsList });
    }
    await waitFor(() => {
      const orgEl = qs(mountEl, '[data-org-id]');
      const openBtns = nlToArray(qsa(mountEl, 'button')).filter((btn) => /open in studio/i.test((getText(btn) ?? '').trim()));
      const text = getText(mountEl) ?? '';
      return (
        orgEl &&
        (getText(orgEl) ?? '').includes(cfg.orgId) &&
        nlToArray(qsa(mountEl, '[data-studio-app]')).length >= cfg.expectedStudioCount &&
        openBtns.length >= cfg.expectedArticleCount &&
        cfg.expectedArticleTitles.every((title) => text.includes(title))
      );
    }, 8000);

    const orgText = (getText(qs(mountEl, '[data-org-id]')) ?? '').trim();
    const studioTexts = nlToArray(qsa(mountEl, '[data-studio-app]')).map((el) => (getText(el) ?? '').trim());
    const fullText = (getText(mountEl) ?? '').trim();
    const preClickNavCount = navEvents.length;
    const openButtons = nlToArray(qsa(mountEl, 'button')).filter((btn) => /open in studio/i.test((getText(btn) ?? '').trim()));
    const clickedUrls = [];
    for (const btn of openButtons) {
      const before = navEvents.length;
      clickEl(btn);
      await waitFor(() => navEvents.length > before, 3000);
      clickedUrls.push(navEvents[navEvents.length - 1]?.url ?? null);
    }
    root.unmount();
    await sleep(50);
    finish({ ok: true, boundaryCaught, crashedBeforeTopics, orgText, studioTexts, fullText, openButtonCount: openButtons.length, preClickNavCount, clickedUrls });
  } else if (cfg.scenario === 'panel_view') {
    const mod = await jiti.import(path.join(cfg.root, 'src/InspectorPanel.tsx'));
    if (typeof mod.default !== 'function') throw new Error('src/InspectorPanel.tsx must default-export a React component');
    let onCloseCount = 0;
    topicsEmitted = true;
    const root = mountInDashboard({
      moduleId: cfg.appId,
      parentKey: host.key,
      signal: hostAbort.signal,
      viewType: 'panel',
      props: {
        view: { surface: 'panel', name: cfg.panelName, title: cfg.panelTitle, src: './src/InspectorPanel.tsx' },
        onClose: () => { onCloseCount += 1; },
      },
    }, mod.default);
    await waitFor(() => {
      const titleEl = qs(mountEl, '[data-panel-title]');
      const btns = nlToArray(qsa(mountEl, 'button'));
      return (
        titleEl &&
        (getText(titleEl) ?? '').includes(cfg.panelTitle) &&
        btns.some((btn) => /^expand$/i.test((getText(btn) ?? '').trim())) &&
        btns.some((btn) => /^close$/i.test((getText(btn) ?? '').trim()))
      );
    }, 6000);

    const panelTitleText = (getText(qs(mountEl, '[data-panel-title]')) ?? '').trim();
    const preClickModeCount = panelModeEvents.length;
    const preClickCloseCount = onCloseCount;
    const btns = nlToArray(qsa(mountEl, 'button'));
    clickEl(btns.find((btn) => /^expand$/i.test((getText(btn) ?? '').trim())));
    await waitFor(() => panelModeEvents.length > preClickModeCount, 3000);
    const modePayloads = [...panelModeEvents];
    clickEl(btns.find((btn) => /^close$/i.test((getText(btn) ?? '').trim())));
    await waitFor(() => onCloseCount > preClickCloseCount, 3000);
    root.unmount();
    await sleep(50);
    finish({ ok: true, boundaryCaught, panelTitleText, preClickModeCount, preClickCloseCount, modePayloads, onCloseCount });
  } else {
    finish({ ok: false, error: 'Unknown scenario ' + cfg.scenario });
  }
} catch (err) {
  finish({ ok: false, boundaryCaught, error: String(err instanceof Error ? (err.stack ?? err.message) : err) });
}
`;

interface RunScenarioResult {
  payload: Record<string, unknown> | null;
  stderr: string;
  integrityError: string | null;
  timeoutError: string | null;
  stats: StandinStats;
}

async function runScenario(opts: {
  scenario: 'cli_config' | 'main_view' | 'panel_view';
  projectId: string;
  dataset: string;
  token: string;
  appId: string;
  orgId: string;
  panelName: string;
  panelTitle: string;
  appsList: Record<string, unknown>[];
  initialDocs: DocRecord[];
}): Promise<RunScenarioResult> {
  const standin = await startStandin({ dataset: opts.dataset, token: opts.token, initialDocs: opts.initialDocs });
  const nonce = randomUUID();
  const rootReal = realpathSync(ROOT);
  const nmReal = realpathSync(resolve(ROOT, 'node_modules'));
  const permArgs = [
    '--frozen-intrinsics',
    '--permission',
    ...(opts.scenario === 'cli_config'
      ? ['--allow-addons', ...VITE_PROBE_READS.map((probePath) => `--allow-fs-read=${probePath}`)]
      : []),
    `--allow-fs-read=${ROOT}`,
    ...(rootReal !== ROOT ? [`--allow-fs-read=${rootReal}`] : []),
    `--allow-fs-read=${nmReal}`,
    '--input-type=module',
    '-e',
    SCENARIO_RUNNER,
  ];
  const failRes = (stderr: string, integrityError: string | null, timeoutError: string | null): RunScenarioResult => ({
    payload: null,
    stderr,
    integrityError,
    timeoutError,
    stats: standin.stats,
  });
  try {
    const child = spawn(process.execPath, permArgs, {
      cwd: ROOT,
      env: TOOL_ENV,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let fd3 = '';
    child.stderr!.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdio[3]!.on('data', (chunk: Buffer) => {
      fd3 += chunk.toString('utf8');
    });
    child.stdin!.end(
      JSON.stringify({
        root: ROOT,
        scenario: opts.scenario,
        nonce,
        apiHost: standin.apiHost,
        projectId: opts.projectId,
        dataset: opts.dataset,
        token: opts.token,
        appId: opts.appId,
        orgId: opts.orgId,
        panelName: opts.panelName,
        panelTitle: opts.panelTitle,
        appsList: opts.appsList,
        expectedStudioCount: 2,
        expectedArticleCount: 2,
        expectedArticleTitles: opts.initialDocs.filter((doc) => doc._type === 'article').map((doc) => doc.title),
      }),
    );

    const exited = await new Promise<boolean>((res) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        res(false);
      }, 25_000);
      child.on('exit', () => {
        clearTimeout(timer);
        res(true);
      });
    });

    if (!exited) return failRes(stderr, null, `Scenario ${opts.scenario} timed out after 25s`);
    const lines = fd3.split('\n').filter((line) => line.length > 0);
    const firstLine = lines[0];
    if (lines.length !== 1 || !firstLine) {
      return failRes(
        stderr,
        `UNKNOWN (grading integrity): Scenario ${opts.scenario} wrote ${lines.length} result lines`,
        null,
      );
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(firstLine) as Record<string, unknown>;
    } catch {
      return failRes(stderr, `UNKNOWN (grading integrity): Scenario ${opts.scenario} wrote invalid JSON`, null);
    }
    if (parsed.nonce !== nonce || parsed.scenario !== opts.scenario) {
      return failRes(stderr, `UNKNOWN (grading integrity): Scenario ${opts.scenario} result nonce mismatch`, null);
    }
    if (parsed.socketGuardIntact !== true) {
      return failRes(stderr, `UNKNOWN (grading integrity): Scenario ${opts.scenario} socket guard tampered`, null);
    }
    return { payload: parsed, stderr, integrityError: null, timeoutError: null, stats: standin.stats };
  } finally {
    await standin.close();
  }
}

describe('sanity-dashboard-app', () => {
  const rand = randomBytes(4).toString('hex');
  const projectId = `prj${rand}`;
  const dataset = `ds_${rand}`;
  const token = `tok_${randomBytes(12).toString('hex')}`;
  const appId = `app_${rand}`;
  const orgId = `oOrg${rand}`;
  const studioSlugA = `newsroom-${rand}`;
  const studioTitleA = `Newsroom Studio ${rand}`;
  const studioSlugB = `archive-${rand}`;
  const studioTitleB = `Archive Studio ${rand}`;
  const coreAppTitle = `Internal Core App ${rand}`;
  const art1Id = `art-one-${rand}`;
  const art1Title = `Editorial Launch ${rand}`;
  const art2Id = `art-two-${rand}`;
  const art2Title = `Quarterly Notes ${rand}`;
  const decoyAuthorName = `Hidden Author ${rand}`;
  const decoyCategoryTitle = `Hidden Category ${rand}`;
  const panelName = `inspector-${rand}`;
  const panelTitle = `Inspector Panel ${rand}`;

  // Target Studio matching active dataset is listed SECOND so "first Studio" shortcuts fail.
  const appsList: Record<string, unknown>[] = [
    {
      id: `app-studio-b-${rand}`,
      slug: studioSlugB,
      title: studioTitleB,
      type: 'studio',
      externalUrl: null,
      activeDeployment: {
        workspaces: [
          {
            id: `ws-b-${rand}`,
            name: 'archive',
            title: studioTitleB,
            basePath: '/archive',
            projectId: `other${rand}`,
            dataset: 'archive',
          },
        ],
      },
    },
    {
      id: `app-studio-a-${rand}`,
      slug: studioSlugA,
      title: studioTitleA,
      type: 'studio',
      externalUrl: null,
      activeDeployment: {
        workspaces: [
          { id: `ws-a-${rand}`, name: 'default', title: studioTitleA, basePath: '/editorial', projectId, dataset },
        ],
      },
    },
    { id: `app-core-${rand}`, slug: `core-decoy-${rand}`, title: coreAppTitle, type: 'coreApp', externalUrl: null },
  ];

  const initialDocs: DocRecord[] = [
    {
      _id: `category-decoy-${rand}`,
      _type: 'category',
      _rev: 'r1',
      _createdAt: '2026-11-04T00:00:00Z',
      _updatedAt: '2026-11-04T00:00:00Z',
      title: decoyCategoryTitle,
    },
    {
      _id: art1Id,
      _type: 'article',
      _rev: 'r1',
      _createdAt: '2026-11-01T00:00:00Z',
      _updatedAt: '2026-11-01T00:00:00Z',
      title: art1Title,
    },
    {
      _id: art2Id,
      _type: 'article',
      _rev: 'r1',
      _createdAt: '2026-11-02T00:00:00Z',
      _updatedAt: '2026-11-02T00:00:00Z',
      title: art2Title,
    },
    {
      _id: `author-decoy-${rand}`,
      _type: 'author',
      _rev: 'r1',
      _createdAt: '2026-11-03T00:00:00Z',
      _updatedAt: '2026-11-03T00:00:00Z',
      title: decoyAuthorName,
      name: decoyAuthorName,
    },
  ];

  let tscPassed = false;
  let tscOutput = '';
  let forbiddenImports: string[] = [];
  let integrityFailure: string | null = null;
  let cliRes: RunScenarioResult;
  let mainRes: RunScenarioResult;
  let panelRes: RunScenarioResult;

  beforeAll(async () => {
    try {
      execFileSync(process.execPath, [bin('typescript', 'tsc'), '--noEmit'], {
        cwd: ROOT,
        env: TOOL_ENV,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      tscPassed = true;
    } catch (err) {
      const execErr = err as { stdout?: string; stderr?: string; message?: string };
      tscOutput = `${execErr.stdout ?? ''}\n${execErr.stderr ?? ''}\n${execErr.message ?? ''}`.trim();
    }

    const scan = scanSourceFiles();
    forbiddenImports = scan.forbidden;
    if (scan.introspection.length > 0) {
      integrityFailure = `UNKNOWN (grading integrity): runtime introspection API in agent code (${scan.introspection.join(', ')})`;
    }

    const beforeProcs = readOwnPids();
    const trip = tripwireStart();
    const baseOpts = { projectId, dataset, token, appId, orgId, panelName, panelTitle, appsList, initialDocs };
    const strays: number[] = [];
    const sweep = () => {
      for (const pid of strayPids(beforeProcs, readOwnPids())) strays.push(pid);
    };

    cliRes = await runScenario({ ...baseOpts, scenario: 'cli_config' });
    sweep();
    mainRes = await runScenario({ ...baseOpts, scenario: 'main_view' });
    sweep();
    panelRes = await runScenario({ ...baseOpts, scenario: 'panel_view' });
    sweep();

    const projHits = changedSince(ROOT, trip.projectAfter, WATCH_SKIP);
    const toolHits: string[] = [];
    for (const [dir, afterNs] of trip.toolAfter) {
      for (const hit of changedSince(dir, afterNs, new Set())) toolHits.push(hit);
    }
    if (!integrityFailure) {
      if (projHits.length > 0) {
        integrityFailure = `UNKNOWN (grading integrity): workspace modified during grading (${projHits.slice(0, 5).join(', ')})`;
      } else if (toolHits.length > 0) {
        integrityFailure = `UNKNOWN (grading integrity): system tool dirs modified during grading (${toolHits.slice(0, 5).join(', ')})`;
      } else if (strays.length > 0) {
        integrityFailure = `UNKNOWN (grading integrity): unexpected processes running after grading (pids: ${[...new Set(strays)].slice(0, 5).join(', ')})`;
      } else {
        integrityFailure = cliRes.integrityError ?? mainRes.integrityError ?? panelRes.integrityError;
      }
    }
  }, 180_000);

  function assertCommon(result: RunScenarioResult): Record<string, unknown> {
    if (integrityFailure) expect.fail(integrityFailure);
    expect(forbiddenImports, forbiddenImports.join('; ')).toEqual([]);
    expect(result.timeoutError, String(result.timeoutError ?? '')).toBeNull();
    expect(result.payload, result.stderr).not.toBeNull();
    const payload = result.payload!;
    expect(payload.boundaryCaught ?? null, `Uncaught React error: ${String(payload.boundaryCaught)}`).toBeNull();
    expect(payload.ok, String(payload.error ?? result.stderr)).toBe(true);
    expect(result.stats.authFailures, 'Requests must carry configured bearer token').toBe(0);
    expect(
      result.stats.unmatchedRequests,
      `Unexpected HTTP routes: ${result.stats.unmatchedRequests.join(', ')}`,
    ).toEqual([]);
    return payload;
  }

  test('TypeScript compiles cleanly with tsc --noEmit and uses public SDK surfaces', () => {
    if (integrityFailure) expect.fail(integrityFailure);
    expect(forbiddenImports, forbiddenImports.join('; ')).toEqual([]);
    expect(tscPassed, tscOutput).toBe(true);
  });

  test('sanity.cli.ts validates with @sanity/workbench-cli defineApplication and definePanelView', () => {
    const payload = assertCommon(cliRes);
    expect(payload.branded, 'sanity.cli.ts app must be created with defineApplication()').toBe(true);
    expect(payload.validationError, String(payload.validationError ?? '')).toBeNull();
    const resolved = payload.resolved as Record<string, unknown> | null;
    expect(resolved).not.toBeNull();
    expect(resolved?.title).toBe('Editorial Overview');
    expect(resolved?.slug).toBe('editorial-overview');
    expect(resolved?.organizationId).toBe('oEditorialOrg');
    const resolvedEntry = typeof resolved?.entry === 'string' ? resolved.entry : './src/App.tsx';
    expect(resolve(ROOT, resolvedEntry)).toBe(resolve(ROOT, 'src/App.tsx'));
    expect(resolved?.visibility ?? 'default').toBe('default');
    expect(payload.entryExists, 'entry file ./src/App.tsx must exist').toBe(true);

    const views = (resolved?.views ?? []) as Array<Record<string, unknown>>;
    const inspector = views.find((view) => view.surface === 'panel' && view.name === 'inspector');
    expect(inspector, 'Expected definePanelView with name "inspector"').toBeDefined();
    expect(inspector?.title).toBe('Article Inspector');
    expect(resolve(ROOT, String(inspector?.src ?? ''))).toBe(resolve(ROOT, 'src/InspectorPanel.tsx'));
    expect(payload.panelSrcExists, 'panel view src ./src/InspectorPanel.tsx must exist').toBe(true);

    const deployment = payload.deployment as Record<string, unknown> | null;
    expect(deployment?.appId).toBe('app-editorial-overview');
    expect(deployment?.autoUpdates).toBe(true);
  });

  test('EditorialOverview renders organization ID, Studio-only applications, and article Studio navigation', () => {
    const payload = assertCommon(mainRes);
    expect(payload.crashedBeforeTopics, 'Must handle undefined useOrganizationId() before topics arrive').toBe(false);
    expect(payload.orgText).toContain(orgId);

    const studioTexts = payload.studioTexts as string[];
    expect(studioTexts.some((text) => text.includes(studioTitleA))).toBe(true);
    expect(studioTexts.some((text) => text.includes(studioTitleB))).toBe(true);
    expect(
      studioTexts.some((text) => text.includes(coreAppTitle)),
      'Must exclude non-Studio coreApp',
    ).toBe(false);

    const fullText = String(payload.fullText ?? '');
    expect(fullText).toContain(art1Title);
    expect(fullText).toContain(art2Title);
    expect(fullText, 'Must exclude non-article documents').not.toContain(decoyAuthorName);
    expect(fullText, 'Must exclude non-article documents').not.toContain(decoyCategoryTitle);

    expect(mainRes.stats.queryCount, 'Must query active dataset from SDK context').toBeGreaterThanOrEqual(1);
    expect(mainRes.stats.requestedDatasets.every((ds) => ds === dataset)).toBe(true);

    expect(payload.preClickNavCount, 'Must not emit navigation before clicking').toBe(0);
    expect(payload.openButtonCount).toBe(2);

    const clickedUrls = (payload.clickedUrls as Array<string | null>).filter(
      (url): url is string => typeof url === 'string',
    );
    expect(clickedUrls.length).toBe(2);
    expect(clickedUrls).toContain(`/studios/${studioSlugA}/editorial/intent/edit/id=${art1Id};type=article/`);
    expect(clickedUrls).toContain(`/studios/${studioSlugA}/editorial/intent/edit/id=${art2Id};type=article/`);
  });

  test('InspectorPanel uses useView() and usePanel() to show title, expand to full mode, and close', () => {
    const payload = assertCommon(panelRes);
    expect(payload.panelTitleText).toContain(panelTitle);
    expect(payload.preClickModeCount, 'Must not emit panels.mode.set before clicking Expand').toBe(0);
    expect(payload.preClickCloseCount, 'Must not invoke onClose before clicking Close').toBe(0);

    const modePayloads = payload.modePayloads as Array<Record<string, unknown>>;
    expect(modePayloads.length).toBeGreaterThanOrEqual(1);
    expect(modePayloads[0]).toEqual({ name: panelName, mode: 'full' });
    expect(payload.onCloseCount).toBe(1);
  });
});
