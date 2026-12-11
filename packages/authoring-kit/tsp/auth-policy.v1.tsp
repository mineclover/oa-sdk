// Canonical TypeSpec SSOT contract for Universal Surface Authentication & Gateway Policy (`oa-auth-policy/v1`).

/** Canonical AuthPolicySpec format discriminator literal. */
alias AuthPolicyFormat = "oa-auth-policy/v1";

/** Target runtime surface governed by the auth policy. */
alias AuthSurfaceKind = "filesystem" | "mcp" | "cli" | "acp" | "vault" | "studio" | "gateway";

/** Credential transport or verification scheme. */
alias AuthSchemeKind = "bearer" | "api-key" | "signed-token" | "env" | "custom";

/** Policy enforcement mode (default: enforce fail-closed). */
alias AuthDecisionMode = "enforce" | "audit-only";

/** Permitted operations on the filesystem surface. */
alias AuthFilesystemOperation = "read" | "write" | "delete" | "list" | "scan";

/** Permitted operations on the MCP 2026-07-28 surface. */
alias AuthMcpOperation = "connect" | "tools-list" | "tools-call" | "resources-list" | "resources-read";

/** Permitted operations on the CLI subprocess surface. */
alias AuthCliOperation = "exec" | "inspect";

/** Permitted operations on the ACP v2 surface. */
alias AuthAcpOperation = "initialize" | "session-create" | "session-resume" | "prompt" | "cancel" | "close";

/** Permitted operations on the Spec Vault surface. */
alias AuthVaultOperation = "health" | "read" | "write" | "cas-ref" | "admin";

/** Permitted operations on the Studio orchestration surface. */
alias AuthStudioOperation = "read" | "execute" | "hitl-resume" | "proxy" | "admin";

/** Maximum allowed workspace isolation level. */
alias AuthWorkspacePolicyLevel = "read-only" | "isolated-write" | "workspace-write";

@doc("Filesystem path ACL and byte limit policy for a principal")
model AuthFilesystemPolicy {
  @doc("Allowed relative glob patterns (e.g. 'docs/**', 'schemas/*.json')")
  allowPaths?: string[];

  @doc("Explicitly denied relative glob patterns (always takes precedence over allowPaths)")
  denyPaths?: string[];

  @doc("Allowed filesystem operations")
  operations?: AuthFilesystemOperation[];

  @doc("Maximum workspace write isolation ceiling")
  workspacePolicy?: AuthWorkspacePolicyLevel;

  @doc("Optional maximum bytes per single file read")
  @minValue(1)
  maxReadBytes?: int64;

  @doc("Optional maximum bytes per single file write")
  @minValue(1)
  maxWriteBytes?: int64;
}

@doc("MCP 2026-07-28 server, tool, and resource ACL for a principal")
model AuthMcpPolicy {
  @doc("Allowed MCP server IDs (e.g. 'novel-mcp', 'agent-catalog')")
  allowServers?: string[];

  @doc("Allowed MCP tool names or glob patterns")
  allowTools?: string[];

  @doc("Explicitly denied MCP tool names or glob patterns (takes precedence)")
  denyTools?: string[];

  @doc("Allowed MCP resource URI patterns")
  allowResources?: string[];

  @doc("Allowed MCP operations")
  operations?: AuthMcpOperation[];
}

@doc("CLI subprocess execution binary, subcommand, cwd, and environment ACL")
model AuthCliPolicy {
  @doc("Allowed CLI binary identifiers (e.g. 'writing-cli', 'oa-authoring')")
  allowBinaries?: string[];

  @doc("Explicitly denied CLI binary identifiers (takes precedence)")
  denyBinaries?: string[];

  @doc("Allowed leading subcommand tokens (e.g. 'scan', 'ledger', 'verify')")
  allowSubcommands?: string[];

  @doc("Forbidden argument regex or substring patterns blocked fail-closed")
  denyArgPatterns?: string[];

  @doc("Allowed working directory roots (relative or canonical)")
  allowCwds?: string[];

  @doc("Environment variable names permitted to pass into child CLI processes")
  allowEnvKeys?: string[];

  @doc("Allowed CLI operations")
  operations?: AuthCliOperation[];
}

@doc("ACP v2 session, agent, and workspace ceiling ACL")
model AuthAcpPolicy {
  @doc("Allowed professional agent IDs (e.g. 'AGENT-ARCHITECTURE-REVIEWER')")
  allowAgents?: string[];

  @doc("Allowed ACP v2 lifecycle operations")
  operations?: AuthAcpOperation[];

  @doc("Maximum allowed workspacePolicy ceiling for sessions created by this principal")
  maxWorkspacePolicy?: AuthWorkspacePolicyLevel;
}

@doc("Spec Vault tenant, ref, and operation ACL")
model AuthVaultPolicy {
  @doc("Allowed multi-tenant vault keys (X-Vault-Key)")
  allowVaultKeys?: string[];

  @doc("Allowed git-like ref patterns (e.g. 'main', 'draft/*', 'tags/*')")
  allowRefs?: string[];

  @doc("Explicitly denied ref patterns (takes precedence)")
  denyRefs?: string[];

  @doc("Allowed Spec Vault operations")
  operations?: AuthVaultOperation[];
}

@doc("Studio HTTP/SSE workspace and execution ACL")
model AuthStudioPolicy {
  @doc("Allowed Studio workspace IDs (e.g. 'spec-ops', 'agent-catalog')")
  allowWorkspaces?: string[];

  @doc("Allowed Studio operations")
  operations?: AuthStudioOperation[];
}

@doc("Declarative principal definition bound to env-sourced credentials and surface ACLs")
model AuthPrincipalSpec {
  @doc("Stable principal identifier (e.g. 'svc:studio-ui', 'agent:arch-reviewer')")
  @minLength(1)
  id: string;

  @doc("Human-readable principal label")
  name?: string;

  @doc("Optional role labels for auditing and grouping")
  roles?: string[];

  @doc("Hierarchical colon-delimited scopes (e.g. 'fs:read', 'mcp:tools:call:*', 'vault:write')")
  scopes: string[];

  @doc("Allowed runtime surfaces (omit to derive from scopes or deny when strict)")
  surfaces?: AuthSurfaceKind[];

  @doc("Allowed tenant identifiers for multi-tenant isolation")
  tenants?: string[];

  @doc("Environment variable holding a static Bearer token bound to this principal (never commit raw secrets)")
  @minLength(1)
  tokenEnv?: string;

  @doc("Environment variable holding an X-API-Key secret bound to this principal")
  @minLength(1)
  apiKeyEnv?: string;

  @doc("Optional filesystem surface ACL")
  filesystem?: AuthFilesystemPolicy;

  @doc("Optional MCP surface ACL")
  mcp?: AuthMcpPolicy;

  @doc("Optional CLI surface ACL")
  cli?: AuthCliPolicy;

  @doc("Optional ACP v2 surface ACL")
  acp?: AuthAcpPolicy;

  @doc("Optional Spec Vault surface ACL")
  vault?: AuthVaultPolicy;

  @doc("Optional Studio surface ACL")
  studio?: AuthStudioPolicy;
}

@doc("Declarative gateway route authorization and downstream forwarding rule")
model AuthGatewayRouteSpec {
  @doc("Unique gateway route identifier")
  @minLength(1)
  id: string;

  @doc("HTTP pathname prefix matched by this route (e.g. '/mcp', '/v1/vault', '/api/studio')")
  @minLength(1)
  pathPrefix: string;

  @doc("Target surface enforced for requests matching this route")
  surface: AuthSurfaceKind;

  @doc("Optional allowed HTTP methods (e.g. 'GET', 'POST'); empty means any method")
  methods?: string[];

  @doc("Required scopes (all listed scopes must be satisfied)")
  requiredScopes?: string[];

  @doc("Explicit public opt-in bypassing authentication (default false: fail-closed)")
  public?: boolean;

  @doc("Strip inbound raw Authorization/X-API-Key headers before forwarding upstream (default true)")
  stripAuthHeaders?: boolean;

  @doc("Inject verified x-oa-principal-* headers when forwarding upstream (default true)")
  forwardPrincipalHeaders?: boolean;

  @doc("Mint a short-lived attenuated oa1 signed token scoped to this surface when forwarding upstream")
  attenuateDownstream?: boolean;

  @doc("TTL in seconds for attenuated downstream tokens (default 60)")
  @minValue(5)
  @maxValue(3600)
  attenuatedTtlSec?: int32;
}

@doc("Named HMAC-SHA256 signing key reference loaded from an environment variable")
model AuthSigningKeyRef {
  @doc("Key identifier embedded in oa1 signed token claims (kid)")
  @minLength(1)
  kid: string;

  @doc("Environment variable holding the signing secret (>= 16 chars recommended)")
  @minLength(1)
  secretEnv: string;

  @doc("Whether this key is active for issuing new tokens (inactive keys still verify during rotation)")
  active?: boolean;
}

@doc("Per-principal sliding-window rate limit configuration")
model AuthRateLimitSpec {
  @doc("Maximum requests allowed per principal per window")
  @minValue(1)
  maxRequests: int32;

  @doc("Sliding window duration in milliseconds")
  @minValue(100)
  windowMs: int32;
}

@doc("Declarative AOP pointcut selector matching runtime join points")
model AuthPointcutSpec {
  @doc("Target surfaces matched by this pointcut (empty/omitted matches all surfaces)")
  surfaces?: AuthSurfaceKind[];

  @doc("Operation names or glob patterns matched (e.g. 'read', 'tools-call', 'GET *')")
  operations?: string[];

  @doc("Operation names or glob patterns explicitly excluded (takes precedence)")
  excludeOperations?: string[];

  @doc("Resource or path glob patterns matched (e.g. 'docs/**', '/v1/vault/*')")
  resources?: string[];

  @doc("Gateway route IDs matched")
  routeIds?: string[];

  @doc("Tenant identifiers matched")
  tenants?: string[];
}

/** Standard cross-cutting aspect category in the AOP pipeline. */
alias AuthAspectKind =
  | "security-headers"
  | "auth"
  | "rate-limit"
  | "header-sanitization"
  | "attenuation"
  | "audit"
  | "timeout"
  | "custom";

@doc("Declarative cross-cutting aspect binding for policy-driven AOP weaving")
model AuthAspectRuleSpec {
  @doc("Stable unique aspect identifier (e.g. 'gateway:auth', 'audit:telemetry')")
  @minLength(1)
  id: string;

  @doc("Cross-cutting aspect category")
  kind: AuthAspectKind;

  @doc("Execution priority order (ascending = outermost advice first; default 100)")
  @minValue(0)
  @maxValue(10000)
  order?: int32;

  @doc("Whether this aspect is active (default true)")
  enabled?: boolean;

  @doc("Whether aspect errors allow proceeding (default false: fail-closed)")
  failOpen?: boolean;

  @doc("Optional declarative pointcut restricting where this aspect weaves")
  pointcut?: AuthPointcutSpec;
}

@doc("Canonical multi-surface authentication, capability-token, and gateway authorization policy")
model AuthPolicySpec {
  @doc("Contract format discriminator ('oa-auth-policy/v1')")
  format: AuthPolicyFormat;

  @doc("Unique policy identifier")
  @minLength(1)
  id: string;

  @doc("Semantic version string")
  @minLength(1)
  version: string;

  @doc("Enforcement mode: 'enforce' (fail-closed default) or 'audit-only'")
  mode?: AuthDecisionMode;

  @doc("Expected issuer claim (iss) for oa1 signed capability tokens")
  @minLength(1)
  issuer?: string;

  @doc("Expected audience claim (aud) for oa1 signed capability tokens")
  @minLength(1)
  audience?: string;

  @doc("Allowed clock skew in seconds for exp/nbf checks (default 30)")
  @minValue(0)
  @maxValue(300)
  clockSkewSec?: int32;

  @doc("Deny unmatched gateway routes and unspecified surfaces by default (default true)")
  defaultDeny?: boolean;

  @doc("Signing key ring references for verifying and issuing oa1 HMAC-SHA256 capability tokens")
  signingKeys?: AuthSigningKeyRef[];

  @doc("Declarative principals backed by env-sourced Bearer tokens or API keys")
  principals?: AuthPrincipalSpec[];

  @doc("Gateway route authorization table")
  gatewayRoutes?: AuthGatewayRouteSpec[];

  @doc("Revoked token IDs (jti) rejected fail-closed even before expiry")
  revokedTokenIds?: string[];

  @doc("Optional per-principal sliding-window rate limit for gateway requests")
  rateLimit?: AuthRateLimitSpec;

  @doc("Optional declarative AOP cross-cutting aspect rules for policy-driven weaving")
  aspects?: AuthAspectRuleSpec[];

  @doc("Optional arbitrary string metadata tags")
  metadata?: Record<string>;
}
