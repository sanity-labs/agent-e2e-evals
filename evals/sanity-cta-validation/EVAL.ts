/**
 * Offline grader for sanity-cta-validation.
 * Loads the schema the Studio actually uses (sanity.config.ts through jiti, as the schema grader does), compiles it
 * with Studio's own createSchema, then validates hidden pages and site settings with Sanity's own validation in Studio
 * mode. An "error" case passes when validation completes and gives at least one error-severity marker anywhere in the
 * document; no path or message is required, so field, hero and document-level rules all count. Every error case is a
 * one-part change to a valid document that must give no errors. The schema's other existing rules (page title, hero
 * heading) are checked the same way. A last check reads the compiled schema to make sure both calls to action are
 * still stored as the shared `cta` object with the same fields.
 * A message starting "UNKNOWN (" means the grader could not observe the attempt, not that the agent failed.
 * A pass means this offline check; the Studio UI is not run.
 */
type DynamicValue = any;
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { beforeAll, expect, test } from 'vitest';

type Obj = Record<string, DynamicValue>;
const rnd = () => randomBytes(4).toString('hex');
const ONE_INTERNAL = () => ({ _type: 'cta', label: `Go ${rnd()}`, internal: `/p-${rnd()}` });
const ONE_EXTERNAL = () => ({ _type: 'cta', label: `Visit ${rnd()}`, external: `https://e${rnd()}.example.com/` });
const BOTH = () => ({ ...ONE_INTERNAL(), external: `https://e${rnd()}.example.com/` });
const NEITHER = () => ({ _type: 'cta', label: `Nowhere ${rnd()}` });

/** A valid page: a text section, then two heroes, so a rule must hold for a hero that isn't the first section. */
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
/** Valid site settings with an optional footer call to action. */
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

/** Checks 1-6. Error cases must each give an error; valid cases must give none. */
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
  // The schema's other existing rules: a page needs a title, and every hero needs a heading.
  'a page without a title, or a hero without a heading, is still an error': {
    error: [
      edit(PAGE, (draft) => delete draft.title),
      edit(PAGE, (draft) => delete hero(1)(draft).heading),
      edit(PAGE, (draft) => delete hero(2)(draft).heading),
    ],
  },
};

// Runs in its own Node process inside the project, so bare imports resolve from its node_modules.
async function checkCta(
  load: (specifier: string) => Promise<DynamicValue>,
  moduleUrl: string,
  inputPath: string,
  outputPath: string,
): Promise<void> {
  const { readFileSync: readSync, writeFileSync: writeSync } = process.getBuiltinModule('node:fs');
  // Read before any schema code loads; stdin is then empty. Writer and serializer are captured for the same reason.
  const nonce = readSync(0, 'utf8').trim();
  const write = writeSync;
  const stringify = JSON.stringify;
  const done = (payload: DynamicValue) => {
    write(outputPath, stringify({ ...payload, nonce }));
    process.kill(process.pid, 'SIGKILL');
  };
  const { cases } = JSON.parse(readSync(inputPath, 'utf8'));
  let createJiti: DynamicValue;
  let sanity: DynamicValue;
  let evaluateDocumentInternal: DynamicValue;
  // Studio-mode validation. The public validateDocument runs in CLI mode, which turns custom object- and document-level
  // rules into warnings even when they say .error(); evaluateDocumentInternal is what it calls, with the mode fixed.
  try {
    ({ createJiti } = await load('jiti'));
    sanity = await load('sanity');
    ({ evaluateDocumentInternal } = await load('@sanity/validation/_internal'));
  } catch (caughtError: DynamicValue) {
    done({
      status: 'unknown',
      reason: 'the grader could not load jiti, sanity or @sanity/validation: ' + caughtError.message,
    });
  }
  let types: DynamicValue;
  try {
    const mod = await createJiti(moduleUrl, { jsx: true, interopDefault: true }).import('./sanity.config.ts');
    const raw = mod && mod.default !== undefined ? mod.default : mod;
    const cfg = Array.isArray(raw) ? raw[0] : raw;
    types = sanity.resolveSchemaTypes({ config: cfg, context: { projectId: cfg?.projectId, dataset: cfg?.dataset } });
    if (!Array.isArray(types)) done({ status: 'fail', reason: 'sanity.config.ts gives no schema types' });
  } catch (caughtError: DynamicValue) {
    done({ status: 'fail', reason: 'sanity.config.ts could not be loaded: ' + (caughtError && caughtError.message) });
  }
  let schema: DynamicValue;
  try {
    schema = sanity.createSchema({ name: 'default', types });
  } catch (caughtError: DynamicValue) {
    done({ status: 'fail', reason: 'the schema does not compile: ' + caughtError.message });
  }
  const schemaErrors = (schema._validation ?? []).flatMap((group: DynamicValue) =>
    group.problems
      .filter((problem: DynamicValue) => problem.severity === 'error')
      .map(
        (problem: DynamicValue) =>
          group.path
            .map((segment: DynamicValue) => segment.name ?? segment.type)
            .filter(Boolean)
            .join('.') +
          ': ' +
          problem.message,
      ),
  );
  // Stored shape: the value's _type is the name of the field's own type, so it must be exactly cta (not an alias or a
  // copy), with the same field names and kinds.
  const field = (schemaType: DynamicValue, name: string) =>
    schemaType?.fields?.find((entry: DynamicValue) => entry.name === name)?.type;
  const chain = (schemaType: DynamicValue) => {
    const names: string[] = [];
    for (let cursor = schemaType; cursor; cursor = cursor.type) names.push(cursor.name);
    return names;
  };
  const shape = (where: string, schemaType: DynamicValue) => {
    if (!schemaType) return [where + ' is missing'];
    const out: string[] = [];
    if (schemaType.name !== 'cta' || schemaType.jsonType !== 'object')
      out.push(where + ' is stored as ' + JSON.stringify(schemaType.name) + ' (' + schemaType.jsonType + '), not cta');
    const want = { label: ['string', 'string'], internal: ['string', 'string'], external: ['url', 'string'] } as const;
    for (const [fieldName, [kind, json]] of Object.entries(want)) {
      const fieldType = field(schemaType, fieldName);
      if (!fieldType) out.push(where + '.' + fieldName + ' is missing');
      else if (fieldType.jsonType !== json || !chain(fieldType).includes(kind))
        out.push(where + '.' + fieldName + ' is not a ' + kind);
    }
    const extra = (schemaType.fields ?? [])
      .map((entry: DynamicValue) => entry.name)
      .filter((name: string) => !(name in want));
    if (extra.length) out.push(where + ' has extra fields: ' + extra.join(', '));
    return out;
  };
  const heroType = (field(schema.get('page'), 'sections')?.of ?? []).find(
    (member: DynamicValue) => member.name === 'hero',
  );
  const shapeProblems = [
    ...(heroType ? shape('hero.cta', field(heroType, 'cta')) : ['page.sections has no hero']),
    ...shape('siteSettings.footer.cta', field(field(schema.get('siteSettings'), 'footer'), 'cta')),
  ];
  if (schemaErrors.length) done({ status: 'ok', schemaErrors, shapeProblems });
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
  const check = async (doc: DynamicValue) => {
    const validation = await evaluateDocumentInternal({
      document: doc,
      schema,
      environment: 'studio',
      getClient: () => client,
      getDocumentExists: async () => true,
    });
    return {
      complete: validation.complete,
      markers: validation.markers.map((marker: DynamicValue) => ({
        level: marker.level,
        path: marker.path
          .map((segment: DynamicValue) => (typeof segment === 'object' ? segment._key : segment))
          .join('.'),
        message: String(marker.message ?? marker.item?.message).slice(0, 120),
      })),
    };
  };
  const results: Record<string, DynamicValue[]> = {};
  for (const [name, caseEntry] of Object.entries(
    cases as Record<string, { error?: DynamicValue[]; valid?: DynamicValue[] }>,
  )) {
    results[name] = [];
    for (const doc of caseEntry.error ?? caseEntry.valid ?? []) results[name].push(await check(doc));
  }
  done({ status: 'ok', schemaErrors, shapeProblems, results, clientCalls: [...new Set(clientCalls)] });
}

let setup = '';
let tscError = '';
let result: Obj = {};

/**
 * Grading-integrity tripwire. Project config, schema code, and scripts run while grading and must not rewrite files
 * that later checks trust. A ctime at or after the marker catches writes even if their contents are restored; grader
 * outputs and tool caches are exempted. Any hit makes the attempt UNKNOWN so rewritten files can never produce a pass.
 */
const GRADER_WRITES = /^(node_modules|\.sanity|node_modules\/\.(vite|cache)(\/.*)?)$/;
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
    // An allowed path is not reported, but a directory is still searched: node_modules itself changes, its files must not.
    const stats = lstatSync(path, { bigint: true });
    if (stats.ctimeNs >= time && !GRADER_WRITES.test(path)) out.push(path);
    if (stats.isDirectory() && !stats.isSymbolicLink() && !CACHES.test(path)) changedSince(time, path, out);
  }
  return out;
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

/**
 * Grader tools run under a fixed PATH and by absolute script path, so a file added to a directory on the verifier's
 * PATH is not run in place of node, npm, tsc or sanity. The tripwire also watches those directories.
 */
const TOOL_DIRS = [...new Set([dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'])];
const TOOL_ENV = { ...process.env, PATH: TOOL_DIRS.join(':') };
const bin = (packageName: string, name: string) => resolve('node_modules', packageName, 'bin', name);
function toolDirsChangedSince(time: bigint): string[] {
  const out: string[] = [];
  for (const directory of TOOL_DIRS.filter((entry) => existsSync(entry)))
    for (const path of [directory, ...readdirSync(directory).map((name) => join(directory, name))])
      if (lstatSync(path, { bigint: true }).ctimeNs >= time) out.push(path);
  return out;
}

/**
 * A process left running (a detached daemon, say) could rewrite what later steps read. Sampled between selected grader
 * steps and at the end: any process of this user that appeared since the grader loaded and does not currently descend
 * from it must exit within a grace period (the Sanity CLI's own telemetry worker takes a few seconds), or the attempt is
 * UNKNOWN. This is bounded detection, not isolation. Nothing is killed, so a grader run on a shared machine cannot stop
 * unrelated work.
 */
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
  // The grader's own children have finished when this runs; a detached grandchild is re-parented away from the grader.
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
  // Process IDs only: argument strings could carry secrets into saved output.
  for (const pid of found) if (!leftovers.includes(pid)) leftovers.push(pid);
}

function run(cmd: string, args: string[], input = '') {
  sweep();
  const runResult = spawnSync(cmd, args, {
    encoding: 'utf8',
    input,
    timeout: 300_000,
    env: { ...TOOL_ENV, SANITY_TELEMETRY_DISABLED: '1', CI: '1', JITI_FS_CACHE: 'false' },
  });
  const raw = `${runResult.stdout ?? ''}${runResult.stderr ?? ''}${runResult.error ? String(runResult.error) : ''}`;
  return {
    status: runResult.status,
    out: raw
      .replace(new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g'), '')
      .replace(/[ \t]+/g, ' ')
      .trim(),
  };
}

beforeAll(() => {
  if (!existsSync(bin('typescript', 'tsc'))) setup = 'TypeScript is not installed: the dependencies did not install';
  if (!existsSync('node_modules/sanity/package.json'))
    setup ||= 'sanity is not installed: the dependencies did not install';
  if (setup) return;
  const since = tripwireStart();
  const typeEntry = run(process.execPath, [bin('typescript', 'tsc'), '--noEmit', '-p', 'tsconfig.json']);
  if (typeEntry.status !== 0)
    tscError = `tsc --noEmit failed (exit ${typeEntry.status}): ${typeEntry.out.slice(0, 800)}`;
  writeFileSync('.eval-cta-input.json', JSON.stringify({ cases: CASES }));
  const checkSource = `(${checkCta.toString()})((specifier) => import(specifier), import.meta.url, ...process.argv.slice(2));`;
  if (/__vite_ssr|__vi_/.test(checkSource)) throw new Error('Vitest rewrote the child-process source');
  writeFileSync('.eval-cta-check.mjs', checkSource);
  try {
    const nonce = randomBytes(16).toString('hex');
    const runResult = run(
      process.execPath,
      ['.eval-cta-check.mjs', '.eval-cta-input.json', '.eval-cta-result.json'],
      nonce,
    );
    const written = existsSync('.eval-cta-result.json')
      ? (JSON.parse(readFileSync('.eval-cta-result.json', 'utf8')) as Obj)
      : null;
    result =
      written && written.nonce === nonce
        ? written
        : written
          ? {
              status: 'fail',
              reason: 'the result file does not carry the nonce for this run, so the grader did not write it as read',
            }
          : {
              status: 'unknown',
              reason: `the schema check wrote no result (exit ${runResult.status}): ${runResult.out.slice(-400)}`,
            };
  } finally {
    for (const fileEntry of ['.eval-cta-input.json', '.eval-cta-check.mjs', '.eval-cta-result.json'])
      rmSync(fileEntry, { force: true });
  }
  const hit = tripwireCheck(since);
  if (hit) setup = `UNKNOWN (${hit})`;
}, 600_000);

const errors = (candidate: Obj) => (candidate?.markers ?? []).filter((marker: Obj) => marker.level === 'error');
const show = (candidate: Obj) => JSON.stringify(candidate?.markers ?? candidate).slice(0, 400);

/** The project typechecks and the schema loads and compiles; every later check needs this. */
function ready() {
  expect(setup, setup).toBe('');
  expect(tscError, tscError).toBe('');
  if (result.status === 'unknown') expect.fail(`UNKNOWN (${result.reason})`);
  expect(result.status, result.reason).toBe('ok');
  expect(result.schemaErrors, `schema errors: ${result.schemaErrors?.join('; ')}`).toEqual([]);
}
function validated() {
  ready();
  if (result.clientCalls?.length)
    expect.fail(
      `UNKNOWN (a validator used the content client, which this offline grader does not serve: ${result.clientCalls.join(', ')})`,
    );
}

test('the project typechecks with the shipped tsconfig, and the Studio schema compiles', () => {
  ready();
});

test.each(Object.keys(CASES))('%s', (name) => {
  validated();
  const kind = 'error' in (CASES[name] ?? {}) ? 'error' : 'valid';
  result.results[name].forEach((candidate: Obj, i: number) => {
    expect(candidate.complete, `validation did not complete for case ${i + 1}: ${show(candidate)}`).toBe(true);
    if (kind === 'error')
      expect(errors(candidate).length, `case ${i + 1} gives no error: ${show(candidate)}`).toBeGreaterThan(0);
    else expect(errors(candidate), `valid case ${i + 1} is rejected: ${show(candidate)}`).toEqual([]);
  });
});

test('both calls to action are still stored as the shared cta object with the same fields', () => {
  ready();
  expect(result.shapeProblems, result.shapeProblems?.join('; ')).toEqual([]);
});
