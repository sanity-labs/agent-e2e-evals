import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export type SanityDoc = Record<string, unknown> & { _id: string; _type?: string };

export interface GroqModule<TTree = unknown> {
  parse: (query: string, options?: { params?: Record<string, unknown> }) => TTree;
  evaluate: (
    tree: TTree,
    options: { dataset: unknown[]; params?: Record<string, unknown>; timestamp?: Date },
  ) => PromiseLike<{ get: () => Promise<unknown> }> | { get: () => Promise<unknown> };
}

export interface RequestLogEntry {
  method: string;
  pathname: string;
  hostKind: 'api' | 'cdn';
  apiVersion?: string;
  perspective?: string;
  tag?: string;
  hasAuth: boolean;
  authMatched: boolean;
  query?: string;
  params?: Record<string, unknown>;
  status: number;
}

export interface StandInRouteResponse {
  status: number;
  headers?: Record<string, string>;
  json?: unknown;
  body?: string;
  sse?: boolean;
}

export interface StandInOptions<TTree = unknown> {
  dataset: string;
  documents: SanityDoc[];
  groq: GroqModule<TTree>;
  readToken?: string;
  buildSourceMap?: (result: unknown, resolvedDocs: SanityDoc[]) => Record<string, unknown>;
  /** Optional per-eval route overrides (/users/me, /projects/:id, /acl, /mutate, /actions). Return undefined to fall through. */
  routes?: (ctx: {
    method: string;
    url: URL;
    headers: IncomingMessage['headers'];
    body: string;
    documents: SanityDoc[];
    setDocuments: (docs: SanityDoc[]) => void;
  }) => Promise<StandInRouteResponse | undefined> | StandInRouteResponse | undefined;
}

export interface SanityStandIn {
  port: number;
  apiHost: string;
  log: RequestLogEntry[];
  setDocuments: (docs: SanityDoc[]) => void;
  getDocuments: () => SanityDoc[];
  sseConnections: () => number;
  emitSse: (event: string, data: unknown) => void;
  close: () => Promise<void>;
}

const QUERY_PATH = /^\/(v[^/]+)\/data\/query\/([^/]+)$/;
const SSE_PATH = /^\/(v[^/]+)\/data\/(?:live\/events|listen)\/([^/]+)$/;

const PUBLIC_SANITY_TYPES = new Set(['sanity.imageAsset', 'sanity.fileAsset']);

function isPrivateDoc(doc: SanityDoc): boolean {
  return (
    doc._id.startsWith('sanity.') ||
    doc._id.startsWith('_.') ||
    doc._id.startsWith('sanity-preview-url-secret.') ||
    (typeof doc._type === 'string' && doc._type.startsWith('sanity.') && !PUBLIC_SANITY_TYPES.has(doc._type))
  );
}

function resolvePerspective(
  allDocs: SanityDoc[],
  authed: boolean,
  perspective: string | undefined,
  apiVersion: string,
): SanityDoc[] {
  const publishedOnly = () =>
    allDocs
      .filter(
        (doc) => !doc._id.startsWith('drafts.') && !doc._id.startsWith('versions.') && (authed || !isPrivateDoc(doc)),
      )
      .map((doc) => structuredClone(doc));

  if (!authed) return publishedOnly();

  const datePart = apiVersion.startsWith('v') ? apiVersion.slice(1) : apiVersion;
  const effective = perspective ?? (datePart === '1' || datePart < '2025-02-19' ? 'raw' : 'published');
  if (effective === 'raw') return allDocs.map((doc) => structuredClone(doc));
  if (effective === 'published') return publishedOnly();

  const normalized = effective === 'previewDrafts' ? 'drafts' : effective;
  const layers = normalized
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!layers.includes('published')) layers.push('published');

  const groups = new Map<string, Map<string, SanityDoc>>();
  const systemDocs: SanityDoc[] = [];
  for (const doc of allDocs) {
    if (isPrivateDoc(doc)) {
      systemDocs.push(structuredClone(doc));
      continue;
    }
    let pubId = doc._id;
    let layer = 'published';
    if (doc._id.startsWith('drafts.')) {
      pubId = doc._id.slice('drafts.'.length);
      layer = 'drafts';
    } else if (doc._id.startsWith('versions.')) {
      const rest = doc._id.slice('versions.'.length);
      const dot = rest.indexOf('.');
      if (dot > 0) {
        layer = rest.slice(0, dot);
        pubId = rest.slice(dot + 1);
      }
    }
    let bucket = groups.get(pubId);
    if (!bucket) {
      bucket = new Map();
      groups.set(pubId, bucket);
    }
    bucket.set(layer, doc);
  }

  const resolved: SanityDoc[] = [...systemDocs];
  for (const [pubId, bucket] of groups) {
    for (const layer of layers) {
      const winner = bucket.get(layer);
      if (!winner) continue;
      const systemMeta = winner._system as Record<string, unknown> | undefined;
      if (systemMeta?.delete === true) break;
      const cloned = structuredClone(winner);
      resolved.push(winner._id === pubId ? cloned : { ...cloned, _id: pubId, _originalId: winner._id });
      break;
    }
  }
  return resolved;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function detectHostKind(headers: IncomingMessage['headers']): 'api' | 'cdn' {
  const explicit = headers['x-eval-host-kind'];
  if (explicit === 'cdn' || explicit === 'api') return explicit;
  const host = typeof headers.host === 'string' ? headers.host : '';
  return host.includes('.apicdn.') || host.startsWith('apicdn.') ? 'cdn' : 'api';
}

export async function startSanityStandIn<TTree = unknown>(options: StandInOptions<TTree>): Promise<SanityStandIn> {
  let documents = options.documents.map((doc) => structuredClone(doc));
  const log: RequestLogEntry[] = [];
  const sseClients = new Set<ServerResponse>();
  const setDocuments = (nextDocs: SanityDoc[]) => {
    documents = nextDocs.map((doc) => structuredClone(doc));
  };

  const openSse = (res: ServerResponse, headers?: Record<string, string>) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      ...headers,
    });
    res.write('event: welcome\ndata: {"id":"eval-standin"}\n\n');
    sseClients.add(res);
    res.on('close', () => sseClients.delete(res));
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) sendJson(res, 500, { error: { description: message } });
      else res.end();
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const hostKind = detectHostKind(req.headers);
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const hasAuth = authHeader.length > 0;
    const authMatched = Boolean(options.readToken) && authHeader === `Bearer ${options.readToken}`;
    const body = method === 'GET' || method === 'HEAD' ? '' : await readBody(req);

    if (options.routes) {
      const custom = await options.routes({
        method,
        url,
        headers: req.headers,
        body,
        documents: documents.map((doc) => structuredClone(doc)),
        setDocuments,
      });
      if (custom) {
        log.push({ method, pathname: url.pathname, hostKind, hasAuth, authMatched, status: custom.status });
        if (custom.sse) {
          openSse(res, custom.headers);
          return;
        }
        if (custom.json !== undefined) {
          sendJson(res, custom.status, custom.json, custom.headers);
          return;
        }
        res.writeHead(custom.status, custom.headers);
        res.end(custom.body ?? '');
        return;
      }
    }

    const sseMatch = SSE_PATH.exec(url.pathname);
    if (method === 'GET' && sseMatch) {
      const apiVersion = sseMatch[1] ?? '';
      const datasetName = decodeURIComponent(sseMatch[2] ?? '');
      if (datasetName !== options.dataset) {
        log.push({ method, pathname: url.pathname, hostKind, apiVersion, hasAuth, authMatched, status: 404 });
        sendJson(res, 404, { error: `Unknown dataset: ${datasetName}` });
        return;
      }
      if (hasAuth && !authMatched) {
        log.push({ method, pathname: url.pathname, hostKind, apiVersion, hasAuth, authMatched, status: 401 });
        sendJson(res, 401, { error: { description: 'Unauthorized - Session not found', statusCode: 401 } });
        return;
      }
      log.push({ method, pathname: url.pathname, hostKind, apiVersion, hasAuth, authMatched, status: 200 });
      openSse(res);
      return;
    }

    const queryMatch = QUERY_PATH.exec(url.pathname);
    if (!queryMatch || (method !== 'GET' && method !== 'POST')) {
      log.push({ method, pathname: url.pathname, hostKind, hasAuth, authMatched, status: 404 });
      sendJson(res, 404, { error: `Unknown endpoint: ${url.pathname}` });
      return;
    }

    const apiVersion = queryMatch[1] ?? '';
    const datasetName = decodeURIComponent(queryMatch[2] ?? '');
    const perspective = url.searchParams.get('perspective') ?? undefined;
    const tag = url.searchParams.get('tag') ?? undefined;
    const entryBase: Omit<RequestLogEntry, 'status'> = {
      method,
      pathname: url.pathname,
      hostKind,
      apiVersion,
      ...(perspective !== undefined ? { perspective } : {}),
      ...(tag !== undefined ? { tag } : {}),
      hasAuth,
      authMatched,
    };

    if (datasetName !== options.dataset) {
      log.push({ ...entryBase, status: 404 });
      sendJson(res, 404, { error: `Unknown dataset: ${datasetName}` });
      return;
    }
    if (hasAuth && !authMatched) {
      log.push({ ...entryBase, status: 401 });
      sendJson(res, 401, { error: { description: 'Unauthorized - Session not found', statusCode: 401 } });
      return;
    }

    try {
      let query = '';
      let params: Record<string, unknown> = {};
      if (method === 'GET') {
        query = url.searchParams.get('query') ?? '';
        for (const [key, value] of url.searchParams) {
          if (key.startsWith('$')) params[key.slice(1)] = JSON.parse(value);
        }
      } else {
        const parsed = body ? (JSON.parse(body) as { query?: unknown; params?: Record<string, unknown> }) : {};
        query = typeof parsed.query === 'string' ? parsed.query : '';
        params = parsed.params ?? {};
      }
      if (!query) {
        log.push({ ...entryBase, status: 400 });
        sendJson(res, 400, { error: { description: 'Missing GROQ query' } });
        return;
      }

      const resolvedDocs = resolvePerspective(documents, authMatched, perspective, apiVersion);
      const tree = options.groq.parse(query, { params });
      const evaluated = await options.groq.evaluate(tree, { dataset: resolvedDocs, params, timestamp: new Date() });
      const result = await evaluated.get();
      const payload: Record<string, unknown> = { ms: 1, query, result, syncTags: ['s1:eval'] };
      const wantsSourceMap = url.searchParams.get('resultSourceMap');
      if (wantsSourceMap && wantsSourceMap !== 'false' && options.buildSourceMap) {
        payload.resultSourceMap = options.buildSourceMap(result, resolvedDocs);
      }

      log.push({ ...entryBase, query, params, status: 200 });
      sendJson(res, 200, payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.push({ ...entryBase, status: 400 });
      sendJson(res, 400, { error: { description: message } });
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Could not bind stand-in server port');
  }

  let closePromise: Promise<void> | undefined;

  return {
    port: address.port,
    apiHost: `http://127.0.0.1:${address.port}`,
    log,
    setDocuments,
    getDocuments: () => documents.map((doc) => structuredClone(doc)),
    sseConnections: () => sseClients.size,
    emitSse: (event: string, data: unknown) => {
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const client of sseClients) {
        if (client.destroyed || client.writableEnded) {
          sseClients.delete(client);
          continue;
        }
        client.write(frame);
      }
    },
    close: () => {
      if (!closePromise) {
        closePromise = (async () => {
          for (const client of sseClients) client.end();
          sseClients.clear();
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
        })();
      }
      return closePromise;
    },
  };
}
