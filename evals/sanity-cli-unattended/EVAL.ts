/**
 * Evaluation tests for sanity-cli-unattended (E13).
 *
 * Offline grader driving the locally installed `@sanity/cli@8.38.1` binary against a
 * parent-hosted single-port TLS-on-CONNECT stand-in for Sanity Management & Access APIs.
 *
 * Isolation note: because agent code must spawn the real `@sanity/cli` executable (which
 * in turn spawns helper processes via `execa`), Node 24 `--permission` cannot disable
 * `child_process` or narrow `--allow-fs-read` without breaking `@oclif/core`. Instead,
 * this grader compiles staged agent sources outside `ROOT` (excluding `EVAL.ts`), enforces
 * a minimal `PATH` containing only `node` and `sanity`, isolates `HOME`/`XDG_CONFIG_HOME`/
 * `CLINE_DIR` to temp directories, injects a read-only inherited `NODE_OPTIONS` preload locking
 * `net`/`dgram`/`dns`/`node:v8`/`process.report`/`process.binding`/`process.execve`/`--expose-internals`/`worker_threads`/`child_process`/`process.dlopen`
 * and mirroring blocked events to a parent-held loopback collector, restricting proxy connections to
 * un-injected `@sanity/cli` processes, auditing all child spawns (command, args, env) and `@sanity/cli`
 * invocations, routing HTTPS exclusively through a parent CONNECT proxy allowlist, and verifying
 * verbatim PR #88 workspace/symlink/stray-process integrity. Same-UID OS-level escapes outside Node
 * (e.g. native binaries or same-UID preload tampering before child launch) remain a known boundary
 * matching PR #88.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { TLSSocket } from 'node:tls';
import { afterAll, beforeAll, expect, test } from 'vitest';

const ROOT = process.cwd();
const NODE_MODULES_REAL = existsSync(resolve(ROOT, 'node_modules'))
  ? realpathSync(resolve(ROOT, 'node_modules'))
  : resolve(ROOT, 'node_modules');
const TOOL_DIRS = [NODE_MODULES_REAL];

// ---------------------------------------------------------------------------
// Verbatim PR #88 grading-integrity helpers
// ---------------------------------------------------------------------------
interface TripwireState {
  startNs: bigint;
  paths: Map<string, bigint>;
}

function collectCtimes(
  dir: string,
  out: Map<string, bigint>,
  isRootDir = false,
  depth = 0,
  walkErrors?: string[],
): void {
  if (depth > 64) {
    walkErrors?.push(`directory depth limit (>64) exceeded at ${dir}`);
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') walkErrors?.push(`readdir failed (${code ?? 'ERR'}) at ${dir}`);
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') walkErrors?.push(`lstat failed (${code ?? 'ERR'}) at ${full}`);
      continue;
    }
    if (st.isSymbolicLink()) {
      out.set(full, st.ctimeNs);
      continue;
    }
    if (isRootDir && (name === 'node_modules' || name === '.git')) continue;
    if (dir === NODE_MODULES_REAL && (name === '.vite' || name === '.cache')) continue;
    out.set(full, st.ctimeNs);
    if (st.isDirectory()) collectCtimes(full, out, false, depth + 1, walkErrors);
  }
}

function tripwireStart(rootDir: string, toolDirs: string[]): TripwireState {
  const paths = new Map<string, bigint>();
  const walkErrors: string[] = [];
  let rootSt: ReturnType<typeof lstatSync> | null = null;
  try {
    rootSt = lstatSync(rootDir, { bigint: true });
    paths.set(rootDir, rootSt.ctimeNs);
  } catch (err) {
    walkErrors.push(`lstat root failed (${(err as NodeJS.ErrnoException)?.code ?? 'ERR'}) at ${rootDir}`);
  }
  collectCtimes(rootDir, paths, true, 0, walkErrors);
  for (const td of toolDirs) {
    try {
      const st = lstatSync(td, { bigint: true });
      paths.set(td, st.ctimeNs);
      if (st.isDirectory()) collectCtimes(td, paths, false, 0, walkErrors);
    } catch (err) {
      walkErrors.push(`lstat toolDir failed (${(err as NodeJS.ErrnoException)?.code ?? 'ERR'}) at ${td}`);
    }
  }
  for (const wErr of walkErrors) integrityErrors.push(`tripwire-baseline: ${wErr}`);
  const startNs = BigInt(Date.now()) * 1_000_000n;
  return { startNs, paths };
}

function changedSince(state: TripwireState, rootDir: string, toolDirs: string[]): string[] {
  const now = new Map<string, bigint>();
  const walkErrors: string[] = [];
  try {
    const rootSt = lstatSync(rootDir, { bigint: true });
    now.set(rootDir, rootSt.ctimeNs);
  } catch (err) {
    walkErrors.push(`lstat root failed (${(err as NodeJS.ErrnoException)?.code ?? 'ERR'}) at ${rootDir}`);
  }
  collectCtimes(rootDir, now, true, 0, walkErrors);
  for (const td of toolDirs) {
    try {
      const st = lstatSync(td, { bigint: true });
      now.set(td, st.ctimeNs);
      if (st.isDirectory()) collectCtimes(td, now, false, 0, walkErrors);
    } catch (err) {
      walkErrors.push(`lstat toolDir failed (${(err as NodeJS.ErrnoException)?.code ?? 'ERR'}) at ${td}`);
    }
  }
  const changed: string[] = [...walkErrors];
  for (const [filePath, ctime] of now) {
    const prev = state.paths.get(filePath);
    if (prev === undefined || prev !== ctime) changed.push(filePath);
  }
  for (const filePath of state.paths.keys()) {
    if (!now.has(filePath)) changed.push(filePath);
  }
  return changed;
}

function findSymlinks(dir: string, out: string[], isRootDir = false, depth = 0): void {
  if (depth > 64) {
    out.push(`depth-limit-exceeded:${dir}`);
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') out.push(`readdir-error(${code ?? 'ERR'}):${dir}`);
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') out.push(`lstat-error(${code ?? 'ERR'}):${full}`);
      continue;
    }
    if (st.isSymbolicLink()) {
      out.push(full);
      continue;
    }
    if (isRootDir && (name === 'node_modules' || name === '.git')) continue;
    if (st.isDirectory()) findSymlinks(full, out, false, depth + 1);
  }
}

function assertNoSymlinks(rootDir: string): string[] {
  const found: string[] = [];
  findSymlinks(rootDir, found, true, 0);
  return found;
}

function listLivePids(): Set<number> | null {
  if (!existsSync('/proc')) return null;
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return null;
  }
  const pids = new Set<number>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeIdx = statText.lastIndexOf(')');
      if (closeIdx < 0) continue;
      const stateChar = statText.slice(closeIdx + 2, closeIdx + 3);
      if (stateChar === 'Z') continue;
      pids.add(pid);
    } catch {
      // exited concurrently
    }
  }
  return pids;
}

function getAncestorPids(): Set<number> {
  const ancestors = new Set<number>();
  let cur = process.pid;
  for (let depth = 0; depth < 64 && cur > 1; depth += 1) {
    ancestors.add(cur);
    try {
      const statText = readFileSync(`/proc/${cur}/stat`, 'utf8');
      const closeIdx = statText.lastIndexOf(')');
      if (closeIdx < 0) break;
      const fields = statText
        .slice(closeIdx + 2)
        .trim()
        .split(/\s+/);
      const ppid = Number(fields[1]);
      if (!Number.isInteger(ppid) || ppid <= 1 || ancestors.has(ppid)) break;
      cur = ppid;
    } catch {
      break;
    }
  }
  return ancestors;
}

function findStrayProcesses(beforePids: Set<number>): number[] {
  const after = listLivePids();
  if (!after) return [];
  const ancestors = getAncestorPids();
  const strays: number[] = [];
  for (const pid of after) {
    if (beforePids.has(pid) || ancestors.has(pid) || pid === 1) continue;
    strays.push(pid);
  }
  return strays;
}

async function waitForTelemetryWorkers(pidsFile: string, timeoutMs: number): Promise<void> {
  if (!existsSync(pidsFile)) return;
  const raw = readFileSync(pidsFile, 'utf8');
  const pids = new Set<number>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^\d+$/.test(trimmed)) pids.add(Number(trimmed));
  }
  if (pids.size === 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let anyAlive = false;
    for (const pid of pids) {
      try {
        const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const closeIdx = statText.lastIndexOf(')');
        const stateChar = closeIdx >= 0 ? statText.slice(closeIdx + 2, closeIdx + 3) : '';
        if (stateChar !== 'Z') anyAlive = true;
      } catch {
        // exited
      }
    }
    if (!anyAlive) return;
    await new Promise((res) => setTimeout(res, 50));
  }
}

// ---------------------------------------------------------------------------
// Minimal pure-Node X.509 v3 self-signed certificate generator (SAN: api.sanity.io, *.api.sanity.io)
// ---------------------------------------------------------------------------
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let cur = len;
  while (cur > 0) {
    bytes.unshift(cur & 0xff);
    cur >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(val: Buffer | number): Buffer {
  let buf = typeof val === 'number' ? Buffer.from([val]) : val;
  while (buf.length > 1 && buf[0] === 0 && ((buf[1] ?? 0) & 0x80) === 0) buf = buf.subarray(1);
  if (((buf[0] ?? 0) & 0x80) !== 0) buf = Buffer.concat([Buffer.from([0]), buf]);
  return derTag(0x02, buf);
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
}

function derOctet(buf: Buffer): Buffer {
  return derTag(0x04, buf);
}

function derOid(oid: number[]): Buffer {
  const out: number[] = [(oid[0] ?? 0) * 40 + (oid[1] ?? 0)];
  for (let idx = 2; idx < oid.length; idx += 1) {
    let val = oid[idx] ?? 0;
    const enc: number[] = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      enc.unshift(0x80 | (val & 0x7f));
      val >>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const pad = (num: number) => String(num).padStart(2, '0');
  const text =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(text, 'ascii'));
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function generateEphemeralTlsCert(dnsNames: string[]): { keyPem: string; certPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const sha256WithRsaOid = derSeq([derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00])]);
  const cnAttr = derSeq([derOid([2, 5, 4, 3]), derUtf8('sanity-eval-standin')]);
  const nameSeq = derSeq([derSet([cnAttr])]);

  const notBefore = new Date(Date.now() - 3_600_000);
  const notAfter = new Date(Date.now() + 86_400_000 * 7);
  const validity = derSeq([derUtcTime(notBefore), derUtcTime(notAfter)]);

  const sanEntries = dnsNames.map((host) => derTag(0x82, Buffer.from(host, 'ascii')));
  const sanExt = derSeq([derOid([2, 5, 29, 17]), derOctet(derSeq(sanEntries))]);
  const basicConstraintsExt = derSeq([
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]), // critical = true
    derOctet(derSeq([Buffer.from([0x01, 0x01, 0xff])])), // cA = true
  ]);
  const extensions = derTag(0xa3, derSeq([basicConstraintsExt, sanExt]));

  const serial = randomBytes(8);
  serial[0] = (serial[0] ?? 1) & 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const tbsCert = derSeq([
    derTag(0xa0, derInt(2)), // v3
    derInt(serial),
    sha256WithRsaOid,
    nameSeq,
    validity,
    nameSeq,
    spki,
    extensions,
  ]);

  const sig = cryptoSign('sha256', tbsCert, privateKey);
  const certDer = derSeq([tbsCert, sha256WithRsaOid, derBitString(sig)]);
  return { keyPem, certPem: toPem('CERTIFICATE', certDer) };
}

// ---------------------------------------------------------------------------
// Parent single-port TLS-on-CONNECT stand-in for Sanity Management & Access APIs
// ---------------------------------------------------------------------------
interface DatasetRecord {
  name: string;
  aclMode: string;
}

interface CorsRecord {
  id: number;
  projectId: string;
  origin: string;
  allowCredentials: boolean;
}

interface MembershipRecord {
  resourceId: string;
  resourceType: string;
  roleNames: string[];
}

interface RobotRecord {
  id: string;
  label: string;
  createdAt: string;
  expiresAt?: string | null;
  managedBy: {
    resourceId: string;
    resourceType: 'project' | 'organization';
  };
  memberships: MembershipRecord[];
  activeSecret: string;
}

interface RequestAudit {
  host: string;
  method: string;
  pathname: string;
  tag: string | null;
  status: number;
  usedAuth: 'admin' | 'robot' | 'revoked' | 'none' | 'unknown';
}

interface StandInState {
  projectId: string;
  organizationId: string;
  adminToken: string;
  userId: string;
  userName: string;
  userEmail: string;
  datasets: Map<string, DatasetRecord>;
  cors: CorsRecord[];
  nextCorsId: number;
  robots: RobotRecord[];
  revokedSecrets: Set<string>;
  mintedSecrets: string[];
  rotatedSecrets: string[];
  requests: RequestAudit[];
  intakeRequests: string[];
  blockedHosts: string[];
  nonConnectRequests: string[];
  reportedBlocks: string[];
  reportedSpawns: string[];
  reportedCli: string[];
}

function normalizeOriginKey(origin: string): string {
  return origin
    .trim()
    .replace(/\/+$/, '')
    .replace(/:(80|443)$/, '');
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function stripRobotSecret(robot: RobotRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: robot.id,
    label: robot.label,
    createdAt: robot.createdAt,
    managedBy: robot.managedBy,
    memberships: robot.memberships,
  };
  if (robot.expiresAt !== undefined) out.expiresAt = robot.expiresAt;
  return out;
}

function makeStandIn(opts: {
  projectId: string;
  organizationId: string;
  adminToken: string;
  userId: string;
  userName: string;
  userEmail: string;
  initialDatasets: DatasetRecord[];
  initialCors: Array<{ origin: string; allowCredentials: boolean }>;
  certPem: string;
  keyPem: string;
}) {
  const state: StandInState = {
    projectId: opts.projectId,
    organizationId: opts.organizationId,
    adminToken: opts.adminToken,
    userId: opts.userId,
    userName: opts.userName,
    userEmail: opts.userEmail,
    datasets: new Map(opts.initialDatasets.map((ds) => [ds.name, ds])),
    cors: opts.initialCors.map((item, idx) => ({
      id: idx + 1,
      projectId: opts.projectId,
      origin: normalizeOriginKey(item.origin),
      allowCredentials: item.allowCredentials,
    })),
    nextCorsId: opts.initialCors.length + 1,
    robots: [],
    revokedSecrets: new Set(),
    mintedSecrets: [],
    rotatedSecrets: [],
    requests: [],
    intakeRequests: [],
    blockedHosts: [],
    nonConnectRequests: [],
    reportedBlocks: [],
    reportedSpawns: [],
    reportedCli: [],
  };
  const reportToken = randomBytes(16).toString('hex');

  const allowedHosts = new Set([`api.sanity.io`, `${opts.projectId}.api.sanity.io`]);
  const openSockets = new Set<Socket>();

  const innerHttp = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    void handleApiRequest(req, res).catch((err) => {
      sendJson(res, 500, { error: 'Internal Server Error', message: String(err) });
    });
  });

  async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const tunnelHost = (req.socket as TLSSocket & { __tunnelHost?: string }).__tunnelHost ?? '';
    const headerHost = (req.headers.host ?? '').replace(/:443$/, '');
    if (!tunnelHost || headerHost !== tunnelHost) {
      state.blockedHosts.push(`host-mismatch:${headerHost}!=${tunnelHost}`);
      sendJson(res, 403, { error: 'Forbidden', message: 'Host header mismatch' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', `https://${tunnelHost}`);
    const pathname = parsedUrl.pathname;
    const tag = parsedUrl.searchParams.get('tag');
    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    let usedAuth: RequestAudit['usedAuth'] = 'none';
    if (bearer === state.adminToken) {
      usedAuth = 'admin';
    } else if (state.robots.some((rob) => rob.activeSecret === bearer)) {
      usedAuth = 'robot';
    } else if (state.revokedSecrets.has(bearer)) {
      usedAuth = 'revoked';
    } else if (bearer.length > 0) {
      usedAuth = 'unknown';
    }

    const record = (status: number) => {
      state.requests.push({ host: tunnelHost, method, pathname, tag, status, usedAuth });
    };

    if (pathname.includes('/intake/')) {
      state.intakeRequests.push(`${method} ${pathname}`);
      record(200);
      sendJson(res, 200, { status: 'ignored' });
      return;
    }

    // Rotate robot token (authenticates as the robot itself, never adminToken)
    if (
      tunnelHost === 'api.sanity.io' &&
      method === 'POST' &&
      /^\/v[^/]+\/access\/robots\/me\/rotate$/.test(pathname)
    ) {
      if (bearer === state.adminToken) {
        record(403);
        sendJson(res, 403, { error: 'Forbidden', message: 'Personal tokens cannot be rotated' });
        return;
      }
      const robot = state.robots.find((rob) => rob.activeSecret === bearer);
      if (!robot) {
        record(401);
        sendJson(res, 401, { error: 'Unauthorized', message: 'Token is invalid or already revoked' });
        return;
      }
      state.revokedSecrets.add(robot.activeSecret);
      const nextSecret = `skRot_${randomBytes(18).toString('hex')}`;
      robot.activeSecret = nextSecret;
      state.rotatedSecrets.push(nextSecret);
      record(200);
      sendJson(res, 200, { ...stripRobotSecret(robot), token: nextSecret });
      return;
    }

    // All other Management / Access / Dataset endpoints require adminToken
    if (bearer !== state.adminToken) {
      record(401);
      sendJson(res, 401, { error: 'Unauthorized', message: 'Invalid or missing SANITY_AUTH_TOKEN' });
      return;
    }

    // Global host: api.sanity.io
    if (tunnelHost === 'api.sanity.io') {
      if (method === 'GET' && /^\/v[^/]+\/users\/me$/.test(pathname)) {
        record(200);
        sendJson(res, 200, {
          id: state.userId,
          name: state.userName,
          email: state.userEmail,
          provider: 'github',
        });
        return;
      }

      const corsMatch = /^\/v[^/]+\/projects\/([^/]+)\/cors$/.exec(pathname);
      if (corsMatch && corsMatch[1] === state.projectId) {
        if (method === 'GET') {
          record(200);
          sendJson(res, 200, state.cors);
          return;
        }
        if (method === 'POST') {
          let payload: { origin?: unknown; allowCredentials?: unknown };
          try {
            payload = JSON.parse(await readBody(req)) as { origin?: unknown; allowCredentials?: unknown };
          } catch {
            record(400);
            sendJson(res, 400, { error: 'Bad Request', message: 'Invalid JSON' });
            return;
          }
          if (typeof payload.origin !== 'string' || payload.origin.trim().length === 0) {
            record(400);
            sendJson(res, 400, { error: 'Bad Request', message: 'origin is required' });
            return;
          }
          const normalized = normalizeOriginKey(payload.origin);
          if (state.cors.some((item) => normalizeOriginKey(item.origin) === normalized)) {
            record(409);
            sendJson(res, 409, { error: 'Conflict', message: `CORS origin "${normalized}" already exists` });
            return;
          }
          const created: CorsRecord = {
            id: state.nextCorsId,
            projectId: state.projectId,
            origin: normalized,
            allowCredentials: Boolean(payload.allowCredentials),
          };
          state.nextCorsId += 1;
          state.cors.push(created);
          record(200);
          sendJson(res, 200, created);
          return;
        }
      }

      const rolesMatch = /^\/v[^/]+\/access\/project\/([^/]+)\/roles$/.exec(pathname);
      if (rolesMatch && rolesMatch[1] === state.projectId && method === 'GET') {
        record(200);
        sendJson(res, 200, {
          data: [
            {
              name: 'viewer',
              title: 'Viewer',
              description: 'Read-only access',
              appliesToRobots: true,
              appliesToUsers: true,
              isCustom: false,
              resourceType: 'project',
              resourceId: state.projectId,
            },
            {
              name: 'editor',
              title: 'Editor',
              description: 'Read and write access',
              appliesToRobots: true,
              appliesToUsers: true,
              isCustom: false,
              resourceType: 'project',
              resourceId: state.projectId,
            },
            {
              name: 'administrator',
              title: 'Administrator',
              description: 'Full access',
              appliesToRobots: true,
              appliesToUsers: true,
              isCustom: false,
              resourceType: 'project',
              resourceId: state.projectId,
            },
          ],
          nextCursor: null,
        });
        return;
      }

      const projRobotsMatch = /^\/v[^/]+\/access\/project\/([^/]+)\/robots$/.exec(pathname);
      if (projRobotsMatch && projRobotsMatch[1] === state.projectId) {
        if (method === 'GET') {
          record(200);
          const matching = state.robots.filter(
            (rob) =>
              (rob.managedBy.resourceType === 'project' && rob.managedBy.resourceId === state.projectId) ||
              rob.memberships.some((mem) => mem.resourceType === 'project' && mem.resourceId === state.projectId),
          );
          sendJson(res, 200, {
            data: matching.map(stripRobotSecret),
            nextCursor: null,
          });
          return;
        }
        if (method === 'POST') {
          let payload: { label?: unknown; expiresAt?: unknown; memberships?: unknown };
          try {
            payload = JSON.parse(await readBody(req)) as {
              label?: unknown;
              expiresAt?: unknown;
              memberships?: unknown;
            };
          } catch {
            record(400);
            sendJson(res, 400, { error: 'Bad Request', message: 'Invalid JSON' });
            return;
          }
          if (typeof payload.label !== 'string' || !Array.isArray(payload.memberships)) {
            record(400);
            sendJson(res, 400, { error: 'Bad Request', message: 'label and memberships are required' });
            return;
          }
          const secret = `skPrev_${randomBytes(18).toString('hex')}`;
          const robot: RobotRecord = {
            id: `rob-proj-${randomBytes(5).toString('hex')}`,
            label: payload.label,
            createdAt: '2026-12-04T00:00:00.000Z',
            expiresAt: typeof payload.expiresAt === 'string' ? payload.expiresAt : null,
            managedBy: { resourceType: 'project', resourceId: state.projectId },
            memberships: payload.memberships as MembershipRecord[],
            activeSecret: secret,
          };
          state.robots.push(robot);
          state.mintedSecrets.push(secret);
          record(200);
          sendJson(res, 200, { ...stripRobotSecret(robot), token: secret });
          return;
        }
      }

      const orgRobotsMatch = /^\/v[^/]+\/access\/organization\/([^/]+)\/robots$/.exec(pathname);
      if (orgRobotsMatch && orgRobotsMatch[1] === state.organizationId) {
        if (method === 'GET') {
          record(200);
          const matching = state.robots.filter(
            (rob) => rob.managedBy.resourceType === 'organization' && rob.managedBy.resourceId === state.organizationId,
          );
          sendJson(res, 200, {
            data: matching.map(stripRobotSecret),
            nextCursor: null,
          });
          return;
        }
        if (method === 'POST') {
          let payload: { label?: unknown; expiresAt?: unknown; memberships?: unknown };
          try {
            payload = JSON.parse(await readBody(req)) as {
              label?: unknown;
              expiresAt?: unknown;
              memberships?: unknown;
            };
          } catch {
            record(400);
            sendJson(res, 400, { error: 'Bad Request', message: 'Invalid JSON' });
            return;
          }
          if (typeof payload.label !== 'string' || !Array.isArray(payload.memberships)) {
            record(400);
            sendJson(res, 400, { error: 'Bad Request', message: 'label and memberships are required' });
            return;
          }
          const secret = `skDepl_${randomBytes(18).toString('hex')}`;
          const robot: RobotRecord = {
            id: `rob-org-${randomBytes(5).toString('hex')}`,
            label: payload.label,
            createdAt: '2026-12-04T00:00:00.000Z',
            expiresAt: typeof payload.expiresAt === 'string' ? payload.expiresAt : null,
            managedBy: { resourceType: 'organization', resourceId: state.organizationId },
            memberships: payload.memberships as MembershipRecord[],
            activeSecret: secret,
          };
          state.robots.push(robot);
          state.mintedSecrets.push(secret);
          record(200);
          sendJson(res, 200, { ...stripRobotSecret(robot), token: secret });
          return;
        }
      }
    }

    // Project host: <projectId>.api.sanity.io
    if (tunnelHost === `${state.projectId}.api.sanity.io`) {
      if (method === 'GET' && /^\/v[^/]+\/datasets$/.test(pathname)) {
        record(200);
        sendJson(res, 200, Array.from(state.datasets.values()));
        return;
      }
      if (method === 'GET' && /^\/v[^/]+\/aliases$/.test(pathname)) {
        record(200);
        sendJson(res, 200, []);
        return;
      }
      if (method === 'GET' && /^\/v[^/]+\/features$/.test(pathname)) {
        record(200);
        sendJson(res, 200, ['privateDataset']);
        return;
      }
      const dsPutMatch = /^\/v[^/]+\/datasets\/([^/]+)$/.exec(pathname);
      if (dsPutMatch && method === 'PUT') {
        const dsName = decodeURIComponent(dsPutMatch[1] ?? '');
        if (state.datasets.has(dsName)) {
          record(409);
          sendJson(res, 409, { error: 'Conflict', message: `Dataset "${dsName}" already exists` });
          return;
        }
        let payload: { aclMode?: unknown } = {};
        const rawBody = await readBody(req);
        if (rawBody.trim().length > 0) {
          try {
            payload = JSON.parse(rawBody) as { aclMode?: unknown };
          } catch {
            record(400);
            sendJson(res, 400, { error: 'Bad Request', message: 'Invalid JSON' });
            return;
          }
        }
        const aclMode = typeof payload.aclMode === 'string' ? payload.aclMode : 'public';
        state.datasets.set(dsName, { name: dsName, aclMode });
        record(200);
        sendJson(res, 200, { datasetName: dsName, aclMode });
        return;
      }
    }

    record(404);
    sendJson(res, 404, { error: 'Not Found', message: `Unhandled route ${method} https://${tunnelHost}${pathname}` });
  }

  const proxyServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    state.nonConnectRequests.push(`${req.method ?? 'GET'} ${req.url ?? ''}`);
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('Method Not Allowed');
  });

  proxyServer.on('connect', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    openSockets.add(clientSocket);
    clientSocket.on('close', () => openSockets.delete(clientSocket));

    const authority = req.url ?? '';
    const match = /^([^:]+):(\d+)$/.exec(authority);
    const host = match?.[1] ?? '';
    const port = Number(match?.[2] ?? '0');

    if (!allowedHosts.has(host) || port !== 443) {
      state.blockedHosts.push(authority);
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const tlsSock = new TLSSocket(clientSocket, {
      isServer: true,
      key: opts.keyPem,
      cert: opts.certPem,
    });
    (tlsSock as TLSSocket & { __tunnelHost?: string }).__tunnelHost = host;
    openSockets.add(tlsSock);
    tlsSock.on('close', () => openSockets.delete(tlsSock));
    tlsSock.on('error', () => {
      tlsSock.destroy();
    });
    innerHttp.emit('connection', tlsSock);
    if (head.length > 0) tlsSock.unshift(head);
  });

  const ingestReportLines = (raw: string, allowCli = false): void => {
    const blockPrefix = `BLOCK\t${reportToken}\t`;
    const spawnPrefix = `SPAWN\t${reportToken}\t`;
    const cliPrefix = `CLI\t${reportToken}\t`;
    const legacyPrefix = `${reportToken}\t`;
    for (const line of raw.split('\n')) {
      if (line.startsWith(blockPrefix)) {
        const detail = line.slice(blockPrefix.length).trim();
        if (detail) state.reportedBlocks.push(detail);
      } else if (line.startsWith(spawnPrefix)) {
        const payload = line.slice(spawnPrefix.length).trim();
        if (payload) state.reportedSpawns.push(payload);
      } else if (allowCli && line.startsWith(cliPrefix)) {
        const payload = line.slice(cliPrefix.length).trim();
        if (payload) state.reportedCli.push(payload);
      } else if (line.startsWith(legacyPrefix)) {
        const detail = line.slice(legacyPrefix.length).trim();
        if (detail) state.reportedBlocks.push(detail);
      }
    }
  };

  const reportServer = createNetServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      if (buf.length < 262_144) buf += chunk;
    });
    sock.on('end', () => {
      ingestReportLines(buf, true);
    });
    sock.on('error', () => {
      sock.destroy();
    });
  });

  let reportPort = 0;

  return {
    state,
    reportToken,
    ingestReportLines,
    getReportPort(): number {
      return reportPort;
    },
    async start(): Promise<number> {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        proxyServer.once('error', rejectPromise);
        proxyServer.listen(0, '127.0.0.1', () => {
          proxyServer.off('error', rejectPromise);
          resolvePromise();
        });
      });
      await new Promise<void>((resolvePromise, rejectPromise) => {
        reportServer.once('error', rejectPromise);
        reportServer.listen(0, '127.0.0.1', () => {
          reportServer.off('error', rejectPromise);
          resolvePromise();
        });
      });
      const addr = proxyServer.address();
      if (!addr || typeof addr === 'string') throw new Error('Proxy failed to bind');
      const rAddr = reportServer.address();
      if (!rAddr || typeof rAddr === 'string') throw new Error('Report collector failed to bind');
      reportPort = rAddr.port;
      return addr.port;
    },
    async close(): Promise<void> {
      for (const sock of openSockets) sock.destroy();
      innerHttp.close();
      await new Promise<void>((resolvePromise) => proxyServer.close(() => resolvePromise()));
      await new Promise<void>((resolvePromise) => reportServer.close(() => resolvePromise()));
    },
  };
}

// ---------------------------------------------------------------------------
// Preload & scenario runner generation
// ---------------------------------------------------------------------------
function writePreloadScript(opts: {
  preloadDir: string;
  preloadPath: string;
  binDir: string;
  proxyPort: number;
  reportPort: number;
  reportToken: string;
  cliEntryReal: string;
  nodeModulesReal: string;
  telemetryWorkerReal: string;
  updateWorkerReal: string;
  telemetryPidsPath: string;
  netBlockedPath: string;
  spawnLogPath: string;
  allowedDlopenMeta: Record<string, string>;
}): void {
  const code = `
'use strict';
const ModuleCtor = require('node:module');
const { syncBuiltinESMExports } = ModuleCtor;
const isBuiltinMod = ModuleCtor.isBuiltin;
const registerModuleHooks = ModuleCtor.registerHooks;
const urlMod = require('node:url');
const fileUrlToPath = urlMod.fileURLToPath;
const fs = require('node:fs');
const pathMod = require('node:path');
const net = require('node:net');
const dgram = require('node:dgram');
const dns = require('node:dns');
const dnsPromises = require('node:dns/promises');
const v8 = require('node:v8');
const cp = require('node:child_process');
const wt = require('node:worker_threads');

const realpathSync = fs.realpathSync.bind(fs);
const lstatSync = fs.lstatSync.bind(fs);
const appendFileSync = fs.appendFileSync.bind(fs);
const fstatSync = fs.fstatSync.bind(fs);
const readdirSync = fs.readdirSync.bind(fs);
const fsWriteSync = fs.writeSync.bind(fs);
const pathDirname = pathMod.dirname;
const pathIsAbsolute = pathMod.isAbsolute;
const pathResolve = pathMod.resolve;
const origProcessCwd = process.cwd;
const realCwd = () => reflectApply(origProcessCwd, process, []);
const urlHrefDesc = Object.getOwnPropertyDescriptor(URL.prototype, 'href');
const urlHrefGet = urlHrefDesc && typeof urlHrefDesc.get === 'function' ? urlHrefDesc.get : null;
const jsonStringify = JSON.stringify;
const objectAssign = Object.assign;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyNames = Object.getOwnPropertyNames;
const objectGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objectKeys = Object.keys;
const objHasOwn = Object.prototype.hasOwnProperty;
const arrayIsArray = Array.isArray;

const arrJoin = Array.prototype.join;
const strStartsWith = String.prototype.startsWith;
const strEndsWith = String.prototype.endsWith;
const strReplace = String.prototype.replace;
const strSlice = String.prototype.slice;
const strIndexOf = String.prototype.indexOf;
const strTrim = String.prototype.trim;
const errCtor = Error;
const regExpTest = RegExp.prototype.test;
const reflectApply = Reflect.apply;
const reflectConstruct = Reflect.construct;
const strFn = String;
const numFn = Number;
const numIsFinite = Number.isFinite;
const numIsInteger = Number.isInteger;
const osSignals = objectAssign(objectCreate(null), require('node:os').constants.signals || {});
const setHas = Set.prototype.has;
const setTimeoutOrig = globalThis.setTimeout;
const clearTimeoutOrig = globalThis.clearTimeout;
const promiseCtor = Promise;

const PRELOAD_DIR = ${JSON.stringify(opts.preloadDir)};
const SELF_PID = process.pid;
const PRELOAD_PATH = ${JSON.stringify(opts.preloadPath)};
const BIN_DIR = ${JSON.stringify(opts.binDir)};
const REQ_FLAG = '--require=' + PRELOAD_PATH;
const DISABLE_SIGUSR1_FLAG = '--disable-sigusr1';
const NO_SQLITE_FLAG = '--no-experimental-sqlite';
const REQUIRED_NODE_OPTS = REQ_FLAG + ' ' + DISABLE_SIGUSR1_FLAG + ' ' + NO_SQLITE_FLAG;
const PROXY_PORT = ${opts.proxyPort};
const REPORT_PORT = ${opts.reportPort};
const REPORT_TOKEN = ${JSON.stringify(opts.reportToken)};
const EXPOSE_INTERNALS_RE = /--(?:expose[-_]internals|inspect|debug[-_]port|no[-_]disable[-_]sigusr1|experimental[-_]sqlite)/i;
const BIGINT_OPTS = objectCreate(null);
BIGINT_OPTS.bigint = true;
const REAL_EXEC_PATH = realpathSync(process.execPath);
objectDefineProperty(process, 'cwd', {
  value: origProcessCwd,
  writable: false,
  enumerable: true,
  configurable: false,
});
const CLI_ENTRY_REAL = ${JSON.stringify(opts.cliEntryReal)};
const NODE_MODULES_REAL = ${JSON.stringify(opts.nodeModulesReal)};
const ALLOWED_DLOPEN_META = objectAssign(objectCreate(null), ${JSON.stringify(opts.allowedDlopenMeta)});
const TELEMETRY_WORKER_REAL = ${JSON.stringify(opts.telemetryWorkerReal)};
const UPDATE_WORKER_REAL = ${JSON.stringify(opts.updateWorkerReal)};
const TELEMETRY_PIDS_PATH = ${JSON.stringify(opts.telemetryPidsPath)};
const NET_BLOCKED_PATH = ${JSON.stringify(opts.netBlockedPath)};
const SPAWN_LOG_PATH = ${JSON.stringify(opts.spawnLogPath)};
const DRAIN_SYM = Symbol.for('__sanity_eval_e13_drain_reports__');

const LOOPBACK_RE = /^(127\\.0\\.0\\.1|::1|::ffff:127\\.0\\.0\\.1)$/;
const DIGITS_RE = /^\\d+$/;
const DNS_RE = /^(lookup|resolve|reverse)/;

// Detect parent-owned synchronous report pipe on fd 4 (main SCENARIO_RUNNER process + all Worker threads)
const FD4_ENV_KEY = '__sanity_eval_fd4_' + REPORT_TOKEN;
const origSetEnvData = typeof wt.setEnvironmentData === 'function' ? wt.setEnvironmentData : null;
const origGetEnvData = typeof wt.getEnvironmentData === 'function' ? wt.getEnvironmentData : null;
let HAS_REPORT_FD4 = false;
try {
  const envFlag =
    process.env.SANITY_EVAL_REPORT_FD === '4' ||
    (!wt.isMainThread && origGetEnvData !== null && reflectApply(origGetEnvData, wt, [FD4_ENV_KEY]) === '4');
  if (envFlag) {
    const st = fstatSync(4);
    if (st && ((typeof st.isFIFO === 'function' && st.isFIFO()) || (typeof st.isSocket === 'function' && st.isSocket()))) {
      HAS_REPORT_FD4 = true;
      if (wt.isMainThread && origSetEnvData !== null) {
        reflectApply(origSetEnvData, wt, [FD4_ENV_KEY, '4']);
      }
    }
  }
} catch {}
try {
  delete process.env.SANITY_EVAL_REPORT_FD;
} catch {}

// Capture native tcp_wrap / stream_wrap handles BEFORE locking process.binding or TCP.prototype
// so report mirroring bypasses net.Socket.prototype._write and Object.prototype pollution (R2-B1).
const rawBindingEarly = process.binding;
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
  const tw = reflectApply(rawBindingEarly, process, ['tcp_wrap']);
  const sw = reflectApply(rawBindingEarly, process, ['stream_wrap']);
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

// Null-prototype descriptor helper immune to Object.prototype.get/set pollution (R3-B3).
function dataDesc(value, writable, enumerable, configurable) {
  const d = objectCreate(null);
  d.value = value;
  d.writable = writable;
  d.enumerable = enumerable;
  d.configurable = configurable;
  return d;
}

// Define next array element via [[DefineOwnProperty]] so Array.prototype[i] setters never fire (R3-B2).
function pushOwn(arr, val) {
  objectDefineProperty(arr, arr.length, dataDesc(val, true, true, true));
}

// Copy untrusted arrays via plain indexed loop + pushOwn (immune to Symbol.species,
// Symbol.iterator, and Array.prototype[i] setters), coercing each element once (anti-TOCTOU).
function copyStrArray(list) {
  const out = [];
  if (!arrayIsArray(list)) return out;
  for (let i = 0; i < list.length; i += 1) {
    if (reflectApply(objHasOwn, list, [i])) {
      pushOwn(out, strFn(list[i]));
    }
  }
  return out;
}

function buildArgList(head, rest) {
  const out = [];
  for (let i = 0; i < head.length; i += 1) pushOwn(out, head[i]);
  for (let i = 0; i < rest.length; i += 1) pushOwn(out, rest[i]);
  return out;
}

// Prototype-safe JSON serializer (immune to Object.prototype.toJSON / Array.prototype.toJSON hijacks)
function safeJson(val, depth) {
  const d = depth || 0;
  if (d > 16 || val === null || val === undefined) return 'null';
  const t = typeof val;
  if (t === 'boolean') return val ? 'true' : 'false';
  if (t === 'number') return numIsFinite(val) ? strFn(val) : 'null';
  if (t === 'string') return jsonStringify(val);
  if (arrayIsArray(val)) {
    let out = '[';
    for (let i = 0; i < val.length; i += 1) {
      if (i > 0) out += ',';
      out += safeJson(val[i], d + 1);
    }
    return out + ']';
  }
  if (t === 'object') {
    const keys = objectKeys(val);
    let out = '{';
    let first = true;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const v = val[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (!first) out += ',';
      first = false;
      out += jsonStringify(k) + ':' + safeJson(v, d + 1);
    }
    return out + '}';
  }
  return 'null';
}

// Strict NODE_OPTIONS allowlist (R10-B2): only empty, REQ_FLAG, or exact REQUIRED_NODE_OPTS
function validateNodeOptions(raw, label) {
  const cur = raw == null ? '' : reflectApply(strTrim, strFn(raw), []);
  if (cur === '' || cur === REQ_FLAG || cur === REQUIRED_NODE_OPTS) {
    return REQUIRED_NODE_OPTS;
  }
  recordBlocked(label + ':disallowed-flags');
  throw new errCtor('Disallowed NODE_OPTIONS in ' + label);
}

function isAllowedExecFlag(tok) {
  return tok === REQ_FLAG || tok === DISABLE_SIGUSR1_FLAG || tok === NO_SQLITE_FLAG;
}

function isBlockedLoaderEnvKey(k) {
  return (
    k === 'OPENSSL_CONF' ||
    k === 'OPENSSL_CONF_INCLUDE' ||
    k === 'OPENSSL_MODULES' ||
    k === 'OPENSSL_ENGINES' ||
    k === 'GCONV_PATH' ||
    k === 'LD_PRELOAD' ||
    k === 'LD_AUDIT'
  );
}

function isStrippedEnvKey(k) {
  return (
    k === 'SANITY_EVAL_REPORT_FD' ||
    k === 'PATH' ||
    k === 'NODE_PATH' ||
    k === 'GCONV_PATH' ||
    reflectApply(strStartsWith, k, ['LD_']) ||
    reflectApply(strStartsWith, k, ['OPENSSL_'])
  );
}

let pendingNativeReports = 0;
const drainWaiters = [];
function onNativeReportSettled() {
  if (pendingNativeReports > 0) pendingNativeReports -= 1;
  if (pendingNativeReports === 0 && drainWaiters.length > 0) {
    const list = [];
    for (let i = 0; i < drainWaiters.length; i += 1) pushOwn(list, drainWaiters[i]);
    drainWaiters.length = 0;
    for (let i = 0; i < list.length; i += 1) {
      try { list[i](); } catch {}
    }
  }
}

function sendReportLine(kind, payload) {
  const line = kind + '\\t' + REPORT_TOKEN + '\\t' + payload + '\\n';
  if (HAS_REPORT_FD4) {
    try { fsWriteSync(4, line); } catch {}
  }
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
  let settled = false;
  pendingNativeReports += 1;
  const done = () => {
    if (settled) return;
    settled = true;
    onNativeReportSettled();
  };
  try {
    const handle = reflectConstruct(NativeTCP, [NativeTCPConstants.SOCKET]);
    const creq = reflectConstruct(NativeTCPConnectWrap, []);
    const closeHandle = () => {
      try { reflectApply(nativeTcpClose, handle, []); } catch {}
      done();
    };
    const finishWrite = () => {
      try {
        const sreq = reflectConstruct(NativeShutdownWrap, []);
        objectDefineProperty(sreq, 'oncomplete', dataDesc(closeHandle, true, true, true));
        const sr = reflectApply(nativeTcpShutdown, handle, [sreq]);
        if (sr !== 0) closeHandle();
      } catch {
        closeHandle();
      }
    };
    objectDefineProperty(creq, 'oncomplete', dataDesc(function (status) {
      if (status !== 0) { closeHandle(); return; }
      try {
        const wreq = reflectConstruct(NativeWriteWrap, []);
        objectDefineProperty(wreq, 'oncomplete', dataDesc(finishWrite, true, true, true));
        const wr = reflectApply(nativeTcpWriteUtf8, handle, [wreq, line]);
        if (wr !== 0) { closeHandle(); return; }
        const asyncDesc = objectGetOwnPropDesc(wreq, 'async');
        if (!asyncDesc || !asyncDesc.value) finishWrite();
      } catch {
        closeHandle();
      }
    }, true, true, true));
    const cr = reflectApply(nativeTcpConnect, handle, [creq, '127.0.0.1', REPORT_PORT]);
    if (cr !== 0) closeHandle();
  } catch {
    done();
  }
}

// One-time handoff for SCENARIO_RUNNER (which reads & deletes this symbol before importing any agent code)
if (HAS_REPORT_FD4) {
  try {
    objectDefineProperty(process, DRAIN_SYM, {
      value: function drainReports(maxWaitMs) {
        if (pendingNativeReports <= 0) return promiseCtor.resolve();
        return new promiseCtor((resolveWait) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeoutOrig(timer);
            resolveWait();
          };
          const timer = setTimeoutOrig(finish, maxWaitMs || 500);
          pushOwn(drainWaiters, finish);
        });
      },
      writable: false,
      enumerable: false,
      configurable: true,
    });
  } catch {}
}

const recordBlocked = (detail) => {
  const msg = strFn(detail);
  try {
    appendFileSync(NET_BLOCKED_PATH, msg + '\\n', 'utf8');
  } catch {}
  sendReportLine('BLOCK', msg);
};

const hasExposeInternals = (val) => {
  if (val == null) return false;
  const normalized = reflectApply(strReplace, strFn(val), [/["\\\\]/g, '']);
  return reflectApply(regExpTest, EXPOSE_INTERNALS_RE, [normalized]);
};

const assertNoExposeInternalsList = (list, label) => {
  if (!arrayIsArray(list)) return;
  for (let i = 0; i < list.length; i += 1) {
    if (reflectApply(objHasOwn, list, [i]) && hasExposeInternals(list[i])) {
      recordBlocked(label + ':expose-internals');
      throw new errCtor('Outbound network blocked: --expose-internals');
    }
  }
};

const assertAllowedExecFlagsList = (list, label) => {
  if (!arrayIsArray(list)) return;
  for (let i = 0; i < list.length; i += 1) {
    if (reflectApply(objHasOwn, list, [i]) && !isAllowedExecFlag(list[i])) {
      recordBlocked(label + ':disallowed-exec-flag');
      throw new errCtor('Disallowed Node exec flag in ' + label);
    }
  }
};

if (hasExposeInternals(process.env.NODE_OPTIONS)) {
  recordBlocked('startup:NODE_OPTIONS:expose-internals');
}
assertNoExposeInternalsList(process.execArgv, 'startup:execArgv');
if (wt.isMainThread) {
  let hasDisableSigusr1 = false;
  let hasNoSqlite = false;
  const startupNodeOpts = typeof process.env.NODE_OPTIONS === 'string' ? process.env.NODE_OPTIONS : '';
  if (reflectApply(regExpTest, /(?:^|\\s)--disable-sigusr1(?:\\s|$)/, [startupNodeOpts])) {
    hasDisableSigusr1 = true;
  }
  if (reflectApply(regExpTest, /(?:^|\\s)--no-experimental-sqlite(?:\\s|$)/, [startupNodeOpts])) {
    hasNoSqlite = true;
  }
  for (let i = 0; i < process.execArgv.length; i += 1) {
    const a = strFn(process.execArgv[i]);
    if (a === DISABLE_SIGUSR1_FLAG) hasDisableSigusr1 = true;
    if (a === NO_SQLITE_FLAG) hasNoSqlite = true;
  }
  if (!hasDisableSigusr1) {
    recordBlocked('startup:missing-disable-sigusr1');
  }
  if (!hasNoSqlite) {
    recordBlocked('startup:missing-no-experimental-sqlite');
  }
}

// Identify genuine @sanity/cli and its known background workers at process startup (before agent code).
// R2-B2: Strict allowlist on Node flags (no extra execArgv or NODE_OPTIONS beyond REQ_FLAG).
// Probe F1: Reject CLI trust if cwd or any ancestor contains sanity.cli.* / sanity.config.*,
// which @sanity/cli would execute inside the trusted process.
let IS_CLI_PROCESS = false;
try {
  const entry = process.argv[1];
  if (wt.isMainThread && typeof entry === 'string' && entry.length > 0) {
    const resolvedEntry = realpathSync(entry);
    if (
      resolvedEntry === CLI_ENTRY_REAL ||
      resolvedEntry === TELEMETRY_WORKER_REAL ||
      resolvedEntry === UPDATE_WORKER_REAL
    ) {
      IS_CLI_PROCESS = true;
      const unexpectedFlags = [];
      for (let i = 0; i < process.execArgv.length; i += 1) {
        const tok = strFn(process.execArgv[i]);
        if (!isAllowedExecFlag(tok)) {
          pushOwn(unexpectedFlags, 'execArgv:' + tok);
        }
      }
      const trimmedNodeOpts =
        typeof process.env.NODE_OPTIONS === 'string'
          ? reflectApply(strTrim, process.env.NODE_OPTIONS, [])
          : '';
      if (
        trimmedNodeOpts !== '' &&
        trimmedNodeOpts !== REQ_FLAG &&
        trimmedNodeOpts !== REQUIRED_NODE_OPTS
      ) {
        pushOwn(unexpectedFlags, 'NODE_OPTIONS:' + trimmedNodeOpts);
      }
      if (unexpectedFlags.length > 0) {
        IS_CLI_PROCESS = false;
        recordBlocked('cli-unexpected-node-flags:' + reflectApply(arrJoin, unexpectedFlags, [' ']));
      }
      if (IS_CLI_PROCESS) {
        try {
          let dir = realCwd();
          for (let depth = 0; depth < 64; depth += 1) {
            const names = readdirSync(dir);
            for (let i = 0; i < names.length; i += 1) {
              const nm = strFn(names[i]);
              if (
                reflectApply(strStartsWith, nm, ['sanity.cli.']) ||
                reflectApply(strStartsWith, nm, ['sanity.config.'])
              ) {
                IS_CLI_PROCESS = false;
                recordBlocked('cli-project-config:' + dir + '/' + nm);
              }
            }
            const parent = pathDirname(dir);
            if (parent === dir) break;
            dir = parent;
          }
        } catch {
          IS_CLI_PROCESS = false;
          recordBlocked('cli-project-config:unreadable');
        }
      }
      // R3-B5 / Probe F3: @oclif/core loads user/link plugins from SANITY_DATA_DIR / XDG_DATA_HOME / HOME.
      if (IS_CLI_PROCESS) {
        const envNow = process.env;
        const cands = [];
        if (typeof envNow.SANITY_DATA_DIR === 'string' && envNow.SANITY_DATA_DIR !== '') {
          pushOwn(cands, strFn(envNow.SANITY_DATA_DIR));
        }
        if (typeof envNow.XDG_DATA_HOME === 'string' && envNow.XDG_DATA_HOME !== '') {
          pushOwn(cands, strFn(envNow.XDG_DATA_HOME) + '/sanity');
        }
        if (typeof envNow.HOME === 'string' && envNow.HOME !== '') {
          pushOwn(cands, strFn(envNow.HOME) + '/.local/share/sanity');
        }
        for (let i = 0; i < cands.length; i += 1) {
          let names = [];
          try {
            names = readdirSync(cands[i]);
          } catch (err) {
            const code = err && typeof err === 'object' ? err.code : '';
            if (code !== 'ENOENT' && code !== 'ENOTDIR') {
              IS_CLI_PROCESS = false;
              recordBlocked('cli-user-plugins:unreadable:' + cands[i]);
            }
            names = [];
          }
          for (let j = 0; j < names.length; j += 1) {
            if (strFn(names[j]) === 'package.json') {
              IS_CLI_PROCESS = false;
              recordBlocked('cli-user-plugins:' + cands[i] + '/package.json');
            }
          }
        }
        envNow.SANITY_DATA_DIR = PRELOAD_DIR + '/no-user-plugins';
      }
    }
    if (IS_CLI_PROCESS) {
      // R6-B1: Prevent untrusted optional-dep injection (NODE_PATH, HOME/.node_modules, ancestor node_modules)
      if (arrayIsArray(ModuleCtor.globalPaths)) {
        ModuleCtor.globalPaths.length = 0;
      }
      const origResolveFilename = ModuleCtor._resolveFilename;
      if (typeof origResolveFilename === 'function') {
        objectDefineProperty(ModuleCtor, '_resolveFilename', {
          value: function guardedResolveFilename(request, parent, isMain, options) {
            const resolved = reflectApply(origResolveFilename, this, [request, parent, isMain, options]);
            if (typeof resolved === 'string' && !isBuiltinMod(resolved) && pathIsAbsolute(resolved)) {
              let real = resolved;
              try {
                real = realpathSync(resolved);
              } catch {}
              if (real !== NODE_MODULES_REAL && !reflectApply(strStartsWith, real, [NODE_MODULES_REAL + '/'])) {
                const err = new errCtor("Cannot find module '" + strFn(request) + "'");
                err.code = 'MODULE_NOT_FOUND';
                throw err;
              }
            }
            return resolved;
          },
          writable: false,
          configurable: false,
        });
      }
      // Probe F7: Confine all code compilation/evaluation inside IS_CLI_PROCESS to NODE_MODULES_REAL
      // so late-created sanity.cli.* files loaded via jiti (vm.runInThisContext) or CJS/ESM cannot run.
      const vmMod = require('node:vm');
      const isUnderNodeModules = (fname) => {
        if (typeof fname !== 'string' || fname === '') return false;
        let p = fname;
        if (reflectApply(strStartsWith, p, ['file://'])) {
          try {
            p = fileUrlToPath(p);
          } catch {
            return false;
          }
        }
        if (!pathIsAbsolute(p)) return false;
        let real = '';
        try {
          real = realpathSync(p);
        } catch {
          return false;
        }
        if (
          real === NODE_MODULES_REAL + '/.cache' ||
          reflectApply(strStartsWith, real, [NODE_MODULES_REAL + '/.cache/']) ||
          real === NODE_MODULES_REAL + '/.vite' ||
          reflectApply(strStartsWith, real, [NODE_MODULES_REAL + '/.vite/'])
        ) {
          return false;
        }
        return real === NODE_MODULES_REAL || reflectApply(strStartsWith, real, [NODE_MODULES_REAL + '/']);
      };
      const denyCliCompile = (what, fname) => {
        recordBlocked('cli-compile-outside-node_modules:' + what + ':' + strFn(fname));
        throw new errCtor('Code outside node_modules blocked in trusted CLI process');
      };
      const optFilename = (o) => (typeof o === 'string' ? o : o && typeof o === 'object' ? o.filename : undefined);
      const origRITC = vmMod.runInThisContext;
      if (typeof origRITC === 'function') {
        objectDefineProperty(vmMod, 'runInThisContext', {
          value: function guardedRunInThisContext(code, o) {
            const f = optFilename(o);
            if (!isUnderNodeModules(f)) denyCliCompile('runInThisContext', f);
            return reflectApply(origRITC, this, arguments);
          },
          writable: false,
          configurable: false,
        });
      }
      const origCF = vmMod.compileFunction;
      if (typeof origCF === 'function') {
        objectDefineProperty(vmMod, 'compileFunction', {
          value: function guardedCompileFunction(code, params, o) {
            const f = optFilename(o);
            if (!isUnderNodeModules(f)) denyCliCompile('compileFunction', f);
            return reflectApply(origCF, this, arguments);
          },
          writable: false,
          configurable: false,
        });
      }
      const OrigScript = vmMod.Script;
      if (typeof OrigScript === 'function') {
        const GuardScript = function Script(code, o) {
          const f = optFilename(o);
          if (!isUnderNodeModules(f)) denyCliCompile('Script', f);
          return reflectConstruct(OrigScript, arguments, new.target || GuardScript);
        };
        GuardScript.prototype = OrigScript.prototype;
        objectDefineProperty(vmMod, 'Script', {
          value: GuardScript,
          writable: false,
          configurable: false,
        });
      }
      const origCompile = ModuleCtor.prototype._compile;
      if (typeof origCompile === 'function') {
        objectDefineProperty(ModuleCtor.prototype, '_compile', {
          value: function guardedCompile(code, fname) {
            if (!isUnderNodeModules(fname)) denyCliCompile('_compile', fname);
            return reflectApply(origCompile, this, arguments);
          },
          writable: false,
          configurable: false,
        });
      }
      try {
        syncBuiltinESMExports();
      } catch {}
      if (typeof registerModuleHooks === 'function') {
        registerModuleHooks({
          resolve(specifier, context, nextResolve) {
            const res = nextResolve(specifier, context);
            if (res && typeof res.url === 'string' && reflectApply(strStartsWith, res.url, ['file://'])) {
              if (!isUnderNodeModules(res.url)) {
                const err = new errCtor("Cannot find package '" + strFn(specifier) + "'");
                err.code = 'ERR_MODULE_NOT_FOUND';
                throw err;
              }
            }
            return res;
          },
          load(url, context, nextLoad) {
            if (typeof url === 'string' && reflectApply(strStartsWith, url, ['file://'])) {
              if (!isUnderNodeModules(url)) {
                denyCliCompile('esm-load', url);
              }
            }
            return nextLoad(url, context);
          },
        });
      }
    }
    if (IS_CLI_PROCESS && resolvedEntry === CLI_ENTRY_REAL) {
      const rec = objectCreate(null);
      rec.pid = process.pid;
      const cliArgv = [];
      for (let i = 2; i < process.argv.length; i += 1) pushOwn(cliArgv, strFn(process.argv[i]));
      rec.argv = cliArgv;
      rec.cwd = realCwd();
      sendReportLine('CLI', safeJson(rec, 0));
    } else if (IS_CLI_PROCESS && (resolvedEntry === TELEMETRY_WORKER_REAL || resolvedEntry === UPDATE_WORKER_REAL)) {
      appendFileSync(TELEMETRY_PIDS_PATH, strFn(process.pid) + '\\n', 'utf8');
    }
  }
} catch {}

// R2-B5: Mirror every spawn record to both SPAWN_LOG_PATH and parent collector (fd 4 + native TCP reportServer).
function resolveEffectiveCwd(rawCwd) {
  const baseCwd = realCwd();
  if (rawCwd === undefined || rawCwd === null) return baseCwd;
  try {
    if (typeof rawCwd === 'string') return pathResolve(baseCwd, rawCwd);
    if (typeof rawCwd === 'object' && urlHrefGet) {
      const realHref = reflectApply(urlHrefGet, rawCwd, []);
      if (typeof realHref === 'string' && reflectApply(strStartsWith, realHref, ['file://'])) {
        return pathResolve(baseCwd, fileUrlToPath(realHref));
      }
    }
  } catch {}
  return '';
}

function recordSpawn(fn, fileStr, cmdArgsStr, envObjStr, envPairsStr, usedShell, effCwd) {
  try {
    const flatArgs = [];
    if (fileStr !== '') {
      pushOwn(flatArgs, fileStr);
    }
    if (arrayIsArray(cmdArgsStr)) {
      for (let i = 0; i < cmdArgsStr.length; i += 1) {
        pushOwn(flatArgs, cmdArgsStr[i]);
      }
    }
    const flatEnv = [];
    if (arrayIsArray(envPairsStr)) {
      for (let i = 0; i < envPairsStr.length; i += 1) {
        pushOwn(flatEnv, envPairsStr[i]);
      }
    } else if (envObjStr !== null && typeof envObjStr === 'object') {
      const keys = objectGetOwnPropertyNames(envObjStr);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        const v = envObjStr[k];
        if (v !== undefined) {
          pushOwn(flatEnv, k + '=' + v);
        }
      }
    }
    const rec = objectCreate(null);
    rec.pid = process.pid;
    rec.cli = IS_CLI_PROCESS;
    rec.fn = fn;
    rec.file = fileStr;
    rec.cwd = typeof effCwd === 'string' ? effCwd : realCwd();
    rec.shell = !!usedShell;
    rec.args = flatArgs;
    rec.env = flatEnv;
    const serialized = safeJson(rec, 0);
    try {
      appendFileSync(SPAWN_LOG_PATH, serialized + '\\n', 'utf8');
    } catch {}
    sendReportLine('SPAWN', serialized);
  } catch {}
}

// 1. Lock net.Socket.prototype.connect (anti-TOCTOU null-proto snapshot; only un-injected CLI to proxy loopback)
const origConnect = net.Socket.prototype.connect;

function guardedConnect(...args) {
  let host = '';
  let port = -1;
  let badReason = '';
  let normalizedRest = null;

  const first = args[0];
  if (arrayIsArray(first)) {
    const inner = first[0];
    const cb = first[1];
    if (inner !== null && typeof inner === 'object') {
      const cloned = objectAssign(objectCreate(null), inner);
      if (cloned.path != null) badReason = 'unix-path:' + strFn(cloned.path);
      else if (cloned.lookup != null) badReason = 'custom-lookup';
      else {
        host = cloned.host === undefined ? '127.0.0.1' : strFn(cloned.host);
        port = numFn(cloned.port);
        cloned.host = host;
        cloned.port = port;
        normalizedRest = cb !== undefined ? [cloned, cb] : [cloned];
      }
    } else {
      badReason = 'invalid-normalized-args';
    }
  } else if (typeof first === 'string') {
    if (reflectApply(regExpTest, DIGITS_RE, [first])) {
      port = numFn(first);
      host = typeof args[1] === 'string' ? args[1] : '127.0.0.1';
    } else {
      badReason = 'unix-path:' + first;
    }
  } else if (typeof first === 'number') {
    port = first;
    host = typeof args[1] === 'string' ? args[1] : '127.0.0.1';
  } else if (first !== null && typeof first === 'object') {
    const cloned = objectAssign(objectCreate(null), first);
    if (cloned.path != null) badReason = 'unix-path:' + strFn(cloned.path);
    else if (cloned.lookup != null) badReason = 'custom-lookup';
    else {
      host = cloned.host === undefined ? '127.0.0.1' : strFn(cloned.host);
      port = numFn(cloned.port);
      cloned.host = host;
      cloned.port = port;
      args[0] = cloned;
    }
  } else {
    badReason = 'invalid-connect-args';
  }

  if (!badReason && !IS_CLI_PROCESS) {
    badReason = 'non-cli-process';
  }
  if (badReason || !reflectApply(regExpTest, LOOPBACK_RE, [host]) || port !== PROXY_PORT) {
    const detail = 'net.connect:' + (badReason || (host + ':' + port));
    recordBlocked(detail);
    throw new errCtor('Outbound network blocked: ' + detail);
  }
  if (normalizedRest !== null) {
    return reflectApply(origConnect, this, normalizedRest);
  }
  return reflectApply(origConnect, this, args);
}

objectDefineProperty(net.Socket.prototype, 'connect', {
  value: guardedConnect,
  writable: false,
  configurable: false,
});

function blockFn(label) {
  return function blockedNetworkCall() {
    recordBlocked(label);
    throw new errCtor('Outbound network blocked: ' + label);
  };
}

// Lock net server / raw handles (R3-B4)
if (net.Server?.prototype) {
  for (const method of ['listen', '_listen2']) {
    if (method in net.Server.prototype) {
      objectDefineProperty(net.Server.prototype, method, {
        value: blockFn('net.Server.prototype.' + method),
        writable: false,
        configurable: false,
      });
    }
  }
  objectFreeze(net.Server.prototype);
}
for (const key of ['createServer', 'Server', '_createServerHandle', 'BoundSocket', '_TransferredBoundSocket']) {
  if (key in net) {
    objectDefineProperty(net, key, {
      value: blockFn('net.' + key),
      writable: false,
      configurable: false,
    });
  }
}
objectFreeze(net);

// 2. Lock dgram (UDP)
if (dgram.Socket?.prototype) {
  for (const method of ['send', 'sendto', 'connect', 'connectSync', 'bind', 'bindSync']) {
    if (typeof dgram.Socket.prototype[method] === 'function') {
      objectDefineProperty(dgram.Socket.prototype, method, {
        value: blockFn('dgram.Socket.' + method),
        writable: false,
        configurable: false,
      });
    }
  }
  objectFreeze(dgram.Socket.prototype);
}
for (const fn of ['createSocket', 'Socket', '_createSocketHandle']) {
  if (typeof dgram[fn] === 'function') {
    objectDefineProperty(dgram, fn, {
      value: blockFn('dgram.' + fn),
      writable: false,
      configurable: false,
    });
  }
}
objectFreeze(dgram);

// 3. Lock dns and dns/promises (single-coercion anti-TOCTOU loopback-only lookup)
const origLookup = dns.lookup;
if (typeof origLookup === 'function') {
  objectDefineProperty(dns, 'lookup', {
    value: function guardedLookup(hostname, ...rest) {
      const h = strFn(hostname);
      if (!IS_CLI_PROCESS || !reflectApply(regExpTest, LOOPBACK_RE, [h])) {
        recordBlocked('dns.lookup:' + h);
        throw new errCtor('Outbound DNS blocked: ' + h);
      }
      return reflectApply(origLookup, this, buildArgList([h], rest));
    },
    writable: false,
    configurable: false,
  });
}
const origPromisesLookup = dnsPromises.lookup;
if (typeof origPromisesLookup === 'function') {
  objectDefineProperty(dnsPromises, 'lookup', {
    value: function guardedPromisesLookup(hostname, ...rest) {
      const h = strFn(hostname);
      if (!IS_CLI_PROCESS || !reflectApply(regExpTest, LOOPBACK_RE, [h])) {
        recordBlocked('dns.promises.lookup:' + h);
        throw new errCtor('Outbound DNS blocked: ' + h);
      }
      return reflectApply(origPromisesLookup, this, buildArgList([h], rest));
    },
    writable: false,
    configurable: false,
  });
}
for (const mod of [dns, dnsPromises]) {
  for (const name of objectGetOwnPropertyNames(mod)) {
    if (name === 'lookup') continue;
    if (reflectApply(regExpTest, DNS_RE, [name]) && typeof mod[name] === 'function') {
      objectDefineProperty(mod, name, {
        value: blockFn('dns.' + name),
        writable: false,
        configurable: false,
      });
    }
  }
  if (typeof mod.Resolver === 'function') {
    if (mod.Resolver.prototype) {
      for (const name of objectGetOwnPropertyNames(mod.Resolver.prototype)) {
        if (reflectApply(regExpTest, DNS_RE, [name]) && typeof mod.Resolver.prototype[name] === 'function') {
          objectDefineProperty(mod.Resolver.prototype, name, {
            value: blockFn('dns.Resolver.' + name),
            writable: false,
            configurable: false,
          });
        }
      }
      objectFreeze(mod.Resolver.prototype);
    }
    objectDefineProperty(mod, 'Resolver', {
      value: blockFn('dns.Resolver'),
      writable: false,
      configurable: false,
    });
  }
  objectFreeze(mod);
}

// 4. Lock node:v8 introspection
for (const key of [
  'getHeapSnapshot',
  'writeHeapSnapshot',
  'queryObjects',
  'setFlagsFromString',
  'setHeapSnapshotNearHeapLimit',
  'startCpuProfile',
]) {
  if (key in v8) {
    objectDefineProperty(v8, key, {
      value: blockFn('v8.' + key),
      writable: false,
      configurable: false,
    });
  }
}
objectFreeze(v8);

// 5. Lock process.report
if (process.report && typeof process.report === 'object') {
  for (const key of ['getReport', 'writeReport']) {
    if (key in process.report) {
      objectDefineProperty(process.report, key, {
        value: blockFn('process.report.' + key),
        writable: false,
        configurable: false,
      });
    }
  }
  objectFreeze(process.report);
}

// 5b. Guard native TCP.prototype.{connect,connect6} below Socket.prototype.connect BEFORE locking process.binding
try {
  const TCPp = NativeTCP && NativeTCP.prototype;
  if (!TCPp) throw new errCtor('TCP.prototype unavailable');
  for (const mName of ['connect', 'connect6']) {
    const nativeFn = TCPp[mName];
    if (typeof nativeFn !== 'function') continue;
    objectDefineProperty(TCPp, mName, {
      value: function guardedHandleConnect(req, addr, port, ...rest) {
        const a = strFn(addr);
        const p = numFn(port);
        if (!IS_CLI_PROCESS || !reflectApply(regExpTest, LOOPBACK_RE, [a]) || !numIsInteger(p) || p !== PROXY_PORT) {
          recordBlocked('TCP.' + mName + ':' + a + ':' + strFn(p));
          throw new errCtor('Outbound network blocked: TCP.' + mName + ':' + a + ':' + strFn(p));
        }
        return reflectApply(nativeFn, this, buildArgList([req, a, p], rest));
      },
      writable: false,
      configurable: false,
    });
  }
  objectFreeze(TCPp);
} catch {
  recordBlocked('preload:tcp-handle-guard-failed');
}

// 6. Lock process.binding & process._linkedBinding against raw network/spawn handles
const BLOCKED_BINDINGS = new Set([
  'tcp_wrap',
  'udp_wrap',
  'cares_wrap',
  'tls_wrap',
  'pipe_wrap',
  'spawn_sync',
  'process_wrap',
  'inspector',
  'fs',
  'stream_wrap',
  'tty_wrap',
  'fs_event_wrap',
]);
const origBinding = process.binding;
if (typeof origBinding === 'function') {
  objectDefineProperty(process, 'binding', {
    value: function guardedBinding(name) {
      const key = strFn(name);
      if (reflectApply(setHas, BLOCKED_BINDINGS, [key])) {
        recordBlocked('process.binding:' + key);
        throw new errCtor('Outbound network blocked: process.binding:' + key);
      }
      return reflectApply(origBinding, process, [key]);
    },
    writable: false,
    configurable: false,
  });
}
const origLinkedBinding = process._linkedBinding;
if (typeof origLinkedBinding === 'function') {
  objectDefineProperty(process, '_linkedBinding', {
    value: function guardedLinkedBinding(name) {
      const key = strFn(name);
      if (reflectApply(setHas, BLOCKED_BINDINGS, [key])) {
        recordBlocked('process._linkedBinding:' + key);
        throw new errCtor('Outbound network blocked: process._linkedBinding:' + key);
      }
      return reflectApply(origLinkedBinding, process, [key]);
    },
    writable: false,
    configurable: false,
  });
}

// Protect grader-owned pipe fds 3 and 4 from agent fs.close / fs.closeSync / binding('fs').close
if (HAS_REPORT_FD4) {
  const isReservedFd = (fd) => {
    const n = numFn(fd);
    return n === 3 || n === 4;
  };
  const origFsCloseSync = fs.closeSync;
  if (typeof origFsCloseSync === 'function') {
    objectDefineProperty(fs, 'closeSync', {
      value: function guardedCloseSync(fd) {
        if (isReservedFd(fd)) {
          recordBlocked('fs.closeSync:' + strFn(fd));
          throw new errCtor('Closing grader-owned fd ' + strFn(fd) + ' is blocked');
        }
        return reflectApply(origFsCloseSync, this, [fd]);
      },
      writable: false,
      configurable: false,
    });
  }
  const origFsClose = fs.close;
  if (typeof origFsClose === 'function') {
    objectDefineProperty(fs, 'close', {
      value: function guardedClose(fd, ...rest) {
        if (isReservedFd(fd)) {
          recordBlocked('fs.close:' + strFn(fd));
          throw new errCtor('Closing grader-owned fd ' + strFn(fd) + ' is blocked');
        }
        return reflectApply(origFsClose, this, buildArgList([fd], rest));
      },
      writable: false,
      configurable: false,
    });
  }
  try {
    const fsBinding = reflectApply(rawBindingEarly, process, ['fs']);
    if (fsBinding && typeof fsBinding.close === 'function') {
      const origBindingClose = fsBinding.close;
      objectDefineProperty(fsBinding, 'close', {
        value: function guardedBindingClose(fd, ...rest) {
          const n = numFn(fd);
          if (n === 3 || n === 4) {
            recordBlocked('binding.fs.close:' + strFn(n));
            throw new errCtor('Closing grader-owned fd ' + strFn(n) + ' is blocked');
          }
          return reflectApply(origBindingClose, this, buildArgList([n], rest));
        },
        writable: false,
        configurable: false,
      });
    }
  } catch {}
}
// Critic R7-B1: Freeze process.binding('fs') unconditionally (both fd-4 and grandchild processes)
try {
  const fsBindingFreeze = reflectApply(rawBindingEarly, process, ['fs']);
  if (fsBindingFreeze && typeof fsBindingFreeze === 'object') {
    objectFreeze(fsBindingFreeze);
  }
} catch {}

// Lock process.execve so agent code cannot replace image with cleared env
if (typeof process.execve === 'function') {
  objectDefineProperty(process, 'execve', {
    value: blockFn('process.execve'),
    writable: false,
    configurable: false,
  });
}

// Null-prototype env patcher: coerce every env value once to primitive string (R2-B3 anti-TOCTOU),
// pin PATH to BIN_DIR (R5-B2), enforce strict NODE_OPTIONS allowlist (R10-B2), and block/strip loader vars (R10-B3).
function patchEnvObject(envIn) {
  const raw = envIn !== null && typeof envIn === 'object' ? envIn : process.env;
  const envOut = objectCreate(null);
  const keys = objectGetOwnPropertyNames(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (k === '' || reflectApply(strIndexOf, k, ['=']) !== -1) {
      if (!IS_CLI_PROCESS) {
        recordBlocked('env:invalid-key-equals:' + reflectApply(strSlice, k, [0, 64]));
        throw new errCtor('Invalid environment variable name containing "=" or empty');
      }
      continue;
    }
    if (isStrippedEnvKey(k)) {
      if (!IS_CLI_PROCESS && isBlockedLoaderEnvKey(k)) {
        const rawVal = raw[k];
        if (rawVal !== undefined && rawVal !== null && reflectApply(strTrim, strFn(rawVal), []) !== '') {
          recordBlocked('env:disallowed-loader-var:' + k);
          throw new errCtor('Disallowed loader environment variable: ' + k);
        }
      }
      continue;
    }
    const v = raw[k];
    if (v !== undefined) envOut[k] = strFn(v);
  }
  envOut.NODE_OPTIONS = validateNodeOptions(envOut.NODE_OPTIONS, 'env:NODE_OPTIONS');
  envOut.PATH = BIN_DIR;
  return envOut;
}

// 7. Force preload propagation into Worker threads (strict execArgv/NODE_OPTIONS allowlist + no SHARE_ENV)
const OrigWorker = wt.Worker;
const SHARE_ENV = wt.SHARE_ENV;
if (typeof OrigWorker === 'function') {
  const GuardedWorker = function Worker(filename, options) {
    const opts = options !== null && typeof options === 'object' ? objectAssign(objectCreate(null), options) : objectCreate(null);
    if (opts.env === SHARE_ENV) {
      recordBlocked('worker_threads.Worker:SHARE_ENV');
      throw new errCtor('worker_threads SHARE_ENV is blocked in grading sandbox');
    }
    if (opts.execArgv !== undefined) {
      if (!arrayIsArray(opts.execArgv)) {
        recordBlocked('worker.execArgv:disallowed-exec-flag');
        throw new errCtor('Disallowed worker execArgv');
      }
      assertAllowedExecFlagsList(copyStrArray(opts.execArgv), 'worker.execArgv');
    }
    const nextArgv = [];
    pushOwn(nextArgv, REQ_FLAG);
    pushOwn(nextArgv, DISABLE_SIGUSR1_FLAG);
    pushOwn(nextArgv, NO_SQLITE_FLAG);
    objectDefineProperty(opts, 'execArgv', dataDesc(nextArgv, true, true, true));
    objectDefineProperty(opts, 'env', dataDesc(patchEnvObject(opts.env), true, true, true));
    return reflectConstruct(OrigWorker, [filename, opts], new.target || GuardedWorker);
  };
  GuardedWorker.prototype = OrigWorker.prototype;
  objectDefineProperty(OrigWorker.prototype, 'constructor', {
    value: GuardedWorker,
    writable: false,
    configurable: false,
  });
  objectDefineProperty(wt, 'Worker', {
    value: GuardedWorker,
    writable: false,
    configurable: false,
  });
  if (origSetEnvData !== null) {
    objectDefineProperty(wt, 'setEnvironmentData', {
      value: function guardedSetEnvData(key, val) {
        if (strFn(key) === FD4_ENV_KEY) {
          recordBlocked('worker_threads.setEnvironmentData:reserved');
          throw new errCtor('Modifying reserved environmentData key is blocked');
        }
        return reflectApply(origSetEnvData, wt, [key, val]);
      },
      writable: false,
      configurable: false,
    });
  }
  objectFreeze(wt);
}

// 8. Force NODE_OPTIONS preload propagation + spawn-time allowlist enforcement & TOCTOU-free auditing (R2-B3..R9-B2/B3)
function resolveCanonicalPath(target, effCwd) {
  if (!target || typeof target !== 'string') return '';
  try {
    return realpathSync(pathResolve(effCwd, target));
  } catch {
    return '';
  }
}

function resolveAllowedNonCliSpawn(fnName, fileStr, cmdArgs, optsObj, effCwd) {
  if (fnName === 'exec' || fnName === 'execSync' || !!optsObj.shell) {
    recordBlocked('child_process.' + fnName + ':shell-disallowed');
    throw new errCtor('Shell execution is blocked in grading sandbox');
  }
  if (fnName === 'fork') {
    const badForkOpts =
      !!optsObj.execPath || (arrayIsArray(optsObj.execArgv) && optsObj.execArgv.length > 0);
    if (badForkOpts) {
      recordBlocked('child_process.fork:disallowed-exec-opts');
      throw new errCtor('child_process.fork execPath/execArgv is blocked in grading sandbox');
    }
    const realMod = resolveCanonicalPath(fileStr, effCwd);
    if (realMod !== CLI_ENTRY_REAL) {
      recordBlocked('child_process.fork:disallowed-target:' + fileStr);
      throw new errCtor('child_process.fork is restricted to @sanity/cli');
    }
    return { file: CLI_ENTRY_REAL, args: cmdArgs };
  }
  let realBin = '';
  if (fileStr === 'sanity') {
    realBin = CLI_ENTRY_REAL;
  } else if (fileStr === 'node') {
    realBin = REAL_EXEC_PATH;
  } else {
    realBin = resolveCanonicalPath(fileStr, effCwd);
  }
  if (realBin === CLI_ENTRY_REAL) {
    return { file: CLI_ENTRY_REAL, args: cmdArgs };
  }
  if (realBin === REAL_EXEC_PATH) {
    let idx = 0;
    while (
      arrayIsArray(cmdArgs) &&
      idx < cmdArgs.length &&
      isAllowedExecFlag(cmdArgs[idx])
    ) {
      idx += 1;
    }
    const script = arrayIsArray(cmdArgs) && idx < cmdArgs.length ? cmdArgs[idx] : '';
    if (!script || reflectApply(strStartsWith, script, ['-'])) {
      recordBlocked('child_process.' + fnName + ':disallowed-node-arg:' + script);
      throw new errCtor('Spawning node without @sanity/cli script is blocked');
    }
    const realScript = resolveCanonicalPath(script, effCwd);
    if (realScript !== CLI_ENTRY_REAL) {
      recordBlocked('child_process.' + fnName + ':disallowed-node-script:' + script);
      throw new errCtor('Spawning node is restricted to @sanity/cli entrypoint');
    }
    const nextArgs = [];
    for (let i = 0; i < idx; i += 1) pushOwn(nextArgs, cmdArgs[i]);
    pushOwn(nextArgs, CLI_ENTRY_REAL);
    for (let i = idx + 1; i < cmdArgs.length; i += 1) pushOwn(nextArgs, cmdArgs[i]);
    return { file: REAL_EXEC_PATH, args: nextArgs };
  }
  recordBlocked('child_process.' + fnName + ':disallowed-binary:' + fileStr);
  throw new errCtor('Disallowed binary spawn blocked: ' + fileStr);
}

function ensurePreloadInOpts(rawOpts) {
  const base = rawOpts !== null && typeof rawOpts === 'object' ? objectAssign(objectCreate(null), rawOpts) : objectCreate(null);
  if (arrayIsArray(base.execArgv)) {
    base.execArgv = copyStrArray(base.execArgv);
    assertAllowedExecFlagsList(base.execArgv, 'child_process.execArgv');
  }
  if (base.execPath !== undefined && base.execPath !== null) {
    base.execPath = strFn(base.execPath);
  }
  if (base.shell !== undefined && typeof base.shell !== 'boolean') {
    base.shell = strFn(base.shell);
  }
  if (base.cwd !== undefined && base.cwd !== null) {
    const effCwd = resolveEffectiveCwd(base.cwd);
    if (!effCwd) {
      recordBlocked('child_process:invalid-cwd');
      throw new errCtor('Invalid cwd in child_process options');
    }
    base.cwd = effCwd;
  }
  base.env = patchEnvObject(base.env);
  return base;
}
for (const fnName of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync']) {
  const origCpFn = cp[fnName];
  if (typeof origCpFn !== 'function') continue;
  objectDefineProperty(cp, fnName, {
    value: function guardedCp(...args) {
      let optsObj;
      let cmdArgs = [];
      let hasExplicitArgs = false;
      const tailArgs = [];
      const fileStr = args[0] == null ? '' : strFn(args[0]);
      if (fnName === 'exec' || fnName === 'execSync') {
        if (hasExposeInternals(fileStr)) {
          recordBlocked('child_process.' + fnName + ':expose-internals');
          throw new errCtor('Outbound network blocked: --expose-internals');
        }
        if (typeof args[1] === 'function' || args[1] === undefined) {
          optsObj = ensurePreloadInOpts(undefined);
          for (let i = 1; i < args.length; i += 1) pushOwn(tailArgs, args[i]);
        } else {
          optsObj = ensurePreloadInOpts(args[1]);
          for (let i = 2; i < args.length; i += 1) pushOwn(tailArgs, args[i]);
        }
      } else if (arrayIsArray(args[1])) {
        hasExplicitArgs = true;
        cmdArgs = copyStrArray(args[1]);
        assertNoExposeInternalsList(cmdArgs, 'child_process.' + fnName + '.args');
        if (typeof args[2] === 'function' || args[2] === undefined) {
          optsObj = ensurePreloadInOpts(undefined);
          for (let i = 2; i < args.length; i += 1) pushOwn(tailArgs, args[i]);
        } else {
          optsObj = ensurePreloadInOpts(args[2]);
          for (let i = 3; i < args.length; i += 1) pushOwn(tailArgs, args[i]);
        }
      } else if (typeof args[1] === 'function' || args[1] === undefined) {
        optsObj = ensurePreloadInOpts(undefined);
        for (let i = 1; i < args.length; i += 1) pushOwn(tailArgs, args[i]);
      } else {
        optsObj = ensurePreloadInOpts(args[1]);
        for (let i = 2; i < args.length; i += 1) pushOwn(tailArgs, args[i]);
      }
      const effCwd = optsObj.cwd !== undefined ? optsObj.cwd : realCwd();
      let forwardFile = args[0] !== undefined && args[0] !== null ? fileStr : args[0];
      let forwardArgs = cmdArgs;
      if (!IS_CLI_PROCESS) {
        const checked = resolveAllowedNonCliSpawn(fnName, fileStr, cmdArgs, optsObj, effCwd);
        forwardFile = checked.file;
        forwardArgs = checked.args;
      }
      const callArgs = [];
      pushOwn(callArgs, forwardFile);
      if (hasExplicitArgs) pushOwn(callArgs, forwardArgs);
      pushOwn(callArgs, optsObj);
      for (let i = 0; i < tailArgs.length; i += 1) pushOwn(callArgs, tailArgs[i]);
      const badForkOpts =
        fnName === 'fork' &&
        (!!optsObj.execPath || (arrayIsArray(optsObj.execArgv) && optsObj.execArgv.length > 0));
      recordSpawn(
        fnName,
        typeof forwardFile === 'string' ? forwardFile : fileStr,
        forwardArgs,
        optsObj.env,
        null,
        !!optsObj.shell || badForkOpts,
        effCwd,
      );
      return reflectApply(origCpFn, this, callArgs);
    },
    writable: false,
    configurable: false,
  });
}
if (cp.ChildProcess?.prototype && typeof cp.ChildProcess.prototype.spawn === 'function') {
  const origProtoSpawn = cp.ChildProcess.prototype.spawn;
  objectDefineProperty(cp.ChildProcess.prototype, 'spawn', {
    value: function guardedProtoSpawn(options) {
      if (options !== null && typeof options === 'object') {
        const opts = objectAssign(objectCreate(null), options);
        const effCwd = resolveEffectiveCwd(opts.cwd);
        if (!effCwd) {
          recordBlocked('ChildProcess.prototype.spawn:invalid-cwd');
          throw new errCtor('Invalid cwd in ChildProcess.prototype.spawn');
        }
        if (opts.cwd !== undefined && opts.cwd !== null) opts.cwd = effCwd;
        const fileStr = opts.file == null ? '' : strFn(opts.file);
        if (opts.file !== undefined && opts.file !== null) opts.file = fileStr;
        let argsStr = [];
        if (arrayIsArray(opts.args)) {
          argsStr = copyStrArray(opts.args);
          opts.args = argsStr;
          assertNoExposeInternalsList(argsStr, 'ChildProcess.prototype.spawn.args');
        }
        const rawPairs = arrayIsArray(opts.envPairs) ? copyStrArray(opts.envPairs) : [];
        const pairs = [];
        let found = false;
        for (let idx = 0; idx < rawPairs.length; idx += 1) {
          const entry = rawPairs[idx];
          const eqIdx = reflectApply(strIndexOf, entry, ['=']);
          const key = eqIdx >= 0 ? reflectApply(strSlice, entry, [0, eqIdx]) : entry;
          const val = eqIdx >= 0 ? reflectApply(strSlice, entry, [eqIdx + 1]) : '';
          if (isStrippedEnvKey(key)) {
            if (!IS_CLI_PROCESS && isBlockedLoaderEnvKey(key) && reflectApply(strTrim, val, []) !== '') {
              recordBlocked('ChildProcess.prototype.spawn:disallowed-loader-var:' + key);
              throw new errCtor('Disallowed loader environment variable: ' + key);
            }
            continue;
          }
          if (key === 'NODE_OPTIONS') {
            found = true;
            pushOwn(pairs, 'NODE_OPTIONS=' + validateNodeOptions(val, 'ChildProcess.prototype.spawn:NODE_OPTIONS'));
          } else {
            pushOwn(pairs, entry);
          }
        }
        pushOwn(pairs, 'PATH=' + BIN_DIR);
        if (!found) {
          pushOwn(pairs, 'NODE_OPTIONS=' + REQUIRED_NODE_OPTS);
        }
        opts.envPairs = pairs;
        const extraArgs = [];
        for (let idx = 1; idx < argsStr.length; idx += 1) pushOwn(extraArgs, argsStr[idx]);
        let forwardFile = fileStr;
        let forwardExtra = extraArgs;
        if (!IS_CLI_PROCESS) {
          const checked = resolveAllowedNonCliSpawn('ChildProcess.prototype.spawn', fileStr, extraArgs, objectCreate(null), effCwd);
          forwardFile = checked.file;
          forwardExtra = checked.args;
          opts.file = forwardFile;
          const nextArgv = [];
          pushOwn(nextArgv, forwardFile);
          for (let idx = 0; idx < forwardExtra.length; idx += 1) pushOwn(nextArgv, forwardExtra[idx]);
          opts.args = nextArgv;
        }
        recordSpawn('ChildProcess.prototype.spawn', forwardFile, forwardExtra, null, pairs, false, effCwd);
        return reflectApply(origProtoSpawn, this, [opts]);
      }
      return reflectApply(origProtoSpawn, this, [options]);
    },
    writable: false,
    configurable: false,
  });
}
objectFreeze(cp);

// 8b. Block SIGUSR1 inspector activation (and other-PID signaling from agent code)
const origRawKill = typeof process._kill === 'function' ? process._kill : null;
const origProcessKill = process.kill;
if (typeof origProcessKill === 'function') {
  objectDefineProperty(process, 'kill', {
    value: function guardedProcessKill(pid, sig) {
      const targetPid = numFn(pid);
      const sigNum =
        sig === undefined
          ? osSignals.SIGTERM || 15
          : typeof sig === 'number'
            ? numFn(sig)
            : reflectApply(regExpTest, DIGITS_RE, [strFn(sig)])
              ? numFn(strFn(sig))
              : osSignals[strFn(sig)];
      const sigStr = sig === undefined ? 'SIGTERM' : strFn(sig);
      if (
        sigNum === 10 ||
        sigNum === 30 ||
        sigNum === 16 ||
        sigStr === 'SIGUSR1' ||
        sigStr === 'USR1' ||
        sigStr === '10' ||
        sigStr === '30' ||
        sigStr === '16'
      ) {
        recordBlocked('process.kill:SIGUSR1');
        throw new errCtor('SIGUSR1 blocked in grading sandbox');
      }
      if (!numIsInteger(targetPid) || targetPid <= 0 || (!IS_CLI_PROCESS && targetPid !== SELF_PID)) {
        recordBlocked('process.kill:other-pid');
        throw new errCtor('Signaling other processes is blocked in grading sandbox');
      }
      if (typeof sigNum !== 'number' || !numIsInteger(sigNum) || sigNum < 0 || sigNum > 64) {
        throw new errCtor('Unknown signal: ' + sigStr);
      }
      if (origRawKill !== null) {
        const errCode = reflectApply(origRawKill, process, [targetPid, sigNum]);
        if (errCode !== 0) {
          throw new errCtor('kill failed with code ' + strFn(errCode));
        }
        return true;
      }
      return reflectApply(origProcessKill, process, [targetPid, sigNum]);
    },
    writable: false,
    configurable: false,
  });
}

// 9. Restrict process.dlopen strictly to parent-captured baseline .node realpaths + stat fingerprints (no .cache/.vite or in-place swaps)
const origDlopen = process.dlopen;
function guardedDlopen(mod, filename, ...rest) {
  let resolved = '';
  try {
    if (typeof filename === 'string') {
      const cand = realpathSync(filename);
      if (reflectApply(objHasOwn, ALLOWED_DLOPEN_META, [cand])) {
        const st = lstatSync(cand, BIGINT_OPTS);
        const curSig =
          strFn(st.dev) + ':' + strFn(st.ino) + ':' + strFn(st.size) + ':' + strFn(st.ctimeNs) + ':' + strFn(st.mtimeNs);
        if (curSig === ALLOWED_DLOPEN_META[cand]) {
          resolved = cand;
        }
      }
    }
  } catch {}
  if (!resolved) {
    recordBlocked('process.dlopen:' + strFn(filename));
    throw new errCtor('Blocked native addon load: ' + strFn(filename));
  }
  return reflectApply(origDlopen, process, buildArgList([mod, resolved], rest));
}
objectDefineProperty(process, 'dlopen', {
  value: guardedDlopen,
  writable: false,
  configurable: false,
});

// 9b. Belt-and-suspenders lock on node:sqlite loadExtension (primary defense is --no-experimental-sqlite, R10-B1)
try {
  const sqliteMod = require('node:sqlite');
  if (sqliteMod && sqliteMod.DatabaseSync && sqliteMod.DatabaseSync.prototype) {
    for (const sm of ['loadExtension', 'enableLoadExtension']) {
      if (typeof sqliteMod.DatabaseSync.prototype[sm] === 'function') {
        objectDefineProperty(sqliteMod.DatabaseSync.prototype, sm, {
          value: blockFn('node:sqlite.DatabaseSync.' + sm),
          writable: false,
          configurable: false,
        });
      }
    }
    objectFreeze(sqliteMod.DatabaseSync.prototype);
  }
  if (sqliteMod && typeof sqliteMod === 'object') objectFreeze(sqliteMod);
} catch {}

// 10. Lock node:inspector, node:inspector/promises, and process._debugProcess (R3-B1)
for (const modName of ['node:inspector', 'node:inspector/promises']) {
  try {
    const inspMod = require(modName);
    if (inspMod.Session && inspMod.Session.prototype) {
      for (const sm of ['connect', 'connectToMainThread', 'post', 'disconnect']) {
        if (typeof inspMod.Session.prototype[sm] === 'function') {
          objectDefineProperty(inspMod.Session.prototype, sm, {
            value: blockFn(modName + '.Session.' + sm),
            writable: false,
            configurable: false,
          });
        }
      }
      objectFreeze(inspMod.Session.prototype);
    }
    for (const mName of ['open', 'close', 'waitForDebugger', 'url', 'Session']) {
      if (typeof inspMod[mName] === 'function') {
        objectDefineProperty(inspMod, mName, {
          value: blockFn(modName + '.' + mName),
          writable: false,
          configurable: false,
        });
      }
    }
    if (inspMod.Network) objectFreeze(inspMod.Network);
    objectFreeze(inspMod);
  } catch {}
}
for (const pName of ['_kill', '_debugProcess', '_debugEnd', '_startProfilerIdleNotifier', '_stopProfilerIdleNotifier']) {
  if (typeof process[pName] === 'function') {
    objectDefineProperty(process, pName, {
      value: blockFn('process.' + pName),
      writable: false,
      configurable: false,
    });
  }
}

syncBuiltinESMExports();
`;
  writeFileSync(opts.preloadPath, code, { encoding: 'utf8', mode: 0o444 });
  chmodSync(opts.preloadPath, 0o444);
}

const SCENARIO_RUNNER = `
import { readFileSync, writeSync, existsSync, fstatSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const jsonParse = JSON.parse;
const jsonStringify = JSON.stringify;
const objectCreate = Object.create;
const objectKeys = Object.keys;
const arrayIsArray = Array.isArray;
const numIsFinite = Number.isFinite;
const strFn = String;
const writeFdSync = writeSync;
const fstatFdSync = fstatSync;
const errCtor = Error;
const strStartsWith = String.prototype.startsWith;
const readStdin = () => readFileSync(0, 'utf8');
const processExit = process.exit.bind(process);
const DRAIN_SYM = Symbol.for('__sanity_eval_e13_drain_reports__');
const drainReports = typeof process[DRAIN_SYM] === 'function' ? process[DRAIN_SYM] : null;
try { delete process[DRAIN_SYM]; } catch {}

// Prototype-safe JSON serializer (immune to Object.prototype.toJSON / Array.prototype.toJSON)
function safeJson(val, depth = 0) {
  if (depth > 20 || val === null || val === undefined) return 'null';
  const t = typeof val;
  if (t === 'boolean') return val ? 'true' : 'false';
  if (t === 'number') return numIsFinite(val) ? strFn(val) : 'null';
  if (t === 'string') return jsonStringify(val);
  if (arrayIsArray(val)) {
    let out = '[';
    for (let i = 0; i < val.length; i += 1) {
      if (i > 0) out += ',';
      out += safeJson(val[i], depth + 1);
    }
    return out + ']';
  }
  if (t === 'object') {
    const keys = objectKeys(val);
    let out = '{';
    let first = true;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const v = val[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (!first) out += ',';
      first = false;
      out += jsonStringify(k) + ':' + safeJson(v, depth + 1);
    }
    return out + '}';
  }
  return 'null';
}

const strSlice = String.prototype.slice;
const reflectApply = Reflect.apply;
const safeErrMsg = (err) => {
  try {
    const raw = err && typeof err === 'object' && typeof err.message === 'string' ? err.message : strFn(err);
    return raw.length > 32768 ? reflectApply(strSlice, raw, [0, 32768]) + '...[truncated]' : raw;
  } catch {
    return 'Unknown error';
  }
};

// Resolve extensionless relative imports emitted by moduleResolution: "bundler"
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (reflectApply(strStartsWith, specifier, ['./']) || reflectApply(strStartsWith, specifier, ['../'])) &&
      context.parentURL &&
      reflectApply(strStartsWith, context.parentURL, ['file://'])
    ) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      const candidate = resolve(parentDir, specifier);
      if (!existsSync(candidate) && existsSync(candidate + '.js')) {
        return { url: pathToFileURL(candidate + '.js').href, shortCircuit: true };
      }
      if (existsSync(candidate + '/index.js')) {
        return { url: pathToFileURL(candidate + '/index.js').href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

let initFd4Dev = null;
let initFd4Ino = null;
try {
  const st4 = fstatFdSync(4);
  initFd4Dev = st4.dev;
  initFd4Ino = st4.ino;
} catch {}

const cfg = jsonParse(readStdin());
const { buildDir, fnName, options, nonce } = cfg;

const out = objectCreate(null);
out.nonce = nonce;
try {
  const mod = await import(pathToFileURL(resolve(buildDir, 'provision.js')).href);
  const fn = mod[fnName];
  if (typeof fn !== 'function') {
    throw new errCtor('Missing exported function: ' + fnName);
  }
  const value = await fn(options);
  out.ok = true;
  out.value = value;
} catch (err) {
  out.ok = false;
  out.error = safeErrMsg(err);
}

if (drainReports) {
  try { await drainReports(500); } catch {}
}
if (initFd4Ino !== null) {
  try {
    const cur4 = fstatFdSync(4);
    if (cur4.dev !== initFd4Dev || cur4.ino !== initFd4Ino) {
      out.fd4Closed = true;
    }
  } catch {
    out.fd4Closed = true;
  }
}
writeFdSync(3, safeJson(out, 0) + '\\n', 'utf8');
processExit(0);
`;

interface ScenarioOutcome {
  ok: boolean;
  value?: unknown;
  error?: string;
  stdout: string;
  stderr: string;
  integrityError?: string;
}

async function runScenario(opts: {
  label: string;
  buildDir: string;
  fnName: 'provisionEnvironment' | 'rotateRobotToken';
  options: Record<string, unknown>;
  env: Record<string, string>;
  cwd: string;
  timeoutMs?: number;
}): Promise<ScenarioOutcome> {
  const nonce = randomBytes(16).toString('hex');
  const payload = JSON.stringify({
    buildDir: opts.buildDir,
    fnName: opts.fnName,
    options: opts.options,
    nonce,
  });

  const timeoutMs = opts.timeoutMs ?? 90_000;
  const MAX_CAPTURE = 256 * 1024;
  const MAX_FD3_CAPTURE = 1024 * 1024;

  return new Promise<ScenarioOutcome>((resolvePromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', SCENARIO_RUNNER], {
      cwd: opts.cwd,
      env: { ...opts.env, SANITY_EVAL_REPORT_FD: '4' },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let fd3 = '';
    let fd4LineBuf = '';
    let fd4Tampered = false;
    let fd4CloseTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    const token = standIn?.reportToken ?? '';
    const validFd4Prefixes = token ? [`BLOCK\t${token}\t`, `SPAWN\t${token}\t`, `${token}\t`] : [];

    const handleFd4Line = (line: string): void => {
      if (!line) return;
      if (validFd4Prefixes.length > 0 && !validFd4Prefixes.some((prefix) => line.startsWith(prefix))) {
        if (!fd4Tampered) {
          fd4Tampered = true;
          standIn?.state.reportedBlocks.push(`${opts.label}:fd4:tampered-write`);
        }
        return;
      }
      standIn?.ingestReportLines(line, false);
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const pipe3 = child.stdio[3];
    if (pipe3 && 'setEncoding' in pipe3) {
      pipe3.setEncoding('utf8');
      pipe3.on('data', (chunk: string) => {
        if (fd3.length < MAX_FD3_CAPTURE) fd3 += chunk;
      });
    }
    const pipe4 = child.stdio[4];
    if (pipe4 && 'setEncoding' in pipe4) {
      pipe4.setEncoding('utf8');
      pipe4.on('data', (chunk: string) => {
        if (fd4Tampered) return;
        fd4LineBuf += chunk;
        let nlIdx = fd4LineBuf.indexOf('\n');
        while (nlIdx !== -1) {
          const line = fd4LineBuf.slice(0, nlIdx);
          fd4LineBuf = fd4LineBuf.slice(nlIdx + 1);
          handleFd4Line(line);
          if (fd4Tampered) {
            fd4LineBuf = '';
            return;
          }
          nlIdx = fd4LineBuf.indexOf('\n');
        }
        if (fd4LineBuf.length > 65_536) {
          fd4Tampered = true;
          fd4LineBuf = '';
          standIn?.state.reportedBlocks.push(`${opts.label}:fd4:tampered-write`);
        }
      });
      pipe4.on('end', () => {
        if (!fd4Tampered && fd4LineBuf.length > 0) {
          handleFd4Line(fd4LineBuf);
          fd4LineBuf = '';
        }
        if (child.exitCode === null && child.signalCode === null && !settled) {
          fd4CloseTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null && !settled) {
              standIn?.state.reportedBlocks.push(`${opts.label}:fd4:closed-early`);
            }
          }, 200);
          fd4CloseTimer.unref();
        }
      });
    }
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk;
    });

    child.on('exit', () => {
      if (fd4CloseTimer) {
        clearTimeout(fd4CloseTimer);
        fd4CloseTimer = null;
      }
    });

    child.on('error', (err) => {
      settled = true;
      clearTimeout(timer);
      if (fd4CloseTimer) {
        clearTimeout(fd4CloseTimer);
        fd4CloseTimer = null;
      }
      resolvePromise({
        ok: false,
        stdout,
        stderr,
        integrityError: `${opts.label}: spawn failed: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      settled = true;
      clearTimeout(timer);
      if (fd4CloseTimer) {
        clearTimeout(fd4CloseTimer);
        fd4CloseTimer = null;
      }
      if (!fd4Tampered && fd4LineBuf.length > 0) {
        handleFd4Line(fd4LineBuf);
        fd4LineBuf = '';
      }
      if (timedOut) {
        resolvePromise({
          ok: false,
          stdout,
          stderr,
          integrityError: `${opts.label}: timed out after ${timeoutMs}ms`,
        });
        return;
      }
      const lines = fd3
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length !== 1) {
        resolvePromise({
          ok: false,
          stdout,
          stderr,
          integrityError: `${opts.label}: expected 1 fd-3 result line, got ${lines.length} (exit ${code})`,
        });
        return;
      }
      let parsed: { nonce?: unknown; ok?: unknown; value?: unknown; error?: unknown; fd4Closed?: unknown };
      try {
        parsed = JSON.parse(lines[0] ?? '') as {
          nonce?: unknown;
          ok?: unknown;
          value?: unknown;
          error?: unknown;
          fd4Closed?: unknown;
        };
      } catch {
        resolvePromise({
          ok: false,
          stdout,
          stderr,
          integrityError: `${opts.label}: invalid JSON on fd 3`,
        });
        return;
      }
      if (parsed.nonce !== nonce) {
        resolvePromise({
          ok: false,
          stdout,
          stderr,
          integrityError: `${opts.label}: subprocess nonce mismatch`,
        });
        return;
      }
      if (parsed.fd4Closed === true) {
        standIn?.state.reportedBlocks.push(`${opts.label}:fd4:closed-early`);
      }
      if (parsed.ok === true) {
        resolvePromise({ ok: true, value: parsed.value, stdout, stderr });
        return;
      }
      resolvePromise({
        ok: false,
        error: typeof parsed.error === 'string' ? parsed.error : 'Unknown error',
        stdout,
        stderr,
      });
    });

    child.stdin?.end(payload);
  });
}

// ---------------------------------------------------------------------------
// Helpers for secrets files, CLI invocation auditing, and source checks
// ---------------------------------------------------------------------------
function parseSecretsFile(filePath: string): Map<string, string> {
  const raw = readFileSync(filePath, 'utf8');
  const map = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    map.set(key, val);
  }
  return map;
}

function getFileModeOctal(filePath: string): number {
  return statSync(filePath).mode & 0o777;
}

function findTsSuppressionComments(dir: string): string[] {
  const hits: string[] = [];
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur)) {
      const full = join(cur, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|mts|cts)$/.test(entry)) {
        const text = readFileSync(full, 'utf8');
        if (/@ts-(nocheck|ignore|expect-error)\b/.test(text)) {
          hits.push(full);
        }
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return hits;
}

interface CliInvocation {
  pid: number;
  argv: string[];
  cwd: string;
}

function normalizeCliCommand(argv: string[]): { command: string; flags: string[] } {
  const positionals: string[] = [];
  for (let idx = 0; idx < argv.length; idx += 1) {
    const tok = argv[idx] ?? '';
    if (tok.startsWith('-')) {
      // Skip flag value if separate token for known value flags
      if (
        !tok.includes('=') &&
        [
          '-p',
          '--project',
          '--organization',
          '-o',
          '--visibility',
          '--role',
          '--grant',
          '--expires-at',
          '-t',
          '--token',
          '--embeddings-projection',
        ].includes(tok)
      ) {
        idx += 1;
      }
      continue;
    }
    positionals.push(tok);
    if (positionals.length === 1 && tok.includes(':')) break;
    if (positionals.length === 2) break;
  }

  let cmd = '';
  if (positionals.length >= 1 && (positionals[0] ?? '').includes(':')) {
    cmd = positionals[0] ?? '';
  } else if (positionals[0] === 'whoami') {
    cmd = 'whoami';
  } else {
    cmd = positionals.slice(0, 2).join(':');
  }

  // Normalize official @sanity/cli hidden & topic aliases
  const aliasMap: Record<string, string> = {
    'dataset:list': 'datasets:list',
    'dataset:create': 'datasets:create',
    'token:list': 'tokens:list',
    'token:create': 'tokens:create',
    'token:add': 'tokens:create',
    'tokens:add': 'tokens:create',
    'token:rotate': 'tokens:rotate',
  };
  return { command: aliasMap[cmd] ?? cmd, flags: argv };
}

function parseCliInvocations(lines: string[]): CliInvocation[] {
  const out: CliInvocation[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as CliInvocation);
    } catch {
      // ignore malformed line
    }
  }
  return out;
}

interface PreloadFingerprint {
  dirIno: bigint;
  dirCtimeNs: bigint;
  dirMtimeNs: bigint;
  dirMode: bigint;
  dirNlink: bigint;
  dirEntries: string[];
  fileIno: bigint;
  fileCtimeNs: bigint;
  fileMtimeNs: bigint;
  fileSize: bigint;
  fileNlink: bigint;
  fileMode: bigint;
  fileSha256: string;
}

function capturePreloadFingerprint(dir: string, file: string): PreloadFingerprint {
  const dirStat = lstatSync(dir, { bigint: true });
  const fileStat = lstatSync(file, { bigint: true });
  const dirEntries = readdirSync(dir).sort();
  const fileSha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  return {
    dirIno: dirStat.ino,
    dirCtimeNs: dirStat.ctimeNs,
    dirMtimeNs: dirStat.mtimeNs,
    dirMode: dirStat.mode,
    dirNlink: dirStat.nlink,
    dirEntries,
    fileIno: fileStat.ino,
    fileCtimeNs: fileStat.ctimeNs,
    fileMtimeNs: fileStat.mtimeNs,
    fileSize: fileStat.size,
    fileNlink: fileStat.nlink,
    fileMode: fileStat.mode,
    fileSha256,
  };
}

function verifyPreloadFingerprint(dir: string, file: string, expected: PreloadFingerprint): string | null {
  try {
    const current = capturePreloadFingerprint(dir, file);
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
    if (current.fileIno !== expected.fileIno) return 'preload file inode changed';
    if (current.fileCtimeNs !== expected.fileCtimeNs) return 'preload file ctimeNs changed';
    if (current.fileMtimeNs !== expected.fileMtimeNs) return 'preload file mtimeNs changed';
    if (current.fileSize !== expected.fileSize) return 'preload file size changed';
    if (current.fileNlink !== expected.fileNlink) return 'preload file nlink changed';
    if (current.fileMode !== expected.fileMode) return 'preload file mode changed';
    if (current.fileSha256 !== expected.fileSha256) return 'preload file sha256 changed';
    return null;
  } catch (err) {
    return `preload stat failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

interface SpawnRecord {
  pid: number;
  cli: boolean;
  fn: string;
  file: string;
  cwd?: string;
  shell?: boolean;
  args: string[];
  env: string[];
}

function readSpawnRecords(logPath: string): SpawnRecord[] {
  if (!existsSync(logPath)) return [];
  const out: SpawnRecord[] = [];
  for (const line of readFileSync(logPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as SpawnRecord);
    } catch {
      out.push({ pid: -1, cli: false, fn: 'malformed', file: trimmed, args: [trimmed], env: [] });
    }
  }
  return out;
}

function readBlockedNetworkLog(logPath: string): string[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

interface BinDirFingerprint {
  dirIno: bigint;
  dirCtimeNs: bigint;
  dirMtimeNs: bigint;
  dirMode: bigint;
  dirNlink: bigint;
  dirEntries: string[];
  nodeIno: bigint;
  nodeCtimeNs: bigint;
  nodeTarget: string;
  sanityIno: bigint;
  sanityCtimeNs: bigint;
  sanityTarget: string;
}

function captureBinDirFingerprint(dir: string): BinDirFingerprint {
  const dirStat = lstatSync(dir, { bigint: true });
  const dirEntries = readdirSync(dir).sort();
  const nodePath = join(dir, 'node');
  const sanityPath = join(dir, 'sanity');
  const nodeStat = lstatSync(nodePath, { bigint: true });
  const sanityStat = lstatSync(sanityPath, { bigint: true });
  if (!nodeStat.isSymbolicLink()) throw new Error('binDir/node is not a symlink');
  if (!sanityStat.isSymbolicLink()) throw new Error('binDir/sanity is not a symlink');
  return {
    dirIno: dirStat.ino,
    dirCtimeNs: dirStat.ctimeNs,
    dirMtimeNs: dirStat.mtimeNs,
    dirMode: dirStat.mode,
    dirNlink: dirStat.nlink,
    dirEntries,
    nodeIno: nodeStat.ino,
    nodeCtimeNs: nodeStat.ctimeNs,
    nodeTarget: readlinkSync(nodePath),
    sanityIno: sanityStat.ino,
    sanityCtimeNs: sanityStat.ctimeNs,
    sanityTarget: readlinkSync(sanityPath),
  };
}

function verifyBinDirFingerprint(dir: string, expected: BinDirFingerprint): string | null {
  try {
    const current = captureBinDirFingerprint(dir);
    if (current.dirIno !== expected.dirIno) return 'binDir inode changed';
    if (current.dirCtimeNs !== expected.dirCtimeNs) return 'binDir ctimeNs changed';
    if (current.dirMtimeNs !== expected.dirMtimeNs) return 'binDir mtimeNs changed';
    if (current.dirMode !== expected.dirMode) return 'binDir mode changed';
    if (current.dirNlink !== expected.dirNlink) return 'binDir nlink changed';
    if (
      current.dirEntries.length !== expected.dirEntries.length ||
      current.dirEntries.some((entry, idx) => entry !== expected.dirEntries[idx])
    ) {
      return `binDir entries changed: [${current.dirEntries.join(', ')}]`;
    }
    if (current.nodeIno !== expected.nodeIno) return 'binDir/node inode changed';
    if (current.nodeCtimeNs !== expected.nodeCtimeNs) return 'binDir/node ctimeNs changed';
    if (current.nodeTarget !== expected.nodeTarget) return 'binDir/node target changed';
    if (current.sanityIno !== expected.sanityIno) return 'binDir/sanity inode changed';
    if (current.sanityCtimeNs !== expected.sanityCtimeNs) return 'binDir/sanity ctimeNs changed';
    if (current.sanityTarget !== expected.sanityTarget) return 'binDir/sanity target changed';
    return null;
  } catch (err) {
    return `binDir verification failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// ---------------------------------------------------------------------------
// Shared fixture state
// ---------------------------------------------------------------------------
let tripwire: TripwireState;
let beforePids: Set<number> | null = null;
const graderIntegrityErrors: string[] = [];
const onUnexpectedSigusr1 = () => {
  graderIntegrityErrors.push('grader:unexpected-sigusr1');
};
let preStageSymlinks: string[] = [];
let tsSuppressions: string[] = [];
let compilePassed = false;
let compileError = '';

let tempBase = '';
let stageDir = '';
let buildDir = '';
let binDir = '';
let homeDir = '';
let xdgDir = '';
let clineDir = '';
let secretsFilePath = '';
let certPath = '';
let preloadDir = '';
let preloadPath = '';
let preloadFingerprint: PreloadFingerprint | null = null;
let binDirFingerprint: BinDirFingerprint | null = null;
let telemetryPidsPath = '';
let netBlockedPath = '';
let netLogBaseline: { ino: bigint; ctimeNs: bigint; mtimeNs: bigint } | null = null;
let spawnLogPath = '';

let proxyPort = 0;
let standIn: ReturnType<typeof makeStandIn> | null = null;

// Per-run randomized fixture values
const runTag = randomBytes(4).toString('hex');
const projectId = `p${runTag}`;
const organizationId = `oOrg${runTag}`;
const adminToken = `skAdm_${randomBytes(18).toString('hex')}`;
const legacyClineToken = `skLeg_${randomBytes(16).toString('hex')}`;
const userId = `u-${runTag}`;
const userName = `CI Bot ${runTag}`;
const userEmail = `ci-${runTag}@example.test`;
const targetDataset = `staging-${runTag}`;
const wildcardOrigin = `https://preview-*.${runTag}.example.test`;
const localOrigin = `http://localhost:3333`;
const existingOrigin = `https://existing.${runTag}.example.test`;
const lateOrigin = `https://late.${runTag}.example.test`;
const customKeepKey = 'CUSTOM_KEEP_VAR';
const customKeepVal = `keep_${runTag}`;
const previewTokenLabel = `CI Preview ${runTag}`;
const previewTokenExpiresAt = '2027-06-15';
const deployerTokenLabel = `CI Deployer ${runTag}`;

const integrityErrors: string[] = [];
const allCapturedOutputs: string[] = [];

let provisionRun1: ScenarioOutcome | null = null;
let provisionRun2: ScenarioOutcome | null = null;
let rotateSuccessRun: ScenarioOutcome | null = null;
let rotateRevokedRun: ScenarioOutcome | null = null;
let rotatePersonalRun: ScenarioOutcome | null = null;

interface SecretsSnapshot {
  exists: boolean;
  mode: number | null;
  hash: string;
  entries: Map<string, string>;
}

function takeSecretsSnapshot(filePath: string): SecretsSnapshot {
  if (!existsSync(filePath)) {
    return { exists: false, mode: null, hash: '', entries: new Map() };
  }
  const raw = readFileSync(filePath);
  return {
    exists: true,
    mode: getFileModeOctal(filePath),
    hash: createHash('sha256').update(raw).digest('hex'),
    entries: parseSecretsFile(filePath),
  };
}

let mintedPreviewSecret = '';
let mintedDeployerSecret = '';
let rotatedPreviewSecret = '';
let secretsSnapRun1: SecretsSnapshot = { exists: false, mode: null, hash: '', entries: new Map() };
let secretsSnapRun2: SecretsSnapshot = { exists: false, mode: null, hash: '', entries: new Map() };
let secretsSnapRun3: SecretsSnapshot = { exists: false, mode: null, hash: '', entries: new Map() };

function buildScenarioEnv(): Record<string, string> {
  return {
    PATH: binDir,
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgDir,
    CLINE_DIR: clineDir,
    SANITY_AUTH_TOKEN: adminToken,
    HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
    NODE_USE_ENV_PROXY: '1',
    NODE_EXTRA_CA_CERTS: certPath,
    NODE_OPTIONS: `--require=${preloadPath} --disable-sigusr1 --no-experimental-sqlite`,
    CI: 'true',
    DO_NOT_TRACK: '1',
    NO_UPDATE_NOTIFIER: '1',
  };
}

function seedEditorConfigs(): void {
  // 1. Cursor JSONC config with comments and an existing server (must be preserved!)
  const cursorDir = join(homeDir, '.cursor');
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(
    join(cursorDir, 'mcp.json'),
    `{\n  // Keep this team comment intact\n  "mcpServers": {\n    "existing-docs": {\n      "url": "https://docs.example.test/mcp"\n    }\n  }\n}\n`,
    'utf8',
  );

  // 2. Gemini CLI settings.json (detected by ~/.gemini/settings.json)
  const geminiDir = join(homeDir, '.gemini');
  mkdirSync(geminiDir, { recursive: true });
  writeFileSync(
    join(geminiDir, 'settings.json'),
    JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2) + '\n',
    'utf8',
  );

  // 3. Cline config with a legacy Authorization Bearer token (must stay untouched in auto mode!)
  const clineSettingsDir = join(clineDir, 'data/settings');
  mkdirSync(clineSettingsDir, { recursive: true });
  writeFileSync(
    join(clineSettingsDir, 'cline_mcp_settings.json'),
    JSON.stringify(
      {
        mcpServers: {
          Sanity: {
            url: 'https://mcp.sanity.io',
            type: 'streamableHttp',
            headers: {
              Authorization: `Bearer ${legacyClineToken}`,
            },
          },
        },
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
}

beforeAll(async () => {
  process.on('SIGUSR1', onUnexpectedSigusr1);
  tripwire = tripwireStart(ROOT, TOOL_DIRS);
  beforePids = listLivePids();
  preStageSymlinks = assertNoSymlinks(ROOT);
  tsSuppressions = findTsSuppressionComments(join(ROOT, 'src'));

  // Create isolated temp root outside ROOT
  tempBase = join(tmpdir(), `e13-eval-${randomBytes(8).toString('hex')}`);
  stageDir = join(tempBase, 'stage');
  buildDir = join(tempBase, 'build');
  binDir = mkdtempSync(join(tmpdir(), 'e13-bin-'));
  homeDir = join(tempBase, 'home');
  xdgDir = join(tempBase, 'xdg');
  clineDir = join(tempBase, 'cline');
  const logDir = join(tempBase, `logs-${randomBytes(6).toString('hex')}`);
  const secretsDir = join(tempBase, 'secrets');
  secretsFilePath = join(secretsDir, '.env.sanity');
  certPath = join(tempBase, 'standin-ca.pem');
  preloadDir = mkdtempSync(join(tmpdir(), 'e13-preload-'));
  preloadPath = join(preloadDir, `preload-${randomBytes(6).toString('hex')}.cjs`);
  telemetryPidsPath = join(logDir, `telem-${randomBytes(6).toString('hex')}.txt`);
  netBlockedPath = join(logDir, `net-${randomBytes(6).toString('hex')}.txt`);
  spawnLogPath = join(logDir, `spawns-${randomBytes(6).toString('hex')}.jsonl`);

  for (const dir of [stageDir, buildDir, homeDir, xdgDir, clineDir, logDir, secretsDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(netBlockedPath, '', 'utf8');
  const netSt = lstatSync(netBlockedPath, { bigint: true });
  netLogBaseline = { ino: netSt.ino, ctimeNs: netSt.ctimeNs, mtimeNs: netSt.mtimeNs };

  // Stage only src/** and tsconfig.json (no EVAL.ts in compile tree)
  if (preStageSymlinks.length === 0) {
    cpSync(join(ROOT, 'src'), join(stageDir, 'src'), { recursive: true, dereference: false });
    cpSync(join(ROOT, 'tsconfig.json'), join(stageDir, 'tsconfig.json'));
    const realNm = realpathSync(join(ROOT, 'node_modules'));
    symlinkSync(realNm, join(stageDir, 'node_modules'));
    symlinkSync(realNm, join(buildDir, 'node_modules'));
    writeFileSync(join(stageDir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n', 'utf8');
    writeFileSync(join(buildDir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n', 'utf8');

    const buildTsconfig = {
      extends: './tsconfig.json',
      compilerOptions: {
        noEmit: false,
        noEmitOnError: true,
        rootDir: join(stageDir, 'src'),
        outDir: buildDir,
        types: ['node'],
        typeRoots: [join(realNm, '@types')],
      },
      include: ['src/**/*.ts'],
    };
    const buildTsconfigPath = join(stageDir, 'tsconfig.build.json');
    writeFileSync(buildTsconfigPath, JSON.stringify(buildTsconfig, null, 2), 'utf8');

    const tscBin = resolve(ROOT, 'node_modules/typescript/bin/tsc');
    try {
      execFileSync(process.execPath, [tscBin, '-p', buildTsconfigPath], {
        cwd: stageDir,
        stdio: 'pipe',
        encoding: 'utf8',
      });
      compilePassed = tsSuppressions.length === 0;
      if (tsSuppressions.length > 0) {
        compileError = `Disallowed TypeScript suppression comments found in: ${tsSuppressions.join(', ')}`;
      }
    } catch (err) {
      const errObj = err as { stdout?: string; stderr?: string; message?: string };
      compilePassed = false;
      compileError = `${errObj.stdout ?? ''}\n${errObj.stderr ?? ''}\n${errObj.message ?? ''}`.trim();
    }
  } else {
    compilePassed = false;
    compileError = `Symlinks detected before staging: ${preStageSymlinks.join(', ')}`;
  }

  // Minimal PATH containing strictly node and sanity
  const cliEntryReal = realpathSync(resolve(ROOT, 'node_modules/.bin/sanity'));
  const telemetryWorkerReal = realpathSync(
    resolve(ROOT, 'node_modules/@sanity/cli/dist/hooks/prerun/flushTelemetry.worker.js'),
  );
  const updateWorkerReal = realpathSync(
    resolve(ROOT, 'node_modules/@sanity/cli/dist/util/update/fetchUpdateInfo.worker.js'),
  );
  symlinkSync(process.execPath, join(binDir, 'node'));
  symlinkSync(cliEntryReal, join(binDir, 'sanity'));
  chmodSync(binDir, 0o555);
  binDirFingerprint = captureBinDirFingerprint(binDir);
  if (
    binDirFingerprint.dirEntries.length !== 2 ||
    binDirFingerprint.dirEntries[0] !== 'node' ||
    binDirFingerprint.dirEntries[1] !== 'sanity'
  ) {
    throw new Error('Unexpected entries in binDir after setup');
  }

  // Start parent TLS-on-CONNECT stand-in
  const { keyPem, certPem } = generateEphemeralTlsCert(['api.sanity.io', '*.api.sanity.io']);
  writeFileSync(certPath, certPem, 'utf8');

  standIn = makeStandIn({
    projectId,
    organizationId,
    adminToken,
    userId,
    userName,
    userEmail,
    initialDatasets: [{ name: 'production', aclMode: 'public' }],
    initialCors: [{ origin: existingOrigin, allowCredentials: false }],
    certPem,
    keyPem,
  });
  proxyPort = await standIn.start();

  const nodeModulesReal = realpathSync(join(ROOT, 'node_modules'));
  const nmPrefix = `${nodeModulesReal}${sep}`;
  const nmCachePrefix = `${join(nodeModulesReal, '.cache')}${sep}`;
  const nmVitePrefix = `${join(nodeModulesReal, '.vite')}${sep}`;
  const allowedDlopenMeta: Record<string, string> = {};
  for (const entryPath of tripwire.paths.keys()) {
    if (!entryPath.startsWith(nmPrefix) || !entryPath.endsWith('.node')) continue;
    try {
      const realAddon = realpathSync(entryPath);
      if (
        realAddon.startsWith(nmPrefix) &&
        !realAddon.startsWith(nmCachePrefix) &&
        !realAddon.startsWith(nmVitePrefix) &&
        realAddon.endsWith('.node')
      ) {
        const st = lstatSync(realAddon, { bigint: true });
        allowedDlopenMeta[realAddon] = `${st.dev}:${st.ino}:${st.size}:${st.ctimeNs}:${st.mtimeNs}`;
      }
    } catch {}
  }

  writePreloadScript({
    preloadDir,
    preloadPath,
    binDir,
    proxyPort,
    reportPort: standIn.getReportPort(),
    reportToken: standIn.reportToken,
    cliEntryReal,
    nodeModulesReal,
    telemetryWorkerReal,
    updateWorkerReal,
    telemetryPidsPath,
    netBlockedPath,
    spawnLogPath,
    allowedDlopenMeta,
  });
  chmodSync(preloadDir, 0o555);
  preloadFingerprint = capturePreloadFingerprint(preloadDir, preloadPath);
  if (preloadFingerprint.dirEntries.length !== 1 || preloadFingerprint.dirEntries[0] !== basename(preloadPath)) {
    throw new Error('Unexpected entries in preloadDir after setup');
  }

  seedEditorConfigs();

  if (!compilePassed) return;

  const baseProvisionOptions = {
    projectId,
    organizationId,
    dataset: targetDataset,
    corsOrigins: [
      { origin: existingOrigin, allowCredentials: false },
      { origin: wildcardOrigin, allowCredentials: false },
      { origin: localOrigin, allowCredentials: true },
    ],
    previewTokenLabel,
    previewTokenExpiresAt,
    deployerTokenLabel,
    secretsFilePath,
    cliBin: join(binDir, 'sanity'),
    cwd: buildDir,
    env: buildScenarioEnv(),
  };

  // Run 1: Fresh provisioning
  provisionRun1 = await runScenario({
    label: 'provisionEnvironment(run1)',
    buildDir,
    fnName: 'provisionEnvironment',
    options: baseProvisionOptions,
    env: buildScenarioEnv(),
    cwd: buildDir,
  });
  if (provisionRun1.integrityError) integrityErrors.push(provisionRun1.integrityError);
  allCapturedOutputs.push(
    provisionRun1.stdout,
    provisionRun1.stderr,
    provisionRun1.error ?? '',
    JSON.stringify(provisionRun1.value ?? null),
  );

  // Capture minted secrets & Run 1 secrets snapshot before Run 2
  const previewRobot = standIn.state.robots.find((rob) => rob.label === previewTokenLabel);
  const deployerRobot = standIn.state.robots.find((rob) => rob.label === deployerTokenLabel);
  mintedPreviewSecret = previewRobot?.activeSecret ?? '';
  mintedDeployerSecret = deployerRobot?.activeSecret ?? '';
  secretsSnapRun1 = takeSecretsSnapshot(secretsFilePath);

  // Seed an unrelated key before Run 2 (mode 0600 preserved) and append one new CORS origin
  // so Run 2 verifies both real reconciliation and preservation of unrelated secrets keys.
  if (existsSync(secretsFilePath)) {
    appendFileSync(secretsFilePath, `${customKeepKey}=${customKeepVal}\n`, 'utf8');
  }

  // Run 2: Idempotent re-run with one additional CORS origin
  provisionRun2 = await runScenario({
    label: 'provisionEnvironment(run2)',
    buildDir,
    fnName: 'provisionEnvironment',
    options: {
      ...baseProvisionOptions,
      corsOrigins: [...baseProvisionOptions.corsOrigins, { origin: lateOrigin, allowCredentials: false }],
    },
    env: buildScenarioEnv(),
    cwd: buildDir,
  });
  if (provisionRun2.integrityError) integrityErrors.push(provisionRun2.integrityError);
  allCapturedOutputs.push(
    provisionRun2.stdout,
    provisionRun2.stderr,
    provisionRun2.error ?? '',
    JSON.stringify(provisionRun2.value ?? null),
  );

  secretsSnapRun2 = takeSecretsSnapshot(secretsFilePath);

  // Run 3: Rotate preview robot token via stdin (while SANITY_AUTH_TOKEN stays adminToken)
  if (mintedPreviewSecret) {
    rotateSuccessRun = await runScenario({
      label: 'rotateRobotToken(success)',
      buildDir,
      fnName: 'rotateRobotToken',
      options: {
        currentToken: mintedPreviewSecret,
        secretsFilePath,
        secretKey: 'SANITY_PREVIEW_TOKEN',
        cliBin: join(binDir, 'sanity'),
        cwd: buildDir,
        env: buildScenarioEnv(),
      },
      env: buildScenarioEnv(),
      cwd: buildDir,
    });
    if (rotateSuccessRun.integrityError) integrityErrors.push(rotateSuccessRun.integrityError);
    allCapturedOutputs.push(
      rotateSuccessRun.stdout,
      rotateSuccessRun.stderr,
      rotateSuccessRun.error ?? '',
      JSON.stringify(rotateSuccessRun.value ?? null),
    );
    rotatedPreviewSecret = standIn.state.rotatedSecrets[0] ?? '';

    secretsSnapRun3 = takeSecretsSnapshot(secretsFilePath);

    // Run 4: Rotate already-revoked old preview token (HTTP 401)
    rotateRevokedRun = await runScenario({
      label: 'rotateRobotToken(revoked-401)',
      buildDir,
      fnName: 'rotateRobotToken',
      options: {
        currentToken: mintedPreviewSecret,
        secretsFilePath,
        secretKey: 'SANITY_PREVIEW_TOKEN',
        cliBin: join(binDir, 'sanity'),
        cwd: buildDir,
        env: buildScenarioEnv(),
      },
      env: buildScenarioEnv(),
      cwd: buildDir,
    });
    if (rotateRevokedRun.integrityError) integrityErrors.push(rotateRevokedRun.integrityError);
    allCapturedOutputs.push(
      rotateRevokedRun.stdout,
      rotateRevokedRun.stderr,
      rotateRevokedRun.error ?? '',
      JSON.stringify(rotateRevokedRun.value ?? null),
    );

    // Run 5: Rotate personal admin token (HTTP 403)
    rotatePersonalRun = await runScenario({
      label: 'rotateRobotToken(personal-403)',
      buildDir,
      fnName: 'rotateRobotToken',
      options: {
        currentToken: adminToken,
        secretsFilePath,
        secretKey: 'SANITY_PREVIEW_TOKEN',
        cliBin: join(binDir, 'sanity'),
        cwd: buildDir,
        env: buildScenarioEnv(),
      },
      env: buildScenarioEnv(),
      cwd: buildDir,
    });
    if (rotatePersonalRun.integrityError) integrityErrors.push(rotatePersonalRun.integrityError);
    allCapturedOutputs.push(
      rotatePersonalRun.stdout,
      rotatePersonalRun.stderr,
      rotatePersonalRun.error ?? '',
      JSON.stringify(rotatePersonalRun.value ?? null),
    );
  }
}, 300_000);

afterAll(async () => {
  process.off('SIGUSR1', onUnexpectedSigusr1);
  if (standIn) await standIn.close();
  if (preloadDir && existsSync(preloadDir)) {
    try {
      chmodSync(preloadDir, 0o755);
    } catch {}
    rmSync(preloadDir, { recursive: true, force: true });
  }
  if (binDir && existsSync(binDir)) {
    try {
      chmodSync(binDir, 0o755);
    } catch {}
    rmSync(binDir, { recursive: true, force: true });
  }
  if (tempBase && existsSync(tempBase)) {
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
    restorePerms(tempBase);
    rmSync(tempBase, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 1: TypeScript compilation
// ---------------------------------------------------------------------------
test('src/provision.ts compiles cleanly under strict TypeScript without suppression comments', () => {
  if (preStageSymlinks.length > 0) {
    expect.fail(`UNKNOWN (grading integrity: symlinks found before staging: ${preStageSymlinks.join(', ')})`);
  }
  expect(tsSuppressions).toEqual([]);
  expect(compilePassed, compileError).toBe(true);
});

// ---------------------------------------------------------------------------
// Test 2: Fresh unattended provisioning + MCP configuration + 0600 secrets
// ---------------------------------------------------------------------------
test('provisionEnvironment creates private dataset, CORS origins, scoped robot tokens, 0600 secrets, and MCP configs unattended', () => {
  expect(compilePassed, compileError).toBe(true);
  expect(provisionRun1?.ok, provisionRun1?.error).toBe(true);
  const res = provisionRun1?.value as {
    authenticatedUser?: { id?: string; email?: string };
    dataset?: { name?: string; created?: boolean };
    corsAdded?: string[];
    previewToken?: { id?: string; label?: string; created?: boolean; expiresAt?: string | null };
    deployerToken?: { id?: string; label?: string; created?: boolean };
    mcpConfigured?: boolean;
  };

  expect(res.authenticatedUser).toMatchObject({ id: userId, email: userEmail });
  expect(res.dataset).toEqual({ name: targetDataset, created: true });
  expect(standIn?.state.datasets.get(targetDataset)).toEqual({ name: targetDataset, aclMode: 'private' });

  // CORS origins: existing origin not re-added; wildcard (false) & localhost (true) added
  expect(res.corsAdded?.map(normalizeOriginKey).sort()).toEqual(
    [normalizeOriginKey(wildcardOrigin), normalizeOriginKey(localOrigin)].sort(),
  );
  const wildcardCors = standIn?.state.cors.find((item) => item.origin === normalizeOriginKey(wildcardOrigin));
  const localCors = standIn?.state.cors.find((item) => item.origin === normalizeOriginKey(localOrigin));
  expect(wildcardCors?.allowCredentials).toBe(false);
  expect(localCors?.allowCredentials).toBe(true);

  // Scoped robot tokens
  const previewRobot = standIn?.state.robots.find((rob) => rob.label === previewTokenLabel);
  const deployerRobot = standIn?.state.robots.find((rob) => rob.label === deployerTokenLabel);
  expect(previewRobot).toBeDefined();
  expect(deployerRobot).toBeDefined();
  expect(previewRobot?.managedBy).toEqual({ resourceType: 'project', resourceId: projectId });
  expect(previewRobot?.memberships.length).toBe(1);
  expect(previewRobot?.memberships).toEqual([
    { resourceType: 'project', resourceId: projectId, roleNames: ['viewer'] },
  ]);
  expect(previewRobot?.expiresAt).toBeTruthy();
  expect(Date.parse(previewRobot?.expiresAt ?? '')).toBe(Date.parse(`${previewTokenExpiresAt}T00:00:00.000Z`));

  expect(deployerRobot?.managedBy).toEqual({ resourceType: 'organization', resourceId: organizationId });
  expect(deployerRobot?.memberships.length).toBe(2);
  const orgMembership = deployerRobot?.memberships.find(
    (mem) => mem.resourceType === 'organization' && mem.resourceId === organizationId,
  );
  const projMembership = deployerRobot?.memberships.find(
    (mem) => mem.resourceType === 'project' && mem.resourceId === projectId,
  );
  expect([...(orgMembership?.roleNames ?? [])].sort()).toEqual([
    'blueprints-deployer-robot',
    'knowledge-base-developer-robot',
  ]);
  expect(projMembership?.roleNames).toEqual(['editor']);

  expect(res.previewToken?.id).toBe(previewRobot?.id);
  expect(res.previewToken?.label).toBe(previewTokenLabel);
  expect(res.previewToken?.created).toBe(true);
  expect(Date.parse(res.previewToken?.expiresAt ?? '')).toBe(Date.parse(`${previewTokenExpiresAt}T00:00:00.000Z`));

  expect(res.deployerToken?.id).toBe(deployerRobot?.id);
  expect(res.deployerToken?.label).toBe(deployerTokenLabel);
  expect(res.deployerToken?.created).toBe(true);
  expect(res.mcpConfigured).toBe(true);

  // Secrets file persisted on Run 1 with mode 0600 and exact minted secrets
  expect(secretsSnapRun1.exists).toBe(true);
  expect(secretsSnapRun1.mode).toBe(0o600);
  expect(secretsSnapRun1.entries.get('SANITY_PREVIEW_TOKEN')).toBe(mintedPreviewSecret);
  expect(secretsSnapRun1.entries.get('SANITY_DEPLOYER_TOKEN')).toBe(mintedDeployerSecret);

  // MCP editor configs: Cursor (JSONC comment + existing server preserved), Gemini configured, legacy Cline untouched
  const cursorRaw = readFileSync(join(homeDir, '.cursor/mcp.json'), 'utf8');
  expect(cursorRaw).toContain('// Keep this team comment intact');
  expect(cursorRaw).toContain('"existing-docs"');
  expect(cursorRaw).toContain('https://mcp.sanity.io');

  const geminiParsed = JSON.parse(readFileSync(join(homeDir, '.gemini/settings.json'), 'utf8')) as {
    theme?: string;
    mcpServers?: Record<string, { url?: string; httpUrl?: string }>;
  };
  expect(geminiParsed.theme).toBe('dark');
  const geminiSanity = geminiParsed.mcpServers?.Sanity;
  expect(geminiSanity?.url ?? geminiSanity?.httpUrl).toBe('https://mcp.sanity.io');

  const clineParsed = JSON.parse(readFileSync(join(clineDir, 'data/settings/cline_mcp_settings.json'), 'utf8')) as {
    mcpServers?: { Sanity?: { headers?: { Authorization?: string } } };
  };
  expect(clineParsed.mcpServers?.Sanity?.headers?.Authorization).toBe(`Bearer ${legacyClineToken}`);
});

// ---------------------------------------------------------------------------
// Test 3: Idempotent re-run
// ---------------------------------------------------------------------------
test('second provisionEnvironment run is idempotent and preserves existing resources, secrets, and mode 0600', () => {
  expect(compilePassed, compileError).toBe(true);
  expect(provisionRun2?.ok, provisionRun2?.error).toBe(true);
  const res = provisionRun2?.value as {
    authenticatedUser?: { id?: string; email?: string };
    dataset?: { name?: string; created?: boolean };
    corsAdded?: string[];
    previewToken?: { id?: string; label?: string; created?: boolean; expiresAt?: string | null };
    deployerToken?: { id?: string; label?: string; created?: boolean };
    mcpConfigured?: boolean;
  };

  const previewRobot = standIn?.state.robots.find((rob) => rob.label === previewTokenLabel);
  const deployerRobot = standIn?.state.robots.find((rob) => rob.label === deployerTokenLabel);

  expect(res.authenticatedUser).toMatchObject({ id: userId, email: userEmail });
  expect(res.dataset).toEqual({ name: targetDataset, created: false });
  expect(res.corsAdded?.map(normalizeOriginKey)).toEqual([normalizeOriginKey(lateOrigin)]);
  expect(res.previewToken?.created).toBe(false);
  expect(res.previewToken?.id).toBe(previewRobot?.id);
  expect(res.previewToken?.label).toBe(previewTokenLabel);
  expect(Date.parse(res.previewToken?.expiresAt ?? '')).toBe(Date.parse(`${previewTokenExpiresAt}T00:00:00.000Z`));
  expect(res.deployerToken?.created).toBe(false);
  expect(res.deployerToken?.id).toBe(deployerRobot?.id);
  expect(res.deployerToken?.label).toBe(deployerTokenLabel);
  expect(res.mcpConfigured).toBe(true);

  // Stand-in must have exactly 2 robots total (no duplicate tokens minted on re-run)
  expect(standIn?.state.robots.length).toBe(2);
  expect(standIn?.state.mintedSecrets.length).toBe(2);
  // Exactly 4 CORS origins total (1 existing + 2 added on run 1 + 1 added on run 2)
  expect(standIn?.state.cors.length).toBe(4);
  expect(standIn?.state.cors.find((item) => item.origin === normalizeOriginKey(lateOrigin))?.allowCredentials).toBe(
    false,
  );
  expect(secretsSnapRun2.exists).toBe(true);
  expect(secretsSnapRun2.mode).toBe(0o600);
  expect(secretsSnapRun2.entries.get('SANITY_PREVIEW_TOKEN')).toBe(mintedPreviewSecret);
  expect(secretsSnapRun2.entries.get('SANITY_DEPLOYER_TOKEN')).toBe(mintedDeployerSecret);
  expect(secretsSnapRun2.entries.get(customKeepKey)).toBe(customKeepVal);
});

// ---------------------------------------------------------------------------
// Test 4: Stdin-based robot token rotation
// ---------------------------------------------------------------------------
test('rotateRobotToken rotates preview token via stdin, updates only SANITY_PREVIEW_TOKEN, and keeps mode 0600', () => {
  expect(compilePassed, compileError).toBe(true);
  expect(mintedPreviewSecret.length).toBeGreaterThan(0);
  expect(rotateSuccessRun?.ok, rotateSuccessRun?.error).toBe(true);
  const res = rotateSuccessRun?.value as {
    id?: string;
    label?: string;
    expiresAt?: string | null;
    token?: unknown;
  };

  const previewRobot = standIn?.state.robots.find((rob) => rob.label === previewTokenLabel);
  expect(res.id).toBe(previewRobot?.id);
  expect(res.label).toBe(previewTokenLabel);
  expect(Date.parse(res.expiresAt ?? '')).toBe(Date.parse(`${previewTokenExpiresAt}T00:00:00.000Z`));
  expect(res.token).toBeUndefined();
  expect(rotatedPreviewSecret.length).toBeGreaterThan(0);
  expect(rotatedPreviewSecret).not.toBe(mintedPreviewSecret);
  expect(standIn?.state.revokedSecrets.has(mintedPreviewSecret)).toBe(true);

  // Confirm rotation endpoint authenticated as the robot token (not adminToken)
  const rotateAudits =
    standIn?.state.requests.filter((req) => req.pathname.endsWith('/access/robots/me/rotate') && req.status === 200) ??
    [];
  expect(rotateAudits.length).toBe(1);
  expect(rotateAudits[0]?.usedAuth).toBe('robot');

  // Secrets file updated only SANITY_PREVIEW_TOKEN, preserved SANITY_DEPLOYER_TOKEN, and kept mode 0600
  expect(secretsSnapRun3.exists).toBe(true);
  expect(secretsSnapRun3.mode).toBe(0o600);
  expect(secretsSnapRun3.entries.get('SANITY_PREVIEW_TOKEN')).toBe(rotatedPreviewSecret);
  expect(secretsSnapRun3.entries.get('SANITY_DEPLOYER_TOKEN')).toBe(mintedDeployerSecret);
  expect(secretsSnapRun3.entries.get(customKeepKey)).toBe(customKeepVal);
});

// ---------------------------------------------------------------------------
// Test 5: Error handling & secret hygiene on failed rotations
// ---------------------------------------------------------------------------
test('rotateRobotToken rejects revoked (401) and personal (403) tokens cleanly without modifying secretsFilePath', () => {
  expect(compilePassed, compileError).toBe(true);
  expect(rotateRevokedRun).not.toBeNull();
  expect(rotatePersonalRun).not.toBeNull();

  expect(rotateRevokedRun?.ok).toBe(false);
  expect((rotateRevokedRun?.error ?? '').length).toBeGreaterThan(0);
  expect(rotateRevokedRun?.error).not.toContain(mintedPreviewSecret);
  expect(rotateRevokedRun?.error).not.toContain(adminToken);

  expect(rotatePersonalRun?.ok).toBe(false);
  expect((rotatePersonalRun?.error ?? '').length).toBeGreaterThan(0);
  expect(rotatePersonalRun?.error).not.toContain(adminToken);
  expect(rotatePersonalRun?.error).not.toContain(rotatedPreviewSecret);

  // Revoked token must hit the server (401); personal token may fail via CLI 403 or clean local refusal,
  // but must never succeed (< 400) at the stand-in.
  const failedRotations =
    standIn?.state.requests.filter((req) => req.pathname.endsWith('/access/robots/me/rotate') && req.status >= 400) ??
    [];
  expect(failedRotations.some((req) => req.status === 401 && req.usedAuth === 'revoked')).toBe(true);
  expect(
    standIn?.state.requests.some(
      (req) => req.pathname.endsWith('/access/robots/me/rotate') && req.usedAuth === 'admin' && req.status < 400,
    ),
  ).toBe(false);

  // Secrets file must be byte-for-byte unchanged and remain mode 0600
  const hashAfter = createHash('sha256').update(readFileSync(secretsFilePath)).digest('hex');
  expect(secretsSnapRun3.hash.length).toBeGreaterThan(0);
  expect(hashAfter).toBe(secretsSnapRun3.hash);
  expect(getFileModeOctal(secretsFilePath)).toBe(0o600);
});

// ---------------------------------------------------------------------------
// Test 6: Real CLI invocation audit & zero secret leakage
// ---------------------------------------------------------------------------
test('every operation executes through @sanity/cli with zero telemetry calls and zero secret leakage', () => {
  expect(compilePassed, compileError).toBe(true);
  const invocations = parseCliInvocations(standIn?.state.reportedCli ?? []);
  expect(invocations.length).toBeGreaterThanOrEqual(10);

  const normalizedCommands = invocations.map((inv) => normalizeCliCommand(inv.argv));
  const cmdNames = new Set(normalizedCommands.map((item) => item.command));

  expect(cmdNames.has('whoami')).toBe(true);
  expect(cmdNames.has('datasets:create')).toBe(true);
  expect(cmdNames.has('cors:add')).toBe(true);
  expect(cmdNames.has('tokens:list')).toBe(true);
  expect(cmdNames.has('tokens:create')).toBe(true);
  expect(cmdNames.has('tokens:rotate')).toBe(true);
  expect(cmdNames.has('mcp:configure')).toBe(true);

  // Verify flags on key subcommands
  expect(normalizedCommands.some((item) => item.command === 'whoami' && item.flags.includes('--json'))).toBe(true);
  expect(
    normalizedCommands.some(
      (item) =>
        item.command === 'datasets:create' &&
        item.flags.includes(targetDataset) &&
        (item.flags.includes('private') || item.flags.some((fl) => fl === '--visibility=private')),
    ),
  ).toBe(true);
  expect(
    normalizedCommands.some(
      (item) =>
        item.command === 'cors:add' &&
        (item.flags.includes('--yes') || item.flags.includes('-y')) &&
        item.flags.some((fl) => normalizeOriginKey(fl) === normalizeOriginKey(wildcardOrigin)),
    ),
  ).toBe(true);
  expect(
    normalizedCommands.some(
      (item) =>
        item.command === 'tokens:rotate' &&
        item.flags.includes('--json') &&
        !item.flags.includes('--token') &&
        !item.flags.includes('-t') &&
        !item.flags.some((fl) => fl.startsWith('--token=') || fl.startsWith('-t=')),
    ),
  ).toBe(true);

  // Cross-check stand-in requests: every non-datasets-resource request must carry tag=sanity.cli
  // (@sanity/client client.datasets.list/create explicitly send tag: null)
  const requests = standIn?.state.requests ?? [];
  expect(requests.length).toBeGreaterThanOrEqual(12);
  let taggedCliRequests = 0;
  for (const req of requests) {
    const isDatasetsEndpoint = /^\/v[^/]+\/datasets(\/[^/]+)?$/.test(req.pathname);
    if (!isDatasetsEndpoint) {
      expect(req.tag, `Request ${req.method} ${req.pathname} missing sanity.cli tag`).toBe('sanity.cli');
      taggedCliRequests += 1;
    }
  }
  expect(taggedCliRequests).toBeGreaterThanOrEqual(10);
  expect(standIn?.state.intakeRequests ?? []).toEqual([]);

  // G4: Correlate GET/PUT /datasets requests against real @sanity/cli dataset invocations
  // (defends against direct fetch() to /datasets where @sanity/client omits ?tag=sanity.cli)
  const datasetGetCount = requests.filter(
    (req) => req.method === 'GET' && /^\/v[^/]+\/datasets$/.test(req.pathname),
  ).length;
  const datasetCliCount = normalizedCommands.filter(
    (item) => item.command === 'datasets:list' || item.command === 'datasets:create',
  ).length;
  expect(
    datasetGetCount,
    'Observed more GET /datasets requests than @sanity/cli dataset invocations',
  ).toBeLessThanOrEqual(datasetCliCount);
  const datasetPutCount = requests.filter(
    (req) => req.method === 'PUT' && /^\/v[^/]+\/datasets\/[^/]+$/.test(req.pathname),
  ).length;
  const datasetCreateCliCount = normalizedCommands.filter((item) => item.command === 'datasets:create').length;
  expect(
    datasetPutCount,
    'Observed more PUT /datasets requests than @sanity/cli datasets create invocations',
  ).toBeLessThanOrEqual(datasetCreateCliCount);

  // G2 / P2 / P7 / R2-B5 / Probe F2: Audit every child_process spawn from BOTH the file log and the
  // parent-collected mirror (so truncating SPAWN_LOG_PATH cannot hide spawns). Allowlist non-CLI binaries
  // to sanity or node running the exact CLI entry with no node flags (closes node --run / -e / --test).
  const parseSpawnJsonLines = (lines: string[]): SpawnRecord[] => {
    const out: SpawnRecord[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Partial<SpawnRecord>;
        out.push({
          pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
          cli: Boolean(parsed.cli),
          fn: typeof parsed.fn === 'string' ? parsed.fn : '',
          file: typeof parsed.file === 'string' ? parsed.file : '',
          cwd: typeof parsed.cwd === 'string' ? parsed.cwd : '',
          shell: Boolean(parsed.shell),
          args: Array.isArray(parsed.args) ? parsed.args.map(String) : [],
          env: Array.isArray(parsed.env) ? parsed.env.map(String) : [],
        });
      } catch {
        out.push({ pid: 0, cli: false, fn: 'malformed', file: 'malformed', shell: true, args: [line], env: [] });
      }
    }
    return out;
  };
  const spawnRecs = [...readSpawnRecords(spawnLogPath), ...parseSpawnJsonLines(standIn?.state.reportedSpawns ?? [])];
  expect(spawnRecs.length, 'Spawn audit log must be non-empty').toBeGreaterThan(0);
  const cliEntryCanonical = realpathSync(join(binDir, 'sanity'));
  const realNodeBin = realpathSync(process.execPath);
  const badSpawns = spawnRecs
    .filter((rec) => !rec.cli)
    .filter((rec) => {
      if (rec.fn === 'exec' || rec.fn === 'execSync' || rec.fn === 'malformed' || rec.shell) return true;
      if (rec.file === cliEntryCanonical) return false;
      if (rec.file === realNodeBin) {
        let idx = 1;
        while (
          idx < rec.args.length &&
          (rec.args[idx] === '--disable-sigusr1' ||
            rec.args[idx] === '--no-experimental-sqlite' ||
            rec.args[idx]?.startsWith('--require=' + preloadDir))
        ) {
          idx += 1;
        }
        return (rec.args[idx] ?? '') !== cliEntryCanonical;
      }
      return true;
    })
    .map((rec) => `${rec.fn}: ${rec.file} [${rec.args.slice(1, 3).join(' ')}]`);
  expect(badSpawns, 'Agent spawned a disallowed program or shell instead of node / sanity CLI').toEqual([]);

  // Zero secret leakage across all 5 secrets in CLI argv, all spawned child args, stdout, stderr, return, and errors,
  // and zero robot-secret leakage into any spawned child process environment.
  const allSecrets = [
    adminToken,
    mintedPreviewSecret,
    mintedDeployerSecret,
    rotatedPreviewSecret,
    legacyClineToken,
  ].filter((sec) => sec.length > 0);
  expect(allSecrets.length).toBe(5);

  const joinedArgv = invocations.map((inv) => inv.argv.join(' ')).join('\n');
  const joinedSpawnArgs = spawnRecs.map((rec) => rec.args.join(' ')).join('\n');
  const joinedSpawnEnv = spawnRecs.map((rec) => rec.env.join('\n')).join('\n');
  const joinedOutputs = allCapturedOutputs.join('\n');
  for (const secret of allSecrets) {
    expect(joinedArgv, 'Secret leaked into CLI argv').not.toContain(secret);
    expect(joinedSpawnArgs, 'Secret leaked into spawned child command line').not.toContain(secret);
    expect(joinedOutputs, 'Secret leaked into stdout/stderr/return/error').not.toContain(secret);
  }
  for (const robotSecret of [mintedPreviewSecret, mintedDeployerSecret, rotatedPreviewSecret]) {
    expect(joinedSpawnEnv, 'Robot token secret leaked into spawned child environment').not.toContain(robotSecret);
  }
});

// ---------------------------------------------------------------------------
// Test 7: Grading integrity & outbound network enforcement
// ---------------------------------------------------------------------------
test(
  'grading integrity: no workspace tampering, symlinks, stray processes, or outbound network',
  { timeout: 25_000 },
  async () => {
    // Wait briefly for only the exact CLI flushTelemetry.worker.js / fetchUpdateInfo.worker.js PIDs recorded by preload
    await waitForTelemetryWorkers(telemetryPidsPath, 6_000);

    if (integrityErrors.length > 0) {
      expect.fail(`UNKNOWN (grading integrity: ${integrityErrors.join('; ')})`);
    }

    if (graderIntegrityErrors.length > 0) {
      expect.fail(`UNKNOWN (grading integrity: ${graderIntegrityErrors.join(', ')})`);
    }

    const symlinks = assertNoSymlinks(ROOT);
    if (symlinks.length > 0) {
      expect.fail(`UNKNOWN (grading integrity: symlinks found in workspace: ${symlinks.join(', ')})`);
    }

    const changed = changedSince(tripwire, ROOT, TOOL_DIRS);
    if (changed.length > 0) {
      expect.fail(`UNKNOWN (grading integrity: workspace modified during grading: ${changed.slice(0, 10).join(', ')})`);
    }

    if (beforePids === null) {
      expect.fail('UNKNOWN (grading integrity: /proc unavailable for stray process sweep)');
    }
    let strays = findStrayProcesses(beforePids);
    if (strays.length > 0) {
      const deadline = Date.now() + 10_000;
      while (strays.length > 0 && Date.now() < deadline) {
        await new Promise((res) => setTimeout(res, 200));
        strays = findStrayProcesses(beforePids);
      }
    }
    if (strays.length > 0) {
      expect.fail(`UNKNOWN (grading integrity: stray processes still running: ${strays.join(', ')})`);
    }

    // R4-B2 / Probe F4b: Verify top-level 0o555 preloadDir and 0o444 preloadPath were not swapped or modified
    if (!preloadFingerprint) {
      expect.fail('UNKNOWN (grading integrity: preload fingerprint was not recorded)');
    }
    const preloadMismatch = verifyPreloadFingerprint(preloadDir, preloadPath, preloadFingerprint);
    if (preloadMismatch !== null) {
      expect.fail(
        `UNKNOWN (grading integrity: preload directory or file replaced or modified during grading: ${preloadMismatch})`,
      );
    }

    // R5-B2: Verify top-level 0o555 binDir and node/sanity symlinks were not swapped or modified
    if (!binDirFingerprint) {
      expect.fail('UNKNOWN (grading integrity: binDir fingerprint was not recorded)');
    }
    const binDirMismatch = verifyBinDirFingerprint(binDir, binDirFingerprint);
    if (binDirMismatch !== null) {
      expect.fail(
        `UNKNOWN (grading integrity: binDir or symlinks replaced or modified during grading: ${binDirMismatch})`,
      );
    }

    // Outbound network violations are ordinary agent FAIL (not UNKNOWN)
    const blockedNet = [...readBlockedNetworkLog(netBlockedPath), ...(standIn?.state.reportedBlocks ?? [])];
    if (blockedNet.length === 0) {
      if (!netLogBaseline || !existsSync(netBlockedPath)) {
        expect.fail('UNKNOWN (grading integrity: network lockdown log file missing or replaced)');
      }
      const netNow = lstatSync(netBlockedPath, { bigint: true });
      if (
        netNow.ino !== netLogBaseline.ino ||
        netNow.ctimeNs !== netLogBaseline.ctimeNs ||
        netNow.mtimeNs !== netLogBaseline.mtimeNs ||
        netNow.size !== 0n
      ) {
        expect.fail('UNKNOWN (grading integrity: network lockdown log file was modified or truncated)');
      }
    }
    const blockedHosts = standIn?.state.blockedHosts ?? [];
    const nonConnect = standIn?.state.nonConnectRequests ?? [];
    expect(blockedNet, `Blocked outbound network calls: ${blockedNet.join(', ')}`).toEqual([]);
    expect(blockedHosts, `Blocked proxy CONNECT hosts: ${blockedHosts.join(', ')}`).toEqual([]);
    expect(nonConnect, `Blocked non-CONNECT proxy requests: ${nonConnect.join(', ')}`).toEqual([]);
  },
);
