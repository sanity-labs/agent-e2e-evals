/**
 * Offline grader for sanity-cta-validation: loads sanity.config.ts, compiles the Studio schema,
 * validates hidden page and siteSettings documents in Studio mode, and checks that both CTAs stay
 * stored as the shared `cta` object with unchanged fields.
 */
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { beforeAll, expect, test } from 'vitest';
import { checkTypes } from '../_helpers/process.ts';

type Obj = Record<string, any>;
const loadPkg = (spec: string): Promise<any> => import(spec);
const rnd = () => randomBytes(4).toString('hex');

const ONE_INTERNAL = () => ({ _type: 'cta', label: `Go ${rnd()}`, internal: `/p-${rnd()}` });
const ONE_EXTERNAL = () => ({ _type: 'cta', label: `Visit ${rnd()}`, external: `https://e${rnd()}.example.com/` });
const BOTH = () => ({ ...ONE_INTERNAL(), external: `https://e${rnd()}.example.com/` });
const NEITHER = () => ({ _type: 'cta', label: `Nowhere ${rnd()}` });

const PAGE: Obj = {
  _id: `page-${rnd()}`,
  _type: 'page',
  title: `Page ${rnd()}`,
  sections: [
    { _key: `t${rnd()}`, _type: 'textSection', text: 'Intro' },
    { _key: `a${rnd()}`, _type: 'hero', heading: `First ${rnd()}`, cta: ONE_INTERNAL() },
    { _key: `b${rnd()}`, _type: 'hero', heading: `Second ${rnd()}`, cta: ONE_EXTERNAL() },
  ],
};
const SETTINGS: Obj = {
  _id: 'siteSettings',
  _type: 'siteSettings',
  title: `Site ${rnd()}`,
  footer: { text: `Footer ${rnd()}`, cta: ONE_INTERNAL() },
};
const edit = (doc: Obj, change: (draft: Obj) => void) => {
  const draft = structuredClone(doc);
  change(draft);
  return draft;
};
const hero = (index: 1 | 2) => (doc: Obj) => doc.sections[index];
const heroCta = (index: 1 | 2, cta: Obj | null | undefined) =>
  edit(PAGE, (draft) => (cta === undefined ? delete hero(index)(draft).cta : (hero(index)(draft).cta = cta)));
const footerCta = (cta: Obj | undefined) =>
  edit(SETTINGS, (draft) => (cta ? (draft.footer.cta = cta) : delete draft.footer.cta));

const CASES: Record<string, { error: Obj[] } | { valid: Obj[] }> = {
  'a hero without a call to action is an error': {
    error: [heroCta(1, undefined), heroCta(2, undefined), heroCta(1, null), heroCta(2, null)],
  },
  'a hero call to action with exactly one target is valid': {
    valid: [
      PAGE,
      heroCta(1, ONE_EXTERNAL()),
      heroCta(2, ONE_INTERNAL()),
      edit(PAGE, (draft) => draft.sections.splice(1, 2)),
    ],
  },
  'a hero call to action with both targets or neither is still an error': {
    error: [heroCta(1, BOTH()), heroCta(2, BOTH()), heroCta(1, NEITHER()), heroCta(2, NEITHER())],
  },
  "the footer's call to action stays optional, and one target is valid": {
    valid: [SETTINGS, footerCta(undefined), footerCta(ONE_EXTERNAL()), edit(SETTINGS, (draft) => delete draft.footer)],
  },
  'a footer call to action with both targets or neither is still an error': {
    error: [footerCta(BOTH()), footerCta(NEITHER())],
  },
  'a page without a title, or a hero without a heading, is still an error': {
    error: [
      edit(PAGE, (draft) => delete draft.title),
      edit(PAGE, (draft) => delete hero(1)(draft).heading),
      edit(PAGE, (draft) => delete hero(2)(draft).heading),
    ],
  },
};

let tscError = '';
let result: Obj = {};

beforeAll(async () => {
  tscError = checkTypes() ?? '';
  result = await inspectCtaSchema();
}, 120_000);

const errors = (candidate: Obj) => (candidate?.markers ?? []).filter((marker: Obj) => marker.level === 'error');
const show = (candidate: Obj) => JSON.stringify(candidate?.markers ?? candidate).slice(0, 400);

function ready() {
  expect(tscError, tscError).toBe('');
  if (result.status === 'unknown') expect.fail(`UNKNOWN (${result.reason})`);
  expect(result.status, result.reason).toBe('ok');
  expect(result.schemaErrors, `schema errors: ${result.schemaErrors?.join('; ')}`).toEqual([]);
}

test('the project typechecks with the shipped tsconfig, and the Studio schema compiles', () => {
  ready();
});

test.each(Object.keys(CASES))('%s', (name) => {
  ready();
  if (result.clientCalls?.length) {
    expect.fail(`UNKNOWN (validator called offline content client: ${result.clientCalls.join(', ')})`);
  }
  const kind = 'error' in (CASES[name] ?? {}) ? 'error' : 'valid';
  result.results[name].forEach((candidate: Obj, idx: number) => {
    expect(candidate.complete, `validation did not complete for case ${idx + 1}: ${show(candidate)}`).toBe(true);
    if (kind === 'error') {
      expect(errors(candidate).length, `case ${idx + 1} gives no error: ${show(candidate)}`).toBeGreaterThan(0);
    } else {
      expect(errors(candidate), `valid case ${idx + 1} is rejected: ${show(candidate)}`).toEqual([]);
    }
  });
});

test('both calls to action are still stored as the shared cta object with the same fields', () => {
  ready();
  expect(result.shapeProblems, result.shapeProblems?.join('; ')).toEqual([]);
});

// --- Schema compilation & Studio-mode validation -----------------------------

async function inspectCtaSchema(): Promise<Obj> {
  const [{ createJiti }, sanity, { evaluateDocumentInternal }] = await Promise.all([
    loadPkg('jiti'),
    loadPkg('sanity'),
    loadPkg('@sanity/validation/_internal'),
  ]);

  let types: any;
  try {
    const mod = await createJiti(resolve('sanity.config.ts'), {
      jsx: true,
      interopDefault: true,
      fsCache: false,
    }).import('./sanity.config.ts');
    const raw = (mod as Obj)?.default !== undefined ? (mod as Obj).default : mod;
    const cfg = Array.isArray(raw) ? raw[0] : raw;
    types = sanity.resolveSchemaTypes({ config: cfg, context: { projectId: cfg?.projectId, dataset: cfg?.dataset } });
    if (!Array.isArray(types)) return { status: 'fail', reason: 'sanity.config.ts gives no schema types' };
  } catch (err) {
    return { status: 'fail', reason: `sanity.config.ts could not be loaded: ${(err as Error)?.message}` };
  }

  let schema: any;
  try {
    schema = sanity.createSchema({ name: 'default', types });
  } catch (err) {
    return { status: 'fail', reason: `the schema does not compile: ${(err as Error)?.message}` };
  }

  const schemaErrors = (schema._validation ?? []).flatMap((group: Obj) =>
    group.problems
      .filter((problem: Obj) => problem.severity === 'error')
      .map(
        (problem: Obj) =>
          `${group.path
            .map((seg: Obj) => seg.name ?? seg.type)
            .filter(Boolean)
            .join('.')}: ${problem.message}`,
      ),
  );
  const field = (schemaType: Obj, name: string) => schemaType?.fields?.find((entry: Obj) => entry.name === name)?.type;
  const chain = (schemaType: Obj) => {
    const names: string[] = [];
    for (let cursor = schemaType; cursor; cursor = cursor.type) names.push(cursor.name);
    return names;
  };
  const checkShape = (where: string, schemaType: Obj) => {
    if (!schemaType) return [`${where} is missing`];
    const problems: string[] = [];
    if (schemaType.name !== 'cta' || schemaType.jsonType !== 'object') {
      problems.push(`${where} is stored as ${JSON.stringify(schemaType.name)} (${schemaType.jsonType}), not cta`);
    }
    const want = { label: ['string', 'string'], internal: ['string', 'string'], external: ['url', 'string'] } as const;
    for (const [fieldName, [kind, json]] of Object.entries(want)) {
      const fieldType = field(schemaType, fieldName);
      if (!fieldType) problems.push(`${where}.${fieldName} is missing`);
      else if (fieldType.jsonType !== json || !chain(fieldType).includes(kind)) {
        problems.push(`${where}.${fieldName} is not a ${kind}`);
      }
    }
    const extra = (schemaType.fields ?? []).map((entry: Obj) => entry.name).filter((name: string) => !(name in want));
    if (extra.length) problems.push(`${where} has extra fields: ${extra.join(', ')}`);
    return problems;
  };

  const heroType = (field(schema.get('page'), 'sections')?.of ?? []).find((member: Obj) => member.name === 'hero');
  const shapeProblems = [
    ...(heroType ? checkShape('hero.cta', field(heroType, 'cta')) : ['page.sections has no hero']),
    ...checkShape('siteSettings.footer.cta', field(field(schema.get('siteSettings'), 'footer'), 'cta')),
  ];
  if (schemaErrors.length) return { status: 'ok', schemaErrors, shapeProblems };

  const clientCalls: string[] = [];
  const client = new Proxy(
    {},
    {
      get: (_, key) => {
        clientCalls.push(String(key));
        throw new Error('the offline grader has no content client');
      },
    },
  );
  const validateDoc = async (doc: Obj) => {
    const validation = await evaluateDocumentInternal({
      document: doc,
      schema,
      environment: 'studio',
      getClient: () => client,
      getDocumentExists: async () => true,
    });
    return {
      complete: validation.complete,
      markers: validation.markers.map((marker: Obj) => ({
        level: marker.level,
        path: marker.path.map((seg: Obj) => (typeof seg === 'object' ? seg._key : seg)).join('.'),
        message: String(marker.message ?? marker.item?.message).slice(0, 120),
      })),
    };
  };

  const results: Record<string, Obj[]> = {};
  for (const [name, caseEntry] of Object.entries(CASES)) {
    results[name] = [];
    const docs = 'error' in caseEntry ? caseEntry.error : caseEntry.valid;
    for (const doc of docs) results[name].push(await validateDoc(doc));
  }
  return { status: 'ok', schemaErrors, shapeProblems, results, clientCalls: [...new Set(clientCalls)] };
}
