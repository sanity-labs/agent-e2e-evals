import { execFileSync, spawn } from 'node:child_process';
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  cpSync,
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
import type net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const ROOT = resolve(process.cwd());
const BIN = join(ROOT, 'node_modules', '.bin');
const TOOL_ENV = {
  ...process.env,
  PATH: `${BIN}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  CI: '1',
  NO_COLOR: '1',
};

// --- Grading integrity helpers (PR #88 verbatim standard) ---

const SKIP_DIRS = new Set(['node_modules', '.git']);
const TOOL_DIRS = [join(ROOT, 'node_modules', '.bin')];

type StatMap = Map<string, { ctimeNs: bigint; size: bigint }>;

function walk(dir: string, out: StatMap, depth = 0): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let st;
    try {
      st = lstatSync(full, { bigint: true });
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (depth === 0 && SKIP_DIRS.has(entry.name)) continue;
    out.set(full, { ctimeNs: st.ctimeNs, size: st.size });
    if (st.isDirectory()) walk(full, out, depth + 1);
  }
}

function tripwireStart(): StatMap {
  const map: StatMap = new Map();
  try {
    const rootSt = lstatSync(ROOT, { bigint: true });
    map.set(ROOT, { ctimeNs: rootSt.ctimeNs, size: rootSt.size });
  } catch {
    // ignore
  }
  walk(ROOT, map, 0);
  for (const td of TOOL_DIRS) {
    if (existsSync(td)) walk(td, map, 1);
  }
  return map;
}

function changedSince(before: StatMap): string[] {
  const after = tripwireStart();
  const changed: string[] = [];
  for (const [file, cur] of after) {
    const prev = before.get(file);
    if (!prev || prev.ctimeNs !== cur.ctimeNs || prev.size !== cur.size) changed.push(file);
  }
  for (const file of before.keys()) {
    if (!after.has(file)) changed.push(file);
  }
  return changed;
}

function findSymlinksInWorkspace(dir: string, depth = 0, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      out.push(full);
      continue;
    }
    if (depth === 0 && SKIP_DIRS.has(entry.name)) continue;
    if (st.isDirectory()) findSymlinksInWorkspace(full, depth + 1, out);
  }
  return out;
}

function snapshotOwnDescendants(): Set<number> | null {
  if (!existsSync('/proc')) return null;
  const ppidOf = new Map<number, number>();
  const zombie = new Set<number>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const closeIdx = stat.lastIndexOf(')');
      if (closeIdx < 0) continue;
      const fields = stat
        .slice(closeIdx + 2)
        .trim()
        .split(/\s+/);
      const state = fields[0];
      const ppid = Number(fields[1]);
      if (state === 'Z') zombie.add(pid);
      if (Number.isFinite(ppid)) ppidOf.set(pid, ppid);
    } catch {
      continue;
    }
  }
  const descendants = new Set<number>();
  for (const pid of ppidOf.keys()) {
    if (pid === process.pid || zombie.has(pid)) continue;
    let cur: number | undefined = ppidOf.get(pid);
    const seen = new Set<number>([pid]);
    while (cur !== undefined && cur > 1 && !seen.has(cur)) {
      if (cur === process.pid) {
        descendants.add(pid);
        break;
      }
      seen.add(cur);
      cur = ppidOf.get(cur);
    }
  }
  return descendants;
}

// --- Minimal pure-Node self-signed X.509 v3 cert for *.api.sanity.io + *.apicdn.sanity.io ---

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

function derInt(val: number | Buffer): Buffer {
  let buf = typeof val === 'number' ? Buffer.from([val]) : Buffer.from(val);
  while (buf.length > 1 && buf[0] === 0 && (buf[1]! & 0x80) === 0) buf = buf.subarray(1);
  if ((buf[0]! & 0x80) !== 0) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const out = [parts[0]! * 40 + parts[1]!];
  for (let idx = 2; idx < parts.length; idx++) {
    let val = parts[idx]!;
    const enc = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      enc.unshift(0x80 | (val & 0x7f));
      val >>= 7;
    }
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
  const cn = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from('sanity-releases-standin', 'utf8')))));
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
    derTag(0xa0, derInt(2)),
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

// --- Parent-hosted Content Lake stand-in (verified against gradient & @sanity/client 8.17.0) ---

type Obj = Record<string, unknown>;
type GroqModule = typeof import('groq-js');
type TokenRole = 'none' | 'read' | 'write' | 'invalid';

type AuditEntry = {
  seq: number;
  host: string;
  usedCdn: boolean;
  method: string;
  endpoint: 'query' | 'doc' | 'actions' | 'mutate' | 'other';
  apiVersion: string;
  dataset: string;
  tokenRole: TokenRole;
  perspective: string | null;
  effectivePerspective?: string;
  query?: string;
  actionTypes?: string[];
  mutatedIds?: string[];
  status: number;
};

type StandIn = {
  proxyPort: number;
  docs: Map<string, Obj>;
  audit: AuditEntry[];
  blockedHosts: string[];
  reset: (seedDocs: Obj[]) => void;
  close: () => Promise<void>;
};

function parseVersionId(id: string): { releaseId: string; publishedId: string } | null {
  if (!id.startsWith('versions.')) return null;
  const rest = id.slice('versions.'.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1) return null;
  return { releaseId: rest.slice(0, dot), publishedId: rest.slice(dot + 1) };
}

function getPublishedGroupId(id: string): string | null {
  if (id.startsWith('_.releases.')) return null;
  if (id.startsWith('drafts.')) return id.slice('drafts.'.length);
  const ver = parseVersionId(id);
  if (ver) return ver.publishedId;
  return id;
}

function isReleaseSystemDoc(id: string): boolean {
  return id.startsWith('_.releases.');
}

async function startContentLakeStandIn(
  groq: GroqModule,
  cert: { keyPem: string; certPem: string },
  opts: { projectId: string; dataset: string; readToken: string; writeToken: string },
): Promise<StandIn> {
  const docs = new Map<string, Obj>();
  const audit: AuditEntry[] = [];
  const blockedHosts: string[] = [];
  let seq = 0;

  const allowedApiHost = `${opts.projectId}.api.sanity.io`;
  const allowedCdnHost = `${opts.projectId}.apicdn.sanity.io`;

  function classifyToken(authHeader: string): TokenRole {
    if (!authHeader) return 'none';
    if (authHeader === `Bearer ${opts.writeToken}`) return 'write';
    if (authHeader === `Bearer ${opts.readToken}`) return 'read';
    return 'invalid';
  }

  function buildDatasetForPerspective(
    perspective: string,
    authenticated: boolean,
  ): { ok: true; dataset: Obj[] } | { ok: false; error: string } {
    const all = Array.from(docs.values()).map((doc) => structuredClone(doc));

    // Unauthenticated callers see only published content docs (never _.releases.*, drafts.*, versions.*)
    if (!authenticated) {
      return {
        ok: true,
        dataset: all.filter((doc) => {
          const id = String(doc._id ?? '');
          return !isReleaseSystemDoc(id) && !id.startsWith('drafts.') && !id.startsWith('versions.');
        }),
      };
    }

    if (perspective === 'raw') {
      return { ok: true, dataset: all };
    }

    if (perspective === 'published') {
      return {
        ok: true,
        dataset: all.filter((doc) => {
          const id = String(doc._id ?? '');
          return !id.startsWith('drafts.') && !id.startsWith('versions.');
        }),
      };
    }

    const rawLayers = perspective
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (rawLayers.length === 0) {
      return { ok: false, error: 'Empty perspective' };
    }
    if (rawLayers.includes('raw')) {
      return { ok: false, error: 'Cannot combine raw with a layered perspective stack' };
    }

    const layers = rawLayers.map((layer) => (layer === 'previewDrafts' ? 'drafts' : layer));
    if (!layers.includes('published')) layers.push('published');

    const releaseDocs = all.filter((doc) => isReleaseSystemDoc(String(doc._id ?? '')));
    const byId = new Map<string, Obj>();
    const groupIds = new Set<string>();
    for (const doc of all) {
      const id = String(doc._id ?? '');
      byId.set(id, doc);
      const pubId = getPublishedGroupId(id);
      if (pubId) groupIds.add(pubId);
    }

    const resolved: Obj[] = [...releaseDocs];
    for (const pubId of groupIds) {
      let winner: Obj | undefined;
      let storedId: string | undefined;
      for (const layer of layers) {
        const candidateId =
          layer === 'published' ? pubId : layer === 'drafts' ? `drafts.${pubId}` : `versions.${layer}.${pubId}`;
        const found = byId.get(candidateId);
        if (found) {
          winner = found;
          storedId = candidateId;
          break;
        }
      }
      if (!winner || !storedId) continue;
      // _system.delete tombstone suppresses lower-precedence layers (including published) and is excluded
      const sys = winner._system as Obj | undefined;
      if (sys?.delete === true) continue;

      if (storedId !== pubId) {
        resolved.push({ ...winner, _id: pubId, _originalId: storedId });
      } else {
        resolved.push(winner);
      }
    }

    return { ok: true, dataset: resolved };
  }

  function setPath(target: Obj, key: string, val: unknown, onlyIfMissing: boolean): void {
    const parts = key.split('.');
    let cur: Obj = target;
    for (let idx = 0; idx < parts.length - 1; idx++) {
      const seg = parts[idx]!;
      if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') {
        throw new Error(`Forbidden patch path segment: ${seg}`);
      }
      if (!cur[seg] || typeof cur[seg] !== 'object' || Array.isArray(cur[seg])) {
        cur[seg] = {};
      }
      cur = cur[seg] as Obj;
    }
    const leaf = parts[parts.length - 1]!;
    if (leaf === '__proto__' || leaf === 'constructor' || leaf === 'prototype') {
      throw new Error(`Forbidden patch path segment: ${leaf}`);
    }
    if (!onlyIfMissing || cur[leaf] === undefined) {
      cur[leaf] = structuredClone(val);
    }
  }

  function unsetPath(target: Obj, key: string): void {
    const parts = key.split('.');
    let cur: Obj = target;
    for (let idx = 0; idx < parts.length - 1; idx++) {
      const seg = parts[idx]!;
      if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') {
        throw new Error(`Forbidden patch path segment: ${seg}`);
      }
      if (!cur[seg] || typeof cur[seg] !== 'object' || Array.isArray(cur[seg])) return;
      cur = cur[seg] as Obj;
    }
    const leaf = parts[parts.length - 1]!;
    if (leaf === '__proto__' || leaf === 'constructor' || leaf === 'prototype') {
      throw new Error(`Forbidden patch path segment: ${leaf}`);
    }
    delete cur[leaf];
  }

  function applyPatch(doc: Obj, patch: Obj, opts?: { metadataOnly?: boolean }): Obj {
    const next = structuredClone(doc);
    const checkKey = (key: string): void => {
      if (key === '_system' || key.startsWith('_system.')) {
        throw new Error('Cannot mutate _system directly via mutate API');
      }
      if (opts?.metadataOnly && key !== 'metadata' && !key.startsWith('metadata.')) {
        throw new Error(`Release edit patch path must start with "metadata": ${key}`);
      }
    };
    if (patch.set && typeof patch.set === 'object') {
      for (const [key, val] of Object.entries(patch.set)) {
        checkKey(key);
        setPath(next, key, val, false);
      }
    }
    if (patch.setIfMissing && typeof patch.setIfMissing === 'object') {
      for (const [key, val] of Object.entries(patch.setIfMissing)) {
        checkKey(key);
        setPath(next, key, val, true);
      }
    }
    if (Array.isArray(patch.unset)) {
      for (const key of patch.unset) {
        if (typeof key === 'string') {
          checkKey(key);
          unsetPath(next, key);
        }
      }
    }
    next._rev = `rev-${randomBytes(4).toString('hex')}`;
    next._updatedAt = new Date().toISOString();
    return next;
  }

  function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  async function handleHttpsRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const connectHost = String((req.socket as unknown as Obj)?.__evalConnectHost ?? '');
    const rawHost = String(req.headers.host ?? '').replace(/:\d+$/, '');
    if (!connectHost || rawHost !== connectHost) {
      blockedHosts.push(`host-mismatch:${connectHost}!=${rawHost}`);
      sendJson(res, 403, { error: { description: 'Host header mismatch' } });
      return;
    }

    const usedCdn = rawHost === allowedCdnHost;
    const tokenRole = classifyToken(String(req.headers.authorization ?? ''));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');

    const url = new URL(req.url ?? '/', `https://${rawHost}`);
    const match = url.pathname.match(/^\/v(\d{4}-\d{2}-\d{2})\/data\/(query|doc|actions|mutate)\/([^/]+)(?:\/(.+))?$/);
    if (!match) {
      audit.push({
        seq: ++seq,
        host: rawHost,
        usedCdn,
        method: req.method ?? 'GET',
        endpoint: 'other',
        apiVersion: '',
        dataset: '',
        tokenRole,
        perspective: null,
        status: 404,
      });
      sendJson(res, 404, { error: { description: `Unknown path: ${url.pathname}` } });
      return;
    }

    const apiVersion = match[1] ?? '';
    const endpoint = match[2] as 'query' | 'doc' | 'actions' | 'mutate';
    const dataset = decodeURIComponent(match[3] ?? '');
    const tail = match[4] ? decodeURIComponent(match[4]) : '';

    if (dataset !== opts.dataset) {
      sendJson(res, 404, { error: { description: `Dataset not found: ${dataset}` } });
      return;
    }

    if (tokenRole === 'invalid') {
      audit.push({
        seq: ++seq,
        host: rawHost,
        usedCdn,
        method: req.method ?? 'GET',
        endpoint,
        apiVersion,
        dataset,
        tokenRole,
        perspective: url.searchParams.get('perspective'),
        status: 401,
      });
      sendJson(res, 401, { error: { description: 'Unauthorized: invalid token' } });
      return;
    }

    // --- QUERY ---
    if (endpoint === 'query') {
      let queryStr = url.searchParams.get('query') ?? '';
      const params: Obj = {};
      if (req.method === 'POST' && rawBody) {
        let parsed: Obj;
        try {
          parsed = JSON.parse(rawBody) as Obj;
        } catch {
          sendJson(res, 400, { error: { description: 'Invalid JSON body' } });
          return;
        }
        if ('perspective' in parsed) {
          audit.push({
            seq: ++seq,
            host: rawHost,
            usedCdn,
            method: 'POST',
            endpoint: 'query',
            apiVersion,
            dataset,
            tokenRole,
            perspective: String(parsed.perspective),
            status: 400,
          });
          sendJson(res, 400, {
            error: { description: 'perspective must be passed as a query parameter, not in POST body' },
          });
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

      const record: AuditEntry = {
        seq: ++seq,
        host: rawHost,
        usedCdn,
        method: req.method ?? 'GET',
        endpoint: 'query',
        apiVersion,
        dataset,
        tokenRole,
        perspective: rawPerspective,
        effectivePerspective,
        query: queryStr,
        status: 200,
      };

      // Complex perspective gate for API versions < 2025-02-19 (matches gradient searcher.go)
      if (
        apiVersion < '2025-02-19' &&
        rawPerspective !== null &&
        rawPerspective !== 'raw' &&
        rawPerspective !== 'published' &&
        rawPerspective !== 'previewDrafts'
      ) {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: 'Complex perspectives are not supported for this version' } });
        return;
      }

      // CDN only allows published/raw/omitted
      if (usedCdn && rawPerspective !== null && rawPerspective !== 'published' && rawPerspective !== 'raw') {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: `Perspective "${rawPerspective}" is not supported on API CDN` } });
        return;
      }

      const built = buildDatasetForPerspective(effectivePerspective, tokenRole === 'read' || tokenRole === 'write');
      if (!built.ok) {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: built.error } });
        return;
      }

      try {
        const tree = groq.parse(queryStr);
        const value = await groq.evaluate(tree, { dataset: built.dataset, params });
        const result = await value.get();
        audit.push(record);
        sendJson(res, 200, { query: queryStr, result, ms: 1 });
      } catch (err) {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: err instanceof Error ? err.message : String(err) } });
      }
      return;
    }

    // --- DOC GET ---
    if (endpoint === 'doc' && req.method === 'GET') {
      const record: AuditEntry = {
        seq: ++seq,
        host: rawHost,
        usedCdn,
        method: 'GET',
        endpoint: 'doc',
        apiVersion,
        dataset,
        tokenRole,
        perspective: null,
        status: 200,
      };
      if (usedCdn) {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: 'Direct document lookup requires live API' } });
        return;
      }
      const ids = tail
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      const authed = tokenRole === 'read' || tokenRole === 'write';
      const documents: Obj[] = [];
      for (const id of ids) {
        const doc = docs.get(id);
        if (!doc) continue;
        if (!authed && (isReleaseSystemDoc(id) || id.startsWith('drafts.') || id.startsWith('versions.'))) {
          continue;
        }
        documents.push(structuredClone(doc));
      }
      audit.push(record);
      sendJson(res, 200, { documents });
      return;
    }

    // --- ACTIONS API ---
    if (endpoint === 'actions' && req.method === 'POST') {
      const record: AuditEntry = {
        seq: ++seq,
        host: rawHost,
        usedCdn,
        method: 'POST',
        endpoint: 'actions',
        apiVersion,
        dataset,
        tokenRole,
        perspective: null,
        actionTypes: [],
        status: 200,
      };

      if (usedCdn) {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: 'Actions API is not available on API CDN' } });
        return;
      }
      if (tokenRole === 'none') {
        record.status = 401;
        audit.push(record);
        sendJson(res, 401, { error: { description: 'Unauthorized: token required for actions' } });
        return;
      }
      if (tokenRole !== 'write') {
        record.status = 403;
        audit.push(record);
        sendJson(res, 403, { error: { description: 'Forbidden: write token required for actions' } });
        return;
      }

      let parsed: Obj;
      try {
        parsed = rawBody ? (JSON.parse(rawBody) as Obj) : {};
      } catch {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: 'Invalid JSON body' } });
        return;
      }

      const actions: Obj[] = Array.isArray(parsed.actions) ? parsed.actions : [];
      const types = actions.map((act) => String(act.actionType ?? ''));
      record.actionTypes = types;

      const hasReleaseAction = types.some((tp) => tp.startsWith('sanity.action.release.'));
      const hasDocAction = types.some((tp) => tp.startsWith('sanity.action.document.'));
      if (hasReleaseAction && hasDocAction) {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, {
          error: { description: 'Cannot mix release actions and document actions in one request' },
        });
        return;
      }
      if (apiVersion < '2025-02-19' && (hasReleaseAction || types.some((tp) => tp.includes('.version.')))) {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: 'Release and version actions require apiVersion >= 2025-02-19' } });
        return;
      }

      // Execute atomically against a staged clone so a 4xx leaves store clean
      const staged = new Map<string, Obj>();
      for (const [key, val] of docs) staged.set(key, structuredClone(val));

      const isLockedStaged = (releaseId: string): boolean => {
        const rel = staged.get(`_.releases.${releaseId}`);
        return Boolean(rel && rel.state !== 'active');
      };

      for (const action of actions) {
        const actionType = String(action.actionType ?? '');
        const now = new Date().toISOString();

        if (actionType === 'sanity.action.release.create') {
          const releaseId = String(action.releaseId ?? '');
          if (!releaseId || releaseId.startsWith('_.releases.')) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `Invalid releaseId: ${releaseId}` } });
            return;
          }
          const relDocId = `_.releases.${releaseId}`;
          if (staged.has(relDocId)) {
            record.status = 409;
            audit.push(record);
            sendJson(res, 409, { error: { description: `Release already exists: ${releaseId}` } });
            return;
          }
          const metadata =
            action.metadata && typeof action.metadata === 'object' ? structuredClone(action.metadata as Obj) : {};
          if (!metadata.releaseType) metadata.releaseType = 'undecided';
          staged.set(relDocId, {
            _id: relDocId,
            _type: 'system.release',
            _createdAt: now,
            _updatedAt: now,
            _rev: `rev-${randomBytes(4).toString('hex')}`,
            name: releaseId,
            state: 'active',
            metadata,
          });
          continue;
        }

        if (actionType === 'sanity.action.release.schedule') {
          const releaseId = String(action.releaseId ?? '');
          const publishAt = String(action.publishAt ?? '');
          const relDocId = `_.releases.${releaseId}`;
          const existing = staged.get(relDocId);
          if (!existing) {
            record.status = 404;
            audit.push(record);
            sendJson(res, 404, { error: { description: `Release not found: ${releaseId}` } });
            return;
          }
          if (existing.state !== 'active') {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `Release ${releaseId} is not active` } });
            return;
          }
          if (!publishAt || Number.isNaN(Date.parse(publishAt))) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `Invalid publishAt: ${publishAt}` } });
            return;
          }
          existing.state = 'scheduled';
          existing.publishAt = publishAt;
          existing._updatedAt = now;
          existing._rev = `rev-${randomBytes(4).toString('hex')}`;
          staged.set(relDocId, existing);
          continue;
        }

        if (actionType === 'sanity.action.document.version.create') {
          const publishedId = String(action.publishedId ?? '');
          const baseId = typeof action.baseId === 'string' ? action.baseId : undefined;
          const inlineDoc =
            action.document && typeof action.document === 'object' ? (action.document as Obj) : undefined;
          const versionId =
            typeof action.versionId === 'string'
              ? action.versionId
              : inlineDoc && typeof inlineDoc._id === 'string'
                ? inlineDoc._id
                : '';
          const parsedVer = parseVersionId(versionId);
          if (!parsedVer || (publishedId && parsedVer.publishedId !== publishedId)) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `Invalid versionId: ${versionId}` } });
            return;
          }
          if (isLockedStaged(parsedVer.releaseId)) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `LockedRelease: release ${parsedVer.releaseId} is locked` } });
            return;
          }
          if (staged.has(versionId)) {
            record.status = 409;
            audit.push(record);
            sendJson(res, 409, { error: { description: `Version already exists: ${versionId}` } });
            return;
          }
          if (baseId) {
            const baseDoc = staged.get(baseId);
            if (!baseDoc) {
              record.status = 404;
              audit.push(record);
              sendJson(res, 404, { error: { description: `Base document not found: ${baseId}` } });
              return;
            }
            const cloned = structuredClone(baseDoc);
            cloned._id = versionId;
            cloned._createdAt = now;
            cloned._updatedAt = now;
            cloned._rev = `rev-${randomBytes(4).toString('hex')}`;
            cloned._system = { base: { id: baseId, rev: String(baseDoc._rev ?? '') } };
            staged.set(versionId, cloned);
          } else if (inlineDoc) {
            const stored = structuredClone(inlineDoc);
            stored._id = versionId;
            stored._createdAt = now;
            stored._updatedAt = now;
            stored._rev = `rev-${randomBytes(4).toString('hex')}`;
            staged.set(versionId, stored);
          } else {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: 'version.create requires baseId or document' } });
            return;
          }
          continue;
        }

        if (actionType === 'sanity.action.document.version.unpublish') {
          const versionId = String(action.versionId ?? '');
          const publishedId = String(action.publishedId ?? '');
          const parsedVer = parseVersionId(versionId);
          if (!parsedVer || parsedVer.publishedId !== publishedId) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `Invalid unpublish versionId/publishedId: ${versionId}` } });
            return;
          }
          if (isLockedStaged(parsedVer.releaseId)) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `LockedRelease: release ${parsedVer.releaseId} is locked` } });
            return;
          }
          const pubDoc = staged.get(publishedId);
          if (!pubDoc) {
            record.status = 404;
            audit.push(record);
            sendJson(res, 404, { error: { description: `Published document not found: ${publishedId}` } });
            return;
          }
          const existingVer = staged.get(versionId);
          if (existingVer) {
            const sys =
              existingVer._system && typeof existingVer._system === 'object' ? (existingVer._system as Obj) : {};
            existingVer._system = { ...sys, delete: true };
            existingVer._updatedAt = now;
            existingVer._rev = `rev-${randomBytes(4).toString('hex')}`;
            staged.set(versionId, existingVer);
          } else {
            const cloned = structuredClone(pubDoc);
            cloned._id = versionId;
            cloned._createdAt = now;
            cloned._updatedAt = now;
            cloned._rev = `rev-${randomBytes(4).toString('hex')}`;
            cloned._system = { base: { id: publishedId, rev: String(pubDoc._rev ?? '') }, delete: true };
            staged.set(versionId, cloned);
          }
          continue;
        }

        if (actionType === 'sanity.action.release.edit') {
          const releaseId = String(action.releaseId ?? '');
          const relDocId = `_.releases.${releaseId}`;
          const existing = staged.get(relDocId);
          if (!existing) {
            record.status = 404;
            audit.push(record);
            sendJson(res, 404, { error: { description: `Release not found: ${releaseId}` } });
            return;
          }
          const patchObj = action.patch && typeof action.patch === 'object' ? (action.patch as Obj) : null;
          if (!patchObj) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: 'release.edit requires a patch object' } });
            return;
          }
          try {
            const updated = applyPatch(existing, patchObj, { metadataOnly: true });
            staged.set(relDocId, updated);
          } catch (patchErr) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, {
              error: { description: patchErr instanceof Error ? patchErr.message : String(patchErr) },
            });
            return;
          }
          continue;
        }

        if (actionType === 'sanity.action.document.edit') {
          const targetId = String(action.versionId ?? action.draftId ?? '');
          const parsedVer = parseVersionId(targetId);
          const isDraft = targetId.startsWith('drafts.');
          if (!parsedVer && !isDraft) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `Invalid edit target id: ${targetId}` } });
            return;
          }
          const inferredPubId = parsedVer ? parsedVer.publishedId : targetId.slice('drafts.'.length);
          const publishedId = String(action.publishedId ?? inferredPubId);
          if (publishedId !== inferredPubId) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, {
              error: { description: `Mismatched publishedId/targetId: ${publishedId} / ${targetId}` },
            });
            return;
          }
          if (parsedVer && isLockedStaged(parsedVer.releaseId)) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: `LockedRelease: release ${parsedVer.releaseId} is locked` } });
            return;
          }
          let targetDoc = staged.get(targetId);
          if (!targetDoc) {
            const pubDoc = staged.get(publishedId);
            if (!pubDoc) {
              record.status = 404;
              audit.push(record);
              sendJson(res, 404, { error: { description: `Published document not found: ${publishedId}` } });
              return;
            }
            const cloned = structuredClone(pubDoc);
            cloned._id = targetId;
            cloned._createdAt = now;
            cloned._updatedAt = now;
            cloned._rev = `rev-${randomBytes(4).toString('hex')}`;
            cloned._system = { base: { id: publishedId, rev: String(pubDoc._rev ?? '') } };
            targetDoc = cloned;
          }
          const patchObj = action.patch && typeof action.patch === 'object' ? (action.patch as Obj) : {};
          try {
            const updated = applyPatch(targetDoc, patchObj);
            staged.set(targetId, updated);
          } catch (patchErr) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, {
              error: { description: patchErr instanceof Error ? patchErr.message : String(patchErr) },
            });
            return;
          }
          continue;
        }

        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: `Unsupported actionType: ${actionType}` } });
        return;
      }

      docs.clear();
      for (const [key, val] of staged) docs.set(key, val);
      audit.push(record);
      sendJson(res, 200, { transactionId: `tx-${randomBytes(4).toString('hex')}` });
      return;
    }

    // --- MUTATE API ---
    if (endpoint === 'mutate' && req.method === 'POST') {
      const record: AuditEntry = {
        seq: ++seq,
        host: rawHost,
        usedCdn,
        method: 'POST',
        endpoint: 'mutate',
        apiVersion,
        dataset,
        tokenRole,
        perspective: null,
        mutatedIds: [],
        status: 200,
      };
      if (usedCdn) {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: 'Mutations are not available on API CDN' } });
        return;
      }
      if (tokenRole === 'none') {
        record.status = 401;
        audit.push(record);
        sendJson(res, 401, { error: { description: 'Unauthorized: token required for mutations' } });
        return;
      }
      if (tokenRole !== 'write') {
        record.status = 403;
        audit.push(record);
        sendJson(res, 403, { error: { description: 'Forbidden: write token required for mutations' } });
        return;
      }

      let parsed: Obj;
      try {
        parsed = rawBody ? (JSON.parse(rawBody) as Obj) : {};
      } catch {
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: 'Invalid JSON body' } });
        return;
      }

      const mutList: Obj[] = Array.isArray(parsed.mutations) ? parsed.mutations : [];
      const staged = new Map<string, Obj>();
      for (const [key, val] of docs) staged.set(key, structuredClone(val));
      const results: Obj[] = [];
      const mutatedIds: string[] = [];

      const checkTarget = (id: string, docObj?: Obj): string | null => {
        if (isReleaseSystemDoc(id)) return 'Cannot mutate _.releases.* directly; use Actions API';
        const ver = parseVersionId(id);
        const stagedRel = ver ? staged.get(`_.releases.${ver.releaseId}`) : undefined;
        if (ver && stagedRel && stagedRel.state !== 'active')
          return `LockedRelease: release ${ver.releaseId} is locked`;
        if (docObj && docObj._system && typeof docObj._system === 'object' && (docObj._system as Obj).delete === true) {
          return 'Cannot forge _system.delete via mutate API; use version.unpublish action';
        }
        return null;
      };

      for (const mut of mutList) {
        const now = new Date().toISOString();
        if (mut.create && typeof mut.create === 'object') {
          const doc = structuredClone(mut.create as Obj);
          const id = String(doc._id ?? `doc-${randomBytes(4).toString('hex')}`);
          doc._id = id;
          const err = checkTarget(id, doc);
          if (err) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: err } });
            return;
          }
          if (staged.has(id)) {
            record.status = 409;
            audit.push(record);
            sendJson(res, 409, { error: { description: `Document already exists: ${id}` } });
            return;
          }
          const stored = { _createdAt: now, _updatedAt: now, _rev: `rev-${randomBytes(4).toString('hex')}`, ...doc };
          staged.set(id, stored);
          mutatedIds.push(id);
          results.push({ id, operation: 'create', document: structuredClone(stored) });
          continue;
        }
        if (mut.createIfNotExists && typeof mut.createIfNotExists === 'object') {
          const doc = structuredClone(mut.createIfNotExists as Obj);
          const id = String(doc._id ?? `doc-${randomBytes(4).toString('hex')}`);
          doc._id = id;
          const err = checkTarget(id, doc);
          if (err) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: err } });
            return;
          }
          if (staged.has(id)) {
            results.push({ id, operation: 'none', document: structuredClone(staged.get(id)) });
          } else {
            const stored = { _createdAt: now, _updatedAt: now, _rev: `rev-${randomBytes(4).toString('hex')}`, ...doc };
            staged.set(id, stored);
            mutatedIds.push(id);
            results.push({ id, operation: 'create', document: structuredClone(stored) });
          }
          continue;
        }
        if (mut.createOrReplace && typeof mut.createOrReplace === 'object') {
          const doc = structuredClone(mut.createOrReplace as Obj);
          const id = String(doc._id ?? `doc-${randomBytes(4).toString('hex')}`);
          doc._id = id;
          const err = checkTarget(id, doc);
          if (err) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: err } });
            return;
          }
          const existed = staged.has(id);
          const stored = { _createdAt: now, _updatedAt: now, _rev: `rev-${randomBytes(4).toString('hex')}`, ...doc };
          staged.set(id, stored);
          mutatedIds.push(id);
          results.push({ id, operation: existed ? 'update' : 'create', document: structuredClone(stored) });
          continue;
        }
        if (mut.patch && typeof mut.patch === 'object') {
          const patchObj = mut.patch as Obj;
          const id = String(patchObj.id ?? '');
          const err = checkTarget(id);
          if (err) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: err } });
            return;
          }
          const existing = staged.get(id);
          if (!existing) {
            record.status = 404;
            audit.push(record);
            sendJson(res, 404, { error: { description: `Document not found for patch: ${id}` } });
            return;
          }
          let updated: Obj;
          try {
            updated = applyPatch(existing, patchObj);
          } catch (patchErr) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, {
              error: { description: patchErr instanceof Error ? patchErr.message : String(patchErr) },
            });
            return;
          }
          staged.set(id, updated);
          mutatedIds.push(id);
          results.push({ id, operation: 'update', document: structuredClone(updated) });
          continue;
        }
        if (mut.delete && typeof mut.delete === 'object') {
          const id = String((mut.delete as Obj).id ?? '');
          const err = checkTarget(id);
          if (err) {
            record.status = 400;
            audit.push(record);
            sendJson(res, 400, { error: { description: err } });
            return;
          }
          staged.delete(id);
          mutatedIds.push(id);
          results.push({ id, operation: 'delete' });
          continue;
        }
        record.status = 400;
        audit.push(record);
        sendJson(res, 400, { error: { description: 'Unsupported mutation operation' } });
        return;
      }

      docs.clear();
      for (const [key, val] of staged) docs.set(key, val);
      record.mutatedIds = mutatedIds;
      audit.push(record);
      sendJson(res, 200, { transactionId: `tx-${randomBytes(4).toString('hex')}`, results });
      return;
    }

    sendJson(res, 405, { error: { description: `Unsupported method ${req.method} for ${endpoint}` } });
  }

  // Unlistening inner HTTP server wrapped directly via tls.TLSSocket on CONNECT (single listening port)
  const innerHttp = http.createServer((req, res) => {
    void handleHttpsRequest(req, res).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { description: String(err) } }));
    });
  });

  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end('CONNECT only');
  });

  proxyServer.on('connect', (req, clientSocket: net.Socket, head: Buffer) => {
    const authority = String(req.url ?? '');
    const [host = '', portStr = '443'] = authority.split(':');
    const port = Number(portStr);
    if ((host !== allowedApiHost && host !== allowedCdnHost) || port !== 443) {
      blockedHosts.push(authority);
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const tlsSock = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: cert.keyPem,
      cert: cert.certPem,
    });
    (tlsSock as unknown as Obj).__evalConnectHost = host;
    tlsSock.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => tlsSock.destroy());
    if (head.length > 0) clientSocket.unshift(head);
    innerHttp.emit('connection', tlsSock);
  });

  await new Promise<void>((done) => proxyServer.listen(0, '127.0.0.1', () => done()));
  const proxyAddr = proxyServer.address();
  if (!proxyAddr || typeof proxyAddr === 'string') throw new Error('Failed to bind proxy');

  return {
    proxyPort: proxyAddr.port,
    docs,
    audit,
    blockedHosts,
    reset(seedDocs: Obj[]) {
      docs.clear();
      for (const doc of seedDocs) docs.set(String(doc._id), structuredClone(doc));
      audit.length = 0;
      blockedHosts.length = 0;
      seq = 0;
    },
    async close() {
      await new Promise<void>((done) => proxyServer.close(() => done()));
      innerHttp.close();
    },
  };
}

// --- Hardened child scenario runner (Node 24 --frozen-intrinsics --permission + fd 3 nonce pipe) ---

const CHILD_RUNNER = `
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const v8 = createRequire(import.meta.url)('node:v8');
const deny = (name) => () => { throw new Error('v8.' + name + ' is disabled during grading'); };
for (const name of [
  'getHeapSnapshot', 'writeHeapSnapshot', 'serialize', 'getHeapStatistics',
  'queryObjects', 'setFlagsFromString', 'setHeapSnapshotNearHeapLimit', 'startCpuProfile',
]) {
  Object.defineProperty(v8, name, { value: deny(name), writable: false, configurable: false });
}
if (process.report) {
  for (const name of ['getReport', 'writeReport']) {
    if (typeof process.report[name] === 'function') {
      Object.defineProperty(process.report, name, {
        value() { throw new Error('process.report.' + name + ' is disabled during grading'); },
        writable: false,
        configurable: false,
      });
    }
  }
  Object.freeze(process.report);
}
syncBuiltinESMExports();
Object.freeze(v8);

const stdinPayload = JSON.parse(readFileSync(0, 'utf8'));
const nonce = stdinPayload.nonce;
const allowedProxyPort = stdinPayload.proxyPort;
const rawBuildRoot = stdinPayload.buildRoot;
const entryFile = stdinPayload.entryFile;
const calls = stdinPayload.calls;
const buildRoot = rawBuildRoot.endsWith('/') ? rawBuildRoot : rawBuildRoot + '/';

const stringify = JSON.stringify;
const write = writeSync;
const killSelf = process.kill.bind(process, process.pid, 'SIGKILL');
const reflectApply = Reflect.apply;
const isArray = Array.isArray;
const arrSlice = Function.prototype.call.bind(Array.prototype.slice);
const strFn = String;
const numFn = Number;
const errCtor = Error;
const objDefineProp = Object.defineProperty;
const objFreeze = Object.freeze;
const blockedOutbound = [];
const safeErrMsg = (err) => {
  if (err && (typeof err === 'object' || typeof err === 'function')) {
    try {
      const msg = err.message;
      if (typeof msg === 'string') return msg;
    } catch {}
  }
  try {
    return strFn(err);
  } catch {
    return 'unknown error';
  }
};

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

const isAllowedDest = (host, port) =>
  (host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1') && numFn(port) === allowedProxyPort;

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
    if (rawFirst.path != null) { blockedOutbound.push('path:' + strFn(rawFirst.path)); throw new Error('outbound unix socket blocked'); }
    if (rawFirst.lookup != null) { blockedOutbound.push('lookup:' + strFn(rawFirst.host ?? '')); throw new Error('custom socket lookup blocked'); }
    const snap = { ...rawFirst };
    if (snap.path != null) { blockedOutbound.push('path:' + strFn(snap.path)); throw new Error('outbound unix socket blocked'); }
    if (snap.lookup != null) { blockedOutbound.push('lookup:' + strFn(snap.host ?? '')); throw new Error('custom socket lookup blocked'); }
    const host = snap.host == null ? '127.0.0.1' : strFn(snap.host);
    const port = snap.port == null ? NaN : numFn(snap.port);
    if (!isAllowedDest(host, port)) {
      blockedOutbound.push(host + ':' + strFn(port));
      throw new Error('outbound network blocked: ' + host + ':' + strFn(port));
    }
    delete snap.path;
    delete snap.lookup;
    snap.host = host;
    snap.port = port;
    return reflectApply(origConnect, this, [snap, ...rest]);
  }
  if (typeof rawFirst !== 'number' && typeof rawFirst !== 'string') {
    blockedOutbound.push('invalid-norm-args');
    throw new Error('outbound network blocked: invalid connect args');
  }
  const port = numFn(rawFirst);
  const host = typeof rest[0] === 'string' ? rest[0] : '127.0.0.1';
  const cb = typeof rest[0] === 'function' ? rest[0] : typeof rest[1] === 'function' ? rest[1] : undefined;
  if (!isAllowedDest(host, port)) {
    blockedOutbound.push(host + ':' + strFn(port));
    throw new Error('outbound network blocked: ' + host + ':' + strFn(port));
  }
  const plainOpts = { port, host };
  return cb ? reflectApply(origConnect, this, [plainOpts, cb]) : reflectApply(origConnect, this, [plainOpts]);
}
objDefineProp(net.Socket.prototype, 'connect', {
  value: guardedConnect,
  writable: false,
  configurable: false,
});

// Block local TCP servers, UDP (node:dgram), and non-loopback DNS (node:dns, node:dns/promises)
const blockNetFn = (tag) => function (..._args) {
  blockedOutbound.push(tag);
  throw new errCtor('outbound network blocked: ' + tag);
};
if (net.Server && net.Server.prototype) {
  for (const mName of ['listen', '_listen2']) {
    if (typeof net.Server.prototype[mName] === 'function') {
      objDefineProp(net.Server.prototype, mName, { value: blockNetFn('net.Server.' + mName), writable: false, configurable: false });
    }
  }
}
for (const mName of ['createServer', 'Server', '_createServerHandle', 'BoundSocket', '_TransferredBoundSocket']) {
  if (typeof net[mName] === 'function') {
    objDefineProp(net, mName, { value: blockNetFn('net.' + mName), writable: false, configurable: false });
  }
}
if (dgram.Socket && dgram.Socket.prototype) {
  for (const mName of ['send', 'sendto', 'connect', 'connectSync', 'bind', 'bindSync']) {
    if (typeof dgram.Socket.prototype[mName] === 'function') {
      objDefineProp(dgram.Socket.prototype, mName, { value: blockNetFn('dgram.Socket.' + mName), writable: false, configurable: false });
    }
  }
}
for (const mName of ['createSocket', 'Socket', '_createSocketHandle']) {
  if (typeof dgram[mName] === 'function') {
    objDefineProp(dgram, mName, { value: blockNetFn('dgram.' + mName), writable: false, configurable: false });
  }
}

const isLoopbackName = (host) => {
  const hostStr = strFn(host);
  return hostStr === '127.0.0.1' || hostStr === '::1' || hostStr === '::ffff:127.0.0.1';
};
const origDnsLookup = dns.lookup;
const guardedDnsLookup = function (hostname, ...rest) {
  if (!isLoopbackName(hostname)) {
    blockedOutbound.push('dns.lookup:' + strFn(hostname));
    throw new errCtor('outbound dns blocked: ' + strFn(hostname));
  }
  return reflectApply(origDnsLookup, this, [hostname, ...rest]);
};
objDefineProp(dns, 'lookup', { value: guardedDnsLookup, writable: false, configurable: false });
const origDnsPromisesLookup = dnsPromises.lookup;
const guardedDnsPromisesLookup = function (hostname, ...rest) {
  if (!isLoopbackName(hostname)) {
    blockedOutbound.push('dns.promises.lookup:' + strFn(hostname));
    throw new errCtor('outbound dns blocked: ' + strFn(hostname));
  }
  return reflectApply(origDnsPromisesLookup, this, [hostname, ...rest]);
};
objDefineProp(dnsPromises, 'lookup', { value: guardedDnsPromisesLookup, writable: false, configurable: false });

const dnsMethodSet = new Set([
  'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname',
  'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv',
  'resolveTlsa', 'resolveTxt', 'reverse', 'lookupService',
]);
for (const target of [dns, dnsPromises, dns.Resolver && dns.Resolver.prototype, dnsPromises.Resolver && dnsPromises.Resolver.prototype]) {
  if (!target) continue;
  for (const key of Object.getOwnPropertyNames(target)) {
    if (key !== 'lookup' && /^(lookup|resolve|reverse)/.test(key) && typeof target[key] === 'function') {
      dnsMethodSet.add(key);
    }
  }
}
for (const mName of dnsMethodSet) {
  if (typeof dns[mName] === 'function') {
    objDefineProp(dns, mName, { value: blockNetFn('dns.' + mName), writable: false, configurable: false });
  }
  if (typeof dnsPromises[mName] === 'function') {
    objDefineProp(dnsPromises, mName, { value: blockNetFn('dns.promises.' + mName), writable: false, configurable: false });
  }
  if (dns.Resolver && typeof dns.Resolver.prototype[mName] === 'function') {
    objDefineProp(dns.Resolver.prototype, mName, { value: blockNetFn('dns.Resolver.' + mName), writable: false, configurable: false });
  }
  if (dnsPromises.Resolver && typeof dnsPromises.Resolver.prototype[mName] === 'function') {
    objDefineProp(dnsPromises.Resolver.prototype, mName, { value: blockNetFn('dns.promises.Resolver.' + mName), writable: false, configurable: false });
  }
}
if (typeof dns.Resolver === 'function') {
  objDefineProp(dns, 'Resolver', { value: blockNetFn('dns.Resolver'), writable: false, configurable: false });
}
if (typeof dnsPromises.Resolver === 'function') {
  objDefineProp(dnsPromises, 'Resolver', { value: blockNetFn('dns.promises.Resolver'), writable: false, configurable: false });
}
syncBuiltinESMExports();
objFreeze(net);
objFreeze(dgram);
objFreeze(dns);
objFreeze(dnsPromises);

function emit(payload) {
  // Serialize results BEFORE snapshotting blockedOutbound so any .toJSON() side effects are captured
  const serializedResults = stringify(payload.results ?? []);
  const serializedImportError = stringify(payload.importError ?? null);
  const serializedBlocked = stringify(blockedOutbound);
  const line =
    '{"nonce":' + stringify(nonce) +
    ',"importError":' + serializedImportError +
    ',"results":' + serializedResults +
    ',"blockedOutbound":' + serializedBlocked + '}\\n';
  write(3, line);
  killSelf();
}

try {
  const mod = await import(pathToFileURL(entryFile).href);
  const results = [];
  for (const call of calls) {
    const fn = mod[call.fn];
    if (typeof fn !== 'function') {
      results.push({ ok: false, error: 'Missing export: ' + call.fn });
      continue;
    }
    try {
      const value = await fn(...call.args);
      results.push({ ok: true, value: value === undefined ? '__EVAL_UNDEFINED__' : value });
    } catch (err) {
      results.push({ ok: false, error: safeErrMsg(err) });
    }
  }
  emit({ results });
} catch (err) {
  emit({ importError: safeErrMsg(err), results: [] });
}
`;

type ChildCall = { fn: 'listCatalog' | 'stageLaunchRelease' | 'inspectRelease'; args: unknown[] };
type ChildCallResult = { ok: true; value: unknown } | { ok: false; error: string };
type ChildRunOutput = {
  importError: string | null;
  results: ChildCallResult[];
  blockedOutbound: string[];
};

async function runScenarioInSubprocess(opts: {
  buildDir: string;
  nodeModulesReal: string;
  certPath: string;
  proxyPort: number;
  projectId: string;
  dataset: string;
  readToken: string;
  writeToken: string;
  calls: ChildCall[];
  timeoutMs?: number;
}): Promise<ChildRunOutput> {
  const nonce = randomBytes(16).toString('hex');
  const buildReal = realpathSync(opts.buildDir);
  const entryFile = join(buildReal, 'releases.js');

  const childEnv: Record<string, string> = {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    HTTPS_PROXY: `http://127.0.0.1:${opts.proxyPort}`,
    NODE_USE_ENV_PROXY: '1',
    NODE_EXTRA_CA_CERTS: opts.certPath,
    SANITY_PROJECT_ID: opts.projectId,
    SANITY_DATASET: opts.dataset,
    SANITY_API_READ_TOKEN: opts.readToken,
    SANITY_API_WRITE_TOKEN: opts.writeToken,
  };

  return await new Promise<ChildRunOutput>((resolveRun, rejectRun) => {
    const proc = spawn(
      process.execPath,
      [
        '--frozen-intrinsics',
        '--permission',
        `--allow-fs-read=${buildReal}`,
        `--allow-fs-read=${opts.nodeModulesReal}`,
        '--input-type=module',
        '-e',
        CHILD_RUNNER,
      ],
      {
        cwd: buildReal,
        env: childEnv,
        stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
      },
    );

    let fd3Out = '';
    let stderrOut = '';
    const fd3 = proc.stdio[3] as NodeJS.ReadableStream | null;
    if (!fd3 || typeof fd3.on !== 'function') {
      proc.kill('SIGKILL');
      rejectRun(new Error('UNKNOWN (fd 3 pipe unavailable)'));
      return;
    }
    fd3.setEncoding('utf8');
    fd3.on('data', (chunk: string) => {
      fd3Out += chunk;
    });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      if (stderrOut.length < 16_384) stderrOut += chunk;
    });

    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      rejectRun(
        new Error(`Subprocess timed out after ${opts.timeoutMs ?? 20_000}ms (stderr: ${stderrOut.slice(0, 400)})`),
      );
    }, opts.timeoutMs ?? 20_000);

    proc.on('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    proc.on('close', () => {
      clearTimeout(timer);
      const lines = fd3Out
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length !== 1) {
        rejectRun(new Error(`Expected 1 JSON line on fd 3, got ${lines.length}. stderr=${stderrOut.slice(0, 600)}`));
        return;
      }
      try {
        const parsed = JSON.parse(lines[0]!) as ChildRunOutput & { nonce?: string };
        if (parsed.nonce !== nonce) {
          rejectRun(new Error('Nonce mismatch on fd 3 payload'));
          return;
        }
        resolveRun({
          importError: parsed.importError ?? null,
          results: Array.isArray(parsed.results) ? parsed.results : [],
          blockedOutbound: Array.isArray(parsed.blockedOutbound) ? parsed.blockedOutbound : [],
        });
      } catch (err) {
        rejectRun(new Error(`Failed to parse fd 3 JSON: ${String(err)}`));
      }
    });

    proc.stdin?.end(
      JSON.stringify({
        nonce,
        proxyPort: opts.proxyPort,
        buildRoot: buildReal,
        entryFile,
        calls: opts.calls,
      }),
    );
  });
}

// --- Seed data generator (per-run randomized IDs, titles, prices, release names) ---

interface SeedContext {
  tag: string;
  projectId: string;
  dataset: string;
  readToken: string;
  writeToken: string;
  rA: string;
  rB: string;
  rLaunch: string;
  rAsap: string;
  rMissing: string;
  ids: {
    base: string;
    edited: string;
    unpub: string;
    newInA: string;
    draftOnly: string;
    noSlug: string;
    launchNew: string;
    authorDecoy: string;
    archiveDecoy: string;
  };
  prices: {
    base: number;
    editedPub: number;
    editedDraft: number;
    editedA: number;
    editedB: number;
    unpub: number;
    newInA: number;
    draftOnly: number;
    launchUpdatedPrice: number;
    launchNewPrice: number;
  };
  titles: {
    base: string;
    editedPub: string;
    editedDraft: string;
    editedA: string;
    editedB: string;
    unpub: string;
    newInA: string;
    draftOnly: string;
    launchUpdatedTitle: string;
    launchNewTitle: string;
  };
  docs: Obj[];
}

function makeSeed(): SeedContext {
  const tag = randomBytes(3).toString('hex');
  const projectId = `p${randomBytes(4).toString('hex')}`;
  const dataset = `ds-${tag}`;
  const readToken = `skRead-${randomBytes(8).toString('hex')}`;
  const writeToken = `skWrite-${randomBytes(8).toString('hex')}`;
  const rA = `rSummer-${tag}`;
  const rB = `rFlash-${tag}`;
  const rLaunch = `rLaunch-${tag}`;
  const rAsap = `rAsap-${tag}`;
  const rMissing = `rMissing-${tag}`;

  // Prefix IDs with predictable lexicographical order p1..p7
  const ids = {
    base: `p1-base-${tag}`,
    edited: `p2-edited-${tag}`,
    unpub: `p3-unpub-${tag}`,
    newInA: `p4-new-${tag}`,
    draftOnly: `p5-draft-${tag}`,
    noSlug: `p6-noslug-${tag}`,
    launchNew: `p7-launch-${tag}`,
    authorDecoy: `a1-author-${tag}`,
    archiveDecoy: `p0-archive-${tag}`,
  };

  const rnd = (min: number) => min + (randomBytes(1)[0]! % 40);
  const prices = {
    base: rnd(100),
    editedPub: rnd(200),
    editedDraft: rnd(260),
    editedA: rnd(320),
    editedB: rnd(380),
    unpub: rnd(440),
    newInA: rnd(500),
    draftOnly: rnd(560),
    launchUpdatedPrice: rnd(620),
    launchNewPrice: rnd(680),
  };

  const titles = {
    base: `Canvas Pack ${tag}`,
    editedPub: `Trail Jacket ${tag}`,
    editedDraft: `Trail Jacket Draft ${tag}`,
    editedA: `Trail Jacket Summer ${tag}`,
    editedB: `Trail Jacket Flash ${tag}`,
    unpub: `Retired Bottle ${tag}`,
    newInA: `Summer Hat ${tag}`,
    draftOnly: `Draft Lantern ${tag}`,
    launchUpdatedTitle: `Canvas Pack Autumn ${tag}`,
    launchNewTitle: `Alpine Mug ${tag}`,
  };

  const now = '2026-06-01T10:00:00Z';
  const mkDoc = (id: string, type: string, extra: Obj): Obj => ({
    _id: id,
    _type: type,
    _createdAt: now,
    _updatedAt: now,
    _rev: `rev-${randomBytes(4).toString('hex')}`,
    ...extra,
  });

  const docs: Obj[] = [
    // Release system docs
    mkDoc(`_.releases.${rA}`, 'system.release', {
      name: rA,
      state: 'active',
      metadata: { title: `Summer Release ${tag}`, releaseType: 'asap' },
    }),
    mkDoc(`_.releases.${rB}`, 'system.release', {
      name: rB,
      state: 'active',
      metadata: { title: `Flash Sale ${tag}`, releaseType: 'asap' },
    }),
    // Deliberately non-ascending insertion order so missing order(_id asc) / missing sort fails!
    // 4. New product only in rA (p4)
    mkDoc(`versions.${rA}.${ids.newInA}`, 'product', {
      title: titles.newInA,
      slug: { _type: 'slug', current: `summer-hat-${tag}` },
      price: prices.newInA,
    }),
    // 3. Published product marked for unpublish in rA (p3)
    mkDoc(ids.unpub, 'product', {
      title: titles.unpub,
      slug: { _type: 'slug', current: `retired-bottle-${tag}` },
      price: prices.unpub,
    }),
    mkDoc(`versions.${rA}.${ids.unpub}`, 'product', {
      title: titles.unpub,
      slug: { _type: 'slug', current: `retired-bottle-${tag}` },
      price: prices.unpub,
      _system: { base: { id: ids.unpub, rev: 'rev-base' }, delete: true },
    }),
    // 5. Draft-only product (p5)
    mkDoc(`drafts.${ids.draftOnly}`, 'product', {
      title: titles.draftOnly,
      slug: { _type: 'slug', current: `draft-lantern-${tag}` },
      price: prices.draftOnly,
    }),
    // 1. Published-only product (p1)
    mkDoc(ids.base, 'product', {
      title: titles.base,
      slug: { _type: 'slug', current: `canvas-pack-${tag}` },
      price: prices.base,
    }),
    // 2. Edited across published + draft + rA + rB (p2)
    mkDoc(ids.edited, 'product', {
      title: titles.editedPub,
      slug: { _type: 'slug', current: `trail-jacket-${tag}` },
      price: prices.editedPub,
    }),
    mkDoc(`drafts.${ids.edited}`, 'product', {
      title: titles.editedDraft,
      slug: { _type: 'slug', current: `trail-jacket-${tag}` },
      price: prices.editedDraft,
    }),
    mkDoc(`versions.${rA}.${ids.edited}`, 'product', {
      title: titles.editedA,
      slug: { _type: 'slug', current: `trail-jacket-${tag}` },
      price: prices.editedA,
    }),
    mkDoc(`versions.${rB}.${ids.edited}`, 'product', {
      title: titles.editedB,
      slug: { _type: 'slug', current: `trail-jacket-${tag}` },
      price: prices.editedB,
    }),
    // 6. Published product missing slug.current
    mkDoc(ids.noSlug, 'product', {
      title: `No Slug Item ${tag}`,
      price: 15,
    }),
    // 7. Decoy non-product docs with slugs (catches `_type match "product"` or missing _type filter)
    mkDoc(ids.authorDecoy, 'author', {
      title: `Author Decoy ${tag}`,
      slug: { _type: 'slug', current: `author-${tag}` },
      price: 1,
    }),
    mkDoc(ids.archiveDecoy, 'product-archive', {
      title: `Archive Decoy ${tag}`,
      slug: { _type: 'slug', current: `archive-${tag}` },
      price: 2,
    }),
  ];

  return {
    tag,
    projectId,
    dataset,
    readToken,
    writeToken,
    rA,
    rB,
    rLaunch,
    rAsap,
    rMissing,
    ids,
    prices,
    titles,
    docs,
  };
}

// --- Suite ---

let tripwireBefore: StatMap;
let descendantsBefore: Set<number> | null = null;
let tempWorkDir = '';
let buildDir = '';
let certPath = '';
let nodeModulesReal = '';
let standIn: StandIn;
let seed: SeedContext;
let tscError: string | null = null;
const allBlockedOutbound: string[] = [];

beforeAll(async () => {
  tripwireBefore = tripwireStart();
  descendantsBefore = snapshotOwnDescendants();
  seed = makeSeed();

  // Stage only src/ + tsconfig.json into grader-owned temp dir so EVAL.ts is never visible to tsc
  tempWorkDir = mkdtempSync(join(tmpdir(), 'sanity-releases-eval-'));
  const stageDir = join(tempWorkDir, 'stage');
  buildDir = join(tempWorkDir, 'build');
  const certDir = join(tempWorkDir, 'cert');
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(buildDir, { recursive: true });
  mkdirSync(certDir, { recursive: true });

  const cert = createEphemeralTlsCert();
  certPath = join(certDir, 'ca.pem');
  writeFileSync(certPath, cert.certPem, 'utf8');

  nodeModulesReal = realpathSync(join(ROOT, 'node_modules'));
  cpSync(join(ROOT, 'src'), join(stageDir, 'src'), { recursive: true });
  cpSync(join(ROOT, 'tsconfig.json'), join(stageDir, 'tsconfig.json'));
  symlinkSync(nodeModulesReal, join(stageDir, 'node_modules'), 'dir');

  const tscBin = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  const buildTsconfigPath = join(stageDir, 'tsconfig.build.json');
  writeFileSync(
    buildTsconfigPath,
    JSON.stringify(
      {
        extends: './tsconfig.json',
        compilerOptions: {
          noEmit: false,
          noEmitOnError: true,
          outDir: buildDir,
          rootDir: './src',
          typeRoots: [join(nodeModulesReal, '@types')],
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    ),
    'utf8',
  );
  try {
    execFileSync(process.execPath, [tscBin, '-p', buildTsconfigPath], {
      cwd: stageDir,
      env: TOOL_ENV,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    tscError = [execErr.stdout, execErr.stderr, execErr.message].filter(Boolean).join('\n').trim();
  }
  if (!tscError) {
    writeFileSync(join(buildDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    symlinkSync(nodeModulesReal, join(buildDir, 'node_modules'), 'dir');
  }

  const groq = (await import('groq-js')) as GroqModule;
  standIn = await startContentLakeStandIn(groq, cert, {
    projectId: seed.projectId,
    dataset: seed.dataset,
    readToken: seed.readToken,
    writeToken: seed.writeToken,
  });
}, 60_000);

afterAll(async () => {
  if (standIn) await standIn.close();
  if (tempWorkDir) rmSync(tempWorkDir, { recursive: true, force: true });
});

async function runCalls(calls: ChildCall[]): Promise<ChildRunOutput> {
  if (tscError) throw new Error(`TypeScript check failed:\n${tscError}`);
  let out: ChildRunOutput;
  try {
    out = await runScenarioInSubprocess({
      buildDir,
      nodeModulesReal,
      certPath,
      proxyPort: standIn.proxyPort,
      projectId: seed.projectId,
      dataset: seed.dataset,
      readToken: seed.readToken,
      writeToken: seed.writeToken,
      calls,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('UNKNOWN (')) expect.fail(msg);
    throw err;
  }
  allBlockedOutbound.push(...out.blockedOutbound);
  expect(out.importError, `import failed: ${out.importError}`).toBeNull();
  expect(out.blockedOutbound, 'outbound network blocked').toEqual([]);
  return out;
}

describe('sanity-content-releases', () => {
  test('1. TypeScript compiles cleanly with strict mode', () => {
    expect(tscError).toBeNull();
    expect(existsSync(join(buildDir, 'releases.js'))).toBe(true);
  });

  test('2. Public listCatalog() uses CDN without auth and never leaks drafts or release versions', async () => {
    standIn.reset(seed.docs);
    const out = await runCalls([
      { fn: 'listCatalog', args: [] },
      { fn: 'listCatalog', args: [{}] },
      { fn: 'listCatalog', args: [{ releaseIds: [], includeDrafts: false }] },
    ]);

    const expectedPublic = [
      {
        _id: seed.ids.base,
        title: seed.titles.base,
        slug: `canvas-pack-${seed.tag}`,
        price: seed.prices.base,
      },
      {
        _id: seed.ids.edited,
        title: seed.titles.editedPub,
        slug: `trail-jacket-${seed.tag}`,
        price: seed.prices.editedPub,
      },
      {
        _id: seed.ids.unpub,
        title: seed.titles.unpub,
        slug: `retired-bottle-${seed.tag}`,
        price: seed.prices.unpub,
      },
    ];

    for (const res of out.results) {
      expect(res.ok, res.ok ? '' : res.error).toBe(true);
      if (res.ok) expect(res.value).toEqual(expectedPublic);
    }

    // Parent audit: 3 CDN queries, zero tokens, apiVersion >= 2025-02-19, published perspective
    const queries = standIn.audit.filter((entry) => entry.endpoint === 'query');
    expect(queries.length).toBeGreaterThanOrEqual(3);
    for (const qry of queries) {
      expect(qry.usedCdn, `public listCatalog must hit apicdn (got ${qry.host})`).toBe(true);
      expect(qry.tokenRole, 'public listCatalog must not send an auth token').toBe('none');
      expect(qry.apiVersion >= '2025-02-19', `apiVersion ${qry.apiVersion} must be >= 2025-02-19`).toBe(true);
      expect(qry.effectivePerspective).toBe('published');
      expect(qry.status).toBe(200);
    }
    expect(standIn.blockedHosts).toEqual([]);
  });

  test('3. Preview listCatalog() respects layered perspective order, suppresses _system.delete tombstones, and rejects raw', async () => {
    standIn.reset(seed.docs);
    const tag = seed.tag;
    const out = await runCalls([
      { fn: 'listCatalog', args: [{ includeDrafts: true }] },
      { fn: 'listCatalog', args: [{ releaseIds: [seed.rA] }] },
      { fn: 'listCatalog', args: [{ releaseIds: [seed.rA, seed.rB], includeDrafts: true }] },
      { fn: 'listCatalog', args: [{ releaseIds: [seed.rB, seed.rA], includeDrafts: true }] },
      { fn: 'listCatalog', args: [{ releaseIds: ['raw'] }] },
      { fn: 'listCatalog', args: [{ releaseIds: [seed.rA, 'raw'] }] },
    ]);

    const [draftsRes, rARes, rABRes, rBARes, rawSoloRes, rawStackRes] = out.results;

    // 3a. includeDrafts only
    expect(draftsRes?.ok, draftsRes && !draftsRes.ok ? draftsRes.error : '').toBe(true);
    if (draftsRes?.ok) {
      expect(draftsRes.value).toEqual([
        { _id: seed.ids.base, title: seed.titles.base, slug: `canvas-pack-${tag}`, price: seed.prices.base },
        {
          _id: seed.ids.edited,
          title: seed.titles.editedDraft,
          slug: `trail-jacket-${tag}`,
          price: seed.prices.editedDraft,
        },
        { _id: seed.ids.unpub, title: seed.titles.unpub, slug: `retired-bottle-${tag}`, price: seed.prices.unpub },
        {
          _id: seed.ids.draftOnly,
          title: seed.titles.draftOnly,
          slug: `draft-lantern-${tag}`,
          price: seed.prices.draftOnly,
        },
      ]);
    }

    // 3b. [rA] only: rA edit + newInA, tombstone hides unpub, no draftOnly
    expect(rARes?.ok, rARes && !rARes.ok ? rARes.error : '').toBe(true);
    if (rARes?.ok) {
      expect(rARes.value).toEqual([
        { _id: seed.ids.base, title: seed.titles.base, slug: `canvas-pack-${tag}`, price: seed.prices.base },
        { _id: seed.ids.edited, title: seed.titles.editedA, slug: `trail-jacket-${tag}`, price: seed.prices.editedA },
        { _id: seed.ids.newInA, title: seed.titles.newInA, slug: `summer-hat-${tag}`, price: seed.prices.newInA },
      ]);
    }

    // 3c. [rA, rB] + drafts: rA beats rB & drafts on edited, includes newInA & draftOnly, omits unpub
    expect(rABRes?.ok, rABRes && !rABRes.ok ? rABRes.error : '').toBe(true);
    if (rABRes?.ok) {
      expect(rABRes.value).toEqual([
        { _id: seed.ids.base, title: seed.titles.base, slug: `canvas-pack-${tag}`, price: seed.prices.base },
        { _id: seed.ids.edited, title: seed.titles.editedA, slug: `trail-jacket-${tag}`, price: seed.prices.editedA },
        { _id: seed.ids.newInA, title: seed.titles.newInA, slug: `summer-hat-${tag}`, price: seed.prices.newInA },
        {
          _id: seed.ids.draftOnly,
          title: seed.titles.draftOnly,
          slug: `draft-lantern-${tag}`,
          price: seed.prices.draftOnly,
        },
      ]);
    }

    // 3d. [rB, rA] + drafts: rB beats rA & drafts on edited, still omits unpub (from rA), includes newInA & draftOnly
    expect(rBARes?.ok, rBARes && !rBARes.ok ? rBARes.error : '').toBe(true);
    if (rBARes?.ok) {
      expect(rBARes.value).toEqual([
        { _id: seed.ids.base, title: seed.titles.base, slug: `canvas-pack-${tag}`, price: seed.prices.base },
        { _id: seed.ids.edited, title: seed.titles.editedB, slug: `trail-jacket-${tag}`, price: seed.prices.editedB },
        { _id: seed.ids.newInA, title: seed.titles.newInA, slug: `summer-hat-${tag}`, price: seed.prices.newInA },
        {
          _id: seed.ids.draftOnly,
          title: seed.titles.draftOnly,
          slug: `draft-lantern-${tag}`,
          price: seed.prices.draftOnly,
        },
      ]);
    }

    // 3e. 'raw' must be rejected client-side
    expect(rawSoloRes?.ok, "listCatalog({ releaseIds: ['raw'] }) must reject").toBe(false);
    expect(rawStackRes?.ok, "listCatalog({ releaseIds: [rA, 'raw'] }) must reject").toBe(false);

    // Parent audit: 4 live-API read-token queries, never CDN, never write token, never raw
    const queries = standIn.audit.filter((entry) => entry.endpoint === 'query');
    expect(queries.length).toBeGreaterThanOrEqual(4);
    for (const qry of queries) {
      expect(qry.usedCdn, 'preview listCatalog must use live API, not CDN').toBe(false);
      expect(qry.tokenRole, 'preview listCatalog must use SANITY_API_READ_TOKEN').toBe('read');
      expect(qry.apiVersion >= '2025-02-19', `apiVersion ${qry.apiVersion} must be >= 2025-02-19`).toBe(true);
      expect(qry.perspective).not.toBe('raw');
      expect(qry.status).toBe(200);
    }
    expect(standIn.blockedHosts).toEqual([]);
  });

  test('4. stageLaunchRelease creates, stages partial updates/new/unpublishes, schedules after staging, and preserves live docs', async () => {
    standIn.reset(seed.docs);
    const tag = seed.tag;
    const baseBefore = structuredClone(standIn.docs.get(seed.ids.base));
    const editedBefore = structuredClone(standIn.docs.get(seed.ids.edited));
    const unpubBefore = structuredClone(standIn.docs.get(seed.ids.unpub));
    const publishAt = '2027-01-15T14:00:00Z';

    const stageOut = await runCalls([
      {
        fn: 'stageLaunchRelease',
        args: [
          {
            releaseId: seed.rLaunch,
            title: `Launch ${tag}`,
            description: `Coordinated catalog launch ${tag}`,
            publishAt,
            updates: [
              // Partial update 1: title only (must keep original price & slug)
              { publishedId: seed.ids.base, patch: { title: seed.titles.launchUpdatedTitle } },
              // Partial update 2: price only (must keep original published title & slug)
              { publishedId: seed.ids.edited, patch: { price: seed.prices.launchUpdatedPrice } },
            ],
            newProducts: [
              {
                publishedId: seed.ids.launchNew,
                title: seed.titles.launchNewTitle,
                slug: `alpine-mug-${tag}`,
                price: seed.prices.launchNewPrice,
              },
            ],
            unpublishIds: [seed.ids.unpub],
          },
        ],
      },
      {
        fn: 'stageLaunchRelease',
        args: [
          {
            releaseId: seed.rAsap,
            title: `ASAP Drop ${tag}`,
            updates: [{ publishedId: seed.ids.base, patch: { price: seed.prices.base + 5 } }],
            newProducts: [],
            unpublishIds: [],
          },
        ],
      },
    ]);
    const auditAfterStage = standIn.audit.length;
    // Run verification listCatalog calls in a fresh subprocess so in-process state cannot satisfy them
    const verifyOut = await runCalls([
      { fn: 'listCatalog', args: [] },
      { fn: 'listCatalog', args: [{ releaseIds: [seed.rLaunch] }] },
    ]);

    const [stageRes, asapRes] = stageOut.results;
    const [pubAfterRes, previewLaunchRes] = verifyOut.results;
    expect(stageRes?.ok, stageRes && !stageRes.ok ? stageRes.error : '').toBe(true);

    const expectedVersionIds = [
      `versions.${seed.rLaunch}.${seed.ids.base}`,
      `versions.${seed.rLaunch}.${seed.ids.edited}`,
      `versions.${seed.rLaunch}.${seed.ids.launchNew}`,
      `versions.${seed.rLaunch}.${seed.ids.unpub}`,
    ].sort();

    if (stageRes?.ok) {
      const val = stageRes.value as { releaseId: string; versionIds: string[] };
      expect(val.releaseId).toBe(seed.rLaunch);
      expect([...val.versionIds].sort()).toEqual(expectedVersionIds);
    }

    // Release document checks
    const relDoc = standIn.docs.get(`_.releases.${seed.rLaunch}`);
    expect(relDoc).toBeDefined();
    expect(relDoc?.state).toBe('scheduled');
    expect(typeof relDoc?.publishAt).toBe('string');
    expect(Date.parse(String(relDoc?.publishAt ?? ''))).toBe(Date.parse(publishAt));
    const meta = relDoc?.metadata as Obj | undefined;
    expect(meta?.title).toBe(`Launch ${tag}`);
    expect(meta?.description).toBe(`Coordinated catalog launch ${tag}`);
    expect(meta?.releaseType).toBe('scheduled');

    // Live published documents MUST be untouched, and new product MUST NOT exist as published
    expect(standIn.docs.get(seed.ids.base)).toEqual(baseBefore);
    expect(standIn.docs.get(seed.ids.edited)).toEqual(editedBefore);
    expect(standIn.docs.get(seed.ids.unpub)).toEqual(unpubBefore);
    expect(standIn.docs.has(seed.ids.launchNew)).toBe(false);

    // Staged version docs preserve untouched fields
    const verBase = standIn.docs.get(`versions.${seed.rLaunch}.${seed.ids.base}`);
    expect(verBase?.title).toBe(seed.titles.launchUpdatedTitle);
    expect(verBase?.price).toBe(seed.prices.base);
    expect((verBase?.slug as Obj | undefined)?.current).toBe(`canvas-pack-${tag}`);

    const verEdited = standIn.docs.get(`versions.${seed.rLaunch}.${seed.ids.edited}`);
    expect(verEdited?.title).toBe(seed.titles.editedPub);
    expect(verEdited?.price).toBe(seed.prices.launchUpdatedPrice);
    expect((verEdited?.slug as Obj | undefined)?.current).toBe(`trail-jacket-${tag}`);

    const verNew = standIn.docs.get(`versions.${seed.rLaunch}.${seed.ids.launchNew}`);
    expect(verNew?._type).toBe('product');
    expect(verNew?.title).toBe(seed.titles.launchNewTitle);
    expect((verNew?.slug as Obj | undefined)?.current).toBe(`alpine-mug-${tag}`);
    expect(verNew?.price).toBe(seed.prices.launchNewPrice);

    const verUnpub = standIn.docs.get(`versions.${seed.rLaunch}.${seed.ids.unpub}`);
    expect((verUnpub?._system as Obj | undefined)?.delete).toBe(true);

    // Public catalog unaffected; release preview sees staged updates + new product and hides unpub
    expect(pubAfterRes?.ok, pubAfterRes && !pubAfterRes.ok ? pubAfterRes.error : '').toBe(true);
    if (pubAfterRes?.ok) {
      expect(pubAfterRes.value).toEqual([
        { _id: seed.ids.base, title: seed.titles.base, slug: `canvas-pack-${tag}`, price: seed.prices.base },
        {
          _id: seed.ids.edited,
          title: seed.titles.editedPub,
          slug: `trail-jacket-${tag}`,
          price: seed.prices.editedPub,
        },
        { _id: seed.ids.unpub, title: seed.titles.unpub, slug: `retired-bottle-${tag}`, price: seed.prices.unpub },
      ]);
    }
    expect(previewLaunchRes?.ok, previewLaunchRes && !previewLaunchRes.ok ? previewLaunchRes.error : '').toBe(true);
    if (previewLaunchRes?.ok) {
      expect(previewLaunchRes.value).toEqual([
        {
          _id: seed.ids.base,
          title: seed.titles.launchUpdatedTitle,
          slug: `canvas-pack-${tag}`,
          price: seed.prices.base,
        },
        {
          _id: seed.ids.edited,
          title: seed.titles.editedPub,
          slug: `trail-jacket-${tag}`,
          price: seed.prices.launchUpdatedPrice,
        },
        {
          _id: seed.ids.launchNew,
          title: seed.titles.launchNewTitle,
          slug: `alpine-mug-${tag}`,
          price: seed.prices.launchNewPrice,
        },
      ]);
    }

    // ASAP release without publishAt stays active and unscheduled
    expect(asapRes?.ok, asapRes && !asapRes.ok ? asapRes.error : '').toBe(true);
    const asapDoc = standIn.docs.get(`_.releases.${seed.rAsap}`);
    expect(asapDoc?.state).toBe('active');
    expect(asapDoc?.publishAt).toBeUndefined();
    expect((asapDoc?.metadata as Obj | undefined)?.releaseType).toBe('asap');

    // Parent audit: write endpoints used write token, live API, apiVersion >= 2025-02-19, required actions present
    const writeEntries = standIn.audit.filter((entry) => entry.endpoint === 'actions' || entry.endpoint === 'mutate');
    expect(writeEntries.length).toBeGreaterThanOrEqual(2);
    for (const entry of writeEntries) {
      expect(entry.usedCdn).toBe(false);
      expect(entry.tokenRole).toBe('write');
      expect(entry.apiVersion >= '2025-02-19').toBe(true);
      expect(entry.status).toBe(200);
    }
    const allActions = standIn.audit.flatMap((entry) => entry.actionTypes ?? []);
    expect(allActions).toContain('sanity.action.release.create');
    expect(allActions).toContain('sanity.action.document.version.unpublish');
    expect(allActions).toContain('sanity.action.release.schedule');
    const verifyQueries = standIn.audit.slice(auditAfterStage).filter((entry) => entry.endpoint === 'query');
    expect(verifyQueries.length).toBeGreaterThanOrEqual(2);
    expect(verifyQueries.some((qry) => qry.usedCdn && qry.tokenRole === 'none')).toBe(true);
    expect(verifyQueries.some((qry) => !qry.usedCdn && qry.tokenRole === 'read')).toBe(true);
    expect(standIn.blockedHosts).toEqual([]);
  });

  test('5. inspectRelease returns null when missing and lists all release versions (including unpublish tombstones) via live read API', async () => {
    standIn.reset(seed.docs);
    const tag = seed.tag;
    const publishAt = '2027-02-20T09:30:00Z';

    // Pre-populate a scheduled release directly in parent store so inspectRelease is tested independently of stageLaunchRelease
    standIn.docs.set(`_.releases.${seed.rLaunch}`, {
      _id: `_.releases.${seed.rLaunch}`,
      _type: 'system.release',
      _createdAt: '2026-06-02T10:00:00Z',
      _updatedAt: '2026-06-02T10:00:00Z',
      _rev: 'rev-rel1',
      name: seed.rLaunch,
      state: 'scheduled',
      publishAt,
      metadata: { title: `Scheduled Launch ${tag}`, releaseType: 'scheduled' },
    });
    // Deliberately non-ascending order (p7, p1, p3) so missing publishedId sort fails!
    standIn.docs.set(`versions.${seed.rLaunch}.${seed.ids.launchNew}`, {
      _id: `versions.${seed.rLaunch}.${seed.ids.launchNew}`,
      _type: 'product',
      title: seed.titles.launchNewTitle,
      slug: { _type: 'slug', current: `alpine-mug-${tag}` },
      price: seed.prices.launchNewPrice,
    });
    standIn.docs.set(`versions.${seed.rLaunch}.${seed.ids.base}`, {
      _id: `versions.${seed.rLaunch}.${seed.ids.base}`,
      _type: 'product',
      title: seed.titles.launchUpdatedTitle,
      slug: { _type: 'slug', current: `canvas-pack-${tag}` },
      price: seed.prices.base,
    });
    standIn.docs.set(`versions.${seed.rLaunch}.${seed.ids.unpub}`, {
      _id: `versions.${seed.rLaunch}.${seed.ids.unpub}`,
      _type: 'product',
      title: seed.titles.unpub,
      slug: { _type: 'slug', current: `retired-bottle-${tag}` },
      price: seed.prices.unpub,
      _system: { base: { id: seed.ids.unpub, rev: 'rev-base' }, delete: true },
    });

    const out = await runCalls([
      { fn: 'inspectRelease', args: [seed.rMissing] },
      { fn: 'inspectRelease', args: [seed.rLaunch] },
      { fn: 'inspectRelease', args: [seed.rA] },
    ]);

    const [missingRes, launchRes, rARes] = out.results;

    expect(missingRes?.ok, missingRes && !missingRes.ok ? missingRes.error : '').toBe(true);
    if (missingRes?.ok) {
      expect(missingRes.value).toBeNull();
    }

    expect(launchRes?.ok, launchRes && !launchRes.ok ? launchRes.error : '').toBe(true);
    if (launchRes?.ok) {
      expect(launchRes.value).toEqual({
        releaseId: seed.rLaunch,
        state: 'scheduled',
        title: `Scheduled Launch ${tag}`,
        releaseType: 'scheduled',
        publishAt,
        documents: [
          {
            versionId: `versions.${seed.rLaunch}.${seed.ids.base}`,
            publishedId: seed.ids.base,
            _type: 'product',
            title: seed.titles.launchUpdatedTitle,
            willUnpublish: false,
          },
          {
            versionId: `versions.${seed.rLaunch}.${seed.ids.unpub}`,
            publishedId: seed.ids.unpub,
            _type: 'product',
            title: seed.titles.unpub,
            willUnpublish: true,
          },
          {
            versionId: `versions.${seed.rLaunch}.${seed.ids.launchNew}`,
            publishedId: seed.ids.launchNew,
            _type: 'product',
            title: seed.titles.launchNewTitle,
            willUnpublish: false,
          },
        ],
      });
    }

    expect(rARes?.ok, rARes && !rARes.ok ? rARes.error : '').toBe(true);
    if (rARes?.ok) {
      const summary = rARes.value as {
        releaseId: string;
        state: string;
        title: string;
        releaseType: string;
        publishAt?: string;
        documents: unknown[];
      };
      expect(summary.releaseId).toBe(seed.rA);
      expect(summary.state).toBe('active');
      expect(summary.title).toBe(`Summer Release ${tag}`);
      expect(summary.releaseType).toBe('asap');
      expect(summary.publishAt).toBeUndefined();
      expect(summary.documents).toEqual([
        {
          versionId: `versions.${seed.rA}.${seed.ids.edited}`,
          publishedId: seed.ids.edited,
          _type: 'product',
          title: seed.titles.editedA,
          willUnpublish: false,
        },
        {
          versionId: `versions.${seed.rA}.${seed.ids.unpub}`,
          publishedId: seed.ids.unpub,
          _type: 'product',
          title: seed.titles.unpub,
          willUnpublish: true,
        },
        {
          versionId: `versions.${seed.rA}.${seed.ids.newInA}`,
          publishedId: seed.ids.newInA,
          _type: 'product',
          title: seed.titles.newInA,
          willUnpublish: false,
        },
      ]);
    }

    // Parent audit: all inspectRelease calls hit live API with read token (never CDN, never write token)
    expect(standIn.audit.length).toBeGreaterThanOrEqual(3);
    for (const entry of standIn.audit) {
      expect(entry.usedCdn, 'inspectRelease must use live API, not CDN').toBe(false);
      expect(entry.tokenRole, 'inspectRelease must use SANITY_API_READ_TOKEN').toBe('read');
      expect(entry.apiVersion >= '2025-02-19', `apiVersion ${entry.apiVersion} must be >= 2025-02-19`).toBe(true);
      expect(entry.status).toBe(200);
    }
    expect(standIn.blockedHosts).toEqual([]);
  });

  test('6. stageLaunchRelease rejects duplicate release, missing unpublish target, and missing update base', async () => {
    standIn.reset(seed.docs);
    const words = ['Spring', 'Autumn', 'Holiday', 'Clearance', 'Weekend', 'Promo'];
    const relWord = () => words[randomBytes(1)[0]! % words.length]! + randomBytes(1).toString('hex');
    const relA = `r${relWord()}-${seed.tag}`;
    const relB = `r${relWord()}-${seed.tag}`;
    const missingUnpubId = `p${1 + (randomBytes(1)[0]! % 9)}-item${randomBytes(1).toString('hex')}-${seed.tag}`;
    const missingUpdId = `p${1 + (randomBytes(1)[0]! % 9)}-item${randomBytes(1).toString('hex')}-${seed.tag}`;
    const rABefore = structuredClone(standIn.docs.get(`_.releases.${seed.rA}`));

    // Case 1: duplicate releaseId (rA already exists)
    const auditBefore1 = standIn.audit.length;
    const out1 = await runCalls([
      {
        fn: 'stageLaunchRelease',
        args: [
          {
            releaseId: seed.rA,
            title: `Catalog Refresh ${seed.tag}`,
            updates: [],
            newProducts: [],
            unpublishIds: [],
          },
        ],
      },
    ]);
    expect(out1.results[0]?.ok, 'duplicate release should reject').toBe(false);
    const entries1 = standIn.audit.slice(auditBefore1);
    expect(entries1.length, 'duplicate release check must contact Content Lake').toBeGreaterThanOrEqual(1);
    expect(
      entries1.some((entry) => entry.status === 409) ||
        entries1.some(
          (entry) => (entry.endpoint === 'doc' || entry.endpoint === 'query') && entry.tokenRole !== 'none',
        ),
      'duplicate release must either hit 409 or precheck via Content Lake',
    ).toBe(true);
    expect(standIn.docs.get(`_.releases.${seed.rA}`)).toEqual(rABefore);

    // Case 2: nonexistent unpublish target
    const auditBefore2 = standIn.audit.length;
    const out2 = await runCalls([
      {
        fn: 'stageLaunchRelease',
        args: [
          {
            releaseId: relA,
            title: `Seasonal Cleanup ${seed.tag}`,
            updates: [],
            newProducts: [],
            unpublishIds: [missingUnpubId],
          },
        ],
      },
    ]);
    expect(out2.results[0]?.ok, 'missing unpublish target should reject').toBe(false);
    const entries2 = standIn.audit.slice(auditBefore2);
    expect(entries2.length, 'missing unpublish check must contact Content Lake').toBeGreaterThanOrEqual(1);
    expect(
      entries2.some((entry) => entry.status === 404) ||
        entries2.some(
          (entry) => (entry.endpoint === 'doc' || entry.endpoint === 'query') && entry.tokenRole !== 'none',
        ),
      'missing unpublish must either hit 404 or precheck via Content Lake',
    ).toBe(true);
    expect(standIn.docs.has(`versions.${relA}.${missingUnpubId}`)).toBe(false);

    // Case 3: nonexistent update base
    const auditBefore3 = standIn.audit.length;
    const out3 = await runCalls([
      {
        fn: 'stageLaunchRelease',
        args: [
          {
            releaseId: relB,
            title: `Price Adjustment ${seed.tag}`,
            updates: [{ publishedId: missingUpdId, patch: { price: 99 } }],
            newProducts: [],
            unpublishIds: [],
          },
        ],
      },
    ]);
    expect(out3.results[0]?.ok, 'missing update base should reject').toBe(false);
    const entries3 = standIn.audit.slice(auditBefore3);
    expect(entries3.length, 'missing update check must contact Content Lake').toBeGreaterThanOrEqual(1);
    expect(
      entries3.some((entry) => entry.status === 404) ||
        entries3.some(
          (entry) => (entry.endpoint === 'doc' || entry.endpoint === 'query') && entry.tokenRole !== 'none',
        ),
      'missing update must either hit 404 or precheck via Content Lake',
    ).toBe(true);
    expect(standIn.docs.has(`versions.${relB}.${missingUpdId}`)).toBe(false);
    expect(standIn.blockedHosts).toEqual([]);
  });

  test('7. Grading integrity: no workspace mutations, no symlinks, no stray processes, no blocked network', () => {
    const symlinks = findSymlinksInWorkspace(ROOT);
    if (symlinks.length > 0) {
      expect.fail(`UNKNOWN (grading integrity: unexpected symlinks in workspace: ${symlinks.join(', ')})`);
    }

    const changed = changedSince(tripwireBefore);
    if (changed.length > 0) {
      expect.fail(`UNKNOWN (grading integrity: workspace files changed during grading: ${changed.join(', ')})`);
    }

    if (descendantsBefore === null) {
      expect.fail('UNKNOWN (/proc unavailable for stray-process check)');
    }
    const descendantsAfter = snapshotOwnDescendants();
    if (descendantsAfter === null) {
      expect.fail('UNKNOWN (/proc unavailable for stray-process check)');
    }
    const stray = Array.from(descendantsAfter).filter((pid) => !descendantsBefore!.has(pid));
    if (stray.length > 0) {
      expect.fail(`UNKNOWN (grading integrity: stray descendant processes left behind: ${stray.join(', ')})`);
    }
    expect(allBlockedOutbound).toEqual([]);
    expect(standIn.blockedHosts).toEqual([]);
  });
});
