/**
 * Pure Web-Standard MCP 2026-07-28 Authentication & Authorization Guard.
 *
 * Maps JSON-RPC 2.0 MCP methods (`initialize`, `tools/list`, `tools/call`,
 * `resources/list`, `resources/read`, `ping`) to fine-grained scopes and
 * per-principal `mcp.allowServers` / `allowTools` / `denyTools` / `allowResources` ACLs.
 *
 * ZERO `node:*` imports — usable in Node servers, Cloudflare Workers, and Edge gateways.
 */

import {
  type AuthCredential,
  type AuthEngine,
  type AuthMcpOperation,
  type AuthPrincipal,
  type AuthzDecision,
  type AuthzRequest,
  evaluatePrincipalAuthorization,
  extractAndStripJsonRpcCredential,
} from './core.js'

export interface AuthorizeMcpJsonRpcInput {
  readonly method: string
  readonly params?: unknown
  readonly serverId?: string | undefined
  readonly tenant?: string | undefined
  /** Credential extracted from HTTP headers or STDIO session env (fallback when params._meta omits auth). */
  readonly transportCredential?: AuthCredential | null | undefined
  /** Pre-authenticated principal (e.g. from HTTP gateway middleware) to avoid double verification. */
  readonly authenticatedPrincipal?: AuthPrincipal | undefined
}

export interface AuthorizeMcpJsonRpcResult {
  readonly decision: AuthzDecision
  readonly sanitizedParams: Record<string, unknown>
  readonly toolName?: string | undefined
  readonly resourceUri?: string | undefined
}

export function resolveMcpMethodAuthzSpec(input: {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly serverId?: string | undefined
  readonly tenant?: string | undefined
}): {
  readonly request: AuthzRequest
  readonly toolName?: string | undefined
  readonly resourceUri?: string | undefined
} {
  const method = input.method
  let operation: AuthMcpOperation = 'connect'
  let requiredScopes: string[] = ['mcp:connect']
  let toolName: string | undefined
  let resourceUri: string | undefined
  let resource: string | undefined

  switch (method) {
    case 'initialize':
    case 'notifications/initialized':
    case 'ping':
      operation = 'connect'
      requiredScopes = ['mcp:connect']
      break
    case 'tools/list':
      operation = 'tools-list'
      requiredScopes = ['mcp:tools:list']
      break
    case 'tools/call': {
      operation = 'tools-call'
      toolName = typeof input.params.name === 'string' ? input.params.name.trim() : undefined
      requiredScopes = toolName ? [`mcp:tools:call:${toolName}`] : ['mcp:tools:call']
      resource = toolName ? `mcp:tool:${toolName}` : 'mcp:tool'
      break
    }
    case 'resources/list':
      operation = 'resources-list'
      requiredScopes = ['mcp:resources:list']
      break
    case 'resources/read': {
      operation = 'resources-read'
      resourceUri = typeof input.params.uri === 'string' ? input.params.uri.trim() : undefined
      requiredScopes = ['mcp:resources:read']
      resource = resourceUri
      break
    }
    default:
      operation = 'connect'
      requiredScopes = [`mcp:method:${method}`]
      resource = method
      break
  }

  return {
    toolName,
    resourceUri,
    request: {
      surface: 'mcp',
      action: method,
      requiredScopes,
      ...(input.tenant ? { tenant: input.tenant } : {}),
      ...(resource ? { resource } : {}),
      mcp: {
        operation,
        ...(input.serverId ? { serverId: input.serverId } : {}),
        ...(toolName ? { toolName } : {}),
        ...(resourceUri ? { resourceUri } : {}),
      },
    },
  }
}

/**
 * Extracts and strips any JSON-RPC embedded credential (`params._meta.authorization` / `params._auth`),
 * resolves the effective credential (per-request overrides session/transport credential),
 * and evaluates full authentication + MCP authorization against the `AuthEngine`.
 */
export async function authorizeMcpJsonRpcRequest(
  engine: AuthEngine,
  input: AuthorizeMcpJsonRpcInput,
): Promise<AuthorizeMcpJsonRpcResult> {
  const { credential: rpcCredential, sanitizedParams } = extractAndStripJsonRpcCredential(
    input.params,
  )
  const spec = resolveMcpMethodAuthzSpec({
    method: input.method,
    params: sanitizedParams,
    serverId: input.serverId,
    tenant: input.tenant,
  })

  if (!rpcCredential && input.authenticatedPrincipal) {
    const decision = await engine.authorizePrincipal(input.authenticatedPrincipal, spec.request)
    return {
      decision,
      sanitizedParams,
      ...(spec.toolName ? { toolName: spec.toolName } : {}),
      ...(spec.resourceUri ? { resourceUri: spec.resourceUri } : {}),
    }
  }

  const effectiveCredential = rpcCredential ?? input.transportCredential ?? null
  const decision = await engine.authenticateAndAuthorize(effectiveCredential, spec.request)
  return {
    decision,
    sanitizedParams,
    ...(spec.toolName ? { toolName: spec.toolName } : {}),
    ...(spec.resourceUri ? { resourceUri: spec.resourceUri } : {}),
  }
}

/**
 * Filters a list of MCP tools to ONLY those that `principal` is authorized to call
 * (respecting `mcp.allowTools`, `mcp.denyTools`, `mcp.allowServers`, and `mcp:tools:call:<name>` scopes).
 */
export function filterAuthorizedMcpTools<T extends { readonly name: string }>(
  principal: AuthPrincipal,
  tools: readonly T[],
  options?: { readonly serverId?: string | undefined; readonly tenant?: string | undefined },
): readonly T[] {
  return tools.filter((tool) => {
    const res = evaluatePrincipalAuthorization(principal, {
      surface: 'mcp',
      action: 'tools/call',
      requiredScopes: [`mcp:tools:call:${tool.name}`],
      ...(options?.tenant ? { tenant: options.tenant } : {}),
      resource: `mcp:tool:${tool.name}`,
      mcp: {
        operation: 'tools-call',
        ...(options?.serverId ? { serverId: options.serverId } : {}),
        toolName: tool.name,
      },
    })
    return res.allowed
  })
}

/**
 * Filters a list of MCP resources to ONLY those that `principal` is authorized to read.
 */
export function filterAuthorizedMcpResources<T extends { readonly uri: string }>(
  principal: AuthPrincipal,
  resources: readonly T[],
  options?: { readonly serverId?: string | undefined; readonly tenant?: string | undefined },
): readonly T[] {
  return resources.filter((resItem) => {
    const res = evaluatePrincipalAuthorization(principal, {
      surface: 'mcp',
      action: 'resources/read',
      requiredScopes: ['mcp:resources:read'],
      ...(options?.tenant ? { tenant: options.tenant } : {}),
      resource: resItem.uri,
      mcp: {
        operation: 'resources-read',
        ...(options?.serverId ? { serverId: options.serverId } : {}),
        resourceUri: resItem.uri,
      },
    })
    return res.allowed
  })
}
