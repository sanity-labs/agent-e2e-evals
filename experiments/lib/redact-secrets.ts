import { basename } from 'node:path';
import type { EvalRunData, RunCompleteHook } from '@vercel/agent-eval';
import mapObject from 'map-obj';

const SECRET_ENV_VARS = [
  'AI_GATEWAY_API_KEY',
  'OPENROUTER_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'CURSOR_API_KEY',
  'SANITY_AUTH_TOKEN',
  'SANITY_API_READ_TOKEN',
  'SANITY_API_WRITE_TOKEN',
  'SANITY_EVAL_DEV_TOKEN',
  'SANITY_EVAL_READ_TOKEN',
  'SANITY_EVAL_WRITE_TOKEN',
  'VERCEL_TOKEN',
];

/** Replaces known secrets (read from the environment at call time) with [REDACTED]. */
export function scrubSecrets(value: string): string {
  const secrets = SECRET_ENV_VARS.map((name) => process.env[name]).filter((secret): secret is string =>
    Boolean(secret),
  );
  if (secrets.length === 0) return value;
  return value.replaceAll(new RegExp(secrets.map((secret) => RegExp.escape(secret)).join('|'), 'g'), '[REDACTED]');
}

/** @vercel/agent-eval hook to redact secrets before results are written to disk. */
export const redactSecrets: RunCompleteHook = ({ config, runData, fixture }) => {
  // If copyFiles isn't needed, reduce RAM usage by stripping file contents from the results
  if (config.copyFiles === 'none') {
    runData.generatedFiles = {};
    runData.deletedFiles = [];
  } else {
    // Only the starter and the Function task save files (scripts/run.ts): the starter keeps its app/
    // changes, the Function task all its changed files. Env files are dropped outright: their bytes
    // are Buffers, which the string scrubber below never reads.
    // Artifact hygiene only, not a guarantee that saved source holds no secret.
    const scope = fixture.name === 'sanity-nextjs-starter' ? 'app/' : '';
    const keep = (filePath: string) => filePath.startsWith(scope) && !basename(filePath).startsWith('.env');
    runData.generatedFiles = Object.fromEntries(
      Object.entries(runData.generatedFiles ?? {}).filter(([filePath]) => keep(filePath)),
    );
    runData.deletedFiles = (runData.deletedFiles ?? []).filter(keep);
  }

  return mapObject(
    runData as unknown as Record<string, unknown>,
    (key, value) => [key, typeof value === 'string' ? scrubSecrets(value) : value],
    { deep: true },
  ) as unknown as EvalRunData;
};
