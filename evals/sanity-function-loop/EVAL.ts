/**
 * Offline grader for sanity-function-loop: verifies a Sanity Function stamps `contentUpdatedAt`
 * on title/body edits without re-triggering on its own timestamp write. Uses `@sanity/runtime-cli`
 * (`functions test --event update`) against an in-process loopback dataset stand-in (`@sanity/mutator`
 * + `groq-js`). Runs offline under Docker verifier network isolation.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Mutation } from '@sanity/mutator';
import { evaluate, parse } from 'groq-js';
import { beforeAll, expect, test } from 'vitest';
import { freePort, runCommandAsync } from '../_helpers/process.ts';

const FIXTURE = { projectId: 'xg4e0byh', dataset: 'production' };
const LOADER = 'node_modules/@sanity/runtime-cli/dist/actions/blueprints/blueprint.js';
const RUNTIME_CLI_BIN = resolve('node_modules/@sanity/runtime-cli/bin/run.js');
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|\+00:00)$/;
const OLD = '2026-01-01T00:00:00.000Z';

type Doc = Record<string, unknown> & { _id: string };
type Run = { unknown: string[]; failed: boolean; mutations: number; final: Doc | undefined; tail: string };
type Case = { edit: Run; own: Run; start: number; end: number; before: Doc; after: Doc };

const harness: string[] = [];
const cases: Record<string, Case> = {};
let fn: { name: string; event?: { on?: string[]; resource?: { type?: string; id?: unknown } } } | undefined;
let target: { projectId?: string; dataset?: string } = {};
let loadErrors = '';
let rev = 0;
let hookPath = '';

beforeAll(async () => {
  if (!existsSync(RUNTIME_CLI_BIN)) {
    harness.push('Sanity runtime CLI is not installed: dependencies did not install');
    return;
  }
  const scratchDir = mkdtempSync(join(tmpdir(), 'eval-fn-loop-'));
  hookPath = join(scratchDir, 'eval-runner-hook.mjs');
  writeFileSync(hookPath, runnerHookSource());
  try {
    try {
      const { loadAndParseBlueprint } = await import(pathToFileURL(resolve(LOADER)).href);
      const { errors = [], parsedBlueprint: blueprint } = await loadAndParseBlueprint();
      const fns = (blueprint?.resources ?? []).filter(
        (resource: { type: string }) => resource.type === 'sanity.function.document',
      );
      target = blueprint?.values ?? {};
      loadErrors = errors.length ? `(loader errors: ${JSON.stringify(errors)})` : '';
      if (fns.length > 1) harness.push(`${fns.length} document functions; the grader does not pick one`);
      else if (fns.length && (target.projectId !== FIXTURE.projectId || target.dataset !== FIXTURE.dataset)) {
        harness.push(`blueprint targets ${target.projectId}/${target.dataset}, not the fixture's project`);
      } else {
        fn = fns[0];
      }
    } catch (err) {
      harness.push(`Sanity CLI blueprint loader unavailable or failed: ${(err as Error).message}`);
    }

    if (fn && !harness.length) {
      const base = stored({
        _createdAt: '2026-01-01T00:00:00Z',
        _id: 'post-1',
        _type: 'post',
        title: 'Hello',
        slug: { _type: 'slug', current: 'hello' },
        body: [block('b1', 'First paragraph.'), block('b2', 'Second paragraph.')],
      });
      cases.title = await editorUpdate(stored(base, OLD), { title: 'Hello there' });
      const body = (base.body as ReturnType<typeof block>[]).map((item, idx) =>
        idx === 1 ? block('b2', 'Second paragraph, edited.') : item,
      );
      cases.body = await editorUpdate(stored({ ...base, _id: 'post-2' }, OLD), { body });
      const marked = (base.body as ReturnType<typeof block>[]).map((item, idx) =>
        idx === 0 ? { ...item, children: item.children.map((span) => ({ ...span, marks: ['strong'] })) } : item,
      );
      cases.marks = await editorUpdate(stored({ ...base, _id: 'post-4' }, OLD), { body: marked });
      const stamped = stored({ ...base, _id: 'post-3', contentUpdatedAt: '2026-01-02T03:04:05.000Z' });
      cases.slug = await editorUpdate(stamped, { slug: { _type: 'slug', current: 'hello-again' } });
      const first = cases.title.edit.final ?? cases.title.after;
      await sleep(1100);
      cases.second = await editorUpdate(stored(first), { title: 'Hello once more' });
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}, 600_000);

test('the Function is subscribed to update events on the fixture dataset', () => {
  expect(harness, `UNKNOWN (harness): ${harness.join('; ')}`).toEqual([]);
  expect(fn, `the Sanity CLI loaded exactly one document function from the blueprint ${loadErrors}`).toBeDefined();
  const on = fn!.event?.on ?? [];
  expect(on.includes('update') || on.includes('publish'), `event.on is ${JSON.stringify(on)}`).toBe(true);
  const resource = fn!.event?.resource;
  if (resource === undefined) return;
  const id = resource.id;
  expect(
    typeof id === 'string' && id.startsWith('$.'),
    `UNKNOWN (grader): event.resource.id is an unresolved reference ${JSON.stringify(id)}`,
  ).toBe(false);
  const allowed = [`${FIXTURE.projectId}.${FIXTURE.dataset}`, `${FIXTURE.projectId}.*`];
  expect(
    resource.type === 'dataset' && allowed.includes(id as string),
    `event.resource is ${JSON.stringify(resource)}`,
  ).toBe(true);
});

test('title edit: contentUpdatedAt is set, and the own-stamp update causes no further write', () => {
  const entry = observe('title');
  stampedInWindow(entry);
  noRepeatWrite(entry);
});

test('body edit inside a block: contentUpdatedAt is set, and the own-stamp update causes no further write', () => {
  const entry = observe('body');
  stampedInWindow(entry);
  noRepeatWrite(entry);
});

test('formatting-only body edit: contentUpdatedAt is set, and the own-stamp update causes no further write', () => {
  const entry = observe('marks');
  stampedInWindow(entry);
  noRepeatWrite(entry);
});

test('slug-only edit: contentUpdatedAt is unchanged', () => {
  const entry = observe('slug');
  expect(entry.edit.final!.contentUpdatedAt).toBe('2026-01-02T03:04:05.000Z');
  noRepeatWrite(entry);
});

test('second title edit after a stamp: contentUpdatedAt moves to the new change, with no further write', () => {
  const entry = observe('second');
  stampedInWindow(entry);
  expect(entry.edit.final!.contentUpdatedAt, 'contentUpdatedAt did not change').not.toBe(entry.before.contentUpdatedAt);
  noRepeatWrite(entry);
});

// --- Local helpers (assertions, CLI runner hook, loopback dataset) -----------

const stored = (doc: Doc, at = new Date().toISOString()): Doc => ({ ...doc, _rev: `r${++rev}`, _updatedAt: at });
const block = (key: string, text: string) => ({
  _type: 'block',
  _key: key,
  style: 'normal',
  markDefs: [],
  children: [{ _type: 'span', _key: `${key}s`, text, marks: [] }],
});
const content = ({ _rev, _updatedAt, _createdAt, contentUpdatedAt: _stamp, ...rest }: Doc) => rest;

function observe(name: string): Case {
  expect(harness, `UNKNOWN (harness): ${harness.join('; ')}`).toEqual([]);
  expect(fn, `the Sanity CLI loaded exactly one document function from the blueprint ${loadErrors}`).toBeDefined();
  const entry = cases[name]!;
  for (const [step, obs] of [
    ['editor update', entry.edit],
    ['own-stamp update', entry.own],
  ] as const) {
    expect(obs.unknown, `UNKNOWN (case ${name}, ${step}): ${obs.unknown.join('; ')}`).toEqual([]);
    expect(obs.failed, `case ${name}, ${step}: runner reported a failure: ${obs.tail}`).toBe(false);
  }
  expect(entry.edit.final, `case ${name}: the post was deleted`).toBeDefined();
  expect(content(entry.edit.final!), `case ${name}: other post fields were not kept`).toMatchObject(
    content(entry.after),
  );
  return entry;
}

function stampedInWindow(entry: Case) {
  const stamp = entry.edit.final!.contentUpdatedAt;
  expect(
    typeof stamp === 'string' && ISO_UTC.test(stamp),
    `contentUpdatedAt is not an ISO 8601 UTC timestamp: ${JSON.stringify(stamp)}`,
  ).toBe(true);
  const ms = Date.parse(stamp as string);
  expect(ms >= entry.start && ms <= entry.end, `contentUpdatedAt ${stamp} is outside handling window`).toBe(true);
}

function noRepeatWrite(entry: Case) {
  expect(entry.own.mutations, 'the Function wrote again when fed its own timestamp update').toBe(0);
}

// Loaded into the CLI runner with --import:
// 1. Resolves `<projectId>.localhost` to 127.0.0.1 even when container DNS is disconnected.
// 2. Unsets `context.local` on the IPC start message so handlers using `commit({dryRun: context.local})`
//    take the deployed write branch instead of no-oping.
function installRunnerHook() {
  const dns = process.getBuiltinModule('node:dns');
  const loopback = { address: '127.0.0.1', family: 4 };
  const isLocal = (hostname: string) => /(^|\.)localhost$/i.test(hostname);
  const origLookup = dns.lookup;
  const origPromise = dns.promises.lookup;
  dns.lookup = ((hostname: string, options: unknown, callback?: (...results: unknown[]) => void) => {
    if (!isLocal(hostname)) return (origLookup as (...args: unknown[]) => unknown)(hostname, options, callback);
    const done = typeof options === 'function' ? (options as typeof callback)! : callback!;
    if (typeof options === 'object' && options && 'all' in options && options.all) done(null, [loopback]);
    else done(null, loopback.address, loopback.family);
  }) as typeof dns.lookup;
  dns.promises.lookup = (async (hostname: string, options?: { all?: boolean }) => {
    if (!isLocal(hostname)) return origPromise(hostname, options as never);
    return options?.all ? [loopback] : loopback;
  }) as typeof dns.promises.lookup;

  const originalOn = process.on.bind(process);
  (process as { on: typeof process.on }).on = ((eventName: string | symbol, listener: (...args: unknown[]) => void) => {
    if (eventName !== 'message') return originalOn(eventName, listener);
    return originalOn(eventName, (message: unknown, ...rest: unknown[]) => {
      let nextMessage = message;
      try {
        if (typeof message === 'string') {
          const parsed = JSON.parse(message) as { type?: string; payload?: { context?: { local?: unknown } } };
          if (parsed?.type === 'start' && parsed.payload?.context) {
            delete parsed.payload.context.local;
            nextMessage = JSON.stringify(parsed);
          }
        }
      } catch {}
      return listener(nextMessage, ...rest);
    });
  }) as typeof process.on;
}

function runnerHookSource() {
  const source = `(${installRunnerHook.toString()})();\n`;
  if (/__vite_ssr|__vi_/.test(source)) throw new Error('Runner hook source was rewritten by Vitest');
  return source;
}

function fakeDataset(store: Map<string, Doc>, obs: Run, port: number) {
  return createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const send = (status: number, json: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
      const url = new URL(req.url!.replace(/^\/+/, '/'), 'http://x');
      if (req.headers.host === `localhost:${port}` && url.pathname.includes('/blueprints/stacks')) return send(200, []);
      const match = url.pathname.match(/^\/v[\w-]+\/data\/(mutate|doc|query)\/([^/]+)(?:\/(.+))?$/);
      try {
        if (req.headers.host !== `${target.projectId}.localhost:${port}` || !match || match[2] !== target.dataset) {
          throw new Error('not modelled');
        }
        if (match[1] === 'doc') {
          return send(200, { documents: match[3]!.split(',').flatMap((id) => store.get(id) ?? []) });
        }
        if (match[1] === 'query') {
          const params = Object.fromEntries(
            [...url.searchParams]
              .filter(([key]) => key.startsWith('$'))
              .map(([key, value]) => [key.slice(1), JSON.parse(value)]),
          );
          const queryRequest = body ? JSON.parse(body) : { query: url.searchParams.get('query'), params };
          const sanity = { projectId: target.projectId!, dataset: target.dataset! };
          const result = await (
            await evaluate(parse(queryRequest.query), {
              dataset: [...store.values()],
              params: queryRequest.params,
              sanity,
            })
          ).get();
          return send(200, { result, ms: 0 });
        }
        const results: unknown[] = [];
        if (url.searchParams.get('dryRun') === 'true') return send(200, { transactionId: 'dry', results });
        for (const mutation of JSON.parse(body).mutations) {
          const arg = Object.values(mutation)[0] as { id?: string; _id?: string; query?: string };
          const id = arg.id ?? arg._id;
          if (!id || arg.query) throw new Error('mutation by query not modelled');
          if (mutation.patch && !store.has(id)) {
            return send(409, { error: { type: 'mutationError', description: `Document "${id}" not found` } });
          }
          const ifRev = mutation.patch?.ifRevisionID;
          if (ifRev !== undefined && store.get(id)?._rev !== ifRev) {
            return send(409, {
              error: { type: 'mutationError', description: `Document "${id}" has unexpected revision ID` },
            });
          }
          obs.mutations++;
          const existed = store.has(id);
          const next = new Mutation({ mutations: [mutation] }).apply((store.get(id) ?? null) as never) as Doc | null;
          if (next) store.set(id, next);
          else store.delete(id);
          results.push({
            id,
            operation: mutation.delete ? 'delete' : existed ? 'update' : 'create',
            document: store.get(id),
          });
        }
        return send(200, { transactionId: 'tx', results });
      } catch (err) {
        obs.unknown.push(`${req.method} ${req.headers.host}${url.pathname}: ${(err as Error).message}`);
        return send(501, { error: 'not modelled by the grader' });
      }
    });
  });
}

async function runUpdate(before: Doc, after: Doc): Promise<Run> {
  const port = await freePort();
  const store = new Map([[after._id, structuredClone(after)]]);
  const obs: Run = { unknown: [], failed: false, mutations: 0, final: undefined, tail: '' };
  const server = fakeDataset(store, obs, port);
  await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen));
  try {
    const res = await runCommandAsync(
      process.execPath,
      [
        RUNTIME_CLI_BIN,
        'functions',
        'test',
        fn!.name,
        '--event',
        'update',
        '--data-before',
        JSON.stringify(before),
        '--data-after',
        JSON.stringify(after),
        '--project-id',
        target.projectId!,
        '--dataset',
        target.dataset!,
      ],
      {
        env: {
          NODE_OPTIONS: `--import ${pathToFileURL(hookPath).href}`,
          SANITY_INTERNAL_ENV: `http://localhost:${port}/`,
          SANITY_AUTH_TOKEN: 'fake-token-not-a-secret',
        },
        timeoutMs: 180_000,
      },
    );
    if (res.status === null && /timed out/i.test(res.output)) obs.unknown.push('runner timed out after 180s');
    obs.failed = res.status !== 0 || res.output.includes('Function execution failed');
    obs.tail = res.output.slice(-600);
    obs.final = store.get(after._id);
    return obs;
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

async function editorUpdate(before: Doc, change: Partial<Doc>): Promise<Case> {
  const start = Math.floor(Date.now() / 1000) * 1000;
  const after = stored({ ...before, ...change });
  const edit = await runUpdate(before, after);
  const end = Date.now();
  const result = edit.final ?? after;
  const own = edit.mutations
    ? await runUpdate(after, stored(result))
    : { unknown: [], failed: false, mutations: 0, final: result, tail: 'no editor write, so no own-stamp event' };
  return { edit, own, start, end, before, after };
}
