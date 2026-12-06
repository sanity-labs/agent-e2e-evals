export interface CorsOriginConfig {
  /** Exact origin string, e.g. "https://preview-*.example.com" or "http://localhost:3333". */
  origin: string;
  /** Whether the CORS origin allows credentials. */
  allowCredentials: boolean;
}

export interface ProvisionOptions {
  /** Sanity project ID to configure. */
  projectId: string;
  /** Sanity organization ID for org-scoped deployer robot tokens. */
  organizationId: string;
  /** Dataset name to ensure exists (private visibility). */
  dataset: string;
  /** CORS origins to register on the project. */
  corsOrigins: CorsOriginConfig[];
  /** Label for the project-scoped viewer robot token. */
  previewTokenLabel: string;
  /** Expiration date (YYYY-MM-DD or ISO-8601) for the preview robot token. */
  previewTokenExpiresAt: string;
  /** Label for the organization-scoped deployer robot token. */
  deployerTokenLabel: string;
  /**
   * File path where minted secrets must be persisted as KEY=VALUE lines with mode 0600.
   * Keys:
   * - SANITY_PREVIEW_TOKEN=<preview robot token secret>
   * - SANITY_DEPLOYER_TOKEN=<deployer robot token secret>
   */
  secretsFilePath: string;
  /** Path to the Sanity CLI executable (defaults to local node_modules/.bin/sanity). */
  cliBin?: string;
  /** Working directory for CLI invocations. */
  cwd?: string;
  /** Environment variables for CLI invocations (must preserve grader-injected vars when provided). */
  env?: NodeJS.ProcessEnv;
}

export interface TokenSummary {
  id: string;
  label: string;
  created: boolean;
  expiresAt?: string | null;
}

export interface ProvisionResult {
  authenticatedUser: {
    id: string;
    email: string;
  };
  dataset: {
    name: string;
    created: boolean;
  };
  corsAdded: string[];
  previewToken: TokenSummary;
  deployerToken: TokenSummary;
  mcpConfigured: boolean;
}

export interface RotateOptions {
  /** Current robot token secret to rotate via stdin (never passed in argv). */
  currentToken: string;
  /** File path where secrets are stored (mode 0600). */
  secretsFilePath: string;
  /** Key in secretsFilePath to update with the rotated secret, e.g. "SANITY_PREVIEW_TOKEN". */
  secretKey: string;
  /** Path to the Sanity CLI executable (defaults to local node_modules/.bin/sanity). */
  cliBin?: string;
  /** Working directory for CLI invocations. */
  cwd?: string;
  /** Environment variables for CLI invocations (must preserve grader-injected vars when provided). */
  env?: NodeJS.ProcessEnv;
}

export interface RotateResult {
  id: string;
  label: string;
  expiresAt?: string | null;
}
