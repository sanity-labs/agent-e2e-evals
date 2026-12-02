import { createHash } from 'node:crypto';
import { assertNoSecrets, check, DEFAULT_DATASET, DEFAULT_PROJECT_ID, SANITY_API_VERSION } from './catalog.ts';
import { validatePublishBundle, type PublishBundle } from './schema.ts';

type SanityMutation =
  | { createIfNotExists: Record<string, unknown> }
  | { createOrReplace: Record<string, unknown> }
  | { patch: { id: string; set: Record<string, unknown>; unset?: string[] } };

/** Builds one atomic Sanity mutation array (catalog createIfNotExists, evalRun patch preserving notes, attempts after run). */
export function buildSanityTransaction(bundle: PublishBundle): { transactionId: string; mutations: SanityMutation[] } {
  const mutations: SanityMutation[] = [
    ...bundle.tasks.map((task) => ({ createIfNotExists: { ...task } })),
    ...bundle.models.map((model) => ({ createIfNotExists: { ...model } })),
    ...bundle.harnesses.map((harness) => ({ createIfNotExists: { ...harness } })),
  ];
  const { _id, _type, ...machineFields } = bundle.run;
  const unset = (['skillsRef', 'workflowRunUrl'] as const).filter((field) => machineFields[field] === undefined);
  mutations.push(
    { createIfNotExists: { _id, _type } },
    { patch: { id: _id, set: { ...machineFields }, ...(unset.length > 0 ? { unset } : {}) } },
  );
  for (const att of bundle.attempts) mutations.push({ createOrReplace: { ...att } });
  return {
    transactionId: `evals-${createHash('sha256').update(JSON.stringify(mutations)).digest('hex').slice(0, 32)}`,
    mutations,
  };
}

export async function publishBundleToSanity(options: {
  bundle: PublishBundle;
  projectId?: string;
  dataset?: string;
  token?: string;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}) {
  const {
    bundle,
    projectId = DEFAULT_PROJECT_ID,
    dataset = DEFAULT_DATASET,
    token,
    dryRun = false,
    env = process.env,
    fetchImpl = fetch,
    sleepImpl = (ms) => new Promise((done) => setTimeout(done, ms)),
  } = options;
  validatePublishBundle(bundle, env);
  const { transactionId, mutations } = buildSanityTransaction(bundle);
  const body = JSON.stringify({ transactionId, mutations });
  assertNoSecrets(body, env);
  const payloadBytes = Buffer.byteLength(body, 'utf8');
  if (dryRun) {
    return { transactionId, mutationCount: mutations.length, payloadBytes, dryRun: true, alreadyCommitted: false };
  }

  const authToken = token?.trim();
  check(authToken, 'Missing SANITY_EVALS_WRITE_TOKEN for publish');
  const base = `https://${projectId}.api.sanity.io/v${SANITY_API_VERSION}/data`;
  const auth = { Authorization: `Bearer ${authToken}` };

  for (let attempt = 1; attempt <= 3; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(`${base}/mutate/${dataset}?visibility=sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body,
      });
    } catch (error) {
      if (attempt < 3) {
        await sleepImpl(500 * 2 ** (attempt - 1));
        continue;
      }
      throw new Error(`Sanity mutate network error after 3 attempts: ${String(error)}`);
    }
    if (response.ok) {
      return { transactionId, mutationCount: mutations.length, payloadBytes, dryRun: false, alreadyCommitted: false };
    }
    if (response.status === 409) {
      const checkRes = await fetchImpl(`${base}/doc/${dataset}/${encodeURIComponent(bundle.run._id)}`, {
        method: 'GET',
        headers: auth,
      });
      const stored = checkRes.ok
        ? ((await checkRes.json()) as { documents?: Array<Partial<PublishBundle['run']>> }).documents?.[0]
        : undefined;
      const matches = (
        ['runId', 'gitCommit', 'completedCount', 'passCount', 'agentFailCount', 'infraFailCount'] as const
      ).every((key) => stored?.[key] === bundle.run[key]);
      if (stored?._id === bundle.run._id && matches) {
        return { transactionId, mutationCount: mutations.length, payloadBytes, dryRun: false, alreadyCommitted: true };
      }
      throw new Error('Sanity mutate returned 409 Conflict and stored evalRun does not match bundle');
    }
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await sleepImpl(500 * 2 ** (attempt - 1));
      continue;
    }
    throw new Error(`Sanity mutate failed with HTTP ${response.status}: ${detail}`);
  }
  throw new Error('Sanity mutate exhausted retries');
}
