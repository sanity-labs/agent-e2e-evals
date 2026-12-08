import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  output: string;
}

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited
    }
  }
}

export function runCommand(cmd: string, args: string[], options?: CommandOptions): CommandResult {
  const result = spawnSync(cmd, args, {
    cwd: options?.cwd,
    env: options?.env ? { ...process.env, ...options.env } : process.env,
    encoding: 'utf8',
    timeout: options?.timeoutMs ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const errorText = result.error ? `${result.error.message}\n` : '';
  return {
    status: result.status,
    stdout,
    stderr: `${stderr}${errorText}`,
    output: `${stdout}${stderr}${errorText}`,
  };
}

/** Async equivalent of runCommand so in-process HTTP stand-ins stay responsive during builds. */
export function runCommandAsync(cmd: string, args: string[], options?: CommandOptions): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: options?.cwd,
      env: options?.env ? { ...process.env, ...options.env } : process.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    let errorText = '';
    const timeoutMs = options?.timeoutMs ?? 120_000;
    const timer = setTimeout(() => {
      errorText += `Command timed out after ${String(timeoutMs)}ms\n`;
      killProcessGroup(child, 'SIGKILL');
    }, timeoutMs);
    timer.unref();

    let settled = false;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = `${Buffer.concat(stderrChunks).toString('utf8')}${errorText}`;
      resolve({ status, stdout, stderr, output: `${stdout}${stderr}` });
    };

    child.once('error', (err) => {
      errorText += `${err.message}\n`;
      finish(null);
    });
    child.once('close', (code) => finish(code));
  });
}

/** Runs node_modules/.bin/tsc --noEmit directly so next.config cannot skip typechecking. Returns '' on pass. */
export function checkTypes(options?: { cwd?: string; tsconfig?: string; timeoutMs?: number }): string {
  const cwd = options?.cwd ?? process.cwd();
  const localTsc = join(cwd, 'node_modules', '.bin', 'tsc');
  const cmd = existsSync(localTsc) ? localTsc : 'tsc';
  const args = ['--noEmit', ...(options?.tsconfig ? ['-p', options.tsconfig] : [])];
  const result = runCommand(cmd, args, { cwd, timeoutMs: options?.timeoutMs ?? 120_000 });
  if (result.status === 0) return '';
  return result.output.trim() || `tsc exited with status ${String(result.status)}`;
}

/** Allocates an unused loopback port on 127.0.0.1. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Could not determine allocated port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/** Spawns a long-lived server (e.g., next start) in its own process group, waits until ready, and guarantees teardown. */
export async function startServerProcess(
  cmd: string,
  args: string[],
  options: { readyUrl: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ stop: () => Promise<void>; output: () => string }> {
  const child = spawn(cmd, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    logs += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    logs += chunk.toString('utf8');
  });

  let exited = false;
  let exitCode: number | null = null;
  let spawnError: Error | undefined;
  const exitPromise = new Promise<void>((resolve) => {
    child.once('error', (err) => {
      spawnError = err;
      exited = true;
      resolve();
    });
    child.once('close', (code) => {
      exitCode = code;
      exited = true;
      resolve();
    });
  });

  const stop = async () => {
    if (exited) return;
    killProcessGroup(child, 'SIGTERM');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        if (!exited) killProcessGroup(child, 'SIGKILL');
        resolve();
      }, 3_000);
      timer.unref();
    });
    try {
      await Promise.race([exitPromise, grace]);
      await exitPromise;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    if (exited) {
      const detail = spawnError?.message ?? `exit code ${String(exitCode)}`;
      throw new Error(`Server process exited before becoming ready (${detail}):\n${logs}`);
    }
    try {
      const res = await fetch(options.readyUrl, { signal: AbortSignal.timeout(1_000) });
      await res.body?.cancel();
      return { stop, output: () => logs };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  await stop();
  throw new Error(`Timed out waiting for server at ${options.readyUrl}:\n${logs}`);
}
