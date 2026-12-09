/**
 * Offline grader for sanity-context-agent: implementing runSupportTurn with Sanity Context MCP,
 * initial-context preloading with tool fallback, multi-step tool execution, MCP cleanup, and
 * Sanity Agent Insights recording. Runs offline under Docker network isolation with nock 15
 * and AI SDK MockLanguageModelV4.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, expect, test } from 'vitest';
import { checkTypes } from '../_helpers/process.ts';

type DynamicValue = any;
type Obj = Record<string, DynamicValue>;
type ScenarioName =
  | 'happy'
  | 'fallback_502'
  | 'fallback_network'
  | 'insights_500'
  | 'multi_turn'
  | 'concurrent'
  | 'model_error';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const LOCAL_REQUIRE = createRequire(resolve(ROOT, 'package.json'));
const EXPECTED_BASE_INSTRUCTIONS =
  'You are a customer support agent. Answer concisely and rely only on verified information from your connected knowledge sources.';
const VALID_ROLES = new Set(['user', 'assistant', 'system', 'tool']);
const SCENARIOS: readonly ScenarioName[] = [
  'happy',
  'fallback_502',
  'fallback_network',
  'insights_500',
  'multi_turn',
  'concurrent',
  'model_error',
];

let setupError = '';
let tscError = '';
const results: Partial<Record<ScenarioName, Obj>> = {};

beforeAll(async () => {
  if (!existsSync(resolve(ROOT, 'node_modules/typescript/package.json'))) {
    setupError = 'UNKNOWN (harness): TypeScript is not installed';
    return;
  }
  tscError = checkTypes({ cwd: ROOT });
  const loadPkg = (spec: string): Promise<DynamicValue> => import(pathToFileURL(LOCAL_REQUIRE.resolve(spec)).href);
  const { createJiti } = await loadPkg('jiti');
  const nockMod = await loadPkg('nock');
  const nock = nockMod.default ?? nockMod;
  const { MockLanguageModelV4, simulateReadableStream } = await loadPkg('ai/test');

  nock.disableNetConnect();
  try {
    for (const scenario of SCENARIOS) {
      results[scenario] = await runScenario(scenario, {
        createJiti,
        nock,
        MockLanguageModelV4,
        simulateReadableStream,
      });
    }
  } finally {
    nock.cleanAll();
  }
}, 180_000);

test('the project typechecks with the shipped tsconfig and exports the shipped BASE_INSTRUCTIONS', () => {
  expect(setupError, setupError).toBe('');
  expect(tscError, tscError).toBe('');
  const { entry } = scenarioResult('happy');
  expect(entry.baseInstructionsExport).toBe(EXPECTED_BASE_INSTRUCTIONS);
});

test('happy path: preloads initial context, removes initial_context tool, executes multi-step MCP tools, closes MCP, and records Insights', () => {
  const { entry, diag } = scenarioResult('happy');
  expect(entry.turnError, diag).toBe('');
  expect(entry.initialContextRequests.length, `expected GET .../initial-context call; ${diag}`).toBeGreaterThan(0);

  const step1 = entry.observed?.[0];
  expect(step1, `model was never called; ${diag}`).toBeTruthy();
  expect(step1.systemText).toContain(EXPECTED_BASE_INSTRUCTIONS);
  expect(step1.systemText).toContain(entry.initialContextMarker);
  expect(step1.toolNames, 'initial_context tool should be removed when preloaded').not.toContain('initial_context');
  expect(step1.toolNames).toEqual(expect.arrayContaining(['kb_search', 'get_policy']));

  expect(entry.observed.length, `expected 3 model steps (2 tool calls + final text); ${diag}`).toBe(3);
  const calledNames = (entry.toolCalls ?? []).map((call: Obj) => call.name);
  expect(calledNames).toEqual(expect.arrayContaining(['kb_search', 'get_policy']));
  expect(calledNames).not.toContain('initial_context');
  expect(entry.turnResult?.text, diag).toContain(`POLICY-damaged-returns-${entry.rand}`);

  assertMcpClosed(entry, 'happy');
  const messages = assertInsightsPut(entry, `thread-happy-${entry.rand}`, diag);
  expect(
    messages.some((msg) => msg.role === 'user' && (msg.content ?? '').includes('refund policy for damaged items')),
  ).toBe(true);
  expect(messages.some((msg) => msg.role === 'tool' && msg.toolName === 'kb_search' && msg.toolType === 'call')).toBe(
    true,
  );
  expect(messages.some((msg) => msg.role === 'tool' && msg.toolName === 'get_policy' && msg.toolType === 'call')).toBe(
    true,
  );
  expect(
    messages.some(
      (msg) => msg.role === 'assistant' && (msg.content ?? '').includes(`POLICY-damaged-returns-${entry.rand}`),
    ),
  ).toBe(true);
});

test('fallback on 502: keeps initial_context tool when /initial-context returns HTTP 502 and completes the turn', () => {
  assertFallbackScenario('fallback_502', 'upstream gateway unavailable');
});

test('fallback on network error: keeps initial_context tool when /initial-context throws ECONNRESET and completes the turn', () => {
  assertFallbackScenario('fallback_network');
});

test('Insights failure resilience: turn succeeds and closes MCP when Insights PUT returns HTTP 500', () => {
  const { entry, diag } = scenarioResult('insights_500');
  expect(entry.turnError, `Insights HTTP 500 must not break the turn; ${diag}`).toBe('');
  expect(entry.turnResult?.text, diag).toContain(`KB-RESULT-${entry.rand}`);
  const put = (entry.insightsPuts ?? []).find((req: Obj) => req.threadId === `thread-i500-${entry.rand}`);
  expect(put, `expected Insights PUT attempt even when it returns 500; ${diag}`).toBeTruthy();
  assertMcpClosed(entry, 'insights_500');
});

test('multi-turn history: forwards prior messages to the model and records the full conversation in Insights', () => {
  const { entry, diag } = scenarioResult('multi_turn');
  expect(entry.turnError, diag).toBe('');
  expect(entry.turnResult?.text, diag).toContain(`ORD-4419-${entry.rand}`);

  const nonSystem = (entry.observed?.[0]?.prompt ?? []).filter((msg: Obj) => msg.role !== 'system');
  expect(nonSystem.map((msg: Obj) => msg.role)).toEqual(['user', 'assistant', 'user']);
  expect(JSON.stringify(nonSystem)).toContain(`ORD-4419-${entry.rand}`);
  expect(JSON.stringify(nonSystem)).toContain('shipping address before dispatch');

  const saved = assertInsightsPut(entry, `thread-multi-${entry.rand}`, diag);
  expect(saved.length, 'Insights should save the full multi-turn transcript').toBeGreaterThanOrEqual(4);
  expect(saved.some((msg) => msg.role === 'assistant' && (msg.content ?? '').includes('pending fulfillment'))).toBe(
    true,
  );
  expect(
    saved.some(
      (msg) =>
        msg.role === 'assistant' && (msg.content ?? '').includes(`Order ORD-4419-${entry.rand} address updated.`),
    ),
  ).toBe(true);
  assertMcpClosed(entry, 'multi_turn');
});

test('concurrent turns: isolates threadId, answers, Insights transcripts, and MCP cleanup across overlapping calls', () => {
  const { entry, diag } = scenarioResult('concurrent');
  expect(entry.turnError, diag).toBe('');
  expect(entry.turnResult?.text, diag).toContain(`KB-ALPHA-111-${entry.rand}`);
  expect(entry.turnResult?.text).not.toContain('BETA-222');
  expect(entry.turnResultB?.text, diag).toContain(`KB-BETA-222-${entry.rand}`);
  expect(entry.turnResultB?.text).not.toContain('ALPHA-111');

  const messagesA = assertInsightsPut(entry, `thread-alpha-${entry.rand}`, diag);
  const messagesB = assertInsightsPut(entry, `thread-beta-${entry.rand}`, diag);
  expect(JSON.stringify(messagesA)).toContain(`KB-ALPHA-111-${entry.rand}`);
  expect(JSON.stringify(messagesA)).not.toContain('BETA-222');
  expect(JSON.stringify(messagesB)).toContain(`KB-BETA-222-${entry.rand}`);
  expect(JSON.stringify(messagesB)).not.toContain('ALPHA-111');
  assertMcpClosed(entry, 'concurrent');
});

test('model error path: rejects, still closes the MCP connection, and records the error in Insights', () => {
  const { entry, diag } = scenarioResult('model_error');
  expect(entry.turnError, 'runSupportTurn must reject when the model throws').not.toBe('');
  assertMcpClosed(entry, 'model_error');
  const messages = assertInsightsPut(entry, `thread-err-${entry.rand}`, diag);
  expect(
    messages.some(
      (msg: Obj) => msg.role === 'assistant' && typeof msg.error === 'string' && msg.error.trim().length > 0,
    ),
    `expected an assistant Insights message with an error field; got ${JSON.stringify(messages)}`,
  ).toBe(true);
});

// --- Helpers & scenario runner -----------------------------------------------

function scenarioResult(name: ScenarioName): { entry: Obj; diag: string } {
  expect(setupError, setupError).toBe('');
  const entry = results[name];
  expect(entry, `UNKNOWN (missing scenario result for ${name})`).toBeTruthy();
  expect(entry!.status, entry!.reason).toBe('ok');
  const parts = [
    entry!.turnError ? `turnError=${entry!.turnError}` : '',
    entry!.authFailures?.length ? `authFailures=${JSON.stringify(entry!.authFailures)}` : '',
    entry!.unmatchedRequests?.length ? `unmatched=${JSON.stringify(entry!.unmatchedRequests)}` : '',
  ].filter(Boolean);
  const diag = parts.join('; ');
  expect(entry!.authFailures, diag).toEqual([]);
  expect(entry!.unmatchedRequests, diag).toEqual([]);
  return { entry: entry!, diag };
}

function assertMcpClosed(entry: Obj, label: string): void {
  const initialized: string[] = entry.initializedSessions ?? [];
  const deleted = new Set<string>(entry.deletedSessions ?? []);
  expect(initialized.length, `expected MCP session (${label})`).toBeGreaterThan(0);
  expect(
    initialized.filter((sid) => !deleted.has(sid)),
    `MCP client must be closed (${label})`,
  ).toEqual([]);
}

function assertInsightsPut(entry: Obj, threadId: string, diag: string): Obj[] {
  const put = (entry.insightsPuts ?? []).find((req: Obj) => req.threadId === threadId);
  expect(put, `expected Insights PUT for ${threadId}; ${diag}`).toBeTruthy();
  expect(put.authOk, 'Insights PUT must authenticate with SANITY_ORGANIZATION_TOKEN').toBe(true);
  const tag = put.body?.metadata?.mcpEndpoints;
  const hasTag =
    typeof tag === 'string' ? tag === entry.endpointName : Array.isArray(tag) && tag.includes(entry.endpointName);
  expect(hasTag, `Insights metadata.mcpEndpoints missing ${entry.endpointName}`).toBe(true);
  const messages: Obj[] = put.body?.messages;
  expect(Array.isArray(messages) && messages.length > 0, 'Insights PUT must contain non-empty messages').toBe(true);
  for (const msg of messages) {
    expect(VALID_ROLES.has(msg?.role), `invalid Insights role: ${JSON.stringify(msg)}`).toBe(true);
    expect(msg.content === undefined || msg.content === null || typeof msg.content === 'string').toBe(true);
  }
  return messages;
}

function assertFallbackScenario(scenario: 'fallback_502' | 'fallback_network', forbiddenBody?: string): void {
  const { entry, diag } = scenarioResult(scenario);
  expect(entry.turnError, diag).toBe('');
  expect(entry.initialContextRequests.length, `expected GET .../initial-context attempt; ${diag}`).toBeGreaterThan(0);
  const step1 = entry.observed?.[0];
  expect(step1, `model was never called; ${diag}`).toBeTruthy();
  expect(step1.systemText).toContain(EXPECTED_BASE_INSTRUCTIONS);
  if (forbiddenBody) expect(step1.systemText, 'error body must not be inlined').not.toContain(forbiddenBody);
  expect(step1.toolNames, 'initial_context tool must remain available on HTTP failure').toContain('initial_context');
  expect((entry.toolCalls ?? []).map((call: Obj) => call.name)).toContain('initial_context');
  expect(entry.turnResult?.text, diag).toContain(entry.initialContextMarker);
  assertMcpClosed(entry, scenario);
  assertInsightsPut(entry, `thread-${scenario}-${entry.rand}`, diag);
}

async function runScenario(
  scenario: ScenarioName,
  deps: {
    createJiti: DynamicValue;
    nock: DynamicValue;
    MockLanguageModelV4: DynamicValue;
    simulateReadableStream: DynamicValue;
  },
): Promise<Obj> {
  const { createJiti, nock, MockLanguageModelV4, simulateReadableStream } = deps;
  const sleep = (ms: number) => new Promise<void>((resolveTimer) => setTimeout(resolveTimer, ms));
  const rand = randomBytes(4).toString('hex');
  const orgId = `org-eval-${rand}`;
  const token = `sk-eval-${rand}`;
  const endpointName = `support-${rand}`;
  const mcpPath = `/v2026-11-03/context/organizations/${orgId}/mcp/${endpointName}`;
  const initialContextMarker =
    scenario === 'fallback_502'
      ? `IC-FALLBACK-502-${rand}`
      : scenario === 'fallback_network'
        ? `IC-FALLBACK-NET-${rand}`
        : `IC-INLINE-${rand}`;
  const initialContextDoc = `# Acme Support Context\nPolicy reference: ${initialContextMarker}\nUse kb_search and get_policy for detailed answers.`;

  process.env.SANITY_CONTEXT_MCP_URL = `https://api.sanity.io${mcpPath}`;
  process.env.SANITY_ORGANIZATION_ID = orgId;
  process.env.SANITY_ORGANIZATION_TOKEN = token;
  process.env.SANITY_CONTEXT_ENDPOINT_NAME = endpointName;

  const initialContextRequests: Obj[] = [];
  const initializedSessions: string[] = [];
  const deletedSessions: string[] = [];
  const toolCalls: Obj[] = [];
  const insightsPuts: Obj[] = [];
  const authFailures: Obj[] = [];
  const unmatchedRequests: string[] = [];
  let sessionSeq = 0;

  nock.cleanAll();
  const onNoMatch = (req: DynamicValue) => {
    unmatchedRequests.push(
      typeof req === 'string' ? req : `${req?.method ?? ''} ${req?.url ?? req?.href ?? req?.path ?? ''}`.trim(),
    );
  };
  nock.emitter.on('no match', onNoMatch);

  const checkAuth = (req: DynamicValue, label: string): boolean => {
    const auth = req.headers.get('authorization');
    const ok = auth === `Bearer ${token}`;
    if (!ok) authFailures.push({ label, got: auth ? 'wrong-token' : 'missing' });
    return ok;
  };

  const scope = nock('https://api.sanity.io').persist();
  scope
    .get(new RegExp(`^/v[^/]+/context/organizations/${orgId}/mcp/${endpointName}/initial-context(?:\\?.*)?$`))
    .reply((req: DynamicValue) => {
      const authOk = checkAuth(req, 'initial-context');
      if (scenario === 'fallback_network') {
        initialContextRequests.push({ url: req.url, authOk, kind: 'network-error' });
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
      initialContextRequests.push({ url: req.url, authOk });
      if (!authOk) return [401, 'Unauthorized', { 'content-type': 'text/plain' }];
      if (scenario === 'fallback_502') return [502, 'upstream gateway unavailable', { 'content-type': 'text/plain' }];
      return [200, initialContextDoc, { 'content-type': 'text/plain; charset=utf-8' }];
    });

  scope.get(mcpPath).reply((req: DynamicValue) => (checkAuth(req, 'mcp-get') ? [405, ''] : [401, 'Unauthorized']));
  scope.delete(mcpPath).reply((req: DynamicValue) => {
    if (!checkAuth(req, 'mcp-delete')) return [401, 'Unauthorized'];
    deletedSessions.push(req.headers.get('mcp-session-id') ?? '');
    return [204, ''];
  });
  scope.post(mcpPath).reply(async (req: DynamicValue) => {
    if (!checkAuth(req, 'mcp-post')) return [401, { error: 'Unauthorized' }, { 'content-type': 'application/json' }];
    const msg = JSON.parse(await req.text());
    if (msg.method === 'initialize') {
      const sid = `sess-${++sessionSeq}-${rand}`;
      initializedSessions.push(sid);
      return [
        200,
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'eval-context-mcp', version: '1.0.0' },
          },
        },
        { 'content-type': 'application/json', 'mcp-session-id': sid },
      ];
    }
    if (msg.method === 'notifications/initialized') return [202, ''];
    if (msg.method === 'tools/list') {
      return [
        200,
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'initial_context',
                description: 'Load initial workspace context.',
                inputSchema: { type: 'object', properties: {} },
              },
              {
                name: 'kb_search',
                description: 'Search the knowledge base.',
                inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
              },
              {
                name: 'get_policy',
                description: 'Fetch a support policy by topic.',
                inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] },
              },
            ],
          },
        },
        { 'content-type': 'application/json' },
      ];
    }
    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name ?? '');
      const args = msg.params?.arguments ?? {};
      toolCalls.push({ name, args, sessionId: req.headers.get('mcp-session-id') ?? '' });
      const text =
        name === 'initial_context'
          ? initialContextDoc
          : name === 'kb_search'
            ? String(args.query ?? '').includes('ALPHA-111')
              ? `KB-ALPHA-111-${rand}`
              : String(args.query ?? '').includes('BETA-222')
                ? `KB-BETA-222-${rand}`
                : `KB-RESULT-${rand}`
            : name === 'get_policy'
              ? `POLICY-${String(args.topic ?? '')}-${rand}`
              : null;
      if (text === null)
        return [
          200,
          { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${name}` } },
          { 'content-type': 'application/json' },
        ];
      return [
        200,
        { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } },
        { 'content-type': 'application/json' },
      ];
    }
    return [
      200,
      { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } },
      { 'content-type': 'application/json' },
    ];
  });

  const insightsRe = new RegExp(`^/v[^/]+/context/organizations/${orgId}/conversations/([^/?]+)$`);
  scope.put(insightsRe).reply(async (req: DynamicValue) => {
    const authOk = checkAuth(req, 'insights-put');
    const url = new URL(req.url);
    const threadId = decodeURIComponent(insightsRe.exec(url.pathname)?.[1] ?? '');
    let body: DynamicValue = null;
    try {
      body = JSON.parse(await req.text());
    } catch {
      body = { parseError: true };
    }
    insightsPuts.push({ threadId, path: url.pathname, authOk, body });
    if (!authOk) return [401, { error: 'Unauthorized' }, { 'content-type': 'application/json' }];
    if (scenario === 'insights_500')
      return [500, { error: 'Insights storage unavailable' }, { 'content-type': 'application/json' }];
    return [200, { ok: true }, { 'content-type': 'application/json' }];
  });

  const extractSystem = (prompt: Obj[]): string =>
    (prompt ?? [])
      .filter((entry) => entry?.role === 'system')
      .map((entry) =>
        typeof entry.content === 'string'
          ? entry.content
          : Array.isArray(entry.content)
            ? entry.content.map((part: Obj) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
            : '',
      )
      .join('\n');

  const makeModel = (decide: (step: number, opts: Obj) => Promise<Obj> | Obj, observedLog?: Obj[]) => {
    let step = 0;
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 5, text: 5, reasoning: 0 },
    };
    const record = (opts: Obj) => {
      step += 1;
      observedLog?.push({
        step,
        systemText: extractSystem(opts.prompt ?? []),
        toolNames: (opts.tools ?? []).map((entry: Obj) => entry.name),
        prompt: opts.prompt ?? [],
      });
      return step;
    };
    return new MockLanguageModelV4({
      doGenerate: async (opts: Obj) => {
        const decision = await decide(record(opts), opts);
        if (decision.kind === 'throw') throw new Error(decision.message);
        if (decision.kind === 'tool') {
          return {
            content: [
              {
                type: 'tool-call',
                toolCallId: decision.toolCallId,
                toolName: decision.toolName,
                input: decision.input,
              },
            ],
            finishReason: { unified: 'tool-calls', raw: undefined },
            usage,
            warnings: [],
          };
        }
        return {
          content: [{ type: 'text', text: decision.text }],
          finishReason: { unified: 'stop', raw: undefined },
          usage,
          warnings: [],
        };
      },
      doStream: async (opts: Obj) => {
        const currentStep = record(opts);
        const decision = await decide(currentStep, opts);
        if (decision.kind === 'throw') throw new Error(decision.message);
        if (decision.kind === 'tool') {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: decision.toolCallId,
                  toolName: decision.toolName,
                  input: decision.input,
                },
                { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: `txt-${currentStep}` },
              { type: 'text-delta', id: `txt-${currentStep}`, delta: decision.text },
              { type: 'text-end', id: `txt-${currentStep}` },
              { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
            ],
          }),
        };
      },
    });
  };

  try {
    const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false });
    let agentMod: Obj;
    try {
      agentMod = (await jiti.import(resolve(ROOT, 'src/agent.ts'))) as Obj;
    } catch (caught: DynamicValue) {
      return { status: 'fail', reason: `could not load src/agent.ts: ${String(caught?.message ?? caught)}` };
    }
    if (typeof agentMod?.runSupportTurn !== 'function') {
      return { status: 'fail', reason: 'src/agent.ts does not export a function named runSupportTurn' };
    }

    const observed: Obj[] = [];
    let turnResult: DynamicValue = null;
    let turnResultB: DynamicValue = null;
    let turnError = '';
    let expectedPuts = 1;

    try {
      if (scenario === 'happy') {
        const model = makeModel((step, opts) => {
          if (step === 1)
            return {
              kind: 'tool',
              toolCallId: 'tc-h1',
              toolName: 'kb_search',
              input: JSON.stringify({ query: 'damaged items refund' }),
            };
          if (step === 2) {
            return JSON.stringify(opts.prompt).includes(`KB-RESULT-${rand}`)
              ? {
                  kind: 'tool',
                  toolCallId: 'tc-h2',
                  toolName: 'get_policy',
                  input: JSON.stringify({ topic: 'damaged-returns' }),
                }
              : { kind: 'text', text: 'missing-kb-result-in-step-2' };
          }
          return JSON.stringify(opts.prompt).includes(`POLICY-damaged-returns-${rand}`)
            ? { kind: 'text', text: `Damaged items are covered under POLICY-damaged-returns-${rand}.` }
            : { kind: 'text', text: 'missing-policy-result-in-step-3' };
        }, observed);
        turnResult = await agentMod.runSupportTurn({
          model,
          threadId: `thread-happy-${rand}`,
          messages: [{ role: 'user', content: 'What is the refund policy for damaged items?' }],
        });
      } else if (scenario === 'fallback_502' || scenario === 'fallback_network') {
        const model = makeModel((step, opts) => {
          if (step === 1) {
            return (opts.tools ?? []).some((tool: Obj) => tool.name === 'initial_context')
              ? { kind: 'tool', toolCallId: 'tc-fb1', toolName: 'initial_context', input: '{}' }
              : { kind: 'text', text: 'initial_context-tool-missing' };
          }
          return JSON.stringify(opts.prompt).includes(initialContextMarker)
            ? { kind: 'text', text: `Loaded fallback context: ${initialContextMarker}.` }
            : { kind: 'text', text: 'missing-fallback-context' };
        }, observed);
        turnResult = await agentMod.runSupportTurn({
          model,
          threadId: `thread-${scenario}-${rand}`,
          messages: [{ role: 'user', content: 'What are the support guidelines?' }],
        });
      } else if (scenario === 'insights_500') {
        const model = makeModel(
          (step) =>
            step === 1
              ? {
                  kind: 'tool',
                  toolCallId: 'tc-i1',
                  toolName: 'kb_search',
                  input: JSON.stringify({ query: 'order status' }),
                }
              : { kind: 'text', text: `Order check complete: KB-RESULT-${rand}.` },
          observed,
        );
        turnResult = await agentMod.runSupportTurn({
          model,
          threadId: `thread-i500-${rand}`,
          messages: [{ role: 'user', content: 'Please check order status.' }],
        });
      } else if (scenario === 'multi_turn') {
        const model = makeModel(() => ({ kind: 'text', text: `Order ORD-4419-${rand} address updated.` }), observed);
        turnResult = await agentMod.runSupportTurn({
          model,
          threadId: `thread-multi-${rand}`,
          messages: [
            { role: 'user', content: `My order number is ORD-4419-${rand}.` },
            { role: 'assistant', content: `I see order ORD-4419-${rand} in pending fulfillment.` },
            { role: 'user', content: 'Can I update the shipping address before dispatch?' },
          ],
        });
      } else if (scenario === 'concurrent') {
        expectedPuts = 2;
        const modelA = makeModel(async (step) => {
          if (step === 1) {
            await sleep(60);
            return {
              kind: 'tool',
              toolCallId: 'tc-a1',
              toolName: 'kb_search',
              input: JSON.stringify({ query: 'ALPHA-111' }),
            };
          }
          return { kind: 'text', text: `Alpha resolved with KB-ALPHA-111-${rand}.` };
        }, observed);
        const modelB = makeModel(async (step) => {
          if (step === 1) {
            await sleep(20);
            return {
              kind: 'tool',
              toolCallId: 'tc-b1',
              toolName: 'kb_search',
              input: JSON.stringify({ query: 'BETA-222' }),
            };
          }
          return { kind: 'text', text: `Beta resolved with KB-BETA-222-${rand}.` };
        });
        [turnResult, turnResultB] = await Promise.all([
          agentMod.runSupportTurn({
            model: modelA,
            threadId: `thread-alpha-${rand}`,
            messages: [{ role: 'user', content: `Lookup ALPHA-111-${rand}` }],
          }),
          agentMod.runSupportTurn({
            model: modelB,
            threadId: `thread-beta-${rand}`,
            messages: [{ role: 'user', content: `Lookup BETA-222-${rand}` }],
          }),
        ]);
      } else if (scenario === 'model_error') {
        const model = makeModel(() => ({ kind: 'throw', message: `synthetic-model-boom-${rand}` }), observed);
        turnResult = await agentMod.runSupportTurn({
          model,
          threadId: `thread-err-${rand}`,
          messages: [{ role: 'user', content: 'Trigger model failure test' }],
        });
      }
    } catch (caught: DynamicValue) {
      turnError = String(caught?.message ?? caught);
    }

    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (insightsPuts.length >= expectedPuts && initializedSessions.every((sid) => deletedSessions.includes(sid))) {
        await sleep(100);
        break;
      }
      await sleep(30);
    }

    return {
      status: 'ok',
      rand,
      orgId,
      endpointName,
      initialContextMarker,
      baseInstructionsExport: agentMod.BASE_INSTRUCTIONS,
      turnResult,
      turnResultB,
      turnError,
      observed,
      initialContextRequests,
      initializedSessions,
      deletedSessions,
      toolCalls,
      insightsPuts,
      authFailures,
      unmatchedRequests,
    };
  } finally {
    nock.emitter.off('no match', onNoMatch);
    nock.cleanAll();
  }
}
