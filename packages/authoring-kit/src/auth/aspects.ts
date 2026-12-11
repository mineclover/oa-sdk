/**
 * Pure Web-Standard Security & Auth Aspects built on `@oa-sdk/authoring-kit/aop`.
 *
 * Turns authentication, authorization, monotonic capability attenuation, MCP JSON-RPC
 * credential stripping, and redacted BLAKE3 security auditing into first-class, reusable
 * `AopAspect` modules weaveable onto ANY surface (Filesystem, MCP, CLI, ACP, Vault,
 * Studio, Composable Gateway, or arbitrary business functions).
 *
 * ZERO `node:*` imports, ZERO `Buffer`.
 */

import {
  AOP_ORDER,
  type AopAspect,
  type AopJoinPoint,
  type AopPointcut,
  type AopTelemetrySink,
  composeAspects,
  createAspectWeaver,
  createSlidingWindowRateLimitAspect,
  createTelemetryAuditAspect,
  type CreateAspectWeaverOptions,
} from '../aop/index.js'
import {
  type AttenuateAuthTokenInput,
  type AuthCredential,
  type AuthDenialCode,
  type AuthEngine,
  AuthError,
  type AuthPrincipal,
  type AuthRateLimitSpec,
  type AuthSurfaceKind,
  type AuthzDecision,
  type AuthzRequest,
  computeTokenFingerprint,
  extractAndStripJsonRpcCredential,
} from './core.js'
import { authorizeMcpJsonRpcRequest } from './mcp.js'

// ============================================================================
// Typed JoinPoint Attribute Keys & Accessors
// ============================================================================

export const AUTH_ATTR_PRINCIPAL = 'oa.auth.principal' as const
export const AUTH_ATTR_DECISION = 'oa.auth.decision' as const
export const AUTH_ATTR_CREDENTIAL = 'oa.auth.credential' as const
export const AUTH_ATTR_ATTENUATED_TOKEN = 'oa.auth.attenuatedToken' as const

function isAuthPrincipalLike(value: unknown): value is AuthPrincipal {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.id === 'string' &&
    typeof rec.scheme === 'string' &&
    Array.isArray(rec.roles) &&
    Array.isArray(rec.scopes)
  )
}

function isAuthzDecisionLike(value: unknown): value is AuthzDecision {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.allowed === 'boolean' &&
    typeof rec.enforced === 'boolean' &&
    typeof rec.httpStatus === 'number'
  )
}

export function getJoinPointPrincipal<
  TInput,
  TMeta extends Record<string, unknown>,
>(jp: AopJoinPoint<TInput, TMeta>): AuthPrincipal | undefined {
  const raw = jp.attributes[AUTH_ATTR_PRINCIPAL]
  return isAuthPrincipalLike(raw) ? raw : undefined
}

export function setJoinPointPrincipal<
  TInput,
  TMeta extends Record<string, unknown>,
>(jp: AopJoinPoint<TInput, TMeta>, principal: AuthPrincipal): void {
  jp.attributes[AUTH_ATTR_PRINCIPAL] = principal
  jp.principalId = principal.id
}

export function getJoinPointAuthDecision<
  TInput,
  TMeta extends Record<string, unknown>,
>(jp: AopJoinPoint<TInput, TMeta>): AuthzDecision | undefined {
  const raw = jp.attributes[AUTH_ATTR_DECISION]
  return isAuthzDecisionLike(raw) ? raw : undefined
}

export function getJoinPointAttenuatedToken<
  TInput,
  TMeta extends Record<string, unknown>,
>(jp: AopJoinPoint<TInput, TMeta>): string | undefined {
  const raw = jp.attributes[AUTH_ATTR_ATTENUATED_TOKEN]
  return typeof raw === 'string' ? raw : undefined
}

export function setJoinPointAttenuatedToken<
  TInput,
  TMeta extends Record<string, unknown>,
>(jp: AopJoinPoint<TInput, TMeta>, token: string): void {
  jp.attributes[AUTH_ATTR_ATTENUATED_TOKEN] = token
}

// ============================================================================
// 1. Universal Authentication & Authorization Aspect (`AOP_ORDER.AUTH = 20`)
// ============================================================================

export interface CreateAuthAspectOptions<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly engine: AuthEngine
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  /** Return `true` to bypass auth for explicitly public join points (default: fail-closed, never skip). */
  readonly skip?: ((jp: AopJoinPoint<TInput, TMeta>) => boolean) | undefined
  /** Extracts inbound credential for this join point. */
  readonly extractCredential: (
    jp: AopJoinPoint<TInput, TMeta>,
  ) => AuthCredential | null | undefined
  /** Optional pre-authenticated principal shortcut (skips credential verification, still enforces authz). */
  readonly extractPrincipal?: ((
    jp: AopJoinPoint<TInput, TMeta>,
  ) => AuthPrincipal | undefined) | undefined
  /** Builds the surface-specific `AuthzRequest` evaluated by `AuthEngine`. */
  readonly buildAuthzRequest: (jp: AopJoinPoint<TInput, TMeta>) => AuthzRequest
  /** Optional custom short-circuit denial handler (e.g. HTTP 401/403 Response). Default throws `AuthError`. */
  readonly onDenied?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    decision: AuthzDecision,
    authzRequest: AuthzRequest,
  ) => Promise<TResult> | TResult) | undefined
}

/**
 * Reusable fail-closed Auth & Authorization Aspect (`AOP_ORDER.AUTH = 20`).
 * Verifies caller identity, enforces surface/scope/tenant/ACL rules, and attaches
 * the verified `AuthPrincipal` + `principalId` onto the `AopJoinPoint`.
 */
export function createAuthAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateAuthAspectOptions<TInput, TResult, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  return {
    id: options.id ?? 'auth:enforce',
    description: 'Fail-closed authentication, scope, tenant, and surface ACL enforcement',
    order: options.order ?? AOP_ORDER.AUTH,
    failOpen: false,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      if (options.skip?.(jp)) {
        return proceed()
      }

      const authzReq = options.buildAuthzRequest(jp)
      const preAuthPrincipal = options.extractPrincipal?.(jp)
      let decision: AuthzDecision

      if (preAuthPrincipal) {
        decision = await options.engine.authorizePrincipal(preAuthPrincipal, authzReq)
      } else {
        const credential = options.extractCredential(jp)
        if (credential) {
          jp.attributes[AUTH_ATTR_CREDENTIAL] = credential
        }
        decision = await options.engine.authenticateAndAuthorize(credential, authzReq)
      }

      jp.attributes[AUTH_ATTR_DECISION] = decision
      if (decision.principal) {
        setJoinPointPrincipal(jp, decision.principal)
      }

      if (!decision.allowed) {
        if (options.onDenied) {
          return await options.onDenied(jp, decision, authzReq)
        }
        throw new AuthError({
          code: decision.code ?? (decision.httpStatus === 401 ? 'UNAUTHENTICATED' : 'SCOPE_DENIED'),
          message: decision.reason ?? 'Request denied by authentication/authorization policy.',
          httpStatus: decision.httpStatus === 200 ? 403 : decision.httpStatus,
          ...(decision.jsonRpcCode !== undefined ? { jsonRpcCode: decision.jsonRpcCode } : {}),
          surface: authzReq.surface,
          ...(authzReq.requiredScopes ? { requiredScopes: authzReq.requiredScopes } : {}),
        })
      }

      return proceed()
    },
  }
}

// ============================================================================
// 2. Monotonic Capability Attenuation Aspect (`AOP_ORDER.ATTENUATION = 50`)
// ============================================================================

export interface CreateAttenuationAspectOptions<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly engine: AuthEngine
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  /** Return `false` to skip attenuation for a specific join point. */
  readonly shouldAttenuate?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    principal: AuthPrincipal,
  ) => boolean) | undefined
  /** Builds the narrower capability constraints for the child `oa1.*` token. */
  readonly buildConstraints: (
    jp: AopJoinPoint<TInput, TMeta>,
    principal: AuthPrincipal,
  ) => AttenuateAuthTokenInput
  /** Optional hook to inject the freshly minted child token into downstream request/env. */
  readonly applyToken?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    token: string,
    principal: AuthPrincipal,
  ) => void | Promise<void>) | undefined
  /** Optional custom error handler (e.g. HTTP 403 `ATTENUATION_FAILED` Response). */
  readonly onError?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    error: unknown,
  ) => Promise<TResult> | TResult) | undefined
}

/**
 * Reusable Capability Attenuation Aspect (`AOP_ORDER.ATTENUATION = 50`).
 * Mints a short-lived, monotonically narrower `oa1.*` child token for downstream hops.
 */
export function createAttenuationAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateAttenuationAspectOptions<TInput, TResult, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  return {
    id: options.id ?? 'auth:attenuation',
    description: 'Monotonic downstream oa1 capability token attenuation',
    order: options.order ?? AOP_ORDER.ATTENUATION,
    failOpen: false,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      const principal = getJoinPointPrincipal(jp)
      if (!principal) {
        return proceed()
      }
      if (options.shouldAttenuate && !options.shouldAttenuate(jp, principal)) {
        return proceed()
      }

      try {
        const constraints = options.buildConstraints(jp, principal)
        const token = await options.engine.attenuateToken(principal, constraints)
        setJoinPointAttenuatedToken(jp, token)
        if (options.applyToken) {
          await options.applyToken(jp, token, principal)
        }
      } catch (err) {
        if (options.onError) {
          return await options.onError(jp, err)
        }
        throw err
      }

      return proceed()
    },
  }
}

// ============================================================================
// 3. Redacted Security Audit Aspect (`AOP_ORDER.AUDIT = 60`)
// ============================================================================

export interface AuthAopAuditRecord {
  readonly timestamp: string
  readonly traceId: string
  readonly surface: string
  readonly operation: string
  readonly resource?: string | undefined
  readonly routeId?: string | undefined
  readonly tenant?: string | undefined
  readonly principalId?: string | undefined
  readonly tokenId?: string | undefined
  readonly tokenFingerprint?: string | undefined
  readonly attenuated: boolean
  readonly outcome: 'ok' | 'denied' | 'error'
  readonly code?: AuthDenialCode | string | undefined
  readonly durationMs: number
}

export type AuthAopAuditSink = (record: AuthAopAuditRecord) => void | Promise<void>

export interface CreateAuthAuditAspectOptions<
  TInput = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly sink: AuthAopAuditSink
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  readonly failOpen?: boolean | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Redacted Security Audit Aspect (`AOP_ORDER.AUDIT = 60`).
 * Records BLAKE3 token fingerprints (`b3:<16-hex>`), never raw secrets.
 */
export function createAuthAuditAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateAuthAuditAspectOptions<TInput, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  const nowFn = options.now ?? (() => Date.now())

  return {
    id: options.id ?? 'auth:audit',
    description: 'Redacted BLAKE3-fingerprinted security audit & duration logging',
    order: options.order ?? AOP_ORDER.AUDIT,
    failOpen: options.failOpen ?? true,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async afterFinally(jp, outcome) {
      const principal = getJoinPointPrincipal(jp)
      const decision = getJoinPointAuthDecision(jp)
      const rawCred = jp.attributes[AUTH_ATTR_CREDENTIAL] as AuthCredential | undefined
      const tokenFingerprint =
        rawCred && typeof rawCred.token === 'string' && rawCred.token.length > 0
          ? computeTokenFingerprint(rawCred.token)
          : undefined

      let auditOutcome: 'ok' | 'denied' | 'error' = outcome.ok ? 'ok' : 'error'
      let code: string | undefined

      if (decision && !decision.allowed) {
        auditOutcome = 'denied'
        code = decision.code
      } else if (!outcome.ok) {
        if (outcome.error instanceof AuthError) {
          auditOutcome = 'denied'
          code = outcome.error.code
        } else if (outcome.error && typeof outcome.error === 'object' && 'code' in outcome.error) {
          const rawCode = (outcome.error as { readonly code?: unknown }).code
          if (typeof rawCode === 'string') {
            code = rawCode
          }
        }
      }

      await options.sink({
        timestamp: new Date(nowFn()).toISOString(),
        traceId: jp.traceId,
        surface: jp.surface,
        operation: jp.operation,
        ...(jp.resource !== undefined ? { resource: jp.resource } : {}),
        ...(jp.routeId !== undefined ? { routeId: jp.routeId } : {}),
        ...(jp.tenant !== undefined ? { tenant: jp.tenant } : {}),
        ...(principal ? { principalId: principal.id } : jp.principalId ? { principalId: jp.principalId } : {}),
        ...(principal?.tokenId ? { tokenId: principal.tokenId } : {}),
        ...(tokenFingerprint ? { tokenFingerprint } : {}),
        attenuated: getJoinPointAttenuatedToken(jp) !== undefined,
        outcome: auditOutcome,
        ...(code ? { code } : {}),
        durationMs: outcome.durationMs,
      })
    },
  }
}

// ============================================================================
// 4. MCP 2026-07-28 JSON-RPC Auth Aspect & Tool Weaver
// ============================================================================

export interface McpJsonRpcInvocationInput {
  readonly method: string
  readonly params?: unknown
  readonly transportCredential?: AuthCredential | null | undefined
  readonly authenticatedPrincipal?: AuthPrincipal | undefined
}

export interface CreateMcpAuthAspectOptions<
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly engine: AuthEngine
  readonly serverId?: string | undefined
  readonly pointcut?: AopPointcut<McpJsonRpcInvocationInput, TMeta> | undefined
  readonly onDenied?: ((
    jp: AopJoinPoint<McpJsonRpcInvocationInput, TMeta>,
    decision: AuthzDecision,
  ) => Promise<TResult> | TResult) | undefined
}

/**
 * MCP 2026-07-28 JSON-RPC Auth Aspect (`AOP_ORDER.AUTH = 20`).
 * Extracts & strips `_meta.authorization` / `_auth` from `jp.input.params` before target dispatch,
 * enforces MCP scopes & `allowServers`/`allowTools`/`denyTools`/`allowResources` ACLs,
 * and populates `jp.principalId` + `AUTH_ATTR_PRINCIPAL`.
 */
export function createMcpAuthAspect<
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateMcpAuthAspectOptions<TResult, TMeta>,
): AopAspect<McpJsonRpcInvocationInput, TResult, TMeta> {
  return {
    id: options.id ?? 'mcp:auth',
    description: 'MCP 2026-07-28 JSON-RPC authentication, ACL check, and _meta credential stripping',
    order: options.order ?? AOP_ORDER.AUTH,
    failOpen: false,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      const result = await authorizeMcpJsonRpcRequest(options.engine, {
        method: jp.input.method,
        params: jp.input.params,
        ...(options.serverId ? { serverId: options.serverId } : {}),
        ...(jp.tenant ? { tenant: jp.tenant } : {}),
        ...(jp.input.transportCredential !== undefined
          ? { transportCredential: jp.input.transportCredential }
          : {}),
        ...(jp.input.authenticatedPrincipal
          ? { authenticatedPrincipal: jp.input.authenticatedPrincipal }
          : {}),
      })

      jp.attributes[AUTH_ATTR_DECISION] = result.decision
      if (result.decision.principal) {
        setJoinPointPrincipal(jp, result.decision.principal)
      }

      if (!result.decision.allowed) {
        if (options.onDenied) {
          return await options.onDenied(jp, result.decision)
        }
        throw new AuthError({
          code:
            result.decision.code ??
            (result.decision.httpStatus === 401 ? 'UNAUTHENTICATED' : 'TOOL_DENIED'),
          message: result.decision.reason ?? 'MCP request denied by authorization policy.',
          httpStatus: result.decision.httpStatus === 200 ? 403 : result.decision.httpStatus,
          ...(result.decision.jsonRpcCode !== undefined
            ? { jsonRpcCode: result.decision.jsonRpcCode }
            : {}),
          surface: 'mcp',
        })
      }

      // Mutate join point input to sanitized params so downstream tools NEVER see raw credentials
      jp.input = {
        ...jp.input,
        params: result.sanitizedParams,
      }

      return proceed()
    },
  }
}

export interface WeaveMcpToolHandlerOptions<TArgs extends Record<string, unknown>, TResult> {
  readonly engine: AuthEngine
  readonly serverId?: string | undefined
  readonly tenant?: string | undefined
  readonly rateLimit?: AuthRateLimitSpec | undefined
  readonly telemetrySink?: AopTelemetrySink | undefined
  readonly extraAspects?: readonly AopAspect<TArgs, TResult, McpToolJoinPointMeta>[] | undefined
  readonly weaverOptions?: CreateAspectWeaverOptions | undefined
}

export interface McpToolJoinPointMeta extends Record<string, unknown> {
  readonly toolName: string
  readonly serverId?: string | undefined
  readonly transportCredential?: AuthCredential | null | undefined
  readonly authenticatedPrincipal?: AuthPrincipal | undefined
}

export interface McpToolCallContext {
  readonly credential?: AuthCredential | null | undefined
  readonly principal?: AuthPrincipal | undefined
  readonly tenant?: string | undefined
}

/**
 * One-call AOP Weaver for any standalone MCP tool handler.
 * Composes `createAuthAspect` (strips `_meta.authorization`/`_auth` & enforces `mcp:tools:call:<toolName>`),
 * optional per-principal `createSlidingWindowRateLimitAspect`, optional `createTelemetryAuditAspect`,
 * and any custom `extraAspects`.
 */
export function weaveMcpToolHandler<
  TArgs extends Record<string, unknown>,
  TResult,
>(
  toolName: string,
  handler: (
    sanitizedArgs: TArgs,
    ctx: { readonly principal: AuthPrincipal; readonly traceId: string },
  ) => Promise<TResult> | TResult,
  options: WeaveMcpToolHandlerOptions<TArgs, TResult>,
): (rawArgs: TArgs, callCtx?: McpToolCallContext) => Promise<TResult> {
  const aspects: AopAspect<TArgs, TResult, McpToolJoinPointMeta>[] = [
    createAuthAspect<TArgs, TResult, McpToolJoinPointMeta>({
      id: `mcp:tool-auth:${toolName}`,
      engine: options.engine,
      extractPrincipal: (jp) => jp.meta.authenticatedPrincipal,
      extractCredential: (jp) => {
        const extracted = extractAndStripJsonRpcCredential(jp.input)
        jp.input = extracted.sanitizedParams as TArgs
        return extracted.credential ?? jp.meta.transportCredential ?? null
      },
      buildAuthzRequest: (jp) => ({
        surface: 'mcp',
        action: `tools/call:${toolName}`,
        requiredScopes: [`mcp:tools:call:${toolName}`],
        ...(jp.tenant ? { tenant: jp.tenant } : {}),
        resource: `mcp:tool:${toolName}`,
        mcp: {
          operation: 'tools-call',
          ...(options.serverId ? { serverId: options.serverId } : {}),
          toolName,
        },
      }),
    }),
  ]

  if (options.rateLimit) {
    aspects.push(
      createSlidingWindowRateLimitAspect<TArgs, TResult, McpToolJoinPointMeta>({
        id: `mcp:rate-limit:${toolName}`,
        maxRequests: options.rateLimit.maxRequests,
        windowMs: options.rateLimit.windowMs,
      }),
    )
  }

  if (options.telemetrySink) {
    aspects.push(
      createTelemetryAuditAspect<TArgs, TResult, McpToolJoinPointMeta>({
        id: `mcp:telemetry:${toolName}`,
        sink: options.telemetrySink,
      }),
    )
  }

  const weaver = createAspectWeaver(
    composeAspects(aspects, options.extraAspects),
    options.weaverOptions,
  )

  return (rawArgs: TArgs, callCtx?: McpToolCallContext): Promise<TResult> => {
    const tenant = callCtx?.tenant ?? options.tenant
    return weaver.invoke(
      {
        surface: 'mcp',
        operation: `tools/call:${toolName}`,
        resource: `mcp:tool:${toolName}`,
        ...(tenant ? { tenant } : {}),
        input: rawArgs,
        meta: {
          toolName,
          ...(options.serverId ? { serverId: options.serverId } : {}),
          ...(callCtx?.credential !== undefined ? { transportCredential: callCtx.credential } : {}),
          ...(callCtx?.principal ? { authenticatedPrincipal: callCtx.principal } : {}),
        },
      },
      (jp) => {
        const principal = getJoinPointPrincipal(jp)
        if (!principal) {
          throw new AuthError({
            code: 'UNAUTHENTICATED',
            message: `MCP tool '${toolName}' invoked without verified principal.`,
            surface: 'mcp',
          })
        }
        return handler(jp.input, { principal, traceId: jp.traceId })
      },
    )
  }
}

/**
 * Helper to resolve an `AuthSurfaceKind` safely from an `AopJoinPoint`.
 */
export function resolveAuthSurfaceFromJoinPoint(surface: string): AuthSurfaceKind {
  switch (surface) {
    case 'filesystem':
    case 'mcp':
    case 'cli':
    case 'acp':
    case 'vault':
    case 'studio':
    case 'gateway':
      return surface
    default:
      return 'gateway'
  }
}
