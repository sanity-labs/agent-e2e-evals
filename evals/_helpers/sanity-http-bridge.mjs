/**
 * Node --import hook that rewrites HTTPS requests targeting `<EVAL_PROJECT_ID>.api.sanity.io`
 * and `<EVAL_PROJECT_ID>.apicdn.sanity.io` to the plain-HTTP local stand-in at `EVAL_STANDIN_URL`,
 * tagging each request with `x-eval-host-kind: api | cdn`. Avoids TLS MITM proxies and DER certs.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';

const target = process.env.EVAL_STANDIN_URL;
const projectId = process.env.EVAL_PROJECT_ID;

if (target && projectId) {
  const apiHost = `${projectId}.api.sanity.io`;
  const cdnHost = `${projectId}.apicdn.sanity.io`;
  const targetOrigin = new URL(target).origin;
  const kindOf = (host) => (host === cdnHost ? 'cdn' : host === apiHost ? 'api' : null);

  const origFetch = globalThis.fetch;
  globalThis.fetch = function bridgedFetch(input, init) {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (typeof raw === 'string') {
      try {
        const parsed = new URL(raw);
        const kind = kindOf(parsed.hostname);
        if (kind) {
          const headers = new Headers(input instanceof Request ? input.headers : undefined);
          if (init?.headers) new Headers(init.headers).forEach((val, key) => headers.set(key, val));
          headers.set('x-eval-host-kind', kind);
          const url = `${targetOrigin}${parsed.pathname}${parsed.search}`;
          if (input instanceof Request) {
            const body = init?.body !== undefined ? init.body : input.body;
            const reqInit = {
              method: init?.method ?? input.method,
              signal: init?.signal ?? input.signal,
              ...init,
              ...(body !== null && body !== undefined ? { body, duplex: 'half' } : {}),
              headers,
            };
            return origFetch(new Request(url, reqInit));
          }
          return origFetch(url, { ...init, headers });
        }
      } catch {}
    }
    return origFetch.call(this, input, init);
  };

  try {
    const undici = createRequire(join(process.cwd(), 'package.json'))('undici');
    for (const Proto of [undici.Agent?.prototype, undici.EnvHttpProxyAgent?.prototype]) {
      if (!Proto?.dispatch) continue;
      const orig = Proto.dispatch;
      Proto.dispatch = function bridgedDispatch(opts, handler) {
        const rawOrigin =
          opts?.origin instanceof URL ? opts.origin.href : typeof opts?.origin === 'string' ? opts.origin : null;
        if (rawOrigin) {
          try {
            const kind = kindOf(new URL(rawOrigin).hostname);
            if (kind) {
              const headers = Array.isArray(opts.headers)
                ? [...opts.headers, 'x-eval-host-kind', kind]
                : { ...opts.headers, 'x-eval-host-kind': kind };
              return orig.call(this, { ...opts, origin: targetOrigin, headers }, handler);
            }
          } catch {}
        }
        return orig.call(this, opts, handler);
      };
    }
  } catch {}
}
