/**
 * Pure Web-Standard Aspect-Oriented Programming (AOP) Composition Kernel (`@oa-sdk/authoring-kit/aop`).
 *
 * Separates cross-cutting concerns (Auth/Authz, Rate Limiting, Capability Attenuation,
 * Header Sanitization, Security Headers, Redacted Audit/Telemetry, Execution Timeouts)
 * from core domain targets across all runtime surfaces (Filesystem, MCP, CLI, ACP, Vault,
 * Studio, and Composable Gateways).
 *
 * Core AOP primitives:
 *   - **JoinPoint** (`AopJoinPoint`): execution descriptor at a target invocation boundary
 *   - **Pointcut** (`AopPointcut` / `matchesPointcut`): declarative selector over surfaces,
 *     operations, resources, routeIds, tenants, and custom predicates
 *   - **Advice** (`before`, `around`, `afterReturning`, `afterThrowing`, `afterFinally`):
 *     onion-ordered hooks around target execution
 *   - **Aspect** (`AopAspect`): named, priority-ordered unit combining Pointcut + Advice
 *   - **Weaver** (`createAspectWeaver`, `weaveFunction`, `weaveObject`, `weaveFetchHandler`):
 *     deterministic fail-closed composition engine
 *
 * ZERO `node:*` imports, ZERO `Buffer`, ZERO auth coupling — runs identically on Node 24/26,
 * Cloudflare Workers, Durable Objects, Deno, Bun, and Browsers.
 */

import { matchGlobAgainstRelPath } from '../scanner-core.js'

/**
 * Standard execution priority bands for built-in and custom Aspects.
 * Lower numbers run OUTERMOST (`before` first, `around` wraps inner aspects,
 * `afterReturning`/`afterThrowing`/`afterFinally` run last on unwind).
 */
export const AOP_ORDER = {
  /** Outermost HTTP/response security envelope & request correlation headers. */
  ENVELOPE: 10,
  /** Authentication & fine-grained authorization checks (`jp.principalId`). */
  AUTH: 20,
  /** Sliding-window per-principal / per-key rate limiting. */
  RATE_LIMIT: 30,
  /** Inbound anti-spoofing stripping & trusted context/principal forwarding. */
  SANITIZE: 40,
  /** Monotonic downstream capability token attenuation. */
  ATTENUATION: 50,
  /** Redacted structured audit & duration telemetry. */
  AUDIT: 60,
  /** Innermost execution timeout & resilience guard. */
  TIMEOUT: 70,
  /** Default order for user-supplied custom Aspects. */
  DEFAULT: 100,
} as const

export type AopSurfaceKind =
  | 'filesystem'
  | 'mcp'
  | 'cli'
  | 'acp'
  | 'vault'
  | 'studio'
  | 'gateway'
  | (string & {})

export interface AopJoinPoint<
  TInput = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly traceId: string
  readonly surface: AopSurfaceKind
  readonly operation: string
  readonly resource?: string | undefined
  readonly routeId?: string | undefined
  tenant?: string | undefined
  /** Populated by Auth Aspects (or caller) so generic Aspects (RateLimit/Audit) stay auth-agnostic. */
  principalId?: string | undefined
  input: TInput
  readonly meta: TMeta
  /** Mutable cross-aspect state bag (typed accessors live in individual Aspect modules). */
  readonly attributes: Record<string, unknown>
  readonly startedAtMs: number
}

export interface AopPointcut<
  TInput = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Allowed surfaces (omitted/empty matches all surfaces). */
  readonly surfaces?: readonly AopSurfaceKind[] | undefined
  /** Allowed operation names or glob/wildcard patterns (omitted/empty matches all operations). */
  readonly operations?: readonly string[] | undefined
  /** Explicitly excluded operation names or patterns (takes precedence over `operations`). */
  readonly excludeOperations?: readonly string[] | undefined
  /** Allowed resource or path glob patterns (omitted/empty matches all resources). */
  readonly resources?: readonly string[] | undefined
  /** Allowed gateway route IDs (omitted/empty matches all routes). */
  readonly routeIds?: readonly string[] | undefined
  /** Allowed tenant identifiers (omitted/empty matches all tenants). */
  readonly tenants?: readonly string[] | undefined
  /** Optional custom predicate evaluated after declarative checks pass. */
  readonly predicate?: ((jp: AopJoinPoint<TInput, TMeta>) => boolean) | undefined
}

export type AopAdviceOutcome<TResult = unknown> =
  | { readonly ok: true; readonly value: TResult; readonly durationMs: number }
  | { readonly ok: false; readonly error: unknown; readonly durationMs: number }

export interface AopAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Stable unique identifier (e.g. `'gateway:auth'`, `'audit:telemetry'`). */
  readonly id: string
  /** Optional human-readable description for diagnostics and introspection. */
  readonly description?: string | undefined
  /** Execution priority (ascending = outermost first; default `AOP_ORDER.DEFAULT` = 100). */
  readonly order?: number | undefined
  /** Set `false` to disable this aspect without removing it from a pipeline (default `true`). */
  readonly enabled?: boolean | undefined
  /**
   * Fail-closed by default (`false`): any error thrown by advice aborts execution.
   * Set `true` ONLY for non-critical observability/telemetry hooks whose failure should not block targets.
   */
  readonly failOpen?: boolean | undefined
  /** Optional pointcut restricting which join points this aspect weaves around. */
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  /** Runs BEFORE target/inner aspects (can validate or enrich `jp.attributes` / `jp.tenant` / `jp.principalId`). */
  readonly before?: ((jp: AopJoinPoint<TInput, TMeta>) => void | Promise<void>) | undefined
  /** Wraps target/inner aspects; must call `proceed()` to continue or return a short-circuit result. */
  readonly around?: (
    jp: AopJoinPoint<TInput, TMeta>,
    proceed: () => Promise<TResult>,
  ) => Promise<TResult> | TResult
  /** Runs AFTER target succeeds (observation-only; use `around` to transform return values). */
  readonly afterReturning?: (
    jp: AopJoinPoint<TInput, TMeta>,
    result: TResult,
  ) => void | Promise<void>
  /** Runs AFTER target throws (observation/logging; original error still rethrows unless caught in `around`). */
  readonly afterThrowing?: (
    jp: AopJoinPoint<TInput, TMeta>,
    error: unknown,
  ) => void | Promise<void>
  /** Guaranteed teardown hook after either success or failure. */
  readonly afterFinally?: (
    jp: AopJoinPoint<TInput, TMeta>,
    outcome: AopAdviceOutcome<TResult>,
  ) => void | Promise<void>
}

export interface AopAspectDescriptor {
  readonly id: string
  readonly order: number
  readonly enabled: boolean
  readonly failOpen: boolean
  readonly description?: string | undefined
}

export interface CreateAspectWeaverOptions {
  readonly now?: (() => number) | undefined
  readonly traceIdFactory?: (() => string) | undefined
  /** Optional callback when a `failOpen: true` aspect throws an internal error. */
  readonly onFailOpenError?: ((aspectId: string, error: unknown) => void) | undefined
}

export interface AopJoinPointInit<
  TInput = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly traceId?: string | undefined
  readonly surface: AopSurfaceKind
  readonly operation: string
  readonly resource?: string | undefined
  readonly routeId?: string | undefined
  readonly tenant?: string | undefined
  readonly principalId?: string | undefined
  readonly input: TInput
  readonly meta: TMeta
  readonly attributes?: Record<string, unknown> | undefined
}

export interface AopWeaver<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly aspects: readonly AopAspect<TInput, TResult, TMeta>[]
  listAspects(): readonly AopAspectDescriptor[]
  invoke(
    init: AopJoinPointInit<TInput, TMeta>,
    target: (jp: AopJoinPoint<TInput, TMeta>) => Promise<TResult> | TResult,
  ): Promise<TResult>
}

// ============================================================================
// Typed AOP Errors (Domain-Neutral)
// ============================================================================

export class AopRateLimitError extends Error {
  readonly code = 'RATE_LIMITED' as const
  readonly httpStatus = 429 as const
  readonly jsonRpcCode = -32029 as const
  readonly retryAfterSec: number
  readonly key: string

  constructor(params: {
    readonly key: string
    readonly retryAfterSec: number
    readonly message?: string | undefined
  }) {
    super(
      params.message ??
        `Rate limit exceeded for '${params.key}'. Retry after ${params.retryAfterSec}s.`,
    )
    this.name = 'AopRateLimitError'
    this.key = params.key
    this.retryAfterSec = params.retryAfterSec
  }
}

export class AopTimeoutError extends Error {
  readonly code = 'AOP_TIMEOUT' as const
  readonly httpStatus = 504 as const
  readonly timeoutMs: number
  readonly surface: AopSurfaceKind
  readonly operation: string

  constructor(params: {
    readonly surface: AopSurfaceKind
    readonly operation: string
    readonly timeoutMs: number
  }) {
    super(
      `Operation '${params.surface}:${params.operation}' timed out after ${params.timeoutMs}ms.`,
    )
    this.name = 'AopTimeoutError'
    this.surface = params.surface
    this.operation = params.operation
    this.timeoutMs = params.timeoutMs
  }
}

// ============================================================================
// Pointcut Pattern Matching & Aspect Composition
// ============================================================================

function matchPattern(pattern: string, value: string): boolean {
  const cleanPattern = pattern.trim()
  if (!cleanPattern) return false
  if (cleanPattern === '*' || cleanPattern === '**') return true
  if (cleanPattern === value) return true
  if (cleanPattern.endsWith(':*')) {
    const prefix = cleanPattern.slice(0, -1)
    return value.startsWith(prefix)
  }
  if (cleanPattern.endsWith('*') && !cleanPattern.includes('/') && !cleanPattern.slice(0, -1).includes('*')) {
    return value.startsWith(cleanPattern.slice(0, -1))
  }
  return matchGlobAgainstRelPath(cleanPattern, value)
}

/**
 * Evaluates whether a declarative `AopPointcut` matches the given `AopJoinPoint`.
 * Omitted or empty criteria match everything; `excludeOperations` takes precedence.
 */
export function matchesPointcut<
  TInput,
  TMeta extends Record<string, unknown>,
>(
  pointcut: AopPointcut<TInput, TMeta> | undefined,
  jp: AopJoinPoint<TInput, TMeta>,
): boolean {
  if (!pointcut) return true

  if (pointcut.surfaces && pointcut.surfaces.length > 0) {
    if (!pointcut.surfaces.includes(jp.surface)) {
      return false
    }
  }

  if (pointcut.excludeOperations && pointcut.excludeOperations.length > 0) {
    if (pointcut.excludeOperations.some((pattern) => matchPattern(pattern, jp.operation))) {
      return false
    }
  }

  if (pointcut.operations && pointcut.operations.length > 0) {
    if (!pointcut.operations.some((pattern) => matchPattern(pattern, jp.operation))) {
      return false
    }
  }

  if (pointcut.resources && pointcut.resources.length > 0) {
    if (!jp.resource) return false
    if (!pointcut.resources.some((pattern) => matchPattern(pattern, jp.resource!))) {
      return false
    }
  }

  if (pointcut.routeIds && pointcut.routeIds.length > 0) {
    if (!jp.routeId || !pointcut.routeIds.includes(jp.routeId)) {
      return false
    }
  }

  if (pointcut.tenants && pointcut.tenants.length > 0) {
    if (!jp.tenant || !pointcut.tenants.includes(jp.tenant)) {
      return false
    }
  }

  if (pointcut.predicate && !pointcut.predicate(jp)) {
    return false
  }

  return true
}

/**
 * Flattens and stably sorts one or more aspect lists by ascending `order`
 * (lower order = outermost advice first; ties preserve registration order).
 */
export function composeAspects<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  ...groups: readonly (
    | readonly AopAspect<TInput, TResult, TMeta>[]
    | AopAspect<TInput, TResult, TMeta>
    | undefined
  )[]
): readonly AopAspect<TInput, TResult, TMeta>[] {
  const flat: Array<{
    readonly aspect: AopAspect<TInput, TResult, TMeta>
    readonly order: number
    readonly index: number
  }> = []

  let idx = 0
  for (const group of groups) {
    if (!group) continue
    const items = Array.isArray(group) ? group : [group]
    for (const aspect of items) {
      if (!aspect) continue
      flat.push({
        aspect,
        order: aspect.order ?? AOP_ORDER.DEFAULT,
        index: idx++,
      })
    }
  }

  flat.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.index - b.index))
  return flat.map((entry) => entry.aspect)
}

function defaultTraceId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `trace-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}

/**
 * Creates a deterministic, fail-closed AOP Weaver executing active, pointcut-matched
 * Aspects in onion order around target invocations.
 */
export function createAspectWeaver<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  aspects: readonly AopAspect<TInput, TResult, TMeta>[],
  options?: CreateAspectWeaverOptions,
): AopWeaver<TInput, TResult, TMeta> {
  const sortedAspects = composeAspects(aspects)
  const nowFn = options?.now ?? (() => Date.now())
  const traceIdFactory = options?.traceIdFactory ?? defaultTraceId

  const handleAspectHookError = (aspect: AopAspect<TInput, TResult, TMeta>, err: unknown): void => {
    if (aspect.failOpen) {
      options?.onFailOpenError?.(aspect.id, err)
      return
    }
    throw err
  }

  return {
    aspects: sortedAspects,

    listAspects(): readonly AopAspectDescriptor[] {
      return sortedAspects.map((a) => ({
        id: a.id,
        order: a.order ?? AOP_ORDER.DEFAULT,
        enabled: a.enabled ?? true,
        failOpen: a.failOpen ?? false,
        ...(a.description ? { description: a.description } : {}),
      }))
    },

    async invoke(
      init: AopJoinPointInit<TInput, TMeta>,
      target: (jp: AopJoinPoint<TInput, TMeta>) => Promise<TResult> | TResult,
    ): Promise<TResult> {
      const startedAtMs = nowFn()
      const jp: AopJoinPoint<TInput, TMeta> = {
        traceId: init.traceId ?? traceIdFactory(),
        surface: init.surface,
        operation: init.operation,
        ...(init.resource !== undefined ? { resource: init.resource } : {}),
        ...(init.routeId !== undefined ? { routeId: init.routeId } : {}),
        ...(init.tenant !== undefined ? { tenant: init.tenant } : {}),
        ...(init.principalId !== undefined ? { principalId: init.principalId } : {}),
        input: init.input,
        meta: init.meta,
        attributes: init.attributes ? { ...init.attributes } : {},
        startedAtMs,
      }

      const matched = sortedAspects.filter(
        (aspect) => (aspect.enabled ?? true) && matchesPointcut(aspect.pointcut, jp),
      )

      const dispatch = async (index: number): Promise<TResult> => {
        if (index >= matched.length) {
          return await target(jp)
        }

        const aspect = matched[index]!
        const aspectStartMs = nowFn()

        if (aspect.before) {
          try {
            await aspect.before(jp)
          } catch (err) {
            handleAspectHookError(aspect, err)
          }
        }

        const proceed = (): Promise<TResult> => dispatch(index + 1)

        try {
          let result: TResult
          if (aspect.around) {
            if (aspect.failOpen) {
              let proceeded = false
              const trackedProceed = async (): Promise<TResult> => {
                proceeded = true
                return await proceed()
              }
              try {
                result = await aspect.around(jp, trackedProceed)
              } catch (err) {
                if (proceeded) {
                  throw err
                }
                options?.onFailOpenError?.(aspect.id, err)
                result = await proceed()
              }
            } else {
              result = await aspect.around(jp, proceed)
            }
          } else {
            result = await proceed()
          }

          if (aspect.afterReturning) {
            try {
              await aspect.afterReturning(jp, result)
            } catch (err) {
              handleAspectHookError(aspect, err)
            }
          }

          if (aspect.afterFinally) {
            try {
              await aspect.afterFinally(jp, {
                ok: true,
                value: result,
                durationMs: Math.max(0, nowFn() - aspectStartMs),
              })
            } catch (err) {
              handleAspectHookError(aspect, err)
            }
          }

          return result
        } catch (err) {
          if (aspect.afterThrowing) {
            try {
              await aspect.afterThrowing(jp, err)
            } catch (hookErr) {
              if (aspect.failOpen) {
                options?.onFailOpenError?.(aspect.id, hookErr)
              } else {
                // Still run afterFinally before propagating original/hook failure
                if (aspect.afterFinally) {
                  try {
                    await aspect.afterFinally(jp, {
                      ok: false,
                      error: hookErr,
                      durationMs: Math.max(0, nowFn() - aspectStartMs),
                    })
                  } catch {
                    // ignore secondary teardown error
                  }
                }
                throw hookErr
              }
            }
          }

          if (aspect.afterFinally) {
            try {
              await aspect.afterFinally(jp, {
                ok: false,
                error: err,
                durationMs: Math.max(0, nowFn() - aspectStartMs),
              })
            } catch (hookErr) {
              if (aspect.failOpen) {
                options?.onFailOpenError?.(aspect.id, hookErr)
              } else {
                throw hookErr
              }
            }
          }

          throw err
        }
      }

      return dispatch(0)
    },
  }
}

// ============================================================================
// High-Level Target Weavers (Function · Object · Fetch Handler)
// ============================================================================

export interface WeaveFunctionOptions<
  TArgs extends readonly unknown[],
  TResult,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly surface: AopSurfaceKind
  readonly operation: string
  readonly aspects: readonly AopAspect<TArgs, TResult, TMeta>[]
  readonly resource?: ((...args: TArgs) => string | undefined) | string | undefined
  readonly routeId?: string | undefined
  readonly tenant?: ((...args: TArgs) => string | undefined) | string | undefined
  readonly meta?: ((...args: TArgs) => TMeta) | undefined
  readonly weaverOptions?: CreateAspectWeaverOptions | undefined
}

/**
 * Weaves an ordered set of Aspects around any standalone function (sync or async).
 */
export function weaveFunction<
  TArgs extends readonly unknown[],
  TResult,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  target: (...args: TArgs) => Promise<TResult> | TResult,
  options: WeaveFunctionOptions<TArgs, TResult, TMeta>,
): (...args: TArgs) => Promise<TResult> {
  const weaver = createAspectWeaver(options.aspects, options.weaverOptions)

  return (...args: TArgs): Promise<TResult> => {
    const resource =
      typeof options.resource === 'function' ? options.resource(...args) : options.resource
    const tenant =
      typeof options.tenant === 'function' ? options.tenant(...args) : options.tenant
    const meta = options.meta ? options.meta(...args) : ({} as TMeta)

    return weaver.invoke(
      {
        surface: options.surface,
        operation: options.operation,
        ...(resource !== undefined ? { resource } : {}),
        ...(options.routeId !== undefined ? { routeId: options.routeId } : {}),
        ...(tenant !== undefined ? { tenant } : {}),
        input: args,
        meta,
      },
      async (jp) => await target(...jp.input),
    )
  }
}

export type AsyncWovenObject<T extends object> = {
  readonly [K in keyof T]: T[K] extends (...args: infer TArgs) => infer TReturn
    ? (...args: TArgs) => Promise<Awaited<TReturn>>
    : T[K]
}

export interface WeaveObjectOptions<TMeta extends Record<string, unknown> = Record<string, unknown>> {
  readonly surface: AopSurfaceKind
  readonly aspects: readonly AopAspect<readonly unknown[], unknown, TMeta>[]
  /** Optional prefix prepended to each method name (e.g. `'vault.'` → `'vault.commit'`). */
  readonly operationPrefix?: string | undefined
  /** Optional explicit method allowlist; omit to weave all own enumerable function properties. */
  readonly methods?: readonly string[] | undefined
  readonly resolveResource?: ((methodName: string, args: readonly unknown[]) => string | undefined) | undefined
  readonly resolveTenant?: ((methodName: string, args: readonly unknown[]) => string | undefined) | undefined
  readonly resolveMeta?: ((methodName: string, args: readonly unknown[]) => TMeta) | undefined
  readonly weaverOptions?: CreateAspectWeaverOptions | undefined
}

/**
 * Weaves an ordered set of Aspects across methods of a service/adapter object,
 * returning a new shallow facade whose woven methods preserve `this` binding on the target.
 */
export function weaveObject<
  T extends Record<string, unknown>,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  targetObject: T,
  options: WeaveObjectOptions<TMeta>,
): AsyncWovenObject<T> {
  const weaver = createAspectWeaver(options.aspects, options.weaverOptions)
  const allowSet = options.methods ? new Set(options.methods) : undefined
  const prefix = options.operationPrefix ?? ''

  const out: Record<string, unknown> = {}
  for (const key of Object.keys(targetObject)) {
    const val = targetObject[key]
    if (typeof val === 'function' && (!allowSet || allowSet.has(key))) {
      const fn = val as (...args: readonly unknown[]) => unknown
      out[key] = (...args: readonly unknown[]): Promise<unknown> => {
        const resource = options.resolveResource?.(key, args)
        const tenant = options.resolveTenant?.(key, args)
        const meta = options.resolveMeta ? options.resolveMeta(key, args) : ({} as TMeta)
        return weaver.invoke(
          {
            surface: options.surface,
            operation: `${prefix}${key}`,
            ...(resource !== undefined ? { resource } : {}),
            ...(tenant !== undefined ? { tenant } : {}),
            input: args,
            meta,
          },
          async (jp) => await fn.apply(targetObject, [...jp.input]),
        )
      }
    } else {
      out[key] = val
    }
  }

  return out as AsyncWovenObject<T>
}

export interface FetchJoinPointMeta extends Record<string, unknown> {
  readonly url: URL
  readonly method: string
}

export interface WeaveFetchHandlerOptions {
  readonly surface: AopSurfaceKind
  readonly aspects: readonly AopAspect<Request, Response, FetchJoinPointMeta>[]
  readonly routeId?: string | undefined
  readonly tenantHeader?: string | undefined
  readonly weaverOptions?: CreateAspectWeaverOptions | undefined
}

/**
 * Weaves Aspects around any Web-Standard Fetch handler `(Request) => Promise<Response>`.
 */
export function weaveFetchHandler(
  handler: (request: Request, jp: AopJoinPoint<Request, FetchJoinPointMeta>) => Promise<Response> | Response,
  options: WeaveFetchHandlerOptions,
): (request: Request) => Promise<Response> {
  const weaver = createAspectWeaver(options.aspects, options.weaverOptions)
  const tenantHeader = options.tenantHeader ?? 'x-tenant-id'

  return (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const method = request.method.toUpperCase()
    const tenant =
      request.headers.get(tenantHeader)?.trim() ??
      request.headers.get('x-vault-key')?.trim() ??
      undefined

    return weaver.invoke(
      {
        surface: options.surface,
        operation: `${method} ${url.pathname}`,
        resource: url.pathname,
        ...(options.routeId ? { routeId: options.routeId } : {}),
        ...(tenant ? { tenant } : {}),
        input: request,
        meta: { url, method },
      },
      (jp) => handler(jp.input, jp),
    )
  }
}

// ============================================================================
// Built-in Domain-Neutral Standard Aspects
// ============================================================================

/**
 * Pure sliding-window keyed rate limiter (zero external state dependencies).
 */
export class SlidingWindowRateLimiter {
  private readonly timestampsByKey = new Map<string, number[]>()

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {
    if (!Number.isInteger(maxRequests) || maxRequests < 1) {
      throw new Error(`Invalid rate limit maxRequests '${maxRequests}': expected integer >= 1.`)
    }
    if (!Number.isInteger(windowMs) || windowMs < 100) {
      throw new Error(`Invalid rate limit windowMs '${windowMs}': expected integer >= 100.`)
    }
  }

  consume(key: string, nowMs: number): { readonly allowed: boolean; readonly retryAfterSec: number } {
    const cutoff = nowMs - this.windowMs
    const existing = this.timestampsByKey.get(key) ?? []
    const active = existing.filter((ts) => ts > cutoff)
    if (active.length >= this.maxRequests) {
      const oldest = active[0] ?? nowMs
      const retryMs = Math.max(1000, oldest + this.windowMs - nowMs)
      this.timestampsByKey.set(key, active)
      return { allowed: false, retryAfterSec: Math.ceil(retryMs / 1000) }
    }
    active.push(nowMs)
    this.timestampsByKey.set(key, active)
    return { allowed: true, retryAfterSec: 0 }
  }

  reset(): void {
    this.timestampsByKey.clear()
  }
}

export interface CreateRateLimitAspectOptions<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly maxRequests: number
  readonly windowMs: number
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  /** Key extractor (default: `jp.principalId ?? jp.tenant ?? 'anonymous'`). Return `undefined` to skip limiting. */
  readonly keyExtractor?: ((jp: AopJoinPoint<TInput, TMeta>) => string | undefined) | undefined
  /** Optional custom short-circuit response handler (e.g. HTTP `429 Response`). Default throws `AopRateLimitError`. */
  readonly onLimitExceeded?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    info: { readonly key: string; readonly retryAfterSec: number },
  ) => Promise<TResult> | TResult) | undefined
  readonly now?: (() => number) | undefined
  /** Optional shared limiter instance for coordinating limits across multiple weavers. */
  readonly limiter?: SlidingWindowRateLimiter | undefined
}

/**
 * Built-in Rate-Limit Aspect (`AOP_ORDER.RATE_LIMIT = 30`).
 * Works identically across Gateway HTTP routes, Filesystem ops, CLI commands, and MCP tools.
 */
export function createSlidingWindowRateLimitAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateRateLimitAspectOptions<TInput, TResult, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  const limiter =
    options.limiter ?? new SlidingWindowRateLimiter(options.maxRequests, options.windowMs)
  const nowFn = options.now ?? (() => Date.now())
  const keyExtractor =
    options.keyExtractor ?? ((jp) => jp.principalId ?? jp.tenant ?? 'anonymous')

  return {
    id: options.id ?? 'aop:rate-limit',
    description: `Sliding-window rate limit (${options.maxRequests} req / ${options.windowMs}ms)`,
    order: options.order ?? AOP_ORDER.RATE_LIMIT,
    failOpen: false,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      const key = keyExtractor(jp)
      if (!key) {
        return proceed()
      }
      const res = limiter.consume(key, nowFn())
      if (!res.allowed) {
        if (options.onLimitExceeded) {
          return await options.onLimitExceeded(jp, { key, retryAfterSec: res.retryAfterSec })
        }
        throw new AopRateLimitError({ key, retryAfterSec: res.retryAfterSec })
      }
      return proceed()
    },
  }
}

export interface AopTelemetryAuditEvent {
  readonly timestamp: string
  readonly traceId: string
  readonly surface: AopSurfaceKind
  readonly operation: string
  readonly resource?: string | undefined
  readonly routeId?: string | undefined
  readonly tenant?: string | undefined
  readonly principalId?: string | undefined
  readonly outcome: 'ok' | 'error'
  readonly durationMs: number
  readonly errorCode?: string | undefined
  readonly errorMessage?: string | undefined
}

export type AopTelemetrySink = (event: AopTelemetryAuditEvent) => void | Promise<void>

export interface CreateTelemetryAuditAspectOptions<
  TInput = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly sink: AopTelemetrySink
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  /** Set `true` if telemetry sink errors must not abort business calls (default `true`). */
  readonly failOpen?: boolean | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Built-in Structured Telemetry & Audit Aspect (`AOP_ORDER.AUDIT = 60`).
 * Never logs raw credentials; records traceId, surface, operation, principalId, durationMs, and outcome.
 */
export function createTelemetryAuditAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateTelemetryAuditAspectOptions<TInput, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  const nowFn = options.now ?? (() => Date.now())

  return {
    id: options.id ?? 'aop:telemetry-audit',
    description: 'Structured execution timing & redacted outcome telemetry',
    order: options.order ?? AOP_ORDER.AUDIT,
    failOpen: options.failOpen ?? true,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async afterFinally(jp, outcome) {
      let errorCode: string | undefined
      let errorMessage: string | undefined
      if (!outcome.ok) {
        if (outcome.error && typeof outcome.error === 'object' && 'code' in outcome.error) {
          const rawCode = (outcome.error as { readonly code?: unknown }).code
          if (typeof rawCode === 'string') {
            errorCode = rawCode
          }
        }
        errorMessage =
          outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
      }
      await options.sink({
        timestamp: new Date(nowFn()).toISOString(),
        traceId: jp.traceId,
        surface: jp.surface,
        operation: jp.operation,
        ...(jp.resource !== undefined ? { resource: jp.resource } : {}),
        ...(jp.routeId !== undefined ? { routeId: jp.routeId } : {}),
        ...(jp.tenant !== undefined ? { tenant: jp.tenant } : {}),
        ...(jp.principalId !== undefined ? { principalId: jp.principalId } : {}),
        outcome: outcome.ok ? 'ok' : 'error',
        durationMs: outcome.durationMs,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      })
    },
  }
}

export interface CreateTimeoutAspectOptions<
  TInput = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly timeoutMs: number
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
}

/**
 * Built-in Fail-Closed Execution Timeout Aspect (`AOP_ORDER.TIMEOUT = 70`).
 */
export function createTimeoutAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateTimeoutAspectOptions<TInput, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1) {
    throw new Error(`Invalid timeoutMs '${options.timeoutMs}': expected positive integer.`)
  }
  return {
    id: options.id ?? 'aop:timeout',
    description: `Execution timeout guard (${options.timeoutMs}ms)`,
    order: options.order ?? AOP_ORDER.TIMEOUT,
    failOpen: false,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          proceed(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                new AopTimeoutError({
                  surface: jp.surface,
                  operation: jp.operation,
                  timeoutMs: options.timeoutMs,
                }),
              )
            }, options.timeoutMs)
          }),
        ])
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer)
        }
      }
    },
  }
}

export const DEFAULT_SECURITY_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

export interface CreateSecurityHeadersAspectOptions<
  TInput = Request,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly routeIdHeader?: string | undefined
  readonly traceIdHeader?: string | undefined
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
}

/**
 * Built-in Fetch Response Security Headers Aspect (`AOP_ORDER.ENVELOPE = 10`).
 */
export function createSecurityHeadersAspect<
  TInput = Request,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options?: CreateSecurityHeadersAspectOptions<TInput, TMeta>,
): AopAspect<TInput, Response, TMeta> {
  const securityHeaders = options?.headers ?? DEFAULT_SECURITY_RESPONSE_HEADERS
  const routeIdHeader = options?.routeIdHeader ?? 'x-oa-gateway-route'
  const traceIdHeader = options?.traceIdHeader

  return {
    id: options?.id ?? 'aop:security-headers',
    description: 'Applies defensive HTTP security headers to downstream responses',
    order: options?.order ?? AOP_ORDER.ENVELOPE,
    failOpen: false,
    ...(options?.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      const response = await proceed()
      const headers = new Headers(response.headers)
      for (const [k, v] of Object.entries(securityHeaders)) {
        if (!headers.has(k)) {
          headers.set(k, v)
        }
      }
      if (jp.routeId && routeIdHeader && !headers.has(routeIdHeader)) {
        headers.set(routeIdHeader, jp.routeId)
      }
      if (traceIdHeader && !headers.has(traceIdHeader)) {
        headers.set(traceIdHeader, jp.traceId)
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    },
  }
}
