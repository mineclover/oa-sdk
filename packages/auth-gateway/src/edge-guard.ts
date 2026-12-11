/**
 * Pure Web-Standard Edge Security Guard & AOP Aspect (`@oa-sdk/auth-gateway/edge-guard`).
 *
 * Adapted from `central-auth-test` (`@central-auth/gateway/edge-guard`):
 *   - Normalizes repeated slashes (`//` -> `/`) to defeat path-prefix bypasses
 *   - Blocks scanner/probe paths (`/.env`, `/.git`, `/wp-admin`, ...) & extensions (`.php`, `.bak`)
 *   - Blocks public OAuth Dynamic Client Registration (`/api/oauth/register`) fail-closed (`403`)
 *   - Enforces HTTP method allowlist and URL exact/prefix allowlist
 *   - Defends MCP endpoints against DNS-Rebinding via `Origin` allowlist verification (`403`)
 *   - Directly serves RFC 9728 OAuth Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
 *   - Optional preflight Bearer presence challenge (`401` + `WWW-Authenticate: Bearer resource_metadata=...`)
 *
 * ZERO `node:*` imports, ZERO `Buffer`.
 */

import {
  AOP_ORDER,
  type AopAspect,
  type AopPointcut,
  DEFAULT_SECURITY_RESPONSE_HEADERS,
} from './aop.js'
import {
  AUTHZ_ATTR_DENY_REASON,
  AUTHZ_ATTR_PASS_LAYER,
  AUTHZ_ATTR_REBAC_CALLED,
} from './coord-index.js'

export interface EdgeProtectedResourceMetadata {
  readonly resource: string
  readonly authorization_servers: readonly string[]
  readonly scopes_supported?: readonly string[] | undefined
  readonly bearer_methods_supported?: readonly string[] | undefined
  readonly resource_documentation?: string | undefined
}

export interface EdgeGuardPolicy {
  /** Base resource URI used to form `WWW-Authenticate` `resource_metadata` URLs. */
  readonly resourceUri?: string | undefined
  /** Block `/api/oauth/register` public DCR (default `true`). */
  readonly blockPublicDcr?: boolean | undefined
  /** Explicit blocked exact pathnames (e.g. `['/api/oauth/register', '/debug']`). */
  readonly blockedPaths?: readonly string[] | undefined
  /** Scanner probe path prefixes blocked fail-closed (default common probes). */
  readonly scannerDenyPaths?: readonly string[] | undefined
  /** Scanner probe file extensions blocked fail-closed (e.g. `['.php', '.env', '.bak']`). */
  readonly scannerDenyExtensions?: readonly string[] | undefined
  /** Allowed HTTP methods (omitted allows all methods). */
  readonly allowedMethods?: readonly string[] | undefined
  /** Optional strict URL exact path allowlist (when set with/without prefixes, unmatched paths return `403`). */
  readonly allowedExactPaths?: readonly string[] | undefined
  /** Optional strict URL prefix allowlist. */
  readonly allowedPathPrefixes?: readonly string[] | undefined
  /** MCP path prefix protected by Origin DNS-rebinding defense (default `'/mcp'`). */
  readonly mcpPathPrefix?: string | undefined
  /** Allowed browser `Origin` headers for MCP requests (when set, unknown Origin returns `403`). */
  readonly allowedOrigins?: readonly string[] | undefined
  /** RFC 9728 Protected Resource Metadata document served directly at `protectedResourceMetadataPaths`. */
  readonly protectedResourceMetadata?: EdgeProtectedResourceMetadata | undefined
  /** Pathnames serving PRM directly (default `['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']`). */
  readonly protectedResourceMetadataPaths?: readonly string[] | undefined
  /** Optional admin path CSP header value (applied on `/admin` and `/admin/*`). */
  readonly adminCspPolicy?: string | undefined
  /** Optional path prefixes requiring a syntactically non-empty `Authorization: Bearer ...` header at edge. */
  readonly requireBearerPrefixes?: readonly string[] | undefined
}

export type EdgeGuardDecision =
  | {
      readonly action: 'respond'
      readonly status: number
      readonly code: string
      readonly headers: Readonly<Record<string, string>>
      readonly body: string
    }
  | {
      readonly action: 'forward'
      readonly normalizedPath: string
      readonly securityHeaders: Readonly<Record<string, string>>
    }

export const DEFAULT_SCANNER_DENY_PATHS: readonly string[] = [
  '/.env',
  '/.git',
  '/wp-admin',
  '/wp-login',
  '/phpmyadmin',
  '/cgi-bin',
]

export const DEFAULT_SCANNER_DENY_EXTENSIONS: readonly string[] = [
  '.php',
  '.env',
  '.bak',
  '.sql',
]

export const DEFAULT_PRM_PATHS: readonly string[] = [
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
]

export interface EdgeAuthzGuardInstance {
  readonly policy: EdgeGuardPolicy
  evaluateRequest(request: Request): EdgeGuardDecision
}

export function createEdgeAuthzGuard(policy: EdgeGuardPolicy): EdgeAuthzGuardInstance {
  const blockPublicDcr = policy.blockPublicDcr ?? true
  const blockedSet = new Set((policy.blockedPaths ?? []).map((p) => p.toLowerCase()))
  const scannerPaths = (policy.scannerDenyPaths ?? DEFAULT_SCANNER_DENY_PATHS).map((p) =>
    p.toLowerCase(),
  )
  const scannerExts = (policy.scannerDenyExtensions ?? DEFAULT_SCANNER_DENY_EXTENSIONS).map((e) =>
    e.toLowerCase(),
  )
  const allowedMethods = policy.allowedMethods
    ? new Set(policy.allowedMethods.map((m) => m.toUpperCase()))
    : undefined
  const allowedOriginSet = policy.allowedOrigins ? new Set(policy.allowedOrigins) : undefined
  const mcpPrefix = (policy.mcpPathPrefix ?? '/mcp').replace(/\/+$/, '') || '/mcp'
  const prmPaths = new Set(policy.protectedResourceMetadataPaths ?? DEFAULT_PRM_PATHS)
  const adminCsp =
    policy.adminCspPolicy ?? "default-src 'self'; script-src 'self'; object-src 'none'"
  const prmUrl = policy.resourceUri
    ? `${policy.resourceUri.replace(/\/+$/, '')}/.well-known/oauth-protected-resource/mcp`
    : '/.well-known/oauth-protected-resource/mcp'

  const baseHeaders = (isAdmin: boolean): Record<string, string> => ({
    ...DEFAULT_SECURITY_RESPONSE_HEADERS,
    ...(isAdmin ? { 'content-security-policy': adminCsp } : {}),
  })

  const respondJson = (
    status: number,
    code: string,
    payload: unknown,
    secHeaders: Readonly<Record<string, string>>,
    extraHeaders?: Readonly<Record<string, string>>,
  ): EdgeGuardDecision => ({
    action: 'respond',
    status,
    code,
    headers: {
      ...secHeaders,
      'content-type': 'application/json; charset=utf-8',
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify(payload),
  })

  return {
    policy,

    evaluateRequest(request: Request): EdgeGuardDecision {
      let url: URL
      try {
        url = new URL(request.url)
      } catch {
        return respondJson(400, 'invalid_url', { error: 'invalid_url' }, baseHeaders(false))
      }

      const method = request.method.toUpperCase()
      const normalizedPath = url.pathname.replace(/\/{2,}/g, '/')
      const lowerPath = normalizedPath.toLowerCase()
      const isAdminPath = normalizedPath === '/admin' || normalizedPath.startsWith('/admin/')
      const secHeaders = baseHeaders(isAdminPath)

      // 1. Scanner / probe denylist
      const isScanner =
        scannerPaths.some((p) => lowerPath === p || lowerPath.startsWith(`${p}/`) || lowerPath.startsWith(p)) ||
        scannerExts.some((ext) => lowerPath.endsWith(ext))
      if (isScanner) {
        return respondJson(
          403,
          'scanner_blocked',
          {
            error: 'scanner_blocked',
            error_description: 'Request matches edge scanner denylist policy.',
          },
          secHeaders,
        )
      }

      // 2. Public DCR / explicit blocked paths
      if (
        blockedSet.has(lowerPath) ||
        (blockPublicDcr &&
          (lowerPath === '/api/oauth/register' || lowerPath.startsWith('/api/oauth/register/')))
      ) {
        return respondJson(
          403,
          'registration_disabled',
          {
            error: 'registration_disabled',
            error_description: 'Public DCR is disabled; use CIMD or pre-registered clients.',
          },
          secHeaders,
        )
      }

      // 3. Method allowlist
      if (allowedMethods && !allowedMethods.has(method)) {
        return respondJson(
          403,
          'method_not_allowed',
          {
            error: 'method_not_allowed',
            message: `HTTP method '${method}' is not permitted by edge guard policy.`,
          },
          secHeaders,
        )
      }

      // 4. Direct RFC 9728 Protected Resource Metadata
      if (policy.protectedResourceMetadata && prmPaths.has(normalizedPath) && method === 'GET') {
        return respondJson(200, 'prm_metadata', policy.protectedResourceMetadata, secHeaders)
      }

      // 5. Optional strict URL allowlist
      const isMcpPath = normalizedPath === mcpPrefix || normalizedPath.startsWith(`${mcpPrefix}/`)
      if (policy.allowedExactPaths || policy.allowedPathPrefixes) {
        const exactOk = (policy.allowedExactPaths ?? []).includes(normalizedPath)
        const prefixOk = (policy.allowedPathPrefixes ?? []).some(
          (p) => normalizedPath === p || normalizedPath.startsWith(p),
        )
        if (!exactOk && !prefixOk && !isMcpPath) {
          return respondJson(
            403,
            'path_not_allowed',
            {
              error: 'path_not_allowed',
              message: 'Request path is outside configured edge URL allowlist.',
            },
            secHeaders,
          )
        }
      }

      // 6. MCP Origin DNS-rebinding defense
      if (isMcpPath && allowedOriginSet) {
        const origin = request.headers.get('origin')
        if (origin && !allowedOriginSet.has(origin)) {
          return respondJson(
            403,
            'invalid_origin',
            {
              error: 'invalid_origin',
              message: `Origin '${origin}' is not permitted for MCP requests.`,
            },
            secHeaders,
          )
        }
      }

      // 7. Optional edge Bearer presence check (RFC 9728 challenge)
      if (policy.requireBearerPrefixes && policy.requireBearerPrefixes.length > 0) {
        const needsBearer = policy.requireBearerPrefixes.some(
          (p) => normalizedPath === p || normalizedPath.startsWith(p),
        )
        if (needsBearer) {
          const authHeader = (request.headers.get('authorization') ?? '').trim()
          const match = /^Bearer\s+(.+)$/i.exec(authHeader)
          if (!match || match[1]!.trim().length === 0) {
            return respondJson(
              401,
              'unauthorized',
              { error: 'unauthorized', message: 'Missing Bearer token.' },
              secHeaders,
              { 'www-authenticate': `Bearer resource_metadata="${prmUrl}"` },
            )
          }
        }
      }

      return {
        action: 'forward',
        normalizedPath,
        securityHeaders: secHeaders,
      }
    },
  }
}

export interface CreateEdgeGuardAspectOptions<
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly policy: EdgeGuardPolicy
  readonly pointcut?: AopPointcut<Request, TMeta> | undefined
}

/**
 * Pure Web-Standard Edge Security Guard AOP Aspect (`AOP_ORDER.EDGE_GUARD = 15`).
 * Short-circuits scanner probes, public DCR, disallowed methods/paths, bad MCP `Origin` headers,
 * and directly serves RFC 9728 PRM before AuthN or downstream routing runs.
 */
export function createEdgeGuardAspect<
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateEdgeGuardAspectOptions<TMeta>,
): AopAspect<Request, Response, TMeta> {
  const guard = createEdgeAuthzGuard(options.policy)

  return {
    id: options.id ?? 'edge:guard',
    description: 'Edge path normalization, scanner/DCR block, Origin check, and RFC 9728 PRM',
    order: options.order ?? AOP_ORDER.EDGE_GUARD,
    failOpen: false,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      const decision = guard.evaluateRequest(jp.input)
      if (decision.action === 'respond') {
        jp.attributes[AUTHZ_ATTR_PASS_LAYER] = 'edge_guard'
        jp.attributes[AUTHZ_ATTR_REBAC_CALLED] = false
        if (decision.status >= 400) {
          jp.attributes[AUTHZ_ATTR_DENY_REASON] = decision.code
        }
        return new Response(decision.body, {
          status: decision.status,
          headers: decision.headers,
        })
      }

      const res = await proceed()
      const headers = new Headers(res.headers)
      for (const [k, v] of Object.entries(decision.securityHeaders)) {
        if (!headers.has(k)) {
          headers.set(k, v)
        }
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      })
    },
  }
}
