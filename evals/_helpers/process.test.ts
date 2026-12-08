import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { checkTypes, freePort, runCommand, runCommandAsync, startServerProcess } from './process.ts';

const dirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-helper-proc-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('process helper', () => {
  test('runCommand captures stdout, stderr, exit status, and env overrides', () => {
    const result = runCommand(process.execPath, ['-e', 'console.log(process.env.EVAL_MARK); console.error("warn");'], {
      env: { EVAL_MARK: 'hello-helper' },
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('hello-helper');
    expect(result.stderr.trim()).toBe('warn');
    expect(result.output).toContain('hello-helper');
    expect(result.output).toContain('warn');
  });

  test('runCommandAsync keeps the event loop responsive for in-process servers and enforces timeouts', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('from-parent');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');

    try {
      const result = await runCommandAsync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const res = await fetch('http://127.0.0.1:${address.port}/'); console.log(await res.text(), process.env.EVAL_ASYNC); console.error('async-err');`,
        ],
        { env: { EVAL_ASYNC: 'ok' } },
      );
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('from-parent ok');
      expect(result.stderr.trim()).toBe('async-err');
      expect(result.output).toContain('from-parent ok');
      expect(result.output).toContain('async-err');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const timedOut = await runCommandAsync(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
      timeoutMs: 250,
    });
    expect(timedOut.status).not.toBe(0);
    expect(timedOut.stderr).toContain('timed out');
  });

  test('checkTypes resolves local node_modules/.bin/tsc and reports TypeScript errors', () => {
    const dir = makeTempDir();
    const binDir = join(dir, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    const rootTsc = join(import.meta.dirname, '..', '..', 'node_modules', '.bin', 'tsc');
    symlinkSync(rootTsc, join(binDir, 'tsc'));

    const okConfig = join(dir, 'tsconfig.ok.json');
    const badConfig = join(dir, 'tsconfig.bad.json');
    writeFileSync(join(dir, 'ok.ts'), 'export const answer: number = 42;\n');
    writeFileSync(join(dir, 'bad.ts'), 'export const answer: number = "not-a-number";\n');
    writeFileSync(okConfig, JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: ['ok.ts'] }));
    writeFileSync(badConfig, JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: ['bad.ts'] }));

    expect(checkTypes({ cwd: dir, tsconfig: okConfig })).toBe('');
    expect(checkTypes({ cwd: dir, tsconfig: badConfig })).toContain('TS2322');
  });

  test('freePort allocates a bindable unused loopback port', async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65_536);
  });

  test('startServerProcess waits until ready and tears down cleanly', async () => {
    const port = await freePort();
    const serverScript = [
      "import { createServer } from 'node:http';",
      'const server = createServer((_req, res) => { res.end("ok"); });',
      `server.listen(${port}, '127.0.0.1', () => console.log('ready:${port}'));`,
    ].join('\n');
    const proc = await startServerProcess(process.execPath, ['--input-type=module', '-e', serverScript], {
      readyUrl: `http://127.0.0.1:${port}/health`,
      timeoutMs: 10_000,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
      expect(proc.output()).toContain(`ready:${port}`);
    } finally {
      await proc.stop();
    }
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });

  test('startServerProcess rejects promptly if process exits early', async () => {
    const port = await freePort();
    await expect(
      startServerProcess(process.execPath, ['-e', 'console.error("boom"); process.exit(2);'], {
        readyUrl: `http://127.0.0.1:${port}/`,
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/exited before becoming ready.*boom/s);
  });
});
