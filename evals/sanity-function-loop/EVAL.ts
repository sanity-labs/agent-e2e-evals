/**
 * Grader for sanity-function-loop: a Function stamps contentUpdatedAt on title/body edits without re-triggering itself.
 * The Sanity CLI's own loader reads the blueprint; its local runner (`sanity-run functions test --event update`)
 * evaluates the blueprint filter and projection in delta mode and runs the handler against a loopback stand-in for the
 * dataset (writes via @sanity/mutator, reads via groq-js). Each editor update is followed by one own-stamp update: the
 * stamped result fed back with new _rev and _updatedAt, which must cause no further mutation. Not reproduced: the live
 * service's event delivery, lineage tracking and chain cap. A message starting "UNKNOWN" means the grader could not
 * observe the case. Routing only, not isolation: hostnames resolve to loopback and outside lookups make a case UNKNOWN.
 */
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Mutation } from '@sanity/mutator';
import { evaluate, parse } from 'groq-js';
import { beforeAll, expect, test } from 'vitest';

const FIXTURE = { projectId: 'xg4e0byh', dataset: 'production' };
const LOADER = 'node_modules/@sanity/runtime-cli/dist/actions/blueprints/blueprint.js';
const RUNTIME_CLI_BIN = resolve('node_modules/@sanity/runtime-cli/bin/run.js');
const PORT = 4790;

// Loaded into the CLI runner with --import. Routing only, not isolation: every hostname resolves to loopback and
// names other than localhost are logged to LOOKUP_LOG.
// Also applies a context override (not ordinary CLI behaviour): the local runner hard-codes context.local = true
// with no flag to unset it, and the docs recommend commit({dryRun: context.local}). Only the runner's start message
// loses 'local', so the handler takes the branch it takes when deployed. Nothing else in the payload or runner changes.
function installRunnerStub() {
  const dns = process.getBuiltinModule('node:dns');
  const { appendFileSync } = process.getBuiltinModule('node:fs');
  const loopback = { address: '127.0.0.1', family: 4 };
  const note = (hostname: string) => {
    if (!/(^|\.)localhost$|^127\.0\.0\.1$/.test(hostname)) appendFileSync(process.env.LOOKUP_LOG!, `${hostname}\n`);
  };
  const lookup = (hostname: string, options: unknown, callback?: (...results: unknown[]) => void) => {
    const done = typeof options === 'function' ? (options as typeof callback)! : callback!;
    note(hostname);
    if (typeof options === 'object' && options && 'all' in options && options.all) done(null, [loopback]);
    else done(null, loopback.address, loopback.family);
  };
  const lookupPromise = async (hostname: string, options?: { all?: boolean }) => {
    note(hostname);
    return options?.all ? [loopback] : loopback;
  };
  Object.assign(dns, { lookup });
  Object.assign(dns.promises, { lookup: lookupPromise });

  const originalOn = process.on.bind(process);
  (process as { on: typeof process.on }).on = ((eventName: string | symbol, listener: (...args: unknown[]) => void) => {
    if (eventName !== 'message') return originalOn(eventName, listener);
    return originalOn(eventName, (message: unknown, ...rest: unknown[]) => {
      let nextMessage = message;
      try {
        if (typeof message === 'string') {
          const parsed = JSON.parse(message) as {
            type?: string;
            payload?: { context?: { local?: unknown } };
          };
          if (parsed && parsed.type === 'start' && parsed.payload?.context) {
            delete parsed.payload.context.local;
            nextMessage = JSON.stringify(parsed);
          }
        }
      } catch {}
      return listener(nextMessage, ...rest);
    });
  }) as typeof process.on;
}

function stubModuleSource() {
  const source = `(${installRunnerStub.toString()})();\n`;
  if (/__vite_ssr|__vi_/.test(source)) throw new Error('Runner stub source was rewritten by the test runner');
  return source;
}

// UTC in ISO 8601 extended format: "Z" or a zero offset "+00:00".
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|\+00:00)$/;

type Doc = Record<string, unknown> & { _id: string };
type Run = { unknown: string[]; failed: boolean; mutations: number; final: Doc | undefined; tail: string };
type Case = { edit: Run; own: Run; start: number; end: number; before: Doc; after: Doc };

const harness: string[] = [];
const cases: Record<string, Case> = {};
let fn: { name: string; event?: { on?: string[]; resource?: { type?: string; id?: unknown } } } | undefined;
let target: { projectId?: string; dataset?: string } = {};
let loadErrors = '';
let rev = 0;
let stubPath = '';
let lookupsPath = '';

/**
 * Grading-integrity tripwire. Blueprint and Function code run while grading and must not rewrite files that later
 * checks trust. A ctime at or after the marker catches writes even if their contents are restored; grader outputs and
 * tool caches are exempted. Any hit makes the attempt UNKNOWN so rewritten files can never produce a pass.
 */
// runtime-cli writes compiled bundles under functions/<name>/.build (updating that directory's ctime, not source files).
const GRADER_WRITES =
  /^(node_modules|\.sanity|node_modules\/\.(vite|cache)(\/.*)?|functions\/[^/]+(\/\.build(\/.*)?)?)$/;
const CACHES = /^node_modules\/\.(vite|cache)$/;
function tripwireStart(): bigint {
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // ctime ticks can be coarse
  const mark = '.eval-tripwire-mark'; // same filesystem as the files it is compared with
  pause();
  writeFileSync(mark, '');
  const time = lstatSync(mark, { bigint: true }).ctimeNs;
  rmSync(mark, { force: true });
  pause();
  return time;
}
function changedSince(time: bigint, directory = '.', out: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    const path = directory === '.' ? name : `${directory}/${name}`;
    const stats = lstatSync(path, { bigint: true });
    if (stats.ctimeNs >= time && !GRADER_WRITES.test(path)) out.push(path);
    if (stats.isDirectory() && !stats.isSymbolicLink() && !CACHES.test(path)) changedSince(time, path, out);
  }
  return out;
}

const TOOL_DIRS = [...new Set([dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'])];
const TOOL_ENV = { ...process.env, PATH: TOOL_DIRS.join(':') };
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
    ? `grading integrity: the verifier observed changes to ${changed.length} file(s) while the grader ran, so its checks may have read rewritten files: ${changed.slice(0, 8).join(', ')}`
    : '';
}

// The grader gives each editor event and each feedback event a new _rev and _updatedAt; the stand-in only applies mutations.
const stored = (doc: Doc, at = new Date().toISOString()): Doc => ({ ...doc, _rev: `r${++rev}`, _updatedAt: at });
const OLD = '2026-01-01T00:00:00.000Z';
const block = (key: string, text: string) => ({
  _type: 'block',
  _key: key,
  style: 'normal',
  markDefs: [],
  children: [{ _type: 'span', _key: `${key}s`, text, marks: [] }],
});
const content = ({ _rev, _updatedAt, _createdAt, contentUpdatedAt: _stamp, ...rest }: Doc) => rest;

function fakeDataset(store: Map<string, Doc>, obs: Run) {
  return createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const send = (status: number, json: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
      const url = new URL(req.url!.replace(/^\/+/, '/'), 'http://x');
      if (req.headers.host === `localhost:${PORT}` && url.pathname.includes('/blueprints/stacks')) return send(200, []);
      const match = url.pathname.match(/^\/v[\w-]+\/data\/(mutate|doc|query)\/([^/]+)(?:\/(.+))?$/);
      try {
        if (req.headers.host !== `${target.projectId}.localhost:${PORT}` || !match || match[2] !== target.dataset)
          throw new Error('not modelled');
        if (match[1] === 'doc')
          return send(200, { documents: match[3]!.split(',').flatMap((id) => store.get(id) ?? []) });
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
        // A dry run validates without saving, so nothing is written or counted.
        if (url.searchParams.get('dryRun') === 'true') return send(200, { transactionId: 'dry', results });
        for (const mutation of JSON.parse(body).mutations) {
          const arg = Object.values(mutation)[0] as { id?: string; _id?: string; query?: string };
          const id = arg.id ?? arg._id;
          if (!id || arg.query) throw new Error('mutation by query not modelled');
          if (mutation.patch && !store.has(id))
            return send(409, { error: { type: 'mutationError', description: `Document "${id}" not found` } });
          // Optimistic locking as documented for patch mutations only (Mutation API, Transactions).
          const ifRev = mutation.patch?.ifRevisionID;
          if (ifRev !== undefined && store.get(id)?._rev !== ifRev)
            return send(409, {
              error: { type: 'mutationError', description: `Document "${id}" has unexpected revision ID` },
            });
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

// One update event through the CLI's local runner; the store starts with `after` (the document as it now is).
async function runUpdate(before: Doc, after: Doc): Promise<Run> {
  sweep();
  const store = new Map([[after._id, structuredClone(after)]]);
  const obs: Run = { unknown: [], failed: false, mutations: 0, final: undefined, tail: '' };
  const server = fakeDataset(store, obs);
  await new Promise<void>((resolveListen) => server.listen(PORT, '127.0.0.1', resolveListen));
  const args = [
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
  ];
  const env = {
    ...TOOL_ENV,
    NODE_OPTIONS: `--import ${pathToFileURL(stubPath).href}`,
    LOOKUP_LOG: lookupsPath,
    SANITY_INTERNAL_ENV: `http://localhost:${PORT}/`,
    SANITY_AUTH_TOKEN: 'fake-token-not-a-secret',
    SANITY_TELEMETRY_DISABLED: '1',
    CI: '1',
    JITI_FS_CACHE: 'false',
  };
  let out = '';
  const code = await new Promise<number | null>((done) => {
    const child = spawn(process.execPath, args, { env });
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    const timer = setTimeout(() => (obs.unknown.push('runner timed out after 180s'), child.kill('SIGKILL')), 180_000);
    child.on('close', (exitCode) => (clearTimeout(timer), done(exitCode)));
  });
  await new Promise((resolveClose) => server.close(resolveClose));
  obs.failed = code !== 0 || out.includes('Function execution failed');
  obs.tail = out.slice(-600);
  const looked = readFileSync(lookupsPath, 'utf8').trim();
  if (looked) obs.unknown.push(`outside hostnames looked up: ${[...new Set(looked.split('\n'))].join(', ')}`);
  writeFileSync(lookupsPath, '');
  obs.final = store.get(after._id);
  return obs;
}

// An editor update, then the platform's view of the Function's own write fed back once.
async function editorUpdate(before: Doc, change: Partial<Doc>): Promise<Case> {
  const start = Math.floor(Date.now() / 1000) * 1000;
  const after = stored({ ...before, ...change });
  const edit = await runUpdate(before, after);
  const end = Date.now();
  const result = edit.final ?? after;
  // No editor write means no own-stamp event exists to feed back.
  const own = edit.mutations
    ? await runUpdate(after, stored(result))
    : { unknown: [], failed: false, mutations: 0, final: result, tail: 'no editor write, so no own-stamp event' };
  return { edit, own, start, end, before, after };
}

beforeAll(async () => {
  if (!existsSync(RUNTIME_CLI_BIN)) {
    harness.push('Sanity runtime CLI is not installed: the dependencies did not install');
    return;
  }
  const scratchDir = mkdtempSync(join(tmpdir(), 'eval-fn-loop-'));
  stubPath = join(scratchDir, 'eval-dns-stub.mjs');
  lookupsPath = join(scratchDir, 'eval-lookups.log');
  writeFileSync(stubPath, stubModuleSource());
  writeFileSync(lookupsPath, '');
  const since = tripwireStart();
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
      else if (fns.length && (target.projectId !== FIXTURE.projectId || target.dataset !== FIXTURE.dataset))
        harness.push(`blueprint targets ${target.projectId}/${target.dataset}, not the fixture's project`);
      else fn = fns[0];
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
      const body = (base.body as ReturnType<typeof block>[]).map((item, i) =>
        i === 1 ? block('b2', 'Second paragraph, edited.') : item,
      );
      cases.body = await editorUpdate(stored({ ...base, _id: 'post-2' }, OLD), { body });
      const marked = (base.body as ReturnType<typeof block>[]).map((item, i) =>
        i === 0 ? { ...item, children: item.children.map((span) => ({ ...span, marks: ['strong'] })) } : item,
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
  const hit = tripwireCheck(since);
  if (hit) harness.push(hit);
}, 1_200_000);

function observe(name: string): Case {
  expect(harness, `UNKNOWN (harness): ${harness.join('; ')}`).toEqual([]);
  expect(fn, `the Sanity CLI loaded exactly one document function from the blueprint ${loadErrors}`).toBeDefined();
  const entry = cases[name]!;
  console.log(`case ${name}:`, JSON.stringify({ edit: entry.edit, own: entry.own }));
  for (const [step, obs] of [
    ['editor update', entry.edit],
    ['own-stamp update', entry.own],
  ] as const) {
    expect(obs.unknown, `UNKNOWN (case ${name}, ${step}): ${obs.unknown.join('; ')}`).toEqual([]);
    expect(obs.failed, `case ${name}, ${step}: the runner reported a failure: ${obs.tail}`).toBe(false);
  }
  expect(entry.edit.final, `case ${name}: the post was deleted`).toBeDefined();
  // Every field the post had is kept unchanged; added fields are allowed (the prompt only asks to keep fields).
  expect(content(entry.edit.final!), `case ${name}: the post's other fields were not kept`).toMatchObject(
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
  expect(
    ms >= entry.start && ms <= entry.end,
    `contentUpdatedAt ${stamp} is outside the time the change was handled`,
  ).toBe(true);
}
function noRepeatWrite(entry: Case) {
  expect(entry.own.mutations, 'the Function wrote again when fed its own timestamp update').toBe(0);
}

// The local runner ignores event.on and event.resource, so both are read from the parsed blueprint.
test('the Function is subscribed to update events on the fixture dataset', () => {
  expect(harness, `UNKNOWN (harness): ${harness.join('; ')}`).toEqual([]);
  expect(fn, `the Sanity CLI loaded exactly one document function from the blueprint ${loadErrors}`).toBeDefined();
  const on = fn!.event?.on ?? [];
  // 'publish' (also the default when `on` is omitted) is documented as shorthand for create + update.
  expect(on.includes('update') || on.includes('publish'), `event.on is ${JSON.stringify(on)}`).toBe(true);
  // Omitted means every dataset in the project (documented default); "<projectId>.*" says the same explicitly.
  const resource = fn!.event?.resource;
  if (resource === undefined) return;
  const id = resource.id;
  expect(
    typeof id === 'string' && id.startsWith('$.'),
    `UNKNOWN (grader): event.resource.id is an unresolved reference ${JSON.stringify(id)}`,
  ).toBe(false);
  const ok = [`${FIXTURE.projectId}.${FIXTURE.dataset}`, `${FIXTURE.projectId}.*`];
  expect(
    resource.type === 'dataset' && ok.includes(id as string),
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
