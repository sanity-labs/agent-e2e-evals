import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { runCommandAsync } from './process.ts';

describe('sanity-http-bridge', () => {
  test('rewrites api and apicdn hosts to local stand-in and preserves Request method and body', async () => {
    const seen: Array<{ method: string; url: string; kind: string | undefined; body: string }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          kind: req.headers['x-eval-host-kind'] as string | undefined,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const bridge = resolve('evals/_helpers/sanity-http-bridge.mjs');
      const script = [
        'const r1 = await fetch("https://abc12345.api.sanity.io/v2025-02-19/data/query/prod?query=1");',
        'const r2 = await fetch("https://abc12345.apicdn.sanity.io/v2025-02-19/data/query/prod?query=2");',
        'const req = new Request("https://abc12345.api.sanity.io/v2025-02-19/data/query/prod", {',
        '  method: "POST",',
        '  headers: { "content-type": "application/json" },',
        '  body: JSON.stringify({ query: "*[_type == \\"post\\"]" }),',
        '});',
        'const r3 = await fetch(req);',
        'if (!r1.ok || !r2.ok || !r3.ok) process.exit(1);',
      ].join('\n');
      const res = await runCommandAsync(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          NODE_OPTIONS: `--import=${bridge}`,
          EVAL_STANDIN_URL: `http://127.0.0.1:${port}`,
          EVAL_PROJECT_ID: 'abc12345',
        },
        timeoutMs: 10_000,
      });
      expect(res.status, res.output).toBe(0);
      expect(seen).toEqual([
        { method: 'GET', url: '/v2025-02-19/data/query/prod?query=1', kind: 'api', body: '' },
        { method: 'GET', url: '/v2025-02-19/data/query/prod?query=2', kind: 'cdn', body: '' },
        {
          method: 'POST',
          url: '/v2025-02-19/data/query/prod',
          kind: 'api',
          body: '{"query":"*[_type == \\"post\\"]"}',
        },
      ]);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});
