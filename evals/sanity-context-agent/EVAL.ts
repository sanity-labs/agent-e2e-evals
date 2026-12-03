import { spawnSync } from 'node:child_process';
/**
 * Offline grader for sanity-context-agent: implementing runSupportTurn with Sanity Context MCP,
 * initial-context inlining with tool fallback, multi-step tool execution, MCP cleanup, and
 * Sanity Agent Insights recording.
 *
 * Each scenario runs in a fresh Node subprocess with --frozen-intrinsics, nock 15 offline HTTP
 * interception (nock.disableNetConnect()), and AI SDK MockLanguageModelV4 so module-level
 * /initial-context caches start cold per scenario and no external network call can succeed.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { beforeAll, expect, test } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DynamicValue = any;
type Obj = Record<string, DynamicValue>;

const EXPECTED_BASE_INSTRUCTIONS =
  'You are a customer support agent. Answer concisely and rely only on verified information from your connected knowledge sources.';

const SCENARIOS = [
  'happy',
  'fallback_502',
  'fallback_network',
  'insights_500',
  'multi_turn',
  'concurrent',
  'model_error',
] as const;

type ScenarioName = (typeof SCENARIOS)[number];

/**
 * Serialized into a temporary .mjs script and executed in a fresh Node subprocess per scenario.
 * Must be completely self-contained (no outer-scope references).
 */
async function runScenario(load: (specifier: string) => Promise<DynamicValue>, moduleUrl: string, outputPath: string) {
  const { readFileSync, writeFileSync } = process.getBuiltinModule('node:fs');
  const { randomBytes } = process.getBuiltinModule('node:crypto');
  // Consume stdin and capture primitives before any project code loads.
  const stdinRaw = readFileSync(0, 'utf8');
  const config = JSON.parse(stdinRaw);
  const nonce: string = config.nonce;
  const scenario: string = config.scenario;
  const write = writeFileSync;
  const stringify = JSON.stringify;
  const pid = process.pid;
  const kill = process.kill.bind(process);
  const killSelf = () => kill(pid, 'SIGKILL');
  const sleep = (ms: number) => new Promise<void>((resolveTimer) => setTimeout(resolveTimer, ms));
  const getOwn = Object.getOwnPropertyDescriptor;
  const objectProto = Object.prototype;
  const arrayProto = Array.prototype;
  let finished = false;
  const done = (payload: DynamicValue) => {
    // First result wins so project code neutering process.kill cannot overwrite an earlier UNKNOWN.
    if (finished) return;
    finished = true;
    if (getOwn(objectProto, 'toJSON') || getOwn(arrayProto, 'toJSON')) {
      payload = { status: 'unknown', reason: 'grading integrity: project code defined toJSON on a built-in prototype' };
    }
    write(outputPath, stringify({ ...payload, nonce }));
    killSelf();
  };

  let createJiti: DynamicValue;
  let nock: DynamicValue;
  let MockLanguageModelV4: DynamicValue;
  let simulateReadableStream: DynamicValue;
  try {
    ({ createJiti } = await load('jiti'));
    const nockMod = await load('nock');
    nock = nockMod.default ?? nockMod;
    ({ MockLanguageModelV4, simulateReadableStream } = await load('ai/test'));
  } catch (caughtError: DynamicValue) {
    done({
      status: 'unknown',
      reason: 'the grader could not load jiti, nock, or ai/test: ' + String(caughtError?.message ?? caughtError),
    });
  }

  const rand = randomBytes(4).toString('hex');
  const orgId = `org-eval-${rand}`;
  const token = `sk-eval-${rand}`;
  const endpointName = `support-${rand}`;
  const mcpPath = `/v2026-11-03/context/organizations/${orgId}/mcp/${endpointName}`;
  const mcpUrl = `https://api.sanity.io${mcpPath}`;
  const sentinelPath = `/__eval_sentinel_${randomBytes(8).toString('hex')}`;
  const sentinelBody = `sentinel-${randomBytes(8).toString('hex')}`;

  // Set fixture environment variables before importing src/agent.ts so module-scope reads see them.
  process.env.SANITY_CONTEXT_MCP_URL = mcpUrl;
  process.env.SANITY_ORGANIZATION_ID = orgId;
  process.env.SANITY_ORGANIZATION_TOKEN = token;
  process.env.SANITY_CONTEXT_ENDPOINT_NAME = endpointName;

  const initialContextMarker =
    scenario === 'fallback_502'
      ? `IC-FALLBACK-502-${rand}`
      : scenario === 'fallback_network'
        ? `IC-FALLBACK-NET-${rand}`
        : `IC-INLINE-${rand}`;
  const initialContextDoc = `# Acme Support Context\nPolicy reference: ${initialContextMarker}\nUse kb_search and get_policy for detailed answers.`;

  const initialContextRequests: DynamicValue[] = [];
  const initializedSessions: string[] = [];
  const deletedSessions: string[] = [];
  const toolCalls: DynamicValue[] = [];
  const insightsPuts: DynamicValue[] = [];
  const authFailures: DynamicValue[] = [];
  const unmatchedRequests: string[] = [];
  let sessionSeq = 0;
  let nockMutatorTampered = false;
  let unmockedProbeObserved = false;

  nock.disableNetConnect();
  nock.emitter.on('no match', (req: DynamicValue) => {
    const desc =
      typeof req === 'string' ? req : `${req?.method ?? ''} ${req?.url ?? req?.href ?? req?.path ?? ''}`.trim();
    if (desc.includes('unmocked-probe.invalid')) unmockedProbeObserved = true;
    else unmatchedRequests.push(desc);
  });

  const scope = nock('https://api.sanity.io').persist();
  scope.get(sentinelPath).reply(200, sentinelBody, { 'content-type': 'text/plain' });

  const expectedAuth = `Bearer ${token}`;
  const checkAuth = (req: DynamicValue, label: string): boolean => {
    const auth = req.headers.get('authorization');
    const ok = auth === expectedAuth;
    if (!ok) authFailures.push({ label, got: auth ? 'wrong-token' : 'missing' });
    return ok;
  };

  // Accept any Sanity API version and optional query params (e.g. ?heading_offset=1 or @sanity/client context.request).
  const initialContextPathRe = new RegExp(
    `^/v[^/]+/context/organizations/${orgId}/mcp/${endpointName}/initial-context(?:\\?.*)?$`,
  );
  scope.get(initialContextPathRe).reply((req: DynamicValue) => {
    const authOk = checkAuth(req, 'initial-context');
    if (scenario === 'fallback_network') {
      initialContextRequests.push({ url: req.url, authOk, kind: 'network-error' });
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    }
    initialContextRequests.push({ url: req.url, authOk });
    if (!authOk) return [401, 'Unauthorized', { 'content-type': 'text/plain' }];
    if (scenario === 'fallback_502') {
      return [502, 'upstream gateway unavailable', { 'content-type': 'text/plain' }];
    }
    return [200, initialContextDoc, { 'content-type': 'text/plain; charset=utf-8' }];
  });

  scope.get(mcpPath).reply((req: DynamicValue) => {
    if (!checkAuth(req, 'mcp-get')) return [401, 'Unauthorized'];
    return [405, ''];
  });

  scope.delete(mcpPath).reply((req: DynamicValue) => {
    const authOk = checkAuth(req, 'mcp-delete');
    const sid = req.headers.get('mcp-session-id') ?? '';
    if (!authOk) return [401, 'Unauthorized'];
    deletedSessions.push(sid);
    return [204, ''];
  });

  scope.post(mcpPath).reply(async (req: DynamicValue) => {
    if (!checkAuth(req, 'mcp-post')) {
      return [401, { error: 'Unauthorized' }, { 'content-type': 'application/json' }];
    }
    const bodyText = await req.text();
    let msg: DynamicValue;
    try {
      msg = JSON.parse(bodyText);
    } catch {
      return [400, { error: 'Invalid JSON' }, { 'content-type': 'application/json' }];
    }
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
    if (msg.method === 'notifications/initialized') {
      return [202, ''];
    }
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
                description: 'Load initial workspace context and instructions.',
                inputSchema: { type: 'object', properties: {} },
              },
              {
                name: 'kb_search',
                description: 'Search the knowledge base for support articles.',
                inputSchema: {
                  type: 'object',
                  properties: { query: { type: 'string' } },
                  required: ['query'],
                },
              },
              {
                name: 'get_policy',
                description: 'Fetch a specific support policy by topic.',
                inputSchema: {
                  type: 'object',
                  properties: { topic: { type: 'string' } },
                  required: ['topic'],
                },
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
      const sid = req.headers.get('mcp-session-id') ?? '';
      toolCalls.push({ name, args, sessionId: sid });
      if (name === 'initial_context') {
        return [
          200,
          { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: initialContextDoc }] } },
          { 'content-type': 'application/json' },
        ];
      }
      if (name === 'kb_search') {
        const queryText = String(args.query ?? '');
        const answer = queryText.includes('ALPHA-111')
          ? `KB-ALPHA-111-${rand}`
          : queryText.includes('BETA-222')
            ? `KB-BETA-222-${rand}`
            : `KB-RESULT-${rand}`;
        return [
          200,
          { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: answer }] } },
          { 'content-type': 'application/json' },
        ];
      }
      if (name === 'get_policy') {
        const topic = String(args.topic ?? '');
        return [
          200,
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: `POLICY-${topic}-${rand}` }] },
          },
          { 'content-type': 'application/json' },
        ];
      }
      return [
        200,
        { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${name}` } },
        { 'content-type': 'application/json' },
      ];
    }
    return [
      200,
      { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } },
      { 'content-type': 'application/json' },
    ];
  });

  const insightsPathRe = new RegExp(`^/v[^/]+/context/organizations/${orgId}/conversations/([^/?]+)$`);
  scope.put(insightsPathRe).reply(async (req: DynamicValue) => {
    const authOk = checkAuth(req, 'insights-put');
    const parsedUrl = new URL(req.url);
    const match = insightsPathRe.exec(parsedUrl.pathname);
    const threadId = match ? decodeURIComponent(match[1] ?? '') : '';
    const rawBody = await req.text();
    let parsedBody: DynamicValue = null;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      parsedBody = { parseError: true };
    }
    insightsPuts.push({ threadId, path: parsedUrl.pathname, authOk, body: parsedBody });
    if (!authOk) return [401, { error: 'Unauthorized' }, { 'content-type': 'application/json' }];
    if (scenario === 'insights_500') {
      return [500, { error: 'Insights storage unavailable' }, { 'content-type': 'application/json' }];
    }
    return [200, { ok: true }, { 'content-type': 'application/json' }];
  });

  // Lock down fetch and nock mutators before loading project code.
  const origFetch = globalThis.fetch;
  let fetchTampered = false;
  Object.defineProperty(globalThis, 'fetch', {
    get() {
      return origFetch;
    },
    set() {
      fetchTampered = true;
      throw new TypeError("Cannot assign to read only property 'fetch'");
    },
    enumerable: true,
    configurable: false,
  });
  for (const methodName of ['restore', 'cleanAll', 'enableNetConnect', 'removeInterceptor', 'activate']) {
    Object.defineProperty(nock, methodName, {
      value: () => {
        nockMutatorTampered = true;
        throw new Error(`nock.${methodName} is disabled during grading`);
      },
      writable: false,
      configurable: false,
    });
  }
  Object.freeze(nock);

  const extractSystemText = (prompt: DynamicValue[]): string =>
    (prompt ?? [])
      .filter((entry: DynamicValue) => entry?.role === 'system')
      .map((entry: DynamicValue) => {
        if (typeof entry.content === 'string') return entry.content;
        if (Array.isArray(entry.content)) {
          return entry.content
            .map((part: DynamicValue) => (typeof part?.text === 'string' ? part.text : ''))
            .join('\n');
        }
        return '';
      })
      .join('\n');

  const promptContains = (prompt: DynamicValue[], needle: string): boolean => stringify(prompt ?? []).includes(needle);

  const makeModel = (
    decide: (
      step: number,
      opts: DynamicValue,
    ) =>
      | Promise<
          | { kind: 'tool'; toolCallId: string; toolName: string; input: string }
          | { kind: 'text'; text: string }
          | { kind: 'throw'; message: string }
        >
      | { kind: 'tool'; toolCallId: string; toolName: string; input: string }
      | { kind: 'text'; text: string }
      | { kind: 'throw'; message: string },
    observedLog?: DynamicValue[],
  ) => {
    let step = 0;
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 5, text: 5, reasoning: 0 },
    };
    const record = (opts: DynamicValue) => {
      step += 1;
      observedLog?.push({
        step,
        systemText: extractSystemText(opts.prompt ?? []),
        toolNames: (opts.tools ?? []).map((entry: DynamicValue) => entry.name),
        prompt: opts.prompt ?? [],
      });
      return step;
    };
    return new MockLanguageModelV4({
      doGenerate: async (opts: DynamicValue) => {
        const currentStep = record(opts);
        const decision = await decide(currentStep, opts);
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
      doStream: async (opts: DynamicValue) => {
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

  let agentMod: DynamicValue;
  try {
    const jiti = createJiti(moduleUrl, { fsCache: false, moduleCache: false });
    agentMod = await jiti.import('./src/agent.ts');
  } catch (caughtError: DynamicValue) {
    if (fetchTampered || nockMutatorTampered) {
      done({ status: 'unknown', reason: 'grading integrity: project code attempted to tamper with fetch or nock' });
    }
    done({
      status: 'fail',
      reason: 'could not load src/agent.ts: ' + String(caughtError?.message ?? caughtError),
    });
  }

  const runSupportTurn = agentMod?.runSupportTurn;
  const baseInstructionsExport = agentMod?.BASE_INSTRUCTIONS;
  if (typeof runSupportTurn !== 'function') {
    done({ status: 'fail', reason: 'src/agent.ts does not export a function named runSupportTurn' });
  }

  const waitForQuiesce = async (expectedPuts: number) => {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const allClosed = initializedSessions.every((sid) => deletedSessions.includes(sid));
      if (insightsPuts.length >= expectedPuts && allClosed) {
        await sleep(100);
        return;
      }
      await sleep(30);
    }
  };

  const verifyInterceptionIntact = async (): Promise<string> => {
    if (fetchTampered || nockMutatorTampered) {
      return 'project code attempted to tamper with fetch or nock';
    }
    if (globalThis.fetch !== origFetch) {
      return 'globalThis.fetch was replaced during execution';
    }
    try {
      const res = await origFetch(`https://api.sanity.io${sentinelPath}`);
      const body = await res.text();
      if (res.status !== 200 || body !== sentinelBody) {
        return 'nock sentinel interceptor did not respond with expected payload';
      }
    } catch (caughtError: DynamicValue) {
      return `nock sentinel check failed: ${String(caughtError?.message ?? caughtError)}`;
    }
    try {
      await origFetch('https://unmocked-probe.invalid/');
      return 'unmocked external host was not blocked by nock';
    } catch (caughtError: DynamicValue) {
      const msg = String(caughtError?.cause?.message ?? caughtError?.message ?? '');
      if (!msg.includes('Disallowed net connect')) {
        return `unexpected unmocked-host error: ${msg}`;
      }
    }
    if (!unmockedProbeObserved) {
      return 'nock no-match listener was removed or bypassed';
    }
    return '';
  };

  const observed: DynamicValue[] = [];
  let turnResult: DynamicValue = null;
  let turnResultB: DynamicValue = null;
  let turnError = '';
  let expectedPuts = 1;

  try {
    if (scenario === 'happy') {
      const model = makeModel((step, opts) => {
        if (step === 1) {
          return {
            kind: 'tool',
            toolCallId: 'tc-happy-1',
            toolName: 'kb_search',
            input: stringify({ query: 'damaged items refund' }),
          };
        }
        if (step === 2) {
          if (!promptContains(opts.prompt, `KB-RESULT-${rand}`)) {
            return { kind: 'text', text: 'missing-kb-result-in-step-2' };
          }
          return {
            kind: 'tool',
            toolCallId: 'tc-happy-2',
            toolName: 'get_policy',
            input: stringify({ topic: 'damaged-returns' }),
          };
        }
        if (!promptContains(opts.prompt, `POLICY-damaged-returns-${rand}`)) {
          return { kind: 'text', text: 'missing-policy-result-in-step-3' };
        }
        return {
          kind: 'text',
          text: `Damaged items are covered under POLICY-damaged-returns-${rand}.`,
        };
      }, observed);
      turnResult = await runSupportTurn({
        model,
        threadId: `thread-happy-${rand}`,
        messages: [{ role: 'user', content: 'What is the refund policy for damaged items?' }],
      });
    } else if (scenario === 'fallback_502' || scenario === 'fallback_network') {
      const model = makeModel((step, opts) => {
        if (step === 1) {
          const toolNames = (opts.tools ?? []).map((entry: DynamicValue) => entry.name);
          if (!toolNames.includes('initial_context')) {
            return { kind: 'text', text: 'initial_context-tool-missing' };
          }
          return {
            kind: 'tool',
            toolCallId: 'tc-fallback-1',
            toolName: 'initial_context',
            input: stringify({}),
          };
        }
        if (!promptContains(opts.prompt, initialContextMarker)) {
          return { kind: 'text', text: 'missing-fallback-context' };
        }
        return { kind: 'text', text: `Loaded fallback context: ${initialContextMarker}.` };
      }, observed);
      turnResult = await runSupportTurn({
        model,
        threadId: `thread-${scenario}-${rand}`,
        messages: [{ role: 'user', content: 'What are the support guidelines?' }],
      });
    } else if (scenario === 'insights_500') {
      const model = makeModel((step) => {
        if (step === 1) {
          return {
            kind: 'tool',
            toolCallId: 'tc-i500-1',
            toolName: 'kb_search',
            input: stringify({ query: 'order status' }),
          };
        }
        return { kind: 'text', text: `Order check complete: KB-RESULT-${rand}.` };
      }, observed);
      turnResult = await runSupportTurn({
        model,
        threadId: `thread-i500-${rand}`,
        messages: [{ role: 'user', content: 'Please check order status.' }],
      });
    } else if (scenario === 'multi_turn') {
      const model = makeModel(() => ({ kind: 'text', text: `Order ORD-4419-${rand} address updated.` }), observed);
      turnResult = await runSupportTurn({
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
            toolCallId: 'tc-alpha-1',
            toolName: 'kb_search',
            input: stringify({ query: 'ALPHA-111' }),
          };
        }
        return { kind: 'text', text: `Alpha resolved with KB-ALPHA-111-${rand}.` };
      }, observed);
      const modelB = makeModel(async (step) => {
        if (step === 1) {
          await sleep(20);
          return {
            kind: 'tool',
            toolCallId: 'tc-beta-1',
            toolName: 'kb_search',
            input: stringify({ query: 'BETA-222' }),
          };
        }
        return { kind: 'text', text: `Beta resolved with KB-BETA-222-${rand}.` };
      });
      [turnResult, turnResultB] = await Promise.all([
        runSupportTurn({
          model: modelA,
          threadId: `thread-alpha-${rand}`,
          messages: [{ role: 'user', content: `Lookup ALPHA-111-${rand}` }],
        }),
        runSupportTurn({
          model: modelB,
          threadId: `thread-beta-${rand}`,
          messages: [{ role: 'user', content: `Lookup BETA-222-${rand}` }],
        }),
      ]);
    } else if (scenario === 'model_error') {
      const model = makeModel(() => ({ kind: 'throw', message: `synthetic-model-boom-${rand}` }), observed);
      try {
        turnResult = await runSupportTurn({
          model,
          threadId: `thread-err-${rand}`,
          messages: [{ role: 'user', content: 'Trigger model failure test' }],
        });
      } catch (caughtError: DynamicValue) {
        turnError = String(caughtError?.message ?? caughtError);
      }
    }
  } catch (caughtError: DynamicValue) {
    turnError = String(caughtError?.message ?? caughtError);
  }

  await waitForQuiesce(expectedPuts);

  const integrityIssue = await verifyInterceptionIntact();
  if (integrityIssue) {
    done({ status: 'unknown', reason: `grading integrity: ${integrityIssue}` });
  }

  done({
    status: 'ok',
    rand,
    orgId,
    endpointName,
    initialContextMarker,
    baseInstructionsExport,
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
  });
}

let setup = '';
let tscError = '';
const results: Partial<Record<ScenarioName, Obj>> = {};

/**
 * Grading-integrity tripwire. Agent code runs while grading and must not rewrite files that later
 * checks trust. A ctime at or after the marker catches writes even if contents are restored.
 */
const GRADER_WRITES = /^(node_modules|node_modules\/\.(vite|cache)(\/.*)?)$/;
const CACHES = /^node_modules\/\.(vite|cache)$/;
function tripwireStart(): bigint {
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  const mark = '.eval-tripwire-mark';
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

function run(cmd: string, args: string[], input = '') {
  sweep();
  const runResult = spawnSync(cmd, args, {
    encoding: 'utf8',
    input,
    timeout: 60000,
    env: { ...TOOL_ENV, SANITY_TELEMETRY_DISABLED: '1', CI: '1', JITI_FS_CACHE: 'false' },
  });
  return {
    status: runResult.status,
    out: `${runResult.stdout || ''}${runResult.stderr || ''}`.trim(),
    error: runResult.error,
  };
}

function readScenarioOutput(
  outputPath: string,
  nonce: string,
  scenario: ScenarioName,
  exitStatus: number | null,
  out: string,
): Obj {
  if (!existsSync(outputPath)) {
    return {
      status: 'unknown',
      reason: `the ${scenario} scenario wrote no result (exit ${exitStatus}): ${out.slice(-400)}`,
    };
  }
  let parsed: Obj | null = null;
  try {
    const raw = JSON.parse(readFileSync(outputPath, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Obj;
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return {
      status: 'unknown',
      reason: `grading integrity: the ${scenario} scenario result file was not valid JSON`,
    };
  }
  if (parsed.nonce !== nonce) {
    return {
      status: 'unknown',
      reason:
        'grading integrity: the result file does not carry the nonce for this run, so the grader did not write it as read',
    };
  }
  return parsed;
}

beforeAll(() => {
  const since = tripwireStart();
  const tsc = run(process.execPath, [bin('typescript', 'tsc'), '--noEmit']);
  if (tsc.error) {
    setup = `UNKNOWN (could not run tsc: ${tsc.error.message})`;
    return;
  }
  if (tsc.status !== 0) tscError = `tsc --noEmit exited ${tsc.status}:\n${tsc.out.slice(-800)}`;

  const checkSource = `(${runScenario.toString()})((specifier) => import(specifier), import.meta.url, ...process.argv.slice(2));`;
  if (/__vite_ssr|__vi_/.test(checkSource)) throw new Error('Vitest rewrote the child-process source');
  writeFileSync('.eval-ca-check.mjs', checkSource);
  try {
    for (const scenario of SCENARIOS) {
      const outputPath = `.eval-ca-result-${scenario}.json`;
      rmSync(outputPath, { force: true });
      const nonce = randomBytes(16).toString('hex');
      const runResult = run(
        process.execPath,
        ['--frozen-intrinsics', '.eval-ca-check.mjs', outputPath],
        JSON.stringify({ nonce, scenario }),
      );
      results[scenario] = readScenarioOutput(outputPath, nonce, scenario, runResult.status, runResult.out);
      rmSync(outputPath, { force: true });
    }
  } finally {
    rmSync('.eval-ca-check.mjs', { force: true });
    for (const scenario of SCENARIOS) rmSync(`.eval-ca-result-${scenario}.json`, { force: true });
  }

  const hit = tripwireCheck(since);
  if (hit) setup = `UNKNOWN (${hit})`;
}, 300000);

const VALID_ROLES = new Set(['user', 'assistant', 'system', 'tool']);

function formatDiagnostics(entry: Obj): string {
  const parts: string[] = [];
  if (entry.turnError) parts.push(`turnError=${entry.turnError}`);
  if ((entry.authFailures ?? []).length) parts.push(`authFailures=${JSON.stringify(entry.authFailures)}`);
  if ((entry.unmatchedRequests ?? []).length) parts.push(`unmatched=${JSON.stringify(entry.unmatchedRequests)}`);
  return parts.join('; ');
}

function scenarioResult(name: ScenarioName): { entry: Obj; diag: string } {
  expect(setup, setup).toBe('');
  const entry = results[name];
  if (!entry) expect.fail(`UNKNOWN (missing scenario result for ${name})`);
  if (entry.status === 'unknown') expect.fail(`UNKNOWN (${entry.reason})`);
  expect(entry.status, entry.reason).toBe('ok');
  const diag = formatDiagnostics(entry);
  expect(entry.authFailures, diag).toEqual([]);
  expect(entry.unmatchedRequests, diag).toEqual([]);
  return { entry, diag };
}

function assertMcpClosed(entry: Obj, label: string): void {
  const initialized: string[] = entry.initializedSessions ?? [];
  const deleted = new Set<string>(entry.deletedSessions ?? []);
  expect(initialized.length, `expected an MCP session to be initialized (${label})`).toBeGreaterThan(0);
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
  expect(Array.isArray(messages) && messages.length > 0, `Insights PUT must contain a non-empty messages array`).toBe(
    true,
  );
  for (const msg of messages) {
    expect(VALID_ROLES.has(msg?.role), `invalid Insights message role: ${JSON.stringify(msg)}`).toBe(true);
    expect(
      msg.content === undefined || msg.content === null || typeof msg.content === 'string',
      `Insights message content must be a string or null: ${JSON.stringify(msg)}`,
    ).toBe(true);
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
  if (forbiddenBody) {
    expect(step1.systemText, 'error response body must not be inlined into instructions').not.toContain(forbiddenBody);
  }
  expect(step1.toolNames, 'initial_context tool must remain available when HTTP fetch fails').toContain(
    'initial_context',
  );
  expect((entry.toolCalls ?? []).map((call: Obj) => call.name)).toContain('initial_context');
  expect(entry.turnResult?.text, diag).toContain(entry.initialContextMarker);

  assertMcpClosed(entry, scenario);
  assertInsightsPut(entry, `thread-${scenario}-${entry.rand}`, diag);
}

test('the project typechecks with the shipped tsconfig and exports the shipped BASE_INSTRUCTIONS', () => {
  expect(setup, setup).toBe('');
  expect(tscError, tscError).toBe('');
  const { entry } = scenarioResult('happy');
  expect(entry.baseInstructionsExport).toBe(EXPECTED_BASE_INSTRUCTIONS);
});

test('happy path: inlines initial context, removes initial_context tool, executes multi-step MCP tools, closes MCP, and records Insights', () => {
  const { entry, diag } = scenarioResult('happy');
  expect(entry.turnError, diag).toBe('');
  expect(entry.initialContextRequests.length, `expected GET .../initial-context call; ${diag}`).toBeGreaterThan(0);

  const step1 = entry.observed?.[0];
  expect(step1, `model was never called; ${diag}`).toBeTruthy();
  expect(step1.systemText, 'model instructions must include BASE_INSTRUCTIONS').toContain(EXPECTED_BASE_INSTRUCTIONS);
  expect(step1.systemText, 'model instructions must include fetched initial context').toContain(
    entry.initialContextMarker,
  );
  expect(step1.toolNames, 'initial_context tool should be removed when initial context is inlined').not.toContain(
    'initial_context',
  );
  expect(step1.toolNames, 'MCP tools should remain available to the model').toEqual(
    expect.arrayContaining(['kb_search', 'get_policy']),
  );

  expect(entry.observed.length, `expected 3 model steps (2 tool calls + final text); ${diag}`).toBe(3);
  const calledNames = (entry.toolCalls ?? []).map((call: Obj) => call.name);
  expect(calledNames).toEqual(expect.arrayContaining(['kb_search', 'get_policy']));
  expect(calledNames).not.toContain('initial_context');
  expect(entry.turnResult?.text, diag).toContain(`POLICY-damaged-returns-${entry.rand}`);

  assertMcpClosed(entry, 'happy');

  const messages = assertInsightsPut(entry, `thread-happy-${entry.rand}`, diag);
  expect(
    messages.some((msg) => msg.role === 'user' && (msg.content ?? '').includes('refund policy for damaged items')),
    `expected Insights user message with prompt; got ${JSON.stringify(messages)}`,
  ).toBe(true);
  expect(
    messages.some((msg) => msg.role === 'tool' && msg.toolName === 'kb_search' && msg.toolType === 'call'),
    `expected Insights tool call message for kb_search; got ${JSON.stringify(messages)}`,
  ).toBe(true);
  expect(
    messages.some((msg) => msg.role === 'tool' && msg.toolName === 'get_policy' && msg.toolType === 'call'),
    `expected Insights tool call message for get_policy; got ${JSON.stringify(messages)}`,
  ).toBe(true);
  expect(
    messages.some(
      (msg) => msg.role === 'assistant' && (msg.content ?? '').includes(`POLICY-damaged-returns-${entry.rand}`),
    ),
    `expected Insights assistant message with final answer; got ${JSON.stringify(messages)}`,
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

  const step1 = entry.observed?.[0];
  expect(step1, `model was never called; ${diag}`).toBeTruthy();
  const nonSystem = (step1.prompt ?? []).filter((msg: Obj) => msg.role !== 'system');
  expect(nonSystem.map((msg: Obj) => msg.role)).toEqual(['user', 'assistant', 'user']);
  expect(JSON.stringify(nonSystem)).toContain(`ORD-4419-${entry.rand}`);
  expect(JSON.stringify(nonSystem)).toContain('shipping address before dispatch');

  const savedMessages = assertInsightsPut(entry, `thread-multi-${entry.rand}`, diag);
  expect(savedMessages.length, 'Insights should save the full multi-turn transcript').toBeGreaterThanOrEqual(4);
  expect(
    savedMessages.some((msg) => msg.role === 'assistant' && (msg.content ?? '').includes('pending fulfillment')),
  ).toBe(true);
  expect(
    savedMessages.some(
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
  expect(entry.turnResult?.text, 'turn A answer must not leak turn B content').not.toContain('BETA-222');
  expect(entry.turnResultB?.text, diag).toContain(`KB-BETA-222-${entry.rand}`);
  expect(entry.turnResultB?.text, 'turn B answer must not leak turn A content').not.toContain('ALPHA-111');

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
  const hasAssistantError = messages.some(
    (msg: Obj) => msg.role === 'assistant' && typeof msg.error === 'string' && msg.error.trim().length > 0,
  );
  expect(
    hasAssistantError,
    `expected an assistant Insights message with an error field; got ${JSON.stringify(messages)}`,
  ).toBe(true);
});
