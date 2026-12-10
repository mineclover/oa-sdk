/**
 * @packageDocumentation
 * @doc [[InterfaceManagementOverview]]
 * @doc [[ProtocolTransportSpec]]
 *
 * Runtime Interface Catalog & Swappable Protocol Transport Registry.
 * Connects declarative Markdown `interface-spec` descriptors with `oa-sdk`
 * `ClientTransport` adapters, runtime hot-swapping, failover, and SLA tracking.
 */

import type { ClientTransport, ClientTransportRequest } from '../../../../packages/client/src/index.js'

export type InterfaceProtocolKind =
  | 'http-rest'
  | 'in-process-fetch'
  | 'mock-fetch'
  | 'hybrid'

export type InterfaceTransportPolicy =
  | 'swappable'
  | 'zero-socket-capable'
  | 'http-only'

/**
 * Governed runtime metadata matching one `yaml meta schema=interface-spec` section.
 */
export interface InterfaceDescriptor {
  readonly id: string
  readonly operationId?: string
  readonly name: string
  readonly protocol: InterfaceProtocolKind
  readonly transportPolicy: InterfaceTransportPolicy
  readonly slaMs: number
  readonly errorContract: string
  readonly scenarios: readonly string[]
}

export interface OpenApiParityReport {
  readonly aligned: boolean
  readonly matchedOperations: readonly string[]
  readonly missingInOpenApi: readonly string[]
  readonly undocumentedInSpec: readonly string[]
}

export interface TransportRegistration {
  readonly name: string
  readonly protocol: InterfaceProtocolKind
  readonly transport: ClientTransport
  readonly baseUrl: string
}

export interface OperationExecutionMetric {
  readonly interfaceId: string
  readonly operationId: string
  readonly transportName: string
  readonly protocol: InterfaceProtocolKind
  readonly durationMs: number
  readonly status: number
  readonly slaMs: number
  readonly slaBreached: boolean
  readonly failedOverFrom?: string
  readonly timestamp: string
}

export interface TransportHealthSummary {
  readonly activeTransport: string | null
  readonly registeredTransports: readonly string[]
  readonly fallbackOrder: readonly string[]
  readonly totalCalls: number
  readonly slaBreaches: number
  readonly failovers: number
  readonly byTransport: Record<
    string,
    { calls: number; errors: number; avgMs: number }
  >
}

export interface SwappableTransportOptions {
  readonly retriableStatuses?: readonly number[]
  readonly defaultSlaMs?: number
  readonly catalog?: InterfaceCatalogRegistry
  readonly onMetric?: (metric: OperationExecutionMetric) => void
}

function rewriteRequestUrlOrigin(rawUrl: string, targetBaseUrl: string): string {
  const incoming = new URL(rawUrl)
  const target = new URL(targetBaseUrl)
  const basePath = target.pathname.endsWith('/')
    ? target.pathname.slice(0, -1)
    : target.pathname
  const nextPath =
    basePath && basePath !== '/' && !incoming.pathname.startsWith(basePath)
      ? `${basePath}${incoming.pathname}`
      : incoming.pathname
  return `${target.origin}${nextPath}${incoming.search}${incoming.hash}`
}

/**
 * In-memory catalog of governed `IF-*` interface contracts and OpenAPI 3.2 parity verifier.
 *
 * @doc [[InterfaceManagementOverview]]
 * @doc [[AuthoringInterfaceSpec]]
 * @id IF-001
 * @transportPolicy swappable
 * @errorContract ApiEnvelope<400|404|422|500>
 * @designRationale Centralizes runtime lookup between OpenAPI operationId and governed IF-* spec IDs without coupling transports to generated code.
 * @implementsInterface TransportRegistration
 */
export class InterfaceCatalogRegistry {
  private readonly byId = new Map<string, InterfaceDescriptor>()
  private readonly byOperationId = new Map<string, InterfaceDescriptor>()

  constructor(initial: readonly InterfaceDescriptor[] = []) {
    for (const item of initial) {
      this.register(item)
    }
  }

  register(descriptor: InterfaceDescriptor): this {
    this.byId.set(descriptor.id, descriptor)
    if (descriptor.operationId) {
      this.byOperationId.set(descriptor.operationId, descriptor)
    }
    return this
  }

  getById(id: string): InterfaceDescriptor | undefined {
    return this.byId.get(id)
  }

  getByOperationId(operationId: string): InterfaceDescriptor | undefined {
    return this.byOperationId.get(operationId)
  }

  list(): readonly InterfaceDescriptor[] {
    return [...this.byId.values()]
  }

  /**
   * Verifies 1:1 operationId parity between compiled OpenAPI 3.2 paths and registered `IF-*` specs.
   */
  verifyAgainstOpenApiOperations(
    openApiOperationIds: readonly string[],
  ): OpenApiParityReport {
    const specOps = new Set(this.byOperationId.keys())
    const oasOps = new Set(openApiOperationIds)

    const matchedOperations = [...specOps]
      .filter((op) => oasOps.has(op))
      .sort()
    const missingInOpenApi = [...specOps].filter((op) => !oasOps.has(op)).sort()
    const undocumentedInSpec = [...oasOps]
      .filter((op) => !specOps.has(op))
      .sort()

    return {
      aligned:
        missingInOpenApi.length === 0 && undocumentedInSpec.length === 0,
      matchedOperations,
      missingInOpenApi,
      undocumentedInSpec,
    }
  }
}

/**
 * Protocol-swappable {@link ClientTransport} orchestrator supporting runtime hot-swap,
 * automatic 502/503/504 failover, and per-operation SLA latency recording.
 *
 * @doc [[ProtocolTransportSpec#IF-006]]
 * @doc [[ProtocolTransportSpec#IF-007]]
 * @doc [[ProtocolTransportSpec#IF-008]]
 * @id IF-007
 * @transportPolicy zero-socket-capable
 * @errorContract UpstreamStatus<502|503|504> -> FailoverNextHealthyTransport
 * @designRationale Allows one generated oa-sdk Client instance to switch across HTTP, 0-socket in-process GraphDB, and scenario mock transports at runtime.
 * @swapsTransport InterfaceCatalogRegistry
 */
export class ProtocolTransportRegistry {
  private readonly transports = new Map<string, TransportRegistration>()
  private activeName: string | null = null
  private fallbackOrder: string[] = []
  private readonly metrics: OperationExecutionMetric[] = []

  register(registration: TransportRegistration): this {
    this.transports.set(registration.name, registration)
    if (this.activeName === null) {
      this.activeName = registration.name
    }
    return this
  }

  use(name: string): this {
    if (!this.transports.has(name)) {
      throw new Error(
        `Cannot switch to unregistered transport "${name}". Registered: ${this.listNames().join(', ')}`,
      )
    }
    this.activeName = name
    return this
  }

  setFallbackOrder(names: readonly string[]): this {
    for (const name of names) {
      if (!this.transports.has(name)) {
        throw new Error(
          `Unknown fallback transport "${name}". Registered: ${this.listNames().join(', ')}`,
        )
      }
    }
    this.fallbackOrder = [...names]
    return this
  }

  getActiveName(): string | null {
    return this.activeName
  }

  getActive(): TransportRegistration {
    if (!this.activeName) {
      throw new Error('No active transport registered in ProtocolTransportRegistry')
    }
    const found = this.transports.get(this.activeName)
    if (!found) {
      throw new Error(`Active transport "${this.activeName}" no longer registered`)
    }
    return found
  }

  listNames(): readonly string[] {
    return [...this.transports.keys()]
  }

  getMetrics(): readonly OperationExecutionMetric[] {
    return [...this.metrics]
  }

  resetMetrics(): void {
    this.metrics.length = 0
  }

  getHealthSummary(): TransportHealthSummary {
    const byTransport: Record<
      string,
      { calls: number; errors: number; totalMs: number }
    > = {}
    let slaBreaches = 0
    let failovers = 0

    for (const metric of this.metrics) {
      if (metric.slaBreached) slaBreaches += 1
      if (metric.failedOverFrom) failovers += 1
      const bucket =
        byTransport[metric.transportName] ?? { calls: 0, errors: 0, totalMs: 0 }
      bucket.calls += 1
      if (metric.status >= 400 || metric.status === 0) {
        bucket.errors += 1
      }
      bucket.totalMs += metric.durationMs
      byTransport[metric.transportName] = bucket
    }

    const summarized: Record<
      string,
      { calls: number; errors: number; avgMs: number }
    > = {}
    for (const [name, stats] of Object.entries(byTransport)) {
      summarized[name] = {
        calls: stats.calls,
        errors: stats.errors,
        avgMs:
          stats.calls > 0
            ? Number((stats.totalMs / stats.calls).toFixed(2))
            : 0,
      }
    }

    return {
      activeTransport: this.activeName,
      registeredTransports: this.listNames(),
      fallbackOrder: [...this.fallbackOrder],
      totalCalls: this.metrics.length,
      slaBreaches,
      failovers,
      byTransport: summarized,
    }
  }

  /**
   * Returns a single {@link ClientTransport} proxy whose active backend can be
   * hot-swapped via `.use(name)` and automatically fails over on retriable statuses.
   *
   * @swapsTransport ProtocolTransportRegistry
   */
  createSwappableTransport(
    options: SwappableTransportOptions = {},
  ): ClientTransport {
    const retriable = new Set(options.retriableStatuses ?? [502, 503, 504])
    const defaultSlaMs = options.defaultSlaMs ?? 500
    const registry = this

    return {
      name: 'protocol-transport-registry-proxy',
      async send(request: ClientTransportRequest): Promise<Response> {
        const primary = registry.getActive()
        const candidateNames = [
          primary.name,
          ...registry.fallbackOrder.filter((name) => name !== primary.name),
        ]

        const opId = request.operationId ?? 'unknownOperation'
        const descriptor = options.catalog?.getByOperationId(opId)
        const slaMs = descriptor?.slaMs ?? defaultSlaMs
        const interfaceId = descriptor?.id ?? 'IF-000'

        let lastError: unknown
        let lastResponse: Response | undefined
        let failedOverFrom: string | undefined

        for (let idx = 0; idx < candidateNames.length; idx += 1) {
          const candidateName = candidateNames[idx]!
          const target = registry.transports.get(candidateName)
          if (!target) continue

          const rewrittenUrl = rewriteRequestUrlOrigin(
            request.url,
            target.baseUrl,
          )
          const startedAt = performance.now()
          try {
            const response = await target.transport.send({
              ...request,
              url: rewrittenUrl,
            })
            const durationMs = Number(
              (performance.now() - startedAt).toFixed(2),
            )
            const hasMoreFallbacks = idx < candidateNames.length - 1
            if (retriable.has(response.status) && hasMoreFallbacks) {
              failedOverFrom = failedOverFrom ?? candidateName
              lastResponse = response
              continue
            }

            const metric: OperationExecutionMetric = {
              interfaceId,
              operationId: opId,
              transportName: target.name,
              protocol: target.protocol,
              durationMs,
              status: response.status,
              slaMs,
              slaBreached: durationMs > slaMs,
              ...(failedOverFrom ? { failedOverFrom } : {}),
              timestamp: new Date().toISOString(),
            }
            registry.metrics.push(metric)
            options.onMetric?.(metric)
            return response
          } catch (err) {
            const durationMs = Number(
              (performance.now() - startedAt).toFixed(2),
            )
            lastError = err
            const hasMoreFallbacks = idx < candidateNames.length - 1
            if (hasMoreFallbacks) {
              failedOverFrom = failedOverFrom ?? candidateName
              continue
            }
            const metric: OperationExecutionMetric = {
              interfaceId,
              operationId: opId,
              transportName: target.name,
              protocol: target.protocol,
              durationMs,
              status: 0,
              slaMs,
              slaBreached: true,
              ...(failedOverFrom ? { failedOverFrom } : {}),
              timestamp: new Date().toISOString(),
            }
            registry.metrics.push(metric)
            options.onMetric?.(metric)
            throw err
          }
        }

        if (lastResponse) return lastResponse
        throw lastError instanceof Error
          ? lastError
          : new Error(`All transports failed for ${opId}`)
      },
    }
  }
}
