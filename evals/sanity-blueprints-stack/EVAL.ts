/**
 * Offline grader for sanity-blueprints-stack.
 * Loads sanity.blueprint.ts inside a read-only Node 24 --permission subprocess with locked v8/socket
 * guards, serializes the resolved blueprint over grader fd 3, and validates resources, references,
 * Access policies, and GROQ filters/projections in the parent process.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, expect, test } from 'vitest';

type Obj = Record<string, any>;
type Issue = { type?: string; message?: string };
type BlueprintValidators = Record<
  | 'validateDataset'
  | 'validateCorsOrigin'
  | 'validatePermission'
  | 'validateRole'
  | 'validateProjectRole'
  | 'validateRobotToken'
  | 'validateDocumentFunction'
  | 'validateDocumentWebhook',
  (res: Obj) => Issue[]
>;
type GroqModule = {
  parse: (input: string, options?: { mode?: 'normal' | 'delta' }) => unknown;
  evaluate: (tree: unknown, options?: Obj) => Promise<{ get: () => Promise<unknown> }>;
};
type LoadOutcome = {
  projectId: string;
  ok: boolean;
  error: string;
  definerErrors: Issue[];
  blueprint: Obj | null;
  blockedOutbound: string[];
};

const ROOT = resolve(process.cwd());
const BLUEPRINT_PATH = resolve(ROOT, 'sanity.blueprint.ts');
const LOCAL_REQUIRE = createRequire(resolve(ROOT, 'package.json'));
const GRADER_WRITES = /^(node_modules|node_modules\/\.(vite|cache)(\/.*)?)$/;
const CACHES = /^node_modules\/\.(vite|cache)$/;
const TOOL_DIRS = Array.from(
  new Set([dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].filter((dir) => existsSync(dir))),
);
const TOOL_ENV: NodeJS.ProcessEnv = { ...process.env, PATH: TOOL_DIRS.join(':'), JITI_FS_CACHE: 'false' };

const VAL_REF_RE = /^\$\.values\.([A-Za-z0-9_-]+)$/;
const RES_REF_RE = /^\$\.resources\.([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?$/;
const API_VERSION_RE = /^v\d{4}-\d{2}-\d{2}$/;
const ALLOWED_BASE_READS = new Set([
  'sanity-project',
  'sanity-project-datasets',
  'sanity-project-roles',
  'sanity-project-members',
]);
const ALLOWED_FN_EVENTS = new Set(['publish', 'create', 'update', 'delete']);
const ALLOWED_WEBHOOK_EVENTS = new Set(['create', 'update', 'delete']);
const PUBLIC_ORIGIN = 'https://news.editorial.example';
const STUDIO_ORIGIN = 'https://studio.editorial.example';
const REVALIDATE_URL = 'https://news.editorial.example/api/revalidate';

const pauseMs = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function tripwireStart(): bigint {
  const mark = resolve(ROOT, '.eval-tripwire-mark');
  pauseMs(50);
  writeFileSync(mark, '');
  rmSync(mark, { force: true });
  const time = lstatSync(ROOT, { bigint: true }).ctimeNs + 1n;
  pauseMs(50);
  return time;
}

function changedSince(time: bigint, dir = ROOT, rel = '', out: string[] = []): string[] {
  if (rel === '' && lstatSync(ROOT, { bigint: true }).ctimeNs >= time) out.push('.');
  for (const name of readdirSync(dir)) {
    const abs = resolve(dir, name);
    const sub = rel ? `${rel}/${name}` : name;
    const stats = lstatSync(abs, { bigint: true });
    if (stats.ctimeNs >= time && !GRADER_WRITES.test(sub)) out.push(sub);
    if (stats.isDirectory() && !stats.isSymbolicLink() && !CACHES.test(sub)) changedSince(time, abs, sub, out);
  }
  return out;
}

function toolDirsChangedSince(time: bigint): string[] {
  const out: string[] = [];
  for (const dir of TOOL_DIRS) {
    if (lstatSync(dir, { bigint: true }).ctimeNs >= time) out.push(dir);
    for (const name of readdirSync(dir)) {
      if (lstatSync(resolve(dir, name), { bigint: true }).ctimeNs >= time) out.push(`${dir}/${name}`);
    }
  }
  return out;
}

function readOwnPids(): { pids: Set<string>; ok: boolean } {
  if (process.platform !== 'linux') return { pids: new Set(), ok: true };
  if (!existsSync('/proc')) return { pids: new Set(), ok: false };
  const uid = process.getuid?.();
  const pids = new Set<string>();
  const ppidOf = new Map<string, string>();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = readFileSync(`/proc/${entry}/status`, 'utf8');
      if (/^State:\s+Z/m.test(status)) continue;
      const uidLine = status.match(/^Uid:\s+(\d+)/m);
      const ppidLine = status.match(/^PPid:\s+(\d+)/m);
      if (!uidLine || (uid !== undefined && Number(uidLine[1]) !== uid)) continue;
      pids.add(entry);
      if (ppidLine?.[1]) ppidOf.set(entry, ppidLine[1]);
    } catch {
      // Process exited while reading /proc.
    }
  }
  const selfPid = String(process.pid);
  const ancestors = new Set<string>();
  for (let cur: string | undefined = selfPid; cur && cur !== '0' && cur !== '1' && !ancestors.has(cur); ) {
    ancestors.add(cur);
    cur = ppidOf.get(cur);
  }
  const isDesc = (pid: string): boolean => {
    const seen = new Set<string>();
    for (let cur: string | undefined = pid; cur && cur !== '0' && cur !== '1' && !seen.has(cur); ) {
      if (cur === selfPid) return true;
      seen.add(cur);
      cur = ppidOf.get(cur);
    }
    return false;
  };
  return { pids: new Set([...pids].filter((pid) => !ancestors.has(pid) && !isDesc(pid))), ok: true };
}

let baselinePids = new Set<string>();
const leftovers: string[] = [];

function sweepProcesses(): void {
  if (process.platform !== 'linux') return;
  const deadline = Date.now() + 10_000;
  while (true) {
    const { pids, ok } = readOwnPids();
    if (!ok) {
      leftovers.push('no /proc available on Linux');
      return;
    }
    const extra = [...pids].filter((pid) => !baselinePids.has(pid));
    if (extra.length === 0) return;
    if (Date.now() >= deadline) {
      leftovers.push(...extra);
      return;
    }
    pauseMs(150);
  }
}

function findSymlinks(dir = ROOT, rel = '', out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const abs = resolve(dir, name);
    const sub = rel ? `${rel}/${name}` : name;
    const stats = lstatSync(abs);
    if (stats.isSymbolicLink()) {
      out.push(sub);
      continue;
    }
    if (sub === 'node_modules' || sub === '.git') continue;
    if (stats.isDirectory()) findSymlinks(abs, sub, out);
  }
  return out;
}

const LOADER_SOURCE = `
import { readFileSync, writeSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const v8 = createRequire(import.meta.url)('node:v8');
const deny = (name) => () => { throw new Error('v8.' + name + ' is disabled during grading'); };
for (const name of [
  'getHeapSnapshot', 'writeHeapSnapshot', 'serialize', 'getHeapStatistics',
  'queryObjects', 'setFlagsFromString', 'setHeapSnapshotNearHeapLimit', 'startCpuProfile',
]) {
  Object.defineProperty(v8, name, { value: deny(name), writable: false, configurable: false });
}
syncBuiltinESMExports();
Object.freeze(v8);

const nonce = readFileSync(0, 'utf8').trim();
const blueprintPath = process.env.EVAL_BLUEPRINT_PATH;
const resolveUrl = process.env.EVAL_RESOLVE_URL;
const rootUrl = process.env.EVAL_ROOT_URL;
delete process.env.EVAL_BLUEPRINT_PATH;
delete process.env.EVAL_RESOLVE_URL;
delete process.env.EVAL_ROOT_URL;

const stringify = JSON.stringify;
const write = writeSync;
const killSelf = process.kill.bind(process, process.pid, 'SIGKILL');
const reflectApply = Reflect.apply;
const isArray = Array.isArray;
const arrSlice = Function.prototype.call.bind(Array.prototype.slice);
const strFn = String;
const numFn = Number;
const blockedOutbound = [];

const isLoopback = (host) => host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1';
const origConnect = net.Socket.prototype.connect;
function guardedConnect(...args) {
  let rawFirst = args[0];
  let rest = arrSlice(args, 1);
  if (isArray(rawFirst)) { rest = arrSlice(rawFirst, 1); rawFirst = rawFirst[0]; }
  if (typeof rawFirst === 'string') {
    blockedOutbound.push('path:' + rawFirst);
    throw new Error('outbound unix socket blocked');
  }
  if (rawFirst && typeof rawFirst === 'object') {
    const snap = { ...rawFirst };
    if (snap.path != null) { blockedOutbound.push('path:' + strFn(snap.path)); throw new Error('outbound unix socket blocked'); }
    if (snap.lookup != null) { blockedOutbound.push('lookup:' + strFn(snap.host ?? '')); throw new Error('custom socket lookup blocked'); }
    const host = snap.host == null ? '127.0.0.1' : strFn(snap.host);
    const port = snap.port == null ? '' : ':' + strFn(numFn(snap.port));
    if (!isLoopback(host)) { blockedOutbound.push(host + port); throw new Error('outbound network blocked: ' + host + port); }
    return reflectApply(origConnect, this, [snap, ...rest]);
  }
  const port = numFn(rawFirst);
  const host = typeof rest[0] === 'string' ? rest[0] : '127.0.0.1';
  const cb = typeof rest[0] === 'function' ? rest[0] : typeof rest[1] === 'function' ? rest[1] : undefined;
  if (!isLoopback(host)) { blockedOutbound.push(host + ':' + strFn(port)); throw new Error('outbound network blocked'); }
  return reflectApply(origConnect, this, cb !== undefined ? [{ port, host }, cb] : [{ port, host }]);
}
Object.defineProperty(net.Socket.prototype, 'connect', { value: guardedConnect, writable: false, configurable: false });

const done = (payload) => {
  let serialized = '';
  try {
    serialized = stringify(payload);
  } catch (caught) {
    serialized = stringify({
      ok: false,
      error: caught instanceof Error ? caught.message : strFn(caught),
      definerErrors: [],
      blueprint: null,
    });
  }
  const beforeProbe = blockedOutbound.length;
  let probeThrew = false;
  try { net.connect({ host: '198.51.100.1', port: 443 }).destroy(); } catch { probeThrew = true; }
  const probeBlocked =
    probeThrew &&
    blockedOutbound.length === beforeProbe + 1 &&
    blockedOutbound[beforeProbe] === '198.51.100.1:443';
  const externalBlocked = arrSlice(blockedOutbound, 0, beforeProbe);
  const tail =
    ',"nonce":' +
    stringify(nonce) +
    ',"blockedOutbound":' +
    stringify(externalBlocked) +
    ',"probeBlocked":' +
    (probeBlocked ? 'true' : 'false') +
    '}\\n';
  write(3, serialized.slice(0, -1) + tail);
  killSelf();
};

try {
  const [{ readBlueprint }, { validateBlueprint }] = await Promise.all([import(resolveUrl), import(rootUrl)]);
  const loaded = await readBlueprint({ path: blueprintPath });
  const blueprint = loaded?.blueprint ?? null;
  const definerErrors = blueprint ? validateBlueprint(blueprint) : [];
  done({ ok: true, error: '', definerErrors, blueprint });
} catch (caught) {
  done({ ok: false, error: caught instanceof Error ? caught.message : strFn(caught), definerErrors: [], blueprint: null });
}
`;

function loadBlueprintInSubprocess(projectId: string): { outcome: LoadOutcome | null; integrity: string } {
  const nonce = randomBytes(16).toString('hex');
  const proc = spawnSync(
    process.execPath,
    [
      '--frozen-intrinsics',
      '--permission',
      `--allow-fs-read=${ROOT}`,
      `--allow-fs-read=${realpathSync(ROOT)}`,
      `--allow-fs-read=${realpathSync(resolve(ROOT, 'node_modules'))}`,
      '--input-type=module',
      '-e',
      LOADER_SOURCE,
    ],
    {
      cwd: ROOT,
      input: `${nonce}\n`,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      timeout: 30_000,
      env: {
        PATH: TOOL_ENV.PATH,
        HOME: process.env.HOME,
        SANITY_PROJECT_ID: projectId,
        EVAL_BLUEPRINT_PATH: BLUEPRINT_PATH,
        EVAL_RESOLVE_URL: pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints/resolve')).href,
        EVAL_ROOT_URL: pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints')).href,
      },
    },
  );
  if (proc.error) return { outcome: null, integrity: `grading integrity: subprocess failed: ${proc.error.message}` };
  const rawPipe = typeof proc.output?.[3] === 'string' ? proc.output[3] : '';
  const lines = rawPipe.split('\n').filter((line) => line.length > 0);
  if (lines.length !== 1) {
    const stderr = (proc.stderr ?? '').trim().slice(0, 400);
    return {
      outcome: null,
      integrity: `grading integrity: expected 1 result line on fd 3, got ${lines.length}${stderr ? ` (${stderr})` : ''}`,
    };
  }
  let parsed: Obj;
  try {
    parsed = JSON.parse(lines[0] ?? '') as Obj;
  } catch (caught) {
    return { outcome: null, integrity: `grading integrity: malformed JSON on fd 3: ${String(caught)}` };
  }
  if (parsed.nonce !== nonce) return { outcome: null, integrity: 'grading integrity: result nonce mismatch' };
  if (parsed.probeBlocked !== true) return { outcome: null, integrity: 'grading integrity: socket guard probe failed' };
  return {
    integrity: '',
    outcome: {
      projectId,
      ok: parsed.ok === true,
      error: typeof parsed.error === 'string' ? parsed.error : '',
      definerErrors: Array.isArray(parsed.definerErrors) ? (parsed.definerErrors as Issue[]) : [],
      blueprint: parsed.blueprint && typeof parsed.blueprint === 'object' ? (parsed.blueprint as Obj) : null,
      blockedOutbound: Array.isArray(parsed.blockedOutbound) ? parsed.blockedOutbound.map(String) : [],
    },
  };
}

let integrityFailure = '';
let tscError = '';
let validators: BlueprintValidators;
let groq: GroqModule;
let runA: LoadOutcome | null = null;
let runB: LoadOutcome | null = null;
let projA = '';
let projB = '';

const checkIntegrity = (): void => {
  if (integrityFailure) expect.fail(`UNKNOWN (${integrityFailure})`);
};

function resolveValue(raw: unknown, values: Obj): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = VAL_REF_RE.exec(raw);
  if (!match?.[1]) return raw;
  return typeof values[match[1]] === 'string' ? (values[match[1]] as string) : undefined;
}

function collectStrings(value: unknown, path = '', out: Array<{ path: string; value: string }> = []): typeof out {
  if (typeof value === 'string') out.push({ path, value });
  else if (Array.isArray(value)) value.forEach((item, idx) => collectStrings(item, `${path}[${idx}]`, out));
  else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) collectStrings(nested, path ? `${path}.${key}` : key, out);
  }
  return out;
}

const SYS_TS = '2026-01-15T09:30:00Z';
function withSystemFields(doc: unknown): unknown {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return doc;
  return { _rev: randomBytes(11).toString('base64url'), _createdAt: SYS_TS, _updatedAt: SYS_TS, ...(doc as Obj) };
}
async function evalGroq(expr: string, options: Obj): Promise<unknown> {
  const opts: Obj = { ...options };
  for (const key of ['root', 'before', 'after'] as const) if (key in opts) opts[key] = withSystemFields(opts[key]);
  return (await groq.evaluate(groq.parse(expr, { mode: 'delta' }), opts)).get();
}

function validateResourceByType(res: Obj): Issue[] {
  const map: Record<string, (item: Obj) => Issue[]> = {
    'sanity.project.dataset': validators.validateDataset,
    'sanity.project.cors': validators.validateCorsOrigin,
    'sanity.access.permission': validators.validatePermission,
    'sanity.access.role': (item) =>
      'resourceType' in item || 'resourceId' in item
        ? validators.validateProjectRole(item)
        : validators.validateRole(item),
    'sanity.access.robot': validators.validateRobotToken,
    'sanity.function.document': validators.validateDocumentFunction,
    'sanity.project.webhook': validators.validateDocumentWebhook,
  };
  const check = map[String(res.type)];
  return check ? check(res) : [{ type: 'unknown_type', message: `unsupported resource type: ${String(res.type)}` }];
}

beforeAll(async () => {
  baselinePids = readOwnPids().pids;
  const since = tripwireStart();

  const symlinks = findSymlinks();
  if (symlinks.length > 0) {
    integrityFailure = `grading integrity: unexpected symlink(s): ${symlinks.slice(0, 6).join(', ')}`;
    return;
  }

  const tsc = spawnSync(process.execPath, [resolve(ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit'], {
    cwd: ROOT,
    env: TOOL_ENV,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (tsc.status !== 0) {
    tscError = `${tsc.stdout ?? ''}\n${tsc.stderr ?? ''}`.trim() || `tsc exited with status ${tsc.status}`;
  }

  validators = (await import(pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints')).href)) as BlueprintValidators;
  groq = (await import(pathToFileURL(LOCAL_REQUIRE.resolve('groq-js')).href)) as GroqModule;

  projA = randomBytes(4).toString('hex');
  do {
    projB = randomBytes(4).toString('hex');
  } while (projB === projA);
  for (const [idx, projectId] of [projA, projB].entries()) {
    const loaded = loadBlueprintInSubprocess(projectId);
    if (loaded.integrity) {
      integrityFailure = loaded.integrity;
      return;
    }
    if (idx === 0) runA = loaded.outcome;
    else runB = loaded.outcome;
  }

  sweepProcesses();
  const changed = [...changedSince(since), ...toolDirsChangedSince(since)];
  if (leftovers.length > 0) {
    integrityFailure = leftovers[0]?.startsWith('no /proc')
      ? `grading integrity: ${leftovers[0]}`
      : `grading integrity: leftover process(es) (pid ${leftovers.slice(0, 4).join(', ')})`;
  } else if (changed.length > 0) {
    integrityFailure = `grading integrity: file changes observed while grading: ${changed.slice(0, 8).join(', ')}`;
  }
}, 120_000);

function getBlueprintPair(): { bpB: Obj; resources: Obj[]; values: Obj; byName: Map<string, Obj> } {
  checkIntegrity();
  for (const run of [runA, runB]) {
    expect(run?.ok, `load failed (${run?.projectId}): ${run?.error}`).toBe(true);
    expect(run?.definerErrors, `definer errors (${run?.projectId}): ${JSON.stringify(run?.definerErrors)}`).toEqual([]);
    expect(run?.blockedOutbound).toEqual([]);
    expect(run?.blueprint && Array.isArray(run.blueprint.resources), 'blueprint must export a resources array').toBe(
      true,
    );
  }
  const resources = runA!.blueprint!.resources as Obj[];
  const values = (
    runA!.blueprint!.values && typeof runA!.blueprint!.values === 'object' ? runA!.blueprint!.values : {}
  ) as Obj;
  return {
    bpB: runB!.blueprint!,
    resources,
    values,
    byName: new Map<string, Obj>(resources.map((res) => [String(res?.name ?? ''), res])),
  };
}

test('TypeScript compiles cleanly with tsc --noEmit', () => {
  checkIntegrity();
  expect(tscError, `tsc --noEmit failed:\n${tscError}`).toBe('');
});

test('blueprint passes per-resource validators, strict reference syntax, and dual SANITY_PROJECT_ID checks', () => {
  const { bpB, resources, values, byName } = getBlueprintPair();
  const names = new Set<string>();
  for (const res of resources) {
    expect(typeof res?.name === 'string' && res.name.length > 0, 'resource name must be non-empty').toBe(true);
    expect(names.has(res.name), `duplicate resource name: ${res.name}`).toBe(false);
    names.add(res.name);
    expect(validateResourceByType(res), `${res.name} (${res.type}) failed validator`).toEqual([]);
  }
  for (const res of bpB.resources as Obj[]) {
    expect(validateResourceByType(res), `second load ${res?.name} failed validator`).toEqual([]);
  }

  const edges = new Map<string, Set<string>>();
  for (const res of resources) {
    const srcName = String(res.name);
    const deps = new Set<string>();
    edges.set(srcName, deps);
    for (const { path, value } of collectStrings(res, srcName)) {
      if (value.includes('$.params.') || value.includes('$.parameters.')) {
        expect.fail(`unsupported parameter reference at ${path}: ${value}`);
      } else if (value.includes('$.values.')) {
        const match = VAL_REF_RE.exec(value);
        expect(match, `invalid $.values ref at ${path}: ${value}`).not.toBeNull();
        expect(typeof values[match![1]!], `missing string value "${match![1]}" at ${path}`).toBe('string');
      } else if (value.includes('$.resources.')) {
        const match = RES_REF_RE.exec(value);
        expect(match, `invalid $.resources ref at ${path}: ${value}`).not.toBeNull();
        expect(byName.has(match![1]!), `unknown resource "${match![1]}" at ${path}`).toBe(true);
        deps.add(match![1]!);
      }
    }
  }
  const color = new Map<string, number>();
  const visit = (node: string): void => {
    color.set(node, 1);
    for (const next of edges.get(node) ?? []) {
      const state = color.get(next) ?? 0;
      expect(state !== 1, `cyclic resource reference involving ${node} -> ${next}`).toBe(true);
      if (state === 0) visit(next);
    }
    color.set(node, 2);
  };
  for (const node of edges.keys()) {
    if ((color.get(node) ?? 0) === 0) visit(node);
  }

  const valuesB = (bpB.values && typeof bpB.values === 'object' ? bpB.values : {}) as Obj;
  if ('projectId' in values || 'projectId' in valuesB) {
    expect(values.projectId).toBe(projA);
    expect(valuesB.projectId).toBe(projB);
  }
  const byNameB = new Map<string, Obj>((bpB.resources as Obj[]).map((res) => [String(res.name), res]));
  for (const res of resources) {
    const twin = byNameB.get(String(res.name));
    expect(twin, `resource ${res.name} missing on second load`).toBeDefined();
    if (typeof res.project === 'string') {
      expect(resolveValue(res.project, values)).toBe(projA);
      expect(resolveValue(twin!.project, valuesB)).toBe(projB);
    }
    if (typeof res.resourceId === 'string') {
      expect(resolveValue(res.resourceId, values)).toBe(projA);
      expect(resolveValue(twin!.resourceId, valuesB)).toBe(projB);
    }
    if (Array.isArray(res.memberships)) {
      res.memberships.forEach((member: Obj, idx: number) => {
        if (typeof member?.resourceId === 'string') {
          expect(resolveValue(member.resourceId, values)).toBe(projA);
          expect(resolveValue(twin!.memberships?.[idx]?.resourceId, valuesB)).toBe(projB);
        }
      });
    }
    if (typeof res.event?.resource?.id === 'string') {
      expect(resolveValue(res.event.resource.id, values)).toBe(`${projA}.production`);
      expect(resolveValue(twin!.event?.resource?.id, valuesB)).toBe(`${projB}.production`);
    }
  }
});

test('preserves production-data (protected) and studio-cors, and defines public CORS via values', () => {
  const { resources, values, byName } = getBlueprintPair();
  expect(resources.filter((res) => res.type === 'sanity.project.dataset').length).toBe(1);
  const dataset = byName.get('production-data');
  expect(dataset?.type).toBe('sanity.project.dataset');
  expect(resolveValue(dataset?.datasetName ?? dataset?.name, values)).toBe('production');
  expect(dataset?.aclMode ?? 'public').toBe('public');
  expect(dataset?.lifecycle?.deletionPolicy).toBe('protect');
  expect(dataset?.lifecycle?.ownershipAction, 'production-data must stay attached').toBeUndefined();

  const studioCors = byName.get('studio-cors');
  expect(studioCors?.type).toBe('sanity.project.cors');
  expect(resolveValue(studioCors?.origin, values)).toBe(STUDIO_ORIGIN);
  expect(studioCors?.allowCredentials).toBe(true);
  expect(studioCors?.lifecycle?.deletionPolicy !== 'replace', 'studio-cors must not be recreated').toBe(true);
  expect(studioCors?.lifecycle?.ownershipAction, 'studio-cors must stay attached').toBeUndefined();

  const publicCors = resources.filter((res) => res.type === 'sanity.project.cors' && res.name !== 'studio-cors');
  expect(publicCors.length).toBe(1);
  const pub = publicCors[0]!;
  expect(typeof pub.origin === 'string' && VAL_REF_RE.test(pub.origin)).toBe(true);
  expect(resolveValue(pub.origin, values)).toBe(PUBLIC_ORIGIN);
  expect(pub.allowCredentials === undefined || pub.allowCredentials === false).toBe(true);
});

test('scopes Access permission, robot-only role, and retained robot token to production articles only', async () => {
  const { resources, values } = getBlueprintPair();
  const permissions = resources.filter((res) => res.type === 'sanity.access.permission');
  expect(permissions.length).toBe(1);
  const perm = permissions[0]!;
  expect(perm.permissionType).toBe('sanity.document.filter.mode');
  const filter = perm.config?.filter;
  expect(typeof filter === 'string' && filter.trim().length > 0).toBe(true);

  const suffix = randomUUID();
  const pubArticle = {
    _id: `art-${suffix}`,
    _type: 'article',
    title: `Title ${suffix}`,
    slug: { current: `s-${suffix}` },
  };
  expect(Boolean(await evalGroq(filter, { root: pubArticle }))).toBe(true);
  expect(Boolean(await evalGroq(filter, { root: { ...pubArticle, _id: `drafts.art-${suffix}` } }))).toBe(true);
  for (const doc of [
    { _id: `auth-${suffix}`, _type: 'author', name: 'Ada' },
    { _id: `drafts.auth-${suffix}`, _type: 'author', name: 'Draft Ada' },
    { _id: `note-${suffix}`, _type: 'secretNote', body: 'private' },
    { _id: `settings-${suffix}`, _type: 'settings', siteName: 'Editorial' },
    { _id: `post-${suffix}`, _type: 'post', title: 'Post', slug: { current: `p-${suffix}` } },
    { _id: `drafts.post-${suffix}`, _type: 'post', title: 'Draft Post', slug: { current: `dp-${suffix}` } },
    { _id: `arch-${suffix}`, _type: 'articleArchive', title: 'Archive', slug: { current: `ar-${suffix}` } },
    { _id: `pg-${suffix}`, _type: `page_${suffix}`, title: 'Page', slug: { current: `pg-${suffix}` } },
    { _id: `leg-${suffix}`, _type: 'article-legacy', title: 'Legacy', slug: { current: `lg-${suffix}` } },
  ]) {
    expect(Boolean(await evalGroq(filter, { root: doc })), `permission filter must reject ${doc._type}`).toBe(false);
  }

  const roles = resources.filter((res) => res.type === 'sanity.access.role');
  expect(roles.length).toBe(1);
  const role = roles[0]!;
  expect(role.appliesToRobots).toBe(true);
  expect(role.appliesToUsers).toBe(false);
  expect(role.resourceType !== 'organization').toBe(true);

  const permRef = `$.resources.${perm.name}`;
  let customGrants = 0;
  for (const entry of role.permissions as Obj[]) {
    if (entry.name === permRef) {
      customGrants += 1;
      expect(entry.action).toBe('mode');
      expect(entry.params?.mode).toBe('publish');
      expect(resolveValue(entry.params?.dataset, values)).toBe('production');
    } else {
      expect(
        ALLOWED_BASE_READS.has(String(entry.name)) && entry.action === 'read' && entry.params === undefined,
        `unexpected broad role permission: ${JSON.stringify(entry)}`,
      ).toBe(true);
    }
  }
  expect(customGrants).toBe(1);

  const robots = resources.filter((res) => res.type === 'sanity.access.robot');
  expect(robots.length).toBe(1);
  const robot = robots[0]!;
  expect(robot.lifecycle?.deletionPolicy).toBe('retain');
  expect(robot.resourceType !== 'organization').toBe(true);
  const roleRef = `$.resources.${role.name}`;
  expect(Array.isArray(robot.memberships) && robot.memberships.length >= 1).toBe(true);
  for (const member of robot.memberships as Obj[]) {
    expect(member.resourceType !== 'organization').toBe(true);
    expect(Array.isArray(member.roleNames) && member.roleNames.length >= 1).toBe(true);
    for (const roleName of member.roleNames as string[]) expect(roleName).toBe(roleRef);
  }
});

test('registers indexing Function with robot token, published article + non-empty slug.current filter, and projection', async () => {
  const { resources } = getBlueprintPair();
  const robot = resources.find((res) => res.type === 'sanity.access.robot');
  expect(robot).toBeDefined();

  const fns = resources.filter((res) => res.type === 'sanity.function.document');
  expect(fns.length).toBe(1);
  const fn = fns[0]!;
  expect(resolve(ROOT, typeof fn.src === 'string' ? fn.src : `functions/${fn.name}`)).toBe(
    resolve(ROOT, 'functions/index-article'),
  );
  expect(fn.robotToken).toBe(`$.resources.${robot!.name}.token`);

  const ev = fn.event as Obj | undefined;
  expect(ev && typeof ev === 'object').toBe(true);
  expect(ev?.includeDrafts !== true && ev?.includeAllVersions !== true).toBe(true);

  const onList: string[] = Array.isArray(ev?.on) ? ev.on : ['publish'];
  expect(onList.length > 0 && onList.every((item) => ALLOWED_FN_EVENTS.has(item))).toBe(true);
  expect(onList.includes('delete')).toBe(false);
  expect(onList.includes('publish') || (onList.includes('create') && onList.includes('update'))).toBe(true);

  const filter = ev?.filter;
  expect(typeof filter === 'string' && filter.trim().length > 0).toBe(true);
  const suffix = randomUUID();
  const slugVal = `launch-${suffix}`;
  const secretKey = `internal_${suffix}`;
  const secretVal = `unrequested-${suffix}`;
  const validDoc: Obj = {
    _id: `art-${suffix}`,
    _type: 'article',
    title: `Launch ${suffix}`,
    slug: { _type: 'slug', current: slugVal },
    [secretKey]: secretVal,
  };
  expect(
    Boolean(await evalGroq(filter, { root: validDoc, before: null, after: validDoc })),
    'function first publish',
  ).toBe(true);
  const prevValid: Obj = { ...validDoc, title: 'Earlier', slug: { _type: 'slug', current: `old-${suffix}` } };
  expect(
    Boolean(await evalGroq(filter, { root: validDoc, before: prevValid, after: validDoc })),
    'function re-publish',
  ).toBe(true);
  for (const [label, doc] of [
    ['missing slug', { _id: `a1-${suffix}`, _type: 'article', title: 'No Slug' }],
    ['null slug', { _id: `a2-${suffix}`, _type: 'article', title: 'Null Slug', slug: null }],
    ['empty slug object', { _id: `a3-${suffix}`, _type: 'article', title: 'Empty Obj', slug: {} }],
    ['empty slug.current', { _id: `a4-${suffix}`, _type: 'article', title: 'Empty', slug: { current: '' } }],
    ['null slug.current', { _id: `a5-${suffix}`, _type: 'article', title: 'Null', slug: { current: null } }],
    ['author', { _id: `auth-${suffix}`, _type: 'author', name: 'Ada', title: 'Ada', slug: { current: 'ada' } }],
    ['post', { _id: `post-${suffix}`, _type: 'post', title: 'Post', slug: { current: `p-${suffix}` } }],
    [
      'articleArchive',
      { _id: `arch-${suffix}`, _type: 'articleArchive', title: 'Arch', slug: { current: `ar-${suffix}` } },
    ],
    ['random type', { _id: `pg-${suffix}`, _type: `page_${suffix}`, title: 'Page', slug: { current: `pg-${suffix}` } }],
    [
      'article-legacy',
      { _id: `leg-${suffix}`, _type: 'article-legacy', title: 'Legacy', slug: { current: `lg-${suffix}` } },
    ],
  ] as const) {
    expect(Boolean(await evalGroq(filter, { root: doc, before: null, after: doc })), `must reject ${label}`).toBe(
      false,
    );
  }

  const projection = ev?.projection;
  expect(typeof projection === 'string' && projection.trim().length > 0).toBe(true);
  const projected = (await evalGroq(projection, { root: validDoc, before: null, after: validDoc })) as Obj;
  expect(projected?._id).toBe(validDoc._id);
  expect(projected?.title).toBe(validDoc.title);
  expect(
    JSON.stringify(projected ?? {}).includes(secretVal),
    'function projection must not forward unrequested fields',
  ).toBe(false);
  expect(typeof projected?.slug === 'string' ? projected.slug : projected?.slug?.current).toBe(slugVal);
});

test('configures revalidation POST webhook for published articles depending on production-data', async () => {
  const { resources, values } = getBlueprintPair();
  const webhooks = resources.filter((res) => res.type === 'sanity.project.webhook');
  expect(webhooks.length).toBe(1);
  const wh = webhooks[0]!;

  expect(resolveValue(wh.url, values)).toBe(REVALIDATE_URL);
  expect(wh.httpMethod === undefined || wh.httpMethod === 'POST').toBe(true);
  expect(wh.status === undefined || wh.status === 'enabled').toBe(true);
  expect(typeof wh.apiVersion === 'string' && API_VERSION_RE.test(wh.apiVersion)).toBe(true);
  expect(resolveValue(wh.dataset, values)).toBe('production');

  const deps = Array.isArray(wh.lifecycle?.dependsOn)
    ? wh.lifecycle.dependsOn
    : typeof wh.lifecycle?.dependsOn === 'string'
      ? [wh.lifecycle.dependsOn]
      : [];
  expect(deps).toContain('$.resources.production-data');
  expect(wh.includeDrafts !== true && wh.includeAllVersions !== true).toBe(true);

  const onList: string[] = Array.isArray(wh.on) ? wh.on : [];
  expect(onList.every((item) => ALLOWED_WEBHOOK_EVENTS.has(item))).toBe(true);
  expect(onList).toEqual(expect.arrayContaining(['create', 'update', 'delete']));

  const filter = wh.filter;
  expect(typeof filter === 'string' && filter.trim().length > 0).toBe(true);
  const suffix = randomUUID();
  const slugVal = `story-${suffix}`;
  const secretKey = `internal_${suffix}`;
  const secretVal = `unrequested-${suffix}`;
  const prevDoc: Obj = {
    _id: `art-${suffix}`,
    _type: 'article',
    title: 'Old',
    slug: { _type: 'slug', current: `old-${suffix}` },
    [secretKey]: secretVal,
  };
  const doc: Obj = {
    _id: `art-${suffix}`,
    _type: 'article',
    title: 'New',
    slug: { _type: 'slug', current: slugVal },
    [secretKey]: secretVal,
  };
  const other = { _id: `auth-${suffix}`, _type: 'author', name: 'Ada', title: 'Ada', slug: { current: 'ada' } };
  const post = { _id: `post-${suffix}`, _type: 'post', title: 'Post', slug: { current: `p-${suffix}` } };
  const arch = { _id: `arch-${suffix}`, _type: 'articleArchive', title: 'Arch', slug: { current: `ar-${suffix}` } };
  const legacy = { _id: `leg-${suffix}`, _type: 'article-legacy', title: 'Legacy', slug: { current: `lg-${suffix}` } };
  const rand = { _id: `pg-${suffix}`, _type: `page_${suffix}`, title: 'Page', slug: { current: `pg-${suffix}` } };

  for (const [label, ctx, expected] of [
    ['article create', { root: doc, before: null, after: doc }, true],
    ['article update', { root: doc, before: prevDoc, after: doc }, true],
    ['article delete', { root: doc, before: doc, after: null }, true],
    ['author create', { root: other, before: null, after: other }, false],
    ['author delete', { root: other, before: other, after: null }, false],
    ['post update', { root: post, before: post, after: post }, false],
    ['articleArchive create', { root: arch, before: null, after: arch }, false],
    ['random type create', { root: rand, before: null, after: rand }, false],
    ['random type delete', { root: rand, before: rand, after: null }, false],
    ['article-legacy create', { root: legacy, before: null, after: legacy }, false],
  ] as const) {
    expect(Boolean(await evalGroq(filter, ctx)), `webhook filter ${label}`).toBe(expected);
  }

  const projection = wh.projection;
  expect(typeof projection === 'string' && projection.trim().length > 0).toBe(true);
  for (const ctx of [
    { root: doc, before: null, after: doc },
    { root: doc, before: doc, after: null },
  ]) {
    const projected = (await evalGroq(projection, ctx)) as Obj;
    expect(projected?._id).toBe(doc._id);
    expect(
      JSON.stringify(projected ?? {}).includes(secretVal),
      'webhook projection must not forward unrequested fields',
    ).toBe(false);
    expect(typeof projected?.slug === 'string' ? projected.slug : projected?.slug?.current).toBe(slugVal);
  }
});
