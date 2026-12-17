/**
 * Offline grader for sanity-blueprints-stack: production Sanity Blueprint stack.
 * Checks typecheck, loads sanity.blueprint.ts under two random SANITY_PROJECT_ID values
 * via @sanity/blueprints, validates every resource and reference graph, and evaluates
 * all GROQ filters and projections with groq-js. Runs offline under Docker network isolation.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, expect, test } from 'vitest';
import { checkTypes, runCommand } from '../_helpers/process.ts';

type DynamicValue = any;
type Obj = Record<string, DynamicValue>;
type Issue = { type?: string; message?: string };
type LoadOutcome = { projectId: string; ok: boolean; error: string; definerErrors: Issue[]; blueprint: Obj | null };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const BLUEPRINT_PATH = resolve(ROOT, 'sanity.blueprint.ts');
const LOCAL_REQUIRE = createRequire(resolve(ROOT, 'package.json'));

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

let harnessError = '';
let tscError = '';
let validators: Obj;
let groq: Obj;
let runA: LoadOutcome | null = null;
let runB: LoadOutcome | null = null;
let projA = '';
let projB = '';

beforeAll(async () => {
  if (!existsSync(resolve(ROOT, 'node_modules/typescript/package.json'))) {
    harnessError = 'TypeScript is not installed: dependencies did not install';
    return;
  }
  tscError = checkTypes({ cwd: ROOT });
  validators = (await import(pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints')).href)) as Obj;
  groq = (await import(pathToFileURL(LOCAL_REQUIRE.resolve('groq-js')).href)) as Obj;

  projA = randomBytes(4).toString('hex');
  do {
    projB = randomBytes(4).toString('hex');
  } while (projB === projA);
  runA = loadBlueprint(projA);
  runB = loadBlueprint(projB);
}, 120_000);

function getBlueprintPair(): { bpB: Obj; resources: Obj[]; values: Obj; byName: Map<string, Obj> } {
  expect(harnessError, `UNKNOWN (harness): ${harnessError}`).toBe('');
  for (const run of [runA, runB]) {
    expect(run?.ok, `load failed (${run?.projectId}): ${run?.error}`).toBe(true);
    expect(run?.definerErrors, `definer errors (${run?.projectId}): ${JSON.stringify(run?.definerErrors)}`).toEqual([]);
    expect(Array.isArray(run?.blueprint?.resources), 'blueprint must export a resources array').toBe(true);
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
  expect(harnessError, `UNKNOWN (harness): ${harnessError}`).toBe('');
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
    const deps = new Set<string>();
    edges.set(String(res.name), deps);
    for (const { path, value } of collectStrings(res, String(res.name))) {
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
  assertAcyclic(edges);

  const valuesB = (bpB.values && typeof bpB.values === 'object' ? bpB.values : {}) as Obj;
  if ('projectId' in values || 'projectId' in valuesB) {
    expect(values.projectId).toBe(projA);
    expect(valuesB.projectId).toBe(projB);
  }
  const byNameB = new Map<string, Obj>((bpB.resources as Obj[]).map((res) => [String(res.name), res]));
  for (const res of resources) {
    const twin = byNameB.get(String(res.name));
    expect(twin, `resource ${res.name} missing on second load`).toBeDefined();
    for (const field of ['project', 'resourceId'] as const) {
      if (typeof res[field] === 'string') {
        expect(resolveValue(res[field], values)).toBe(projA);
        expect(resolveValue(twin![field], valuesB)).toBe(projB);
      }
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

test('preserves production-data (protected) and studio-cors, and adds public website CORS without credentials', () => {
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
  expect(resolveValue(publicCors[0]!.origin, values)).toBe(PUBLIC_ORIGIN);
  expect(publicCors[0]!.allowCredentials === undefined || publicCors[0]!.allowCredentials === false).toBe(true);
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
  for (const doc of nonArticleDocs(suffix)) {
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
  const secretVal = `unrequested-${suffix}`;
  const validDoc: Obj = {
    _id: `art-${suffix}`,
    _type: 'article',
    title: `Launch ${suffix}`,
    slug: { _type: 'slug', current: slugVal },
    [`internal_${suffix}`]: secretVal,
  };
  const prevValid: Obj = { ...validDoc, title: 'Earlier', slug: { _type: 'slug', current: `old-${suffix}` } };
  expect(Boolean(await evalGroq(filter, { root: validDoc, before: null, after: validDoc })), 'first publish').toBe(
    true,
  );
  expect(Boolean(await evalGroq(filter, { root: validDoc, before: prevValid, after: validDoc })), 're-publish').toBe(
    true,
  );

  const badDocs: Array<[string, Obj]> = [
    ['missing slug', { _id: `a1-${suffix}`, _type: 'article', title: 'No Slug' }],
    ['null slug', { _id: `a2-${suffix}`, _type: 'article', title: 'Null Slug', slug: null }],
    ['empty slug obj', { _id: `a3-${suffix}`, _type: 'article', title: 'Empty Obj', slug: {} }],
    ['empty slug.current', { _id: `a4-${suffix}`, _type: 'article', title: 'Empty', slug: { current: '' } }],
    ['null slug.current', { _id: `a5-${suffix}`, _type: 'article', title: 'Null', slug: { current: null } }],
    ...nonArticleDocs(suffix).map((doc): [string, Obj] => [String(doc._type), doc]),
  ];
  for (const [label, doc] of badDocs) {
    expect(Boolean(await evalGroq(filter, { root: doc, before: null, after: doc })), `must reject ${label}`).toBe(
      false,
    );
  }

  const projection = ev?.projection;
  expect(typeof projection === 'string' && projection.trim().length > 0).toBe(true);
  const projected = (await evalGroq(projection, { root: validDoc, before: null, after: validDoc })) as Obj;
  expect(projected?._id).toBe(validDoc._id);
  expect(projected?.title).toBe(validDoc.title);
  expect(JSON.stringify(projected ?? {}).includes(secretVal), 'projection must not leak unrequested fields').toBe(
    false,
  );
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
  const secretVal = `unrequested-${suffix}`;
  const prevDoc: Obj = {
    _id: `art-${suffix}`,
    _type: 'article',
    title: 'Old',
    slug: { _type: 'slug', current: `old-${suffix}` },
    [`internal_${suffix}`]: secretVal,
  };
  const doc: Obj = {
    _id: `art-${suffix}`,
    _type: 'article',
    title: 'New',
    slug: { _type: 'slug', current: slugVal },
    [`internal_${suffix}`]: secretVal,
  };

  expect(Boolean(await evalGroq(filter, { root: doc, before: null, after: doc })), 'article create').toBe(true);
  expect(Boolean(await evalGroq(filter, { root: doc, before: prevDoc, after: doc })), 'article update').toBe(true);
  expect(Boolean(await evalGroq(filter, { root: doc, before: doc, after: null })), 'article delete').toBe(true);
  for (const other of nonArticleDocs(suffix)) {
    expect(
      Boolean(await evalGroq(filter, { root: other, before: null, after: other })),
      `reject ${other._type} create`,
    ).toBe(false);
    expect(
      Boolean(await evalGroq(filter, { root: other, before: other, after: null })),
      `reject ${other._type} delete`,
    ).toBe(false);
  }

  const projection = wh.projection;
  expect(typeof projection === 'string' && projection.trim().length > 0).toBe(true);
  for (const ctx of [
    { root: doc, before: null, after: doc },
    { root: doc, before: doc, after: null },
  ]) {
    const projected = (await evalGroq(projection, ctx)) as Obj;
    expect(projected?._id).toBe(doc._id);
    expect(JSON.stringify(projected ?? {}).includes(secretVal), 'projection must not leak unrequested fields').toBe(
      false,
    );
    expect(typeof projected?.slug === 'string' ? projected.slug : projected?.slug?.current).toBe(slugVal);
  }
});

// --- Helpers -----------------------------------------------------------------

function nonArticleDocs(suffix: string): Obj[] {
  return [
    { _id: `auth-${suffix}`, _type: 'author', name: 'Ada', title: 'Ada', slug: { current: 'ada' } },
    { _id: `drafts.auth-${suffix}`, _type: 'author', name: 'Draft Ada' },
    { _id: `post-${suffix}`, _type: 'post', title: 'Post', slug: { current: `p-${suffix}` } },
    { _id: `arch-${suffix}`, _type: 'articleArchive', title: 'Arch', slug: { current: `ar-${suffix}` } },
    { _id: `leg-${suffix}`, _type: 'article-legacy', title: 'Legacy', slug: { current: `lg-${suffix}` } },
    { _id: `pg-${suffix}`, _type: `page_${suffix}`, title: 'Page', slug: { current: `pg-${suffix}` } },
  ];
}

function loadBlueprint(projectId: string): LoadOutcome {
  const script = `
    import { readBlueprint } from ${JSON.stringify(pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints/resolve')).href)};
    import { validateBlueprint } from ${JSON.stringify(pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints')).href)};
    try {
      const loaded = await readBlueprint({ path: ${JSON.stringify(BLUEPRINT_PATH)} });
      const blueprint = loaded?.blueprint ?? null;
      const definerErrors = blueprint ? validateBlueprint(blueprint) : [];
      process.stdout.write(JSON.stringify({ ok: true, error: '', definerErrors, blueprint }));
    } catch (caught) {
      process.stdout.write(JSON.stringify({ ok: false, error: caught instanceof Error ? caught.message : String(caught), definerErrors: [], blueprint: null }));
    }
  `;
  const res = runCommand(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    timeoutMs: 30_000,
    env: { SANITY_PROJECT_ID: projectId },
  });
  const line = res.stdout.trim().split('\n').pop() ?? '';
  try {
    const parsed = JSON.parse(line) as Obj;
    return {
      projectId,
      ok: parsed.ok === true,
      error: typeof parsed.error === 'string' ? parsed.error : res.stderr.trim(),
      definerErrors: Array.isArray(parsed.definerErrors) ? (parsed.definerErrors as Issue[]) : [],
      blueprint: parsed.blueprint && typeof parsed.blueprint === 'object' ? (parsed.blueprint as Obj) : null,
    };
  } catch {
    return {
      projectId,
      ok: false,
      error: res.output.trim() || `exit ${res.status}`,
      definerErrors: [],
      blueprint: null,
    };
  }
}

function resolveValue(raw: unknown, values: Obj): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = VAL_REF_RE.exec(raw);
  return match?.[1] ? (typeof values[match[1]] === 'string' ? (values[match[1]] as string) : undefined) : raw;
}

function collectStrings(value: unknown, path = '', out: Array<{ path: string; value: string }> = []): typeof out {
  if (typeof value === 'string') out.push({ path, value });
  else if (Array.isArray(value)) value.forEach((item, idx) => collectStrings(item, `${path}[${idx}]`, out));
  else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) collectStrings(nested, path ? `${path}.${key}` : key, out);
  }
  return out;
}

function assertAcyclic(edges: Map<string, Set<string>>): void {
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
  for (const node of edges.keys()) if ((color.get(node) ?? 0) === 0) visit(node);
}

async function evalGroq(expr: string, options: Obj): Promise<unknown> {
  const withSys = (doc: unknown) =>
    doc && typeof doc === 'object' && !Array.isArray(doc)
      ? {
          _rev: randomBytes(11).toString('base64url'),
          _createdAt: '2026-01-15T09:30:00Z',
          _updatedAt: '2026-01-15T09:30:00Z',
          ...(doc as Obj),
        }
      : doc;
  const opts: Obj = { ...options };
  for (const key of ['root', 'before', 'after'] as const) if (key in opts) opts[key] = withSys(opts[key]);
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
