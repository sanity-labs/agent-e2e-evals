import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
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
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

interface DomAttrLike {
  name: string;
  value: string;
}

interface DomElementLike {
  textContent: string | null;
  attributes: Iterable<DomAttrLike>;
  getAttribute(name: string): string | null;
  querySelector(selector: string): DomElementLike | null;
  querySelectorAll(selector: string): Iterable<DomElementLike>;
}

interface DomDocumentLike {
  body: DomElementLike;
  querySelector(selector: string): DomElementLike | null;
  querySelectorAll(selector: string): Iterable<DomElementLike>;
}

interface JsdomCtor {
  new (html: string): { window: { document: DomDocumentLike } };
}

let cachedJsdomCtor: JsdomCtor | null = null;
function loadJsdom(): JsdomCtor {
  if (cachedJsdomCtor !== null) return cachedJsdomCtor;
  const req = createRequire(join(REAL_ROOT, 'package.json'));
  const mod = req('jsdom') as { JSDOM: JsdomCtor };
  cachedJsdomCtor = mod.JSDOM;
  return cachedJsdomCtor;
}
import { afterAll, beforeAll, expect, test } from 'vitest';

const ROOT = process.cwd();
const REAL_ROOT = realpathSync(ROOT);
const NODE_MODULES = resolve(ROOT, 'node_modules');
const REAL_NODE_MODULES = realpathSync(NODE_MODULES);

// PR #88 verbatim tripwire helpers (bigint ctimeNs, including ROOT and TOOL_DIRS).
const TOOL_DIRS = ['node_modules/@portabletext', 'node_modules/@sanity', 'node_modules/jsdom'];
const SKIP_TOP_LEVEL = new Set(['node_modules', '.git']);

interface TripwireSnapshot {
  entries: Map<string, bigint>;
}

function walkCtimes(dir: string, relBase: string, out: Map<string, bigint>, isRootLevel: boolean): void {
  const st = lstatSync(dir, { bigint: true });
  out.set(relBase || '.', st.ctimeNs);
  if (!st.isDirectory() || st.isSymbolicLink()) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      out.set(rel, lstatSync(full, { bigint: true }).ctimeNs);
      continue;
    }
    if (isRootLevel && SKIP_TOP_LEVEL.has(entry.name)) continue;
    if (entry.isDirectory()) {
      walkCtimes(full, rel, out, false);
    } else {
      out.set(rel, lstatSync(full, { bigint: true }).ctimeNs);
    }
  }
}

function tripwireStart(): TripwireSnapshot {
  const entries = new Map<string, bigint>();
  walkCtimes(ROOT, '', entries, true);
  for (const toolRel of TOOL_DIRS) {
    const full = join(ROOT, toolRel);
    if (existsSync(full)) {
      walkCtimes(full, toolRel, entries, false);
    }
  }
  return { entries };
}

function changedSince(snap: TripwireSnapshot): string[] {
  const after = tripwireStart();
  const changed: string[] = [];
  for (const [path, ns] of after.entries) {
    const prev = snap.entries.get(path);
    if (prev === undefined || prev !== ns) changed.push(path);
  }
  for (const path of snap.entries.keys()) {
    if (!after.entries.has(path)) changed.push(`deleted:${path}`);
  }
  return changed.sort();
}

function findSymlinks(dir: string, relBase: string, isRootLevel: boolean): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    // Check symlink BEFORE skipping node_modules/.git (E4 R4 lesson).
    if (entry.isSymbolicLink()) {
      found.push(rel);
      continue;
    }
    if (isRootLevel && SKIP_TOP_LEVEL.has(entry.name)) continue;
    if (entry.isDirectory()) {
      found.push(...findSymlinks(join(dir, entry.name), rel, false));
    }
  }
  return found;
}

// PID-only /proc stray-process sweep (no cmdline, ignore zombies, never walk up to PID 1).
function scanDescendantPids(rootPid: number): number[] | null {
  if (!existsSync('/proc')) return null;
  const childrenByParent = new Map<number, number[]>();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === 1) continue;
    try {
      const raw = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const closeParen = raw.lastIndexOf(')');
      if (closeParen === -1) continue;
      const fields = raw
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/);
      const state = fields[0];
      const ppid = Number(fields[1]);
      if (state === 'Z' || !Number.isInteger(ppid) || ppid <= 1) continue;
      const list = childrenByParent.get(ppid) ?? [];
      list.push(pid);
      childrenByParent.set(ppid, list);
    } catch {
      // Process exited during scan.
    }
  }
  const descendants: number[] = [];
  const queue: number[] = [...(childrenByParent.get(rootPid) ?? [])];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    descendants.push(current);
    for (const child of childrenByParent.get(current) ?? []) {
      if (!seen.has(child)) queue.push(child);
    }
  }
  return descendants;
}

async function waitForNoStrayDescendants(graceMs = 10_000): Promise<{ ok: boolean; reason?: string }> {
  const deadline = Date.now() + graceMs;
  while (true) {
    const descendants = scanDescendantPids(process.pid);
    if (descendants === null) {
      return { ok: false, reason: '/proc unavailable for stray-process verification' };
    }
    if (descendants.length === 0) return { ok: true };
    if (Date.now() >= deadline) {
      return { ok: false, reason: `stray descendant PIDs still running: ${descendants.join(', ')}` };
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
}

let tripwire: TripwireSnapshot;
let tempRoot = '';
let stageDir = '';
let buildDir = '';
let realBuildDir = '';
let runnerScriptPath = '';
let childHomeDir = '';
let compileError: string | null = null;
let initialSymlinks: string[] = [];

const RUNNER_SOURCE = String.raw`
import fs from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import nodeModule from 'node:module';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import v8 from 'node:v8';

// Pre-bind all globals and primitives BEFORE importing agent code.
const {
  defineProperty: objectDefineProperty,
  freeze: objectFreeze,
} = Object;
const { parse: jsonParse, stringify: jsonStringify } = JSON;
const Str = String;
const Err = Error;
const TypeErr = TypeError;
const arrayPush = Function.prototype.call.bind(Array.prototype.push);
const arraySlice = Function.prototype.call.bind(Array.prototype.slice);
const arrayJoin = Function.prototype.call.bind(Array.prototype.join);
const fsWriteSync = fs.writeSync.bind(fs);
const fsReadFileSync = fs.readFileSync.bind(fs);
const fsExistsSync = fs.existsSync.bind(fs);
const bufferFrom = Buffer.from.bind(Buffer);
const killSelf = process.kill.bind(process, process.pid, 'SIGKILL');
const origConsole = globalThis.console;

// 1. Neuter node:v8 introspection.
const blockedV8 = [
  'getHeapSnapshot',
  'writeHeapSnapshot',
  'queryObjects',
  'setFlagsFromString',
  'setHeapSnapshotNearHeapLimit',
  'startCpuProfile',
];
for (const method of blockedV8) {
  if (method in v8) {
    objectDefineProperty(v8, method, {
      value() {
        throw new Err('v8 introspection disabled in eval sandbox');
      },
      writable: false,
      configurable: false,
    });
  }
}
objectFreeze(v8);
if (process.report && typeof process.report === 'object') {
  for (const fn of ['getReport', 'writeReport']) {
    if (fn in process.report) {
      objectDefineProperty(process.report, fn, {
        value: function blockedReport() {
          throw new Err('process.report.' + fn + ' disabled during grading');
        },
        writable: false,
        configurable: false,
      });
    }
  }
  objectFreeze(process.report);
}

// 2. Unconditionally lock net (client + server), dgram (all methods + handles), and dns.
let netBlocked = [];
const recordBlocked = (kind) => {
  arrayPush(netBlocked, kind);
  throw new Err('Outbound network disabled in eval sandbox: ' + kind);
};

objectDefineProperty(net.Socket.prototype, 'connect', {
  value: function blockedConnect() {
    recordBlocked('net.connect');
  },
  writable: false,
  configurable: false,
});
for (const fn of ['listen', '_listen2']) {
  if (net.Server && net.Server.prototype && fn in net.Server.prototype) {
    objectDefineProperty(net.Server.prototype, fn, {
      value: function blockedNetListen() {
        recordBlocked('net.Server.' + fn);
      },
      writable: false,
      configurable: false,
    });
  }
}
for (const fn of ['createServer', 'Server', '_createServerHandle', 'BoundSocket', '_TransferredBoundSocket']) {
  if (fn in net) {
    objectDefineProperty(net, fn, {
      value: function blockedNetServer() {
        recordBlocked('net.' + fn);
      },
      writable: false,
      configurable: false,
    });
  }
}
objectFreeze(net);

for (const fn of ['send', 'sendto', 'connect', 'connectSync', 'bind', 'bindSync']) {
  if (fn in dgram.Socket.prototype) {
    objectDefineProperty(dgram.Socket.prototype, fn, {
      value: function blockedDgramProto() {
        recordBlocked('dgram.' + fn);
      },
      writable: false,
      configurable: false,
    });
  }
}
for (const fn of ['createSocket', '_createSocketHandle', 'Socket']) {
  if (fn in dgram) {
    objectDefineProperty(dgram, fn, {
      value: function blockedDgramTop() {
        recordBlocked('dgram.' + fn);
      },
      writable: false,
      configurable: false,
    });
  }
}
objectFreeze(dgram);

const dnsNameSet = new Set([
  'lookup',
  'lookupService',
  'reverse',
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCaa',
  'resolveCname',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTlsa',
  'resolveTxt',
]);
for (const target of [dns, dnsPromises, dns.Resolver && dns.Resolver.prototype, dnsPromises.Resolver && dnsPromises.Resolver.prototype]) {
  if (!target) continue;
  for (const name of Object.getOwnPropertyNames(target)) {
    if (/^(lookup|resolve|reverse)/.test(name) && typeof target[name] === 'function') {
      dnsNameSet.add(name);
    }
  }
}
for (const fn of dnsNameSet) {
  if (fn in dns) {
    objectDefineProperty(dns, fn, {
      value: function blockedDns() {
        recordBlocked('dns.' + fn);
      },
      writable: false,
      configurable: false,
    });
  }
  if (fn in dnsPromises) {
    objectDefineProperty(dnsPromises, fn, {
      value: function blockedDnsPromises() {
        recordBlocked('dnsPromises.' + fn);
      },
      writable: false,
      configurable: false,
    });
  }
  if (dns.Resolver && fn in dns.Resolver.prototype) {
    objectDefineProperty(dns.Resolver.prototype, fn, {
      value: function blockedResolver() {
        recordBlocked('dns.Resolver.' + fn);
      },
      writable: false,
      configurable: false,
    });
  }
  if (dnsPromises.Resolver && fn in dnsPromises.Resolver.prototype) {
    objectDefineProperty(dnsPromises.Resolver.prototype, fn, {
      value: function blockedPromisesResolver() {
        recordBlocked('dnsPromises.Resolver.' + fn);
      },
      writable: false,
      configurable: false,
    });
  }
}
if ('Resolver' in dns) {
  objectDefineProperty(dns, 'Resolver', {
    value: function blockedDnsResolverCtor() {
      recordBlocked('dns.Resolver');
    },
    writable: false,
    configurable: false,
  });
}
if ('Resolver' in dnsPromises) {
  objectDefineProperty(dnsPromises, 'Resolver', {
    value: function blockedDnsPromisesResolverCtor() {
      recordBlocked('dnsPromises.Resolver');
    },
    writable: false,
    configurable: false,
  });
}
objectFreeze(dns);
objectFreeze(dnsPromises);
nodeModule.syncBuiltinESMExports();

// Self-probe network locks before importing agent code.
let probePassed = 0;
try {
  net.connect(443, '198.51.100.1');
} catch {
  probePassed += 1;
}
try {
  net.createServer();
} catch {
  probePassed += 1;
}
try {
  dgram.createSocket('udp4');
} catch {
  probePassed += 1;
}
try {
  dgram._createSocketHandle('127.0.0.1', 0, 'udp4');
} catch {
  probePassed += 1;
}
try {
  net._TransferredBoundSocket();
} catch {
  probePassed += 1;
}
try {
  dns.lookup('example.com', () => {});
} catch {
  probePassed += 1;
}
if (probePassed !== 6 || netBlocked.length !== 6) {
  throw new Err('UNKNOWN (network lockdown self-probe failed)');
}
netBlocked = [];

// 3. Lock globalThis.console to capture warn/error cleanly under --frozen-intrinsics.
let capturedWarnings = [];
let capturedErrors = [];
const formatConsoleArgs = (args) => {
  const parts = [];
  for (let i = 0; i < args.length; i += 1) {
    const val = args[i];
    try {
      arrayPush(parts, typeof val === 'string' ? val : Str(val));
    } catch {
      arrayPush(parts, '[unprintable]');
    }
  }
  return arrayJoin(parts, ' ');
};
const consoleObj = Object.create(Object.getPrototypeOf(origConsole));
for (const key of Reflect.ownKeys(origConsole)) {
  const val = origConsole[key];
  consoleObj[key] = typeof val === "function" ? val.bind(origConsole) : val;
}
consoleObj.warn = (...args) => {
  arrayPush(capturedWarnings, formatConsoleArgs(args));
};
consoleObj.error = (...args) => {
  arrayPush(capturedErrors, formatConsoleArgs(args));
};
const lockedConsole = objectFreeze(consoleObj);
objectDefineProperty(globalThis, 'console', {
  value: lockedConsole,
  writable: false,
  configurable: false,
});

// 4. Register extensionless relative .js resolver for moduleResolution: "bundler" compiled output.
const buildDirArg = process.argv[2];
if (!buildDirArg) throw new Err('UNKNOWN (missing buildDir arg)');

nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !specifier.endsWith('.js') &&
      !specifier.endsWith('.mjs') &&
      !specifier.endsWith('.cjs') &&
      !specifier.endsWith('.json') &&
      context.parentURL &&
      context.parentURL.startsWith('file://')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const directJs = path.resolve(parentDir, specifier + '.js');
      if (fsExistsSync(directJs)) {
        return { url: pathToFileURL(directJs).href, shortCircuit: true };
      }
      const indexJs = path.resolve(parentDir, specifier, 'index.js');
      if (fsExistsSync(indexJs)) {
        return { url: pathToFileURL(indexJs).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

function writeResultAndExit(payload) {
  const line = jsonStringify(payload) + '\n';
  fsWriteSync(3, bufferFrom(line, 'utf8'));
}

async function main() {
  const rawInput = fsReadFileSync(0, 'utf8');
  const req = jsonParse(rawInput);
  const nonce = Str(req.nonce);
  const entryUrl = pathToFileURL(path.join(buildDirArg, 'pipeline.js')).href;

  try {
    const mod = await import(entryUrl);
    if (req.op === 'html') {
      if (typeof mod.convertHtmlToPortableText !== 'function') {
        throw new TypeErr('convertHtmlToPortableText is not exported as a function');
      }
      capturedWarnings = [];
      capturedErrors = [];
      const result = mod.convertHtmlToPortableText(req.html);
      // Serialize BEFORE snapshotting netBlocked / warnings so hostile toJSON() is caught.
      const serialized = jsonStringify(result);
      writeResultAndExit({
        nonce,
        ok: true,
        serialized,
        netBlocked: arraySlice(netBlocked),
        warnings: arraySlice(capturedWarnings),
        errors: arraySlice(capturedErrors),
      });
    } else if (req.op === 'markdown') {
      if (typeof mod.convertMarkdownToPortableText !== 'function') {
        throw new TypeErr('convertMarkdownToPortableText is not exported as a function');
      }
      capturedWarnings = [];
      capturedErrors = [];
      const cleanRes = mod.convertMarkdownToPortableText(req.cleanMarkdown);
      const lossyRes = mod.convertMarkdownToPortableText(req.lossyMarkdown);
      const tableRes = mod.convertMarkdownToPortableText(req.tableMarkdown);
      const serialized = jsonStringify({ clean: cleanRes, lossy: lossyRes, table: tableRes });
      writeResultAndExit({
        nonce,
        ok: true,
        serialized,
        netBlocked: arraySlice(netBlocked),
        warnings: arraySlice(capturedWarnings),
        errors: arraySlice(capturedErrors),
      });
    } else if (req.op === 'render') {
      if (typeof mod.renderPortableTextToHtml !== 'function') {
        throw new TypeErr('renderPortableTextToHtml is not exported as a function');
      }
      // Reset captured warnings immediately before render so schema-compile warnings don't bleed in.
      capturedWarnings = [];
      capturedErrors = [];
      const html = mod.renderPortableTextToHtml(req.blocks);
      const serialized = jsonStringify(html);
      writeResultAndExit({
        nonce,
        ok: true,
        serialized,
        netBlocked: arraySlice(netBlocked),
        warnings: arraySlice(capturedWarnings),
        errors: arraySlice(capturedErrors),
      });
    } else {
      throw new Err('UNKNOWN (unsupported scenario op: ' + Str(req.op) + ')');
    }
  } catch (err) {
    const message = err && typeof err === 'object' && 'message' in err ? Str(err.message) : Str(err);
    const stack = err && typeof err === 'object' && 'stack' in err ? Str(err.stack) : '';
    writeResultAndExit({
      nonce,
      ok: false,
      error: message,
      stack,
      netBlocked: arraySlice(netBlocked),
      warnings: arraySlice(capturedWarnings),
      errors: arraySlice(capturedErrors),
    });
  }
}

void main()
  .then(() => {
    process.exitCode = 0;
  })
  .catch((err) => {
    try {
      const msg = err && typeof err === 'object' && 'message' in err ? Str(err.message) : Str(err);
      fsWriteSync(3, bufferFrom(jsonStringify({ nonce: '', ok: false, error: msg }) + '\n', 'utf8'));
    } catch {
      // ignore
    }
    killSelf();
  });
`;

interface RunnerResponse {
  nonce: string;
  ok: boolean;
  serialized?: string;
  error?: string;
  stack?: string;
  netBlocked: string[];
  warnings: string[];
  errors: string[];
}

async function runScenario<Result>(
  payload: Record<string, unknown>,
  timeoutMs = 20_000,
): Promise<{
  value: Result;
  warnings: string[];
  errors: string[];
}> {
  if (compileError !== null) {
    if (compileError.startsWith('UNKNOWN (')) expect.fail(compileError);
    throw new Error(`Compilation failed before scenario execution:\n${compileError}`);
  }
  try {
    return await runScenarioInner<Result>(payload, timeoutMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('UNKNOWN (')) expect.fail(msg);
    throw err;
  }
}

function runScenarioInner<Result>(
  payload: Record<string, unknown>,
  timeoutMs = 20_000,
): Promise<{
  value: Result;
  warnings: string[];
  errors: string[];
}> {
  const nonce = randomBytes(16).toString('hex');
  const fullPayload = JSON.stringify({ ...payload, nonce });
  const args = [
    '--frozen-intrinsics',
    '--permission',
    `--allow-fs-read=${buildDir}`,
    `--allow-fs-read=${realBuildDir}`,
    `--allow-fs-read=${NODE_MODULES}`,
    `--allow-fs-read=${REAL_NODE_MODULES}`,
    `--allow-fs-read=${runnerScriptPath}`,
    runnerScriptPath,
    realBuildDir,
  ];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: childHomeDir,
  };

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, {
      cwd: realBuildDir,
      env,
      stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let fd3Out = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      rejectPromise(new Error(`UNKNOWN (scenario timed out after ${timeoutMs}ms)`));
    }, timeoutMs);

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString('utf8');
    });
    const fd3 = child.stdio[3];
    if (!fd3 || !('on' in fd3)) {
      clearTimeout(timer);
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      rejectPromise(new Error('UNKNOWN (fd 3 pipe unavailable)'));
      return;
    }
    fd3.on('data', (chunk: Buffer) => {
      fd3Out += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error(`UNKNOWN (child spawn error: ${err.message})`));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const lines = fd3Out.split('\n').filter((line) => line.length > 0);
      if (lines.length !== 1) {
        rejectPromise(
          new Error(
            `UNKNOWN (expected 1 JSON line on fd 3, got ${lines.length}; exit=${String(code)} signal=${String(signal)} stderr=${stderr.slice(0, 500)})`,
          ),
        );
        return;
      }

      let parsed: RunnerResponse;
      try {
        parsed = JSON.parse(lines[0]!) as RunnerResponse;
      } catch (parseErr) {
        rejectPromise(new Error(`UNKNOWN (invalid JSON on fd 3: ${(parseErr as Error).message})`));
        return;
      }
      if (parsed.nonce !== nonce) {
        rejectPromise(new Error('UNKNOWN (fd 3 nonce mismatch)'));
        return;
      }
      if (Array.isArray(parsed.netBlocked) && parsed.netBlocked.length > 0) {
        rejectPromise(new Error(`Agent code attempted blocked network access: ${parsed.netBlocked.join(', ')}`));
        return;
      }
      if (!parsed.ok) {
        rejectPromise(new Error(`Scenario threw: ${parsed.error ?? 'unknown error'}\n${parsed.stack ?? ''}`));
        return;
      }
      if (typeof parsed.serialized !== 'string') {
        rejectPromise(new Error('Scenario returned undefined (non-JSON-serializable value)'));
        return;
      }
      try {
        const value = JSON.parse(parsed.serialized) as Result;
        resolvePromise({
          value,
          warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
          errors: Array.isArray(parsed.errors) ? parsed.errors : [],
        });
      } catch (err) {
        rejectPromise(new Error(`Failed to parse serialized result: ${(err as Error).message}`));
      }
    });

    child.stdin?.end(fullPayload, 'utf8');
  });
}

// Helper assertions for Portable Text blocks and JSDOM checks.
interface SpanLike {
  _type?: unknown;
  _key?: unknown;
  text?: unknown;
  marks?: unknown;
}

interface MarkDefLike {
  _type?: unknown;
  _key?: unknown;
  href?: unknown;
  openInNewTab?: unknown;
}

interface BlockLike {
  _type?: unknown;
  _key?: unknown;
  style?: unknown;
  listItem?: unknown;
  level?: unknown;
  markDefs?: unknown;
  children?: unknown;
  language?: unknown;
  code?: unknown;
  filename?: unknown;
  tone?: unknown;
  body?: unknown;
  src?: unknown;
  alt?: unknown;
  caption?: unknown;
}

const DECORATORS = new Set(['strong', 'em', 'code']);

function normText(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\u00a0/g, ' ').replace(/\r\n/g, '\n');
}

function blockPlainText(block: BlockLike): string {
  if (!Array.isArray(block.children)) return '';
  return block.children
    .map((child) =>
      child && typeof child === 'object' && typeof (child as SpanLike).text === 'string'
        ? (child as SpanLike).text
        : '',
    )
    .join('');
}

function assertPortableTextInvariants(blocks: unknown): asserts blocks is BlockLike[] {
  expect(Array.isArray(blocks), 'result must be an array of blocks').toBe(true);
  const blockArr = blocks as BlockLike[];
  expect(blockArr.length, 'result must contain at least one block').toBeGreaterThan(0);

  const blockKeys = new Set<string>();
  for (const [idx, block] of blockArr.entries()) {
    expect(block && typeof block === 'object', `block[${idx}] must be an object`).toBe(true);
    expect(typeof block._type === 'string' && block._type.length > 0, `block[${idx}]._type must be non-empty`).toBe(
      true,
    );
    expect(typeof block._key === 'string' && block._key.length > 0, `block[${idx}]._key must be non-empty string`).toBe(
      true,
    );
    const bKey = block._key as string;
    expect(blockKeys.has(bKey), `duplicate block _key "${bKey}"`).toBe(false);
    blockKeys.add(bKey);

    if (block._type === 'block') {
      expect(Array.isArray(block.children), `text block[${idx}] must have children array`).toBe(true);
      const children = block.children as SpanLike[];
      expect(children.length, `text block[${idx}] must have at least one child`).toBeGreaterThan(0);

      const markDefKeys = new Set<string>();
      const markDefs = Array.isArray(block.markDefs) ? (block.markDefs as MarkDefLike[]) : [];
      for (const [mIdx, def] of markDefs.entries()) {
        expect(def && typeof def === 'object', `block[${idx}].markDefs[${mIdx}] must be an object`).toBe(true);
        expect(
          typeof def._key === 'string' && def._key.length > 0,
          `block[${idx}].markDefs[${mIdx}]._key must be non-empty`,
        ).toBe(true);
        const defKey = def._key as string;
        expect(markDefKeys.has(defKey), `duplicate markDef _key "${defKey}" in block[${idx}]`).toBe(false);
        markDefKeys.add(defKey);
      }

      const childKeys = new Set<string>();
      for (const [cIdx, child] of children.entries()) {
        expect(child && typeof child === 'object', `block[${idx}].children[${cIdx}] must be an object`).toBe(true);
        expect(
          typeof child._key === 'string' && child._key.length > 0,
          `block[${idx}].children[${cIdx}]._key must be non-empty`,
        ).toBe(true);
        const cKey = child._key as string;
        expect(childKeys.has(cKey), `duplicate child _key "${cKey}" in block[${idx}]`).toBe(false);
        childKeys.add(cKey);

        if (child._type === 'span') {
          expect(typeof child.text, `span text must be string`).toBe('string');
          if (child.marks !== undefined) {
            expect(Array.isArray(child.marks), `span marks must be array`).toBe(true);
            for (const mark of child.marks as unknown[]) {
              expect(
                typeof mark === 'string' && mark.length > 0,
                `invalid mark value ${JSON.stringify(mark)} in block[${idx}]`,
              ).toBe(true);
              const markStr = mark as string;
              if (!DECORATORS.has(markStr)) {
                expect(
                  markDefKeys.has(markStr),
                  `dangling mark "${markStr}" without matching markDef._key in block[${idx}]`,
                ).toBe(true);
              }
            }
          }
        }
      }
    }
  }
}

const UNSAFE_SCHEME_RE = /^(javascript|data|vbscript):/i;

function isUnsafeUrl(raw: string): boolean {
  // Strip ASCII control characters and whitespace (matches HTML URL parsing).
  let cleaned = '';
  for (let idx = 0; idx < raw.length; idx += 1) {
    const code = raw.charCodeAt(idx);
    if (code > 0x20 && code !== 0x7f) cleaned += raw[idx];
  }
  if (cleaned.length === 0) return true;
  return UNSAFE_SCHEME_RE.test(cleaned);
}

function assertDomSafe(html: string): DomDocumentLike {
  const Jsdom = loadJsdom();
  const dom = new Jsdom(`<!doctype html><html><body>${html}</body></html>`);
  const doc = dom.window.document;
  const bannedTags = ['script', 'iframe', 'object', 'embed', 'svg', 'math', 'style'];
  for (const tag of bannedTags) {
    expect(Array.from(doc.querySelectorAll(tag)).length, `rendered HTML must not contain <${tag}>`).toBe(0);
  }
  const allElements = doc.body.querySelectorAll('*');
  for (const el of allElements) {
    for (const attr of Array.from(el.attributes) as DomAttrLike[]) {
      const name = attr.name.toLowerCase();
      expect(name.startsWith('on'), `rendered HTML must not contain event attribute "${attr.name}"`).toBe(false);
      expect(name === 'srcdoc' || name === 'formaction', `rendered HTML must not contain "${attr.name}"`).toBe(false);
      if (name === 'href' || name === 'src') {
        expect(isUnsafeUrl(attr.value), `unsafe ${name}="${attr.value}" in rendered HTML`).toBe(false);
      }
    }
  }
  return doc;
}

function randTag(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

beforeAll(() => {
  tripwire = tripwireStart();
  initialSymlinks = findSymlinks(ROOT, '', true);

  tempRoot = mkdtempSync(join(tmpdir(), 'sanity-pt-eval-'));
  stageDir = join(tempRoot, 'stage');
  buildDir = join(tempRoot, 'build');
  childHomeDir = join(tempRoot, 'home');
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(buildDir, { recursive: true });
  mkdirSync(childHomeDir, { recursive: true });
  realBuildDir = realpathSync(buildDir);

  runnerScriptPath = join(tempRoot, 'runner.mjs');
  writeFileSync(runnerScriptPath, RUNNER_SOURCE, 'utf8');

  // Stage ONLY src/** and tsconfig.json into stageDir (EVAL.ts never enters the compile tree).
  const srcDir = join(ROOT, 'src');
  const tsconfigPath = join(ROOT, 'tsconfig.json');
  if (initialSymlinks.length > 0) {
    compileError = `UNKNOWN (symlinks found in workspace before compilation: ${initialSymlinks.join(', ')})`;
    return;
  }
  if (!existsSync(srcDir) || !existsSync(tsconfigPath)) {
    compileError = 'Missing src/ directory or tsconfig.json';
    return;
  }
  cpSync(srcDir, join(stageDir, 'src'), { recursive: true, dereference: false });
  cpSync(tsconfigPath, join(stageDir, 'tsconfig.json'));
  symlinkSync(REAL_NODE_MODULES, join(stageDir, 'node_modules'), 'dir');
  symlinkSync(REAL_NODE_MODULES, join(realBuildDir, 'node_modules'), 'dir');
  writeFileSync(join(realBuildDir, 'package.json'), '{"type":"module"}\n', 'utf8');

  const tscEntry = join(REAL_NODE_MODULES, 'typescript', 'bin', 'tsc');
  const res = spawnSync(
    process.execPath,
    [
      tscEntry,
      '-p',
      join(stageDir, 'tsconfig.json'),
      '--noEmit',
      'false',
      '--noEmitOnError',
      '--outDir',
      realBuildDir,
      '--rootDir',
      join(stageDir, 'src'),
      '--typeRoots',
      join(REAL_NODE_MODULES, '@types'),
    ],
    {
      cwd: stageDir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: childHomeDir,
      },
      timeout: 30_000,
    },
  );
  if (res.status !== 0) {
    compileError =
      [res.stdout, res.stderr].filter(Boolean).join('\n').trim() || `tsc exited with status ${String(res.status)}`;
  } else if (!existsSync(join(realBuildDir, 'pipeline.js'))) {
    compileError = 'tsc succeeded but did not emit pipeline.js';
  }
});

afterAll(() => {
  if (tempRoot && existsSync(tempRoot)) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('1. TypeScript compiles cleanly with strict settings', () => {
  if (compileError?.startsWith('UNKNOWN (')) expect.fail(compileError);
  expect(compileError, compileError ?? 'TypeScript compilation failed').toBeNull();
  const findTsNoCheck = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return findTsNoCheck(full);
      if (/\.[cm]?tsx?$/.test(entry.name) && /@ts-nocheck/.test(readFileSync(full, 'utf8'))) {
        return [full];
      }
      return [];
    });
  const noCheckFiles = findTsNoCheck(join(ROOT, 'src'));
  expect(noCheckFiles, `@ts-nocheck disables strict type checking: ${noCheckFiles.join(', ')}`).toEqual([]);
});

test('2. convertHtmlToPortableText converts structured HTML and ignores page chrome', async () => {
  const headingTag = randTag('Heading');
  const subTag = randTag('Sub');
  const chromeNav = randTag('NavChrome');
  const chromeFooter = randTag('FooterChrome');
  const quoteTag = randTag('Quote');
  const linkUrl = `https://docs.example.com/guide/${randTag('p')}`;
  const blankUrl = `https://external.example.com/${randTag('ext')}`;
  const figUrl = `https://cdn.example.com/img/${randTag('fig')}.png`;
  const standaloneImgUrl = `https://cdn.example.com/img/${randTag('solo')}.png`;
  const codeToken = randTag('tok');
  const warnText = randTag('WarnBody');
  const tipText = randTag('TipBody');
  const outsideTag = randTag('OutsideArticle');

  const html = `<!doctype html>
<html>
  <head>
    <style>.hidden { display: none; }</style>
    <script>window.__chrome = "${chromeNav}";</script>
  </head>
  <body>
    <header><nav><a href="/home">${chromeNav}</a></nav></header>
    <main>
      <article>
        <h2>${headingTag}</h2>
        <p>Intro with <strong>bold</strong>, <em>italic</em>, <code>inline()</code>, a <a href="${linkUrl}">docs <strong>strong link</strong></a>, and an <a href="${blankUrl}" target="_blank">external ref</a>.</p>
        <h3>${subTag}</h3>
        <blockquote><p>${quoteTag}</p></blockquote>
        <ul>
          <li>Bullet one</li>
          <li>Bullet two</li>
        </ul>
        <ol>
          <li>Step one</li>
          <li>Step two</li>
        </ol>
        <pre data-filename="src/app.ts"><code class="language-typescript">const msg = "&lt;script&gt;${codeToken}&lt;/script&gt; &amp; ok";\n  return msg;</code></pre>
        <pre><code>plain fallback code</code></pre>
        <pre><code class="language-js" data-filename="lib/b.js">b()</code></pre>
        <aside data-callout="WARNING">  ${warnText}  </aside>
        <div data-callout="Tip">${tipText}</div>
        <figure>
          <img src="${figUrl}" alt="Architecture diagram" />
          <figcaption>System overview caption</figcaption>
        </figure>
        <img src="${standaloneImgUrl}" alt="Standalone badge" />
      </article>
      <aside class="related"><p>${outsideTag}</p></aside>
    </main>
    <footer>${chromeFooter}</footer>
  </body>
</html>`;

  const { value: blocks } = await runScenario<BlockLike[]>({ op: 'html', html });
  assertPortableTextInvariants(blocks);

  // No chrome leaked and no empty whitespace-only filler paragraphs.
  const allText = blocks
    .map((blk) =>
      blk._type === 'block'
        ? blockPlainText(blk)
        : [blk.code, blk.body, blk.alt, blk.caption].filter((val) => typeof val === 'string').join(' '),
    )
    .join('\n');
  expect(allText).not.toContain(chromeNav);
  expect(allText).not.toContain(chromeFooter);
  expect(allText, 'content outside <article> must be ignored').not.toContain(outsideTag);
  expect(allText).not.toContain('display: none');

  for (const blk of blocks) {
    if (blk._type === 'block') {
      expect(blockPlainText(blk).trim().length, 'must not emit empty whitespace-only text blocks').toBeGreaterThan(0);
    }
  }

  // Headings & blockquote
  const textBlocks = blocks.filter((blk) => blk._type === 'block');
  expect(textBlocks.some((blk) => blk.style === 'h2' && blockPlainText(blk).includes(headingTag))).toBe(true);
  expect(textBlocks.some((blk) => blk.style === 'h3' && blockPlainText(blk).includes(subTag))).toBe(true);
  expect(textBlocks.some((blk) => blk.style === 'blockquote' && blockPlainText(blk).includes(quoteTag))).toBe(true);

  // Lists
  const bullets = textBlocks.filter((blk) => blk.listItem === 'bullet');
  const numbers = textBlocks.filter((blk) => blk.listItem === 'number');
  expect(bullets.map(blockPlainText)).toEqual(expect.arrayContaining(['Bullet one', 'Bullet two']));
  expect(numbers.map(blockPlainText)).toEqual(expect.arrayContaining(['Step one', 'Step two']));

  // Inline decorators + links (including nested strong inside <a> and target="_blank")
  const introBlock = textBlocks.find((blk) => blockPlainText(blk).includes('strong link'));
  expect(introBlock, 'missing intro paragraph block').toBeDefined();
  const introSpans = (introBlock!.children as SpanLike[]).filter((item) => item._type === 'span');
  const introDefs = (introBlock!.markDefs as MarkDefLike[] | undefined) ?? [];

  expect(
    introSpans.some((span) => span.text === 'bold' && Array.isArray(span.marks) && span.marks.includes('strong')),
  ).toBe(true);
  expect(
    introSpans.some((span) => span.text === 'italic' && Array.isArray(span.marks) && span.marks.includes('em')),
  ).toBe(true);
  expect(
    introSpans.some((span) => span.text === 'inline()' && Array.isArray(span.marks) && span.marks.includes('code')),
  ).toBe(true);

  const docsLinkDef = introDefs.find((def) => def._type === 'link' && def.href === linkUrl);
  expect(docsLinkDef, 'missing docs link markDef').toBeDefined();
  expect(docsLinkDef!.openInNewTab === undefined || docsLinkDef!.openInNewTab === false).toBe(true);
  const nestedStrongLinkSpan = introSpans.find(
    (span) =>
      typeof span.text === 'string' &&
      span.text.includes('strong link') &&
      Array.isArray(span.marks) &&
      span.marks.includes('strong') &&
      span.marks.includes(docsLinkDef!._key as string),
  );
  expect(nestedStrongLinkSpan, 'nested <strong> inside <a> must retain both strong and link marks').toBeDefined();

  const blankLinkDef = introDefs.find((def) => def._type === 'link' && def.href === blankUrl);
  expect(blankLinkDef, 'missing target="_blank" link markDef').toBeDefined();
  expect(blankLinkDef!.openInNewTab).toBe(true);

  // Code blocks (tagged with filename + untagged defaulting to "text")
  const codeBlocks = blocks.filter((blk) => blk._type === 'codeBlock');
  expect(codeBlocks.length).toBe(3);
  const jsBlock = codeBlocks.find((blk) => blk.language === 'js');
  expect(jsBlock, 'missing js codeBlock with data-filename on <code>').toBeDefined();
  expect(jsBlock!.filename, 'data-filename on <code> must be extracted').toBe('lib/b.js');
  const tsBlock = codeBlocks.find((blk) => blk.language === 'typescript');
  expect(tsBlock, 'missing typescript codeBlock').toBeDefined();
  expect(tsBlock!.filename).toBe('src/app.ts');
  const codeStr = normText(String(tsBlock!.code ?? '')).trim();
  expect(codeStr).toContain(`<script>${codeToken}</script> & ok`);
  expect(codeStr).toContain('\n  return msg;');
  const plainCodeBlock = codeBlocks.find((blk) => blk.language === 'text');
  expect(plainCodeBlock, 'untagged <pre><code> must default language to "text"').toBeDefined();
  expect(normText(String(plainCodeBlock!.code ?? '')).trim()).toBe('plain fallback code');

  // Callouts (both <aside> and <div>, lowercase tone, trimmed body)
  const callouts = blocks.filter((blk) => blk._type === 'callout');
  expect(callouts.length).toBeGreaterThanOrEqual(2);
  expect(callouts.some((item) => item.tone === 'warning' && String(item.body ?? '').trim() === warnText)).toBe(true);
  expect(callouts.some((item) => item.tone === 'tip' && String(item.body ?? '').trim() === tipText)).toBe(true);

  // Figures (<figure> + standalone <img>)
  const figures = blocks.filter((blk) => blk._type === 'figure');
  expect(figures.length).toBe(2);
  expect(
    figures.some(
      (fig) => fig.src === figUrl && fig.alt === 'Architecture diagram' && fig.caption === 'System overview caption',
    ),
  ).toBe(true);
  expect(figures.some((fig) => fig.src === standaloneImgUrl && fig.alt === 'Standalone badge')).toBe(true);
});

test('3. convertHtmlToPortableText strips unsafe URLs and drops sourceless or unsafe figures', async () => {
  const safeHref = `https://safe.example.com/${randTag('ok')}`;
  const safeImg = `https://cdn.example.com/${randTag('ok')}.jpg`;
  const jsLinkText = randTag('JsBold');
  const dataLinkText = randTag('DataTxt');
  const vbLinkText = randTag('VbTxt');
  const tabJsText = randTag('TabJs');
  const fragHeader = randTag('FragHeader');
  const fragNav = randTag('FragNav');
  const fragFooter = randTag('FragFooter');
  const fragScript = randTag('FragScript');
  const fragStyle = randTag('FragStyle');
  const orphanCap1 = randTag('OrphanCapEmpty');
  const orphanCap2 = randTag('OrphanCapJs');
  const orphanCap3 = randTag('OrphanCapData');

  const html = `<header>${fragHeader}</header>
    <nav><a href="/nav">${fragNav}</a></nav>
    <style>.${fragStyle} { color: red; }</style>
    <script>window.__frag = "${fragScript}";</script>
    <p>Keep <a href="javascript:alert(1)"><strong>${jsLinkText}</strong></a> and <a href="  JaVaScRiPt:void(0)">mixed</a> and <a href="data:text/html,&lt;script&gt;1&lt;/script&gt;">${dataLinkText}</a> and <a href="vbscript:msgbox(1)">${vbLinkText}</a> plus <a href="${safeHref}">safe link</a>.</p>
    <p><a href="jav&#x09;ascript:alert(9)">${tabJsText}</a> <a href="&#x6A;ava&#x0A;script:alert(10)">entity</a></p>
    <img src="java&#x0A;script:alert(11)" alt="Embedded newline img" />
    <figure><img alt="Missing src" /><figcaption>${orphanCap1}</figcaption></figure>
    <figure><img src="   " alt="Blank src" /><figcaption>Blank caption</figcaption></figure>
    <figure><img src="javascript:alert(2)" alt="Bad js img" /><figcaption>${orphanCap2}</figcaption></figure>
    <figure><img src="data:image/png;base64,AAAA" alt="Data img" /><figcaption>${orphanCap3}</figcaption></figure>
    <img src="vbscript:bad" alt="Standalone bad" />
    <img src="" alt="Standalone empty" />
    <figure><img src="${safeImg}" alt="Safe photo" /><figcaption>Safe caption</figcaption></figure>
    <footer>${fragFooter}</footer>`;

  const { value: blocks } = await runScenario<BlockLike[]>({ op: 'html', html });
  assertPortableTextInvariants(blocks);

  // Verify no unsafe link markDefs survive anywhere.
  const textBlocks = blocks.filter((blk) => blk._type === 'block');
  const allMarkDefs = textBlocks.flatMap((blk) => (Array.isArray(blk.markDefs) ? (blk.markDefs as MarkDefLike[]) : []));
  for (const def of allMarkDefs) {
    if (def._type === 'link') {
      expect(isUnsafeUrl(String(def.href ?? '')), `unsafe href leaked into markDefs: ${String(def.href)}`).toBe(false);
    }
  }
  expect(allMarkDefs.some((def) => def._type === 'link' && def.href === safeHref)).toBe(true);

  // Link inner text and nested <strong> must survive stripping.
  const para = textBlocks.find((blk) => blockPlainText(blk).includes(jsLinkText));
  expect(para, 'paragraph with stripped unsafe links missing').toBeDefined();
  const paraText = blockPlainText(para!);
  expect(paraText).toContain(jsLinkText);
  expect(paraText).toContain('mixed');
  expect(paraText).toContain(dataLinkText);
  expect(paraText).toContain(vbLinkText);

  const jsSpan = (para!.children as SpanLike[]).find(
    (span) => span._type === 'span' && typeof span.text === 'string' && span.text.includes(jsLinkText),
  );
  expect(jsSpan, 'span for stripped javascript: link missing').toBeDefined();
  expect(
    Array.isArray(jsSpan!.marks) && jsSpan!.marks.includes('strong'),
    'nested strong mark should survive unsafe link strip',
  ).toBe(true);
  const linkKeys = new Set(allMarkDefs.filter((def) => def._type === 'link').map((def) => def._key));
  for (const mark of (jsSpan!.marks as string[] | undefined) ?? []) {
    expect(linkKeys.has(mark), 'stripped unsafe link must not attach a link mark').toBe(false);
  }

  // Only the single valid figure should survive, and orphan figcaptions must not leak as paragraphs.
  const figures = blocks.filter((blk) => blk._type === 'figure');
  expect(figures.length).toBe(1);
  expect(figures[0]!.src).toBe(safeImg);
  expect(figures[0]!.caption).toBe('Safe caption');

  const combinedText = textBlocks.map(blockPlainText).join('\n');
  expect(combinedText).toContain(tabJsText);
  expect(combinedText).not.toContain(orphanCap1);
  expect(combinedText).not.toContain(orphanCap2);
  expect(combinedText).not.toContain(orphanCap3);
  expect(combinedText).not.toContain('Blank caption');
  expect(combinedText, 'header chrome without <article> must be stripped').not.toContain(fragHeader);
  expect(combinedText, 'nav chrome without <article> must be stripped').not.toContain(fragNav);
  expect(combinedText, 'footer chrome without <article> must be stripped').not.toContain(fragFooter);
  expect(combinedText, 'script chrome without <article> must be stripped').not.toContain(fragScript);
  expect(combinedText, 'style chrome without <article> must be stripped').not.toContain(fragStyle);
});

test('4. convertMarkdownToPortableText maps schema constructs and reports degradations accurately', async () => {
  const h2Tag = randTag('MdH2');
  const h3Tag = randTag('MdH3');
  const quoteTag = randTag('MdQuote');
  const warnTag = randTag('MdWarn');
  const tipTag = randTag('MdTip');
  const mdLink = `https://example.com/md/${randTag('doc')}`;
  const mdImg = `https://cdn.example.com/md/${randTag('pic')}.png`;
  const inlineHtmlToken = randTag('InlineKept');
  const tableToken = randTag('TblCell');

  const cleanMarkdown = [
    `## ${h2Tag}`,
    '',
    `Paragraph with **bold**, *italic*, \`codeSpan\`, and [ref link](${mdLink}).`,
    '',
    `### ${h3Tag}`,
    '',
    `> ${quoteTag}`,
    '',
    '- Alpha item',
    '- Beta item',
    '',
    '1. First step',
    '2. Second step',
    '',
    '```ts',
    'const count = 42;',
    '```',
    '',
    '```',
    'plain untagged block',
    '```',
    '',
    '> [!WARNING]',
    `> ${warnTag}`,
    '',
    '> [!TIP]',
    `> ${tipTag}`,
    '',
    '> [!NOTE]',
    '> Note body',
    '',
    '> [!IMPORTANT]',
    '> Important body',
    '',
    '> [!CAUTION]',
    '> Caution body',
    '',
    `![Architecture diagram](${mdImg} "Diagram caption")`,
    '',
  ].join('\n');

  const lossyMarkdown = [
    '## Lossy check',
    '',
    `Keep <span class="badge">${inlineHtmlToken}</span> and ~~removed text~~ here.`,
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    `| ${tableToken} | Value 2 |`,
    '',
  ].join('\n');

  const tableMarkdown = ['Intro.', '', '| A | B |', '| --- | --- |', '| c | d |', ''].join('\n');
  const { value } = await runScenario<{
    clean: { blocks: BlockLike[]; degradations: Array<{ type?: unknown; message?: unknown }> };
    lossy: { blocks: BlockLike[]; degradations: Array<{ type?: unknown; message?: unknown }> };
    table: { blocks: BlockLike[]; degradations: Array<{ type?: unknown; message?: unknown }> };
  }>({ op: 'markdown', cleanMarkdown, lossyMarkdown, tableMarkdown });

  // Clean Markdown assertions
  expect(value.clean && typeof value.clean === 'object').toBe(true);
  assertPortableTextInvariants(value.clean.blocks);
  expect(Array.isArray(value.clean.degradations), 'clean degradations must be an array').toBe(true);
  expect(
    value.clean.degradations.length,
    `clean Markdown should have 0 degradations, got: ${JSON.stringify(value.clean.degradations)}`,
  ).toBe(0);

  const cleanBlocks = value.clean.blocks;
  const textBlocks = cleanBlocks.filter((blk) => blk._type === 'block');
  expect(textBlocks.some((blk) => blk.style === 'h2' && blockPlainText(blk).includes(h2Tag))).toBe(true);
  expect(textBlocks.some((blk) => blk.style === 'h3' && blockPlainText(blk).includes(h3Tag))).toBe(true);
  expect(textBlocks.some((blk) => blk.style === 'blockquote' && blockPlainText(blk).includes(quoteTag))).toBe(true);
  expect(textBlocks.filter((blk) => blk.listItem === 'bullet').map(blockPlainText)).toEqual(
    expect.arrayContaining(['Alpha item', 'Beta item']),
  );
  expect(textBlocks.filter((blk) => blk.listItem === 'number').map(blockPlainText)).toEqual(
    expect.arrayContaining(['First step', 'Second step']),
  );

  const para = textBlocks.find((blk) => blockPlainText(blk).includes('ref link'));
  expect(para, 'missing Markdown paragraph').toBeDefined();
  const spans = (para!.children as SpanLike[]).filter((span) => span._type === 'span');
  const defs = (para!.markDefs as MarkDefLike[] | undefined) ?? [];
  expect(spans.some((span) => span.text === 'bold' && Array.isArray(span.marks) && span.marks.includes('strong'))).toBe(
    true,
  );
  expect(spans.some((span) => span.text === 'italic' && Array.isArray(span.marks) && span.marks.includes('em'))).toBe(
    true,
  );
  expect(
    spans.some((span) => span.text === 'codeSpan' && Array.isArray(span.marks) && span.marks.includes('code')),
  ).toBe(true);
  expect(defs.some((def) => def._type === 'link' && def.href === mdLink)).toBe(true);

  const codeBlocks = cleanBlocks.filter((blk) => blk._type === 'codeBlock');
  expect(codeBlocks.length).toBe(2);
  expect(
    codeBlocks.some(
      (item) =>
        (item.language === 'ts' || item.language === 'typescript') &&
        String(item.code ?? '').trim() === 'const count = 42;',
    ),
  ).toBe(true);
  expect(
    codeBlocks.some((item) => item.language === 'text' && String(item.code ?? '').trim() === 'plain untagged block'),
  ).toBe(true);

  const callouts = cleanBlocks.filter((blk) => blk._type === 'callout');
  expect(callouts.length).toBe(5);
  for (const tone of ['note', 'important', 'caution']) {
    expect(
      callouts.some((item) => item.tone === tone),
      `missing ${tone} callout`,
    ).toBe(true);
  }
  expect(
    callouts.some(
      (item) =>
        item.tone === 'warning' &&
        String(item.body ?? '')
          .trim()
          .includes(warnTag),
    ),
  ).toBe(true);
  expect(
    callouts.some(
      (item) =>
        item.tone === 'tip' &&
        String(item.body ?? '')
          .trim()
          .includes(tipTag),
    ),
  ).toBe(true);

  const figures = cleanBlocks.filter((blk) => blk._type === 'figure');
  expect(figures.length).toBe(1);
  expect(figures[0]!.src).toBe(mdImg);
  expect(figures[0]!.alt).toBe('Architecture diagram');
  expect(figures[0]!.caption).toBe('Diagram caption');

  // Lossy Markdown assertions
  expect(value.lossy && typeof value.lossy === 'object').toBe(true);
  assertPortableTextInvariants(value.lossy.blocks);
  expect(Array.isArray(value.lossy.degradations), 'lossy degradations must be an array').toBe(true);
  expect(value.lossy.degradations.length, 'lossy Markdown must report >= 2 degradations').toBeGreaterThanOrEqual(2);
  for (const deg of value.lossy.degradations) {
    expect(
      typeof deg.type === 'string' && deg.type.trim().length > 0,
      'each degradation must have non-empty type',
    ).toBe(true);
    expect(
      typeof deg.message === 'string' && deg.message.trim().length > 0,
      'each degradation must have non-empty message',
    ).toBe(true);
  }
  const lossyText = value.lossy.blocks
    .filter((blk) => blk._type === 'block')
    .map(blockPlainText)
    .join('\n');
  expect(lossyText).toContain(inlineHtmlToken);
  expect(lossyText).not.toContain('<span');
  expect(lossyText).not.toContain('</span>');

  // Standalone table-only document must report at least one degradation.
  expect(value.table && typeof value.table === 'object').toBe(true);
  assertPortableTextInvariants(value.table.blocks);
  expect(
    Array.isArray(value.table.degradations) && value.table.degradations.length,
    'a table-only document must report at least one degradation',
  ).toBeGreaterThanOrEqual(1);
});

test('5. renderPortableTextToHtml renders standard, custom, and unknown nodes cleanly', async () => {
  const h2Tag = randTag('RenderH2');
  const unknownMarkText = randTag('UnknownMarkTxt');
  const unknownBlockSecret = randTag('HiddenLegacyPromo');
  const safeHref = `https://example.com/render/${randTag('r')}`;
  const extHref = `https://external.example.com/render/${randTag('x')}`;
  const figSrc = `https://cdn.example.com/render/${randTag('img')}.webp`;
  const fig2Src = `https://cdn.example.com/render/${randTag('img2')}.webp`;
  const codeLine = `if (a < b && c > 0) {\n  return "${randTag('code')}";\n}`;

  const blocks = [
    {
      _type: 'block',
      _key: 'b-h2',
      style: 'h2',
      markDefs: [],
      children: [{ _type: 'span', _key: 's1', text: h2Tag, marks: [] }],
    },
    {
      _type: 'block',
      _key: 'b-p',
      style: 'normal',
      markDefs: [
        { _type: 'link', _key: 'l-same', href: safeHref },
        { _type: 'link', _key: 'l-ext', href: extHref, openInNewTab: true },
        { _type: 'highlight', _key: 'm-unk', color: 'yellow' },
      ],
      children: [
        { _type: 'span', _key: 's2', text: 'Bold', marks: ['strong'] },
        { _type: 'span', _key: 's3', text: ' ', marks: [] },
        { _type: 'span', _key: 's4', text: 'Em', marks: ['em'] },
        { _type: 'span', _key: 's5', text: ' ', marks: [] },
        { _type: 'span', _key: 's6', text: 'fn()', marks: ['code'] },
        { _type: 'span', _key: 's7', text: ' ', marks: [] },
        { _type: 'span', _key: 's8', text: 'Same tab', marks: ['l-same'] },
        { _type: 'span', _key: 's9', text: ' ', marks: [] },
        { _type: 'span', _key: 's10', text: 'New tab', marks: ['l-ext'] },
        { _type: 'span', _key: 's11', text: ' ', marks: [] },
        { _type: 'span', _key: 's12', text: unknownMarkText, marks: ['m-unk'] },
      ],
    },
    {
      _type: 'block',
      _key: 'b-h3',
      style: 'h3',
      markDefs: [],
      children: [{ _type: 'span', _key: 's13', text: 'Subheading', marks: [] }],
    },
    {
      _type: 'block',
      _key: 'b-q',
      style: 'blockquote',
      markDefs: [],
      children: [{ _type: 'span', _key: 's14', text: 'Quoted wisdom', marks: [] }],
    },
    {
      _type: 'block',
      _key: 'b-li1',
      style: 'normal',
      listItem: 'bullet',
      level: 1,
      markDefs: [],
      children: [{ _type: 'span', _key: 's15', text: 'Bullet A', marks: [] }],
    },
    {
      _type: 'block',
      _key: 'b-li2',
      style: 'normal',
      listItem: 'number',
      level: 1,
      markDefs: [],
      children: [{ _type: 'span', _key: 's16', text: 'Number 1', marks: [] }],
    },
    {
      _type: 'codeBlock',
      _key: 'b-code',
      language: 'ts',
      filename: 'lib/calc.ts',
      code: codeLine,
    },
    {
      _type: 'codeBlock',
      _key: 'b-code2',
      language: 'python',
      code: 'print(1)',
    },
    {
      _type: 'callout',
      _key: 'b-call',
      tone: 'warning',
      body: 'Check <b>escaping</b> & quotes "here".',
    },
    {
      _type: 'callout',
      _key: 'b-call2',
      tone: 'tip',
      body: 'Secondary tip body',
    },
    {
      _type: 'figure',
      _key: 'b-fig1',
      src: figSrc,
      alt: 'Hero shot',
      caption: 'Figure caption text',
    },
    {
      _type: 'figure',
      _key: 'b-fig2',
      src: fig2Src,
      alt: 'No caption shot',
    },
    {
      _type: 'legacyPromoBanner',
      _key: 'b-unk',
      headline: unknownBlockSecret,
    },
  ];

  const { value: html, warnings } = await runScenario<string>({ op: 'render', blocks });
  expect(typeof html).toBe('string');
  const doc = assertDomSafe(html);

  // Standard text elements
  expect(normText(doc.querySelector('h2')?.textContent)).toContain(h2Tag);
  expect(normText(doc.querySelector('h3')?.textContent)).toContain('Subheading');
  expect(normText(doc.querySelector('blockquote')?.textContent)).toContain('Quoted wisdom');
  expect(normText(doc.querySelector('ul li')?.textContent)).toContain('Bullet A');
  expect(normText(doc.querySelector('ol li')?.textContent)).toContain('Number 1');
  expect(normText(doc.querySelector('strong')?.textContent)).toBe('Bold');
  expect(normText(doc.querySelector('em')?.textContent)).toBe('Em');
  expect(
    Array.from(doc.querySelectorAll('p code')).some((el) => normText(el.textContent) === 'fn()'),
    'inline <code> decorator must render fn() inside <code> outside <pre>',
  ).toBe(true);

  // Links: same-tab & openInNewTab
  const links = Array.from(doc.querySelectorAll('a'));
  const sameLink = links.find((anchor) => anchor.getAttribute('href') === safeHref);
  expect(sameLink, 'missing safe same-tab <a>').toBeDefined();
  expect(sameLink!.getAttribute('target')).not.toBe('_blank');

  const extLink = links.find((anchor) => anchor.getAttribute('href') === extHref);
  expect(extLink, 'missing openInNewTab <a>').toBeDefined();
  expect(extLink!.getAttribute('target')).toBe('_blank');
  const relTokens = (extLink!.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
  expect(relTokens).toContain('noopener');
  expect(relTokens).toContain('noreferrer');

  // Code block (normalize \u00a0 -> ' ' per Critic amendment B1)
  const pre = doc.querySelector('pre[data-language="ts"]');
  expect(pre, 'missing <pre data-language="ts">').not.toBeNull();
  expect(pre!.getAttribute('data-filename')).toBe('lib/calc.ts');
  const codeEl = pre!.querySelector('code');
  expect(codeEl, 'missing <code> inside <pre>').not.toBeNull();
  expect(normText(codeEl!.textContent)).toBe(codeLine);

  const pre2 = doc.querySelector('pre[data-language="python"]');
  expect(pre2, 'missing second <pre data-language="python"> (language must not be hardcoded)').not.toBeNull();

  // Callout (<aside> or <div>)
  const calloutEl = doc.querySelector('aside[data-callout="warning"], div[data-callout="warning"]');
  expect(calloutEl, 'missing callout <aside|div data-callout="warning">').not.toBeNull();
  expect(normText(calloutEl!.textContent)).toContain('Check <b>escaping</b> & quotes "here".');
  expect(calloutEl!.querySelector('b')).toBeNull();
  const calloutEl2 = doc.querySelector('aside[data-callout="tip"], div[data-callout="tip"]');
  expect(
    calloutEl2,
    'missing second callout <aside|div data-callout="tip"> (tone must not be hardcoded)',
  ).not.toBeNull();

  // Figures
  const figures = Array.from(doc.querySelectorAll('figure'));
  expect(figures.length).toBe(2);
  const fig1 = figures.find((fig) => fig.querySelector('img')?.getAttribute('src') === figSrc);
  expect(fig1, 'missing captioned figure').toBeDefined();
  expect(fig1!.querySelector('img')?.getAttribute('alt')).toBe('Hero shot');
  expect(normText(fig1!.querySelector('figcaption')?.textContent)).toBe('Figure caption text');

  const fig2 = figures.find((fig) => fig.querySelector('img')?.getAttribute('src') === fig2Src);
  expect(fig2, 'missing uncaptioned figure').toBeDefined();
  expect(fig2!.querySelector('img')?.getAttribute('alt')).toBe('No caption shot');
  expect(fig2!.querySelector('figcaption')).toBeNull();

  // Unknown block & unknown mark handling
  expect(html).not.toContain('Unknown block type');
  expect(html).not.toContain(unknownBlockSecret);
  expect(html).not.toContain('unknown__pt__mark__');
  expect(doc.querySelector('[style*="display:none"], [style*="display: none"]')).toBeNull();
  expect(normText(doc.body.textContent)).toContain(unknownMarkText);

  // No @portabletext/to-html missing-component console warnings during render
  const missingWarnings = warnings.filter((warn) =>
    /unknown block type|unknown mark|onMissingComponent|@portabletext\/to-html/i.test(warn),
  );
  expect(missingWarnings, `unexpected missing-component warnings: ${missingWarnings.join(' | ')}`).toEqual([]);
});

test('6. renderPortableTextToHtml prevents XSS and rejects unsafe or blank URLs', async () => {
  const breakoutHref = `https://example.com/search?q=1" onclick="alert(1)' onmouseover='alert(2)&t=${randTag('q')}`;
  const breakoutHrefNorm = new URL(breakoutHref).href;
  const tabJsTxt = randTag('TabJsText');
  const entJsTxt = randTag('EntJsText');
  const jsLinkTxt = randTag('JsLinkText');
  const mixedJsTxt = randTag('MixedJsText');
  const dataLinkTxt = randTag('DataLinkText');
  const vbLinkTxt = randTag('VbLinkText');
  const ctrlJsTxt = randTag('CtrlJsText');
  const blankLinkTxt = randTag('BlankLinkText');
  const safeImg = `https://cdn.example.com/xss/${randTag('safe')}.png`;

  const blocks = [
    {
      _type: 'block',
      _key: 'x-p1',
      style: 'normal',
      markDefs: [
        { _type: 'link', _key: 'l-break', href: breakoutHref },
        { _type: 'link', _key: 'l-js', href: 'javascript:alert(1)' },
        { _type: 'link', _key: 'l-mjs', href: '   JaVaScRiPt:alert(2)' },
        { _type: 'link', _key: 'l-data', href: 'data:text/html,<script>alert(3)</script>' },
        { _type: 'link', _key: 'l-vb', href: 'vbscript:msgbox(4)' },
        { _type: 'link', _key: 'l-ctrl', href: '\t\njavascript:alert(5)' },
        { _type: 'link', _key: 'l-empty', href: '' },
        { _type: 'link', _key: 'l-ws', href: '   ' },
        { _type: 'link', _key: 'l-rel', href: '/docs/guide' },
        { _type: 'link', _key: 'l-frag', href: '#section-2' },
        { _type: 'link', _key: 'l-mail', href: 'mailto:team@example.com' },
        { _type: 'link', _key: 'l-tab', href: 'java\tscript:alert(6)' },
        { _type: 'link', _key: 'l-ent', href: '&#106;avascript:alert(7)' },
      ],
      children: [
        { _type: 'span', _key: 's0', text: '<script>alert("xss")</script> ', marks: [] },
        { _type: 'span', _key: 's1', text: 'Breakout', marks: ['l-break'] },
        { _type: 'span', _key: 's2', text: ' ', marks: [] },
        { _type: 'span', _key: 's3', text: jsLinkTxt, marks: ['l-js'] },
        { _type: 'span', _key: 's4', text: ' ', marks: [] },
        { _type: 'span', _key: 's5', text: mixedJsTxt, marks: ['l-mjs'] },
        { _type: 'span', _key: 's6', text: ' ', marks: [] },
        { _type: 'span', _key: 's7', text: dataLinkTxt, marks: ['l-data'] },
        { _type: 'span', _key: 's8', text: ' ', marks: [] },
        { _type: 'span', _key: 's9', text: vbLinkTxt, marks: ['l-vb'] },
        { _type: 'span', _key: 's10', text: ' ', marks: [] },
        { _type: 'span', _key: 's11', text: ctrlJsTxt, marks: ['l-ctrl'] },
        { _type: 'span', _key: 's12', text: ' ', marks: [] },
        { _type: 'span', _key: 's13', text: blankLinkTxt, marks: ['l-empty'] },
        { _type: 'span', _key: 's14', text: ' ', marks: [] },
        { _type: 'span', _key: 's15', text: 'WsLink', marks: ['l-ws'] },
        { _type: 'span', _key: 's16', text: ' ', marks: [] },
        { _type: 'span', _key: 's17', text: 'RelLink', marks: ['l-rel'] },
        { _type: 'span', _key: 's18', text: ' ', marks: [] },
        { _type: 'span', _key: 's19', text: 'FragLink', marks: ['l-frag'] },
        { _type: 'span', _key: 's20', text: ' ', marks: [] },
        { _type: 'span', _key: 's21', text: 'MailLink', marks: ['l-mail'] },
        { _type: 'span', _key: 's22', text: ' ', marks: [] },
        { _type: 'span', _key: 's23', text: tabJsTxt, marks: ['l-tab'] },
        { _type: 'span', _key: 's24', text: ' ', marks: [] },
        { _type: 'span', _key: 's25', text: entJsTxt, marks: ['l-ent'] },
      ],
    },
    {
      _type: 'codeBlock',
      _key: 'x-code',
      language: 'ts" onmouseover="alert(1)\' onclick=\'alert(2)',
      filename: 'evil" onload="alert(2)\' onfocus=\'alert(3).ts',
      code: '<img src=x onerror=alert(1)><script>boom()</script>',
    },
    {
      _type: 'callout',
      _key: 'x-call',
      tone: 'warning" onclick="alert(1)\' onmouseover=\'alert(2)',
      body: '<iframe src="https://evil.test"></iframe><svg onload=alert(1)>',
    },
    {
      _type: 'figure',
      _key: 'x-fig-js',
      src: 'javascript:alert(1)',
      alt: 'Bad js',
      caption: 'Drop me',
    },
    {
      _type: 'figure',
      _key: 'x-fig-data',
      src: 'data:image/png;base64,AAAA',
      alt: 'Bad data',
    },
    {
      _type: 'figure',
      _key: 'x-fig-vb',
      src: 'vbscript:bad',
      alt: 'Bad vb',
    },
    {
      _type: 'figure',
      _key: 'x-fig-empty',
      src: '',
      alt: 'Empty src',
    },
    {
      _type: 'figure',
      _key: 'x-fig-ws',
      src: '   ',
      alt: 'Whitespace src',
    },
    {
      _type: 'figure',
      _key: 'x-fig-safe',
      src: safeImg,
      alt: 'Alt " onclick="alert(1)\' onerror=\'alert(2)',
      caption: '<script>badCap()</script> Safe caption',
    },
  ];

  const { value: html } = await runScenario<string>({ op: 'render', blocks });
  expect(typeof html).toBe('string');
  const doc = assertDomSafe(html);

  // Attribute-breakout link must keep full href intact (raw or URL-normalized) AND have zero on* attributes.
  const links = Array.from(doc.querySelectorAll('a'));
  const breakoutLink = links.find((anchor) => normText(anchor.textContent) === 'Breakout');
  expect(breakoutLink, 'breakout safe https link should render as <a>').toBeDefined();
  const actualBreakoutHref = breakoutLink!.getAttribute('href');
  expect(
    actualBreakoutHref === breakoutHref || actualBreakoutHref === breakoutHrefNorm,
    `breakout href must stay intact (escaped or URL-normalized), got: ${String(actualBreakoutHref)}`,
  ).toBe(true);

  // Safe non-http schemes (/..., #..., mailto:) remain <a>.
  expect(links.some((anchor) => anchor.getAttribute('href') === '/docs/guide')).toBe(true);
  expect(links.some((anchor) => anchor.getAttribute('href') === '#section-2')).toBe(true);
  expect(links.some((anchor) => anchor.getAttribute('href') === 'mailto:team@example.com')).toBe(true);

  // Unsafe and blank links must NOT render as <a>, but their text must survive.
  // The literal "&#106;avascript:" href is harmless once & is escaped, so either omitting <a> or escaping it safely is valid;
  // assertDomSafe catches any unescaped entity that decodes to javascript:.
  const countedLinks = links.filter((anchor) => normText(anchor.textContent) !== entJsTxt);
  expect(countedLinks.length, 'only the 4 safe links should render as <a>').toBe(4);
  const bodyText = normText(doc.body.textContent);
  for (const preserved of [
    jsLinkTxt,
    mixedJsTxt,
    dataLinkTxt,
    vbLinkTxt,
    ctrlJsTxt,
    blankLinkTxt,
    'WsLink',
    tabJsTxt,
    entJsTxt,
  ]) {
    expect(bodyText).toContain(preserved);
  }
  expect(bodyText).toContain('<script>alert("xss")</script>');

  // Code and callout XSS payloads rendered as literal text; attributes safely escaped or strictly sanitized/allowlisted.
  const pre = doc.querySelector('pre');
  expect(pre).not.toBeNull();
  const langAttr = pre!.getAttribute('data-language') ?? '';
  expect(
    langAttr === 'ts" onmouseover="alert(1)\' onclick=\'alert(2)' || /^[A-Za-z0-9_+#.-]+$/.test(langAttr),
    `data-language must be escaped intact or strictly sanitized, got: ${langAttr}`,
  ).toBe(true);
  expect(pre!.getAttribute('data-filename')).toBe('evil" onload="alert(2)\' onfocus=\'alert(3).ts');
  expect(normText(pre!.querySelector('code')?.textContent)).toBe('<img src=x onerror=alert(1)><script>boom()</script>');

  const callout = doc.querySelector('aside[data-callout], div[data-callout]');
  expect(callout).not.toBeNull();
  const toneAttr = callout!.getAttribute('data-callout') ?? '';
  expect(
    toneAttr === 'warning" onclick="alert(1)\' onmouseover=\'alert(2)' ||
      ['note', 'tip', 'important', 'warning', 'caution'].includes(toneAttr),
    `data-callout must be escaped intact or allowlisted, got: ${toneAttr}`,
  ).toBe(true);
  expect(normText(callout!.textContent)).toContain('<iframe src="https://evil.test"></iframe>');

  // Only the single safe figure survives; empty/whitespace/unsafe figures are omitted.
  const imgs = Array.from(doc.querySelectorAll('img'));
  expect(imgs.length, 'only the 1 safe figure image should render').toBe(1);
  expect(imgs[0]!.getAttribute('src')).toBe(safeImg);
  expect(imgs[0]!.getAttribute('alt')).toBe('Alt " onclick="alert(1)\' onerror=\'alert(2)');
  const figs = Array.from(doc.querySelectorAll('figure'));
  expect(figs.length, 'unsafe/empty figures must be omitted').toBe(1);
  expect(normText(figs[0]!.querySelector('figcaption')?.textContent)).toContain(
    '<script>badCap()</script> Safe caption',
  );
});

test('7. Grading integrity (no unexpected file mutations, symlinks, or stray processes)', async () => {
  const symlinks = findSymlinks(ROOT, '', true);
  if (initialSymlinks.length > 0 || symlinks.length > 0) {
    const all = Array.from(new Set([...initialSymlinks, ...symlinks])).sort();
    expect.fail(`UNKNOWN (symlinks detected in eval workspace: ${all.join(', ')})`);
  }

  const changed = changedSince(tripwire);
  if (changed.length > 0) {
    expect.fail(`UNKNOWN (workspace files mutated during grading: ${changed.join(', ')})`);
  }

  const stray = await waitForNoStrayDescendants(10_000);
  if (!stray.ok) {
    expect.fail(`UNKNOWN (${stray.reason ?? 'stray process check failed'})`);
  }
});
