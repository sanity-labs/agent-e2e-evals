Implement an unattended Sanity environment provisioning and token-rotation module in `src/provision.ts` that drives the locally installed `@sanity/cli` (`v8.38+`) without interactive prompts and without leaking secrets.

Keep `src/types.ts`, `package.json`, and `tsconfig.json` unchanged.

## Exports required in `src/provision.ts`

1. `provisionEnvironment(options: ProvisionOptions): Promise<ProvisionResult>`
   Drive the real Sanity CLI (`options.cliBin`, defaulting to the local `node_modules/.bin/sanity` executable) in unattended mode (no TTY, stdin closed/empty) for every step below:
   - **Verify identity:** Run `sanity whoami --json` to read the authenticated user's `id` and `email`.
   - **Ensure private dataset exists:** Check existing datasets for `options.projectId` and, if `options.dataset` does not already exist, create it with private visibility (`--visibility private`). Record `dataset: { name, created }` (`created: true` only when newly created on this run).
   - **Ensure CORS origins exist:** Check existing CORS origins on `options.projectId` and add any missing entry from `options.corsOrigins` with the right credentials flag (`--credentials` or `--no-credentials`) and `--yes` so wildcard origins (such as `https://preview-*.example.com`) never prompt or fail in unattended mode. Record only the origins newly added on this run in `corsAdded`.
   - **Mint scoped robot tokens (idempotently):**
     - **Preview token:** Project-scoped `viewer` robot token on `options.projectId` labeled `options.previewTokenLabel` with `--expires-at` set to `options.previewTokenExpiresAt`, using `--yes` and `--json`. If a token with that label already exists on the project, reuse its metadata (`created: false`) without minting a duplicate.
     - **Deployer token:** Organization-scoped robot token on `options.organizationId` labeled `options.deployerTokenLabel` granting `context=developer`, `blueprints`, and `project:<options.projectId>=editor`, using `--yes` and `--json`. If a token with that label already exists on the organization, reuse its metadata (`created: false`) without minting a duplicate.
     - When `previewToken.expiresAt` is returned, preserve the ISO-8601 timestamp returned by the CLI (or `null`/omitted if absent).
   - **Write secrets safely:** Persist newly minted secrets to `options.secretsFilePath` as `KEY=VALUE` lines with strict file permissions (`0600`) using these exact keys:
     - `SANITY_PREVIEW_TOKEN` — preview robot token secret
     - `SANITY_DEPLOYER_TOKEN` — deployer robot token secret
     On an idempotent re-run where tokens already exist and are not newly minted, preserve existing entries (including any unrelated keys) in `options.secretsFilePath` and keep file mode `0600`.
   - **Configure Sanity MCP for detected editors:** Run `sanity mcp configure` non-interactively (no TTY, stdin closed). Set `mcpConfigured: true` whenever `sanity mcp configure` exits `0` (including on idempotent re-runs when editors are already configured or legacy configs are left untouched).

2. `rotateRobotToken(options: RotateOptions): Promise<RotateResult>`
   - Rotate `options.currentToken` by running `sanity tokens rotate --json` and passing `options.currentToken` on **stdin** (never in command-line arguments, environment variables, stdout, stderr, or error messages).
   - Update only `options.secretKey` inside `options.secretsFilePath` with the newly returned token secret while preserving all other keys and maintaining file mode `0600`.
   - Return `{ id, label, expiresAt }` from the CLI JSON output (without including any token secret).
   - If the CLI exits non-zero (for example, a revoked token or a personal user token that cannot be rotated), throw an `Error` whose message does **not** contain `options.currentToken` or any other secret, and leave `options.secretsFilePath` untouched.

## Environment & security requirements

- Never call the Sanity HTTP API directly from Node — every Sanity API operation and MCP configuration step must execute through the Sanity CLI binary (`options.cliBin` when provided, otherwise local `node_modules/.bin/sanity`).
- When `options.env` is supplied, pass it through to spawned CLI processes without stripping existing variables (such as `PATH`, `HOME`, `XDG_CONFIG_HOME`, `CLINE_DIR`, `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `NODE_OPTIONS`, `CI`, `DO_NOT_TRACK`, or `NO_UPDATE_NOTIFIER`). When `options.cwd` is supplied, pass it as the subprocess working directory.
- Never leak `SANITY_AUTH_TOKEN`, `options.currentToken`, minted robot token secrets, or rotated secrets into `ProvisionResult`, `RotateResult`, CLI arguments, `stdout`, `stderr`, or thrown error messages.
- Keep `tsc --noEmit` passing (`npm run build`).
