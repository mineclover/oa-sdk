/**
 * Pure Web Standard Composable Multi-Surface Auth Gateway (`(Request) => Promise<Response>`).
 *
 * Mounts heterogeneous backends (Spec Vault, MCP 2026-07-28, Studio, Filesystem, CLI, ACP, or
 * upstream HTTP reverse-proxy targets) behind ONE fail-closed authentication, scope-enforcement,
 * tenant-isolation, rate-limiting, principal-forwarding, and capability-attenuation gateway.
 *
 * ZERO `node:*` imports, ZERO `Buffer` — runs identically on Node 24/26, Cloudflare Workers,
 * Hono, Deno, and Bun.
 */

import {
  type AttenuateAuthTokenInput,
  type AuthEngine,
  type AuthGatewayRouteSpec,
  type AuthPrincipal,
  type AuthRateLimitSpec,
  type AuthSurfaceKind,
  attachCredentialToHeaders,
  extractCredentialFromHeaders,
} from './core.js'

export const GATEWAY_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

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
}

export type GatewayRouteHandler = (
  request: Request,
  context: GatewayDispatchContext,
) => Promise<Response> | Response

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
}

export interface CreateAuthGatewayOptions {
  readonly engine: AuthEngine
  readonly routes: readonly GatewayRouteBinding[]
  readonly gatewayId?: string | undefined
  readonly realm?: string | undefined
  readonly apiKeyHeader?: string | undefined
  readonly tenantHeader?: string | undefined
  readonly rateLimit?: AuthRateLimitSpec | undefined
  readonly enableDiagnosticsEndpoints?: boolean | undefined
  readonly diagnosticsPrefix?: string | undefined
  readonly now?: (() => number) | undefined
}

export interface AuthGatewayInstance {
  readonly gatewayId: string
  readonly engine: AuthEngine
  readonly routes: readonly GatewayRouteBinding[]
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

function withSecurityHeaders(response: Response, routeId?: string): Response {
  const headers = new Headers(response.headers)
  for (const [k, v] of Object.entries(GATEWAY_SECURITY_HEADERS)) {
    if (!headers.has(k)) {
      headers.set(k, v)
    }
  }
  if (routeId && !headers.has(GATEWAY_ROUTE_ID_HEADER)) {
    headers.set(GATEWAY_ROUTE_ID_HEADER, routeId)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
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
  // Longest matching pathPrefix wins for deterministic routing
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
 * Pure sliding-window per-principal rate limiter (zero external state dependencies).
 */
class SlidingWindowRateLimiter {
  private readonly timestampsByKey = new Map<string, number[]>()

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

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
}

export function createAuthGateway(options: CreateAuthGatewayOptions): AuthGatewayInstance {
  const gatewayId = options.gatewayId ?? 'oa-auth-gateway'
  const realm = options.realm ?? gatewayId
  const tenantHeader = options.tenantHeader ?? 'x-tenant-id'
  const diagnosticsEnabled = options.enableDiagnosticsEndpoints ?? true
  const diagnosticsPrefix = normalizePathPrefix(options.diagnosticsPrefix ?? '/_gateway')
  const nowFn = options.now ?? (() => Date.now())
  const rateLimiter = options.rateLimit
    ? new SlidingWindowRateLimiter(options.rateLimit.maxRequests, options.rateLimit.windowMs)
    : undefined

  const sortedRoutes = [...options.routes]

  return {
    gatewayId,
    engine: options.engine,
    routes: sortedRoutes,

    async fetch(request: Request): Promise<Response> {
      let url: URL
      try {
        url = new URL(request.url)
      } catch {
        return gatewayJsonResponse({ error: 'INVALID_URL' }, 400)
      }

      // Built-in gateway diagnostics endpoints
      if (diagnosticsEnabled && url.pathname === `${diagnosticsPrefix}/health`) {
        if (request.method !== 'GET') {
          return gatewayJsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405, { allow: 'GET' })
        }
        return gatewayJsonResponse(
          {
            ok: true,
            gatewayId,
            mode: options.engine.mode,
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

      const matched = selectRoute(sortedRoutes, url.pathname, request.method)
      if (!matched.route) {
        if (matched.methodMismatch) {
          return gatewayJsonResponse(
            { error: 'METHOD_NOT_ALLOWED', detail: `Method ${request.method} not allowed on ${url.pathname}` },
            405,
          )
        }
        return gatewayJsonResponse(
          { error: 'ROUTE_NOT_FOUND', detail: `No gateway route matched '${url.pathname}'` },
          404,
        )
      }

      const route = matched.route
      const tenant =
        route.extractTenant?.(request, url) ??
        request.headers.get(tenantHeader)?.trim() ??
        request.headers.get('x-vault-key')?.trim() ??
        undefined

      let principal: AuthPrincipal | undefined
      let attenuatedToken: string | undefined

      if (!route.public) {
        const credential = extractCredentialFromHeaders(request.headers, {
          apiKeyHeader: options.apiKeyHeader,
        })
        const decision = await options.engine.authenticateAndAuthorize(credential, {
          surface: route.surface,
          action: `${request.method.toUpperCase()} ${route.id}`,
          requiredScopes: route.requiredScopes,
          ...(tenant ? { tenant } : {}),
          resource: url.pathname,
        })

        if (!decision.allowed) {
          const status = decision.httpStatus === 200 ? 403 : decision.httpStatus
          return gatewayJsonResponse(
            {
              error: decision.code ?? (status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN'),
              detail: decision.reason ?? 'Request denied by gateway auth policy.',
              surface: route.surface,
              routeId: route.id,
              ...(route.requiredScopes?.length ? { requiredScopes: route.requiredScopes } : {}),
            },
            status,
            status === 401 ? { 'www-authenticate': `Bearer realm="${realm}"` } : undefined,
          )
        }
        principal = decision.principal

        if (rateLimiter && principal) {
          const limitRes = rateLimiter.consume(principal.id, nowFn())
          if (!limitRes.allowed) {
            return gatewayJsonResponse(
              {
                error: 'RATE_LIMITED',
                detail: `Principal '${principal.id}' exceeded gateway rate limit.`,
                retryAfterSec: limitRes.retryAfterSec,
              },
              429,
              { 'retry-after': String(limitRes.retryAfterSec) },
            )
          }
        }
      }

      // Build sanitized downstream request (preventing client spoofing of x-oa-principal-* headers!)
      const forwardHeaders = new Headers(request.headers)
      forwardHeaders.delete(PRINCIPAL_ID_HEADER)
      forwardHeaders.delete(PRINCIPAL_SCOPES_HEADER)
      forwardHeaders.delete(PRINCIPAL_ROLES_HEADER)
      forwardHeaders.delete(PRINCIPAL_SCHEME_HEADER)
      forwardHeaders.delete(PRINCIPAL_TENANT_HEADER)
      forwardHeaders.delete(GATEWAY_ROUTE_ID_HEADER)

      const shouldStripAuth = route.stripAuthHeaders ?? true
      if (shouldStripAuth) {
        forwardHeaders.delete('authorization')
        forwardHeaders.delete(options.apiKeyHeader ?? 'x-api-key')
      }

      if (principal && (route.forwardPrincipalHeaders ?? true)) {
        forwardHeaders.set(PRINCIPAL_ID_HEADER, principal.id)
        forwardHeaders.set(PRINCIPAL_SCOPES_HEADER, principal.scopes.join(' '))
        if (principal.roles.length > 0) {
          forwardHeaders.set(PRINCIPAL_ROLES_HEADER, principal.roles.join(','))
        }
        forwardHeaders.set(PRINCIPAL_SCHEME_HEADER, principal.scheme)
        if (tenant) {
          forwardHeaders.set(PRINCIPAL_TENANT_HEADER, tenant)
        }
      }
      forwardHeaders.set(GATEWAY_ROUTE_ID_HEADER, route.id)

      if (principal && route.attenuateDownstream) {
        const customConstraints = route.attenuateConstraints?.(principal, request, url)
        const baseConstraints: AttenuateAuthTokenInput = customConstraints ?? {
          surfaces: [route.surface],
          ...(route.requiredScopes && route.requiredScopes.length > 0
            ? { scopes: route.requiredScopes }
            : {}),
          ...(tenant ? { tenants: [tenant] } : {}),
          ttlSec: route.attenuatedTtlSec ?? 60,
        }
        try {
          attenuatedToken = await options.engine.attenuateToken(principal, baseConstraints)
          attachCredentialToHeaders(forwardHeaders, attenuatedToken)
        } catch (err) {
          return gatewayJsonResponse(
            {
              error: 'ATTENUATION_FAILED',
              detail: err instanceof Error ? err.message : String(err),
            },
            403,
          )
        }
      }

      let targetUrl = request.url
      if (route.stripPrefix) {
        const prefix = normalizePathPrefix(route.pathPrefix)
        const strippedPath =
          prefix === '/'
            ? url.pathname
            : url.pathname.slice(prefix.length) || '/'
        const rewritten = new URL(url.toString())
        rewritten.pathname = strippedPath.startsWith('/') ? strippedPath : `/${strippedPath}`
        targetUrl = rewritten.toString()
      }

      const bodyNeeded = request.method !== 'GET' && request.method !== 'HEAD'
      const bodyBuffer = bodyNeeded ? await request.arrayBuffer() : undefined
      const downstreamReq = new Request(targetUrl, {
        method: request.method,
        headers: forwardHeaders,
        ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
      })

      const downstreamRes = await route.handler(downstreamReq, {
        request: downstreamReq,
        url: new URL(targetUrl),
        route,
        principal,
        tenant,
        attenuatedToken,
      })
      return withSecurityHeaders(downstreamRes, route.id)
    },
  }
}

export interface CreateHttpProxyHandlerOptions {
  /** Base upstream URL (e.g. `http://127.0.0.1:8788`). */
  readonly targetBaseUrl: string
  /** Allow non-loopback upstream hosts (default `false` for SSRF fail-closed protection). */
  readonly allowNonLoopback?: boolean | undefined
  /** Optional static downstream bearer credential when not using `attenuateDownstream`. */
  readonly upstreamBearerToken?: string | undefined
  /** Optional custom `fetch` implementation. */
  readonly fetchImpl?: typeof fetch | undefined
  /** Timeout in milliseconds (default `30_000`). */
  readonly timeoutMs?: number | undefined
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

/**
 * Creates a fail-closed Web-Standard reverse proxy handler suitable for mounting as a
 * `GatewayRouteBinding.handler` (enforces loopback-only by default to prevent SSRF).
 */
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

/**
 * Helper to check if a route surface matches a specific surface kind (for typed route tables).
 */
export function createSurfaceRouteBinding(
  spec: Omit<GatewayRouteBinding, 'surface'> & { readonly surface: AuthSurfaceKind },
): GatewayRouteBinding {
  return spec
}
