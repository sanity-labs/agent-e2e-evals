/**
 * Pinned harness CLI npm packages installed inside each eval sandbox.
 *
 * Pinning keeps every attempt in a batch on the same harness build. Bump pins
 * at the start of a batch (never mid-batch), then re-run `pnpm test` and a
 * key-leak check before publishing results from the new version.
 */
export const HARNESS_CLI_PACKAGES = {
  'claude-code': '@anthropic-ai/claude-code@2.1.322',
  codex: '@openai/codex@0.167.0',
  opencode: 'opencode-ai@1.19.6',
} as const;
