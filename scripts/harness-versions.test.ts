/**
 * Every harness CLI is pinned to an exact npm version in experiments/lib/harness-versions.ts,
 * every experiment config carries its harness pin, and every @vercel/agent-eval adapter honours
 * agentOptions.cliPackage when installing it.
 */
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '@vercel/agent-eval';
import { expect, test } from 'vitest';
import { HARNESS_CLI_PACKAGES } from '../experiments/lib/harness-versions.ts';
import { nativeExperiment } from '../experiments/lib/native.ts';
import { openRouterExperiment } from '../experiments/lib/openrouter.ts';

const root = resolve(import.meta.dirname, '..');
const agents = join(
  dirname(createRequire(import.meta.url).resolve('@vercel/agent-eval/package.json')),
  'dist/lib/agents',
);
const load = (file: string) => import(pathToFileURL(join(agents, file)).href);
const { createClaudeCodeDefinition } = await load('claude-code/agent.js');
const { createCodexDefinition } = await load('codex/agent.js');
const { createOpenCodeDefinition } = await load('opencode/agent.js');

const EXACT_PIN = /^(@[^/\s]+\/)?[^@\s]+@\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/;

test('every harness CLI pin is an exact npm package@version spec', () => {
  for (const [harness, spec] of Object.entries(HARNESS_CLI_PACKAGES)) {
    expect(spec, harness).toMatch(EXACT_PIN);
  }
});

test('experiment factories pass the pinned cliPackage for every harness', () => {
  const claude = nativeExperiment({ harness: 'claude-code', model: 'anthropic/claude-haiku-5.5' });
  const codex = nativeExperiment({ harness: 'codex', model: 'openai/gpt-6.1-terra' });
  const opencode = openRouterExperiment({ model: 'google/gemini-4-hydrogen' });

  expect(claude.agentOptions?.cliPackage).toBe(HARNESS_CLI_PACKAGES['claude-code']);
  expect(codex.agentOptions?.cliPackage).toBe(HARNESS_CLI_PACKAGES.codex);
  expect(opencode.agentOptions?.cliPackage).toBe(HARNESS_CLI_PACKAGES.opencode);
});

test('every experiment config in experiments/ pins its harness CLI version', async () => {
  const experimentsDir = join(root, 'experiments');
  const files = readdirSync(experimentsDir)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .sort();
  expect(files.length).toBeGreaterThan(0);

  for (const file of files) {
    const config = await loadConfig(join(experimentsDir, file));
    const cliPackage = config.agentOptions?.cliPackage;
    expect(typeof cliPackage, file).toBe('string');
    expect(cliPackage, file).toMatch(EXACT_PIN);
  }
});

test.each([
  ['claude-code', () => createClaudeCodeDefinition({ useVercelAiGateway: true }), '@anthropic-ai/claude-code'],
  ['codex', () => createCodexDefinition({ useVercelAiGateway: true }), '@openai/codex'],
  ['opencode', () => createOpenCodeDefinition(), 'opencode-ai'],
] as const)(
  '%s adapter installs agentOptions.cliPackage and falls back to %s when omitted',
  (harness, create, fallback) => {
    const def = create();
    const pinnedSteps = def.install({ agentOptions: { cliPackage: HARNESS_CLI_PACKAGES[harness] } });
    expect(pinnedSteps).toContainEqual(
      expect.objectContaining({ cmd: 'npm', args: ['install', '-g', HARNESS_CLI_PACKAGES[harness]] }),
    );

    const defaultSteps = def.install({});
    expect(defaultSteps).toContainEqual(expect.objectContaining({ cmd: 'npm', args: ['install', '-g', fallback] }));
  },
);

test('opencode binaryUrl still overrides cliPackage when both are set', () => {
  const def = createOpenCodeDefinition();
  const steps = def.install({
    agentOptions: { cliPackage: HARNESS_CLI_PACKAGES.opencode, binaryUrl: 'https://example.test/opencode' },
  });
  expect(steps).not.toContainEqual(
    expect.objectContaining({ cmd: 'npm', args: ['install', '-g', expect.any(String)] }),
  );
  expect(steps).toContainEqual(
    expect.objectContaining({ cmd: 'bash', args: ['-c', expect.stringContaining('https://example.test/opencode')] }),
  );
});
