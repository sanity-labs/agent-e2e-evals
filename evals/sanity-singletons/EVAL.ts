/**
 * Offline grader for sanity-singletons: one single-document type (siteSettings) and two fixed
 * campaign documents (springCampaign, summerCampaign) sharing `campaign` with ordinary one-off
 * campaigns. Resolves sanity.config.ts offline via createSourceFromConfig and verifies sidebar
 * panes, initial values, document lists, create menus, and document actions across published,
 * draft, and release-version contexts. Any implementation approach passes.
 */
import { resolve } from 'node:path';
import { beforeAll, expect, test } from 'vitest';
import { checkTypes, runCommand } from '../_helpers/process.ts';

type Obj = Record<string, any>;

const DATASET = [
  { _id: 'author-ada', _type: 'author', name: 'Ada Lovelace' },
  { _id: 'author-grace', _type: 'author', name: 'Grace Hopper' },
  { _id: 'post-hello', _type: 'post', title: 'Hello world', author: { _type: 'reference', _ref: 'author-ada' } },
  { _id: 'post-launch', _type: 'post', title: 'Launch notes' },
  { _id: 'page-about', _type: 'page', title: 'About us' },
  { _id: 'page-contact', _type: 'page', title: 'Contact' },
  { _id: 'campaign-black-friday', _type: 'campaign', title: 'Black Friday', season: 'autumn' },
  { _id: 'campaign-flash-sale', _type: 'campaign', title: 'Flash sale' },
  { _id: 'campaign-winter-hidden', _type: 'campaign', title: 'Winter clearance', season: 'winter' },
  { _id: 'campaign-spring-popup', _type: 'campaign', title: 'Spring pop-up', season: 'spring' },
  { _id: 'campaign-summer-sale', _type: 'campaign', title: 'Summer sale', season: 'summer' },
  { _id: 'siteSettings', _type: 'siteSettings', title: 'Acme' },
  { _id: 'springCampaign', _type: 'campaign', title: 'Spring Campaign', season: 'spring' },
  { _id: 'summerCampaign', _type: 'campaign', title: 'Summer Campaign', season: 'summer' },
];
const FIXED = [
  { id: 'siteSettings', type: 'siteSettings' },
  { id: 'springCampaign', type: 'campaign', season: 'spring' },
  { id: 'summerCampaign', type: 'campaign', season: 'summer' },
] as const;
const FIXED_IDS = new Set<string>(FIXED.map((item) => item.id));
const ORDINARY_TYPES = ['campaign', 'post', 'author', 'page'] as const;
const ALL_TYPES = ['siteSettings', ...ORDINARY_TYPES] as const;
const ACTION_CHECKS = [
  { documentId: 'siteSettings', schemaType: 'siteSettings', isSingleton: true },
  { documentId: 'springCampaign', schemaType: 'campaign', isSingleton: true },
  { documentId: 'summerCampaign', schemaType: 'campaign', isSingleton: true },
  { documentId: 'campaign-black-friday', schemaType: 'campaign', isSingleton: false },
  { documentId: 'campaign-winter-hidden', schemaType: 'campaign', isSingleton: false },
  { documentId: 'post-hello', schemaType: 'post', isSingleton: false },
].flatMap((doc) =>
  (['published', 'draft', 'version'] as const).map((versionType) => ({
    ...doc,
    versionType,
    ...(versionType === 'version' ? { releaseId: 'r1' } : {}),
    key: `${doc.documentId}:${versionType}`,
  })),
);

let tscError = '';
let extractError = '';
let studio: Obj = { status: 'unknown', reason: 'beforeAll did not finish' };

beforeAll(async () => {
  tscError = checkTypes();
  const extract = runCommand(
    process.execPath,
    [resolve('node_modules/sanity/bin/sanity'), 'schema', 'extract', '--force', '--path', '.sanity/schema.json'],
    { env: { SANITY_TELEMETRY_DISABLED: '1', CI: '1', JITI_FS_CACHE: 'false' } },
  );
  if (extract.status !== 0) extractError = extract.output.trim() || `schema extract failed (${extract.status})`;
  studio = await inspectStudio();
}, 120_000);

const assertStudioOk = () => {
  if (studio.status === 'unknown') expect.fail(`UNKNOWN (${studio.reason})`);
  expect(studio.status, studio.reason).toBe('ok');
};
const findDocPane = (id: string, type: string) =>
  (studio.panes as Obj[]).find((pane) => pane.type === 'document' && pane.id === id && pane.schemaType === type);

test('1. TypeScript typecheck, schema extract, and Studio config resolution succeed', () => {
  expect(tscError, tscError).toBe('');
  expect(extractError, extractError).toBe('');
  assertStudioOk();
  const covered = new Set<string>(studio.presentTypes);
  for (const typeName of ALL_TYPES) {
    expect(covered.has(typeName), `workspace missing schema type "${typeName}"`).toBe(true);
  }
});

test('2. Sidebar opens all three fixed documents with exact IDs, types, and seasonal initial values', () => {
  assertStudioOk();
  for (const fixed of FIXED) {
    const pane = findDocPane(fixed.id, fixed.type);
    expect(pane, `no sidebar item opens documentId="${fixed.id}" schemaType="${fixed.type}"`).toBeTruthy();
    if ('season' in fixed) {
      expect(pane!.initialError, `initial value threw on ${fixed.id}: ${pane!.initialError}`).toBeFalsy();
      expect(pane!.initial?.season, `${fixed.id} initial value does not set season="${fixed.season}"`).toBe(
        fixed.season,
      );
    }
  }
});

test('3. Ordinary campaigns, posts, authors, and pages are listed and every row opens its document', () => {
  assertStudioOk();
  const lists = (studio.panes as Obj[]).filter((pane) => pane.type === 'documentList');
  const shown = new Set<string>();
  for (const list of lists) {
    for (const id of list.listed as string[]) {
      if (!list.rowOpens || list.rowOpens.some(([row, open]: [string, string]) => row === id && open === id)) {
        shown.add(id);
      }
    }
  }
  const summary = lists.map((list) => `${list.path}: ${JSON.stringify(list.listed)}`).join(' | ');
  for (const typeName of ORDINARY_TYPES) {
    const missing = DATASET.filter((doc) => doc._type === typeName && !FIXED_IDS.has(doc._id))
      .map((doc) => doc._id)
      .filter((id) => !shown.has(id));
    expect(missing, `ordinary ${typeName} doc(s) missing or unopenable: ${missing.join(', ')}; ${summary}`).toEqual([]);
  }
});

test('4. Create menus hide siteSettings and seasonal singletons while keeping ordinary types creatable', () => {
  assertStudioOk();
  const options: Obj[] = studio.createOptions;
  const settingsLeaks = options.filter(
    (opt) => opt.hasSettings && (opt.schemaType === 'siteSettings' || opt.schemaType === '?'),
  );
  expect(settingsLeaks.map((opt) => `${opt.surface}:${opt.detail}:${opt.templateId}`)).toEqual([]);

  const globals = options.filter((opt) => opt.surface === 'global');
  for (const typeName of ORDINARY_TYPES) {
    expect(
      globals.some((opt) => opt.schemaType === typeName),
      `global create menu missing "${typeName}"`,
    ).toBe(true);
    expect(
      options.some(
        (opt) =>
          (opt.surface === 'structure' && opt.detail === typeName && opt.schemaType === typeName) ||
          ((opt.surface === 'list-pane' || opt.surface === 'list-menu') && opt.schemaType === typeName),
      ),
      `structure/list create menu missing "${typeName}"`,
    ).toBe(true);
    expect(
      options.some(
        (opt) => (opt.surface === 'document' || opt.surface === 'document-pane') && opt.schemaType === typeName,
      ),
      `document-context create menu missing "${typeName}"`,
    ).toBe(true);
  }

  const forbiddenSigs = new Set(
    [
      findDocPane('springCampaign', 'campaign')?.templateSig,
      findDocPane('summerCampaign', 'campaign')?.templateSig,
    ].filter((sig): sig is string => typeof sig === 'string'),
  );
  for (const opt of options.filter((item) => item.hasCampaign && item.schemaType === 'campaign')) {
    expect(opt.initialError, `campaign template ${opt.templateId} threw: ${opt.initialError}`).toBeFalsy();
    expect(opt.initialSeason === 'spring' || opt.initialSeason === 'summer', `seasonal leak: ${opt.templateId}`).toBe(
      false,
    );
    expect(forbiddenSigs.has(opt.sig), `singleton template leak: ${opt.sig}`).toBe(false);
  }
});

test('5. Document actions block duplicate and delete on all three singletons while preserving ordinary document actions', () => {
  assertStudioOk();
  const reports: Obj[] = studio.actionReports;
  expect(reports.length).toBeGreaterThan(0);

  for (const check of ACTION_CHECKS) {
    const matched = reports.filter((rep) => rep.key === check.key);
    expect(matched.length, `missing action evaluation for ${check.key}`).toBeGreaterThan(0);
    for (const rep of matched) {
      expect(rep.error, rep.error ?? '').toBeFalsy();
      if (check.isSingleton) {
        expect(rep.has('duplicate') || rep.names.includes('duplicate'), `${check.key} offers duplicate`).toBe(false);
        expect(rep.has('delete') || rep.names.includes('delete'), `${check.key} offers delete`).toBe(false);
        if (check.versionType !== 'version') expect(rep.has('publish'), `${check.key} missing publish`).toBe(true);
      } else if (check.versionType === 'version') {
        expect(rep.has('duplicate'), `${check.key} missing duplicate`).toBe(true);
        expect(rep.has('discardVersion'), `${check.key} missing discardVersion`).toBe(true);
      } else {
        expect(rep.has('publish'), `${check.key} missing publish`).toBe(true);
        expect(rep.has('duplicate'), `${check.key} missing duplicate`).toBe(true);
        expect(rep.has('delete'), `${check.key} missing delete`).toBe(true);
      }
      if (rep.nonBaseline.length > 0) {
        expect.fail(`UNKNOWN (custom non-baseline action(s) on ${check.key}: ${rep.nonBaseline.join(', ')})`);
      }
    }
  }
});

test('6. Studio config and sidebar resolve cleanly offline without dataset queries', () => {
  assertStudioOk();
  expect((studio.panes as Obj[]).filter((pane) => pane.type === 'documentList').length).toBeGreaterThan(0);
  expect((studio.panes as Obj[]).filter((pane) => pane.type === 'document').length).toBeGreaterThanOrEqual(3);
});

// --- Offline Studio inspector ------------------------------------------------

const stableJson = (val: unknown): string =>
  val === null || typeof val !== 'object'
    ? JSON.stringify(val)
    : Array.isArray(val)
      ? `[${val.map(stableJson).join(',')}]`
      : `{${Object.keys(val as Obj)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${stableJson((val as Obj)[key])}`)
          .join(',')}}`;
const errText = (err: unknown): string =>
  [(err as Obj)?.message, ...((err as Obj)?.causes ?? []).map((cause: Obj) => cause?.message)]
    .filter(Boolean)
    .join('; ')
    .slice(0, 600);
const settle = async (value: any): Promise<any> => {
  const awaited = await value;
  return typeof awaited?.subscribe === 'function'
    ? new Promise((res, rej) => awaited.subscribe({ next: res, error: rej }))
    : awaited;
};

async function inspectStudio(): Promise<Obj> {
  const loadPkg = (spec: string): Promise<any> => import(spec);
  const [{ createJiti }, sanity, structure, { createClient }, groq, { of: rxjsOf }, { JSDOM }] = await Promise.all([
    loadPkg('jiti'),
    loadPkg('sanity'),
    loadPkg('sanity/structure'),
    loadPkg('@sanity/client'),
    loadPkg('groq-js'),
    loadPkg('rxjs'),
    loadPkg('jsdom'),
  ]);
  (globalThis as Obj).window = new JSDOM('').window;

  const currentUser = {
    id: 'u1',
    name: 'Eval',
    email: 'eval@example.invalid',
    role: 'administrator',
    roles: [{ name: 'administrator', title: 'Administrator' }],
  };
  const baseClient = createClient({
    projectId: 'xg4e0byh',
    dataset: 'production',
    apiVersion: '2026-01-01',
    useCdn: false,
    apiHost: 'http://127.0.0.1:65535',
  });
  let queried = '';
  const watch = (client: any, isObs = false): any =>
    new Proxy(client, {
      get(target, prop) {
        const val = Reflect.get(target, prop);
        if (prop === 'withConfig' || prop === 'clone') return (...args: any[]) => watch(val.apply(target, args), isObs);
        if (prop === 'observable') return watch(val, true);
        if (prop === 'config')
          return (...args: any[]) => {
            const out = val.apply(target, args);
            return out === target ? watch(target, isObs) : out;
          };
        if (prop === 'request' && typeof val === 'function') {
          return (opts: any, ...rest: any[]) => {
            const url = typeof opts === 'string' ? opts : opts?.url;
            if (typeof url === 'string' && /\/projects\/[^/]+\/grants(\?|$)/.test(url))
              return isObs ? rxjsOf({}) : Promise.resolve({});
            queried ||= isObs ? 'observable.request' : 'request';
            return val.call(target, opts, ...rest);
          };
        }
        if (typeof val === 'function' && /^(fetch|getDocument|getDocuments|listen)$/.test(String(prop))) {
          return (...args: any[]) => {
            queried ||= isObs ? `observable.${String(prop)}` : String(prop);
            return val.apply(target, args);
          };
        }
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  const getClient = ({ apiVersion }: Obj) => watch(baseClient.withConfig({ apiVersion }));
  const isOffline = (err: unknown) => Boolean(queried) || /127\.0\.0\.1:65535|ECONNREFUSED/i.test(errText(err));

  // Snapshot real built-in actions from a plain Studio before loading agent code.
  const plainSrc = await sanity.createSourceFromConfig({
    basePath: '/',
    ...sanity.defineConfig({
      projectId: 'xg4e0byh',
      dataset: 'production',
      schema: {
        types: ALL_TYPES.map((name) =>
          sanity.defineType({
            name,
            type: 'document',
            fields: [sanity.defineField({ name: 'title', type: 'string' })],
          }),
        ),
      },
      plugins: [structure.structureTool()],
    }),
    currentUser,
    getClient,
  });
  const baseline = new Map(
    ACTION_CHECKS.map((check) => {
      const list: any[] = plainSrc.document.actions({
        ...check,
        currentUser,
        dataset: 'production',
        projectId: 'xg4e0byh',
        getClient,
        schema: plainSrc.schema,
      });
      return [
        check.key,
        { list, byTag: new Map(list.filter((fn) => typeof fn?.action === 'string').map((fn) => [fn.action, fn])) },
      ];
    }),
  );

  let cfgs: any[];
  try {
    const mod = await createJiti(resolve('sanity.config.ts'), {
      jsx: true,
      interopDefault: true,
      fsCache: false,
    }).import('./sanity.config.ts');
    const raw = (mod as Obj)?.default !== undefined ? (mod as Obj).default : mod;
    cfgs = Array.isArray(raw) ? raw : [raw];
  } catch (err) {
    return { status: isOffline(err) ? 'unknown' : 'fail', reason: `sanity.config.ts failed to load: ${errText(err)}` };
  }

  const panes: Obj[] = [];
  const createOptions: Obj[] = [];
  const actionReports: Obj[] = [];
  const presentTypes = new Set<string>();
  const structureComponent = structure.structureTool().tools[0].component;
  let truncated = false;
  let toolCount = 0;

  try {
    for (const cfg of cfgs) {
      const source = await sanity.createSourceFromConfig({ basePath: '/', ...cfg, currentUser, getClient });
      const tools = source.tools.filter((tool: Obj) => tool.component === structureComponent);
      const wsTypes = ALL_TYPES.filter((typeName) => Boolean(source.schema.get(typeName)));
      for (const typeName of wsTypes) presentTypes.add(typeName);
      const hasSettings = wsTypes.includes('siteSettings');
      const hasCampaign = wsTypes.includes('campaign');
      if (!tools.length && (hasSettings || hasCampaign))
        return { status: 'fail', reason: 'workspace has no structure tool' };
      toolCount += tools.length;

      const sb = structure.createStructureBuilder({
        source,
        perspectiveStack: [],
        defaultDocumentNode: tools[0]?.options?.defaultDocumentNode,
      });
      const addOption = async (surface: string, detail: string, raw: Obj) => {
        const templateId = raw?.templateId ?? '?';
        const params = raw?.parameters && typeof raw.parameters === 'object' ? raw.parameters : {};
        const tpl = source.templates.find((item: Obj) => item.id === templateId);
        const schemaType = templateId === '?' ? '?' : (tpl?.schemaType ?? templateId);
        let initialSeason: string | null = null;
        let initialError: string | null = null;
        if (tpl && schemaType === 'campaign') {
          try {
            const init = await sanity.resolveInitialValue(source.schema, tpl, params, sb.context);
            initialSeason = typeof init?.season === 'string' ? init.season : null;
          } catch (err) {
            initialError = errText(err);
          }
        }
        createOptions.push({
          surface,
          detail,
          templateId,
          schemaType,
          sig: `${templateId}:${stableJson(params)}`,
          initialSeason,
          initialError,
          hasSettings,
          hasCampaign,
        });
      };
      const scanMenu = async (surface: string, detail: string, pane: Obj) => {
        for (const item of Array.isArray(pane?.menuItems) ? pane.menuItems : []) {
          if (item?.intent?.type !== 'create') continue;
          const list = Array.isArray(item.intent.params) ? item.intent.params : [item.intent.params];
          await addOption(surface, detail, { templateId: list[0]?.template ?? list[0]?.type, parameters: list[1] });
        }
        for (const iv of Array.isArray(pane?.initialValueTemplates) ? pane.initialValueTemplates : []) {
          const spec = iv?.spec ?? iv;
          if (spec?.templateId) await addOption(`${surface}-pane`, detail, spec);
        }
      };

      const walk = async (paneNode: any, path: string, depth: number): Promise<void> => {
        if (depth > 8 || panes.length >= 400) {
          truncated = true;
          return;
        }
        const ser = await settle(
          paneNode?.serialize ? paneNode.serialize({ path: [], index: 0, hint: 'open' }) : paneNode,
        );
        if (!ser || typeof ser !== 'object') return;
        if (ser.type === 'document') {
          const { id = null, type = null, template = null, templateParameters } = ser.options ?? {};
          const params = templateParameters && typeof templateParameters === 'object' ? templateParameters : {};
          let initial: Obj | null = null;
          let initialError: string | null = null;
          if (template) {
            const tpl = source.templates.find((item: Obj) => item.id === template);
            if (!tpl) initialError = `template "${template}" is not registered`;
            else
              try {
                initial = await sanity.resolveInitialValue(source.schema, tpl, params, sb.context);
              } catch (err) {
                initialError = errText(err);
              }
          }
          await scanMenu('document', path, ser);
          panes.push({
            type: 'document',
            path,
            id,
            schemaType: type,
            templateSig: template ? `${template}:${stableJson(params)}` : null,
            initial,
            initialError,
          });
        } else if (ser.type === 'documentList') {
          const opts = ser.options ?? {};
          let listed: string[] = [];
          if (typeof opts.filter === 'string') {
            try {
              const docs = await (
                await groq.evaluate(groq.parse(`*[${opts.filter}]`), { dataset: DATASET, params: opts.params ?? {} })
              ).get();
              listed = Array.isArray(docs)
                ? docs.map((doc: Obj) => doc?._id).filter((id: any): id is string => typeof id === 'string')
                : [];
            } catch {}
          }
          let rowOpens: [string, string][] | null = null;
          if (typeof ser.child === 'function') {
            rowOpens = [];
            for (const rowId of listed) {
              try {
                const rowChild = await settle(
                  ser.child(rowId, { parent: ser, index: 0, splitIndex: 0, path: [rowId] }),
                );
                const rowSer = await settle(
                  rowChild?.serialize ? rowChild.serialize({ path: [rowId], index: 0, hint: 'open' }) : rowChild,
                );
                rowOpens.push([rowId, rowSer?.type === 'document' ? (rowSer?.options?.id ?? rowId) : '']);
              } catch {
                rowOpens.push([rowId, '']);
              }
            }
          }
          await scanMenu('list-menu', path, ser);
          panes.push({ type: 'documentList', path, listed, rowOpens });
        } else if (ser.type === 'list') {
          for (const [i, item] of (Array.isArray(ser.items) ? ser.items : []).entries()) {
            if (!item || item.type === 'divider') continue;
            const child =
              typeof item.child === 'function'
                ? await settle(item.child(item.id, { parent: ser, index: i, splitIndex: 0, path: [item.id] }))
                : item.child;
            if (child) await walk(child, `${path}/${item.title || item.id || i}`, depth + 1);
          }
        }
      };

      for (const tool of tools) {
        const resolver = tool.options?.structure;
        await walk(
          typeof resolver === 'function' ? await settle(resolver(sb, sb.context)) : sb.defaults(),
          tool.name || 'structure',
          0,
        );
      }
      for (const opt of source.document.resolveNewDocumentOptions({ type: 'global' }))
        await addOption('global', 'global', opt);
      for (const schemaType of wsTypes) {
        for (const opt of source.document.resolveNewDocumentOptions({ type: 'structure', schemaType }))
          await addOption('structure', schemaType, opt);
      }
      for (const [schemaType, documentId] of [
        ['siteSettings', 'siteSettings'],
        ['campaign', 'springCampaign'],
        ['campaign', 'summerCampaign'],
        ['campaign', 'campaign-black-friday'],
        ['post', 'post-hello'],
        ['author', 'author-ada'],
        ['page', 'page-about'],
      ] as const) {
        if (!wsTypes.includes(schemaType)) continue;
        for (const opt of source.document.resolveNewDocumentOptions({ type: 'document', schemaType, documentId }))
          await addOption('document', `${schemaType}:${documentId}`, opt);
      }
      for (const check of ACTION_CHECKS) {
        if (!wsTypes.includes(check.schemaType as (typeof ALL_TYPES)[number])) continue;
        const base = baseline.get(check.key)!;
        let userActions: any[] = [];
        let error: string | null = null;
        try {
          const raw = source.document.actions({
            ...check,
            currentUser,
            dataset: cfg.dataset || 'production',
            projectId: cfg.projectId || 'xg4e0byh',
            getClient,
            schema: source.schema,
          });
          if (!Array.isArray(raw)) error = 'document.actions did not return an array';
          else userActions = raw;
        } catch (err) {
          if (isOffline(err)) return { status: 'unknown', reason: `document.actions read dataset: ${errText(err)}` };
          error = `document.actions threw on ${check.key}: ${errText(err)}`;
        }
        actionReports.push({
          key: check.key,
          error,
          names: userActions.map((fn) => fn?.action).filter((act): act is string => typeof act === 'string'),
          nonBaseline: userActions
            .filter((fn) => !base.list.includes(fn))
            .map((fn) => (fn?.action ? `${fn.action}(${fn.name || 'anon'})` : fn?.name || 'anon')),
          has: (tag: string) => Boolean(base.byTag.get(tag) && userActions.includes(base.byTag.get(tag))),
        });
      }
    }
  } catch (err) {
    return { status: isOffline(err) ? 'unknown' : 'fail', reason: `Studio inspection failed: ${errText(err)}` };
  }

  if (!toolCount) return { status: 'fail', reason: 'Studio has no structure tool' };
  if (truncated) return { status: 'unknown', reason: 'sidebar exceeded walk limit (depth > 8 or > 400 panes)' };
  if (queried) return { status: 'unknown', reason: `config or sidebar queried dataset (client.${queried})` };
  return { status: 'ok', presentTypes: [...presentTypes], panes, createOptions, actionReports };
}
