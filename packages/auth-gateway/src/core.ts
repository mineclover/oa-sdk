/**
 * Pure Web Standard Universal Surface Authentication, Signed Capability Tokens (`oa1.*`),
 * Hierarchical Scope & Surface ACL Engine, and Structured Audit Sink.
 *
 * ZERO `node:*` imports, ZERO `Buffer` — runs identically on Node 24/26, Cloudflare Workers,
 * Deno, and Browser runtimes.
 */

import { z } from 'zod'
import {
  blake3Digest256 as blake3Unkeyed,
  formatBlake3Digest as formatBlake3Seal,
  matchGlobAgainstRelPath,
} from './primitives.js'

export const AUTH_POLICY_FORMAT = 'oa-auth-policy/v1' as const
export const SIGNED_TOKEN_PREFIX = 'oa1' as const
export const DEFAULT_AUTH_ENV_VAR = 'OA_AUTH_TOKEN' as const
export const DEFAULT_AUTH_SECRET_ENV_VAR = 'OA_AUTH_SECRET' as const
export const DEFAULT_CLOCK_SKEW_SEC = 30 as const

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true })

const Utf8StringZodSchema = z.string()
const JsonUnknownZodSchema = z.unknown()
const JsonObjectZodSchema = z.record(z.string(), z.unknown())

// ============================================================================
// Canonical Schemas & Types (aligned 1:1 with tsp/auth-policy.v1.tsp)
// ============================================================================

export const AuthSurfaceKindZodSchema = z.enum([
  'filesystem',
  'mcp',
  'cli',
  'acp',
  'vault',
  'studio',
  'gateway',
])
export type AuthSurfaceKind = z.infer<typeof AuthSurfaceKindZodSchema>

export const AuthSchemeKindZodSchema = z.enum([
  'bearer',
  'api-key',
  'signed-token',
  'env',
  'custom',
])
export type AuthSchemeKind = z.infer<typeof AuthSchemeKindZodSchema>

export const AuthDecisionModeZodSchema = z.enum(['enforce', 'audit-only'])
export type AuthDecisionMode = z.infer<typeof AuthDecisionModeZodSchema>

export const AuthFilesystemOperationZodSchema = z.enum([
  'read',
  'write',
  'delete',
  'list',
  'scan',
])
export type AuthFilesystemOperation = z.infer<typeof AuthFilesystemOperationZodSchema>

export const AuthMcpOperationZodSchema = z.enum([
  'connect',
  'tools-list',
  'tools-call',
  'resources-list',
  'resources-read',
])
export type AuthMcpOperation = z.infer<typeof AuthMcpOperationZodSchema>

export const AuthCliOperationZodSchema = z.enum(['exec', 'inspect'])
export type AuthCliOperation = z.infer<typeof AuthCliOperationZodSchema>

export const AuthAcpOperationZodSchema = z.enum([
  'initialize',
  'session-create',
  'session-resume',
  'prompt',
  'cancel',
  'close',
])
export type AuthAcpOperation = z.infer<typeof AuthAcpOperationZodSchema>

export const AuthVaultOperationZodSchema = z.enum([
  'health',
  'read',
  'write',
  'cas-ref',
  'admin',
])
export type AuthVaultOperation = z.infer<typeof AuthVaultOperationZodSchema>

export const AuthStudioOperationZodSchema = z.enum([
  'read',
  'execute',
  'hitl-resume',
  'proxy',
  'admin',
])
export type AuthStudioOperation = z.infer<typeof AuthStudioOperationZodSchema>

export const AuthWorkspacePolicyLevelZodSchema = z.enum([
  'read-only',
  'isolated-write',
  'workspace-write',
])
export type AuthWorkspacePolicyLevel = z.infer<typeof AuthWorkspacePolicyLevelZodSchema>

export const AuthFilesystemPolicyZodSchema = z.object({
  allowPaths: z.array(z.string().min(1)).optional(),
  denyPaths: z.array(z.string().min(1)).optional(),
  operations: z.array(AuthFilesystemOperationZodSchema).optional(),
  workspacePolicy: AuthWorkspacePolicyLevelZodSchema.optional(),
  maxReadBytes: z.number().int().min(1).optional(),
  maxWriteBytes: z.number().int().min(1).optional(),
})
export type AuthFilesystemPolicy = z.infer<typeof AuthFilesystemPolicyZodSchema>

export const AuthMcpPolicyZodSchema = z.object({
  allowServers: z.array(z.string().min(1)).optional(),
  allowTools: z.array(z.string().min(1)).optional(),
  denyTools: z.array(z.string().min(1)).optional(),
  allowResources: z.array(z.string().min(1)).optional(),
  operations: z.array(AuthMcpOperationZodSchema).optional(),
})
export type AuthMcpPolicy = z.infer<typeof AuthMcpPolicyZodSchema>

export const AuthCliPolicyZodSchema = z.object({
  allowBinaries: z.array(z.string().min(1)).optional(),
  denyBinaries: z.array(z.string().min(1)).optional(),
  allowSubcommands: z.array(z.string().min(1)).optional(),
  denyArgPatterns: z.array(z.string().min(1)).optional(),
  allowCwds: z.array(z.string().min(1)).optional(),
  allowEnvKeys: z.array(z.string().min(1)).optional(),
  operations: z.array(AuthCliOperationZodSchema).optional(),
})
export type AuthCliPolicy = z.infer<typeof AuthCliPolicyZodSchema>

export const AuthAcpPolicyZodSchema = z.object({
  allowAgents: z.array(z.string().min(1)).optional(),
  operations: z.array(AuthAcpOperationZodSchema).optional(),
  maxWorkspacePolicy: AuthWorkspacePolicyLevelZodSchema.optional(),
})
export type AuthAcpPolicy = z.infer<typeof AuthAcpPolicyZodSchema>

export const AuthVaultPolicyZodSchema = z.object({
  allowVaultKeys: z.array(z.string().min(1)).optional(),
  allowRefs: z.array(z.string().min(1)).optional(),
  denyRefs: z.array(z.string().min(1)).optional(),
  operations: z.array(AuthVaultOperationZodSchema).optional(),
})
export type AuthVaultPolicy = z.infer<typeof AuthVaultPolicyZodSchema>

export const AuthStudioPolicyZodSchema = z.object({
  allowWorkspaces: z.array(z.string().min(1)).optional(),
  operations: z.array(AuthStudioOperationZodSchema).optional(),
})
export type AuthStudioPolicy = z.infer<typeof AuthStudioPolicyZodSchema>

export const AuthPrincipalSpecZodSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  roles: z.array(z.string().min(1)).optional(),
  scopes: z.array(z.string().min(1)),
  surfaces: z.array(AuthSurfaceKindZodSchema).optional(),
  tenants: z.array(z.string().min(1)).optional(),
  tokenEnv: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).optional(),
  filesystem: AuthFilesystemPolicyZodSchema.optional(),
  mcp: AuthMcpPolicyZodSchema.optional(),
  cli: AuthCliPolicyZodSchema.optional(),
  acp: AuthAcpPolicyZodSchema.optional(),
  vault: AuthVaultPolicyZodSchema.optional(),
  studio: AuthStudioPolicyZodSchema.optional(),
})
export type AuthPrincipalSpec = z.infer<typeof AuthPrincipalSpecZodSchema>

export const AuthGatewayRouteSpecZodSchema = z.object({
  id: z.string().min(1),
  pathPrefix: z.string().min(1),
  surface: AuthSurfaceKindZodSchema,
  methods: z.array(z.string().min(1)).optional(),
  requiredScopes: z.array(z.string().min(1)).optional(),
  public: z.boolean().optional(),
  stripAuthHeaders: z.boolean().optional(),
  forwardPrincipalHeaders: z.boolean().optional(),
  attenuateDownstream: z.boolean().optional(),
  attenuatedTtlSec: z.number().int().min(5).max(3600).optional(),
})
export type AuthGatewayRouteSpec = z.infer<typeof AuthGatewayRouteSpecZodSchema>

export const AuthSigningKeyRefZodSchema = z.object({
  kid: z.string().min(1),
  secretEnv: z.string().min(1),
  active: z.boolean().optional(),
})
export type AuthSigningKeyRef = z.infer<typeof AuthSigningKeyRefZodSchema>

export const AuthRateLimitSpecZodSchema = z.object({
  maxRequests: z.number().int().min(1),
  windowMs: z.number().int().min(100),
})
export type AuthRateLimitSpec = z.infer<typeof AuthRateLimitSpecZodSchema>

export const AuthPointcutSpecZodSchema = z.object({
  surfaces: z.array(AuthSurfaceKindZodSchema).optional(),
  operations: z.array(z.string().min(1)).optional(),
  excludeOperations: z.array(z.string().min(1)).optional(),
  resources: z.array(z.string().min(1)).optional(),
  routeIds: z.array(z.string().min(1)).optional(),
  tenants: z.array(z.string().min(1)).optional(),
})
export type AuthPointcutSpec = z.infer<typeof AuthPointcutSpecZodSchema>

export const AuthAspectKindZodSchema = z.enum([
  'security-headers',
  'auth',
  'rate-limit',
  'header-sanitization',
  'attenuation',
  'audit',
  'timeout',
  'custom',
])
export type AuthAspectKind = z.infer<typeof AuthAspectKindZodSchema>

export const AuthAspectRuleSpecZodSchema = z.object({
  id: z.string().min(1),
  kind: AuthAspectKindZodSchema,
  order: z.number().int().min(0).max(10_000).optional(),
  enabled: z.boolean().optional(),
  failOpen: z.boolean().optional(),
  pointcut: AuthPointcutSpecZodSchema.optional(),
})
export type AuthAspectRuleSpec = z.infer<typeof AuthAspectRuleSpecZodSchema>

export const AuthPolicySpecZodSchema = z.object({
  format: z.literal(AUTH_POLICY_FORMAT),
  id: z.string().min(1),
  version: z.string().min(1),
  mode: AuthDecisionModeZodSchema.optional(),
  issuer: z.string().min(1).optional(),
  audience: z.string().min(1).optional(),
  clockSkewSec: z.number().int().min(0).max(300).optional(),
  defaultDeny: z.boolean().optional(),
  signingKeys: z.array(AuthSigningKeyRefZodSchema).optional(),
  principals: z.array(AuthPrincipalSpecZodSchema).optional(),
  gatewayRoutes: z.array(AuthGatewayRouteSpecZodSchema).optional(),
  revokedTokenIds: z.array(z.string().min(1)).optional(),
  rateLimit: AuthRateLimitSpecZodSchema.optional(),
  aspects: z.array(AuthAspectRuleSpecZodSchema).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
})
export type AuthPolicySpec = z.infer<typeof AuthPolicySpecZodSchema>

export const SignedAuthTokenClaimsZodSchema = z.object({
  v: z.literal(1),
  sub: z.string().min(1),
  name: z.string().min(1).optional(),
  roles: z.array(z.string().min(1)).optional(),
  scopes: z.array(z.string().min(1)),
  surfaces: z.array(AuthSurfaceKindZodSchema).optional(),
  tenants: z.array(z.string().min(1)).optional(),
  filesystem: AuthFilesystemPolicyZodSchema.optional(),
  mcp: AuthMcpPolicyZodSchema.optional(),
  cli: AuthCliPolicyZodSchema.optional(),
  acp: AuthAcpPolicyZodSchema.optional(),
  vault: AuthVaultPolicyZodSchema.optional(),
  studio: AuthStudioPolicyZodSchema.optional(),
  iat: z.number().int().min(0),
  exp: z.number().int().min(1),
  nbf: z.number().int().min(0).optional(),
  jti: z.string().min(1),
  kid: z.string().min(1).optional(),
  iss: z.string().min(1).optional(),
  aud: z.string().min(1).optional(),
  act: z.array(z.string().min(1)).optional(),
})
export type SignedAuthTokenClaims = z.infer<typeof SignedAuthTokenClaimsZodSchema>

// ============================================================================
// Runtime Auth Principal, Credentials, Requests, Decisions & Errors
// ============================================================================

export interface AuthPrincipal {
  readonly id: string
  readonly name?: string | undefined
  readonly scheme: AuthSchemeKind
  readonly roles: readonly string[]
  readonly scopes: readonly string[]
  readonly surfaces?: readonly AuthSurfaceKind[] | undefined
  readonly tenants?: readonly string[] | undefined
  readonly filesystem?: AuthFilesystemPolicy | undefined
  readonly mcp?: AuthMcpPolicy | undefined
  readonly cli?: AuthCliPolicy | undefined
  readonly acp?: AuthAcpPolicy | undefined
  readonly vault?: AuthVaultPolicy | undefined
  readonly studio?: AuthStudioPolicy | undefined
  readonly tokenId?: string | undefined
  readonly keyId?: string | undefined
  readonly issuer?: string | undefined
  readonly audience?: string | undefined
  readonly expiresAt?: number | undefined
  readonly delegationChain?: readonly string[] | undefined
}

export interface AuthCredential {
  readonly scheme: AuthSchemeKind
  readonly token: string
  readonly source?: string | undefined
}

export type AuthDenialCode =
  | 'UNAUTHENTICATED'
  | 'INVALID_CREDENTIAL'
  | 'INVALID_SIGNATURE'
  | 'UNKNOWN_SIGNING_KEY'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_NOT_YET_VALID'
  | 'TOKEN_REVOKED'
  | 'ISSUER_MISMATCH'
  | 'AUDIENCE_MISMATCH'
  | 'SURFACE_FORBIDDEN'
  | 'TENANT_FORBIDDEN'
  | 'SCOPE_DENIED'
  | 'OPERATION_DENIED'
  | 'PATH_DENIED'
  | 'BYTE_LIMIT_EXCEEDED'
  | 'WORKSPACE_POLICY_EXCEEDED'
  | 'TOOL_DENIED'
  | 'SERVER_DENIED'
  | 'RESOURCE_DENIED'
  | 'BINARY_DENIED'
  | 'SUBCOMMAND_DENIED'
  | 'ARG_DENIED'
  | 'CWD_DENIED'
  | 'AGENT_DENIED'
  | 'VAULT_KEY_DENIED'
  | 'REF_DENIED'
  | 'WORKSPACE_DENIED'
  | 'ROUTE_DENIED'
  | 'RATE_LIMITED'
  | 'ESCALATION_DENIED'

export class AuthError extends Error {
  readonly code: AuthDenialCode
  readonly httpStatus: 401 | 403 | 429
  readonly jsonRpcCode: number
  readonly surface?: AuthSurfaceKind | undefined
  readonly requiredScopes?: readonly string[] | undefined

  constructor(params: {
    readonly code: AuthDenialCode
    readonly message: string
    readonly httpStatus?: 401 | 403 | 429 | undefined
    readonly jsonRpcCode?: number | undefined
    readonly surface?: AuthSurfaceKind | undefined
    readonly requiredScopes?: readonly string[] | undefined
  }) {
    super(params.message)
    this.name = 'AuthError'
    this.code = params.code
    this.httpStatus =
      params.httpStatus ??
      (params.code === 'RATE_LIMITED'
        ? 429
        : isUnauthenticatedCode(params.code)
          ? 401
          : 403)
    this.jsonRpcCode =
      params.jsonRpcCode ??
      (this.httpStatus === 401 ? -32001 : this.httpStatus === 429 ? -32029 : -32003)
    this.surface = params.surface
    this.requiredScopes = params.requiredScopes
  }
}

export function isUnauthenticatedCode(code: AuthDenialCode): boolean {
  return (
    code === 'UNAUTHENTICATED' ||
    code === 'INVALID_CREDENTIAL' ||
    code === 'INVALID_SIGNATURE' ||
    code === 'UNKNOWN_SIGNING_KEY' ||
    code === 'TOKEN_EXPIRED' ||
    code === 'TOKEN_NOT_YET_VALID' ||
    code === 'TOKEN_REVOKED' ||
    code === 'ISSUER_MISMATCH' ||
    code === 'AUDIENCE_MISMATCH'
  )
}

export interface AuthzRequest {
  readonly surface: AuthSurfaceKind
  readonly action: string
  readonly requiredScopes?: readonly string[] | undefined
  readonly requiredAnyScopes?: readonly string[] | undefined
  readonly tenant?: string | undefined
  readonly resource?: string | undefined
  readonly filesystem?: {
    readonly operation: AuthFilesystemOperation
    readonly relPath: string
    readonly bytes?: number | undefined
    readonly requestedWorkspacePolicy?: AuthWorkspacePolicyLevel | undefined
  } | undefined
  readonly mcp?: {
    readonly operation: AuthMcpOperation
    readonly serverId?: string | undefined
    readonly toolName?: string | undefined
    readonly resourceUri?: string | undefined
  } | undefined
  readonly cli?: {
    readonly operation: AuthCliOperation
    readonly binary: string
    readonly args?: readonly string[] | undefined
    readonly cwd?: string | undefined
  } | undefined
  readonly acp?: {
    readonly operation: AuthAcpOperation
    readonly agentId?: string | undefined
    readonly workspacePolicy?: AuthWorkspacePolicyLevel | undefined
  } | undefined
  readonly vault?: {
    readonly operation: AuthVaultOperation
    readonly vaultKey?: string | undefined
    readonly refName?: string | undefined
  } | undefined
  readonly studio?: {
    readonly operation: AuthStudioOperation
    readonly workspaceId?: string | undefined
  } | undefined
}

export interface AuthzDecision {
  readonly allowed: boolean
  readonly enforced: boolean
  readonly code?: AuthDenialCode | undefined
  readonly reason?: string | undefined
  readonly httpStatus: 200 | 401 | 403 | 429
  readonly jsonRpcCode?: number | undefined
  readonly principal?: AuthPrincipal | undefined
}

export interface AuthAuditEvent {
  readonly timestamp: string
  readonly surface: AuthSurfaceKind
  readonly action: string
  readonly allowed: boolean
  readonly enforced: boolean
  readonly code?: AuthDenialCode | undefined
  readonly reason?: string | undefined
  readonly principalId?: string | undefined
  readonly scheme?: AuthSchemeKind | undefined
  readonly tokenId?: string | undefined
  readonly tokenFingerprint?: string | undefined
  readonly tenant?: string | undefined
  readonly resource?: string | undefined
}

export type AuthAuditSink = (event: AuthAuditEvent) => void | Promise<void>

export interface AuthVerifierContext {
  readonly nowSec: number
  readonly surface?: AuthSurfaceKind | undefined
}

export interface AuthVerifierResult {
  readonly matched: boolean
  readonly ok: boolean
  readonly principal?: AuthPrincipal | undefined
  readonly code?: AuthDenialCode | undefined
  readonly reason?: string | undefined
}

export interface AuthVerifier {
  readonly name: string
  verify(
    credential: AuthCredential,
    context: AuthVerifierContext,
  ): Promise<AuthVerifierResult> | AuthVerifierResult
}

export interface StaticTokenEntry {
  readonly token: string
  readonly scheme?: 'bearer' | 'api-key' | undefined
  readonly principal: Omit<AuthPrincipal, 'scheme'> & {
    readonly scheme?: AuthSchemeKind | undefined
  }
}

export interface AuthEngineOptions {
  readonly mode?: AuthDecisionMode | undefined
  readonly issuer?: string | undefined
  readonly audience?: string | undefined
  readonly clockSkewSec?: number | undefined
  readonly defaultDeny?: boolean | undefined
  readonly signingKeys?: Readonly<Record<string, string>> | undefined
  readonly defaultSigningKeyId?: string | undefined
  readonly staticTokens?: readonly StaticTokenEntry[] | undefined
  readonly customVerifiers?: readonly AuthVerifier[] | undefined
  readonly revokedTokenIds?: ReadonlySet<string> | readonly string[] | undefined
  readonly isRevoked?: ((tokenId: string) => boolean | Promise<boolean>) | undefined
  readonly auditSink?: AuthAuditSink | undefined
  readonly now?: (() => number) | undefined
}

export interface AuthEngine {
  readonly mode: AuthDecisionMode
  readonly issuer?: string | undefined
  readonly audience?: string | undefined
  readonly clockSkewSec: number
  readonly defaultDeny: boolean
  readonly defaultSigningKeyId?: string | undefined
  authenticate(
    credential: AuthCredential | null | undefined,
    context?: { readonly surface?: AuthSurfaceKind | undefined },
  ): Promise<AuthzDecision>
  authorizePrincipal(principal: AuthPrincipal, request: AuthzRequest): Promise<AuthzDecision>
  authenticateAndAuthorize(
    credential: AuthCredential | null | undefined,
    request: AuthzRequest,
  ): Promise<AuthzDecision>
  assertAuthorized(
    credential: AuthCredential | null | undefined,
    request: AuthzRequest,
  ): Promise<AuthPrincipal>
  issueToken(
    input: IssueSignedAuthTokenInput,
    options?: { readonly kid?: string | undefined },
  ): Promise<string>
  attenuateToken(
    parent: AuthPrincipal | string,
    constraints: AttenuateAuthTokenInput,
    options?: { readonly kid?: string | undefined },
  ): Promise<string>
  revokeTokenId(tokenId: string): void
  isTokenRevoked(tokenId: string): Promise<boolean>
}

// ============================================================================
// Pure Web-Standard Crypto, Base64URL, Constant-Time Compare & Fingerprinting
// ============================================================================

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

const BASE64URL_LOOKUP: Readonly<Record<string, number>> = (() => {
  const table: Record<string, number> = {}
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET[i]!] = i
  }
  return table
})()

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = ''
  const len = bytes.length
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!
    const hasB1 = i + 1 < len
    const hasB2 = i + 2 < len
    const b1 = hasB1 ? bytes[i + 1]! : 0
    const b2 = hasB2 ? bytes[i + 2]! : 0
    const triple = (b0 << 16) | (b1 << 8) | b2
    out += BASE64URL_ALPHABET[(triple >>> 18) & 0x3f]!
    out += BASE64URL_ALPHABET[(triple >>> 12) & 0x3f]!
    if (hasB1) out += BASE64URL_ALPHABET[(triple >>> 6) & 0x3f]!
    if (hasB2) out += BASE64URL_ALPHABET[triple & 0x3f]!
  }
  return out
}

export function decodeBase64Url(encoded: string): Uint8Array | null {
  if (!encoded || encoded.length % 4 === 1) return null
  const outLen = Math.floor((encoded.length * 3) / 4)
  const out = new Uint8Array(outLen)
  let outIdx = 0
  for (let i = 0; i < encoded.length; i += 4) {
    const c0 = BASE64URL_LOOKUP[encoded[i]!]
    const c1 = BASE64URL_LOOKUP[encoded[i + 1]!]
    if (c0 === undefined || c1 === undefined) return null
    const has2 = i + 2 < encoded.length
    const has3 = i + 3 < encoded.length
    const c2 = has2 ? BASE64URL_LOOKUP[encoded[i + 2]!] : 0
    const c3 = has3 ? BASE64URL_LOOKUP[encoded[i + 3]!] : 0
    if (c2 === undefined || c3 === undefined) return null
    // Enforce RFC 4648 §3.5 canonical non-zero trailing bit rejection (prevents signature malleability)
    if (!has2 && (c1 & 0x0f) !== 0) return null
    if (has2 && !has3 && (c2 & 0x03) !== 0) return null
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    out[outIdx++] = (triple >>> 16) & 0xff
    if (has2 && outIdx < outLen) out[outIdx++] = (triple >>> 8) & 0xff
    if (has3 && outIdx < outLen) out[outIdx++] = triple & 0xff
  }
  return out
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  }
  return diff === 0
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  return constantTimeEqualBytes(TEXT_ENCODER.encode(a), TEXT_ENCODER.encode(b))
}

/**
 * Computes a safe, non-reversible BLAKE3 prefix fingerprint for audit logging
 * (never logs or prints raw secrets).
 */
export function computeTokenFingerprint(rawToken: string): string {
  const seal = formatBlake3Seal(blake3Unkeyed(TEXT_ENCODER.encode(rawToken)))
  return seal.slice(0, 19) // 'b3:' + 16 hex chars
}

async function importHmacSha256Key(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  if (!secret || secret.trim().length === 0) {
    throw new AuthError({
      code: 'INVALID_CREDENTIAL',
      message: 'HMAC-SHA256 signing secret must be a non-empty string.',
    })
  }
  const keyBytes = TEXT_ENCODER.encode(secret)
  const keyCopy = new Uint8Array(keyBytes.byteLength)
  keyCopy.set(keyBytes)
  return globalThis.crypto.subtle.importKey(
    'raw',
    keyCopy.buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage],
  )
}

async function hmacSha256Sign(secret: string, message: string): Promise<Uint8Array> {
  const key = await importHmacSha256Key(secret, 'sign')
  const msgBytes = TEXT_ENCODER.encode(message)
  const msgCopy = new Uint8Array(msgBytes.byteLength)
  msgCopy.set(msgBytes)
  const sigBuf = await globalThis.crypto.subtle.sign('HMAC', key, msgCopy.buffer)
  return new Uint8Array(sigBuf)
}

// ============================================================================
// Stateless WebCrypto Signed Capability Tokens (`oa1.<payload>.<sig>`)
// ============================================================================

export interface IssueSignedAuthTokenInput {
  readonly sub: string
  readonly name?: string | undefined
  readonly roles?: readonly string[] | undefined
  readonly scopes: readonly string[]
  readonly surfaces?: readonly AuthSurfaceKind[] | undefined
  readonly tenants?: readonly string[] | undefined
  readonly filesystem?: AuthFilesystemPolicy | undefined
  readonly mcp?: AuthMcpPolicy | undefined
  readonly cli?: AuthCliPolicy | undefined
  readonly acp?: AuthAcpPolicy | undefined
  readonly vault?: AuthVaultPolicy | undefined
  readonly studio?: AuthStudioPolicy | undefined
  readonly ttlSec?: number | undefined
  readonly nbfSec?: number | undefined
  readonly jti?: string | undefined
  readonly kid?: string | undefined
  readonly iss?: string | undefined
  readonly aud?: string | undefined
  readonly act?: readonly string[] | undefined
  readonly nowSec?: number | undefined
}

export async function issueSignedAuthToken(
  input: IssueSignedAuthTokenInput,
  signingSecret: string,
): Promise<string> {
  if (!signingSecret || !signingSecret.trim()) {
    throw new Error('Cannot issue signed auth token: signing secret is empty.')
  }
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
  const ttlSec = input.ttlSec ?? 3600
  if (!Number.isInteger(ttlSec) || ttlSec < 1) {
    throw new Error(`Invalid token ttlSec '${ttlSec}': expected positive integer.`)
  }
  const claims: SignedAuthTokenClaims = SignedAuthTokenClaimsZodSchema.parse({
    v: 1,
    sub: input.sub,
    ...(input.name ? { name: input.name } : {}),
    ...(input.roles && input.roles.length > 0 ? { roles: [...input.roles] } : {}),
    scopes: [...input.scopes],
    ...(input.surfaces && input.surfaces.length > 0 ? { surfaces: [...input.surfaces] } : {}),
    ...(input.tenants && input.tenants.length > 0 ? { tenants: [...input.tenants] } : {}),
    ...(input.filesystem ? { filesystem: input.filesystem } : {}),
    ...(input.mcp ? { mcp: input.mcp } : {}),
    ...(input.cli ? { cli: input.cli } : {}),
    ...(input.acp ? { acp: input.acp } : {}),
    ...(input.vault ? { vault: input.vault } : {}),
    ...(input.studio ? { studio: input.studio } : {}),
    iat: nowSec,
    exp: nowSec + ttlSec,
    ...(input.nbfSec !== undefined ? { nbf: input.nbfSec } : {}),
    jti: input.jti ?? globalThis.crypto.randomUUID(),
    ...(input.kid ? { kid: input.kid } : {}),
    ...(input.iss ? { iss: input.iss } : {}),
    ...(input.aud ? { aud: input.aud } : {}),
    ...(input.act && input.act.length > 0 ? { act: [...input.act] } : {}),
  })

  const payloadB64 = encodeBase64Url(TEXT_ENCODER.encode(JSON.stringify(claims)))
  const signingInput = `${SIGNED_TOKEN_PREFIX}.${payloadB64}`
  const sigBytes = await hmacSha256Sign(signingSecret, signingInput)
  const sigB64 = encodeBase64Url(sigBytes)
  return `${signingInput}.${sigB64}`
}

export interface InspectSignedAuthTokenResult {
  readonly ok: boolean
  readonly claims?: SignedAuthTokenClaims | undefined
  readonly error?: string | undefined
}

/**
 * Decodes and validates the structure of an `oa1.<payload>.<sig>` token WITHOUT verifying
 * its signature (useful for CLI `auth inspect` diagnostics; NEVER trust for authorization).
 */
export function inspectSignedAuthToken(token: string): InspectSignedAuthTokenResult {
  const parts = token.trim().split('.')
  if (parts.length !== 3 || parts[0] !== SIGNED_TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return { ok: false, error: 'Malformed oa1 token format (expected oa1.<payload>.<sig>).' }
  }
  const payloadBytes = decodeBase64Url(parts[1])
  if (!payloadBytes) {
    return { ok: false, error: 'Invalid base64url payload encoding.' }
  }
  let payloadText: string
  try {
    payloadText = Utf8StringZodSchema.parse(TEXT_DECODER.decode(payloadBytes))
  } catch {
    return { ok: false, error: 'Invalid UTF-8 payload.' }
  }
  let rawJson: unknown
  try {
    rawJson = JsonUnknownZodSchema.parse(JSON.parse(payloadText))
  } catch {
    return { ok: false, error: 'Invalid JSON payload.' }
  }
  const parsed = SignedAuthTokenClaimsZodSchema.safeParse(rawJson)
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid oa1 claims: ${parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')}`,
    }
  }
  return { ok: true, claims: parsed.data }
}

export interface VerifySignedAuthTokenOptions {
  readonly signingKeys: Readonly<Record<string, string>>
  readonly expectedIssuer?: string | undefined
  readonly expectedAudience?: string | undefined
  readonly clockSkewSec?: number | undefined
  readonly nowSec?: number | undefined
  readonly isRevoked?: ((jti: string) => boolean | Promise<boolean>) | undefined
}

export interface VerifySignedAuthTokenResult {
  readonly ok: boolean
  readonly claims?: SignedAuthTokenClaims | undefined
  readonly principal?: AuthPrincipal | undefined
  readonly code?: AuthDenialCode | undefined
  readonly reason?: string | undefined
}

export async function verifySignedAuthToken(
  token: string,
  options: VerifySignedAuthTokenOptions,
): Promise<VerifySignedAuthTokenResult> {
  const parts = token.trim().split('.')
  if (parts.length !== 3 || parts[0] !== SIGNED_TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return {
      ok: false,
      code: 'INVALID_CREDENTIAL',
      reason: 'Malformed oa1 signed token format.',
    }
  }
  const inspected = inspectSignedAuthToken(token)
  if (!inspected.ok || !inspected.claims) {
    return {
      ok: false,
      code: 'INVALID_CREDENTIAL',
      reason: inspected.error ?? 'Invalid oa1 token payload.',
    }
  }
  const claims = inspected.claims
  const providedSig = decodeBase64Url(parts[2])
  if (!providedSig || providedSig.byteLength !== 32) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      reason: 'Invalid HMAC-SHA256 signature length.',
    }
  }

  const candidateSecrets: string[] = []
  if (claims.kid) {
    const matched = options.signingKeys[claims.kid]
    if (!matched || !matched.trim()) {
      return {
        ok: false,
        code: 'UNKNOWN_SIGNING_KEY',
        reason: `Unknown signing key id '${claims.kid}'.`,
      }
    }
    candidateSecrets.push(matched)
  } else {
    for (const secret of Object.values(options.signingKeys)) {
      if (secret && secret.trim()) {
        candidateSecrets.push(secret)
      }
    }
  }

  if (candidateSecrets.length === 0) {
    return {
      ok: false,
      code: 'UNKNOWN_SIGNING_KEY',
      reason: 'No HMAC-SHA256 signing keys configured.',
    }
  }

  const signingInput = `${SIGNED_TOKEN_PREFIX}.${parts[1]}`
  let signatureValid = false
  for (const secret of candidateSecrets) {
    const expectedSig = await hmacSha256Sign(secret, signingInput)
    if (constantTimeEqualBytes(providedSig, expectedSig)) {
      signatureValid = true
      break
    }
  }
  if (!signatureValid) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      reason: 'Signed token signature verification failed.',
    }
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000)
  const skew = options.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC

  if (nowSec - skew >= claims.exp) {
    return {
      ok: false,
      code: 'TOKEN_EXPIRED',
      reason: `Signed token expired at ${claims.exp}.`,
    }
  }
  if (claims.nbf !== undefined && nowSec + skew < claims.nbf) {
    return {
      ok: false,
      code: 'TOKEN_NOT_YET_VALID',
      reason: `Signed token not valid before ${claims.nbf}.`,
    }
  }
  if (options.expectedIssuer && claims.iss !== options.expectedIssuer) {
    return {
      ok: false,
      code: 'ISSUER_MISMATCH',
      reason: `Token issuer mismatch (expected '${options.expectedIssuer}').`,
    }
  }
  if (options.expectedAudience && claims.aud !== options.expectedAudience) {
    return {
      ok: false,
      code: 'AUDIENCE_MISMATCH',
      reason: `Token audience mismatch (expected '${options.expectedAudience}').`,
    }
  }
  if (options.isRevoked && (await options.isRevoked(claims.jti))) {
    return {
      ok: false,
      code: 'TOKEN_REVOKED',
      reason: `Signed token '${claims.jti}' has been revoked.`,
    }
  }

  const principal: AuthPrincipal = {
    id: claims.sub,
    ...(claims.name ? { name: claims.name } : {}),
    scheme: 'signed-token',
    roles: claims.roles ?? [],
    scopes: claims.scopes,
    ...(claims.surfaces ? { surfaces: claims.surfaces } : {}),
    ...(claims.tenants ? { tenants: claims.tenants } : {}),
    ...(claims.filesystem ? { filesystem: claims.filesystem } : {}),
    ...(claims.mcp ? { mcp: claims.mcp } : {}),
    ...(claims.cli ? { cli: claims.cli } : {}),
    ...(claims.acp ? { acp: claims.acp } : {}),
    ...(claims.vault ? { vault: claims.vault } : {}),
    ...(claims.studio ? { studio: claims.studio } : {}),
    tokenId: claims.jti,
    ...(claims.kid ? { keyId: claims.kid } : {}),
    ...(claims.iss ? { issuer: claims.iss } : {}),
    ...(claims.aud ? { audience: claims.aud } : {}),
    expiresAt: claims.exp,
    ...(claims.act ? { delegationChain: claims.act } : {}),
  }

  return { ok: true, claims, principal }
}

// ============================================================================
// Scope, Glob, Pattern & Workspace Policy Ranking Helpers
// ============================================================================

const WORKSPACE_POLICY_RANK: Readonly<Record<AuthWorkspacePolicyLevel, number>> = {
  'read-only': 0,
  'isolated-write': 1,
  'workspace-write': 2,
}

export function isWorkspacePolicyWithinCeiling(
  requested: AuthWorkspacePolicyLevel,
  ceiling: AuthWorkspacePolicyLevel,
): boolean {
  return WORKSPACE_POLICY_RANK[requested] <= WORKSPACE_POLICY_RANK[ceiling]
}

export function scopeSatisfies(granted: string, required: string): boolean {
  const g = granted.trim()
  const r = required.trim()
  if (!g || !r) return false
  if (g === '*') return true
  if (g === r) return true
  if (g.endsWith(':*')) {
    const prefix = g.slice(0, -2)
    return r === prefix || r.startsWith(`${prefix}:`)
  }
  return r.startsWith(`${g}:`)
}

export function hasScope(grantedScopes: readonly string[], requiredScope: string): boolean {
  return grantedScopes.some((g) => scopeSatisfies(g, requiredScope))
}

export function hasAllScopes(
  grantedScopes: readonly string[],
  requiredScopes: readonly string[],
): boolean {
  return requiredScopes.every((req) => hasScope(grantedScopes, req))
}

export function hasAnyScope(
  grantedScopes: readonly string[],
  requiredAnyScopes: readonly string[],
): boolean {
  return requiredAnyScopes.some((req) => hasScope(grantedScopes, req))
}

/**
 * Matches an identifier or slash-delimited resource against a glob pattern (`*`, `**`, `?`).
 */
export function matchResourcePattern(value: string, pattern: string): boolean {
  const p = pattern.trim()
  if (!p) return false
  if (p === '*' || p === '**') return true
  if (p === value) return true
  if (p.includes('/') || value.includes('/')) {
    return matchGlobAgainstRelPath(p.replace(/^\/+/, ''), value.replace(/^\/+/, ''))
  }
  const escaped = p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`).test(value)
}

function matchesAnyPattern(value: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matchResourcePattern(value, p))
}

// ============================================================================
// Capability Attenuation (Monotonic Least-Privilege Sub-Delegation)
// ============================================================================

export interface AttenuateAuthTokenInput {
  readonly sub?: string | undefined
  readonly scopes?: readonly string[] | undefined
  readonly surfaces?: readonly AuthSurfaceKind[] | undefined
  readonly tenants?: readonly string[] | undefined
  readonly filesystem?: AuthFilesystemPolicy | undefined
  readonly mcp?: AuthMcpPolicy | undefined
  readonly cli?: AuthCliPolicy | undefined
  readonly acp?: AuthAcpPolicy | undefined
  readonly vault?: AuthVaultPolicy | undefined
  readonly studio?: AuthStudioPolicy | undefined
  readonly ttlSec?: number | undefined
  readonly aud?: string | undefined
  readonly nowSec?: number | undefined
}

function assertSubsetStrings(
  requested: readonly string[] | undefined,
  parent: readonly string[] | undefined,
  label: string,
): readonly string[] | undefined {
  if (!requested) return parent
  if (!parent || parent.length === 0 || parent.includes('*')) return requested
  for (const item of requested) {
    if (!parent.some((p) => matchResourcePattern(item, p))) {
      throw new AuthError({
        code: 'ESCALATION_DENIED',
        message: `Cannot attenuate ${label}: '${item}' is not permitted by parent principal.`,
      })
    }
  }
  return requested
}

function mergeDenyLists(
  parentDeny: readonly string[] | undefined,
  childDeny: readonly string[] | undefined,
): readonly string[] | undefined {
  const merged = [...new Set([...(parentDeny ?? []), ...(childDeny ?? [])])]
  return merged.length > 0 ? merged : undefined
}

export async function attenuatePrincipalToSignedToken(
  parent: AuthPrincipal,
  constraints: AttenuateAuthTokenInput,
  signingSecret: string,
  options?: { readonly kid?: string | undefined; readonly issuer?: string | undefined },
): Promise<string> {
  const nextScopes = constraints.scopes ? [...constraints.scopes] : [...parent.scopes]
  for (const reqScope of nextScopes) {
    if (!hasScope(parent.scopes, reqScope)) {
      throw new AuthError({
        code: 'ESCALATION_DENIED',
        message: `Cannot attenuate token: scope '${reqScope}' is not granted to parent '${parent.id}'.`,
      })
    }
  }

  let nextSurfaces: readonly AuthSurfaceKind[] | undefined = parent.surfaces
  if (constraints.surfaces) {
    if (parent.surfaces && parent.surfaces.length > 0) {
      for (const s of constraints.surfaces) {
        if (!parent.surfaces.includes(s)) {
          throw new AuthError({
            code: 'ESCALATION_DENIED',
            message: `Cannot attenuate token: surface '${s}' is not permitted for parent '${parent.id}'.`,
          })
        }
      }
    }
    nextSurfaces = [...constraints.surfaces]
  }

  const nextTenants = assertSubsetStrings(constraints.tenants, parent.tenants, 'tenants')

  let nextFilesystem: AuthFilesystemPolicy | undefined = parent.filesystem
  if (constraints.filesystem || parent.filesystem) {
    const pFs = parent.filesystem
    const cFs = constraints.filesystem
    if (
      pFs?.workspacePolicy &&
      cFs?.workspacePolicy &&
      !isWorkspacePolicyWithinCeiling(cFs.workspacePolicy, pFs.workspacePolicy)
    ) {
      throw new AuthError({
        code: 'ESCALATION_DENIED',
        message: `Cannot escalate filesystem workspacePolicy from '${pFs.workspacePolicy}' to '${cFs.workspacePolicy}'.`,
      })
    }
    const allowPaths = assertSubsetStrings(cFs?.allowPaths, pFs?.allowPaths, 'filesystem.allowPaths')
    const denyPaths = mergeDenyLists(pFs?.denyPaths, cFs?.denyPaths)
    const operations = cFs?.operations
      ? pFs?.operations
        ? cFs.operations.filter((op) => {
            if (!pFs.operations!.includes(op)) {
              throw new AuthError({
                code: 'ESCALATION_DENIED',
                message: `Cannot escalate filesystem operation '${op}'.`,
              })
            }
            return true
          })
        : [...cFs.operations]
      : pFs?.operations
    const maxReadBytes =
      pFs?.maxReadBytes !== undefined && cFs?.maxReadBytes !== undefined
        ? Math.min(pFs.maxReadBytes, cFs.maxReadBytes)
        : (cFs?.maxReadBytes ?? pFs?.maxReadBytes)
    const maxWriteBytes =
      pFs?.maxWriteBytes !== undefined && cFs?.maxWriteBytes !== undefined
        ? Math.min(pFs.maxWriteBytes, cFs.maxWriteBytes)
        : (cFs?.maxWriteBytes ?? pFs?.maxWriteBytes)
    const workspacePolicy = cFs?.workspacePolicy ?? pFs?.workspacePolicy
    nextFilesystem = {
      ...(allowPaths ? { allowPaths: [...allowPaths] } : {}),
      ...(denyPaths ? { denyPaths: [...denyPaths] } : {}),
      ...(operations ? { operations: [...operations] } : {}),
      ...(workspacePolicy ? { workspacePolicy } : {}),
      ...(maxReadBytes !== undefined ? { maxReadBytes } : {}),
      ...(maxWriteBytes !== undefined ? { maxWriteBytes } : {}),
    }
  }

  let nextMcp: AuthMcpPolicy | undefined = parent.mcp
  if (constraints.mcp || parent.mcp) {
    const pMcp = parent.mcp
    const cMcp = constraints.mcp
    const allowServers = assertSubsetStrings(cMcp?.allowServers, pMcp?.allowServers, 'mcp.allowServers')
    const allowTools = assertSubsetStrings(cMcp?.allowTools, pMcp?.allowTools, 'mcp.allowTools')
    const denyTools = mergeDenyLists(pMcp?.denyTools, cMcp?.denyTools)
    const allowResources = assertSubsetStrings(
      cMcp?.allowResources,
      pMcp?.allowResources,
      'mcp.allowResources',
    )
    const operations = cMcp?.operations
      ? pMcp?.operations
        ? cMcp.operations.filter((op) => {
            if (!pMcp.operations!.includes(op)) {
              throw new AuthError({
                code: 'ESCALATION_DENIED',
                message: `Cannot escalate MCP operation '${op}'.`,
              })
            }
            return true
          })
        : [...cMcp.operations]
      : pMcp?.operations
    nextMcp = {
      ...(allowServers ? { allowServers: [...allowServers] } : {}),
      ...(allowTools ? { allowTools: [...allowTools] } : {}),
      ...(denyTools ? { denyTools: [...denyTools] } : {}),
      ...(allowResources ? { allowResources: [...allowResources] } : {}),
      ...(operations ? { operations: [...operations] } : {}),
    }
  }

  let nextCli: AuthCliPolicy | undefined = parent.cli
  if (constraints.cli || parent.cli) {
    const pCli = parent.cli
    const cCli = constraints.cli
    const allowBinaries = assertSubsetStrings(cCli?.allowBinaries, pCli?.allowBinaries, 'cli.allowBinaries')
    const denyBinaries = mergeDenyLists(pCli?.denyBinaries, cCli?.denyBinaries)
    const allowSubcommands = assertSubsetStrings(
      cCli?.allowSubcommands,
      pCli?.allowSubcommands,
      'cli.allowSubcommands',
    )
    const denyArgPatterns = mergeDenyLists(pCli?.denyArgPatterns, cCli?.denyArgPatterns)
    const allowCwds = assertSubsetStrings(cCli?.allowCwds, pCli?.allowCwds, 'cli.allowCwds')
    const allowEnvKeys = assertSubsetStrings(cCli?.allowEnvKeys, pCli?.allowEnvKeys, 'cli.allowEnvKeys')
    const operations = cCli?.operations
      ? pCli?.operations
        ? cCli.operations.filter((op) => {
            if (!pCli.operations!.includes(op)) {
              throw new AuthError({
                code: 'ESCALATION_DENIED',
                message: `Cannot escalate CLI operation '${op}'.`,
              })
            }
            return true
          })
        : [...cCli.operations]
      : pCli?.operations
    nextCli = {
      ...(allowBinaries ? { allowBinaries: [...allowBinaries] } : {}),
      ...(denyBinaries ? { denyBinaries: [...denyBinaries] } : {}),
      ...(allowSubcommands ? { allowSubcommands: [...allowSubcommands] } : {}),
      ...(denyArgPatterns ? { denyArgPatterns: [...denyArgPatterns] } : {}),
      ...(allowCwds ? { allowCwds: [...allowCwds] } : {}),
      ...(allowEnvKeys ? { allowEnvKeys: [...allowEnvKeys] } : {}),
      ...(operations ? { operations: [...operations] } : {}),
    }
  }

  let nextAcp: AuthAcpPolicy | undefined = parent.acp
  if (constraints.acp || parent.acp) {
    const pAcp = parent.acp
    const cAcp = constraints.acp
    if (
      pAcp?.maxWorkspacePolicy &&
      cAcp?.maxWorkspacePolicy &&
      !isWorkspacePolicyWithinCeiling(cAcp.maxWorkspacePolicy, pAcp.maxWorkspacePolicy)
    ) {
      throw new AuthError({
        code: 'ESCALATION_DENIED',
        message: `Cannot escalate ACP maxWorkspacePolicy from '${pAcp.maxWorkspacePolicy}' to '${cAcp.maxWorkspacePolicy}'.`,
      })
    }
    const allowAgents = assertSubsetStrings(cAcp?.allowAgents, pAcp?.allowAgents, 'acp.allowAgents')
    const maxWorkspacePolicy = cAcp?.maxWorkspacePolicy ?? pAcp?.maxWorkspacePolicy
    const operations = cAcp?.operations
      ? pAcp?.operations
        ? cAcp.operations.filter((op) => {
            if (!pAcp.operations!.includes(op)) {
              throw new AuthError({
                code: 'ESCALATION_DENIED',
                message: `Cannot escalate ACP operation '${op}'.`,
              })
            }
            return true
          })
        : [...cAcp.operations]
      : pAcp?.operations
    nextAcp = {
      ...(allowAgents ? { allowAgents: [...allowAgents] } : {}),
      ...(operations ? { operations: [...operations] } : {}),
      ...(maxWorkspacePolicy ? { maxWorkspacePolicy } : {}),
    }
  }

  let nextVault: AuthVaultPolicy | undefined = parent.vault
  if (constraints.vault || parent.vault) {
    const pV = parent.vault
    const cV = constraints.vault
    const allowVaultKeys = assertSubsetStrings(cV?.allowVaultKeys, pV?.allowVaultKeys, 'vault.allowVaultKeys')
    const allowRefs = assertSubsetStrings(cV?.allowRefs, pV?.allowRefs, 'vault.allowRefs')
    const denyRefs = mergeDenyLists(pV?.denyRefs, cV?.denyRefs)
    const operations = cV?.operations
      ? pV?.operations
        ? cV.operations.filter((op) => {
            if (!pV.operations!.includes(op)) {
              throw new AuthError({
                code: 'ESCALATION_DENIED',
                message: `Cannot escalate vault operation '${op}'.`,
              })
            }
            return true
          })
        : [...cV.operations]
      : pV?.operations
    nextVault = {
      ...(allowVaultKeys ? { allowVaultKeys: [...allowVaultKeys] } : {}),
      ...(allowRefs ? { allowRefs: [...allowRefs] } : {}),
      ...(denyRefs ? { denyRefs: [...denyRefs] } : {}),
      ...(operations ? { operations: [...operations] } : {}),
    }
  }

  let nextStudio: AuthStudioPolicy | undefined = parent.studio
  if (constraints.studio || parent.studio) {
    const pS = parent.studio
    const cS = constraints.studio
    const allowWorkspaces = assertSubsetStrings(
      cS?.allowWorkspaces,
      pS?.allowWorkspaces,
      'studio.allowWorkspaces',
    )
    const operations = cS?.operations
      ? pS?.operations
        ? cS.operations.filter((op) => {
            if (!pS.operations!.includes(op)) {
              throw new AuthError({
                code: 'ESCALATION_DENIED',
                message: `Cannot escalate studio operation '${op}'.`,
              })
            }
            return true
          })
        : [...cS.operations]
      : pS?.operations
    nextStudio = {
      ...(allowWorkspaces ? { allowWorkspaces: [...allowWorkspaces] } : {}),
      ...(operations ? { operations: [...operations] } : {}),
    }
  }

  const nowSec = constraints.nowSec ?? Math.floor(Date.now() / 1000)
  const requestedTtl = constraints.ttlSec ?? 60
  let effectiveTtl = requestedTtl
  if (parent.expiresAt !== undefined) {
    const remaining = parent.expiresAt - nowSec
    if (remaining < 1) {
      throw new AuthError({
        code: 'TOKEN_EXPIRED',
        message: 'Cannot attenuate an already expired parent principal.',
      })
    }
    effectiveTtl = Math.min(requestedTtl, remaining)
  }

  const delegationChain = [...(parent.delegationChain ?? []), parent.id]

  return issueSignedAuthToken(
    {
      sub: constraints.sub ?? parent.id,
      ...(parent.name ? { name: parent.name } : {}),
      roles: parent.roles,
      scopes: nextScopes,
      ...(nextSurfaces ? { surfaces: nextSurfaces } : {}),
      ...(nextTenants ? { tenants: nextTenants } : {}),
      ...(nextFilesystem ? { filesystem: nextFilesystem } : {}),
      ...(nextMcp ? { mcp: nextMcp } : {}),
      ...(nextCli ? { cli: nextCli } : {}),
      ...(nextAcp ? { acp: nextAcp } : {}),
      ...(nextVault ? { vault: nextVault } : {}),
      ...(nextStudio ? { studio: nextStudio } : {}),
      ttlSec: effectiveTtl,
      ...(options?.kid ? { kid: options.kid } : {}),
      ...(options?.issuer ?? parent.issuer ? { iss: options?.issuer ?? parent.issuer } : {}),
      ...(constraints.aud ?? parent.audience ? { aud: constraints.aud ?? parent.audience } : {}),
      act: delegationChain,
      nowSec,
    },
    signingSecret,
  )
}

// ============================================================================
// Surface Authorization Evaluator
// ============================================================================

export function evaluatePrincipalAuthorization(
  principal: AuthPrincipal,
  request: AuthzRequest,
): { readonly allowed: boolean; readonly code?: AuthDenialCode | undefined; readonly reason?: string | undefined } {
  // 1. Surface allowlist
  if (principal.surfaces && principal.surfaces.length > 0) {
    if (!principal.surfaces.includes(request.surface)) {
      return {
        allowed: false,
        code: 'SURFACE_FORBIDDEN',
        reason: `Principal '${principal.id}' is not permitted on surface '${request.surface}'.`,
      }
    }
  }

  // 2. Tenant isolation
  if (request.tenant && principal.tenants && principal.tenants.length > 0) {
    if (!matchesAnyPattern(request.tenant, principal.tenants)) {
      return {
        allowed: false,
        code: 'TENANT_FORBIDDEN',
        reason: `Principal '${principal.id}' is not permitted for tenant '${request.tenant}'.`,
      }
    }
  }

  // 3. Required scopes
  if (request.requiredScopes && request.requiredScopes.length > 0) {
    if (!hasAllScopes(principal.scopes, request.requiredScopes)) {
      return {
        allowed: false,
        code: 'SCOPE_DENIED',
        reason: `Principal '${principal.id}' lacks required scope(s): [${request.requiredScopes.join(', ')}].`,
      }
    }
  }
  if (request.requiredAnyScopes && request.requiredAnyScopes.length > 0) {
    if (!hasAnyScope(principal.scopes, request.requiredAnyScopes)) {
      return {
        allowed: false,
        code: 'SCOPE_DENIED',
        reason: `Principal '${principal.id}' lacks any of required scopes: [${request.requiredAnyScopes.join(', ')}].`,
      }
    }
  }

  // 4. Surface-specific ACL checks
  if (request.filesystem && principal.filesystem) {
    const fsPolicy = principal.filesystem
    const fsReq = request.filesystem
    if (fsPolicy.operations && fsPolicy.operations.length > 0) {
      if (!fsPolicy.operations.includes(fsReq.operation)) {
        return {
          allowed: false,
          code: 'OPERATION_DENIED',
          reason: `Filesystem operation '${fsReq.operation}' is denied for principal '${principal.id}'.`,
        }
      }
    }
    if (
      fsPolicy.workspacePolicy === 'read-only' &&
      (fsReq.operation === 'write' || fsReq.operation === 'delete')
    ) {
      return {
        allowed: false,
        code: 'WORKSPACE_POLICY_EXCEEDED',
        reason: `Filesystem operation '${fsReq.operation}' is forbidden under read-only workspace policy.`,
      }
    }
    if (
      fsPolicy.workspacePolicy &&
      fsReq.requestedWorkspacePolicy &&
      !isWorkspacePolicyWithinCeiling(fsReq.requestedWorkspacePolicy, fsPolicy.workspacePolicy)
    ) {
      return {
        allowed: false,
        code: 'WORKSPACE_POLICY_EXCEEDED',
        reason: `Requested workspace policy '${fsReq.requestedWorkspacePolicy}' exceeds ceiling '${fsPolicy.workspacePolicy}'.`,
      }
    }
    const normalizedRel = fsReq.relPath.replace(/\\/g, '/').replace(/^\/+/, '')
    const isRootScan = fsReq.operation === 'scan' && (normalizedRel === '' || normalizedRel === '.')
    if (!isRootScan && fsPolicy.denyPaths && fsPolicy.denyPaths.length > 0) {
      if (matchesAnyPattern(normalizedRel, fsPolicy.denyPaths)) {
        return {
          allowed: false,
          code: 'PATH_DENIED',
          reason: `Filesystem path '${normalizedRel}' matches a denied path rule.`,
        }
      }
    }
    if (!isRootScan && fsPolicy.allowPaths && fsPolicy.allowPaths.length > 0) {
      if (!matchesAnyPattern(normalizedRel, fsPolicy.allowPaths)) {
        return {
          allowed: false,
          code: 'PATH_DENIED',
          reason: `Filesystem path '${normalizedRel}' is outside allowed path rules.`,
        }
      }
    }
    if (
      fsReq.operation === 'read' &&
      fsPolicy.maxReadBytes !== undefined &&
      fsReq.bytes !== undefined &&
      fsReq.bytes > fsPolicy.maxReadBytes
    ) {
      return {
        allowed: false,
        code: 'BYTE_LIMIT_EXCEEDED',
        reason: `Read size ${fsReq.bytes} bytes exceeds principal maxReadBytes (${fsPolicy.maxReadBytes}).`,
      }
    }
    if (
      fsReq.operation === 'write' &&
      fsPolicy.maxWriteBytes !== undefined &&
      fsReq.bytes !== undefined &&
      fsReq.bytes > fsPolicy.maxWriteBytes
    ) {
      return {
        allowed: false,
        code: 'BYTE_LIMIT_EXCEEDED',
        reason: `Write size ${fsReq.bytes} bytes exceeds principal maxWriteBytes (${fsPolicy.maxWriteBytes}).`,
      }
    }
  }

  if (request.mcp && principal.mcp) {
    const mcpPolicy = principal.mcp
    const mcpReq = request.mcp
    if (mcpPolicy.operations && mcpPolicy.operations.length > 0) {
      if (!mcpPolicy.operations.includes(mcpReq.operation)) {
        return {
          allowed: false,
          code: 'OPERATION_DENIED',
          reason: `MCP operation '${mcpReq.operation}' is denied for principal '${principal.id}'.`,
        }
      }
    }
    if (mcpReq.serverId && mcpPolicy.allowServers && mcpPolicy.allowServers.length > 0) {
      if (!matchesAnyPattern(mcpReq.serverId, mcpPolicy.allowServers)) {
        return {
          allowed: false,
          code: 'SERVER_DENIED',
          reason: `MCP server '${mcpReq.serverId}' is not permitted for principal '${principal.id}'.`,
        }
      }
    }
    if (mcpReq.toolName) {
      if (mcpPolicy.denyTools && mcpPolicy.denyTools.length > 0) {
        if (matchesAnyPattern(mcpReq.toolName, mcpPolicy.denyTools)) {
          return {
            allowed: false,
            code: 'TOOL_DENIED',
            reason: `MCP tool '${mcpReq.toolName}' is explicitly denied.`,
          }
        }
      }
      if (mcpPolicy.allowTools && mcpPolicy.allowTools.length > 0) {
        if (!matchesAnyPattern(mcpReq.toolName, mcpPolicy.allowTools)) {
          return {
            allowed: false,
            code: 'TOOL_DENIED',
            reason: `MCP tool '${mcpReq.toolName}' is not in principal allowTools.`,
          }
        }
      }
    }
    if (mcpReq.resourceUri && mcpPolicy.allowResources && mcpPolicy.allowResources.length > 0) {
      if (!matchesAnyPattern(mcpReq.resourceUri, mcpPolicy.allowResources)) {
        return {
          allowed: false,
          code: 'RESOURCE_DENIED',
          reason: `MCP resource '${mcpReq.resourceUri}' is not in principal allowResources.`,
        }
      }
    }
  }

  if (request.cli && principal.cli) {
    const cliPolicy = principal.cli
    const cliReq = request.cli
    if (cliPolicy.operations && cliPolicy.operations.length > 0) {
      if (!cliPolicy.operations.includes(cliReq.operation)) {
        return {
          allowed: false,
          code: 'OPERATION_DENIED',
          reason: `CLI operation '${cliReq.operation}' is denied for principal '${principal.id}'.`,
        }
      }
    }
    if (cliPolicy.denyBinaries && cliPolicy.denyBinaries.length > 0) {
      if (matchesAnyPattern(cliReq.binary, cliPolicy.denyBinaries)) {
        return {
          allowed: false,
          code: 'BINARY_DENIED',
          reason: `CLI binary '${cliReq.binary}' is explicitly denied.`,
        }
      }
    }
    if (cliPolicy.allowBinaries && cliPolicy.allowBinaries.length > 0) {
      if (!matchesAnyPattern(cliReq.binary, cliPolicy.allowBinaries)) {
        return {
          allowed: false,
          code: 'BINARY_DENIED',
          reason: `CLI binary '${cliReq.binary}' is not in principal allowBinaries.`,
        }
      }
    }
    const args = cliReq.args ?? []
    if (cliPolicy.allowSubcommands && cliPolicy.allowSubcommands.length > 0) {
      const firstToken = args.find((a) => !a.startsWith('-'))
      if (!firstToken || !matchesAnyPattern(firstToken, cliPolicy.allowSubcommands)) {
        return {
          allowed: false,
          code: 'SUBCOMMAND_DENIED',
          reason: `CLI subcommand '${firstToken ?? '<none>'}' is not permitted.`,
        }
      }
    }
    if (cliPolicy.denyArgPatterns && cliPolicy.denyArgPatterns.length > 0) {
      for (const arg of args) {
        for (const pattern of cliPolicy.denyArgPatterns) {
          if (arg.includes(pattern) || matchResourcePattern(arg, pattern)) {
            return {
              allowed: false,
              code: 'ARG_DENIED',
              reason: `CLI argument blocked by denyArgPatterns rule '${pattern}'.`,
            }
          }
        }
      }
    }
    if (cliReq.cwd && cliPolicy.allowCwds && cliPolicy.allowCwds.length > 0) {
      const normalizedCwd = cliReq.cwd.replace(/\\/g, '/')
      const allowed = cliPolicy.allowCwds.some((allowedRoot) => {
        const cleanRoot = allowedRoot.replace(/\\/g, '/').replace(/\/+$/, '')
        return normalizedCwd === cleanRoot || normalizedCwd.startsWith(`${cleanRoot}/`)
      })
      if (!allowed) {
        return {
          allowed: false,
          code: 'CWD_DENIED',
          reason: `CLI working directory '${cliReq.cwd}' is outside principal allowCwds.`,
        }
      }
    }
  }

  if (request.acp && principal.acp) {
    const acpPolicy = principal.acp
    const acpReq = request.acp
    if (acpPolicy.operations && acpPolicy.operations.length > 0) {
      if (!acpPolicy.operations.includes(acpReq.operation)) {
        return {
          allowed: false,
          code: 'OPERATION_DENIED',
          reason: `ACP operation '${acpReq.operation}' is denied for principal '${principal.id}'.`,
        }
      }
    }
    if (acpReq.agentId && acpPolicy.allowAgents && acpPolicy.allowAgents.length > 0) {
      if (!matchesAnyPattern(acpReq.agentId, acpPolicy.allowAgents)) {
        return {
          allowed: false,
          code: 'AGENT_DENIED',
          reason: `ACP agent '${acpReq.agentId}' is not permitted for principal '${principal.id}'.`,
        }
      }
    }
    if (
      acpReq.workspacePolicy &&
      acpPolicy.maxWorkspacePolicy &&
      !isWorkspacePolicyWithinCeiling(acpReq.workspacePolicy, acpPolicy.maxWorkspacePolicy)
    ) {
      return {
        allowed: false,
        code: 'WORKSPACE_POLICY_EXCEEDED',
        reason: `ACP workspacePolicy '${acpReq.workspacePolicy}' exceeds principal ceiling '${acpPolicy.maxWorkspacePolicy}'.`,
      }
    }
  }

  if (request.vault && principal.vault) {
    const vaultPolicy = principal.vault
    const vaultReq = request.vault
    if (vaultPolicy.operations && vaultPolicy.operations.length > 0) {
      if (!vaultPolicy.operations.includes(vaultReq.operation)) {
        return {
          allowed: false,
          code: 'OPERATION_DENIED',
          reason: `Vault operation '${vaultReq.operation}' is denied for principal '${principal.id}'.`,
        }
      }
    }
    if (vaultReq.vaultKey && vaultPolicy.allowVaultKeys && vaultPolicy.allowVaultKeys.length > 0) {
      if (!matchesAnyPattern(vaultReq.vaultKey, vaultPolicy.allowVaultKeys)) {
        return {
          allowed: false,
          code: 'VAULT_KEY_DENIED',
          reason: `Vault key '${vaultReq.vaultKey}' is not permitted for principal '${principal.id}'.`,
        }
      }
    }
    if (vaultReq.refName) {
      if (vaultPolicy.denyRefs && vaultPolicy.denyRefs.length > 0) {
        if (matchesAnyPattern(vaultReq.refName, vaultPolicy.denyRefs)) {
          return {
            allowed: false,
            code: 'REF_DENIED',
            reason: `Vault ref '${vaultReq.refName}' is explicitly denied.`,
          }
        }
      }
      if (vaultPolicy.allowRefs && vaultPolicy.allowRefs.length > 0) {
        if (!matchesAnyPattern(vaultReq.refName, vaultPolicy.allowRefs)) {
          return {
            allowed: false,
            code: 'REF_DENIED',
            reason: `Vault ref '${vaultReq.refName}' is not in principal allowRefs.`,
          }
        }
      }
    }
  }

  if (request.studio && principal.studio) {
    const studioPolicy = principal.studio
    const studioReq = request.studio
    if (studioPolicy.operations && studioPolicy.operations.length > 0) {
      if (!studioPolicy.operations.includes(studioReq.operation)) {
        return {
          allowed: false,
          code: 'OPERATION_DENIED',
          reason: `Studio operation '${studioReq.operation}' is denied for principal '${principal.id}'.`,
        }
      }
    }
    if (
      studioReq.workspaceId &&
      studioPolicy.allowWorkspaces &&
      studioPolicy.allowWorkspaces.length > 0
    ) {
      if (!matchesAnyPattern(studioReq.workspaceId, studioPolicy.allowWorkspaces)) {
        return {
          allowed: false,
          code: 'WORKSPACE_DENIED',
          reason: `Studio workspace '${studioReq.workspaceId}' is not permitted for principal '${principal.id}'.`,
        }
      }
    }
  }

  return { allowed: true }
}

// ============================================================================
// Multi-Provider Pluggable Auth Engine Factory
// ============================================================================

export function createAuthEngine(options: AuthEngineOptions = {}): AuthEngine {
  const mode: AuthDecisionMode = options.mode ?? 'enforce'
  const clockSkewSec = options.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC
  const defaultDeny = options.defaultDeny ?? true
  const nowFn = options.now ?? (() => Date.now())
  const signingKeys: Record<string, string> = {}
  if (options.signingKeys) {
    for (const [kid, secret] of Object.entries(options.signingKeys)) {
      if (kid.trim() && secret && secret.trim()) {
        signingKeys[kid] = secret
      }
    }
  }
  const defaultSigningKeyId =
    options.defaultSigningKeyId ?? Object.keys(signingKeys)[0]

  const staticEntries: readonly StaticTokenEntry[] = (options.staticTokens ?? []).filter(
    (e) => e.token && e.token.trim().length > 0,
  )
  const customVerifiers: readonly AuthVerifier[] = options.customVerifiers ?? []
  const revokedIds = new Set<string>(options.revokedTokenIds ?? [])

  const isTokenRevoked = async (tokenId: string): Promise<boolean> => {
    if (revokedIds.has(tokenId)) return true
    if (options.isRevoked) {
      return Boolean(await options.isRevoked(tokenId))
    }
    return false
  }

  const emitAudit = async (event: AuthAuditEvent): Promise<void> => {
    if (!options.auditSink) return
    try {
      await options.auditSink(event)
    } catch {
      // Never allow audit sink errors to bypass or corrupt auth decisions
    }
  }

  const authenticate = async (
    credential: AuthCredential | null | undefined,
    context?: { readonly surface?: AuthSurfaceKind | undefined },
  ): Promise<AuthzDecision> => {
    if (!credential || !credential.token || !credential.token.trim()) {
      return {
        allowed: mode === 'audit-only',
        enforced: mode === 'enforce',
        code: 'UNAUTHENTICATED',
        reason: 'Missing authentication credential.',
        httpStatus: 401,
        jsonRpcCode: -32001,
      }
    }

    const rawToken = credential.token.trim()
    const nowSec = Math.floor(nowFn() / 1000)

    // 1. Signed capability token (`oa1.<payload>.<sig>`)
    if (rawToken.startsWith(`${SIGNED_TOKEN_PREFIX}.`)) {
      const verified = await verifySignedAuthToken(rawToken, {
        signingKeys,
        expectedIssuer: options.issuer,
        expectedAudience: options.audience,
        clockSkewSec,
        nowSec,
        isRevoked: isTokenRevoked,
      })
      if (verified.ok && verified.principal) {
        return {
          allowed: true,
          enforced: mode === 'enforce',
          httpStatus: 200,
          principal: verified.principal,
        }
      }
      return {
        allowed: mode === 'audit-only',
        enforced: mode === 'enforce',
        code: verified.code ?? 'INVALID_CREDENTIAL',
        reason: verified.reason ?? 'Signed token verification failed.',
        httpStatus: 401,
        jsonRpcCode: -32001,
      }
    }

    // 2. Static Bearer / API-Key table (constant-time scan across all entries)
    let matchedEntry: StaticTokenEntry | undefined
    for (const entry of staticEntries) {
      const schemeMatches =
        !entry.scheme ||
        credential.scheme === 'env' ||
        entry.scheme === credential.scheme
      const tokenMatches = constantTimeEqualStrings(rawToken, entry.token)
      if (schemeMatches && tokenMatches && !matchedEntry) {
        matchedEntry = entry
      }
    }
    if (matchedEntry) {
      const principal: AuthPrincipal = {
        ...matchedEntry.principal,
        scheme: matchedEntry.principal.scheme ?? credential.scheme,
      }
      return {
        allowed: true,
        enforced: mode === 'enforce',
        httpStatus: 200,
        principal,
      }
    }

    // 3. Pluggable custom verifiers (OIDC/JWKS/mTLS/Cloudflare Access/DB)
    for (const verifier of customVerifiers) {
      const res = await verifier.verify(credential, {
        nowSec,
        ...(context?.surface ? { surface: context.surface } : {}),
      })
      if (!res.matched) continue
      if (res.ok && res.principal) {
        if (res.principal.tokenId && (await isTokenRevoked(res.principal.tokenId))) {
          return {
            allowed: mode === 'audit-only',
            enforced: mode === 'enforce',
            code: 'TOKEN_REVOKED',
            reason: `Token '${res.principal.tokenId}' has been revoked.`,
            httpStatus: 401,
            jsonRpcCode: -32001,
          }
        }
        return {
          allowed: true,
          enforced: mode === 'enforce',
          httpStatus: 200,
          principal: res.principal,
        }
      }
      return {
        allowed: mode === 'audit-only',
        enforced: mode === 'enforce',
        code: res.code ?? 'INVALID_CREDENTIAL',
        reason: res.reason ?? `Custom verifier '${verifier.name}' rejected credential.`,
        httpStatus: 401,
        jsonRpcCode: -32001,
      }
    }

    return {
      allowed: mode === 'audit-only',
      enforced: mode === 'enforce',
      code: 'INVALID_CREDENTIAL',
      reason: 'Credential did not match any configured key or verifier.',
      httpStatus: 401,
      jsonRpcCode: -32001,
    }
  }

  const authorizePrincipal = async (
    principal: AuthPrincipal,
    request: AuthzRequest,
  ): Promise<AuthzDecision> => {
    const evalRes = evaluatePrincipalAuthorization(principal, request)
    const allowed = evalRes.allowed || mode === 'audit-only'
    const decision: AuthzDecision = evalRes.allowed
      ? {
          allowed: true,
          enforced: mode === 'enforce',
          httpStatus: 200,
          principal,
        }
      : {
          allowed,
          enforced: mode === 'enforce',
          code: evalRes.code ?? 'SCOPE_DENIED',
          reason: evalRes.reason ?? 'Authorization denied.',
          httpStatus: 403,
          jsonRpcCode: -32003,
          principal,
        }

    await emitAudit({
      timestamp: new Date(nowFn()).toISOString(),
      surface: request.surface,
      action: request.action,
      allowed: evalRes.allowed,
      enforced: mode === 'enforce',
      ...(evalRes.code ? { code: evalRes.code } : {}),
      ...(evalRes.reason ? { reason: evalRes.reason } : {}),
      principalId: principal.id,
      scheme: principal.scheme,
      ...(principal.tokenId ? { tokenId: principal.tokenId } : {}),
      ...(request.tenant ? { tenant: request.tenant } : {}),
      ...(request.resource ? { resource: request.resource } : {}),
    })

    return decision
  }

  const authenticateAndAuthorize = async (
    credential: AuthCredential | null | undefined,
    request: AuthzRequest,
  ): Promise<AuthzDecision> => {
    const authRes = await authenticate(credential, { surface: request.surface })
    if (!authRes.principal) {
      await emitAudit({
        timestamp: new Date(nowFn()).toISOString(),
        surface: request.surface,
        action: request.action,
        allowed: false,
        enforced: mode === 'enforce',
        code: authRes.code ?? 'UNAUTHENTICATED',
        ...(authRes.reason ? { reason: authRes.reason } : {}),
        ...(credential?.scheme ? { scheme: credential.scheme } : {}),
        ...(credential?.token ? { tokenFingerprint: computeTokenFingerprint(credential.token) } : {}),
        ...(request.tenant ? { tenant: request.tenant } : {}),
        ...(request.resource ? { resource: request.resource } : {}),
      })
      return authRes
    }
    return authorizePrincipal(authRes.principal, request)
  }

  const assertAuthorized = async (
    credential: AuthCredential | null | undefined,
    request: AuthzRequest,
  ): Promise<AuthPrincipal> => {
    const decision = await authenticateAndAuthorize(credential, request)
    if (!decision.allowed || !decision.principal) {
      throw new AuthError({
        code: decision.code ?? 'UNAUTHENTICATED',
        message: decision.reason ?? 'Authentication or authorization failed.',
        httpStatus: decision.httpStatus === 200 ? 403 : decision.httpStatus,
        ...(decision.jsonRpcCode !== undefined ? { jsonRpcCode: decision.jsonRpcCode } : {}),
        surface: request.surface,
        ...(request.requiredScopes ? { requiredScopes: request.requiredScopes } : {}),
      })
    }
    return decision.principal
  }

  const resolveSigningKey = (
    requestedKid?: string,
  ): { readonly kid: string; readonly secret: string } => {
    const kid = requestedKid ?? defaultSigningKeyId
    if (!kid || !signingKeys[kid]) {
      throw new Error(
        `No active HMAC-SHA256 signing key configured${requestedKid ? ` for kid '${requestedKid}'` : ''}.`,
      )
    }
    return { kid, secret: signingKeys[kid]! }
  }

  return {
    mode,
    ...(options.issuer ? { issuer: options.issuer } : {}),
    ...(options.audience ? { audience: options.audience } : {}),
    clockSkewSec,
    defaultDeny,
    ...(defaultSigningKeyId ? { defaultSigningKeyId } : {}),
    authenticate,
    authorizePrincipal,
    authenticateAndAuthorize,
    assertAuthorized,
    async issueToken(input, issueOpts) {
      const { kid, secret } = resolveSigningKey(issueOpts?.kid ?? input.kid)
      return issueSignedAuthToken(
        {
          ...input,
          kid,
          ...(input.iss ?? options.issuer ? { iss: input.iss ?? options.issuer } : {}),
          ...(input.aud ?? options.audience ? { aud: input.aud ?? options.audience } : {}),
          nowSec: input.nowSec ?? Math.floor(nowFn() / 1000),
        },
        secret,
      )
    },
    async attenuateToken(parent, constraints, attenuateOpts) {
      const { kid, secret } = resolveSigningKey(attenuateOpts?.kid)
      let parentPrincipal: AuthPrincipal
      if (typeof parent === 'string') {
        const res = await authenticate({ scheme: 'bearer', token: parent })
        if (!res.allowed || !res.principal) {
          throw new AuthError({
            code: res.code ?? 'INVALID_CREDENTIAL',
            message: res.reason ?? 'Parent token could not be verified for attenuation.',
          })
        }
        parentPrincipal = res.principal
      } else {
        parentPrincipal = parent
      }
      return attenuatePrincipalToSignedToken(
        parentPrincipal,
        {
          ...constraints,
          nowSec: constraints.nowSec ?? Math.floor(nowFn() / 1000),
        },
        secret,
        { kid, issuer: options.issuer },
      )
    },
    revokeTokenId(tokenId: string) {
      if (tokenId.trim()) revokedIds.add(tokenId.trim())
    },
    isTokenRevoked,
  }
}

// ============================================================================
// Declarative Policy Instantiation (`AuthPolicySpec` + env map -> `AuthEngine`)
// ============================================================================

export interface BuildAuthEngineFromPolicyOptions {
  readonly policy: AuthPolicySpec
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly customVerifiers?: readonly AuthVerifier[] | undefined
  readonly auditSink?: AuthAuditSink | undefined
  readonly failOnMissingSecrets?: boolean | undefined
  readonly now?: (() => number) | undefined
}

export function buildAuthEngineFromPolicy(
  options: BuildAuthEngineFromPolicyOptions,
): AuthEngine {
  const policy = AuthPolicySpecZodSchema.parse(options.policy)
  const env = options.env ?? {}
  const failOnMissing = options.failOnMissingSecrets ?? true

  const signingKeys: Record<string, string> = {}
  let defaultSigningKeyId: string | undefined
  for (const keyRef of policy.signingKeys ?? []) {
    const val = env[keyRef.secretEnv]?.trim()
    if (!val) {
      if (failOnMissing) {
        throw new Error(
          `Auth policy '${policy.id}' references missing/blank signing secret env '${keyRef.secretEnv}' (kid='${keyRef.kid}').`,
        )
      }
      continue
    }
    signingKeys[keyRef.kid] = val
    if (keyRef.active !== false && !defaultSigningKeyId) {
      defaultSigningKeyId = keyRef.kid
    }
  }

  const staticTokens: StaticTokenEntry[] = []
  for (const principalSpec of policy.principals ?? []) {
    const basePrincipal = {
      id: principalSpec.id,
      ...(principalSpec.name ? { name: principalSpec.name } : {}),
      roles: principalSpec.roles ?? [],
      scopes: principalSpec.scopes,
      ...(principalSpec.surfaces ? { surfaces: principalSpec.surfaces } : {}),
      ...(principalSpec.tenants ? { tenants: principalSpec.tenants } : {}),
      ...(principalSpec.filesystem ? { filesystem: principalSpec.filesystem } : {}),
      ...(principalSpec.mcp ? { mcp: principalSpec.mcp } : {}),
      ...(principalSpec.cli ? { cli: principalSpec.cli } : {}),
      ...(principalSpec.acp ? { acp: principalSpec.acp } : {}),
      ...(principalSpec.vault ? { vault: principalSpec.vault } : {}),
      ...(principalSpec.studio ? { studio: principalSpec.studio } : {}),
    }

    if (principalSpec.tokenEnv) {
      const tokenVal = env[principalSpec.tokenEnv]?.trim()
      if (!tokenVal) {
        if (failOnMissing) {
          throw new Error(
            `Auth policy '${policy.id}' principal '${principalSpec.id}' references missing/blank tokenEnv '${principalSpec.tokenEnv}'.`,
          )
        }
      } else {
        staticTokens.push({
          token: tokenVal,
          scheme: 'bearer',
          principal: { ...basePrincipal, scheme: 'bearer' },
        })
      }
    }

    if (principalSpec.apiKeyEnv) {
      const apiKeyVal = env[principalSpec.apiKeyEnv]?.trim()
      if (!apiKeyVal) {
        if (failOnMissing) {
          throw new Error(
            `Auth policy '${policy.id}' principal '${principalSpec.id}' references missing/blank apiKeyEnv '${principalSpec.apiKeyEnv}'.`,
          )
        }
      } else {
        staticTokens.push({
          token: apiKeyVal,
          scheme: 'api-key',
          principal: { ...basePrincipal, scheme: 'api-key' },
        })
      }
    }
  }

  return createAuthEngine({
    mode: policy.mode,
    issuer: policy.issuer,
    audience: policy.audience,
    clockSkewSec: policy.clockSkewSec,
    defaultDeny: policy.defaultDeny,
    signingKeys,
    defaultSigningKeyId,
    staticTokens,
    customVerifiers: options.customVerifiers,
    revokedTokenIds: policy.revokedTokenIds,
    auditSink: options.auditSink,
    now: options.now,
  })
}

/**
 * Convenience helper constructing a fail-closed single-token `AuthEngine`
 * preserving backward compatibility with legacy `--auth-env` / `authToken` configs.
 */
export function createStaticBearerAuthEngine(params: {
  readonly token: string
  readonly principalId?: string | undefined
  readonly scopes?: readonly string[] | undefined
  readonly surfaces?: readonly AuthSurfaceKind[] | undefined
  readonly signingKeys?: Readonly<Record<string, string>> | undefined
  readonly auditSink?: AuthAuditSink | undefined
}): AuthEngine {
  const staticTokens: StaticTokenEntry[] = params.token.trim()
    ? [
        {
          token: params.token,
          scheme: 'bearer',
          principal: {
            id: params.principalId ?? 'static-bearer',
            scheme: 'bearer',
            roles: ['service'],
            scopes: params.scopes ?? ['*'],
            ...(params.surfaces ? { surfaces: params.surfaces } : {}),
          },
        },
      ]
    : []
  return createAuthEngine({
    staticTokens,
    signingKeys: params.signingKeys,
    auditSink: params.auditSink,
  })
}

export interface AuthPolicyValidationDiagnostic {
  readonly severity: 'error' | 'warning'
  readonly code: string
  readonly message: string
}

export interface AuthPolicyValidationResult {
  readonly ok: boolean
  readonly policy?: AuthPolicySpec | undefined
  readonly diagnostics: readonly AuthPolicyValidationDiagnostic[]
}

export function validateAuthPolicySpec(raw: unknown): AuthPolicyValidationResult {
  const parsed = AuthPolicySpecZodSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      diagnostics: parsed.error.issues.map((issue) => ({
        severity: 'error',
        code: 'AUTH_POLICY_SCHEMA_INVALID',
        message: `${issue.path.join('.') || '<root>'}: ${issue.message}`,
      })),
    }
  }
  const policy = parsed.data
  const diagnostics: AuthPolicyValidationDiagnostic[] = []
  const seenKids = new Set<string>()
  for (const k of policy.signingKeys ?? []) {
    if (seenKids.has(k.kid)) {
      diagnostics.push({
        severity: 'error',
        code: 'DUPLICATE_SIGNING_KEY_ID',
        message: `Duplicate signing key kid '${k.kid}'.`,
      })
    }
    seenKids.add(k.kid)
  }
  const seenPrincipals = new Set<string>()
  for (const p of policy.principals ?? []) {
    if (seenPrincipals.has(p.id)) {
      diagnostics.push({
        severity: 'error',
        code: 'DUPLICATE_PRINCIPAL_ID',
        message: `Duplicate principal id '${p.id}'.`,
      })
    }
    seenPrincipals.add(p.id)
    if (!p.tokenEnv && !p.apiKeyEnv) {
      diagnostics.push({
        severity: 'warning',
        code: 'PRINCIPAL_WITHOUT_ENV_CREDENTIAL',
        message: `Principal '${p.id}' declares neither tokenEnv nor apiKeyEnv (only usable if mapped via custom verifier).`,
      })
    }
    if (p.scopes.includes('*')) {
      diagnostics.push({
        severity: 'warning',
        code: 'WILDCARD_ADMIN_SCOPE',
        message: `Principal '${p.id}' grants wildcard '*' scope; prefer least-privilege scoped grants.`,
      })
    }
  }
  const seenRoutes = new Set<string>()
  for (const route of policy.gatewayRoutes ?? []) {
    if (seenRoutes.has(route.id)) {
      diagnostics.push({
        severity: 'error',
        code: 'DUPLICATE_GATEWAY_ROUTE_ID',
        message: `Duplicate gateway route id '${route.id}'.`,
      })
    }
    seenRoutes.add(route.id)
    if (!route.pathPrefix.startsWith('/')) {
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_ROUTE_PATH_PREFIX',
        message: `Gateway route '${route.id}' pathPrefix '${route.pathPrefix}' must start with '/'.`,
      })
    }
  }
  if (policy.mode === 'audit-only') {
    diagnostics.push({
      severity: 'warning',
      code: 'AUDIT_ONLY_MODE',
      message: `Policy '${policy.id}' is in audit-only mode; denied requests are logged but not blocked.`,
    })
  }
  return {
    ok: !diagnostics.some((d) => d.severity === 'error'),
    policy,
    diagnostics,
  }
}

// ============================================================================
// Universal Credential Extractors & Client Attachment Helpers
// ============================================================================

export type HeadersLike =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>

function readHeaderValue(headers: HeadersLike, name: string): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined
  }
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (typeof v === 'string') return v
      if (Array.isArray(v) && typeof v[0] === 'string') return v[0]
    }
  }
  return undefined
}

export interface ExtractCredentialOptions {
  readonly apiKeyHeader?: string | undefined
}

/**
 * Extracts a single credential from HTTP headers (`Authorization: Bearer <tok>` or `X-API-Key: <tok>`).
 * Rejects conflicting dual headers (returns invalid marker) so callers cannot smuggle mismatched credentials.
 */
export function extractCredentialFromHeaders(
  headers: HeadersLike,
  options?: ExtractCredentialOptions,
): AuthCredential | null {
  const authHeader = readHeaderValue(headers, 'authorization')?.trim()
  const apiKeyHeaderName = options?.apiKeyHeader ?? 'x-api-key'
  const apiKeyHeader = readHeaderValue(headers, apiKeyHeaderName)?.trim()

  if (authHeader && apiKeyHeader) {
    // Reject ambiguous dual credentials unless they carry the identical token
    const bearerTok = parseBearerHeader(authHeader)
    if (!bearerTok || !constantTimeEqualStrings(bearerTok, apiKeyHeader)) {
      return { scheme: 'bearer', token: '', source: 'conflicting-headers' }
    }
  }

  if (authHeader) {
    const bearerToken = parseBearerHeader(authHeader)
    if (bearerToken === null) {
      return { scheme: 'bearer', token: '', source: 'malformed-authorization-header' }
    }
    return {
      scheme: bearerToken.startsWith(`${SIGNED_TOKEN_PREFIX}.`) ? 'signed-token' : 'bearer',
      token: bearerToken,
      source: 'header:authorization',
    }
  }

  if (apiKeyHeader) {
    return {
      scheme: apiKeyHeader.startsWith(`${SIGNED_TOKEN_PREFIX}.`) ? 'signed-token' : 'api-key',
      token: apiKeyHeader,
      source: `header:${apiKeyHeaderName}`,
    }
  }

  return null
}

function parseBearerHeader(header: string): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

export function extractCredentialFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  envVarName: string = DEFAULT_AUTH_ENV_VAR,
): AuthCredential | null {
  const raw = env[envVarName]?.trim()
  if (!raw) return null
  return {
    scheme: raw.startsWith(`${SIGNED_TOKEN_PREFIX}.`) ? 'signed-token' : 'env',
    token: raw,
    source: `env:${envVarName}`,
  }
}

export interface JsonRpcAuthExtraction {
  readonly credential: AuthCredential | null
  readonly sanitizedParams: Record<string, unknown>
}

/**
 * Extracts an optional credential from JSON-RPC `params._meta.authorization` or `params._auth`
 * and returns a sanitized copy of `params` with credential fields stripped so tool handlers
 * never accidentally see, persist, or log raw tokens.
 */
export function extractAndStripJsonRpcCredential(
  rawParams: unknown,
): JsonRpcAuthExtraction {
  const parsedObj = JsonObjectZodSchema.safeParse(rawParams)
  if (!parsedObj.success) {
    return { credential: null, sanitizedParams: {} }
  }
  const params = parsedObj.data
  const sanitized: Record<string, unknown> = { ...params }
  let rawAuthValue: string | undefined
  let source: string | undefined

  const metaParsed = JsonObjectZodSchema.safeParse(params._meta)
  if (metaParsed.success) {
    const metaCopy: Record<string, unknown> = { ...metaParsed.data }
    if (typeof metaCopy.authorization === 'string' && metaCopy.authorization.trim()) {
      rawAuthValue = metaCopy.authorization.trim()
      source = 'rpc:_meta.authorization'
      delete metaCopy.authorization
    } else if (typeof metaCopy.authToken === 'string' && metaCopy.authToken.trim()) {
      rawAuthValue = metaCopy.authToken.trim()
      source = 'rpc:_meta.authToken'
      delete metaCopy.authToken
    }
    if (Object.keys(metaCopy).length > 0) {
      sanitized._meta = metaCopy
    } else {
      delete sanitized._meta
    }
  }

  if (!rawAuthValue && typeof params._auth === 'string' && params._auth.trim()) {
    rawAuthValue = params._auth.trim()
    source = 'rpc:_auth'
  }
  if ('_auth' in sanitized) {
    delete sanitized._auth
  }

  if (!rawAuthValue) {
    return { credential: null, sanitizedParams: sanitized }
  }

  const bearer = parseBearerHeader(rawAuthValue)
  const token = bearer ?? rawAuthValue
  return {
    credential: {
      scheme: token.startsWith(`${SIGNED_TOKEN_PREFIX}.`) ? 'signed-token' : 'bearer',
      token,
      source,
    },
    sanitizedParams: sanitized,
  }
}

/**
 * Attaches an `AuthCredential` to outgoing HTTP headers (`Authorization: Bearer ...` or `X-API-Key`).
 */
export function attachCredentialToHeaders(
  headers: Headers,
  credential: AuthCredential | string | undefined,
  options?: { readonly apiKeyHeader?: string | undefined },
): Headers {
  if (!credential) return headers
  if (typeof credential === 'string') {
    if (credential.trim()) {
      headers.set('authorization', `Bearer ${credential.trim()}`)
    }
    return headers
  }
  if (!credential.token.trim()) return headers
  if (credential.scheme === 'api-key') {
    headers.set(options?.apiKeyHeader ?? 'x-api-key', credential.token.trim())
  } else {
    headers.set('authorization', `Bearer ${credential.token.trim()}`)
  }
  return headers
}

/**
 * Attaches an `AuthCredential` into a child process environment object (for CLI / STDIO MCP / ACP).
 */
export function attachCredentialToEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  credential: AuthCredential | string | undefined,
  envVarName: string = DEFAULT_AUTH_ENV_VAR,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...baseEnv }
  const token =
    typeof credential === 'string' ? credential.trim() : credential?.token.trim()
  if (token) {
    out[envVarName] = token
  }
  return out
}

/**
 * Attaches an `AuthCredential` into JSON-RPC `params._meta.authorization` for STDIO/HTTP MCP & ACP calls.
 */
export function attachCredentialToJsonRpcParams<T extends Record<string, unknown>>(
  params: T,
  credential: AuthCredential | string | undefined,
): Record<string, unknown> {
  const token =
    typeof credential === 'string' ? credential.trim() : credential?.token.trim()
  if (!token) return { ...params }
  const existingMeta = JsonObjectZodSchema.safeParse(params._meta)
  return {
    ...params,
    _meta: {
      ...(existingMeta.success ? existingMeta.data : {}),
      authorization: `Bearer ${token}`,
    },
  }
}
