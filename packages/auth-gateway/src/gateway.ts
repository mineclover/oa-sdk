/**
 * Pure Web Standard AOP-Woven Composable Multi-Surface Auth Gateway (`(Request) => Promise<Response>`).
 *
 * Mounts heterogeneous backends (Spec Vault, MCP 2026-07-28, Studio, Filesystem, CLI, ACP, or
 * upstream HTTP reverse-proxy targets) behind ONE deterministic AOP Aspect Pipeline:
 *
 *   Order 10 (`AOP_ORDER.ENVELOPE`)       : `gateway:security-headers`    (defensive HTTP headers + route id)
 *   Order 12 (`AOP_ORDER.OBSERVE`)        : `gateway:observation`         (optional `#20` non-circular Structural-Zero & Cramér's V recorder)
 *   Order 15 (`AOP_ORDER.EDGE_GUARD`)     : `edge:guard`                  (optional URL normalization, scanner/DCR/Origin block, RFC 9728 PRM)
 *   Order 20 (`AOP_ORDER.AUTH`)           : `gateway:auth`                (fail-closed verify + scope/tenant/surface ACL)
 *   Order 22 (`AOP_ORDER.PASS1_MATRIX`)   : `pass1:coord-bitmap` / `pass1:permission-matrix` (optional O(1) 0-RPC Pass 1)
 *   Order 25 (`AOP_ORDER.PASS2_INSTANCE`) : `pass2:lifecycle-fsm`         (optional 3-State FSM & external ReBAC/OpenFGA hook)
 *   Order 30 (`AOP_ORDER.RATE_LIMIT`)     : `gateway:rate-limit`          (optional sliding-window per-principal 429)
 *   Order 40 (`AOP_ORDER.SANITIZE`)       : `gateway:header-sanitization` (anti-spoofing strip + verified principal headers)
 *   Order 50 (`AOP_ORDER.ATTENUATION`)    : `gateway:attenuation`         (optional monotonic downstream `oa1.*` token)
 *   Order 60 (`AOP_ORDER.AUDIT`)          : custom post-auth execution audit & telemetry hooks
 *   Order *  (user global / per-route)    : custom `options.aspects` / `route.aspects`
 *
 * ZERO `node:*` imports, ZERO `Buffer` — runs identically on Node 24/26, Cloudflare Workers,
 * Hono, Deno, and Bun.
 */

import {
  AOP_ORDER,
  type AopAspect,
  type AopAspectDescriptor,
  type AopJoinPoint,
  AopRateLimitError,
  AopTimeoutError,
  composeAspects,
  createAspectWeaver,
  createSecurityHeadersAspect,
  createSlidingWindowRateLimitAspect,
  DEFAULT_SECURITY_RESPONSE_HEADERS,
  type CreateAspectWeaverOptions,
} from './aop.js'
import {
  createAttenuationAspect,
  createAuthAspect,
  getJoinPointAttenuatedToken,
  getJoinPointPrincipal,
} from './aspects.js'
import {
  AUTHZ_ATTR_DENY_REASON,
  AUTHZ_ATTR_PASS_LAYER,
  AUTHZ_ATTR_REBAC_CALLED,
  CoordPermissionError,
} from './coord-index.js'
import {
  type AttenuateAuthTokenInput,
  type AuthEngine,
  AuthError,
  type AuthGatewayRouteSpec,
  type AuthPrincipal,
  type AuthRateLimitSpec,
  type AuthSurfaceKind,
  attachCredentialToHeaders,
  extractCredentialFromHeaders,
} from './core.js'
import {
  createEdgeAuthzGuard,
  createEdgeGuardAspect,
  type EdgeGuardPolicy,
} from './edge-guard.js'
import {
  type AuthzObservationPlane,
  createAuthzObservationAspect,
  InvalidLifecycleTransitionError,
  Pass2LifecycleError,
} from './fsm.js'
import { MatrixPermissionError } from './matrix.js'

export const GATEWAY_SECURITY_HEADERS: Readonly<Record<string, string>> =
  DEFAULT_SECURITY_RESPONSE_HEADERS

export const PRINCIPAL_ID_HEADER = 'x-oa-principal-id' as const
export const PRINCIPAL_SCOPES_HEADER = 'x-oa-principal-scopes' as const
export const PRINCIPAL_ROLES_HEADER = 'x-oa-principal-roles' as const
export const PRINCIPAL_SCHEME_HEADER = 'x-oa-auth-scheme' as const
export const PRINCIPAL_TENANT_HEADER = 'x-oa-tenant-id' as const
export const GATEWAY_ROUTE_ID_HEADER = 'x-oa-gateway-route' as const

export interface GatewayDispatchContext {
  readonly request: Request
  readonly url: URL
  readonly route: AuthGatewayRouteSpec
  readonly principal?: AuthPrincipal | undefined
  readonly tenant?: string | undefined
  readonly attenuatedToken?: string | undefined
  readonly traceId?: string | undefined
}

export type GatewayRouteHandler = (
  request: Request,
  context: GatewayDispatchContext,
) => Promise<Response> | Response

export interface GatewayAspectJoinPointMeta extends Record<string, unknown> {
  readonly url: URL
  readonly route: GatewayRouteBinding
  readonly forwardHeaders: Headers
  targetUrl: string
}

export type GatewayAspect = AopAspect<Request, Response, GatewayAspectJoinPointMeta>

export interface GatewayRouteBinding extends AuthGatewayRouteSpec {
  /** Direct Web-Standard Fetch handler mounted at this route. */
  readonly handler: GatewayRouteHandler
  /** Optional custom tenant extractor for this route (defaults to `X-Tenant-Id` / `X-Vault-Key`). */
  readonly extractTenant?: ((request: Request, url: URL) => string | undefined) | undefined
  /** Optional attenuation constraints applied when `attenuateDownstream: true`. */
  readonly attenuateConstraints?: ((
    principal: AuthPrincipal,
    request: Request,
    url: URL,
  ) => AttenuateAuthTokenInput) | undefined
  /** Optional path prefix rewrite before passing request to handler. */
  readonly stripPrefix?: boolean | undefined
  /** Optional route-local AOP Aspects woven alongside global gateway aspects. */
  readonly aspects?: readonly GatewayAspect[] | undefined
}

export interface CreateAuthGatewayOptions {
  readonly engine: AuthEngine
  readonly routes: readonly GatewayRouteBinding[]
  readonly gatewayId?: string | undefined
  readonly realm?: string | undefined
  readonly apiKeyHeader?: string | undefined
  readonly tenantHeader?: string | undefined
  readonly rateLimit?: AuthRateLimitSpec | undefined
  /** Optional Edge Guard policy (Order 15: double-slash normalization, scanner/DCR/Origin block, RFC 9728 PRM). */
  readonly edgeGuard?: EdgeGuardPolicy | undefined
  /** Optional `#20` Non-Circular Observation Plane automatically wired at Order 12 (`AOP_ORDER.OBSERVE`). */
  readonly observationPlane?: AuthzObservationPlane | undefined
  /** Optional custom AOP Aspects woven into every matched gateway route (ordered by `aspect.order`). */
  readonly aspects?: readonly GatewayAspect[] | undefined
  readonly enableDiagnosticsEndpoints?: boolean | undefined
  readonly diagnosticsPrefix?: string | undefined
  readonly now?: (() => number) | undefined
  readonly weaverOptions?: CreateAspectWeaverOptions | undefined
}

export interface AuthGatewayInstance {
  readonly gatewayId: string
  readonly engine: AuthEngine
  readonly routes: readonly GatewayRouteBinding[]
  /** Ordered descriptors of the base AOP Aspect pipeline active on this gateway. */
  readonly aspects: readonly AopAspectDescriptor[]
  fetch(request: Request): Promise<Response>
}

function gatewayJsonResponse(
  payload: unknown,
  status: number,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...GATEWAY_SECURITY_HEADERS,
      ...(extraHeaders ?? {}),
    },
  })
}

function normalizePathPrefix(prefix: string): string {
  if (!prefix || prefix === '/') return '/'
  const clean = prefix.replace(/\/+$/, '')
  return clean.startsWith('/') ? clean : `/${clean}`
}

function pathMatchesPrefix(pathname: string, rawPrefix: string): boolean {
  const prefix = normalizePathPrefix(rawPrefix)
  if (prefix === '/') return true
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

function selectRoute(
  routes: readonly GatewayRouteBinding[],
  pathname: string,
  method: string,
): { readonly route?: GatewayRouteBinding | undefined; readonly methodMismatch?: boolean | undefined } {
  const matchingPathRoutes = routes
    .filter((r) => pathMatchesPrefix(pathname, r.pathPrefix))
    .sort((a, b) => normalizePathPrefix(b.pathPrefix).length - normalizePathPrefix(a.pathPrefix).length)

  if (matchingPathRoutes.length === 0) {
    return {}
  }

  const upperMethod = method.toUpperCase()
  for (const route of matchingPathRoutes) {
    if (!route.methods || route.methods.length === 0) {
      return { route }
    }
    if (route.methods.some((m) => m.toUpperCase() === upperMethod)) {
      return { route }
    }
  }

  return { methodMismatch: true }
}

/**
 * Reusable Gateway Header Anti-Spoofing & Trusted Principal Forwarding Aspect
 * (`AOP_ORDER.SANITIZE = 40`).
 */
export function createGatewayHeaderSanitizationAspect(options?: {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly apiKeyHeader?: string | undefined
}): GatewayAspect {
  const apiKeyHeader = options?.apiKeyHeader ?? 'x-api-key'

  return {
    id: options?.id ?? 'gateway:header-sanitization',
    description: 'Strips spoofed principal/auth headers and injects verified principal headers',
    order: options?.order ?? AOP_ORDER.SANITIZE,
    failOpen: false,
    before(jp: AopJoinPoint<Request, GatewayAspectJoinPointMeta>) {
      const { forwardHeaders, route } = jp.meta
      const principal = getJoinPointPrincipal(jp)

      forwardHeaders.delete(PRINCIPAL_ID_HEADER)
      forwardHeaders.delete(PRINCIPAL_SCOPES_HEADER)
      forwardHeaders.delete(PRINCIPAL_ROLES_HEADER)
      forwardHeaders.delete(PRINCIPAL_SCHEME_HEADER)
      forwardHeaders.delete(PRINCIPAL_TENANT_HEADER)
      forwardHeaders.delete(GATEWAY_ROUTE_ID_HEADER)

      const shouldStripAuth = route.stripAuthHeaders ?? true
      if (shouldStripAuth) {
        forwardHeaders.delete('authorization')
        forwardHeaders.delete(apiKeyHeader)
      }

      if (principal && (route.forwardPrincipalHeaders ?? true)) {
        forwardHeaders.set(PRINCIPAL_ID_HEADER, principal.id)
        forwardHeaders.set(PRINCIPAL_SCOPES_HEADER, principal.scopes.join(' '))
        if (principal.roles.length > 0) {
          forwardHeaders.set(PRINCIPAL_ROLES_HEADER, principal.roles.join(','))
        }
        forwardHeaders.set(PRINCIPAL_SCHEME_HEADER, principal.scheme)
        if (jp.tenant) {
          forwardHeaders.set(PRINCIPAL_TENANT_HEADER, jp.tenant)
        }
      }
      forwardHeaders.set(GATEWAY_ROUTE_ID_HEADER, route.id)
    },
  }
}

export function createAuthGateway(options: CreateAuthGatewayOptions): AuthGatewayInstance {
  const gatewayId = options.gatewayId ?? 'oa-auth-gateway'
  const realm = options.realm ?? gatewayId
  const tenantHeader = options.tenantHeader ?? 'x-tenant-id'
  const diagnosticsEnabled = options.enableDiagnosticsEndpoints ?? true
  const diagnosticsPrefix = normalizePathPrefix(options.diagnosticsPrefix ?? '/_gateway')
  const nowFn = options.now ?? (() => Date.now())
  const preRouteEdgeGuard = options.edgeGuard ? createEdgeAuthzGuard(options.edgeGuard) : undefined

  const sortedRoutes = [...options.routes]

  const builtInAspects: GatewayAspect[] = [
    createSecurityHeadersAspect<Request, GatewayAspectJoinPointMeta>({
      id: 'gateway:security-headers',
      order: AOP_ORDER.ENVELOPE,
      headers: GATEWAY_SECURITY_HEADERS,
      routeIdHeader: GATEWAY_ROUTE_ID_HEADER,
    }),

    createAuthAspect<Request, Response, GatewayAspectJoinPointMeta>({
      id: 'gateway:auth',
      order: AOP_ORDER.AUTH,
      engine: options.engine,
      skip: (jp) => Boolean(jp.meta.route.public),
      extractCredential: (jp) =>
        extractCredentialFromHeaders(jp.input.headers, {
          apiKeyHeader: options.apiKeyHeader,
        }),
      buildAuthzRequest: (jp) => ({
        surface: jp.meta.route.surface,
        action: `${jp.input.method.toUpperCase()} ${jp.meta.route.id}`,
        requiredScopes: jp.meta.route.requiredScopes,
        ...(jp.tenant ? { tenant: jp.tenant } : {}),
        resource: jp.meta.url.pathname,
      }),
      onDenied: (jp, decision) => {
        const status = decision.httpStatus === 200 ? 403 : decision.httpStatus
        const route = jp.meta.route
        const code = decision.code ?? (status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN')
        jp.attributes[AUTHZ_ATTR_PASS_LAYER] = 'auth'
        jp.attributes[AUTHZ_ATTR_REBAC_CALLED] = false
        jp.attributes[AUTHZ_ATTR_DENY_REASON] = code
        return gatewayJsonResponse(
          {
            error: code,
            detail: decision.reason ?? 'Request denied by gateway auth policy.',
            surface: route.surface,
            routeId: route.id,
            ...(route.requiredScopes?.length ? { requiredScopes: route.requiredScopes } : {}),
          },
          status,
          status === 401 ? { 'www-authenticate': `Bearer realm="${realm}"` } : undefined,
        )
      },
    }),

    createGatewayHeaderSanitizationAspect({
      id: 'gateway:header-sanitization',
      order: AOP_ORDER.SANITIZE,
      apiKeyHeader: options.apiKeyHeader,
    }),

    createAttenuationAspect<Request, Response, GatewayAspectJoinPointMeta>({
      id: 'gateway:attenuation',
      order: AOP_ORDER.ATTENUATION,
      engine: options.engine,
      shouldAttenuate: (jp) => Boolean(jp.meta.route.attenuateDownstream),
      buildConstraints: (jp, principal) => {
        const route = jp.meta.route
        const customConstraints = route.attenuateConstraints?.(principal, jp.input, jp.meta.url)
        return (
          customConstraints ?? {
            surfaces: [route.surface],
            ...(route.requiredScopes && route.requiredScopes.length > 0
              ? { scopes: route.requiredScopes }
              : {}),
            ...(jp.tenant ? { tenants: [jp.tenant] } : {}),
            ttlSec: route.attenuatedTtlSec ?? 60,
          }
        )
      },
      applyToken: (jp, token) => {
        attachCredentialToHeaders(jp.meta.forwardHeaders, token)
      },
      onError: (_jp, err) =>
        gatewayJsonResponse(
          {
            error: 'ATTENUATION_FAILED',
            detail: err instanceof Error ? err.message : String(err),
          },
          403,
        ),
    }),
  ]

  if (options.edgeGuard) {
    builtInAspects.push(
      createEdgeGuardAspect<GatewayAspectJoinPointMeta>({
        id: 'gateway:edge-guard',
        order: AOP_ORDER.EDGE_GUARD,
        policy: options.edgeGuard,
      }),
    )
  }

  if (options.rateLimit) {
    builtInAspects.push(
      createSlidingWindowRateLimitAspect<Request, Response, GatewayAspectJoinPointMeta>({
        id: 'gateway:rate-limit',
        order: AOP_ORDER.RATE_LIMIT,
        maxRequests: options.rateLimit.maxRequests,
        windowMs: options.rateLimit.windowMs,
        now: nowFn,
        keyExtractor: (jp) => (jp.meta.route.public ? undefined : jp.principalId),
        onLimitExceeded: (jp, info) => {
          jp.attributes[AUTHZ_ATTR_DENY_REASON] = 'RATE_LIMITED'
          return gatewayJsonResponse(
            {
              error: 'RATE_LIMITED',
              detail: `Principal '${info.key}' exceeded gateway rate limit.`,
              retryAfterSec: info.retryAfterSec,
            },
            429,
            { 'retry-after': String(info.retryAfterSec) },
          )
        },
      }),
    )
  }

  if (options.observationPlane) {
    builtInAspects.push(
      createAuthzObservationAspect<Request, Response, GatewayAspectJoinPointMeta>({
        id: 'gateway:observation',
        order: AOP_ORDER.OBSERVE,
        plane: options.observationPlane,
        now: nowFn,
        resolvePrimaryRole: (jp) => getJoinPointPrincipal(jp)?.roles[0],
      }),
    )
  }

  const baseAspects = composeAspects(builtInAspects, options.aspects)
  const weaverOptions: CreateAspectWeaverOptions = {
    now: nowFn,
    ...options.weaverOptions,
  }
  const baseWeaver = createAspectWeaver(baseAspects, weaverOptions)

  const routeWeavers = new Map<
    string,
    ReturnType<typeof createAspectWeaver<Request, Response, GatewayAspectJoinPointMeta>>
  >()
  for (const route of sortedRoutes) {
    if (route.aspects && route.aspects.length > 0) {
      routeWeavers.set(
        route.id,
        createAspectWeaver(composeAspects(baseAspects, route.aspects), weaverOptions),
      )
    }
  }

  const aspectDescriptors = baseWeaver.listAspects()

  return {
    gatewayId,
    engine: options.engine,
    routes: sortedRoutes,
    aspects: aspectDescriptors,

    async fetch(request: Request): Promise<Response> {
      let url: URL
      try {
        url = new URL(request.url)
      } catch {
        return gatewayJsonResponse({ error: 'INVALID_URL' }, 400)
      }

      // Built-in diagnostics endpoints (bypass edge URL allowlist unless explicitly blocked)
      if (diagnosticsEnabled && url.pathname === `${diagnosticsPrefix}/health`) {
        if (request.method !== 'GET') {
          return gatewayJsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405, { allow: 'GET' })
        }
        return gatewayJsonResponse(
          {
            ok: true,
            gatewayId,
            mode: options.engine.mode,
            aspects: aspectDescriptors.map((a) => ({ id: a.id, order: a.order })),
            routes: sortedRoutes.map((r) => ({
              id: r.id,
              pathPrefix: r.pathPrefix,
              surface: r.surface,
              public: Boolean(r.public),
            })),
          },
          200,
        )
      }

      if (diagnosticsEnabled && url.pathname === `${diagnosticsPrefix}/whoami`) {
        if (request.method !== 'GET') {
          return gatewayJsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405, { allow: 'GET' })
        }
        const credential = extractCredentialFromHeaders(request.headers, {
          apiKeyHeader: options.apiKeyHeader,
        })
        const decision = await options.engine.authenticateAndAuthorize(credential, {
          surface: 'gateway',
          action: 'gateway:whoami',
          resource: url.pathname,
        })
        if (!decision.allowed || !decision.principal) {
          return gatewayJsonResponse(
            {
              error: decision.code ?? 'UNAUTHENTICATED',
              detail: decision.reason ?? 'Authentication required.',
              surface: 'gateway',
            },
            decision.httpStatus === 200 ? 401 : decision.httpStatus,
            decision.httpStatus === 401
              ? { 'www-authenticate': `Bearer realm="${realm}"` }
              : undefined,
          )
        }
        const p = decision.principal
        return gatewayJsonResponse(
          {
            ok: true,
            gatewayId,
            principal: {
              id: p.id,
              ...(p.name ? { name: p.name } : {}),
              scheme: p.scheme,
              roles: p.roles,
              scopes: p.scopes,
              ...(p.surfaces ? { surfaces: p.surfaces } : {}),
              ...(p.tenants ? { tenants: p.tenants } : {}),
              ...(p.tokenId ? { tokenId: p.tokenId } : {}),
              ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
              ...(p.delegationChain ? { delegationChain: p.delegationChain } : {}),
            },
          },
          200,
        )
      }

      // Pre-route Edge Guard evaluation (handles scanner blocks, public DCR 403, RFC 9728 PRM 200, double-slash normalization)
      let normalizedPathname = url.pathname
      if (preRouteEdgeGuard) {
        const edgeDecision = preRouteEdgeGuard.evaluateRequest(request)
        if (edgeDecision.action === 'respond') {
          options.observationPlane?.record({
            timestamp: new Date(nowFn()).toISOString(),
            traceId: `edge-${nowFn()}`,
            surface: 'gateway',
            operation: `${request.method.toUpperCase()} ${url.pathname}`,
            passLayer: 'edge_guard',
            rebacCalled: false,
            outcome: edgeDecision.status >= 400 ? 'deny' : 'allow',
            ...(edgeDecision.status >= 400 ? { denyReason: edgeDecision.code } : {}),
            durationMs: 0,
          })
          return new Response(edgeDecision.body, {
            status: edgeDecision.status,
            headers: edgeDecision.headers,
          })
        }
        normalizedPathname = edgeDecision.normalizedPath
      }

      const matched = selectRoute(sortedRoutes, normalizedPathname, request.method)
      if (!matched.route) {
        if (matched.methodMismatch) {
          return gatewayJsonResponse(
            {
              error: 'METHOD_NOT_ALLOWED',
              detail: `Method ${request.method} not allowed on ${normalizedPathname}`,
            },
            405,
          )
        }
        return gatewayJsonResponse(
          { error: 'ROUTE_NOT_FOUND', detail: `No gateway route matched '${normalizedPathname}'` },
          404,
        )
      }

      const route = matched.route
      const effectiveUrl = new URL(url.toString())
      effectiveUrl.pathname = normalizedPathname
      const tenant =
        route.extractTenant?.(request, effectiveUrl) ??
        request.headers.get(tenantHeader)?.trim() ??
        request.headers.get('x-vault-key')?.trim() ??
        undefined

      const weaver = routeWeavers.get(route.id) ?? baseWeaver
      const forwardHeaders = new Headers(request.headers)

      try {
        return await weaver.invoke(
          {
            surface: route.surface,
            operation: `${request.method.toUpperCase()} ${route.id}`,
            resource: normalizedPathname,
            routeId: route.id,
            ...(tenant ? { tenant } : {}),
            input: request,
            meta: {
              url: effectiveUrl,
              route,
              forwardHeaders,
              targetUrl: effectiveUrl.toString(),
            },
          },
          async (jp) => {
            let targetUrl = jp.meta.targetUrl
            if (route.stripPrefix) {
              const prefix = normalizePathPrefix(route.pathPrefix)
              const strippedPath =
                prefix === '/'
                  ? effectiveUrl.pathname
                  : effectiveUrl.pathname.slice(prefix.length) || '/'
              const rewritten = new URL(effectiveUrl.toString())
              rewritten.pathname = strippedPath.startsWith('/') ? strippedPath : `/${strippedPath}`
              targetUrl = rewritten.toString()
              jp.meta.targetUrl = targetUrl
            }

            const bodyNeeded = jp.input.method !== 'GET' && jp.input.method !== 'HEAD'
            const bodyBuffer = bodyNeeded ? await jp.input.arrayBuffer() : undefined
            const downstreamReq = new Request(targetUrl, {
              method: jp.input.method,
              headers: jp.meta.forwardHeaders,
              ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
            })

            const principal = getJoinPointPrincipal(jp)
            const attenuatedToken = getJoinPointAttenuatedToken(jp)

            return await route.handler(downstreamReq, {
              request: downstreamReq,
              url: new URL(targetUrl),
              route,
              principal,
              tenant: jp.tenant,
              attenuatedToken,
              traceId: jp.traceId,
            })
          },
        )
      } catch (err) {
        if (err instanceof AuthError) {
          return gatewayJsonResponse(
            {
              error: err.code,
              detail: err.message,
              surface: err.surface ?? route.surface,
              routeId: route.id,
            },
            err.httpStatus,
            err.httpStatus === 401 ? { 'www-authenticate': `Bearer realm="${realm}"` } : undefined,
          )
        }
        if (err instanceof CoordPermissionError) {
          return gatewayJsonResponse(
            {
              error: err.code,
              detail: err.message,
              passLayer: 'pass1_bitmap',
              ...(err.tierId ? { tierId: err.tierId } : {}),
              routeId: route.id,
            },
            err.httpStatus,
          )
        }
        if (err instanceof MatrixPermissionError) {
          return gatewayJsonResponse(
            {
              error: err.code,
              detail: err.message,
              passLayer: 'pass1_matrix',
              routeId: route.id,
            },
            err.httpStatus,
          )
        }
        if (err instanceof Pass2LifecycleError) {
          return gatewayJsonResponse(
            {
              error: err.code,
              detail: err.message,
              lifecycleState: err.lifecycleState,
              rebacCalled: err.rebacCalled,
              routeId: route.id,
            },
            err.httpStatus,
          )
        }
        if (err instanceof InvalidLifecycleTransitionError) {
          return gatewayJsonResponse(
            {
              error: err.code,
              detail: err.message,
              routeId: route.id,
            },
            409,
          )
        }
        if (err instanceof AopRateLimitError) {
          return gatewayJsonResponse(
            {
              error: err.code,
              detail: err.message,
              retryAfterSec: err.retryAfterSec,
              routeId: route.id,
            },
            429,
            { 'retry-after': String(err.retryAfterSec) },
          )
        }
        if (err instanceof AopTimeoutError) {
          return gatewayJsonResponse(
            {
              error: err.code,
              detail: err.message,
              timeoutMs: err.timeoutMs,
              routeId: route.id,
            },
            504,
          )
        }
        throw err
      }
    },
  }
}

export interface CreateHttpProxyHandlerOptions {
  readonly targetBaseUrl: string
  readonly allowNonLoopback?: boolean | undefined
  readonly upstreamBearerToken?: string | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly timeoutMs?: number | undefined
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

export function createGatewayHttpProxyHandler(
  options: CreateHttpProxyHandlerOptions,
): GatewayRouteHandler {
  const parsedBase = new URL(options.targetBaseUrl)
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new Error(`Invalid proxy targetBaseUrl protocol '${parsedBase.protocol}'.`)
  }
  if (!options.allowNonLoopback && !isLoopbackHost(parsedBase.hostname)) {
    throw new Error(
      `Refused non-loopback proxy target '${options.targetBaseUrl}'. Set allowNonLoopback: true explicitly to allow remote upstreams.`,
    )
  }
  const cleanBase = options.targetBaseUrl.replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 30_000

  return async (request, context) => {
    const targetUrl = `${cleanBase}${context.url.pathname}${context.url.search}`
    const headers = new Headers(request.headers)
    headers.delete('host')
    if (options.upstreamBearerToken && !context.attenuatedToken) {
      attachCredentialToHeaders(headers, options.upstreamBearerToken)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
      const bodyBytes = hasBody ? await request.arrayBuffer() : undefined
      return await fetchImpl(targetUrl, {
        method: request.method,
        headers,
        ...(bodyBytes !== undefined ? { body: bodyBytes } : {}),
        signal: controller.signal,
      })
    } catch (err) {
      return gatewayJsonResponse(
        {
          error: 'UPSTREAM_UNAVAILABLE',
          detail: err instanceof Error ? err.message : String(err),
        },
        502,
      )
    } finally {
      clearTimeout(timer)
    }
  }
}

export function createSurfaceRouteBinding(
  spec: Omit<GatewayRouteBinding, 'surface'> & { readonly surface: AuthSurfaceKind },
): GatewayRouteBinding {
  return spec
}
