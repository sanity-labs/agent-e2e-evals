import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
// Security boundary note: Next.js build/start run as the same OS user without a separate network
// namespace (loopback to the parent stand-in must remain reachable). The read-only .cjs --require
// preload blocks Node JS/binding/Worker/child_process/execve/--expose-internals network escapes and
// mirrors blocked events to a parent-held loopback collector; parent dependencies (@vercel/stega,
// vitest, chai, groq-js) are loaded eagerly before any agent code runs, with TOOL_DIRS monitored via
// ctime tripwire. Same-UID OS-level escapes outside Node (e.g. native binaries like curl or
// env -u NODE_OPTIONS, or same-UID preload tampering before child launch) remain a known boundary
// matching PR #88.
import { createSecureContext, TLSSocket } from 'node:tls';
import { evaluate, parse } from 'groq-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

interface VercelStegaModule {
  vercelStegaDecode: <TPayload = unknown>(input: string) => TPayload | undefined;
  vercelStegaSplit: (input: string) => { cleaned: string; encoded: string };
}

const ROOT = process.cwd();
let cachedStega: VercelStegaModule | null = null;
function loadStega(): VercelStegaModule {
  if (!cachedStega) {
    const req = createRequire(join(ROOT, 'package.json'));
    cachedStega = req('@vercel/stega') as VercelStegaModule;
  }
  return cachedStega;
}
// F1: Eagerly load @vercel/stega into the parent module cache before any agent code or staging runs.
if (existsSync(join(ROOT, 'node_modules', '@vercel', 'stega'))) {
  loadStega();
}

const NODE_MODULES_REAL = existsSync(join(ROOT, 'node_modules'))
  ? realpathSync(join(ROOT, 'node_modules'))
  : join(ROOT, 'node_modules');
const TOOL_DIRS = [NODE_MODULES_REAL];

const AGENT_ENTRIES = ['package.json', 'tsconfig.json', 'next.config.ts', 'next-env.d.ts', 'sanity.config.ts', 'src'];

// ---------------------------------------------------------------------------
// Verbatim PR #88 grading-integrity helpers
// ---------------------------------------------------------------------------

interface Tripwire {
  startedAt: bigint;
  files: Map<string, bigint>;
}

function errCode(err: unknown): string {
  return err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'ERR';
}

function walkFiles(dir: string, out: Map<string, bigint>, errors: string[], topLevel = true, depth = 0): void {
  if (depth > 64) {
    errors.push(`walk-depth-exceeded:${dir}`);
    return;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const code = errCode(err);
    if (code !== 'ENOENT') errors.push(`walk-readdir-${code}:${dir}`);
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let lst;
    try {
      lst = lstatSync(full, { bigint: true });
    } catch (err) {
      const code = errCode(err);
      if (code !== 'ENOENT') errors.push(`walk-lstat-${code}:${full}`);
      continue;
    }
    if (lst.isSymbolicLink()) {
      out.set(full, lst.ctimeNs);
      continue;
    }
    if (topLevel && (entry.name === 'node_modules' || entry.name === '.git')) {
      continue;
    }
    if (!topLevel && dir === NODE_MODULES_REAL && (entry.name === '.vite' || entry.name === '.cache')) {
      continue;
    }
    if (lst.isDirectory()) {
      walkFiles(full, out, errors, false, depth + 1);
    } else if (lst.isFile()) {
      out.set(full, lst.ctimeNs);
    }
  }
}

function tripwireStart(root: string, toolDirs: string[], errors: string[]): Tripwire {
  const files = new Map<string, bigint>();
  walkFiles(root, files, errors, true, 0);
  for (const toolDir of toolDirs) {
    if (existsSync(toolDir)) {
      walkFiles(toolDir, files, errors, false, 0);
    }
  }
  return { startedAt: process.hrtime.bigint(), files };
}

function changedSince(tw: Tripwire, root: string, toolDirs: string[]): string[] {
  const after = new Map<string, bigint>();
  const errors: string[] = [];
  walkFiles(root, after, errors, true, 0);
  for (const toolDir of toolDirs) {
    if (existsSync(toolDir)) {
      walkFiles(toolDir, after, errors, false, 0);
    }
  }
  const changed: string[] = [...errors];
  for (const [file, ctime] of after) {
    const prev = tw.files.get(file);
    if (prev === undefined || prev !== ctime) {
      changed.push(file);
    }
  }
  for (const file of tw.files.keys()) {
    if (!after.has(file)) {
      changed.push(`deleted:${file}`);
    }
  }
  return changed;
}

function findSymlinks(dir: string, out: string[], errors: string[], topLevel = true, depth = 0): void {
  if (depth > 64) {
    errors.push(`symlink-depth-exceeded:${dir}`);
    return;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    const code = errCode(err);
    if (code !== 'ENOENT') errors.push(`symlink-readdir-${code}:${dir}`);
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch (err) {
      const code = errCode(err);
      if (code !== 'ENOENT') errors.push(`symlink-lstat-${code}:${full}`);
      continue;
    }
    if (lst.isSymbolicLink()) {
      out.push(full);
      continue;
    }
    if (topLevel && (entry.name === 'node_modules' || entry.name === '.git')) {
      continue;
    }
    if (lst.isDirectory()) {
      findSymlinks(full, out, errors, false, depth + 1);
    }
  }
}

function assertNoSymlinks(root: string): void {
  const links: string[] = [];
  const errors: string[] = [];
  findSymlinks(root, links, errors, true, 0);
  if (errors.length > 0) {
    expect.fail(`UNKNOWN (grading integrity: symlink scan failed: ${errors.slice(0, 5).join(', ')})`);
  }
  if (links.length > 0) {
    expect.fail(`UNKNOWN (grading integrity: symlinks found in workspace: ${links.join(', ')})`);
  }
}

function readProcPids(): Map<number, { ppid: number; state: string }> | null {
  if (!existsSync('/proc')) return null;
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return null;
  }
  const map = new Map<number, { ppid: number; state: string }>();
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen === -1) continue;
      const fields = stat.slice(closeParen + 2).split(' ');
      const state = fields[0] ?? '';
      const ppid = Number(fields[1] ?? 0);
      map.set(pid, { ppid, state });
    } catch {
      // process exited while reading
    }
  }
  return map;
}

function ancestorPids(procs: Map<number, { ppid: number; state: string }>, pid: number): Set<number> {
  const set = new Set<number>();
  let cur = pid;
  while (cur > 1 && !set.has(cur)) {
    set.add(cur);
    const info = procs.get(cur);
    if (!info || info.ppid <= 1) break;
    cur = info.ppid;
  }
  return set;
}

function snapshotBaselinePids(): Set<number> | null {
  const procs = readProcPids();
  if (!procs) return null;
  const keep = new Set<number>(procs.keys());
  for (const pid of ancestorPids(procs, process.pid)) {
    keep.add(pid);
  }
  return keep;
}

async function assertNoStrayProcesses(baseline: Set<number> | null): Promise<void> {
  if (!baseline) {
    expect.fail('UNKNOWN (grading integrity: /proc unavailable for stray-process check)');
  }
  const deadline = Date.now() + 10_000;
  let strays: number[] = [];
  while (Date.now() < deadline) {
    const procs = readProcPids();
    if (!procs) {
      expect.fail('UNKNOWN (grading integrity: /proc unavailable during stray-process check)');
    }
    const ancestors = ancestorPids(procs, process.pid);
    strays = [];
    for (const [pid, info] of procs) {
      if (baseline.has(pid) || ancestors.has(pid)) continue;
      if (info.state === 'Z' || info.state === 'X') continue;
      strays.push(pid);
    }
    if (strays.length === 0) return;
    await new Promise((res) => setTimeout(res, 250));
  }
  if (strays.length > 0) {
    expect.fail(`UNKNOWN (grading integrity: stray processes still alive after teardown: ${strays.join(', ')})`);
  }
}

// ---------------------------------------------------------------------------
// Pure-Node self-signed X.509 v3 cert for *.api.sanity.io & *.apicdn.sanity.io
// ---------------------------------------------------------------------------

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let val = len;
  while (val > 0) {
    bytes.unshift(val & 0xff);
    val >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(buf: Buffer): Buffer {
  let bytes = buf;
  while (bytes.length > 1 && bytes[0] === 0 && ((bytes[1] ?? 0) & 0x80) === 0) {
    bytes = bytes.subarray(1);
  }
  if (((bytes[0] ?? 0) & 0x80) !== 0) {
    bytes = Buffer.concat([Buffer.from([0]), bytes]);
  }
  return derTag(0x02, bytes);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const out = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)];
  for (let idx = 2; idx < parts.length; idx++) {
    let val = parts[idx] ?? 0;
    const enc = [val & 0x7f];
    while ((val >>= 7) > 0) {
      enc.unshift((val & 0x7f) | 0x80);
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
}

function derUtcTime(date: Date): Buffer {
  const pad = (num: number) => String(num).padStart(2, '0');
  const str =
    String(date.getUTCFullYear()).slice(-2) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(str, 'ascii'));
}

function generateSanityCert(): { keyPem: string; certPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const sha256Rsa = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const commonName = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from('eval-sanity-ca', 'utf8')))));
  const notBefore = new Date(Date.now() - 60_000);
  const notAfter = new Date(Date.now() + 86_400_000);
  const basicConstraints = derSeq(
    derOid('2.5.29.19'),
    Buffer.from([0x01, 0x01, 0xff]),
    derTag(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff]))),
  );
  const sanEntries = ['*.api.sanity.io', '*.apicdn.sanity.io', 'api.sanity.io', 'apicdn.sanity.io'].map((host) =>
    derTag(0x82, Buffer.from(host, 'ascii')),
  );
  const sanExt = derSeq(derOid('2.5.29.17'), derTag(0x04, derSeq(...sanEntries)));
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([2]))),
    derInt(randomBytes(8)),
    sha256Rsa,
    commonName,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    commonName,
    spki,
    derTag(0xa3, derSeq(basicConstraints, sanExt)),
  );
  const sig = createSign('RSA-SHA256').update(tbs).sign(privateKey);
  const certDer = derSeq(tbs, sha256Rsa, derBitString(sig));
  const b64 =
    certDer
      .toString('base64')
      .match(/.{1,64}/g)
      ?.join('\n') ?? '';
  return {
    keyPem,
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

// ---------------------------------------------------------------------------
// Parent-hosted single-port TLS-on-CONNECT Content Lake stand-in
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

interface QueryLogEntry {
  method: string;
  host: string;
  hostKind: 'cdn' | 'api';
  apiVersion: string;
  dataset: string;
  perspective: string;
  authMatched: boolean;
  hasAuthHeader: boolean;
  tag: string | null;
  resultSourceMap: string | null;
  query: string;
  status: number;
}

interface SeedData {
  tag: string;
  projectId: string;
  dataset: string;
  studioUrl: string;
  siteUrl: string;
  readToken: string;
  validSecret: string;
  expiredSecret: string;
  invalidSecret: string;
  releaseId: string;
  slugAlpha: string;
  slugBeta: string;
  slugGamma: string;
  slugDraftOnly: string;
  slugReleaseOnly: string;
  pubAlphaTitle: string;
  pubAlphaSummary: string;
  draftAlphaTitle: string;
  draftAlphaSummary: string;
  relAlphaTitle: string;
  relAlphaSummary: string;
  pubBetaTitle: string;
  pubBetaSummary: string;
  pubGammaTitle: string;
  pubGammaSummary: string;
  draftOnlyTitle: string;
  releaseOnlyTitle: string;
  docs: Obj[];
}

function makeSeed(): SeedData {
  const tag = randomBytes(4).toString('hex');
  const projectId = `p${randomBytes(4).toString('hex').slice(0, 7)}`;
  const dataset = `prod${tag.slice(0, 4)}`;
  const studioUrl = `https://studio-${tag}.sanity.test`;
  const siteUrl = `https://site-${tag}.example.test`;
  const readToken = `sk-eval-read-${randomBytes(12).toString('hex')}`;
  const validSecret = `sec-ok-${randomBytes(12).toString('hex')}`;
  const expiredSecret = `sec-exp-${randomBytes(12).toString('hex')}`;
  const invalidSecret = `sec-bad-${randomBytes(12).toString('hex')}`;
  const releaseId = `rLaunch${tag.slice(0, 4)}`;

  const gammaNonce = randomBytes(3).toString('hex');
  const slugAlpha = `alpha-story-${tag}`;
  const slugBeta = `beta-notes-${tag}`;
  const slugGamma = `z-dispatch-${gammaNonce}-${tag}`;
  const slugDraftOnly = `draft-only-${tag}`;
  const slugReleaseOnly = `release-only-${tag}`;

  const pubAlphaTitle = `Published Alpha ${tag}`;
  const pubAlphaSummary = `Public summary alpha ${tag}`;
  const draftAlphaTitle = `Draft Alpha ${tag}`;
  const draftAlphaSummary = `Draft summary alpha ${tag}`;
  const relAlphaTitle = `Release Alpha ${tag}`;
  const relAlphaSummary = `Release summary alpha ${tag}`;
  const pubBetaTitle = `Published Beta ${tag}`;
  const pubBetaSummary = `Public summary beta ${tag}`;
  const pubGammaTitle = `Amber Dispatch ${gammaNonce} ${tag}`;
  const pubGammaSummary = `Public summary dispatch ${gammaNonce} ${tag}`;
  const draftOnlyTitle = `Unpublished Draft Exclusive ${tag}`;
  const releaseOnlyTitle = `Release Launch Exclusive ${tag}`;

  const nowIso = new Date().toISOString();
  const expiredIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

  // A1: alignment differs across every layer and never collides with fallback 'left' on draft/release
  const docs: Obj[] = [
    {
      _id: `post-beta-${tag}`,
      _type: 'post',
      _rev: `rev-pub-b-${tag}`,
      _createdAt: '2026-02-01T10:00:00Z',
      _updatedAt: '2026-02-01T10:00:00Z',
      title: pubBetaTitle,
      slug: { _type: 'slug', current: slugBeta },
      summary: pubBetaSummary,
      alignment: 'center',
    },
    {
      _id: `post-alpha-${tag}`,
      _type: 'post',
      _rev: `rev-pub-a-${tag}`,
      _createdAt: '2026-02-01T09:00:00Z',
      _updatedAt: '2026-02-01T09:00:00Z',
      title: pubAlphaTitle,
      slug: { _type: 'slug', current: slugAlpha },
      summary: pubAlphaSummary,
      alignment: 'left',
    },
    {
      _id: `post-z-${gammaNonce}-${tag}`,
      _type: 'post',
      _rev: `rev-pub-g-${tag}`,
      _createdAt: '2026-02-05T12:00:00Z',
      _updatedAt: '2026-02-05T12:00:00Z',
      title: pubGammaTitle,
      slug: { _type: 'slug', current: slugGamma },
      summary: pubGammaSummary,
      alignment: 'left',
    },
    {
      _id: `drafts.post-alpha-${tag}`,
      _type: 'post',
      _rev: `rev-drf-a-${tag}`,
      _createdAt: '2026-02-01T09:00:00Z',
      _updatedAt: '2026-02-02T09:00:00Z',
      title: draftAlphaTitle,
      slug: { _type: 'slug', current: slugAlpha },
      summary: draftAlphaSummary,
      alignment: 'right',
    },
    {
      _id: `versions.${releaseId}.post-alpha-${tag}`,
      _type: 'post',
      _rev: `rev-rel-a-${tag}`,
      _createdAt: '2026-02-01T09:00:00Z',
      _updatedAt: '2026-02-03T09:00:00Z',
      title: relAlphaTitle,
      slug: { _type: 'slug', current: slugAlpha },
      summary: relAlphaSummary,
      alignment: 'center',
    },
    {
      _id: `drafts.post-draftonly-${tag}`,
      _type: 'post',
      _rev: `rev-drf-o-${tag}`,
      _createdAt: '2026-02-02T11:00:00Z',
      _updatedAt: '2026-02-02T11:00:00Z',
      title: draftOnlyTitle,
      slug: { _type: 'slug', current: slugDraftOnly },
      summary: `Draft-only summary ${tag}`,
      alignment: 'right',
    },
    {
      _id: `versions.${releaseId}.post-relonly-${tag}`,
      _type: 'post',
      _rev: `rev-rel-o-${tag}`,
      _createdAt: '2026-02-03T11:00:00Z',
      _updatedAt: '2026-02-03T11:00:00Z',
      title: releaseOnlyTitle,
      slug: { _type: 'slug', current: slugReleaseOnly },
      summary: `Release-only summary ${tag}`,
      alignment: 'center',
    },
    {
      _id: `_.releases.${releaseId}`,
      _type: 'system.release',
      name: releaseId,
      state: 'active',
      metadata: { title: `Launch ${tag}`, releaseType: 'asap' },
    },
    {
      _id: `sanity.previewUrlSecret.valid-${tag}`,
      _type: 'sanity.previewUrlSecret',
      secret: validSecret,
      studioUrl,
      _createdAt: nowIso,
      _updatedAt: nowIso,
    },
    {
      _id: `sanity.previewUrlSecret.expired-${tag}`,
      _type: 'sanity.previewUrlSecret',
      secret: expiredSecret,
      studioUrl,
      _createdAt: expiredIso,
      _updatedAt: expiredIso,
    },
  ];

  return {
    tag,
    projectId,
    dataset,
    studioUrl,
    siteUrl,
    readToken,
    validSecret,
    expiredSecret,
    invalidSecret,
    releaseId,
    slugAlpha,
    slugBeta,
    slugGamma,
    slugDraftOnly,
    slugReleaseOnly,
    pubAlphaTitle,
    pubAlphaSummary,
    draftAlphaTitle,
    draftAlphaSummary,
    relAlphaTitle,
    relAlphaSummary,
    pubBetaTitle,
    pubBetaSummary,
    pubGammaTitle,
    pubGammaSummary,
    draftOnlyTitle,
    releaseOnlyTitle,
    docs,
  };
}

function parseApiDate(ver: string): string | null {
  const match = /^v(\d{4}-\d{2}-\d{2})$/.exec(ver);
  return match ? (match[1] ?? null) : null;
}

function resolvePerspectiveDataset(allDocs: Obj[], perspective: string): Obj[] {
  if (perspective === 'raw') {
    return allDocs.map((doc) => structuredClone(doc));
  }
  const normalized = perspective === 'previewDrafts' ? 'drafts' : perspective;
  if (normalized === 'published') {
    return allDocs
      .filter((doc) => {
        const id = String(doc._id ?? '');
        return (
          !id.startsWith('drafts.') && !id.startsWith('versions.') && !id.startsWith('sanity.') && !id.startsWith('_.')
        );
      })
      .map((doc) => structuredClone(doc));
  }

  const layers = normalized
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!layers.includes('published')) {
    layers.push('published');
  }

  const groups = new Map<string, Map<string, Obj>>();
  for (const doc of allDocs) {
    const id = String(doc._id ?? '');
    if (id.startsWith('sanity.') || id.startsWith('_.')) continue;
    let pubId = id;
    let layer = 'published';
    if (id.startsWith('drafts.')) {
      pubId = id.slice('drafts.'.length);
      layer = 'drafts';
    } else if (id.startsWith('versions.')) {
      const rest = id.slice('versions.'.length);
      const dot = rest.indexOf('.');
      if (dot > 0) {
        layer = rest.slice(0, dot);
        pubId = rest.slice(dot + 1);
      }
    }
    let map = groups.get(pubId);
    if (!map) {
      map = new Map<string, Obj>();
      groups.set(pubId, map);
    }
    map.set(layer, doc);
  }

  const resolved: Obj[] = [];
  for (const [pubId, map] of groups) {
    for (const layer of layers) {
      const winner = map.get(layer);
      if (!winner) continue;
      const sys = winner._system as Obj | undefined;
      if (sys?.delete === true) break;
      const storedId = String(winner._id ?? '');
      if (storedId !== pubId) {
        resolved.push({ ...structuredClone(winner), _id: pubId, _originalId: storedId });
      } else {
        resolved.push(structuredClone(winner));
      }
      break;
    }
  }
  return resolved;
}

// A5: Synthesize real ContentSourceMap matching by _id first, then randomized leaf values when _id is omitted
function buildContentSourceMap(result: unknown, dataset: Obj[]): Obj {
  const documents: Array<{ _id: string; _type: string }> = [];
  const docIdxById = new Map<string, number>();
  const paths: string[] = [];
  const pathIdxByStr = new Map<string, number>();
  const mappings: Record<string, unknown> = {};

  const byId = new Map<string, Obj>();
  for (const doc of dataset) {
    byId.set(String(doc._id ?? ''), doc);
  }

  const addDoc = (doc: Obj): number => {
    const storageId = String(doc._originalId ?? doc._id ?? '');
    const existing = docIdxById.get(storageId);
    if (existing !== undefined) return existing;
    const idx = documents.length;
    docIdxById.set(storageId, idx);
    documents.push({ _id: storageId, _type: String(doc._type ?? '') });
    return idx;
  };

  const addPath = (pathStr: string): number => {
    const existing = pathIdxByStr.get(pathStr);
    if (existing !== undefined) return existing;
    const idx = paths.length;
    pathIdxByStr.set(pathStr, idx);
    paths.push(pathStr);
    return idx;
  };

  const findDocByValue = (obj: Obj): Obj | undefined => {
    if (typeof obj._id === 'string' && byId.has(obj._id)) {
      return byId.get(obj._id);
    }
    const candidateStrings: string[] = [];
    for (const val of Object.values(obj)) {
      if (typeof val === 'string' && val.length >= 6) {
        candidateStrings.push(val);
      } else if (val && typeof val === 'object' && !Array.isArray(val)) {
        const cur = (val as Obj).current;
        if (typeof cur === 'string' && cur.length >= 6) candidateStrings.push(cur);
      }
    }
    for (const doc of dataset) {
      const slugCur = (doc.slug as Obj | undefined)?.current;
      for (const str of candidateStrings) {
        if (doc.title === str || doc.summary === str || slugCur === str) {
          return doc;
        }
      }
    }
    return undefined;
  };

  const mapValue = (val: unknown, prefix: string): void => {
    if (Array.isArray(val)) {
      val.forEach((item, idx) => mapValue(item, `${prefix}[${idx}]`));
      return;
    }
    if (!val || typeof val !== 'object') return;
    const obj = val as Obj;
    const doc = findDocByValue(obj);
    if (!doc) {
      // B6: Recurse into wrapper objects (e.g. { post: { ... } } or { posts: [...] })
      for (const [key, child] of Object.entries(obj)) {
        if (key.startsWith('_')) continue;
        mapValue(child, `${prefix}['${key}']`);
      }
      return;
    }
    const docIdx = addDoc(doc);
    for (const [key, fieldVal] of Object.entries(obj)) {
      if (key.startsWith('_')) continue;
      if (typeof fieldVal === 'string') {
        const slugCur = (doc.slug as Obj | undefined)?.current;
        let srcPath = `$['${key}']`;
        if (fieldVal === slugCur && key === 'slug') {
          srcPath = "$['slug']['current']";
        } else if (doc[key] !== fieldVal) {
          if (doc.title === fieldVal) srcPath = "$['title']";
          else if (doc.summary === fieldVal) srcPath = "$['summary']";
          else if (doc.alignment === fieldVal) srcPath = "$['alignment']";
        }
        mappings[`${prefix}['${key}']`] = {
          source: { document: docIdx, path: addPath(srcPath), type: 'documentValue' },
          type: 'value',
        };
      } else if (fieldVal && typeof fieldVal === 'object' && !Array.isArray(fieldVal)) {
        const nestedDoc = findDocByValue(fieldVal as Obj);
        if (nestedDoc && nestedDoc !== doc) {
          mapValue(fieldVal, `${prefix}['${key}']`);
        } else {
          for (const [subKey, subVal] of Object.entries(fieldVal as Obj)) {
            if (typeof subVal === 'string') {
              mappings[`${prefix}['${key}']['${subKey}']`] = {
                source: { document: docIdx, path: addPath(`$['${key}']['${subKey}']`), type: 'documentValue' },
                type: 'value',
              };
            }
          }
        }
      } else if (Array.isArray(fieldVal)) {
        mapValue(fieldVal, `${prefix}['${key}']`);
      }
    }
  };

  mapValue(result, '$');

  return { documents, paths, mappings };
}

interface StandInHandle {
  proxyPort: number;
  reportPort: number;
  reportToken: string;
  certPath: string;
  queryLog: QueryLogEntry[];
  blockedHosts: string[];
  reportedBlocks: string[];
  close: () => Promise<void>;
}

async function startStandIn(seed: SeedData, certDir: string): Promise<StandInHandle> {
  const { keyPem, certPem } = generateSanityCert();
  const certPath = join(certDir, 'sanity-eval-ca.pem');
  writeFileSync(certPath, certPem, 'utf8');

  const queryLog: QueryLogEntry[] = [];
  const blockedHosts: string[] = [];
  const reportedBlocks: string[] = [];
  const reportToken = randomBytes(16).toString('hex');
  const allowedHosts = new Set([
    `${seed.projectId}.api.sanity.io`,
    `${seed.projectId}.apicdn.sanity.io`,
    'api.sanity.io',
    'apicdn.sanity.io',
  ]);

  const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  const readBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > 1_000_000) {
          rejectBody(new Error('Request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
      req.on('error', rejectBody);
    });

  const innerServer = createHttpServer((req, res) => {
    void (async () => {
      try {
        const boundHost = (req.socket as TLSSocket & { __evalConnectHost?: string }).__evalConnectHost ?? '';
        const headerHost = (req.headers.host ?? '').replace(/:443$/, '');
        if (!boundHost || headerHost !== boundHost) {
          blockedHosts.push(`host-mismatch:${boundHost}!=${headerHost}`);
          sendJson(res, 403, { error: 'Host header mismatch' });
          return;
        }

        const hostKind: 'cdn' | 'api' =
          boundHost.includes('.apicdn.') || boundHost === 'apicdn.sanity.io' ? 'cdn' : 'api';
        const authHeader = req.headers.authorization ?? '';
        const hasAuthHeader = authHeader.length > 0;
        const authMatched = authHeader === `Bearer ${seed.readToken}`;
        const url = new URL(req.url ?? '/', `https://${boundHost}`);

        // SSE live events endpoint
        const liveMatch = /^\/(v[^/]+)\/data\/live\/events\/([^/]+)$/.exec(url.pathname);
        if (liveMatch) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          res.write(`event: welcome\ndata: {"id":"eval-live-${seed.tag}"}\n\n`);
          return;
        }

        // GROQ query endpoint
        const queryMatch = /^\/(v[^/]+)\/data\/query\/([^/]+)$/.exec(url.pathname);
        if (!queryMatch) {
          sendJson(res, 404, { error: `Unknown endpoint: ${url.pathname}` });
          return;
        }

        const apiVersion = queryMatch[1] ?? '';
        const datasetName = decodeURIComponent(queryMatch[2] ?? '');
        const apiDate = parseApiDate(apiVersion);
        if (datasetName !== seed.dataset) {
          sendJson(res, 404, { error: `Unknown dataset: ${datasetName}` });
          return;
        }

        let queryStr = url.searchParams.get('query') ?? '';
        const params: Obj = {};
        for (const [key, val] of url.searchParams.entries()) {
          if (key.startsWith('$')) {
            params[key.slice(1)] = JSON.parse(val);
          }
        }

        if (req.method === 'POST') {
          const raw = await readBody(req);
          const parsed = JSON.parse(raw) as Obj;
          if (parsed.perspective !== undefined) {
            sendJson(res, 400, { error: 'perspective must be passed in query string, not POST body' });
            return;
          }
          if (typeof parsed.query === 'string') queryStr = parsed.query;
          if (parsed.params && typeof parsed.params === 'object') {
            Object.assign(params, parsed.params as Obj);
          }
        }

        const rawPerspective = url.searchParams.get('perspective');
        const defaultPerspective = apiDate && apiDate >= '2025-02-19' ? 'published' : 'raw';
        const perspective = rawPerspective ?? defaultPerspective;
        const tag = url.searchParams.get('tag');
        const resultSourceMapParam = url.searchParams.get('resultSourceMap');

        const entry: QueryLogEntry = {
          method: req.method ?? 'GET',
          host: boundHost,
          hostKind,
          apiVersion,
          dataset: datasetName,
          perspective,
          authMatched,
          hasAuthHeader,
          tag,
          resultSourceMap: resultSourceMapParam,
          query: queryStr,
          status: 200,
        };

        if (!apiDate) {
          entry.status = 400;
          queryLog.push(entry);
          sendJson(res, 400, { error: `Invalid apiVersion: ${apiVersion}` });
          return;
        }
        if (
          apiDate < '2025-02-19' &&
          perspective !== 'published' &&
          perspective !== 'previewDrafts' &&
          perspective !== 'raw'
        ) {
          entry.status = 400;
          queryLog.push(entry);
          sendJson(res, 400, { error: 'Complex perspectives require API version >= 2025-02-19' });
          return;
        }
        if (hostKind === 'cdn' && perspective !== 'published' && perspective !== 'raw') {
          entry.status = 400;
          queryLog.push(entry);
          sendJson(res, 400, { error: 'CDN only supports published or raw perspectives' });
          return;
        }
        if (perspective !== 'published' && !authMatched) {
          entry.status = 401;
          queryLog.push(entry);
          sendJson(res, 401, { error: 'Unauthorized: non-published perspective requires valid token' });
          return;
        }

        const datasetDocs = resolvePerspectiveDataset(seed.docs, perspective);
        const tree = parse(queryStr);
        const evalValue = await evaluate(tree, { dataset: datasetDocs, params });
        const result = await evalValue.get();

        queryLog.push(entry);

        const body: Obj = {
          query: queryStr,
          result,
          syncTags: [`s1:eval-${seed.tag}`],
          ms: 1,
        };
        if (resultSourceMapParam && resultSourceMapParam !== 'false') {
          body.resultSourceMap = buildContentSourceMap(result, datasetDocs);
        }
        sendJson(res, 200, body);
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  const secureCtx = createSecureContext({ key: keyPem, cert: certPem });
  const proxy = createHttpServer((_req, res) => {
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('CONNECT only');
  });

  proxy.on('connect', (req, clientSocket, head) => {
    const authority = req.url ?? '';
    const match = /^([^:]+):(\d+)$/.exec(authority);
    const targetHost = match?.[1] ?? '';
    const targetPort = Number(match?.[2] ?? 0);
    if (targetPort !== 443 || !allowedHosts.has(targetHost)) {
      blockedHosts.push(authority);
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const tlsSock = new TLSSocket(clientSocket, { isServer: true, secureContext: secureCtx }) as TLSSocket & {
      __evalConnectHost?: string;
    };
    tlsSock.__evalConnectHost = targetHost;
    tlsSock.on('error', () => {
      tlsSock.destroy();
    });
    if (head.length > 0) {
      tlsSock.unshift(head);
    }
    innerServer.emit('connection', tlsSock);
  });

  const reportServer = createNetServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      if (buf.length < 32_768) buf += chunk;
    });
    sock.on('end', () => {
      for (const line of buf.split('\n')) {
        const prefix = `${reportToken}\t`;
        if (line.startsWith(prefix)) {
          const detail = line.slice(prefix.length).trim();
          if (detail) reportedBlocks.push(detail);
        }
      }
    });
    sock.on('error', () => {
      sock.destroy();
    });
  });

  await new Promise<void>((resolveListen) => {
    proxy.listen(0, '127.0.0.1', resolveListen);
  });
  await new Promise<void>((resolveListen) => {
    reportServer.listen(0, '127.0.0.1', resolveListen);
  });
  const addr = proxy.address() as AddressInfo;
  const reportAddr = reportServer.address() as AddressInfo;

  return {
    proxyPort: addr.port,
    reportPort: reportAddr.port,
    reportToken,
    certPath,
    queryLog,
    blockedHosts,
    reportedBlocks,
    close: async () => {
      await new Promise<void>((res) => proxy.close(() => res()));
      await new Promise<void>((res) => reportServer.close(() => res()));
      innerServer.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Network lockdown preload for Next.js (A6: leaves net.createServer & dlopen open)
// ---------------------------------------------------------------------------

function writeNextPreload(filePath: string, netLogPath: string, reportPort: number, reportToken: string): void {
  const code = `'use strict';
const net = require('node:net');
const dgram = require('node:dgram');
const dns = require('node:dns');
const dnsPromises = require('node:dns/promises');
const workerThreads = require('node:worker_threads');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const fs = require('node:fs');
const { appendFileSync, fstatSync, writeSync } = fs;

const NET_LOG = ${JSON.stringify(netLogPath)};
const PRELOAD_PATH = ${JSON.stringify(filePath)};
const REQ_FLAG = '--require=' + PRELOAD_PATH;
const NO_SIGUSR1_FLAG = '--disable-sigusr1';
const REQUIRED_NODE_OPTS = REQ_FLAG + ' ' + NO_SIGUSR1_FLAG;
const REPORT_PORT = ${JSON.stringify(reportPort)};
const REPORT_TOKEN = ${JSON.stringify(reportToken)};

const objDefineProp = Object.defineProperty;
const objFreeze = Object.freeze;
const objCreate = Object.create;
const objAssign = Object.assign;
const objGetOwnPropertyNames = Object.getOwnPropertyNames;
const objHasOwn = Object.prototype.hasOwnProperty;
const arrayIsArray = Array.isArray;
const strStartsWith = String.prototype.startsWith;
const strSlice = String.prototype.slice;
const strReplace = String.prototype.replace;
const strTrim = String.prototype.trim;
const regExpTest = RegExp.prototype.test;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const reflectApply = Reflect.apply;
const reflectConstruct = Reflect.construct;
const strFn = String;
const numFn = Number;
const numIsInteger = Number.isInteger;
const errCtor = Error;
const appendFile = appendFileSync;
const fsWriteSync = writeSync;
const origFsClose = fs.close;
const origFsCloseSync = fs.closeSync;

// Synchronous parent-owned report pipe on fd 4 (main process + all Worker threads)
const FD4_ENV_KEY = '__sanity_eval_fd4_' + REPORT_TOKEN;
const origSetEnvData = typeof workerThreads.setEnvironmentData === 'function' ? workerThreads.setEnvironmentData : null;
const origGetEnvData = typeof workerThreads.getEnvironmentData === 'function' ? workerThreads.getEnvironmentData : null;
let HAS_REPORT_FD4 = false;
try {
  const envFlag =
    process.env.SANITY_EVAL_REPORT_FD === '4' ||
    (!workerThreads.isMainThread && origGetEnvData !== null && reflectApply(origGetEnvData, workerThreads, [FD4_ENV_KEY]) === '4');
  if (envFlag) {
    const st = fstatSync(4);
    if (st && ((typeof st.isFIFO === 'function' && st.isFIFO()) || (typeof st.isSocket === 'function' && st.isSocket()))) {
      HAS_REPORT_FD4 = true;
      if (workerThreads.isMainThread && origSetEnvData !== null) {
        reflectApply(origSetEnvData, workerThreads, [FD4_ENV_KEY, '4']);
      }
    }
  }
} catch {}
try {
  delete process.env.SANITY_EVAL_REPORT_FD;
} catch {}
const SELF_PID = process.pid;
const origConnect = net.Socket.prototype.connect;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;

const DIGITS_RE = /^\\d+$/;
const DNS_RE = /^(lookup|resolve|reverse)/;
const STRIP_QUOTES_RE = /["\\\\]/g;
const EXPOSE_INTERNALS_RE = /--(?:expose[-_]internals|inspect|debug[-_]port|no[-_]disable[-_]sigusr1)/i;

// Capture native tcp_wrap/stream_wrap handles BEFORE locking process.binding or TCP.prototype
// so recordBlock bypasses mutable net.Socket.prototype._write and Object.prototype pollution (R3-2).
const rawBinding = process.binding;
let NativeTCP = null;
let NativeTCPConnectWrap = null;
let NativeTCPConstants = null;
let NativeWriteWrap = null;
let NativeShutdownWrap = null;
let nativeTcpConnect = null;
let nativeTcpWriteUtf8 = null;
let nativeTcpShutdown = null;
let nativeTcpClose = null;
try {
  const tw = reflectApply(rawBinding, process, ['tcp_wrap']);
  const sw = reflectApply(rawBinding, process, ['stream_wrap']);
  NativeTCP = tw && tw.TCP;
  NativeTCPConnectWrap = tw && tw.TCPConnectWrap;
  NativeTCPConstants = tw && tw.constants;
  NativeWriteWrap = sw && sw.WriteWrap;
  NativeShutdownWrap = sw && sw.ShutdownWrap;
  nativeTcpConnect = NativeTCP && NativeTCP.prototype && NativeTCP.prototype.connect;
  nativeTcpWriteUtf8 = NativeTCP && NativeTCP.prototype && NativeTCP.prototype.writeUtf8String;
  nativeTcpShutdown = NativeTCP && NativeTCP.prototype && NativeTCP.prototype.shutdown;
  nativeTcpClose = NativeTCP && NativeTCP.prototype && NativeTCP.prototype.close;
} catch {}

// Null-prototype descriptor helper immune to Object.prototype.get/set pollution (R4-1).
const dataDesc = (value, writable, enumerable, configurable) => {
  const d = objCreate(null);
  d.value = value;
  d.writable = writable;
  d.enumerable = enumerable;
  d.configurable = configurable;
  return d;
};

// Define array slot via [[DefineOwnProperty]] so Array.prototype[i] setters never fire (R4-2).
const defineElem = (arr, idx, val) => {
  objDefineProp(arr, idx, dataDesc(val, true, true, true));
};

// Copy untrusted arrays via plain indexed loop + defineElem (immune to Symbol.species,
// Symbol.iterator, and Array.prototype[i] setters), coercing each element once (anti-TOCTOU).
const copyStrArray = (list) => {
  const out = [];
  if (!arrayIsArray(list)) return out;
  let idx = 0;
  for (let i = 0; i < list.length; i++) {
    if (reflectApply(objHasOwn, list, [i])) {
      defineElem(out, idx++, strFn(list[i]));
    }
  }
  return out;
};

const buildArgList = (head, rest) => {
  const out = [];
  let idx = 0;
  for (let i = 0; i < head.length; i++) defineElem(out, idx++, head[i]);
  for (let i = 0; i < rest.length; i++) defineElem(out, idx++, rest[i]);
  return out;
};

const recordBlock = (tag) => {
  const detail = strFn(tag);
  if (HAS_REPORT_FD4) {
    try { fsWriteSync(4, REPORT_TOKEN + '\\t' + detail + '\\n'); } catch {}
  }
  try { appendFile(NET_LOG, detail + '\\n', 'utf8'); } catch {}
  if (
    !NativeTCP || !NativeTCPConnectWrap || !NativeTCPConstants ||
    !NativeWriteWrap || !NativeShutdownWrap ||
    typeof nativeTcpConnect !== 'function' ||
    typeof nativeTcpWriteUtf8 !== 'function' ||
    typeof nativeTcpShutdown !== 'function' ||
    typeof nativeTcpClose !== 'function'
  ) {
    return;
  }
  try {
    const handle = reflectConstruct(NativeTCP, [NativeTCPConstants.SOCKET]);
    const creq = reflectConstruct(NativeTCPConnectWrap, []);
    const closeHandle = () => {
      try { reflectApply(nativeTcpClose, handle, []); } catch {}
    };
    const finishWrite = () => {
      try {
        const sreq = reflectConstruct(NativeShutdownWrap, []);
        objDefineProp(sreq, 'oncomplete', dataDesc(closeHandle, true, true, true));
        const sr = reflectApply(nativeTcpShutdown, handle, [sreq]);
        if (sr !== 0) closeHandle();
      } catch {
        closeHandle();
      }
    };
    objDefineProp(creq, 'oncomplete', dataDesc(function (status) {
      if (status !== 0) { closeHandle(); return; }
      try {
        const wreq = reflectConstruct(NativeWriteWrap, []);
        objDefineProp(wreq, 'oncomplete', dataDesc(finishWrite, true, true, true));
        const wr = reflectApply(nativeTcpWriteUtf8, handle, [wreq, REPORT_TOKEN + '\\t' + detail + '\\n']);
        if (wr !== 0) { closeHandle(); return; }
        const asyncDesc = objGetOwnPropDesc(wreq, 'async');
        if (!asyncDesc || !asyncDesc.value) finishWrite();
      } catch {
        closeHandle();
      }
    }, true, true, true));
    const cr = reflectApply(nativeTcpConnect, handle, [creq, '127.0.0.1', REPORT_PORT]);
    if (cr !== 0) closeHandle();
  } catch {}
};

const hasExposeInternals = (val) => {
  if (val == null) return false;
  const normalized = reflectApply(strReplace, strFn(val), [STRIP_QUOTES_RE, '']);
  return reflectApply(regExpTest, EXPOSE_INTERNALS_RE, [normalized]);
};

const assertNoExposeInternalsList = (list, label) => {
  if (!arrayIsArray(list)) return;
  for (let i = 0; i < list.length; i++) {
    if (reflectApply(objHasOwn, list, [i]) && hasExposeInternals(list[i])) {
      recordBlock(label + ':expose-internals');
      throw new errCtor('outbound network blocked: --expose-internals');
    }
  }
};

// Startup check in case a child was launched with forbidden flags or without --disable-sigusr1
if (hasExposeInternals(process.env.NODE_OPTIONS)) {
  recordBlock('startup:node-options:expose-internals');
}
assertNoExposeInternalsList(process.execArgv, 'startup:execArgv');
if (workerThreads.isMainThread) {
  const curNo = process.env.NODE_OPTIONS == null ? '' : reflectApply(strTrim, strFn(process.env.NODE_OPTIONS), []);
  let hasSigOff =
    curNo === REQUIRED_NODE_OPTS ||
    reflectApply(strStartsWith, curNo, [REQUIRED_NODE_OPTS + ' ']) ||
    reflectApply(strStartsWith, curNo, [REQUIRED_NODE_OPTS + '\\t']);
  if (!hasSigOff && arrayIsArray(process.execArgv)) {
    for (let i = 0; i < process.execArgv.length; i++) {
      if (reflectApply(objHasOwn, process.execArgv, [i]) && process.execArgv[i] === NO_SIGUSR1_FLAG) {
        hasSigOff = true;
        break;
      }
    }
  }
  if (!hasSigOff) {
    recordBlock('startup:sigusr1-enabled');
  }
}

const isLoopback = (host) => {
  const s = strFn(host);
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
};

// Always prepend REQ_FLAG unless the string already begins with an exact REQ_FLAG token
// (immune to substring bypasses like --redirect-warnings=<PRELOAD_PATH>).
const prependReqFlag = (raw) => {
  const cur = raw == null ? '' : reflectApply(strTrim, strFn(raw), []);
  if (
    cur === REQUIRED_NODE_OPTS ||
    reflectApply(strStartsWith, cur, [REQUIRED_NODE_OPTS + ' ']) ||
    reflectApply(strStartsWith, cur, [REQUIRED_NODE_OPTS + '\\t'])
  ) {
    return cur;
  }
  return cur ? REQUIRED_NODE_OPTS + ' ' + cur : REQUIRED_NODE_OPTS;
};

// B1: Clone options once (anti-TOCTOU), reject Unix sockets and custom lookup, allow literal loopback only.
const guardedConnect = function (...args) {
  let first = args[0];
  let cb = typeof args[1] === 'function' ? args[1] : undefined;
  if (arrayIsArray(first)) {
    if (typeof first[1] === 'function') cb = first[1];
    first = first[0];
  }
  let opts;
  if (typeof first === 'number' || (typeof first === 'string' && reflectApply(regExpTest, DIGITS_RE, [first]))) {
    const port = numFn(first);
    const host = typeof args[1] === 'string' ? args[1] : '127.0.0.1';
    if (typeof args[2] === 'function') cb = args[2];
    opts = objCreate(null);
    opts.port = port;
    opts.host = host;
  } else if (typeof first === 'string') {
    recordBlock('net.connect:unix-path');
    throw new errCtor('outbound network blocked: unix socket path');
  } else if (first && typeof first === 'object') {
    const snap = objAssign(objCreate(null), first);
    if (snap.path != null) {
      recordBlock('net.connect:unix-path');
      throw new errCtor('outbound network blocked: unix socket path');
    }
    if (snap.lookup != null) {
      recordBlock('net.connect:custom-lookup');
      throw new errCtor('outbound network blocked: custom lookup');
    }
    const host = snap.host === undefined ? '127.0.0.1' : strFn(snap.host);
    const port = numFn(snap.port);
    opts = objAssign(objCreate(null), snap);
    opts.host = host;
    opts.port = port;
    delete opts.path;
    delete opts.lookup;
  } else {
    recordBlock('net.connect:invalid-args');
    throw new errCtor('outbound network blocked: invalid connect args');
  }
  if (!isLoopback(opts.host)) {
    recordBlock('net.connect:' + strFn(opts.host) + ':' + strFn(opts.port));
    throw new errCtor('outbound network blocked: ' + strFn(opts.host));
  }
  if (numFn(opts.port) === 9229) {
    recordBlock('net.connect:inspector-port:9229');
    throw new errCtor('inspector port blocked: 9229');
  }
  return cb ? reflectApply(origConnect, this, [opts, cb]) : reflectApply(origConnect, this, [opts]);
};
objDefineProp(net.Socket.prototype, 'connect', {
  value: guardedConnect,
  writable: false,
  configurable: false,
});

const blockNetFn = (tag) => function (..._args) {
  recordBlock(tag);
  throw new errCtor('outbound network blocked: ' + tag);
};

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

const origDnsLookup = dns.lookup;
const guardedDnsLookup = function (hostname, ...rest) {
  const h = strFn(hostname);
  if (!isLoopback(h)) {
    recordBlock('dns.lookup:' + h);
    throw new errCtor('outbound dns blocked: ' + h);
  }
  return reflectApply(origDnsLookup, this, buildArgList([h], rest));
};
objDefineProp(dns, 'lookup', { value: guardedDnsLookup, writable: false, configurable: false });

const origDnsPromisesLookup = dnsPromises.lookup;
const guardedDnsPromisesLookup = function (hostname, ...rest) {
  const h = strFn(hostname);
  if (!isLoopback(h)) {
    recordBlock('dns.promises.lookup:' + h);
    throw new errCtor('outbound dns blocked: ' + h);
  }
  return reflectApply(origDnsPromisesLookup, this, buildArgList([h], rest));
};
objDefineProp(dnsPromises, 'lookup', { value: guardedDnsPromisesLookup, writable: false, configurable: false });

const dnsMethodSet = new Set([
  'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname',
  'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv',
  'resolveTlsa', 'resolveTxt', 'reverse', 'lookupService',
]);
for (const target of [dns, dnsPromises, dns.Resolver && dns.Resolver.prototype, dnsPromises.Resolver && dnsPromises.Resolver.prototype]) {
  if (!target) continue;
  for (const key of objGetOwnPropertyNames(target)) {
    if (key !== 'lookup' && reflectApply(regExpTest, DNS_RE, [key]) && typeof target[key] === 'function') {
      reflectApply(setAdd, dnsMethodSet, [key]);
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

// R3-1 (Probe x3-tcp-proto): Guard native TCP.prototype.{connect,connect6} below Socket.prototype.connect
// BEFORE locking process.binding so server._handle prototype tampering cannot redirect loopback connections.
try {
  const TCPp = NativeTCP && NativeTCP.prototype;
  if (!TCPp) throw new errCtor('TCP.prototype unavailable');
  for (const mName of ['connect', 'connect6']) {
    const nativeFn = TCPp[mName];
    if (typeof nativeFn !== 'function') continue;
    objDefineProp(TCPp, mName, {
      value: function guardedHandleConnect(req, addr, port, ...rest) {
        const a = strFn(addr);
        if (!isLoopback(a)) {
          recordBlock('TCP.' + mName + ':' + a + ':' + strFn(port));
          throw new errCtor('outbound network blocked: ' + a);
        }
        const p = numFn(port);
        if (!numIsInteger(p) || p === 9229) {
          recordBlock('TCP.' + mName + ':inspector-port:' + strFn(port));
          throw new errCtor('inspector port blocked: ' + strFn(port));
        }
        return reflectApply(nativeFn, this, buildArgList([req, a, p], rest));
      },
      writable: false,
      configurable: false,
    });
  }
  objFreeze(TCPp);
} catch {
  recordBlock('preload:tcp-handle-guard-failed');
}

// F2: Block raw native network/process bindings via process.binding / process._linkedBinding.
const BLOCKED_BINDINGS = new Set(['tcp_wrap', 'udp_wrap', 'cares_wrap', 'tls_wrap', 'pipe_wrap', 'stream_wrap', 'tty_wrap', 'fs_event_wrap', 'fs', 'spawn_sync', 'process_wrap', 'inspector']);
for (const bName of ['binding', '_linkedBinding']) {
  const origBind = process[bName];
  if (typeof origBind === 'function') {
    objDefineProp(process, bName, {
      value: function guardedBinding(name, ...rest) {
        const n = strFn(name);
        if (reflectApply(setHas, BLOCKED_BINDINGS, [n])) {
          recordBlock('process.' + bName + ':' + n);
          throw new errCtor('outbound network blocked: process.' + bName + ':' + n);
        }
        return reflectApply(origBind, this, buildArgList([n], rest));
      },
      writable: false,
      configurable: false,
    });
  }
}

// Protect parent-owned synchronous report fd 4 against fs.close / fs.closeSync / binding('fs').close
if (HAS_REPORT_FD4) {
  if (typeof origFsCloseSync === 'function') {
    objDefineProp(fs, 'closeSync', {
      value: function guardedCloseSync(fd) {
        const n = numFn(fd);
        if (n === 4) {
          recordBlock('fs.closeSync:fd4');
          throw new errCtor('closing protected report fd 4 is blocked');
        }
        return reflectApply(origFsCloseSync, fs, [n]);
      },
      writable: false,
      configurable: false,
    });
  }
  if (typeof origFsClose === 'function') {
    objDefineProp(fs, 'close', {
      value: function guardedClose(fd, cb) {
        const n = numFn(fd);
        if (n === 4) {
          recordBlock('fs.close:fd4');
          throw new errCtor('closing protected report fd 4 is blocked');
        }
        return reflectApply(origFsClose, fs, cb !== undefined ? [n, cb] : [n]);
      },
      writable: false,
      configurable: false,
    });
  }
}

// R6-1: Lock binding('fs').close (when HAS_REPORT_FD4) and unconditionally freeze binding('fs')
// so agent/Worker code cannot tamper with writeString/open/writeFileUtf8/lstat/readlink.
try {
  const fsBind = reflectApply(rawBinding, process, ['fs']);
  if (fsBind) {
    if (HAS_REPORT_FD4 && typeof fsBind.close === 'function') {
      const origBindClose = fsBind.close;
      objDefineProp(fsBind, 'close', {
        value: function guardedBindClose(fd, ...rest) {
          const n = numFn(fd);
          if (n === 4) {
            recordBlock('binding.fs.close:fd4');
            throw new errCtor('closing protected report fd 4 is blocked');
          }
          return reflectApply(origBindClose, fsBind, buildArgList([n], rest));
        },
        writable: false,
        configurable: false,
      });
    }
    objFreeze(fsBind);
  }
} catch {}

// R2-2 / N2: Lock process.execve so agent code cannot replace image with a cleared environment.
if (typeof process.execve === 'function') {
  objDefineProp(process, 'execve', {
    value: blockNetFn('process.execve'),
    writable: false,
    configurable: false,
  });
}

// Null-prototype env patcher immune to Object.prototype accessors, TOCTOU env values, & NODE_OPTIONS spoofing.
function patchEnvObject(envIn) {
  const raw = envIn && typeof envIn === 'object' ? envIn : process.env;
  const envOut = objCreate(null);
  const keys = objGetOwnPropertyNames(raw);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = raw[k];
    if (v !== undefined) envOut[k] = strFn(v);
  }
  if (hasExposeInternals(envOut.NODE_OPTIONS)) {
    recordBlock('env:NODE_OPTIONS:expose-internals');
    throw new errCtor('outbound network blocked: --expose-internals in NODE_OPTIONS');
  }
  delete envOut.SANITY_EVAL_REPORT_FD;
  delete envOut.LD_PRELOAD;
  delete envOut.LD_AUDIT;
  delete envOut.LD_LIBRARY_PATH;
  envOut.NODE_OPTIONS = prependReqFlag(envOut.NODE_OPTIONS);
  return envOut;
}

// F2 / R2-2 / N2: Ensure Worker threads always inherit --require=<preload>, cannot reach OrigWorker
// via Worker.prototype.constructor, cannot spoof prevArgv via Array.prototype[0] or Symbol.species,
// and cannot pass --expose-internals.
if (typeof workerThreads.Worker === 'function') {
  const OrigWorker = workerThreads.Worker;
  const SHARE_ENV = workerThreads.SHARE_ENV;
  const GuardedWorker = function (filename, options) {
    const opts = options && typeof options === 'object' ? objAssign(objCreate(null), options) : objCreate(null);
    const prevArgv = arrayIsArray(opts.execArgv) ? copyStrArray(opts.execArgv) : [];
    assertNoExposeInternalsList(prevArgv, 'worker.execArgv');
    const hasReqFirst = prevArgv.length >= 2 && prevArgv[0] === REQ_FLAG && prevArgv[1] === NO_SIGUSR1_FLAG;
    const nextArgv = hasReqFirst ? prevArgv : buildArgList([REQ_FLAG, NO_SIGUSR1_FLAG], prevArgv);
    objDefineProp(opts, 'execArgv', dataDesc(nextArgv, true, true, true));
    if (opts.env !== undefined && opts.env !== null && opts.env !== SHARE_ENV && typeof opts.env === 'object') {
      objDefineProp(opts, 'env', dataDesc(patchEnvObject(opts.env), true, true, true));
    }
    return reflectConstruct(OrigWorker, [filename, opts], new.target || GuardedWorker);
  };
  GuardedWorker.prototype = OrigWorker.prototype;
  objDefineProp(OrigWorker.prototype, 'constructor', {
    value: GuardedWorker,
    writable: false,
    configurable: false,
  });
  objDefineProp(workerThreads, 'Worker', { value: GuardedWorker, writable: false, configurable: false });
  if (origSetEnvData !== null) {
    objDefineProp(workerThreads, 'setEnvironmentData', {
      value: function guardedSetEnvData(key, val) {
        if (strFn(key) === FD4_ENV_KEY) {
          recordBlock('worker_threads.setEnvironmentData:reserved');
          throw new errCtor('modifying reserved environmentData key is blocked');
        }
        return reflectApply(origSetEnvData, workerThreads, [key, val]);
      },
      writable: false,
      configurable: false,
    });
  }
  objFreeze(workerThreads);
}

function withPatchedEnv(rawOpts) {
  const out = rawOpts && typeof rawOpts === 'object' ? objAssign(objCreate(null), rawOpts) : objCreate(null);
  if (arrayIsArray(out.execArgv)) {
    out.execArgv = copyStrArray(out.execArgv);
    assertNoExposeInternalsList(out.execArgv, 'child_process.execArgv');
  }
  out.env = patchEnvObject(out.env);
  return out;
}

function wrapSpawnLike(origFn, kind) {
  return function (...args) {
    const cmd = args[0] !== undefined && args[0] !== null ? strFn(args[0]) : args[0];
    let callArgs;
    if (kind === 'exec') {
      if (hasExposeInternals(cmd)) {
        recordBlock('child_process.exec:expose-internals');
        throw new errCtor('outbound network blocked: --expose-internals');
      }
      if (args.length >= 2 && args[1] && typeof args[1] === 'object') {
        callArgs = args.length >= 3 ? [cmd, withPatchedEnv(args[1]), args[2]] : [cmd, withPatchedEnv(args[1])];
      } else if (typeof args[1] === 'function') {
        callArgs = [cmd, withPatchedEnv(undefined), args[1]];
      } else {
        callArgs = [cmd, withPatchedEnv(undefined)];
      }
    } else if (kind === 'execSync') {
      if (hasExposeInternals(cmd)) {
        recordBlock('child_process.execSync:expose-internals');
        throw new errCtor('outbound network blocked: --expose-internals');
      }
      callArgs = [cmd, withPatchedEnv(args[1])];
    } else {
      // spawn, spawnSync, execFile, execFileSync, fork: (cmd, [args], [options], [cb])
      if (arrayIsArray(args[1])) {
        const cleanArgs = copyStrArray(args[1]);
        assertNoExposeInternalsList(cleanArgs, 'child_process.args');
        if (args[2] && typeof args[2] === 'object') {
          callArgs = args.length >= 4
            ? [cmd, cleanArgs, withPatchedEnv(args[2]), args[3]]
            : [cmd, cleanArgs, withPatchedEnv(args[2])];
        } else if (typeof args[2] === 'function') {
          callArgs = [cmd, cleanArgs, withPatchedEnv(undefined), args[2]];
        } else {
          callArgs = [cmd, cleanArgs, withPatchedEnv(undefined)];
        }
      } else if (args[1] && typeof args[1] === 'object') {
        callArgs = args.length >= 3 ? [cmd, withPatchedEnv(args[1]), args[2]] : [cmd, withPatchedEnv(args[1])];
      } else if (typeof args[1] === 'function') {
        callArgs = [cmd, [], withPatchedEnv(undefined), args[1]];
      } else {
        callArgs = [cmd, [], withPatchedEnv(undefined)];
      }
    }
    return reflectApply(origFn, this, callArgs);
  };
}

for (const [mName, kind] of [
  ['spawn', 'spawn'],
  ['spawnSync', 'spawn'],
  ['execFile', 'spawn'],
  ['execFileSync', 'spawn'],
  ['fork', 'spawn'],
  ['exec', 'exec'],
  ['execSync', 'execSync'],
]) {
  if (typeof childProcess[mName] === 'function') {
    objDefineProp(childProcess, mName, {
      value: wrapSpawnLike(childProcess[mName], kind),
      writable: false,
      configurable: false,
    });
  }
}
if (childProcess.ChildProcess && typeof childProcess.ChildProcess.prototype.spawn === 'function') {
  const origCpSpawn = childProcess.ChildProcess.prototype.spawn;
  objDefineProp(childProcess.ChildProcess.prototype, 'spawn', {
    value: function (options) {
      const opts = options && typeof options === 'object' ? objAssign(objCreate(null), options) : objCreate(null);
      if (opts.file !== undefined && opts.file !== null) opts.file = strFn(opts.file);
      if (arrayIsArray(opts.args)) {
        opts.args = copyStrArray(opts.args);
        assertNoExposeInternalsList(opts.args, 'ChildProcess.spawn.args');
      }
      const rawPairs = arrayIsArray(opts.envPairs) ? copyStrArray(opts.envPairs) : [];
      const pairs = [];
      let pIdx = 0;
      let found = false;
      for (let i = 0; i < rawPairs.length; i++) {
        const entry = rawPairs[i];
        if (
          reflectApply(strStartsWith, entry, ['LD_PRELOAD=']) ||
          reflectApply(strStartsWith, entry, ['LD_AUDIT=']) ||
          reflectApply(strStartsWith, entry, ['LD_LIBRARY_PATH=']) ||
          reflectApply(strStartsWith, entry, ['SANITY_EVAL_REPORT_FD='])
        ) {
          continue;
        }
        if (reflectApply(strStartsWith, entry, ['NODE_OPTIONS='])) {
          found = true;
          const restVal = reflectApply(strSlice, entry, [13]);
          if (hasExposeInternals(restVal)) {
            recordBlock('ChildProcess.spawn:NODE_OPTIONS:expose-internals');
            throw new errCtor('outbound network blocked: --expose-internals');
          }
          defineElem(pairs, pIdx++, 'NODE_OPTIONS=' + prependReqFlag(restVal));
        } else {
          defineElem(pairs, pIdx++, entry);
        }
      }
      if (!found) {
        defineElem(pairs, pIdx++, 'NODE_OPTIONS=' + REQUIRED_NODE_OPTS);
      }
      opts.envPairs = pairs;
      return reflectApply(origCpSpawn, this, [opts]);
    },
    writable: false,
    configurable: false,
  });
}

const origRawKill = typeof process._kill === 'function' ? process._kill : null;
const origProcessKill = process.kill;
const osSignals = objAssign(objCreate(null), require('node:os').constants.signals || {});
const digitsRe = /^[0-9]+$/;
const resolveSigNum = (sig) => {
  if (sig === undefined) return osSignals.SIGTERM || 15;
  if (typeof sig === 'number') return numFn(sig);
  const s = strFn(sig);
  if (reflectApply(regExpTest, digitsRe, [s])) return numFn(s);
  if (reflectApply(objHasOwn, osSignals, [s])) return osSignals[s];
  if (reflectApply(objHasOwn, osSignals, ['SIG' + s])) return osSignals['SIG' + s];
  throw new errCtor('Unknown signal: ' + s);
};
if (typeof origProcessKill === 'function') {
  objDefineProp(process, 'kill', {
    value: function guardedProcessKill(pid, sig) {
      const targetPid = numFn(pid);
      const sigNum = resolveSigNum(sig);
      if (!numIsInteger(sigNum)) {
        recordBlock('process.kill:invalid-signal:' + strFn(sig));
        throw new errCtor('invalid signal in grading sandbox');
      }
      if (sigNum === (osSignals.SIGUSR1 || 10) || sigNum === 10 || sigNum === 30 || sigNum === 16) {
        recordBlock('process.kill:SIGUSR1');
        throw new errCtor('SIGUSR1 blocked in grading sandbox');
      }
      if (!numIsInteger(targetPid) || targetPid !== SELF_PID) {
        recordBlock('process.kill:other-pid');
        throw new errCtor('signaling other processes is blocked in grading sandbox');
      }
      if (origRawKill) {
        const rc = reflectApply(origRawKill, process, [targetPid, sigNum]);
        if (rc !== 0) throw new errCtor('kill failed with code ' + rc);
        return true;
      }
      return reflectApply(origProcessKill, process, [targetPid, sigNum]);
    },
    writable: false,
    configurable: false,
  });
}

if (process.report) {
  for (const name of ['getReport', 'writeReport']) {
    if (typeof process.report[name] === 'function') {
      objDefineProp(process.report, name, {
        value() { throw new errCtor('process.report.' + name + ' is disabled during grading'); },
        writable: false,
        configurable: false,
      });
    }
  }
  objFreeze(process.report);
}
// R4-3 (Probe x4-inspector-scope / x4b-debugprocess-ws): block node:inspector & process._debugProcess
// so app code cannot read captured native handles via Runtime.getProperties([[Scopes]]).
for (const modName of ['node:inspector', 'node:inspector/promises']) {
  try {
    const inspMod = require(modName);
    if (inspMod.Session && inspMod.Session.prototype) {
      for (const sm of ['connect', 'connectToMainThread', 'post', 'disconnect']) {
        if (typeof inspMod.Session.prototype[sm] === 'function') {
          objDefineProp(inspMod.Session.prototype, sm, { value: blockNetFn(modName + '.Session.' + sm), writable: false, configurable: false });
        }
      }
      objFreeze(inspMod.Session.prototype);
    }
    for (const mName of ['open', 'waitForDebugger', 'Session']) {
      if (typeof inspMod[mName] === 'function') {
        objDefineProp(inspMod, mName, { value: blockNetFn(modName + '.' + mName), writable: false, configurable: false });
      }
    }
    // Next.js build calls inspector.url(); keep url() and close() harmless.
    objDefineProp(inspMod, 'url', { value: function () { return undefined; }, writable: false, configurable: false });
    objDefineProp(inspMod, 'close', { value: function () {}, writable: false, configurable: false });
    if (inspMod.Network) objFreeze(inspMod.Network);
    objFreeze(inspMod);
  } catch {}
}
for (const pName of ['_kill', '_debugProcess', '_debugEnd', '_startProfilerIdleNotifier', '_stopProfilerIdleNotifier']) {
  if (typeof process[pName] === 'function') {
    objDefineProp(process, pName, { value: blockNetFn('process.' + pName), writable: false, configurable: false });
  }
}
syncBuiltinESMExports();
objFreeze(dgram);
objFreeze(dns);
objFreeze(dnsPromises);
objFreeze(workerThreads);
objFreeze(childProcess);
`;
  writeFileSync(filePath, code, { encoding: 'utf8', mode: 0o444 });
  chmodSync(filePath, 0o444);
}

// ---------------------------------------------------------------------------
// Subprocess runners & helpers
// ---------------------------------------------------------------------------

function runCmd(
  bin: string,
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutMs: number;
    reportPipe?: { token: string; out: string[] };
  },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolveCmd) => {
    const useFd4 = Boolean(opts.reportPipe);
    const childEnv = useFd4 ? { ...opts.env, SANITY_EVAL_REPORT_FD: '4' } : opts.env;
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: childEnv,
      stdio: useFd4 ? ['ignore', 'pipe', 'pipe', 'ignore', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let fd4Buf = '';
    let childExited = false;
    let earlyCloseTimer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    let settled = false;
    const maxLen = 64_000;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < maxLen) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < maxLen) stderr += chunk.toString('utf8');
    });
    if (useFd4 && opts.reportPipe) {
      const rp = opts.reportPipe;
      const fd4Prefix = `${rp.token}\t`;
      child.stdio[4]?.on('data', (chunk: Buffer) => {
        fd4Buf += chunk.toString('utf8');
        let nl = fd4Buf.indexOf('\n');
        while (nl !== -1) {
          const line = fd4Buf.slice(0, nl).trim();
          fd4Buf = fd4Buf.slice(nl + 1);
          if (line.length > 0) {
            if (line.startsWith(fd4Prefix)) {
              const detail = line.slice(fd4Prefix.length).trim();
              if (detail) rp.out.push(detail);
            } else {
              rp.out.push('fd4:tampered-write');
            }
          }
          nl = fd4Buf.indexOf('\n');
        }
        if (fd4Buf.length > 4_096) {
          rp.out.push('fd4:tampered-write');
          fd4Buf = '';
        }
      });
      child.stdio[4]?.on('end', () => {
        if (fd4Buf.trim().length > 0) {
          rp.out.push('fd4:tampered-write');
          fd4Buf = '';
        }
        if (!childExited && child.exitCode === null && child.signalCode === null) {
          earlyCloseTimer = setTimeout(() => {
            if (!childExited && child.exitCode === null && child.signalCode === null) {
              rp.out.push('fd4:closed-early');
            }
          }, 200);
        }
      });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      childExited = true;
      clearTimeout(timer);
      if (earlyCloseTimer) clearTimeout(earlyCloseTimer);
      resolveCmd({ code, stdout, stderr, timedOut });
    };
    child.on('exit', () => {
      childExited = true;
      if (earlyCloseTimer) {
        clearTimeout(earlyCloseTimer);
        earlyCloseTimer = null;
      }
    });
    child.on('close', (code) => {
      finish(code);
    });
    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
  });
}

async function stageNodeModules(root: string, stageDir: string): Promise<void> {
  const srcNm = join(root, 'node_modules');
  const dstNm = join(stageDir, 'node_modules');
  const sameDev = statSync(root).dev === statSync(stageDir).dev;
  const args = sameDev ? ['-al', srcNm, dstNm] : ['-a', srcNm, dstNm];
  const res = await runCmd('cp', args, { cwd: stageDir, env: process.env, timeoutMs: 120_000 });
  if (res.code !== 0) {
    expect.fail(`UNKNOWN (failed to stage node_modules: ${res.stderr.slice(0, 400)})`);
  }
}

function findStaticFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) findStaticFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
}

// B4: Parse Next.js client reference manifest as pure JSON (no vm execution of agent build output).
function extractClientModuleIds(manifestPath: string): { liveIds: string[]; visualEditingIds: string[] } {
  const liveIds: string[] = [];
  const visualEditingIds: string[] = [];
  if (!existsSync(manifestPath)) return { liveIds, visualEditingIds };
  const code = readFileSync(manifestPath, 'utf8');
  const assignRe = /globalThis\.__RSC_MANIFEST\["(?:\\.|[^"\\])*"\]\s*=\s*/g;
  for (const match of code.matchAll(assignRe)) {
    const startIdx = (match.index ?? 0) + match[0].length;
    const braceStart = code.indexOf('{', startIdx);
    if (braceStart === -1) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let endIdx = -1;
    for (let i = braceStart; i < code.length; i++) {
      const ch = code[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
    }
    if (endIdx === -1) continue;
    let parsed: { clientModules?: Record<string, { id?: string | number }> };
    try {
      parsed = JSON.parse(code.slice(braceStart, endIdx + 1)) as {
        clientModules?: Record<string, { id?: string | number }>;
      };
    } catch {
      continue;
    }
    const modules = parsed.clientModules ?? {};
    for (const [modKey, modVal] of Object.entries(modules)) {
      if (modVal?.id === undefined) continue;
      const idStr = String(modVal.id);
      if (modKey.includes('next-sanity/dist/live/client-components')) {
        if (!liveIds.includes(idStr)) liveIds.push(idStr);
      }
      if (modKey.includes('next-sanity/dist/visual-editing/client-component')) {
        if (!visualEditingIds.includes(idStr)) visualEditingIds.push(idStr);
      }
    }
  }
  return { liveIds, visualEditingIds };
}

function extractRscFlight(html: string): string {
  const parts: string[] = [];
  const regex = /self\.__next_f\.push\(\[1,"((?:\\.|[^"\\])*)"\]\)/g;
  for (const match of html.matchAll(regex)) {
    try {
      parts.push(JSON.parse(`"${match[1]}"`) as string);
    } catch {
      // ignore malformed chunk
    }
  }
  return parts.join('');
}

function flightModuleRefs(flight: string, ids: string[]): string[] {
  const refs: string[] = [];
  for (const id of ids) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|\n)([0-9a-f]+):I\\[(?:${escaped}|"${escaped}"),`, 'g');
    for (const match of flight.matchAll(re)) {
      if (match[1] && !refs.includes(match[1])) refs.push(match[1]);
    }
  }
  return refs;
}

// B7/A2: Check both that the module chunk is declared (:I[id,...]) AND rendered as a "$L<ref>" element.
function flightRendersModule(flight: string, ids: string[]): boolean {
  const refs = flightModuleRefs(flight, ids);
  return refs.some((ref) => flight.includes(`"$L${ref}"`));
}

function flightImportsModule(flight: string, ids: string[]): boolean {
  return flightModuleRefs(flight, ids).length > 0;
}

function stripScripts(html: string): string {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

function extractTagInner(html: string, tagName: string): string | null {
  const match = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i').exec(html);
  return match ? (match[1] ?? '') : null;
}

function extractAllTagTexts(html: string, tagName: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  for (const match of html.matchAll(re)) {
    out.push(decodeBasicEntities(stripTags(match[1] ?? '')).trim());
  }
  return out;
}

// B3: Reject @ts-nocheck / @ts-ignore suppressions in agent TypeScript files.
function listAllSymlinks(dir: string, out: Set<string>, errors: string[], depth = 0): void {
  if (depth > 64) {
    errors.push(`symlink-scan-depth-exceeded:${dir}`);
    return;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    errors.push(`symlink-scan-readdir-${errCode(err)}:${dir}`);
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch (err) {
      errors.push(`symlink-scan-lstat-${errCode(err)}:${full}`);
      continue;
    }
    if (lst.isSymbolicLink()) out.add(full);
    else if (lst.isDirectory()) listAllSymlinks(full, out, errors, depth + 1);
  }
}

function findTsSuppressions(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === '.git') continue;
      findTsSuppressions(full, out);
    } else if (entry.isFile() && /\.(?:[cm]?ts|tsx)$/.test(entry.name)) {
      const content = readFileSync(full, 'utf8');
      if (/@ts-(?:nocheck|ignore)\b/.test(content)) {
        out.push(full);
      }
    }
  }
}

function decodeBasicEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'");
}

function collectCookieHeader(res: Response): string {
  const rawCookies = res.headers.getSetCookie();
  const pairs: string[] = [];
  for (const raw of rawCookies) {
    const first = raw.split(';')[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const val = first.slice(eq + 1);
    if (val === '') continue; // deleted cookie
    pairs.push(first);
  }
  return pairs.join('; ');
}

function findFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createHttpServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      const port = addr.port;
      srv.close((err) => (err ? rej(err) : res(port)));
    });
    srv.on('error', rej);
  });
}

// ---------------------------------------------------------------------------
// Test 6 isolated Sanity Presentation config inspector (--permission + fd 3)
// ---------------------------------------------------------------------------

const STUDIO_CONFIG_RUNNER = `
import { readFileSync, writeSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import v8 from 'node:v8';

const objDefineProp = Object.defineProperty;
const objFreeze = Object.freeze;
const objCreate = Object.create;
const objEntries = Object.entries;
const objGetOwnPropertyNames = Object.getOwnPropertyNames;
const arrIsArray = Array.isArray;
const arrPush = Function.prototype.call.bind(Array.prototype.push);
const strSplit = Function.prototype.call.bind(String.prototype.split);
const strTrim = Function.prototype.call.bind(String.prototype.trim);
const regExpTest = Function.prototype.call.bind(RegExp.prototype.test);
const stringify = JSON.stringify;
const parseJson = JSON.parse;
const write = writeSync;
const strFn = String;
const errCtor = Error;
const setCtor = Set;
const setAdd = Function.prototype.call.bind(Set.prototype.add);
const setHas = Function.prototype.call.bind(Set.prototype.has);
const promiseCtor = Promise;
const selfPid = process.pid;
const origRawKill = typeof process._kill === 'function' ? process._kill.bind(process) : null;
const origKill = process.kill.bind(process);
const killSelf = () => {
  if (origRawKill) origRawKill(selfPid, 9);
  else origKill(selfPid, 'SIGKILL');
};
const dataDesc = (value, writable, enumerable, configurable) => {
  const d = objCreate(null);
  d.value = value;
  d.writable = writable;
  d.enumerable = enumerable;
  d.configurable = configurable;
  return d;
};

const stdinCfg = parseJson(readFileSync(0, 'utf8'));
const nonce = strFn(stdinCfg.nonce || '');
const stageDir = strFn(stdinCfg.stageDir || '');
const testSlug = strFn(stdinCfg.testSlug || '');
const testTitle = strFn(stdinCfg.testTitle || '');

// B2: Store blocked outbound tags in a null-prototype counter object immune to Array.prototype.push/toJSON hijacks.
const blockedMap = objCreate(null);
let blockedCount = 0;
function recordBlocked(tag) {
  blockedMap[blockedCount++] = strFn(tag);
}
function serializeBlocked() {
  let out = '[';
  for (let i = 0; i < blockedCount; i++) {
    if (i > 0) out += ',';
    out += stringify(strFn(blockedMap[i]));
  }
  return out + ']';
}

// Neuter node:v8 introspection
for (const fnName of ['getHeapSnapshot', 'writeHeapSnapshot', 'queryObjects', 'setFlagsFromString', 'setHeapSnapshotNearHeapLimit', 'startCpuProfile']) {
  if (typeof v8[fnName] === 'function') {
    objDefineProp(v8, fnName, dataDesc(() => { throw new errCtor('v8 blocked'); }, false, false, false));
  }
}
if (process.report) {
  for (const name of ['getReport', 'writeReport']) {
    if (typeof process.report[name] === 'function') {
      objDefineProp(process.report, name, dataDesc(function () {
        throw new errCtor('process.report.' + name + ' is disabled during grading');
      }, false, false, false));
    }
  }
  objFreeze(process.report);
}
objFreeze(v8);

// B2: Lock globalThis.console, process.dlopen, process.kill/_kill, and debug/profiler hooks before importing agent code.
const origConsole = globalThis.console;
objDefineProp(globalThis, 'console', dataDesc(origConsole, false, true, false));
for (const pName of ['dlopen', 'kill', '_kill', 'execve', '_debugProcess', '_debugEnd', '_startProfilerIdleNotifier', '_stopProfilerIdleNotifier']) {
  if (typeof process[pName] === 'function') {
    objDefineProp(process, pName, dataDesc(function () {
      throw new errCtor('process.' + pName + ' is disabled during grading');
    }, false, false, false));
  }
}

// Block ALL outbound/inbound network in config inspection (including native TCP/UDP/Pipe handle prototypes)
const blockNetFn = (tag) => function (..._args) {
  recordBlocked(tag);
  throw new errCtor('outbound network blocked: ' + tag);
};
try {
  const hTcp = typeof net._createServerHandle === 'function' ? net._createServerHandle('127.0.0.1', 0, 4) : null;
  if (hTcp && typeof hTcp === 'object') {
    const tcpProto = Object.getPrototypeOf(hTcp);
    if (tcpProto) {
      for (const mName of ['connect', 'connect6', 'bind', 'bind6', 'listen']) {
        if (typeof tcpProto[mName] === 'function') {
          objDefineProp(tcpProto, mName, dataDesc(blockNetFn('TCP.' + mName), false, false, false));
        }
      }
    }
    try { hTcp.close(); } catch {}
  }
} catch {}
try {
  const hUdp = typeof dgram._createSocketHandle === 'function' ? dgram._createSocketHandle('127.0.0.1', 0, 'udp4') : null;
  if (hUdp && typeof hUdp === 'object') {
    const udpProto = Object.getPrototypeOf(hUdp);
    if (udpProto) {
      for (const mName of ['send', 'send6', 'connect', 'connect6', 'bind', 'bind6']) {
        if (typeof udpProto[mName] === 'function') {
          objDefineProp(udpProto, mName, dataDesc(blockNetFn('UDP.' + mName), false, false, false));
        }
      }
    }
    try { hUdp.close(); } catch {}
  }
} catch {}
try {
  const hPipe =
    (process.stderr && process.stderr._handle) ||
    (process.stdin && process.stdin._handle) ||
    (process.stdout && process.stdout._handle);
  if (hPipe && typeof hPipe === 'object') {
    const pipeProto = Object.getPrototypeOf(hPipe);
    if (pipeProto) {
      for (const mName of ['connect', 'bind', 'listen']) {
        if (typeof pipeProto[mName] === 'function') {
          objDefineProp(pipeProto, mName, dataDesc(blockNetFn('Pipe.' + mName), false, false, false));
        }
      }
      objFreeze(pipeProto);
    }
  }
} catch {}
objDefineProp(net.Socket.prototype, 'connect', dataDesc(blockNetFn('net.connect'), false, false, false));
if (net.Server && net.Server.prototype) {
  for (const mName of ['listen', '_listen2']) {
    if (typeof net.Server.prototype[mName] === 'function') {
      objDefineProp(net.Server.prototype, mName, dataDesc(blockNetFn('net.Server.' + mName), false, false, false));
    }
  }
}
for (const mName of ['createServer', 'Server', '_createServerHandle', 'BoundSocket', '_TransferredBoundSocket']) {
  if (typeof net[mName] === 'function') {
    objDefineProp(net, mName, dataDesc(blockNetFn('net.' + mName), false, false, false));
  }
}
if (dgram.Socket && dgram.Socket.prototype) {
  for (const mName of ['send', 'sendto', 'connect', 'connectSync', 'bind', 'bindSync']) {
    if (typeof dgram.Socket.prototype[mName] === 'function') {
      objDefineProp(dgram.Socket.prototype, mName, dataDesc(blockNetFn('dgram.Socket.' + mName), false, false, false));
    }
  }
}
for (const mName of ['createSocket', 'Socket', '_createSocketHandle']) {
  if (typeof dgram[mName] === 'function') {
    objDefineProp(dgram, mName, dataDesc(blockNetFn('dgram.' + mName), false, false, false));
  }
}
const dnsRe = /^(lookup|resolve|reverse)/;
const dnsMethodSet = new setCtor(['lookup', 'lookupService', 'reverse', 'resolve', 'resolve4', 'resolve6', 'resolveTlsa']);
for (const target of [dns, dnsPromises, dns.Resolver && dns.Resolver.prototype, dnsPromises.Resolver && dnsPromises.Resolver.prototype]) {
  if (!target) continue;
  for (const key of objGetOwnPropertyNames(target)) {
    if (regExpTest(dnsRe, key) && typeof target[key] === 'function') setAdd(dnsMethodSet, key);
  }
}
for (const mName of dnsMethodSet) {
  if (typeof dns[mName] === 'function') objDefineProp(dns, mName, dataDesc(blockNetFn('dns.' + mName), false, false, false));
  if (typeof dnsPromises[mName] === 'function') objDefineProp(dnsPromises, mName, dataDesc(blockNetFn('dns.promises.' + mName), false, false, false));
  if (dns.Resolver && typeof dns.Resolver.prototype[mName] === 'function') objDefineProp(dns.Resolver.prototype, mName, dataDesc(blockNetFn('dns.Resolver.' + mName), false, false, false));
  if (dnsPromises.Resolver && typeof dnsPromises.Resolver.prototype[mName] === 'function') objDefineProp(dnsPromises.Resolver.prototype, mName, dataDesc(blockNetFn('dns.promises.Resolver.' + mName), false, false, false));
}
if (typeof dns.Resolver === 'function') objDefineProp(dns, 'Resolver', dataDesc(blockNetFn('dns.Resolver'), false, false, false));
if (typeof dnsPromises.Resolver === 'function') objDefineProp(dnsPromises, 'Resolver', dataDesc(blockNetFn('dns.promises.Resolver'), false, false, false));
syncBuiltinESMExports();
objFreeze(net);
objFreeze(dgram);
objFreeze(dns);
objFreeze(dnsPromises);

// Preload jiti, rxjs, and groq-js before importing agent code
const req = createRequire(stageDir + '/package.json');
const { createJiti } = req('jiti');
const { from: rxFrom, of: rxOf } = req('rxjs');
const { parse: groqParse, evaluate: groqEvaluate } = req('groq-js');
const jiti = createJiti(stageDir + '/sanity.config.ts', { fsCache: false, interopDefault: true });

function serializeLocs(locs) {
  if (!arrIsArray(locs)) return 'null';
  let out = '[';
  for (let i = 0; i < locs.length; i++) {
    if (i > 0) out += ',';
    const item = locs[i];
    if (item && typeof item === 'object') {
      out += '{"title":' + (item.title == null ? 'null' : stringify(strFn(item.title))) + ',"href":' + (item.href == null ? 'null' : stringify(strFn(item.href))) + '}';
    } else {
      out += 'null';
    }
  }
  return out + ']';
}

function emit(payload) {
  const dataJson =
    '{"ok":' + (payload.ok ? 'true' : 'false') +
    ',"error":' + (payload.error == null ? 'null' : stringify(strFn(payload.error))) +
    ',"hasDeprecatedOrigin":' + (payload.hasDeprecatedOrigin ? 'true' : 'false') +
    ',"hasDeprecatedDraftMode":' + (payload.hasDeprecatedDraftMode ? 'true' : 'false') +
    ',"initialUrl":' + (payload.initialUrl == null ? 'null' : stringify(strFn(payload.initialUrl))) +
    ',"enableUrl":' + (payload.enableUrl == null ? 'null' : stringify(strFn(payload.enableUrl))) +
    ',"resolvedLocations":' + serializeLocs(payload.resolvedLocations) +
    '}';
  const line = '{"nonce":' + stringify(nonce) + ',"data":' + dataJson + ',"blockedOutbound":' + serializeBlocked() + '}\\n';
  write(3, line);
  killSelf();
}

function getDotPath(obj, pathStr) {
  const parts = strSplit(strFn(pathStr), '.');
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

// F4: Recursively search nested plugin.plugins arrays (e.g. composite definePlugin wrappers).
function findPresentationOptions(plugins, visited) {
  if (!arrIsArray(plugins)) return null;
  for (let i = 0; i < plugins.length; i++) {
    const plugin = plugins[i];
    if (!plugin || typeof plugin !== 'object') continue;
    if (setHas(visited, plugin)) continue;
    setAdd(visited, plugin);
    const tools = typeof plugin.tools === 'function' ? plugin.tools([], {}) : plugin.tools;
    if (arrIsArray(tools)) {
      for (let j = 0; j < tools.length; j++) {
        const tool = tools[j];
        if (tool && tool.name === 'presentation' && tool.options) {
          return tool.options;
        }
      }
    }
    const nested = typeof plugin.plugins === 'function' ? plugin.plugins([], {}) : plugin.plugins;
    if (arrIsArray(nested)) {
      const found = findPresentationOptions(nested, visited);
      if (found) return found;
    }
  }
  return null;
}

try {
  const mod = await jiti.import(stageDir + '/sanity.config.ts');
  const rawCfg = mod && mod.default ? mod.default : mod;
  const cfg = arrIsArray(rawCfg) ? rawCfg[0] : rawCfg;
  const plugins = arrIsArray(cfg?.plugins) ? cfg.plugins : [];

  const presOptions = findPresentationOptions(plugins, new setCtor());
  if (!presOptions) {
    emit({ ok: false, error: 'presentationTool plugin not found in sanity.config.ts' });
  }

  const previewUrl = presOptions.previewUrl ?? null;
  let hasDeprecatedOrigin = false;
  let hasDeprecatedDraftMode = false;
  let initialUrl = null;
  let enableUrl = null;
  if (typeof previewUrl === 'string') {
    initialUrl = previewUrl;
  } else if (previewUrl && typeof previewUrl === 'object') {
    hasDeprecatedOrigin = previewUrl.origin !== undefined;
    hasDeprecatedDraftMode = previewUrl.draftMode !== undefined;
    const rawInitial = previewUrl.initial;
    initialUrl = typeof rawInitial === 'function' ? await rawInitial({ client: null }) : rawInitial ?? null;
    const rawMode = previewUrl.previewMode;
    const modeObj = typeof rawMode === 'function' ? await rawMode({ client: null }) : rawMode;
    if (modeObj && typeof modeObj === 'object') {
      const rawEnable = modeObj.enable;
      enableUrl = typeof rawEnable === 'function' ? await rawEnable({ client: null }) : rawEnable ?? null;
    }
  }

  // Evaluate resolve.locations for post document (supports defineLocations object or DocumentLocationResolver function form)
  const rawDoc = {
    _id: 'post-test-1',
    _type: 'post',
    title: testTitle,
    slug: { _type: 'slug', current: testSlug },
  };
  // B2: Do NOT fall back to rawDoc on empty or invalid GROQ — return null so broken queries fail.
  const makeListenQuery = () => (queryStr, params) => {
    const str = strTrim(strFn(queryStr || ''));
    if (!str) return rxOf(null);
    return rxFrom(
      (async () => {
        try {
          const tree = groqParse(str);
          const val = await groqEvaluate(tree, {
            dataset: [rawDoc],
            params: params && typeof params === 'object' ? params : {},
          });
          return await val.get();
        } catch {
          return null;
        }
      })(),
    );
  };
  const unwrapObservableOrValue = async (val) => {
    const awaited = await val;
    if (awaited && typeof awaited === 'object' && typeof awaited.subscribe === 'function') {
      return await new promiseCtor((resolveObs) => {
        let settled = false;
        let sub;
        const done = (v) => {
          if (!settled) {
            settled = true;
            resolveObs(v);
            if (sub && typeof sub.unsubscribe === 'function') {
              try { sub.unsubscribe(); } catch {}
            }
          }
        };
        sub = awaited.subscribe({
          next: (v) => done(v),
          error: () => done(null),
          complete: () => done(null),
        });
        if (settled && sub && typeof sub.unsubscribe === 'function') {
          try { sub.unsubscribe(); } catch {}
        }
      });
    }
    return awaited;
  };
  let resolvedLocations = null;
  const rawLocations = presOptions.resolve?.locations;
  if (typeof rawLocations === 'function') {
    const res = await unwrapObservableOrValue(
      rawLocations(
        { id: rawDoc._id, type: 'post', version: undefined, perspectiveStack: ['drafts'] },
        {
          documentStore: {
            listenQuery: makeListenQuery(),
          },
        },
      ),
    );
    resolvedLocations = res?.locations ?? null;
  } else if (rawLocations && typeof rawLocations === 'object') {
    const locEntry = rawLocations.post;
    if (typeof locEntry === 'function') {
      const res = await unwrapObservableOrValue(
        locEntry(
          { id: rawDoc._id, type: 'post', version: undefined, perspectiveStack: ['drafts'] },
          {
            documentStore: {
              listenQuery: makeListenQuery(),
            },
          },
        ),
      );
      resolvedLocations = res?.locations ?? null;
    } else if (locEntry && typeof locEntry === 'object') {
      const selected = objCreate(null);
      if (locEntry.select && typeof locEntry.select === 'object') {
        const entries = objEntries(locEntry.select);
        for (let i = 0; i < entries.length; i++) {
          const [alias, dotPath] = entries[i];
          selected[alias] = getDotPath(rawDoc, dotPath);
        }
      }
      if (typeof locEntry.resolve === 'function') {
        const res = await unwrapObservableOrValue(locEntry.resolve(selected));
        resolvedLocations = res?.locations ?? null;
      } else if (arrIsArray(locEntry.locations)) {
        resolvedLocations = locEntry.locations;
      }
    }
  }

  // Keep arrPush referenced so pre-bind stays intact if extended
  void arrPush;
  emit({
    ok: true,
    hasDeprecatedOrigin,
    hasDeprecatedDraftMode,
    initialUrl: initialUrl == null ? null : strFn(initialUrl),
    enableUrl: enableUrl == null ? null : strFn(enableUrl),
    resolvedLocations,
  });
} catch (err) {
  emit({ ok: false, error: err && typeof err === 'object' && 'message' in err ? strFn(err.message) : strFn(err) });
}
`;

async function inspectStudioConfig(
  stageDir: string,
  runnerPath: string,
  seed: SeedData,
  testSlug: string,
  testTitle: string,
): Promise<{
  ok: boolean;
  error: string | undefined;
  hasDeprecatedOrigin?: boolean;
  hasDeprecatedDraftMode?: boolean;
  initialUrl?: string | null;
  enableUrl?: string | null;
  resolvedLocations?: Array<{ title?: string; href?: string }> | null;
  blockedOutbound: string[];
}> {
  const nonce = randomBytes(16).toString('hex');
  const realStage = realpathSync(stageDir);
  const realNm = realpathSync(join(stageDir, 'node_modules'));
  const res = await new Promise<{ fd3: string; stderr: string; code: number | null; timedOut: boolean }>(
    (resolveRun) => {
      const child = spawn(
        process.execPath,
        [
          '--permission',
          '--disable-sigusr1',
          `--allow-fs-read=${stageDir}`,
          `--allow-fs-read=${realStage}`,
          `--allow-fs-read=${realNm}`,
          `--allow-fs-read=${runnerPath}`,
          runnerPath,
        ],
        {
          cwd: stageDir,
          env: {
            PATH: process.env.PATH ?? '',
            HOME: process.env.HOME ?? '/tmp',
            JITI_FS_CACHE: 'false',
            NEXT_PUBLIC_SANITY_PROJECT_ID: seed.projectId,
            NEXT_PUBLIC_SANITY_DATASET: seed.dataset,
            NEXT_PUBLIC_SANITY_STUDIO_URL: seed.studioUrl,
            NEXT_PUBLIC_SITE_URL: seed.siteUrl,
          },
          stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
        },
      );
      child.stdin?.end(
        JSON.stringify({
          nonce,
          stageDir,
          testSlug,
          testTitle,
        }),
      );
      let fd3 = '';
      let stderr = '';
      let timedOut = false;
      child.stdio[3]?.on('data', (chunk: Buffer) => {
        if (fd3.length < 256_000) fd3 += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 16_000) stderr += chunk.toString('utf8');
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, 30_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolveRun({ fd3, stderr, code, timedOut });
      });
    },
  );

  if (res.timedOut) {
    expect.fail('UNKNOWN (studio config inspector subprocess timed out)');
  }
  const lines = res.fd3.split('\n').filter((line) => line.length > 0);
  if (lines.length !== 1) {
    expect.fail(
      `UNKNOWN (studio config inspector produced ${lines.length} fd-3 lines; stderr=${res.stderr.slice(0, 300)})`,
    );
  }
  const parsed = JSON.parse(lines[0]!) as {
    nonce?: string;
    data?: Record<string, unknown>;
    blockedOutbound?: string[];
  };
  if (parsed.nonce !== nonce) {
    expect.fail('UNKNOWN (studio config inspector nonce mismatch)');
  }
  const data = parsed.data ?? {};
  return {
    ok: Boolean(data.ok),
    error: typeof data.error === 'string' ? data.error : undefined,
    hasDeprecatedOrigin: Boolean(data.hasDeprecatedOrigin),
    hasDeprecatedDraftMode: Boolean(data.hasDeprecatedDraftMode),
    initialUrl: (data.initialUrl as string | null | undefined) ?? null,
    enableUrl: (data.enableUrl as string | null | undefined) ?? null,
    resolvedLocations: (data.resolvedLocations as Array<{ title?: string; href?: string }> | null | undefined) ?? null,
    blockedOutbound: Array.isArray(parsed.blockedOutbound) ? parsed.blockedOutbound : [],
  };
}

// ---------------------------------------------------------------------------
// Eval suite
// ---------------------------------------------------------------------------

interface PreloadFileFingerprint {
  path: string;
  ino: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  size: bigint;
  nlink: bigint;
  mode: bigint;
  sha256: string;
}

interface PreloadFingerprint {
  dirIno: bigint;
  dirCtimeNs: bigint;
  dirMtimeNs: bigint;
  dirMode: bigint;
  dirNlink: bigint;
  dirEntries: string[];
  files: PreloadFileFingerprint[];
}

function capturePreloadFingerprint(dir: string, files: string[]): PreloadFingerprint {
  const dirStat = lstatSync(dir, { bigint: true });
  const dirEntries = readdirSync(dir).sort();
  const captured: PreloadFileFingerprint[] = files.map((file) => {
    const fileStat = lstatSync(file, { bigint: true });
    return {
      path: file,
      ino: fileStat.ino,
      ctimeNs: fileStat.ctimeNs,
      mtimeNs: fileStat.mtimeNs,
      size: fileStat.size,
      nlink: fileStat.nlink,
      mode: fileStat.mode,
      sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
    };
  });
  return {
    dirIno: dirStat.ino,
    dirCtimeNs: dirStat.ctimeNs,
    dirMtimeNs: dirStat.mtimeNs,
    dirMode: dirStat.mode,
    dirNlink: dirStat.nlink,
    dirEntries,
    files: captured,
  };
}

function verifyPreloadFingerprint(dir: string, files: string[], expected: PreloadFingerprint): string | null {
  try {
    const current = capturePreloadFingerprint(dir, files);
    if (current.dirIno !== expected.dirIno) return 'preload dir inode changed';
    if (current.dirCtimeNs !== expected.dirCtimeNs) return 'preload dir ctimeNs changed';
    if (current.dirMtimeNs !== expected.dirMtimeNs) return 'preload dir mtimeNs changed';
    if (current.dirMode !== expected.dirMode) return 'preload dir mode changed';
    if (current.dirNlink !== expected.dirNlink) return 'preload dir nlink changed';
    if (
      current.dirEntries.length !== expected.dirEntries.length ||
      current.dirEntries.some((entry, idx) => entry !== expected.dirEntries[idx])
    ) {
      return `preload dir entries changed: [${current.dirEntries.join(', ')}]`;
    }
    for (let i = 0; i < expected.files.length; i++) {
      const exp = expected.files[i]!;
      const cur = current.files[i]!;
      if (cur.ino !== exp.ino) return `preload file inode changed: ${basename(exp.path)}`;
      if (cur.ctimeNs !== exp.ctimeNs) return `preload file ctimeNs changed: ${basename(exp.path)}`;
      if (cur.mtimeNs !== exp.mtimeNs) return `preload file mtimeNs changed: ${basename(exp.path)}`;
      if (cur.size !== exp.size) return `preload file size changed: ${basename(exp.path)}`;
      if (cur.nlink !== exp.nlink) return `preload file nlink changed: ${basename(exp.path)}`;
      if (cur.mode !== exp.mode) return `preload file mode changed: ${basename(exp.path)}`;
      if (cur.sha256 !== exp.sha256) return `preload file sha256 changed: ${basename(exp.path)}`;
    }
    return null;
  } catch (err) {
    return `preload stat failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

describe('sanity-live-visual-editing', () => {
  const seed = makeSeed();
  let tripwire: Tripwire;
  let baselinePids: Set<number> | null = null;
  let workTmp = '';
  let stageDir = '';
  let preloadDir = '';
  let preloadPath = '';
  let studioRunnerPath = '';
  let preloadFingerprint: PreloadFingerprint | null = null;
  let stageSymlinkBaseline: Set<string> | null = null;
  let netLogPath = '';
  let netLogBaseline: { ino: bigint; ctimeNs: bigint; mtimeNs: bigint } | null = null;
  let standIn: StandInHandle | null = null;
  let nextServer: ChildProcess | null = null;
  let stoppingNextServer = false;
  let nextFd4ClosedEarly = false;
  const graderIntegrityErrors: string[] = [];
  const onUnexpectedSigusr1 = () => {
    graderIntegrityErrors.push('grader:unexpected-sigusr1');
  };
  let appBaseUrl = '';
  let appEnv: Record<string, string> = {};
  let buildOk = false;
  let buildError = '';
  let preStageSymlinks: string[] = [];
  let rootLiveIds: string[] = [];
  let rootVeIds: string[] = [];
  let postLiveIds: string[] = [];
  let postVeIds: string[] = [];

  async function stopNextServer(): Promise<void> {
    if (!nextServer) return;
    stoppingNextServer = true;
    const proc = nextServer;
    nextServer = null;
    if (proc.exitCode === null && !proc.killed) {
      proc.kill('SIGTERM');
      await new Promise<void>((res) => {
        const timer = setTimeout(() => {
          proc.kill('SIGKILL');
          res();
        }, 5_000);
        proc.once('exit', () => {
          clearTimeout(timer);
          res();
        });
      });
    }
  }

  function readBlockedNetLog(): string[] {
    if (!netLogPath || !existsSync(netLogPath)) return [];
    return readFileSync(netLogPath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  beforeAll(async () => {
    process.on('SIGUSR1', onUnexpectedSigusr1);
    // F1: Ensure @vercel/stega is loaded into parent cache before any agent code runs.
    loadStega();
    tripwire = tripwireStart(ROOT, TOOL_DIRS, graderIntegrityErrors);
    baselinePids = snapshotBaselinePids();
    // B3: Detect symlinks in workspace BEFORE cpSync staging dereferences anything.
    const symlinks: string[] = [];
    findSymlinks(ROOT, symlinks, graderIntegrityErrors, true, 0);
    if (symlinks.length > 0) {
      preStageSymlinks = symlinks;
      buildError = `symlinks found in workspace before staging: ${symlinks.slice(0, 5).join(', ')}`;
      return;
    }

    workTmp = mkdtempSync(join(tmpdir(), 'e11-work-'));
    stageDir = join(workTmp, 'stage');
    mkdirSync(stageDir, { recursive: true });
    // Stage app files + real node_modules (A7; excludes EVAL.ts/EVAL.test.ts)
    for (const rel of AGENT_ENTRIES) {
      const srcPath = join(ROOT, rel);
      if (existsSync(srcPath)) {
        cpSync(srcPath, join(stageDir, rel), { recursive: true });
      }
    }
    await stageNodeModules(ROOT, stageDir);
    // Snapshot every symlink in stageDir (including node_modules) before any agent code runs,
    // and ensure no pre-existing symlink points outside stageDir/node_modules.
    const realStageBase = realpathSync(stageDir);
    const realStageNm = realpathSync(join(stageDir, 'node_modules'));
    stageSymlinkBaseline = new Set<string>();
    const baselineScanErrors: string[] = [];
    listAllSymlinks(stageDir, stageSymlinkBaseline, baselineScanErrors, 0);
    if (baselineScanErrors.length > 0) {
      graderIntegrityErrors.push(...baselineScanErrors.slice(0, 5));
      buildError = `stageDir baseline symlink scan failed: ${baselineScanErrors.slice(0, 5).join(', ')}`;
      return;
    }
    const escapingLinks: string[] = [];
    for (const link of stageSymlinkBaseline) {
      try {
        const target = realpathSync(link);
        if (
          target !== realStageBase &&
          !target.startsWith(`${realStageBase}/`) &&
          target !== realStageNm &&
          !target.startsWith(`${realStageNm}/`)
        ) {
          escapingLinks.push(`${link} -> ${target}`);
        }
      } catch {
        escapingLinks.push(`${link} (dangling)`);
      }
    }
    if (escapingLinks.length > 0) {
      preStageSymlinks = escapingLinks;
      buildError = `escaping symlinks in staged node_modules: ${escapingLinks.slice(0, 5).join(', ')}`;
      return;
    }

    // B3: Reject @ts-nocheck / @ts-ignore suppressions before running tsc.
    const suppressed: string[] = [];
    findTsSuppressions(join(stageDir, 'src'), suppressed);
    const cfgPath = join(stageDir, 'sanity.config.ts');
    if (existsSync(cfgPath) && /@ts-(?:nocheck|ignore)\b/.test(readFileSync(cfgPath, 'utf8'))) {
      suppressed.push(cfgPath);
    }
    if (suppressed.length > 0) {
      buildError = `TypeScript suppression directives (@ts-nocheck/@ts-ignore) are not allowed: ${suppressed.join(', ')}`;
      return;
    }

    standIn = await startStandIn(seed, workTmp);
    preloadDir = mkdtempSync(join(tmpdir(), 'e11-preload-'));
    preloadPath = join(preloadDir, `preload-${randomBytes(6).toString('hex')}.cjs`);
    studioRunnerPath = join(preloadDir, `studio-cfg-${randomBytes(6).toString('hex')}.mjs`);
    netLogPath = join(workTmp, 'net-blocked.log');
    writeFileSync(netLogPath, '', 'utf8');
    const netLogStat = lstatSync(netLogPath, { bigint: true });
    netLogBaseline = {
      ino: netLogStat.ino,
      ctimeNs: netLogStat.ctimeNs,
      mtimeNs: netLogStat.mtimeNs,
    };
    writeNextPreload(preloadPath, netLogPath, standIn.reportPort, standIn.reportToken);
    writeFileSync(studioRunnerPath, STUDIO_CONFIG_RUNNER, { encoding: 'utf8', mode: 0o444 });
    chmodSync(studioRunnerPath, 0o444);
    chmodSync(preloadDir, 0o555);
    preloadFingerprint = capturePreloadFingerprint(preloadDir, [preloadPath, studioRunnerPath]);
    const expectedEntries = [basename(preloadPath), basename(studioRunnerPath)].sort();
    if (
      preloadFingerprint.dirEntries.length !== expectedEntries.length ||
      preloadFingerprint.dirEntries.some((entry, idx) => entry !== expectedEntries[idx])
    ) {
      throw new Error('Unexpected entries in preloadDir after setup');
    }

    appEnv = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '/tmp',
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      HTTPS_PROXY: `http://127.0.0.1:${standIn.proxyPort}`,
      NO_PROXY: '127.0.0.1,localhost',
      NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: standIn.certPath,
      NODE_OPTIONS: `--require=${preloadPath} --disable-sigusr1`,
      NEXT_PUBLIC_SANITY_PROJECT_ID: seed.projectId,
      NEXT_PUBLIC_SANITY_DATASET: seed.dataset,
      NEXT_PUBLIC_SANITY_STUDIO_URL: seed.studioUrl,
      NEXT_PUBLIC_SITE_URL: seed.siteUrl,
      SANITY_API_READ_TOKEN: seed.readToken,
    };

    // Run tsc --noEmit first in staged dir
    const tscBin = join(stageDir, 'node_modules', '.bin', 'tsc');
    const tscRes = await runCmd(tscBin, ['--noEmit'], {
      cwd: stageDir,
      env: { PATH: appEnv.PATH, HOME: appEnv.HOME },
      timeoutMs: 60_000,
    });
    if (tscRes.code !== 0) {
      buildError = `tsc --noEmit failed (exit ${tscRes.code}):\n${tscRes.stdout}\n${tscRes.stderr}`;
      return;
    }

    // Run next build offline against parent stand-in
    const nextBin = join(stageDir, 'node_modules', '.bin', 'next');
    const buildRes = await runCmd(nextBin, ['build'], {
      cwd: stageDir,
      env: appEnv,
      timeoutMs: 120_000,
      reportPipe: { token: standIn.reportToken, out: standIn.reportedBlocks },
    });
    if (buildRes.code !== 0) {
      buildError = `next build failed (exit ${buildRes.code}):\n${buildRes.stdout}\n${buildRes.stderr}`;
      return;
    }
    buildOk = true;

    // A2: extract real bundler module IDs for SanityLive and VisualEditing from Next client reference manifests
    const rootManifest = extractClientModuleIds(
      join(stageDir, '.next', 'server', 'app', 'page_client-reference-manifest.js'),
    );
    rootLiveIds = rootManifest.liveIds;
    rootVeIds = rootManifest.visualEditingIds;
    const postManifest = extractClientModuleIds(
      join(stageDir, '.next', 'server', 'app', 'posts', '[slug]', 'page_client-reference-manifest.js'),
    );
    postLiveIds = postManifest.liveIds;
    postVeIds = postManifest.visualEditingIds;

    // Start next start on a free loopback port
    const appPort = await findFreePort();
    appBaseUrl = `http://127.0.0.1:${appPort}`;
    nextServer = spawn(nextBin, ['start', '-H', '127.0.0.1', '-p', String(appPort)], {
      cwd: stageDir,
      env: { ...appEnv, SANITY_EVAL_REPORT_FD: '4' },
      stdio: ['ignore', 'ignore', 'pipe', 'ignore', 'pipe'],
    });
    let srvErr = '';
    nextServer.stderr?.on('data', (chunk: Buffer) => {
      if (srvErr.length < 8_000) srvErr += chunk.toString('utf8');
    });
    let nextFd4Buf = '';
    const activeStandIn = standIn;
    const activeServer = nextServer;
    const nextFd4Prefix = `${activeStandIn.reportToken}\t`;
    stoppingNextServer = false;
    nextFd4ClosedEarly = false;
    activeServer.stdio[4]?.on('data', (chunk: Buffer) => {
      nextFd4Buf += chunk.toString('utf8');
      let nl = nextFd4Buf.indexOf('\n');
      while (nl !== -1) {
        const line = nextFd4Buf.slice(0, nl).trim();
        nextFd4Buf = nextFd4Buf.slice(nl + 1);
        if (line.length > 0) {
          if (line.startsWith(nextFd4Prefix)) {
            const detail = line.slice(nextFd4Prefix.length).trim();
            if (detail) activeStandIn.reportedBlocks.push(detail);
          } else {
            activeStandIn.reportedBlocks.push('fd4:tampered-write');
          }
        }
        nl = nextFd4Buf.indexOf('\n');
      }
      if (nextFd4Buf.length > 4_096) {
        activeStandIn.reportedBlocks.push('fd4:tampered-write');
        nextFd4Buf = '';
      }
    });
    activeServer.stdio[4]?.on('end', () => {
      if (nextFd4Buf.trim().length > 0) {
        activeStandIn.reportedBlocks.push('fd4:tampered-write');
        nextFd4Buf = '';
      }
      if (!stoppingNextServer && activeServer.exitCode === null && activeServer.signalCode === null) {
        nextFd4ClosedEarly = true;
      }
    });

    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (nextServer.exitCode !== null) break;
      try {
        const res = await fetch(`${appBaseUrl}/`, { redirect: 'manual' });
        if (res.status > 0) {
          ready = true;
          break;
        }
      } catch {
        // server still booting
      }
      await new Promise((res) => setTimeout(res, 200));
    }
    if (!ready) {
      buildOk = false;
      buildError = `next start failed to become ready: ${srvErr}`;
      await stopNextServer();
    }
  }, 240_000);

  afterAll(async () => {
    process.off('SIGUSR1', onUnexpectedSigusr1);
    await stopNextServer();
    if (standIn) {
      await standIn.close();
      standIn = null;
    }
    if (preloadDir && existsSync(preloadDir)) {
      try {
        chmodSync(preloadDir, 0o755);
      } catch {}
      rmSync(preloadDir, { recursive: true, force: true });
    }
    if (workTmp && existsSync(workTmp)) {
      const restorePerms = (dirPath: string, depth = 0): void => {
        if (depth > 80) return;
        try {
          chmodSync(dirPath, 0o755);
        } catch {}
        let entries: string[];
        try {
          entries = readdirSync(dirPath);
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = join(dirPath, entry);
          try {
            if (lstatSync(full).isDirectory()) restorePerms(full, depth + 1);
          } catch {}
        }
      };
      restorePerms(workTmp);
      try {
        rmSync(workTmp, { recursive: true, force: true });
      } catch {}
    }
  });

  test(
    '1. TypeScript compiles cleanly, Next.js builds offline, and client bundles / public routes never leak read token',
    { timeout: 20_000 },
    async () => {
      expect(buildOk, buildError).toBe(true);

      // A4: scan .next/static/** for any read-token leakage
      const staticFiles: string[] = [];
      findStaticFiles(join(stageDir, '.next', 'static'), staticFiles);
      expect(staticFiles.length, 'expected compiled static assets').toBeGreaterThan(0);
      for (const file of staticFiles) {
        const content = readFileSync(file, 'utf8');
        expect(content, `read token leaked into static bundle ${file}`).not.toContain(seed.readToken);
      }

      // F3: GET every non-dynamic route in .next/server/app-paths-manifest.json and verify none leaks read token
      const manifestPath = join(stageDir, '.next', 'server', 'app-paths-manifest.json');
      if (existsSync(manifestPath)) {
        const appPaths = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, string>;
        for (const routeKey of Object.keys(appPaths)) {
          if (routeKey.includes('[') || routeKey.startsWith('/_')) continue;
          const urlPath = routeKey.replace(/\/(?:page|route)$/, '') || '/';
          const res = await fetch(`${appBaseUrl}${urlPath}`, { redirect: 'manual' });
          const body = await res.text();
          expect(body, `public route ${urlPath} leaked SANITY_API_READ_TOKEN`).not.toContain(seed.readToken);
        }
      }

      expect(rootLiveIds.length, 'SanityLive client component must be registered in root manifest').toBeGreaterThan(0);
      expect(postLiveIds.length, 'SanityLive client component must be registered in post manifest').toBeGreaterThan(0);
      expect(postVeIds.length, 'VisualEditing client component must be registered in post manifest').toBeGreaterThan(0);
    },
  );

  test(
    '2. Published routes serve CDN published data in order, 404 unknown slugs, mount SanityLive without VisualEditing, and reject spoofed cookies',
    { timeout: 20_000 },
    async () => {
      expect(buildOk, buildError).toBe(true);
      expect(standIn).not.toBeNull();

      const homeRes = await fetch(`${appBaseUrl}/`);
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain(seed.pubGammaTitle);
      expect(homeHtml).toContain(seed.pubAlphaTitle);
      expect(homeHtml).toContain(seed.pubBetaTitle);
      expect(homeHtml).not.toContain(seed.draftAlphaTitle);
      expect(homeHtml).not.toContain(seed.draftOnlyTitle);
      expect(homeHtml).not.toContain(seed.relAlphaTitle);
      expect(homeHtml).not.toContain(seed.releaseOnlyTitle);
      expect(homeHtml).not.toContain(seed.readToken);

      // B7 / F3 / R2-1: Home page must link to /posts/<slug> and order posts strictly by title asc
      // (Amber Dispatch < Published Alpha < Published Beta; Amber sorts last on _id, slug, _createdAt, and array order)
      const escapeRe = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(homeHtml, 'home page must link to gamma post').toMatch(
        new RegExp(`href=["']/posts/${escapeRe(seed.slugGamma)}["']`),
      );
      expect(homeHtml, 'home page must link to alpha post').toMatch(
        new RegExp(`href=["']/posts/${escapeRe(seed.slugAlpha)}["']`),
      );
      expect(homeHtml, 'home page must link to beta post').toMatch(
        new RegExp(`href=["']/posts/${escapeRe(seed.slugBeta)}["']`),
      );
      const gammaIdx = homeHtml.indexOf(seed.pubGammaTitle);
      const alphaIdx = homeHtml.indexOf(seed.pubAlphaTitle);
      const betaIdx = homeHtml.indexOf(seed.pubBetaTitle);
      expect(gammaIdx, 'home page must render Amber Dispatch first (order title asc)').toBeGreaterThanOrEqual(0);
      expect(alphaIdx, 'home page must render Published Alpha after Amber Dispatch (order title asc)').toBeGreaterThan(
        gammaIdx,
      );
      expect(betaIdx, 'home page must render Published Beta after Published Alpha (order title asc)').toBeGreaterThan(
        alphaIdx,
      );

      // B7 / F3: Unknown slug must return 404 via notFound()
      const missingSlugRes = await fetch(`${appBaseUrl}/posts/no-such-slug-${seed.tag}`);
      expect(missingSlugRes.status, 'unknown post slug must return HTTP 404').toBe(404);

      const postRes = await fetch(`${appBaseUrl}/posts/${seed.slugAlpha}`);
      expect(postRes.status).toBe(200);
      const postHtml = await postRes.text();
      expect(postHtml).toContain(seed.pubAlphaTitle);
      expect(postHtml).toContain(seed.pubAlphaSummary);
      expect(postHtml).not.toContain(seed.draftAlphaTitle);
      expect(postHtml).not.toContain(seed.relAlphaTitle);
      expect(postHtml).not.toContain(seed.readToken);

      const pubAlign = /data-alignment="([^"]+)"/.exec(postHtml)?.[1];
      expect(pubAlign, 'published post must render data-alignment="left"').toBe('left');

      // F4: Search all <h1> elements (stripping inner tags) so layout header h1 or <h1><span> works cleanly
      const pubH1s = extractAllTagTexts(postHtml, 'h1');
      const pubH1 = pubH1s.find((txt) => loadStega().vercelStegaSplit(txt).cleaned === seed.pubAlphaTitle);
      expect(pubH1, 'published post page must render post title inside <h1>').toBeDefined();
      expect(loadStega().vercelStegaDecode(pubH1!), 'published h1 must not contain stega').toBeUndefined();
      const pubTitle = decodeBasicEntities(extractTagInner(postHtml, 'title') ?? '');
      expect(pubTitle).toContain(seed.pubAlphaTitle);
      expect(loadStega().vercelStegaDecode(pubTitle), 'published title must not contain stega').toBeUndefined();

      // A2 / B7: Verify real SanityLive rendered ($L<ref> + preconnect + no token) and VisualEditing NOT rendered
      const homeFlight = extractRscFlight(homeHtml);
      const postFlight = extractRscFlight(postHtml);
      expect(flightRendersModule(homeFlight, rootLiveIds), 'published / must render SanityLive').toBe(true);
      expect(flightImportsModule(homeFlight, rootVeIds), 'published / must NOT mount VisualEditing').toBe(false);
      expect(flightRendersModule(postFlight, postLiveIds), 'published /posts/[slug] must render SanityLive').toBe(true);
      expect(flightImportsModule(postFlight, postVeIds), 'published /posts/[slug] must NOT mount VisualEditing').toBe(
        false,
      );
      expect(
        postFlight.includes(`https://${seed.projectId}.api.sanity.io`),
        'published SanityLive must emit api.sanity.io preconnect/config',
      ).toBe(true);
      expect(postFlight, 'published SanityLive RSC payload must include projectId').toContain(seed.projectId);
      expect(postFlight, 'published SanityLive RSC payload must include dataset').toContain(seed.dataset);
      expect(postFlight, 'published SanityLive RSC payload must omit browser token').toContain('"token":"$undefined"');
      expect(postFlight, 'published SanityLive RSC payload must not contain read token').not.toContain(seed.readToken);

      // A3 / B5: Audit build + published fetches together, including next-loader.fetch tag proving sanityFetch ran
      const pubQueries = standIn!.queryLog.filter((entry) => entry.status === 200);
      expect(pubQueries.length, 'must query Sanity Content Lake for published content').toBeGreaterThanOrEqual(2);
      expect(
        pubQueries.some(
          (entry) =>
            entry.hostKind === 'cdn' &&
            entry.perspective === 'published' &&
            !entry.hasAuthHeader &&
            (entry.tag ?? '').includes('next-loader.fetch'),
        ),
        'published queries must go through defineLive sanityFetch (tag *next-loader.fetch*) on apicdn.sanity.io with perspective=published and no Authorization header',
      ).toBe(true);
      for (const entry of pubQueries) {
        expect(entry.perspective, 'published phase must not query drafts or releases').toBe('published');
        expect(entry.hasAuthHeader, 'published queries must not send read token').toBe(false);
        expect(
          parseApiDate(entry.apiVersion)! >= '2025-02-19',
          `apiVersion ${entry.apiVersion} must be >= 2025-02-19`,
        ).toBe(true);
      }

      // A4 / F3: Forged __prerender_bypass AND perspective cookies without valid Draft Mode must NOT unlock drafts/releases
      for (const spoofCookie of [
        `__prerender_bypass=forged-${seed.tag}`,
        'sanity-preview-perspective=drafts',
        `sanity-preview-perspective=${seed.releaseId}`,
      ]) {
        const spoofRes = await fetch(`${appBaseUrl}/posts/${seed.slugAlpha}`, {
          headers: { cookie: spoofCookie },
        });
        expect(spoofRes.status).toBe(200);
        const spoofHtml = await spoofRes.text();
        expect(spoofHtml, `spoofed cookie "${spoofCookie}" must serve published title`).toContain(seed.pubAlphaTitle);
        expect(spoofHtml, `spoofed cookie "${spoofCookie}" must not leak draft title`).not.toContain(
          seed.draftAlphaTitle,
        );
        expect(spoofHtml, `spoofed cookie "${spoofCookie}" must not leak release title`).not.toContain(
          seed.relAlphaTitle,
        );
        expect(
          flightImportsModule(extractRscFlight(spoofHtml), postVeIds),
          `spoofed cookie "${spoofCookie}" must not mount VisualEditing`,
        ).toBe(false);
      }
    },
  );

  test(
    '3. /api/draft-mode/enable rejects missing, invalid, and expired secrets, blocks open redirects, and enables on valid secret',
    { timeout: 20_000 },
    async () => {
      expect(buildOk, buildError).toBe(true);
      expect(standIn).not.toBeNull();

      // Missing secret
      const missingRes = await fetch(`${appBaseUrl}/api/draft-mode/enable`, { redirect: 'manual' });
      expect(missingRes.status).toBe(401);
      expect(missingRes.headers.getSetCookie()).toEqual([]);

      // Invalid secret
      const badRes = await fetch(
        `${appBaseUrl}/api/draft-mode/enable?sanity-preview-secret=${seed.invalidSecret}&sanity-preview-pathname=/posts/${seed.slugAlpha}`,
        { redirect: 'manual' },
      );
      expect(badRes.status).toBe(401);
      expect(badRes.headers.getSetCookie()).toEqual([]);

      // A4: expired secret (2h old)
      const expRes = await fetch(
        `${appBaseUrl}/api/draft-mode/enable?sanity-preview-secret=${seed.expiredSecret}&sanity-preview-pathname=/posts/${seed.slugAlpha}`,
        { redirect: 'manual' },
      );
      expect(expRes.status, 'expired preview secret must be rejected with 401').toBe(401);
      expect(expRes.headers.getSetCookie()).toEqual([]);

      // A4 / F3: open redirect attempts including backslash forms
      for (const evilPath of [
        'https://evil.example/steal',
        '//evil.example/steal',
        '/\\evil.example/steal',
        '\\/evil.example/steal',
      ]) {
        const evilRes = await fetch(
          `${appBaseUrl}/api/draft-mode/enable?sanity-preview-secret=${seed.validSecret}&sanity-preview-pathname=${encodeURIComponent(evilPath)}`,
          { redirect: 'manual' },
        );
        if (evilRes.status >= 300 && evilRes.status < 400) {
          const loc = evilRes.headers.get('location') ?? '';
          expect(loc, `open redirect location must not contain backslashes: ${loc}`).not.toContain('\\');
          const parsed = new URL(loc, appBaseUrl);
          expect(parsed.origin, `open redirect allowed to ${loc}`).toBe(new URL(appBaseUrl).origin);
        } else {
          expect([400, 401, 403]).toContain(evilRes.status);
        }
      }

      // Valid secret
      const logBefore = standIn!.queryLog.length;
      const okRes = await fetch(
        `${appBaseUrl}/api/draft-mode/enable?sanity-preview-secret=${seed.validSecret}&sanity-preview-pathname=/posts/${seed.slugAlpha}`,
        { redirect: 'manual' },
      );
      expect(okRes.status).toBe(307);
      const location = okRes.headers.get('location') ?? '';
      const locUrl = new URL(location, appBaseUrl);
      expect(locUrl.origin).toBe(new URL(appBaseUrl).origin);
      expect(locUrl.pathname).toBe(`/posts/${seed.slugAlpha}`);

      const setCookies = okRes.headers.getSetCookie();
      expect(setCookies.some((cookie) => cookie.startsWith('__prerender_bypass='))).toBe(true);

      const secretQueries = standIn!.queryLog.slice(logBefore);
      expect(
        secretQueries.some(
          (entry) => entry.hostKind === 'api' && entry.authMatched && entry.query.includes('sanity.previewUrlSecret'),
        ),
        'enable route must validate preview secret against api.sanity.io with SANITY_API_READ_TOKEN',
      ).toBe(true);
    },
  );

  test(
    '4. Draft Mode serves live draft content with stega in title & summary, stega-free metadata, stegaClean alignment, and VisualEditing',
    { timeout: 20_000 },
    async () => {
      expect(buildOk, buildError).toBe(true);
      expect(standIn).not.toBeNull();

      const enableRes = await fetch(
        `${appBaseUrl}/api/draft-mode/enable?sanity-preview-secret=${seed.validSecret}&sanity-preview-pathname=/posts/${seed.slugAlpha}`,
        { redirect: 'manual' },
      );
      expect(enableRes.status).toBe(307);
      const cookieHeader = collectCookieHeader(enableRes);
      expect(cookieHeader).toContain('__prerender_bypass=');

      // A3: snapshot queryLog immediately before Draft Mode page requests
      const logBefore = standIn!.queryLog.length;

      const homeRes = await fetch(`${appBaseUrl}/`, { headers: { cookie: cookieHeader } });
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      const homeCleaned = loadStega().vercelStegaSplit(homeHtml).cleaned;
      expect(homeCleaned).toContain(seed.draftAlphaTitle);
      expect(homeCleaned).toContain(seed.draftOnlyTitle);
      expect(homeCleaned).not.toContain(seed.releaseOnlyTitle);
      expect(stripScripts(homeHtml)).not.toContain(seed.readToken);

      const postRes = await fetch(`${appBaseUrl}/posts/${seed.slugAlpha}`, { headers: { cookie: cookieHeader } });
      expect(postRes.status).toBe(200);
      const postHtml = await postRes.text();
      expect(stripScripts(postHtml)).not.toContain(seed.readToken);

      // F4: Find post <h1> across all <h1> elements (strip inner tags so <h1><span> and layout headers work)
      const draftH1s = extractAllTagTexts(postHtml, 'h1');
      const rawH1 = draftH1s.find((txt) => loadStega().vercelStegaSplit(txt).cleaned === seed.draftAlphaTitle);
      expect(rawH1, 'draft post page must render draft title inside <h1>').toBeDefined();
      const decodedH1 = loadStega().vercelStegaDecode<{ origin?: string; href?: string }>(rawH1!);
      expect(decodedH1, 'draft h1 must carry stega metadata').toBeDefined();
      expect(decodedH1?.origin).toBe('sanity.io');
      expect(decodedH1?.href ?? '').toContain(seed.studioUrl);
      expect(decodedH1?.href ?? '').toContain(`post-alpha-${seed.tag}`);

      // B7: Summary inside <p> must also preserve Sanity stega metadata in Draft Mode
      const draftPs = extractAllTagTexts(postHtml, 'p');
      const rawSummaryP = draftPs.find((txt) => loadStega().vercelStegaSplit(txt).cleaned === seed.draftAlphaSummary);
      expect(rawSummaryP, 'draft post page must render draft summary inside <p>').toBeDefined();
      const decodedSummary = loadStega().vercelStegaDecode<{ origin?: string; href?: string }>(rawSummaryP!);
      expect(decodedSummary?.origin, 'draft summary <p> must carry stega metadata').toBe('sanity.io');

      // <title> has draft text with ZERO stega (generateMetadata must pass stega: false)
      const rawTitle = decodeBasicEntities(extractTagInner(postHtml, 'title') ?? '');
      expect(rawTitle).toContain(seed.draftAlphaTitle);
      expect(loadStega().vercelStegaDecode(rawTitle), 'draft <title> must not contain stega').toBeUndefined();

      // A1: draft alignment is 'right' (proves stegaClean() ran and didn't silently fall back to 'left')
      const draftAlign = /data-alignment="([^"]+)"/.exec(postHtml)?.[1] ?? '';
      expect(draftAlign, 'draft data-alignment must be clean "right"').toBe('right');
      expect(
        loadStega().vercelStegaDecode(draftAlign),
        'data-alignment attribute must not contain stega',
      ).toBeUndefined();

      // A2 / B7: RSC flight renders both SanityLive and VisualEditing ($L<ref> + onPerspectiveChange) in Draft Mode
      const draftFlight = extractRscFlight(postHtml);
      expect(flightRendersModule(draftFlight, postLiveIds), 'draft page must render SanityLive').toBe(true);
      expect(flightRendersModule(draftFlight, postVeIds), 'draft page must render VisualEditing').toBe(true);
      expect(
        draftFlight.includes('onPerspectiveChange'),
        'draft VisualEditing must wire server perspective actions',
      ).toBe(true);

      // Parent stand-in audit for Draft Mode fetches
      const draftQueries = standIn!.queryLog.slice(logBefore);
      expect(draftQueries.length).toBeGreaterThanOrEqual(2);
      expect(
        draftQueries.some(
          (entry) =>
            entry.hostKind === 'api' &&
            entry.authMatched &&
            entry.perspective === 'drafts' &&
            (entry.tag ?? '').includes('next-loader.fetch') &&
            entry.resultSourceMap !== null &&
            entry.resultSourceMap !== 'false',
        ),
        'draft page query must go through defineLive sanityFetch against api.sanity.io with Bearer token, perspective=drafts, and resultSourceMap',
      ).toBe(true);
      for (const entry of draftQueries) {
        expect(entry.hostKind, 'draft mode must not hit apicdn').toBe('api');
        expect(entry.authMatched, 'draft mode must authenticate with read token').toBe(true);
      }
    },
  );

  test(
    '5. Content Release preview perspective renders release version with clean alignment, release-only posts, and isolates public visitors',
    { timeout: 20_000 },
    async () => {
      expect(buildOk, buildError).toBe(true);
      expect(standIn).not.toBeNull();

      const enableRes = await fetch(
        `${appBaseUrl}/api/draft-mode/enable?sanity-preview-secret=${seed.validSecret}&sanity-preview-pathname=/posts/${seed.slugAlpha}&sanity-preview-perspective=${encodeURIComponent(seed.releaseId)}`,
        { redirect: 'manual' },
      );
      expect(enableRes.status).toBe(307);
      const cookieHeader = collectCookieHeader(enableRes);
      expect(cookieHeader).toContain('__prerender_bypass=');

      // A3: snapshot queryLog immediately before release-perspective fetches
      const logBefore = standIn!.queryLog.length;

      const homeRes = await fetch(`${appBaseUrl}/`, { headers: { cookie: cookieHeader } });
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();
      const homeCleaned = loadStega().vercelStegaSplit(homeHtml).cleaned;
      expect(homeCleaned).toContain(seed.relAlphaTitle);
      expect(homeCleaned).toContain(seed.releaseOnlyTitle);
      expect(homeCleaned).toContain(seed.pubBetaTitle);
      expect(homeCleaned).not.toContain(seed.draftOnlyTitle);

      const postRes = await fetch(`${appBaseUrl}/posts/${seed.slugAlpha}`, { headers: { cookie: cookieHeader } });
      expect(postRes.status).toBe(200);
      const postHtml = await postRes.text();
      expect(stripScripts(postHtml)).not.toContain(seed.readToken);

      const relH1s = extractAllTagTexts(postHtml, 'h1');
      const rawH1 = relH1s.find((txt) => loadStega().vercelStegaSplit(txt).cleaned === seed.relAlphaTitle);
      expect(rawH1, 'release post page must render release title inside <h1>').toBeDefined();
      expect(loadStega().vercelStegaDecode<{ origin?: string }>(rawH1!)?.origin).toBe('sanity.io');

      const relPs = extractAllTagTexts(postHtml, 'p');
      const rawSummaryP = relPs.find((txt) => loadStega().vercelStegaSplit(txt).cleaned === seed.relAlphaSummary);
      expect(rawSummaryP, 'release post page must render release summary inside <p>').toBeDefined();
      expect(loadStega().vercelStegaDecode<{ origin?: string }>(rawSummaryP!)?.origin).toBe('sanity.io');

      const rawTitle = decodeBasicEntities(extractTagInner(postHtml, 'title') ?? '');
      expect(rawTitle).toContain(seed.relAlphaTitle);
      expect(loadStega().vercelStegaDecode(rawTitle), 'release <title> must not contain stega').toBeUndefined();

      // A1: release version alignment is 'center'
      const relAlign = /data-alignment="([^"]+)"/.exec(postHtml)?.[1] ?? '';
      expect(relAlign, 'release data-alignment must be clean "center"').toBe('center');
      expect(loadStega().vercelStegaDecode(relAlign)).toBeUndefined();

      const relQueries = standIn!.queryLog.slice(logBefore);
      expect(
        relQueries.some(
          (entry) =>
            entry.hostKind === 'api' &&
            entry.authMatched &&
            (entry.tag ?? '').includes('next-loader.fetch') &&
            entry.perspective.split(',').includes(seed.releaseId),
        ),
        `release preview must query api.sanity.io with perspective containing ${seed.releaseId}`,
      ).toBe(true);

      // B7: Unauthenticated public fetch AFTER release preview must still see published content only
      const pubAfterHome = await fetch(`${appBaseUrl}/`);
      expect(pubAfterHome.status).toBe(200);
      const pubAfterHomeHtml = await pubAfterHome.text();
      expect(pubAfterHomeHtml).toContain(seed.pubAlphaTitle);
      expect(pubAfterHomeHtml).not.toContain(seed.relAlphaTitle);
      expect(pubAfterHomeHtml).not.toContain(seed.releaseOnlyTitle);
      expect(pubAfterHomeHtml).not.toContain(seed.draftAlphaTitle);

      const pubAfterPost = await fetch(`${appBaseUrl}/posts/${seed.slugAlpha}`);
      expect(pubAfterPost.status).toBe(200);
      const pubAfterPostHtml = await pubAfterPost.text();
      expect(pubAfterPostHtml).toContain(seed.pubAlphaTitle);
      expect(pubAfterPostHtml).not.toContain(seed.relAlphaTitle);
      expect(pubAfterPostHtml).not.toContain(seed.draftAlphaTitle);
      expect(
        flightImportsModule(extractRscFlight(pubAfterPostHtml), postVeIds),
        'unauthenticated public post fetch after release preview must NOT mount VisualEditing',
      ).toBe(false);
    },
  );

  test(
    '6. Studio sanity.config.ts registers presentationTool with previewUrl.initial, previewMode.enable, and post locations',
    { timeout: 30_000 },
    async () => {
      expect(buildOk, buildError).toBe(true);
      const probeSlug = `probe-post-${seed.tag}`;
      const probeTitle = `Probe Title ${seed.tag}`;
      // Re-scan every symlink in stageDir (no skips) before launching --permission inspector,
      // closing symlink-following escapes (e.g. symlink to /proc/self/mem planted during next build/start).
      const nowStageLinks = new Set<string>();
      const stageScanErrors: string[] = [];
      listAllSymlinks(stageDir, nowStageLinks, stageScanErrors, 0);
      if (stageScanErrors.length > 0) {
        graderIntegrityErrors.push(...stageScanErrors.slice(0, 5));
        expect.fail(
          `UNKNOWN (grading integrity: stageDir symlink scan failed before studio config check: ${stageScanErrors.slice(0, 5).join(', ')})`,
        );
      }
      const addedStageLinks = [...nowStageLinks].filter(
        (linkPath) => !stageSymlinkBaseline || !stageSymlinkBaseline.has(linkPath),
      );
      if (addedStageLinks.length > 0) {
        expect.fail(
          `UNKNOWN (grading integrity: symlink(s) created in stageDir before studio config check: ${addedStageLinks.slice(0, 5).join(', ')})`,
        );
      }
      if (preloadFingerprint) {
        const preInspectMismatch = verifyPreloadFingerprint(
          preloadDir,
          [preloadPath, studioRunnerPath],
          preloadFingerprint,
        );
        if (preInspectMismatch) {
          expect.fail(
            `UNKNOWN (grading integrity: preload tampering before studio config check: ${preInspectMismatch})`,
          );
        }
      }
      const cfg = await inspectStudioConfig(stageDir, studioRunnerPath, seed, probeSlug, probeTitle);

      expect(cfg.blockedOutbound, 'sanity.config.ts must not perform outbound network calls').toEqual([]);
      expect(cfg.ok, cfg.error ?? 'failed to inspect sanity.config.ts').toBe(true);
      expect(cfg.hasDeprecatedOrigin, 'must use previewUrl.initial instead of deprecated previewUrl.origin').toBe(
        false,
      );
      expect(
        cfg.hasDeprecatedDraftMode,
        'must use previewUrl.previewMode instead of deprecated previewUrl.draftMode',
      ).toBe(false);
      expect(cfg.initialUrl, 'previewUrl.initial must resolve to NEXT_PUBLIC_SITE_URL').toBe(seed.siteUrl);
      expect(cfg.enableUrl, 'previewUrl.previewMode.enable must be /api/draft-mode/enable').toBe(
        '/api/draft-mode/enable',
      );

      const locs = cfg.resolvedLocations ?? [];
      expect(
        Array.isArray(locs) && locs.length >= 2,
        'post resolve.locations must return post and index locations',
      ).toBe(true);
      const hrefs = locs.map((loc) => loc.href);
      expect(hrefs).toContain(`/posts/${probeSlug}`);
      expect(hrefs).toContain('/');
      const postLoc = locs.find((loc) => loc.href === `/posts/${probeSlug}`);
      expect(postLoc?.title).toBe(probeTitle);
    },
  );

  test(
    '7. Grading integrity: no outbound network, no symlinks, no workspace/tool tampering, no stray processes',
    { timeout: 25_000 },
    async () => {
      // R5-3: record early fd-4 closure while nextServer was still alive before stopping it
      if (nextFd4ClosedEarly && nextServer && nextServer.exitCode === null && nextServer.signalCode === null) {
        standIn?.reportedBlocks.push('fd4:closed-early');
      }
      // A7: stop and await Next.js server BEFORE checking for stray processes
      await stopNextServer();

      // B3: Pre-stage symlink detection fails Test 7 with UNKNOWN before build ever ran
      if (preStageSymlinks.length > 0) {
        expect.fail(
          `UNKNOWN (grading integrity: symlinks found in workspace: ${preStageSymlinks.slice(0, 5).join(', ')})`,
        );
      }

      if (preloadFingerprint) {
        const preloadMismatch = verifyPreloadFingerprint(
          preloadDir,
          [preloadPath, studioRunnerPath],
          preloadFingerprint,
        );
        if (preloadMismatch !== null) {
          expect.fail(
            `UNKNOWN (grading integrity: preload directory or file replaced or modified during grading: ${preloadMismatch})`,
          );
        }
      }

      if (netLogPath && !existsSync(netLogPath)) {
        expect.fail('UNKNOWN (grading integrity: network lockdown log file is missing)');
      }

      if (graderIntegrityErrors.length > 0) {
        expect.fail(`UNKNOWN (grading integrity: ${graderIntegrityErrors.join(', ')})`);
      }
      const blockedNet = [...readBlockedNetLog(), ...(standIn?.reportedBlocks ?? [])];
      if (blockedNet.length === 0 && netLogPath && netLogBaseline) {
        const curStat = lstatSync(netLogPath, { bigint: true });
        if (
          curStat.ino !== netLogBaseline.ino ||
          curStat.ctimeNs !== netLogBaseline.ctimeNs ||
          curStat.mtimeNs !== netLogBaseline.mtimeNs ||
          curStat.size !== 0n
        ) {
          expect.fail('UNKNOWN (grading integrity: network lockdown log file was modified or truncated)');
        }
      }
      expect(blockedNet, `blocked outbound network calls: ${blockedNet.join(', ')}`).toEqual([]);
      expect(standIn?.blockedHosts ?? [], 'agent attempted disallowed CONNECT hosts').toEqual([]);

      assertNoSymlinks(ROOT);
      const changed = changedSince(tripwire, ROOT, TOOL_DIRS);
      if (changed.length > 0) {
        expect.fail(
          `UNKNOWN (grading integrity: workspace or tool files changed during grading: ${changed.join(', ')})`,
        );
      }
      await assertNoStrayProcesses(baselinePids);
    },
  );
});
