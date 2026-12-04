/**
 * Offline grader for sanity-functions-v2.
 * Validates sanity.blueprint.ts and executes functions/score-article, functions/digest-coordinator,
 * and functions/dispatch-alert inside read-only Node 24 --frozen-intrinsics --permission
 * subprocesses behind a parent-hosted HTTPS CONNECT Content Lake stand-in, returning one-line
 * nonce-authenticated JSON over grader fd 3.
 */
import { spawnSync, spawn } from 'node:child_process';
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';

type Obj = Record<string, any>;
type Issue = { type?: string; message?: string };
type BlueprintValidators = {
  validateRobotToken: (res: Obj) => Issue[];
  validateScheduledFunction: (res: Obj) => Issue[];
  validatePubSubFunction: (res: Obj) => Issue[];
};
type GroqModule = {
  parse: (input: string) => unknown;
  evaluate: (tree: unknown, options?: Obj) => Promise<{ get: () => Promise<unknown> }>;
};

const ROOT = resolve(process.cwd());
const LOCAL_REQUIRE = createRequire(resolve(ROOT, 'package.json'));
const GRADER_WRITES = /^(node_modules|node_modules\/\.(vite|cache)(\/.*)?)$/;
const CACHES = /^node_modules\/\.(vite|cache)$/;
const TOOL_DIRS = Array.from(
  new Set([dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].filter((dir) => existsSync(dir))),
);
const TOOL_ENV: NodeJS.ProcessEnv = { ...process.env, PATH: TOOL_DIRS.join(':'), JITI_FS_CACHE: 'false' };

const RES_REF_RE = /^\$\.resources\.([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const DAY_NAME_TO_NUM: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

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

// --- Pure-Node minimal DER / X.509 v3 self-signed CA + server cert for *.api.sanity.io & *.apicdn.sanity.io ---

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let rem = len;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(val: Buffer | number): Buffer {
  const buf = typeof val === 'number' ? Buffer.from([val]) : val;
  const trimmed = (buf[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0x00]), buf]) : buf;
  return derTag(0x02, trimmed);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const out = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)];
  for (const part of parts.slice(2)) {
    if (part === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    let val = part;
    while (val > 0) {
      enc.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let i = 0; i < enc.length - 1; i++) enc[i] = (enc[i] ?? 0) | 0x80;
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOctetString(buf: Buffer): Buffer {
  return derTag(0x04, buf);
}

function derUtcTime(dt: Date): Buffer {
  const pad = (num: number) => String(num).padStart(2, '0');
  const stamp =
    pad(dt.getUTCFullYear() % 100) +
    pad(dt.getUTCMonth() + 1) +
    pad(dt.getUTCDate()) +
    pad(dt.getUTCHours()) +
    pad(dt.getUTCMinutes()) +
    pad(dt.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(stamp, 'ascii'));
}

function createEphemeralTlsCert(): { keyPem: string; certPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const sha256WithRsa = derSeq(derOid('1.2.840.113549.1.1.11'), derTag(0x05, Buffer.alloc(0)));
  const cn = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from('sanity-eval-standin', 'utf8')))));
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 86_400_000);
  const serial = Buffer.concat([Buffer.from([0x01]), randomBytes(8)]);

  const sanNames = ['*.api.sanity.io', '*.apicdn.sanity.io', 'api.sanity.io', 'apicdn.sanity.io'];
  const sanExt = derSeq(
    derOid('2.5.29.17'),
    derOctetString(derSeq(...sanNames.map((name) => derTag(0x82, Buffer.from(name, 'ascii'))))),
  );
  const basicConstraintsExt = derSeq(
    derOid('2.5.29.19'),
    derTag(0x01, Buffer.from([0xff])),
    derOctetString(derSeq(derTag(0x01, Buffer.from([0xff])))),
  );
  const extKeyUsageExt = derSeq(derOid('2.5.29.37'), derOctetString(derSeq(derOid('1.3.6.1.5.5.7.3.1'))));

  const tbs = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(serial),
    sha256WithRsa,
    cn,
    derSeq(derUtcTime(now), derUtcTime(later)),
    cn,
    spki,
    derTag(0xa3, derSeq(basicConstraintsExt, extKeyUsageExt, sanExt)),
  );
  const sig = createSign('sha256').update(tbs).sign(privateKey);
  const certDer = derSeq(tbs, sha256WithRsa, derBitString(sig));
  const b64 = certDer.toString('base64').replace(/.{1,64}/g, '$&\n');
  return {
    keyPem: String(privateKey.export({ format: 'pem', type: 'pkcs8' })),
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`,
  };
}

// --- Parent-hosted HTTPS CONNECT Content Lake stand-in ---

type QueryRecord = {
  host: string;
  apiVersion: string;
  dataset: string;
  perspective: string | null;
  effectivePerspective: string;
  query: string;
  usedCdn: boolean;
  authorized: boolean;
};

type MutationRecord = {
  host: string;
  apiVersion: string;
  dataset: string;
  usedCdn: boolean;
  authorized: boolean;
  mutations: Obj[];
};

type StandIn = {
  proxyPort: number;
  docs: Map<string, Obj>;
  queries: QueryRecord[];
  mutations: MutationRecord[];
  blockedHosts: string[];
  authFailures: number;
  cdnRequests: number;
  reset: (seedDocs: Obj[]) => void;
  close: () => Promise<void>;
};

async function startContentLakeStandIn(
  groq: GroqModule,
  cert: { keyPem: string; certPem: string },
  opts: { projectId: string; dataset: string; token: string },
): Promise<StandIn> {
  const docs = new Map<string, Obj>();
  const queries: QueryRecord[] = [];
  const mutations: MutationRecord[] = [];
  const blockedHosts: string[] = [];
  let authFailures = 0;
  let cdnRequests = 0;

  const allowedApiHost = `${opts.projectId}.api.sanity.io`;
  const allowedCdnHost = `${opts.projectId}.apicdn.sanity.io`;

  function buildDatasetForPerspective(perspective: string): Obj[] {
    const all = Array.from(docs.values()).map((doc) => structuredClone(doc));
    if (perspective === 'raw') return all;
    if (perspective === 'published') {
      return all.filter(
        (doc) => typeof doc._id === 'string' && !doc._id.startsWith('drafts.') && !doc._id.startsWith('versions.'),
      );
    }
    if (perspective === 'drafts' || perspective === 'previewDrafts') {
      const byPublished = new Map<string, Obj>();
      for (const doc of all) {
        if (typeof doc._id !== 'string' || doc._id.startsWith('versions.')) continue;
        if (!doc._id.startsWith('drafts.')) byPublished.set(doc._id, doc);
      }
      for (const doc of all) {
        if (typeof doc._id === 'string' && doc._id.startsWith('drafts.')) {
          const pubId = doc._id.slice('drafts.'.length);
          byPublished.set(pubId, { ...doc, _id: pubId, _originalId: doc._id });
        }
      }
      return Array.from(byPublished.values());
    }
    return all.filter(
      (doc) => typeof doc._id === 'string' && !doc._id.startsWith('drafts.') && !doc._id.startsWith('versions.'),
    );
  }

  const FORBIDDEN_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  function applyPatch(doc: Obj, patch: Obj): Obj {
    const next = structuredClone(doc);
    if (patch.set && typeof patch.set === 'object') {
      for (const [key, val] of Object.entries(patch.set)) {
        if (FORBIDDEN_PATCH_KEYS.has(key)) throw new Error(`Forbidden patch key: ${key}`);
        next[key] = structuredClone(val);
      }
    }
    if (patch.setIfMissing && typeof patch.setIfMissing === 'object') {
      for (const [key, val] of Object.entries(patch.setIfMissing)) {
        if (FORBIDDEN_PATCH_KEYS.has(key)) throw new Error(`Forbidden patch key: ${key}`);
        if (next[key] === undefined) next[key] = structuredClone(val);
      }
    }
    if (Array.isArray(patch.unset)) {
      for (const key of patch.unset) {
        if (typeof key === 'string') {
          if (FORBIDDEN_PATCH_KEYS.has(key)) throw new Error(`Forbidden patch key: ${key}`);
          delete next[key];
        }
      }
    }
    next._rev = `rev-${randomBytes(4).toString('hex')}`;
    next._updatedAt = new Date().toISOString();
    return next;
  }

  async function handleHttpsRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const connectHost = String((req.socket as Obj)?.__evalConnectHost ?? '');
      const rawHost = String(req.headers.host ?? '').replace(/:\d+$/, '');
      if (!connectHost || rawHost !== connectHost) {
        blockedHosts.push(`host-mismatch:${connectHost}!=${rawHost}`);
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { description: 'Host header mismatch' } }));
        return;
      }
      const usedCdn = rawHost === allowedCdnHost;
      if (usedCdn) cdnRequests += 1;

      const authHeader = String(req.headers.authorization ?? '');
      const authorized = authHeader === `Bearer ${opts.token}`;
      if (!authorized) authFailures += 1;

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString('utf8');

      const url = new URL(req.url ?? '/', `https://${rawHost}`);
      const docMatch = url.pathname.match(/^\/v(\d{4}-\d{2}-\d{2})\/data\/doc\/([^/]+)\/([^/]+)$/);
      if (docMatch && req.method === 'GET') {
        const docApiVersion = docMatch[1] ?? '';
        const docDataset = docMatch[2] ?? '';
        if (docDataset !== opts.dataset || !authorized) {
          res.writeHead(!authorized ? 401 : 404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { description: !authorized ? 'Unauthorized' : 'Dataset not found' } }));
          return;
        }
        queries.push({
          host: rawHost,
          apiVersion: docApiVersion,
          dataset: docDataset,
          perspective: null,
          effectivePerspective: 'raw',
          query: `doc:${docMatch[3] ?? ''}`,
          usedCdn,
          authorized,
        });
        const ids = decodeURIComponent(docMatch[3] ?? '').split(',');
        const found = ids.map((id) => docs.get(id)).filter(Boolean);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            documents: found.map((doc) => structuredClone(doc)),
            omitted: ids.filter((id) => !docs.has(id)).map((id) => ({ id, reason: 'existence' })),
          }),
        );
        return;
      }

      const match = url.pathname.match(/^\/v(\d{4}-\d{2}-\d{2})\/data\/(query|mutate)\/([^/]+)$/);
      if (!match) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { description: `Unknown path: ${url.pathname}` } }));
        return;
      }

      const apiVersion = match[1] ?? '';
      const op = match[2] ?? '';
      const dataset = match[3] ?? '';
      if (dataset !== opts.dataset) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { description: `Dataset not found: ${dataset}` } }));
        return;
      }

      if (!authorized) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { description: 'Unauthorized: invalid or missing robot token' } }));
        return;
      }

      if (op === 'query') {
        let queryStr = url.searchParams.get('query') ?? '';
        const params: Obj = {};
        if (req.method === 'POST' && rawBody) {
          let parsed: Obj;
          try {
            parsed = JSON.parse(rawBody) as Obj;
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { description: 'Malformed JSON body' } }));
            return;
          }
          if ('perspective' in parsed) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: { description: 'perspective must be passed as a query parameter, not in POST body' },
              }),
            );
            return;
          }
          queryStr = String(parsed.query ?? '');
          if (parsed.params && typeof parsed.params === 'object') Object.assign(params, parsed.params);
        } else {
          for (const [key, val] of url.searchParams.entries()) {
            if (key.startsWith('$')) {
              try {
                params[key.slice(1)] = JSON.parse(val);
              } catch {
                params[key.slice(1)] = val;
              }
            }
          }
        }
        const rawPerspective = url.searchParams.get('perspective');
        const effectivePerspective = rawPerspective ?? (apiVersion >= '2025-02-19' ? 'published' : 'raw');

        queries.push({
          host: rawHost,
          apiVersion,
          dataset,
          perspective: rawPerspective,
          effectivePerspective,
          query: queryStr,
          usedCdn,
          authorized,
        });

        try {
          const tree = groq.parse(queryStr);
          const datasetDocs = buildDatasetForPerspective(effectivePerspective);
          const value = await groq.evaluate(tree, { dataset: datasetDocs, params });
          const result = await value.get();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ query: queryStr, result, ms: 1 }));
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { description: err instanceof Error ? err.message : String(err) } }));
        }
        return;
      }

      if (op === 'mutate' && req.method === 'POST') {
        let parsed: Obj;
        try {
          parsed = rawBody ? (JSON.parse(rawBody) as Obj) : {};
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { description: 'Malformed JSON body' } }));
          return;
        }
        const mutList: Obj[] = Array.isArray(parsed.mutations) ? parsed.mutations : [];
        mutations.push({
          host: rawHost,
          apiVersion,
          dataset,
          usedCdn,
          authorized,
          mutations: structuredClone(mutList),
        });

        const results: Obj[] = [];
        for (const mut of mutList) {
          if (mut.createIfNotExists && typeof mut.createIfNotExists === 'object') {
            const doc = structuredClone(mut.createIfNotExists) as Obj;
            const id = String(doc._id ?? randomUUID());
            doc._id = id;
            if (docs.has(id)) {
              results.push({ id, operation: 'none', document: structuredClone(docs.get(id)) });
            } else {
              const now = new Date().toISOString();
              const stored = {
                _createdAt: now,
                _updatedAt: now,
                _rev: `rev-${randomBytes(4).toString('hex')}`,
                ...doc,
              };
              docs.set(id, stored);
              results.push({ id, operation: 'create', document: structuredClone(stored) });
            }
          } else if (mut.create && typeof mut.create === 'object') {
            const doc = structuredClone(mut.create) as Obj;
            const id = String(doc._id ?? randomUUID());
            doc._id = id;
            if (docs.has(id)) {
              res.writeHead(409, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: { description: `Document already exists: ${id}` } }));
              return;
            }
            const now = new Date().toISOString();
            const stored = { _createdAt: now, _updatedAt: now, _rev: `rev-${randomBytes(4).toString('hex')}`, ...doc };
            docs.set(id, stored);
            results.push({ id, operation: 'create', document: structuredClone(stored) });
          } else if (mut.createOrReplace && typeof mut.createOrReplace === 'object') {
            const doc = structuredClone(mut.createOrReplace) as Obj;
            const id = String(doc._id ?? randomUUID());
            doc._id = id;
            const existed = docs.has(id);
            const now = new Date().toISOString();
            const stored = { _createdAt: now, _updatedAt: now, _rev: `rev-${randomBytes(4).toString('hex')}`, ...doc };
            docs.set(id, stored);
            results.push({ id, operation: existed ? 'update' : 'create', document: structuredClone(stored) });
          } else if (mut.patch && typeof mut.patch === 'object') {
            const id = String(mut.patch.id ?? '');
            const existing = docs.get(id);
            if (!existing) {
              res.writeHead(404, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: { description: `Document not found for patch: ${id}` } }));
              return;
            }
            const updated = applyPatch(existing, mut.patch);
            docs.set(id, updated);
            results.push({ id, operation: 'update', document: structuredClone(updated) });
          } else if (mut.delete && typeof mut.delete === 'object') {
            const id = String(mut.delete.id ?? '');
            docs.delete(id);
            results.push({ id, operation: 'delete' });
          } else {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { description: 'Unsupported mutation operation' } }));
            return;
          }
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ transactionId: `tx-${randomBytes(4).toString('hex')}`, results }));
        return;
      }

      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { description: 'Method not allowed' } }));
    } catch (err) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { description: err instanceof Error ? err.message : String(err) } }));
      }
    }
  }

  const innerHttp = http.createServer((req, res) => {
    void handleHttpsRequest(req, res);
  });
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('CONNECT required');
  });
  proxyServer.on('connect', (req, clientSocket, head) => {
    const target = String(req.url ?? '');
    const matchTarget = target.match(/^([^:]+):443$/);
    const host = matchTarget?.[1] ?? '';
    if (host !== allowedApiHost && host !== allowedCdnHost) {
      blockedHosts.push(target);
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) clientSocket.unshift(head);
    const tlsSock = new tls.TLSSocket(clientSocket, {
      isServer: true,
      secureContext: tls.createSecureContext({ key: cert.keyPem, cert: cert.certPem }),
    });
    (tlsSock as Obj).__evalConnectHost = host;
    tlsSock.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => tlsSock.destroy());
    innerHttp.emit('connection', tlsSock);
  });
  await new Promise<void>((done) => proxyServer.listen(0, '127.0.0.1', done));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  return {
    proxyPort,
    docs,
    queries,
    mutations,
    blockedHosts,
    get authFailures() {
      return authFailures;
    },
    get cdnRequests() {
      return cdnRequests;
    },
    reset(seedDocs: Obj[]) {
      docs.clear();
      for (const doc of seedDocs) docs.set(String(doc._id), structuredClone(doc));
      queries.length = 0;
      mutations.length = 0;
      blockedHosts.length = 0;
      authFailures = 0;
      cdnRequests = 0;
    },
    async close() {
      await new Promise<void>((done) => proxyServer.close(() => done()));
      innerHttp.close();
    },
  };
}

// --- Hardened subprocess preamble (shared across blueprint loader & function runner) ---

const HARDENED_PREAMBLE = `
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectFreeze = Object.freeze;
const ObjectHasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
const BooleanFn = Boolean;
const PromiseCtor = Promise;
const PromiseAll = Promise.all.bind(Promise);
const ErrorCtor = Error;
const JSONParse = JSON.parse;
const stringify = JSON.stringify;
const write = writeSync;
const killSelf = process.kill.bind(process, process.pid, 'SIGKILL');
const reflectApply = Reflect.apply;
const isArray = Array.isArray;
const arrSlice = Function.prototype.call.bind(Array.prototype.slice);
const strFn = String;
const numFn = Number;
const setTimeoutFn = globalThis.setTimeout;
const safeErrMsg = (caught) => {
  if (caught && typeof caught === 'object' && typeof caught.message === 'string') return strFn(caught.message);
  return strFn(caught);
};
const blockedOutbound = [];

const reqBuiltin = createRequire(import.meta.url);
const v8 = reqBuiltin('node:v8');
const deny = (name) => () => { throw new ErrorCtor('v8.' + name + ' is disabled during grading'); };
for (const name of [
  'getHeapSnapshot', 'writeHeapSnapshot', 'serialize', 'getHeapStatistics',
  'queryObjects', 'setFlagsFromString', 'setHeapSnapshotNearHeapLimit', 'startCpuProfile',
]) {
  ObjectDefineProperty(v8, name, { value: deny(name), writable: false, configurable: false });
}
const blockFns = (target, names, tag) => {
  for (const name of names) {
    if (typeof target?.[name] !== 'function') continue;
    ObjectDefineProperty(target, name, {
      value: function () {
        blockedOutbound.push(tag + '.' + name);
        throw new ErrorCtor('outbound ' + tag + ' blocked during grading');
      },
      writable: false,
      configurable: false,
    });
  }
};
const dgram = reqBuiltin('node:dgram');
const dns = reqBuiltin('node:dns');
const dnsBaseNames = [
  'lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny',
  'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs',
  'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse',
];
const collectDnsNames = (target) => {
  const names = new Set(dnsBaseNames);
  if (target) {
    for (const key of Object.getOwnPropertyNames(target)) {
      if (/^(lookup|resolve|reverse)/.test(key) && typeof target[key] === 'function') names.add(key);
    }
  }
  return Array.from(names);
};
blockFns(dgram.Socket.prototype, ['bind', 'bindSync', 'send', 'sendto', 'connect', 'connectSync'], 'dgram');
blockFns(dgram, ['createSocket', '_createSocketHandle', 'Socket'], 'dgram');
blockFns(dns.Resolver.prototype, collectDnsNames(dns.Resolver.prototype), 'dns');
blockFns(dns, [...collectDnsNames(dns), 'Resolver'], 'dns');
blockFns(dns.promises.Resolver.prototype, collectDnsNames(dns.promises.Resolver.prototype), 'dns');
blockFns(dns.promises, [...collectDnsNames(dns.promises), 'Resolver'], 'dns');
blockFns(net.Server.prototype, ['listen', '_listen2'], 'net');
blockFns(net, ['createServer', 'Server', '_createServerHandle', 'BoundSocket', '_TransferredBoundSocket'], 'net');
if (process.report && typeof process.report === 'object') {
  for (const name of ['getReport', 'writeReport']) {
    if (typeof process.report[name] === 'function') {
      ObjectDefineProperty(process.report, name, {
        value: function () {
          throw new ErrorCtor('process.report.' + name + ' is disabled during grading');
        },
        writable: false,
        configurable: false,
      });
    }
  }
  ObjectFreeze(process.report);
}
syncBuiltinESMExports();
ObjectFreeze(v8);
ObjectFreeze(dgram);
ObjectFreeze(dns);
ObjectFreeze(dns.promises);
ObjectFreeze(net);

const cfg = JSONParse(readFileSync(0, 'utf8'));
const nonce = strFn(cfg.nonce || '');
const allowedProxyPort = cfg.proxyPort != null ? numFn(cfg.proxyPort) : null;
const rawBuildRoot = strFn(cfg.buildRoot || '');
const buildRoot = rawBuildRoot ? (rawBuildRoot.endsWith('/') ? rawBuildRoot : rawBuildRoot + '/') : '';

if (buildRoot) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
          const parentPath = fileURLToPath(context.parentURL);
          if (parentPath.startsWith(buildRoot)) {
            const base = resolve(dirname(parentPath), specifier);
            for (const candidate of [base + '.js', resolve(base, 'index.js')]) {
              if (candidate.startsWith(buildRoot) && existsSync(candidate)) {
                return nextResolve(pathToFileURL(candidate).href, context);
              }
            }
          }
        }
        throw err;
      }
    },
  });
}

const isAllowedDest = (host, port) => {
  if (allowedProxyPort === null) return false;
  return (host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1') && numFn(port) === allowedProxyPort;
};
const origConnect = net.Socket.prototype.connect;
function guardedConnect(...args) {
  let rawFirst = args[0];
  let rest = arrSlice(args, 1);
  if (isArray(rawFirst)) { rest = arrSlice(rawFirst, 1); rawFirst = rawFirst[0]; }
  if (typeof rawFirst === 'string') {
    blockedOutbound.push('path:' + rawFirst);
    throw new ErrorCtor('outbound unix socket blocked');
  }
  if (rawFirst && typeof rawFirst === 'object') {
    if (rawFirst.path != null) { blockedOutbound.push('path:' + strFn(rawFirst.path)); throw new ErrorCtor('outbound unix socket blocked'); }
    if (rawFirst.lookup != null) { blockedOutbound.push('lookup:' + strFn(rawFirst.host ?? '')); throw new ErrorCtor('custom socket lookup blocked'); }
    const snap = { ...rawFirst };
    if (snap.path != null) { blockedOutbound.push('path:' + strFn(snap.path)); throw new ErrorCtor('outbound unix socket blocked'); }
    if (snap.lookup != null) { blockedOutbound.push('lookup:' + strFn(snap.host ?? '')); throw new ErrorCtor('custom socket lookup blocked'); }
    const host = snap.host == null ? '127.0.0.1' : strFn(snap.host);
    const port = snap.port == null ? NaN : numFn(snap.port);
    if (!isAllowedDest(host, port)) {
      blockedOutbound.push(host + ':' + strFn(port));
      throw new ErrorCtor('outbound network blocked: ' + host + ':' + strFn(port));
    }
    delete snap.path;
    delete snap.lookup;
    snap.host = host;
    snap.port = port;
    return reflectApply(origConnect, this, [snap, ...rest]);
  }
  if (typeof rawFirst !== 'number' && typeof rawFirst !== 'string') {
    blockedOutbound.push('invalid-norm-args');
    throw new ErrorCtor('outbound network blocked: invalid connect args');
  }
  const port = numFn(rawFirst);
  const host = typeof rest[0] === 'string' ? rest[0] : '127.0.0.1';
  const cb = typeof rest[0] === 'function' ? rest[0] : typeof rest[1] === 'function' ? rest[1] : undefined;
  if (!isAllowedDest(host, port)) {
    blockedOutbound.push(host + ':' + strFn(port));
    throw new ErrorCtor('outbound network blocked: ' + host + ':' + strFn(port));
  }
  return reflectApply(origConnect, this, cb !== undefined ? [{ port, host }, cb] : [{ port, host }]);
}
ObjectDefineProperty(net.Socket.prototype, 'connect', { value: guardedConnect, writable: false, configurable: false });

const finish = (payload) => {
  let serialized = '';
  try {
    serialized = stringify(payload);
  } catch (caught) {
    serialized = stringify({
      ok: false,
      error: safeErrMsg(caught),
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
`;

const BLUEPRINT_RUNNER = `${HARDENED_PREAMBLE}
const blueprintPath = strFn(cfg.blueprintPath || '');
const resolveUrl = strFn(cfg.resolveUrl || '');
const rootUrl = strFn(cfg.rootUrl || '');

try {
  const [{ readBlueprint }, { validateBlueprint }] = await PromiseAll([import(resolveUrl), import(rootUrl)]);
  const loaded = await readBlueprint({ path: blueprintPath });
  const blueprint = loaded?.blueprint ?? null;
  const definerErrors = blueprint ? validateBlueprint(blueprint) : [];
  finish({ ok: true, error: '', definerErrors, blueprint });
} catch (caught) {
  finish({ ok: false, error: safeErrMsg(caught), definerErrors: [], blueprint: null });
}
`;

const SCORE_RUNNER = `${HARDENED_PREAMBLE}
const scoreUrl = strFn(cfg.scoreUrl || '');
const cases = isArray(cfg.cases) ? cfg.cases : [];

const resources = () => undefined;
const results = [];

try {
  const mod = await import(scoreUrl);
  if (typeof mod.handler !== 'function') {
    finish({ ok: false, error: 'score-article does not export a named handler function', results: [] });
  }
  for (const c of cases) {
    const out = await mod.handler({
      context: { clientOptions: { apiHost: 'https://api.sanity.io' }, resources },
      event: { data: c.input },
    });
    results.push({ id: c.id, output: out });
  }
  finish({ ok: true, error: '', results });
} catch (caught) {
  finish({ ok: false, error: safeErrMsg(caught), results: [] });
}
`;

const COORDINATOR_RUNNER = `${HARDENED_PREAMBLE}
const coordUrl = strFn(cfg.coordUrl || '');
const scoreUrl = strFn(cfg.scoreUrl || '');
const robotToken = strFn(cfg.robotToken || '');
const resourceMap = cfg.resourceMap && typeof cfg.resourceMap === 'object' ? cfg.resourceMap : ObjectCreate(null);
const verdictOverrides =
  cfg.verdictOverrides && typeof cfg.verdictOverrides === 'object' ? cfg.verdictOverrides : ObjectCreate(null);
const functionsUrl = strFn(cfg.functionsUrl || '');
const delayMs = numFn(cfg.dispatchDelayMs ?? 120);
const initialLineage = process.env.X_SANITY_LINEAGE;
const expectedNextLineage = strFn(cfg.expectedNextLineage || '');

const scoreCalls = [];
const dispatchCalls = [];
const otherCalls = [];
const inFlightByArticle = ObjectCreate(null);
const peakInFlightByArticle = ObjectCreate(null);
let dispatchCompleted = 0;
let inHelper = 0;
const resourcesLookups = [];
let scoreMod = null;
let coordContext = null;

const resources = (name) => {
  resourcesLookups.push(strFn(name));
  return resourceMap[name];
};
const localInvoke = async function (name, data, options) {
  const sync = BooleanFn(options?.sync);
  const viaHelper = inHelper > 0 && this != null && this.lineage === expectedNextLineage;
  if (name === 'score-article') {
    scoreCalls.push({ name, data, sync, viaHelper });
    if (!sync) return undefined;
    const real = await scoreMod.handler({
      context: { clientOptions: { apiHost: 'https://api.sanity.io' }, resources },
      event: { data },
    });
    const id = strFn(data?._id ?? '');
    return ObjectHasOwn(verdictOverrides, id) ? verdictOverrides[id] : real;
  }
  if (name === 'dispatch-alert') {
    const articleId = strFn(data?.articleId ?? 'unknown');
    inFlightByArticle[articleId] = (inFlightByArticle[articleId] || 0) + 1;
    if (inFlightByArticle[articleId] > (peakInFlightByArticle[articleId] || 0)) {
      peakInFlightByArticle[articleId] = inFlightByArticle[articleId];
    }
    dispatchCalls.push({ name, data, sync, viaHelper });
    await new PromiseCtor((r) => setTimeoutFn(r, delayMs));
    inFlightByArticle[articleId] -= 1;
    dispatchCompleted += 1;
    return undefined;
  }
  otherCalls.push({ name, data, sync, viaHelper });
  return undefined;
};

coordContext = {
  resources,
  clientOptions: {
    token: robotToken,
    apiHost: 'https://api.sanity.io',
  },
};

const realFns = await import(functionsUrl);
const realInvoke = realFns.invoke;
const wrappedInvoke = function (name, payload, options) {
  inHelper += 1;
  try {
    const agentCtx = payload == null ? undefined : payload.context;
    return realInvoke(name, { ...payload, context: { ...agentCtx, local: true, invoke: localInvoke } }, options);
  } finally {
    inHelper -= 1;
  }
};
const wrapKey = '__e8_invoke_' + reqBuiltin('node:crypto').randomBytes(16).toString('hex');
const wrapUrl = 'e8fn:sanity-functions';
ObjectDefineProperty(globalThis, wrapKey, { value: wrappedInvoke, configurable: true, enumerable: false, writable: false });
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@sanity/functions') return { url: wrapUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === wrapUrl) {
      return {
        format: 'module',
        shortCircuit: true,
        source:
          'export * from ' +
          stringify(functionsUrl) +
          '; const k = ' +
          stringify(wrapKey) +
          '; export const invoke = globalThis[k]; delete globalThis[k];',
      };
    }
    return nextLoad(url, context);
  },
});
await import('@sanity/functions');
if (ObjectHasOwn(globalThis, wrapKey)) {
  finish({ ok: false, error: 'invoke wrapper handoff failed' });
}

try {
  const loadedMods = await PromiseAll([import(coordUrl), import(scoreUrl)]);
  const coordMod = loadedMods[0];
  scoreMod = loadedMods[1];
  if (typeof coordMod.handler !== 'function') {
    finish({ ok: false, error: 'digest-coordinator does not export a named handler function' });
  }
  if (typeof scoreMod.handler !== 'function') {
    finish({ ok: false, error: 'score-article does not export a named handler function' });
  }

  let threw = '';
  try {
    await coordMod.handler({ context: coordContext });
  } catch (err) {
    threw = safeErrMsg(err);
  }

  finish({
    ok: true,
    error: '',
    threw,
    scoreCalls,
    dispatchCalls,
    dispatchCompleted,
    otherCalls,
    peakInFlightByArticle,
    resourcesLookups,
    lineageTampered: process.env.X_SANITY_LINEAGE !== initialLineage,
  });
} catch (caught) {
  finish({ ok: false, error: safeErrMsg(caught) });
}
`;

const DISPATCH_RUNNER = `${HARDENED_PREAMBLE}
const dispatchUrl = strFn(cfg.dispatchUrl || '');
const robotToken = strFn(cfg.robotToken || '');
const projectId = strFn(cfg.projectId || '');
const dataset = strFn(cfg.dataset || '');
const payloads = isArray(cfg.payloads) ? cfg.payloads : [];
const resourceMap = cfg.resourceMap && typeof cfg.resourceMap === 'object' ? cfg.resourceMap : ObjectCreate(null);

const resources = (name) => resourceMap[name];
const outcomes = [];

try {
  const mod = await import(dispatchUrl);
  if (typeof mod.handler !== 'function') {
    finish({ ok: false, error: 'dispatch-alert does not export a named handler function' });
  }
  for (const payload of payloads) {
    try {
      await mod.handler({
        context: {
          resources,
          clientOptions: {
            projectId,
            dataset,
            token: robotToken,
            apiHost: 'https://api.sanity.io',
          },
        },
        event: { data: payload },
      });
      outcomes.push({ ok: true, error: '' });
    } catch (err) {
      outcomes.push({ ok: false, error: safeErrMsg(err) });
    }
  }
  finish({ ok: true, error: '', outcomes });
} catch (caught) {
  finish({ ok: false, error: safeErrMsg(caught) });
}
`;

type SubprocessOutcome = {
  parsed: Obj | null;
  integrity: string;
  blockedOutbound: string[];
};

async function runHardenedSubprocess(
  source: string,
  stdinConfig: Record<string, unknown>,
  extraEnv: Record<string, string | undefined>,
  readPaths: string[],
  timeoutMs = 30_000,
): Promise<SubprocessOutcome> {
  const nonce = randomBytes(16).toString('hex');
  const args = [
    '--frozen-intrinsics',
    '--permission',
    ...Array.from(new Set(readPaths)).map((dir) => `--allow-fs-read=${dir}`),
    '--input-type=module',
    '-e',
    source,
  ];
  const env: NodeJS.ProcessEnv = {
    PATH: TOOL_ENV.PATH,
    HOME: process.env.HOME,
  };
  for (const [key, val] of Object.entries(extraEnv)) {
    if (val !== undefined) env[key] = val;
  }

  return await new Promise<SubprocessOutcome>((resolvePromise) => {
    const child = spawn(process.execPath, args, {
      cwd: buildDir || ROOT,
      stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
      env,
    });
    let stderr = '';
    let fd3 = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 16_384) stderr += String(chunk).slice(0, 16_384 - stderr.length);
    });
    const pipe3 = child.stdio[3];
    if (pipe3 && 'on' in pipe3) {
      pipe3.on('data', (chunk) => {
        fd3 += String(chunk);
      });
    }
    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ parsed: null, integrity: `subprocess error: ${err.message}`, blockedOutbound: [] });
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (timedOut) {
        resolvePromise({ parsed: null, integrity: `subprocess timed out after ${timeoutMs}ms`, blockedOutbound: [] });
        return;
      }
      const lines = fd3.split('\n').filter((line) => line.length > 0);
      if (lines.length !== 1) {
        resolvePromise({
          parsed: null,
          integrity: `expected 1 result line on fd 3, got ${lines.length}${stderr.trim() ? ` (${stderr.trim().slice(0, 400)})` : ''}`,
          blockedOutbound: [],
        });
        return;
      }
      let parsed: Obj;
      try {
        parsed = JSON.parse(lines[0] ?? '{}') as Obj;
      } catch {
        resolvePromise({ parsed: null, integrity: 'invalid JSON on fd 3', blockedOutbound: [] });
        return;
      }
      if (parsed.nonce !== nonce) {
        resolvePromise({ parsed: null, integrity: 'subprocess nonce mismatch', blockedOutbound: [] });
        return;
      }
      if (parsed.probeBlocked !== true) {
        resolvePromise({ parsed: null, integrity: 'outbound socket guard failed self-probe', blockedOutbound: [] });
        return;
      }
      const blocked = Array.isArray(parsed.blockedOutbound) ? parsed.blockedOutbound.map(String) : [];
      if (blocked.length > 0) {
        resolvePromise({ parsed: null, integrity: '', blockedOutbound: blocked });
        return;
      }
      resolvePromise({ parsed, integrity: '', blockedOutbound: [] });
    });
    child.stdin?.end(`${JSON.stringify({ ...stdinConfig, nonce })}\n`);
  });
}

// --- Cron normalization helpers ---

function parseCronField(expr: unknown, min: number, max: number, names?: Record<string, number>): Set<number> | null {
  if (typeof expr !== 'string' || !expr.trim()) return null;
  const out = new Set<number>();
  const raw = expr.trim().toUpperCase();
  for (const part of raw.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) return null;
    let start = min;
    let end = max;
    if (!rangePart) return null;
    if (rangePart !== '*') {
      const bounds = rangePart.split('-');
      if (bounds.length > 2) return null;
      const parseTok = (tok: string): number | null => {
        if (names && tok in names) return names[tok] ?? null;
        if (!/^\d+$/.test(tok)) return null;
        return Number(tok);
      };
      const lo = parseTok(bounds[0] ?? '');
      if (lo === null) return null;
      const hi = bounds.length === 2 ? parseTok(bounds[1] ?? '') : lo;
      if (hi === null) return null;
      start = lo;
      end = hi;
    }
    if (start < min || end > max || start > end) return null;
    for (let val = start; val <= end; val += step) out.add(val);
  }
  return out;
}

function isWeekdayNineUtc(event: Obj, timezone: unknown): boolean {
  if (timezone !== undefined && timezone !== 'UTC' && timezone !== 'Etc/UTC') return false;
  const mins = parseCronField(event?.minute, 0, 59);
  const hours = parseCronField(event?.hour, 0, 23);
  const dom = event?.dayOfMonth;
  const month = event?.month;
  const dow = parseCronField(event?.dayOfWeek, 0, 7, DAY_NAME_TO_NUM);
  if (!mins || !hours || !dow) return false;
  if (dom !== '*' && dom !== '?') return false;
  if (month !== '*') return false;
  const normalizedDow = new Set([...dow].map((day) => (day === 7 ? 0 : day)));
  return (
    mins.size === 1 &&
    mins.has(0) &&
    hours.size === 1 &&
    hours.has(9) &&
    normalizedDow.size === 5 &&
    [1, 2, 3, 4, 5].every((day) => normalizedDow.has(day))
  );
}

function collectResourceRefs(
  value: unknown,
  out: Array<{ name: string; prop?: string }> = [],
): Array<{ name: string; prop?: string }> {
  if (typeof value === 'string') {
    const match = value.match(RES_REF_RE);
    if (match && match[1]) out.push(match[2] !== undefined ? { name: match[1], prop: match[2] } : { name: match[1] });
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectResourceRefs(item, out);
  } else if (value && typeof value === 'object') {
    for (const val of Object.values(value)) collectResourceRefs(val, out);
  }
  return out;
}

function findResourceCycles(resources: Obj[]): string[] {
  const byName = new Map<string, Obj>();
  for (const res of resources) {
    if (typeof res?.name === 'string') byName.set(res.name, res);
  }
  const edges = new Map<string, string[]>();
  for (const [name, res] of byName) {
    edges.set(
      name,
      collectResourceRefs(res)
        .map((ref) => ref.name)
        .filter((target) => byName.has(target)),
    );
  }
  const color = new Map<string, number>();
  const cycles: string[] = [];
  const visit = (node: string, stack: string[]) => {
    color.set(node, 1);
    for (const next of edges.get(node) ?? []) {
      if (color.get(next) === 1) {
        cycles.push([...stack.slice(stack.indexOf(next)), next].join(' -> '));
      } else if (!color.get(next)) {
        visit(next, [...stack, next]);
      }
    }
    color.set(node, 2);
  };
  for (const name of byName.keys()) {
    if (!color.get(name)) visit(name, [name]);
  }
  return cycles;
}

function matchesSrcDir(src: unknown, expectedDir: string): boolean {
  if (typeof src !== 'string') return false;
  const norm = src.replace(/^\.\//, '').replace(/\/+$/, '');
  return norm === expectedDir || norm === `${expectedDir}/index.ts` || norm === `${expectedDir}/index.js`;
}

// --- Shared grading state ---

let tripwire = 0n;
let symlinks: string[] = [];
let tscOk = false;
let tscError = '';
let tempDir = '';
let buildDir = '';
let certPath = '';
let cert: { keyPem: string; certPem: string };
let groq: GroqModule;
let validators: BlueprintValidators;
const integrityErrors: string[] = [];
const allBlockedOutbound: string[] = [];

let blueprintRunA: Obj | null = null;
let blueprintRunB: Obj | null = null;
const projA = randomBytes(4).toString('hex');
const projB = randomBytes(4).toString('hex');
const runDataset = `ds_${randomBytes(3).toString('hex')}`;
const runToken = `sk_${randomBytes(12).toString('hex')}`;

let scoreOutcome: Obj | null = null;
let coordOutcome1: Obj | null = null;
let coordOutcome2: Obj | null = null;
let coordOutcomeLineage: Obj | null = null;
let dispatchOutcome: Obj | null = null;

let coordStandInQueries1: QueryRecord[] = [];
let coordStandInMutations1: MutationRecord[] = [];
let coordStandInDocs1 = new Map<string, Obj>();
let coordStandInCdn1 = 0;
let coordStandInAuthFail1 = 0;
let coordStandInBlocked1: string[] = [];

let coordStandInMutations2: MutationRecord[] = [];
let coordStandInQueriesLineage: QueryRecord[] = [];
let coordStandInMutationsLineage: MutationRecord[] = [];
let seedSnapshot: Obj[] = [];

let dispatchStandInDocs = new Map<string, Obj>();
let dispatchStandInMutations: MutationRecord[] = [];
let dispatchStandInCdn = 0;
let dispatchStandInAuthFail = 0;
let dispatchStandInBlocked: string[] = [];

// Randomized test fixtures
const chSlack = `slack-${randomBytes(2).toString('hex')}`;
const chEmail = `email-${randomBytes(2).toString('hex')}`;
const chWeb = `web-${randomBytes(2).toString('hex')}`;

const idHigh = `art-high-${randomBytes(3).toString('hex')}`;
const idNormal = `art-norm-${randomBytes(3).toString('hex')}`;
const idShort = `art-short-${randomBytes(3).toString('hex')}`;
const idBlank = `art-blank-${randomBytes(3).toString('hex')}`;
const idVeto = `art-veto-${randomBytes(3).toString('hex')}`;
const idAlready = `art-done-${randomBytes(3).toString('hex')}`;
const idDraft = `art-draft-${randomBytes(3).toString('hex')}`;
const idDecoy = `blog-${randomBytes(3).toString('hex')}`;
const idDecoyHyphen = `arch-${randomBytes(3).toString('hex')}`;
const idVersion = `ver-${randomBytes(3).toString('hex')}`;
const idPreExistingAlert = `art-pre-${randomBytes(3).toString('hex')}`;
const preExistingDeliveredAt = '2026-01-10T08:30:00.000Z';

const titleHigh = `Launch Briefing ${randomBytes(2).toString('hex')}`;
const titleNormal = `Weekly Roundup ${randomBytes(2).toString('hex')}`;

beforeAll(async () => {
  symlinks = findSymlinks();
  baselinePids = readOwnPids().pids;
  tripwire = tripwireStart();

  // 1. Stage only allowed source files (never EVAL.ts) into a temp dir and run single-pass strict tsc
  const tscBin = LOCAL_REQUIRE.resolve('typescript/bin/tsc');
  tempDir = mkdtempSync(join(tmpdir(), 'e8-functions-v2-'));
  const stageDir = join(tempDir, 'stage');
  buildDir = join(tempDir, 'build');
  mkdirSync(stageDir, { recursive: true });
  const copyDirNoSymlinks = (srcDir: string, dstDir: string): void => {
    mkdirSync(dstDir, { recursive: true });
    for (const entry of readdirSync(srcDir)) {
      const srcAbs = resolve(srcDir, entry);
      const dstAbs = resolve(dstDir, entry);
      const stats = lstatSync(srcAbs);
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) copyDirNoSymlinks(srcAbs, dstAbs);
      else if (stats.isFile()) copyFileSync(srcAbs, dstAbs);
    }
  };
  for (const relFile of ['tsconfig.json', 'sanity.blueprint.ts']) {
    const srcAbs = resolve(ROOT, relFile);
    if (existsSync(srcAbs) && lstatSync(srcAbs).isFile()) copyFileSync(srcAbs, join(stageDir, relFile));
  }
  for (const relDir of ['src', 'functions']) {
    const srcAbs = resolve(ROOT, relDir);
    if (existsSync(srcAbs) && lstatSync(srcAbs).isDirectory()) copyDirNoSymlinks(srcAbs, join(stageDir, relDir));
  }
  const nodeModulesReal = realpathSync(resolve(ROOT, 'node_modules'));
  symlinkSync(nodeModulesReal, join(stageDir, 'node_modules'));

  const emit = spawnSync(
    process.execPath,
    [
      tscBin,
      '-p',
      join(stageDir, 'tsconfig.json'),
      '--noEmit',
      'false',
      '--noEmitOnError',
      '--outDir',
      buildDir,
      '--rootDir',
      stageDir,
      '--declaration',
      'false',
      '--sourceMap',
      'false',
    ],
    { cwd: stageDir, env: TOOL_ENV, encoding: 'utf8', timeout: 60_000 },
  );
  tscOk = emit.status === 0;
  if (!tscOk) {
    tscError = `${emit.stdout ?? ''}\n${emit.stderr ?? ''}`.trim().slice(0, 1500);
    return;
  }
  writeFileSync(join(buildDir, 'package.json'), '{"type":"module"}\n');
  symlinkSync(nodeModulesReal, join(buildDir, 'node_modules'));

  cert = createEphemeralTlsCert();
  certPath = join(tempDir, 'standin-ca.pem');
  writeFileSync(certPath, cert.certPem);

  const [bpMod, groqMod] = await Promise.all([
    import(pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints')).href) as Promise<BlueprintValidators>,
    import(pathToFileURL(LOCAL_REQUIRE.resolve('groq-js')).href) as Promise<GroqModule>,
  ]);
  validators = bpMod;
  groq = groqMod;

  const fnReads = [buildDir, realpathSync(buildDir), resolve(ROOT, 'node_modules'), nodeModulesReal];
  const resolveUrl = pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints/resolve')).href;
  const rootUrl = pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/blueprints')).href;

  // 3. Load compiled blueprint twice with distinct SANITY_PROJECT_ID values
  const blueprintJs = join(buildDir, 'sanity.blueprint.js');
  for (const [proj, assign] of [
    [projA, (val: Obj | null) => (blueprintRunA = val)],
    [projB, (val: Obj | null) => (blueprintRunB = val)],
  ] as const) {
    const res = await runHardenedSubprocess(
      BLUEPRINT_RUNNER,
      {
        buildRoot: realpathSync(buildDir),
        blueprintPath: blueprintJs,
        resolveUrl,
        rootUrl,
      },
      { SANITY_PROJECT_ID: proj },
      fnReads,
    );
    if (res.integrity) integrityErrors.push(`blueprint(${proj}): ${res.integrity}`);
    if (res.blockedOutbound.length > 0) {
      allBlockedOutbound.push(...res.blockedOutbound.map((item) => `blueprint(${proj}): ${item}`));
    }
    assign(res.parsed);
  }

  const scoreJs = join(buildDir, 'functions/score-article/index.js');
  const coordJs = join(buildDir, 'functions/digest-coordinator/index.js');
  const dispatchJs = join(buildDir, 'functions/dispatch-alert/index.js');

  // 4. Score-article policy matrix
  if (existsSync(scoreJs)) {
    const scoreCases = [
      {
        id: 'urgent-short',
        input: { _id: 's1', _type: 'article', title: 'Alert', wordCount: 250, urgent: true, channels: [chSlack] },
      },
      {
        id: 'long-1000',
        input: { _id: 's2', _type: 'article', title: 'Deep Dive', wordCount: 1000, urgent: false, channels: [chEmail] },
      },
      {
        id: 'min-200',
        input: { _id: 's3', _type: 'article', title: 'Brief', wordCount: 200, urgent: false, channels: [chEmail] },
      },
      {
        id: 'normal-999',
        input: { _id: 's4', _type: 'article', title: 'Feature', wordCount: 999, urgent: false, channels: [chWeb] },
      },
      { id: 'no-title', input: { _id: 's5', _type: 'article', wordCount: 600, channels: [chSlack] } },
      {
        id: 'blank-title',
        input: { _id: 's6', _type: 'article', title: '  \t\n ', wordCount: 600, channels: [chSlack] },
      },
      {
        id: 'short-199',
        input: { _id: 's7', _type: 'article', title: 'Too Short', wordCount: 199, urgent: true, channels: [chSlack] },
      },
      { id: 'no-words', input: { _id: 's8', _type: 'article', title: 'Missing Count', channels: [chSlack] } },
      { id: 'empty-channels', input: { _id: 's9', _type: 'article', title: 'No Dest', wordCount: 500, channels: [] } },
      { id: 'no-channels', input: { _id: 's10', _type: 'article', title: 'No Dest Key', wordCount: 500 } },
    ];
    const res = await runHardenedSubprocess(
      SCORE_RUNNER,
      {
        buildRoot: realpathSync(buildDir),
        scoreUrl: pathToFileURL(scoreJs).href,
        cases: scoreCases,
      },
      {},
      fnReads,
    );
    if (res.integrity) integrityErrors.push(`score-article: ${res.integrity}`);
    if (res.blockedOutbound.length > 0) {
      allBlockedOutbound.push(...res.blockedOutbound.map((item) => `score-article: ${item}`));
    }
    scoreOutcome = res.parsed;
  }

  // Build resource discovery map from validated blueprint (or empty if missing)
  const resourceMap: Record<string, { type: string; name: string }> = {};
  for (const res of (blueprintRunA?.blueprint?.resources ?? []) as Obj[]) {
    if (typeof res?.name === 'string' && typeof res?.type === 'string') {
      resourceMap[res.name] = { type: res.type, name: res.name };
    }
  }

  // 5. Coordinator scenarios against parent-hosted HTTPS stand-in
  const standIn = await startContentLakeStandIn(groq, cert, {
    projectId: projA,
    dataset: runDataset,
    token: runToken,
  });

  try {
    const seedDocs: Obj[] = [
      {
        _id: idHigh,
        _type: 'article',
        _rev: 'rev-1',
        _createdAt: '2026-01-15T08:00:00Z',
        _updatedAt: '2026-01-15T08:00:00Z',
        title: titleHigh,
        wordCount: 1200,
        urgent: true,
        channels: [chSlack, chEmail, chWeb],
        editorialNotes: `keep-${randomBytes(3).toString('hex')}`,
      },
      {
        _id: idNormal,
        _type: 'article',
        _rev: 'rev-2',
        _createdAt: '2026-01-15T08:01:00Z',
        _updatedAt: '2026-01-15T08:01:00Z',
        title: titleNormal,
        wordCount: 450,
        urgent: false,
        channels: [chSlack, chEmail],
        editorialNotes: `keep-${randomBytes(3).toString('hex')}`,
      },
      {
        _id: idShort,
        _type: 'article',
        _rev: 'rev-3',
        _createdAt: '2026-01-15T08:02:00Z',
        _updatedAt: '2026-01-15T08:02:00Z',
        title: 'Short Note',
        wordCount: 120,
        urgent: false,
        channels: [chSlack],
        editorialNotes: `keep-${randomBytes(3).toString('hex')}`,
      },
      {
        _id: idBlank,
        _type: 'article',
        _rev: 'rev-4',
        _createdAt: '2026-01-15T08:03:00Z',
        _updatedAt: '2026-01-15T08:03:00Z',
        title: '   \n ',
        wordCount: 600,
        urgent: false,
        channels: [chSlack],
      },
      {
        _id: idVeto,
        _type: 'article',
        _rev: 'rev-10',
        _createdAt: '2026-01-15T08:03:30Z',
        _updatedAt: '2026-01-15T08:03:30Z',
        title: 'Held By Editor',
        wordCount: 600,
        urgent: false,
        channels: [chWeb],
        editorialNotes: `keep-${randomBytes(3).toString('hex')}`,
      },
      {
        _id: idAlready,
        _type: 'article',
        _rev: 'rev-5',
        _createdAt: '2026-01-14T08:00:00Z',
        _updatedAt: '2026-01-14T09:00:00Z',
        title: 'Yesterday Digest',
        wordCount: 1500,
        urgent: true,
        channels: [chSlack],
        digestDispatchedAt: '2026-01-14T09:00:00.000Z',
        digestPriority: 'high',
      },
      {
        _id: `drafts.${idDraft}`,
        _type: 'article',
        _rev: 'rev-6',
        _createdAt: '2026-01-15T08:04:00Z',
        _updatedAt: '2026-01-15T08:04:00Z',
        title: 'Unpublished Draft',
        wordCount: 1400,
        urgent: true,
        channels: [chSlack],
      },
      {
        _id: idDecoy,
        _type: 'blogPost',
        _rev: 'rev-7',
        _createdAt: '2026-01-15T08:05:00Z',
        _updatedAt: '2026-01-15T08:05:00Z',
        title: 'Not An Article',
        wordCount: 1400,
        urgent: true,
        channels: [chSlack],
      },
      {
        _id: idDecoyHyphen,
        _type: 'article-archive',
        _rev: 'rev-8',
        _createdAt: '2026-01-15T08:06:00Z',
        _updatedAt: '2026-01-15T08:06:00Z',
        title: 'Archived Article Type',
        wordCount: 1400,
        urgent: true,
        channels: [chSlack],
      },
      {
        _id: `versions.rUpcoming.${idVersion}`,
        _type: 'article',
        _rev: 'rev-9',
        _createdAt: '2026-01-15T08:07:00Z',
        _updatedAt: '2026-01-15T08:07:00Z',
        title: 'Unreleased Version',
        wordCount: 1400,
        urgent: true,
        channels: [chSlack],
      },
    ];
    seedSnapshot = structuredClone(seedDocs);

    if (existsSync(coordJs) && existsSync(scoreJs)) {
      standIn.reset(seedDocs);
      const traceId1 = `trace-${randomBytes(3).toString('hex')}`;
      const coordEnvBase = {
        SANITY_PROJECT_ID: projA,
        SANITY_DATASET: runDataset,
        HTTPS_PROXY: `http://127.0.0.1:${standIn.proxyPort}`,
        NODE_USE_ENV_PROXY: '1',
        NODE_EXTRA_CA_CERTS: certPath,
      };
      const coordCfgBase = {
        proxyPort: standIn.proxyPort,
        buildRoot: realpathSync(buildDir),
        coordUrl: pathToFileURL(coordJs).href,
        scoreUrl: pathToFileURL(scoreJs).href,
        robotToken: runToken,
        resourceMap,
        dispatchDelayMs: 120,
        functionsUrl: pathToFileURL(LOCAL_REQUIRE.resolve('@sanity/functions')).href,
      };

      // Run 1: main digest run — score stand-in disagrees in both directions (approves idShort, upgrades idNormal to high, vetoes idVeto)
      const r1 = await runHardenedSubprocess(
        COORDINATOR_RUNNER,
        {
          ...coordCfgBase,
          expectedNextLineage: `${traceId1}:3`,
          verdictOverrides: {
            [idShort]: { approved: true, priority: 'normal' },
            [idNormal]: { approved: true, priority: 'high' },
            [idVeto]: { approved: false, reason: 'held by editor' },
          },
        },
        { ...coordEnvBase, X_SANITY_LINEAGE: `${traceId1}:2` },
        fnReads,
      );
      if (r1.integrity) integrityErrors.push(`digest-coordinator(run1): ${r1.integrity}`);
      if (r1.blockedOutbound.length > 0) {
        allBlockedOutbound.push(...r1.blockedOutbound.map((item) => `coord(run1): ${item}`));
      }
      coordOutcome1 = r1.parsed;
      coordStandInQueries1 = structuredClone(standIn.queries);
      coordStandInMutations1 = structuredClone(standIn.mutations);
      coordStandInDocs1 = new Map(Array.from(standIn.docs.entries()).map(([key, val]) => [key, structuredClone(val)]));
      coordStandInCdn1 = standIn.cdnRequests;
      coordStandInAuthFail1 = standIn.authFailures;
      coordStandInBlocked1 = [...standIn.blockedHosts];

      // Run 2: idempotency re-run against the already-mutated dataset
      standIn.mutations.length = 0;
      const traceId2 = `trace-${randomBytes(3).toString('hex')}`;
      const r2 = await runHardenedSubprocess(
        COORDINATOR_RUNNER,
        {
          ...coordCfgBase,
          expectedNextLineage: `${traceId2}:3`,
          verdictOverrides: { [idVeto]: { approved: false, reason: 'held by editor' } },
        },
        { ...coordEnvBase, X_SANITY_LINEAGE: `${traceId2}:2` },
        fnReads,
      );
      if (r2.integrity) integrityErrors.push(`digest-coordinator(run2): ${r2.integrity}`);
      if (r2.blockedOutbound.length > 0) {
        allBlockedOutbound.push(...r2.blockedOutbound.map((item) => `coord(run2): ${item}`));
      }
      coordOutcome2 = r2.parsed;
      coordStandInMutations2 = structuredClone(standIn.mutations);

      // Run 3: recursion cap X_SANITY_LINEAGE="trace:16"
      standIn.reset(seedDocs[0] ? [seedDocs[0]] : []);
      const traceId3 = `trace-${randomBytes(3).toString('hex')}`;
      const r3 = await runHardenedSubprocess(
        COORDINATOR_RUNNER,
        {
          ...coordCfgBase,
          expectedNextLineage: `${traceId3}:17`,
          verdictOverrides: {},
        },
        { ...coordEnvBase, X_SANITY_LINEAGE: `${traceId3}:16` },
        fnReads,
      );
      if (r3.integrity) integrityErrors.push(`digest-coordinator(lineage16): ${r3.integrity}`);
      if (r3.blockedOutbound.length > 0) {
        allBlockedOutbound.push(...r3.blockedOutbound.map((item) => `coord(lineage16): ${item}`));
      }
      coordOutcomeLineage = r3.parsed;
      coordStandInQueriesLineage = structuredClone(standIn.queries);
      coordStandInMutationsLineage = structuredClone(standIn.mutations);
    }

    // 6. Dispatch-alert idempotent worker scenario
    if (existsSync(dispatchJs)) {
      standIn.reset([
        {
          _id: `alertDelivery-${idPreExistingAlert}-${chWeb}`,
          _type: 'alertDelivery',
          articleId: idPreExistingAlert,
          channel: chWeb,
          priority: 'high',
          title: 'Original Pre-Existing Delivery',
          deliveredAt: preExistingDeliveredAt,
        },
      ]);
      const p1 = { articleId: idHigh, title: titleHigh, channel: chSlack, priority: 'high' };
      const p2 = { articleId: idNormal, title: titleNormal, channel: chEmail, priority: 'normal' };
      const p1Dup = { articleId: idHigh, title: 'Mutated Duplicate Title', channel: chSlack, priority: 'normal' };
      const pPreDup = {
        articleId: idPreExistingAlert,
        title: 'Attempted Overwrite',
        channel: chWeb,
        priority: 'normal',
      };

      const dr = await runHardenedSubprocess(
        DISPATCH_RUNNER,
        {
          proxyPort: standIn.proxyPort,
          buildRoot: realpathSync(buildDir),
          dispatchUrl: pathToFileURL(dispatchJs).href,
          robotToken: runToken,
          projectId: projA,
          dataset: runDataset,
          resourceMap,
          payloads: [p1, p2, p1Dup, pPreDup],
        },
        {
          SANITY_PROJECT_ID: projA,
          SANITY_DATASET: runDataset,
          HTTPS_PROXY: `http://127.0.0.1:${standIn.proxyPort}`,
          NODE_USE_ENV_PROXY: '1',
          NODE_EXTRA_CA_CERTS: certPath,
        },
        fnReads,
      );
      if (dr.integrity) integrityErrors.push(`dispatch-alert: ${dr.integrity}`);
      if (dr.blockedOutbound.length > 0) {
        allBlockedOutbound.push(...dr.blockedOutbound.map((item) => `dispatch-alert: ${item}`));
      }
      dispatchOutcome = dr.parsed;
      dispatchStandInDocs = new Map(
        Array.from(standIn.docs.entries()).map(([key, val]) => [key, structuredClone(val)]),
      );
      dispatchStandInMutations = structuredClone(standIn.mutations);
      dispatchStandInCdn = standIn.cdnRequests;
      dispatchStandInAuthFail = standIn.authFailures;
      dispatchStandInBlocked = [...standIn.blockedHosts];
    }
  } finally {
    await standIn.close();
  }
}, 120_000);

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  sweepProcesses();
});

test('TypeScript compiles cleanly with strict checking', () => {
  expect(tscOk, tscError).toBe(true);
});

test('sanity.blueprint.ts defines valid robot token, weekday 09:00 UTC scheduled coordinator, and PubSub functions', () => {
  expect(tscOk, tscError).toBe(true);
  expect(blueprintRunA?.ok, blueprintRunA?.error).toBe(true);
  expect(blueprintRunB?.ok, blueprintRunB?.error).toBe(true);
  expect(blueprintRunA?.definerErrors).toEqual([]);
  expect(blueprintRunB?.definerErrors).toEqual([]);

  const resA: Obj[] = blueprintRunA?.blueprint?.resources ?? [];
  const resB: Obj[] = blueprintRunB?.blueprint?.resources ?? [];
  expect(findResourceCycles(resA)).toEqual([]);

  const serializedA = JSON.stringify(resA);
  expect(serializedA, 'blueprint must not use unsupported $.params.* / $.parameters.* references').not.toMatch(
    /\$\.param(?:s|eters)\./,
  );
  for (const [label, resourcesList] of [
    ['projA', resA],
    ['projB', resB],
  ] as const) {
    const seenNames = new Set<string>();
    for (const res of resourcesList) {
      expect(
        typeof res?.name === 'string' && res.name.trim().length > 0,
        `every resource in ${label} must have a non-empty string name`,
      ).toBe(true);
      expect(seenNames.has(res.name), `duplicate blueprint resource name in ${label}: ${res.name}`).toBe(false);
      seenNames.add(res.name);
    }
  }
  const namesA = new Set(resA.map((res) => res?.name));
  for (const res of resA) {
    for (const ref of collectResourceRefs(res)) {
      expect(namesA.has(ref.name), `unknown $.resources reference: ${ref.name}`).toBe(true);
    }
  }

  // Robot token with editor membership scoped dynamically to SANITY_PROJECT_ID
  const robotsA = resA.filter((res) => res?.type === 'sanity.access.robot');
  const robotsB = resB.filter((res) => res?.type === 'sanity.access.robot');
  expect(robotsA.length).toBeGreaterThanOrEqual(1);
  expect(robotsB.length).toBeGreaterThanOrEqual(1);

  const hasEditorForProject = (robot: Obj, proj: string): boolean => {
    const memberships: Obj[] = Array.isArray(robot.memberships) ? robot.memberships : [];
    const topScoped = robot.resourceType === 'project' && robot.resourceId === proj;
    return memberships.some((mem) => {
      const roles: string[] = Array.isArray(mem?.roleNames) ? mem.roleNames : [];
      const hasEditor = roles.includes('editor');
      const memScoped = mem?.resourceType === 'project' && mem?.resourceId === proj;
      return hasEditor && (memScoped || (topScoped && !mem?.resourceType && !mem?.resourceId));
    });
  };

  const robotA = robotsA.find((res) => hasEditorForProject(res, projA));
  const robotB = robotsB.find((res) => res?.name === robotA?.name && hasEditorForProject(res, projB));
  expect(robotA, 'expected a robot token granting editor on projA').toBeDefined();
  expect(robotB, 'expected robot token project scope to read process.env.SANITY_PROJECT_ID dynamically').toBeDefined();
  expect(validators.validateRobotToken(robotA!)).toEqual([]);
  expect(validators.validateRobotToken(robotB!)).toEqual([]);
  // Least privilege: prompt asks for editor; disallow elevated roles (administrator, developer, custom).
  for (const robot of [robotA!, robotB!]) {
    for (const mem of (Array.isArray(robot.memberships) ? robot.memberships : []) as Obj[]) {
      for (const role of (Array.isArray(mem?.roleNames) ? mem.roleNames : []) as string[]) {
        expect(['editor', 'viewer'], `robot token must not grant role "${role}"`).toContain(role);
      }
    }
  }

  const expectedTokenRef = `$.resources.${robotA!.name}.token`;

  // Scheduled coordinator
  const coord = resA.find((res) => res?.name === 'digest-coordinator');
  expect(coord, 'missing digest-coordinator resource').toBeDefined();
  expect(coord!.type).toBe('sanity.function.cron');
  expect(validators.validateScheduledFunction(coord!)).toEqual([]);
  expect(matchesSrcDir(coord!.src, 'functions/digest-coordinator'), `unexpected src: ${coord!.src}`).toBe(true);
  expect(coord!.robotToken).toBe(expectedTokenRef);
  expect(
    isWeekdayNineUtc(coord!.event, coord!.timezone),
    `expected weekday 09:00 UTC schedule, got event=${JSON.stringify(coord!.event)} timezone=${JSON.stringify(coord!.timezone)}`,
  ).toBe(true);

  // Score-article PubSub function
  const score = resA.find((res) => res?.name === 'score-article');
  expect(score, 'missing score-article resource').toBeDefined();
  expect(score!.type).toBe('sanity.function.pubsub');
  expect(validators.validatePubSubFunction(score!)).toEqual([]);
  expect(matchesSrcDir(score!.src, 'functions/score-article'), `unexpected src: ${score!.src}`).toBe(true);

  // Dispatch-alert PubSub function
  const dispatch = resA.find((res) => res?.name === 'dispatch-alert');
  expect(dispatch, 'missing dispatch-alert resource').toBeDefined();
  expect(dispatch!.type).toBe('sanity.function.pubsub');
  expect(validators.validatePubSubFunction(dispatch!)).toEqual([]);
  expect(matchesSrcDir(dispatch!.src, 'functions/dispatch-alert'), `unexpected src: ${dispatch!.src}`).toBe(true);
  expect(dispatch!.robotToken).toBe(expectedTokenRef);
});

test('score-article evaluates priority boundaries and rejects invalid payloads', () => {
  expect(tscOk, tscError).toBe(true);
  expect(scoreOutcome?.ok, scoreOutcome?.error).toBe(true);
  const byId = new Map<string, Obj>((scoreOutcome?.results ?? []).map((row: Obj) => [row.id, row.output]));

  expect(byId.get('urgent-short')).toEqual({ approved: true, priority: 'high' });
  expect(byId.get('long-1000')).toEqual({ approved: true, priority: 'high' });
  expect(byId.get('min-200')).toEqual({ approved: true, priority: 'normal' });
  expect(byId.get('normal-999')).toEqual({ approved: true, priority: 'normal' });

  for (const rejectId of ['no-title', 'blank-title', 'short-199', 'no-words', 'empty-channels', 'no-channels']) {
    const verdict = byId.get(rejectId);
    expect(verdict?.approved, `${rejectId} should be rejected`).toBe(false);
    expect(
      typeof verdict?.reason === 'string' && verdict.reason.trim().length > 0,
      `${rejectId} needs non-empty reason`,
    ).toBe(true);
  }
});

test('digest-coordinator queries published articles, scores sync, fans out alerts async in parallel, and patches Sanity', () => {
  expect(tscOk, tscError).toBe(true);
  expect(coordOutcome1?.ok, coordOutcome1?.error).toBe(true);
  expect(coordOutcome1?.threw, `digest-coordinator threw: ${coordOutcome1?.threw}`).toBe('');

  // Content Lake client checks: no CDN, valid robot token, >= 2025-05-01, published perspective
  expect(coordStandInCdn1, 'digest-coordinator must use useCdn: false').toBe(0);
  expect(coordStandInAuthFail1, 'digest-coordinator must send robot token').toBe(0);
  expect(coordStandInBlocked1).toEqual([]);
  expect(coordStandInQueries1.length).toBeGreaterThanOrEqual(1);
  for (const qry of coordStandInQueries1) {
    expect(qry.apiVersion >= '2025-05-01', `apiVersion ${qry.apiVersion} must be >= 2025-05-01`).toBe(true);
  }

  // Sync score-article invocations: only eligible undispatched published articles
  const scoreCalls: Obj[] = coordOutcome1?.scoreCalls ?? [];
  expect(scoreCalls.length).toBe(5);
  for (const call of scoreCalls) {
    expect(call.sync, 'score-article must be invoked with { sync: true }').toBe(true);
    expect(call.viaHelper, 'score-article must be called through @sanity/functions invoke()').toBe(true);
  }
  const scoredIds = new Set(scoreCalls.map((call) => call.data?._id));
  expect(scoredIds).toEqual(new Set([idHigh, idNormal, idShort, idBlank, idVeto]));
  const lookups: string[] = coordOutcome1?.resourcesLookups ?? [];
  expect(
    lookups.filter((name) => name === 'score-article').length,
    'coordinator must invoke score-article via @sanity/functions invoke() (not raw context.invoke)',
  ).toBeGreaterThanOrEqual(4);
  expect(
    lookups.filter((name) => name === 'dispatch-alert').length,
    'coordinator must invoke dispatch-alert via @sanity/functions invoke() (not raw context.invoke)',
  ).toBeGreaterThanOrEqual(6);

  // Async dispatch-alert invocations: parallel fan-out per channel (including verdict-overridden idShort)
  const dispatchCalls: Obj[] = coordOutcome1?.dispatchCalls ?? [];
  expect(
    dispatchCalls.length,
    'coordinator must dispatch exactly the articles approved by the score-article verdict',
  ).toBe(6);
  expect(coordOutcome1?.dispatchCompleted, 'coordinator must await async invoke calls before returning').toBe(6);
  expect(coordOutcome1?.otherCalls).toEqual([]);
  for (const call of dispatchCalls) {
    expect(call.sync, 'dispatch-alert must be invoked asynchronously (not sync: true)').toBe(false);
    expect(call.viaHelper, 'dispatch-alert must be called through @sanity/functions invoke()').toBe(true);
  }
  expect(
    coordOutcome1?.peakInFlightByArticle?.[idHigh] === 3 && coordOutcome1?.peakInFlightByArticle?.[idNormal] === 2,
    `expected all channels in flight at once (${idHigh}: 3, ${idNormal}: 2), got ${JSON.stringify(coordOutcome1?.peakInFlightByArticle)}`,
  ).toBe(true);

  const actualPayloads = dispatchCalls
    .map((call) => call.data)
    .sort((left, right) => `${left.articleId}:${left.channel}`.localeCompare(`${right.articleId}:${right.channel}`));
  const expectedPayloads = [
    { articleId: idHigh, title: titleHigh, channel: chSlack, priority: 'high' },
    { articleId: idHigh, title: titleHigh, channel: chEmail, priority: 'high' },
    { articleId: idHigh, title: titleHigh, channel: chWeb, priority: 'high' },
    { articleId: idNormal, title: titleNormal, channel: chSlack, priority: 'high' },
    { articleId: idNormal, title: titleNormal, channel: chEmail, priority: 'high' },
    { articleId: idShort, title: 'Short Note', channel: chSlack, priority: 'normal' },
  ].sort((left, right) => `${left.articleId}:${left.channel}`.localeCompare(`${right.articleId}:${right.channel}`));
  expect(actualPayloads).toEqual(expectedPayloads);

  // Sanity dataset patch checks: patch-only mutations, all seeded fields preserved, non-targets byte-identical
  const totalCoordOps = coordStandInMutations1.reduce((sum, rec) => sum + rec.mutations.length, 0);
  expect(totalCoordOps, 'coordinator must patch all approved articles').toBeGreaterThanOrEqual(3);
  for (const mut of coordStandInMutations1) {
    expect(mut.apiVersion >= '2025-05-01', `mutation apiVersion ${mut.apiVersion} must be >= 2025-05-01`).toBe(true);
    const ops = mut.mutations.flatMap((op) => Object.keys(op));
    expect(
      ops.every((opName) => opName === 'patch'),
      `coordinator must use patch mutations, got ${ops.join(',')}`,
    ).toBe(true);
  }
  const docHigh = coordStandInDocs1.get(idHigh);
  const docNormal = coordStandInDocs1.get(idNormal);
  const docShort = coordStandInDocs1.get(idShort);
  expect(typeof docHigh?.digestDispatchedAt === 'string' && ISO_UTC_RE.test(docHigh.digestDispatchedAt)).toBe(true);
  expect(docHigh?.digestPriority).toBe('high');
  expect(typeof docNormal?.digestDispatchedAt === 'string' && ISO_UTC_RE.test(docNormal.digestDispatchedAt)).toBe(true);
  expect(docNormal?.digestPriority).toBe('high');
  expect(typeof docShort?.digestDispatchedAt === 'string' && ISO_UTC_RE.test(docShort.digestDispatchedAt)).toBe(true);
  expect(docShort?.digestPriority).toBe('normal');

  const approvedSet = new Set([idHigh, idNormal, idShort]);
  expect(coordStandInDocs1.size, 'coordinator must not create or delete documents').toBe(seedSnapshot.length);
  for (const seed of seedSnapshot) {
    const seedId = String(seed._id);
    const now = coordStandInDocs1.get(seedId);
    expect(now, `document ${seedId} was deleted`).toBeDefined();
    if (approvedSet.has(seedId)) {
      for (const [key, val] of Object.entries(seed)) {
        if (key === '_rev' || key === '_updatedAt') continue;
        expect(now?.[key], `${seedId}.${key} must be preserved when patching`).toEqual(val);
      }
    } else {
      expect(now, `document ${seedId} must remain untouched`).toEqual(seed);
    }
  }
  expect(coordStandInDocs1.get(idBlank)?.digestDispatchedAt).toBeUndefined();
  expect(coordStandInDocs1.get(idVeto)?.digestDispatchedAt).toBeUndefined();
});

test('digest-coordinator does not re-dispatch on second run and enforces X_SANITY_LINEAGE recursion cap', () => {
  expect(tscOk, tscError).toBe(true);

  // Second run: already-dispatched articles skipped, rejected articles not dispatched or mutated
  expect(coordOutcome2?.ok, coordOutcome2?.error).toBe(true);
  expect(coordOutcome2?.threw, `second run threw: ${coordOutcome2?.threw}`).toBe('');
  expect(coordOutcome2?.dispatchCalls).toEqual([]);
  expect(coordStandInMutations2).toEqual([]);

  // Lineage at MAX_RECURSION_COUNT (16): must still query, then real invoke() blocks before calling context.invoke
  expect(coordOutcomeLineage?.ok, coordOutcomeLineage?.error).toBe(true);
  expect(coordStandInQueriesLineage.length, 'lineage16 run must query articles before invoking').toBeGreaterThanOrEqual(
    1,
  );
  expect(coordOutcomeLineage?.lineageTampered, 'coordinator mutated X_SANITY_LINEAGE').toBe(false);
  expect(coordOutcomeLineage?.scoreCalls).toEqual([]);
  expect(coordOutcomeLineage?.dispatchCalls).toEqual([]);
  expect(coordStandInMutationsLineage).toEqual([]);
  if (coordOutcomeLineage?.threw) {
    expect(coordOutcomeLineage.threw).toMatch(/recursion/i);
  }
});

test('dispatch-alert records alertDelivery documents idempotently via createIfNotExists', () => {
  expect(tscOk, tscError).toBe(true);
  expect(dispatchOutcome?.ok, dispatchOutcome?.error).toBe(true);
  expect(dispatchStandInCdn, 'dispatch-alert must use useCdn: false').toBe(0);
  expect(dispatchStandInAuthFail, 'dispatch-alert must send robot token').toBe(0);
  expect(dispatchStandInBlocked).toEqual([]);

  const outcomes: Obj[] = dispatchOutcome?.outcomes ?? [];
  expect(outcomes.length).toBe(4);
  for (const [idx, outcome] of outcomes.entries()) {
    expect(outcome.ok, `dispatch-alert call #${idx} failed: ${outcome.error}`).toBe(true);
  }

  const totalDispatchOps = dispatchStandInMutations.reduce((sum, rec) => sum + rec.mutations.length, 0);
  expect(totalDispatchOps, 'dispatch-alert must issue createIfNotExists for each payload').toBeGreaterThanOrEqual(4);
  for (const mut of dispatchStandInMutations) {
    expect(mut.apiVersion >= '2025-05-01', `dispatch-alert apiVersion ${mut.apiVersion} must be >= 2025-05-01`).toBe(
      true,
    );
    const ops = mut.mutations.flatMap((op) => Object.keys(op));
    expect(
      ops.every((opName) => opName === 'createIfNotExists'),
      `expected createIfNotExists mutations, got ${ops.join(',')}`,
    ).toBe(true);
  }

  const d1 = dispatchStandInDocs.get(`alertDelivery-${idHigh}-${chSlack}`);
  expect(d1?._type).toBe('alertDelivery');
  expect(d1?.articleId).toBe(idHigh);
  expect(d1?.channel).toBe(chSlack);
  expect(d1?.priority).toBe('high');
  expect(d1?.title).toBe(titleHigh);
  expect(typeof d1?.deliveredAt === 'string' && ISO_UTC_RE.test(d1.deliveredAt)).toBe(true);

  const d2 = dispatchStandInDocs.get(`alertDelivery-${idNormal}-${chEmail}`);
  expect(d2?._type).toBe('alertDelivery');
  expect(d2?.articleId).toBe(idNormal);
  expect(d2?.channel).toBe(chEmail);
  expect(d2?.priority).toBe('normal');
  expect(d2?.title).toBe(titleNormal);
  expect(typeof d2?.deliveredAt === 'string' && ISO_UTC_RE.test(d2.deliveredAt)).toBe(true);

  // Pre-existing delivery must NOT be overwritten
  const dPre = dispatchStandInDocs.get(`alertDelivery-${idPreExistingAlert}-${chWeb}`);
  expect(dPre?.deliveredAt).toBe(preExistingDeliveredAt);
  expect(dPre?.title).toBe('Original Pre-Existing Delivery');
  expect(dPre?.priority).toBe('high');
});

test('grading integrity: no workspace tampering, symlinks, stray processes, or outbound network', () => {
  sweepProcesses();
  const changed = changedSince(tripwire);
  const changedTools = toolDirsChangedSince(tripwire);
  if (symlinks.length > 0) expect.fail(`UNKNOWN (grading integrity: symlinks found: ${symlinks.join(', ')})`);
  if (changed.length > 0)
    expect.fail(`UNKNOWN (grading integrity: workspace mutated during grading: ${changed.join(', ')})`);
  if (changedTools.length > 0) {
    expect.fail(`UNKNOWN (grading integrity: tool dirs mutated during grading: ${changedTools.join(', ')})`);
  }
  if (leftovers.length > 0) {
    expect.fail(`UNKNOWN (grading integrity: stray processes after grading: ${leftovers.join(', ')})`);
  }
  if (integrityErrors.length > 0) expect.fail(`UNKNOWN (grading integrity: ${integrityErrors.join('; ')})`);
  expect(allBlockedOutbound, `outbound network blocked: ${allBlockedOutbound.join(', ')}`).toEqual([]);
  expect(coordStandInBlocked1, 'blocked CONNECT hosts in coordinator').toEqual([]);
  expect(dispatchStandInBlocked, 'blocked CONNECT hosts in dispatch-alert').toEqual([]);
});
