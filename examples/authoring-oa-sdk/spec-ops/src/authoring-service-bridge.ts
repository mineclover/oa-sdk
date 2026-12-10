/**
 * @packageDocumentation
 * @doc [[AuthoringInterfaceSpec]]
 * @doc [[SpecPipelineOpsRunbook]]
 * @doc [[MarkerAndSchemaReference]]
 *
 * Service bridge binding the generated `oa-sdk` `/api/author/*` typed client
 * with {@link ProtocolTransportRegistry}, {@link InterfaceCatalogRegistry}, and
 * `bun-graph-db/feedback` structured error normalization.
 */

import type { ClientConfig } from '../../../../packages/client/src/index.js'
import {
  KO_DEFAULT_FEEDBACK_CATALOG,
  normalizeErrorFeedback,
  type FeedbackFieldRule,
  type FeedbackReport,
} from '../../../../references/bun-graph-db/dist/feedback/index.js'
import {
  InterfaceCatalogRegistry,
  type InterfaceDescriptor,
  type OperationExecutionMetric,
  ProtocolTransportRegistry,
  type TransportHealthSummary,
} from './interface-registry.js'

export interface GeneratedAuthoringClientLike {
  getAuthoringCatalog(query?: { table?: string }): Promise<{
    success: boolean
    data: {
      tables: Array<{
        id: string
        identifier: string
        description?: string
        columns: Array<{
          identifier: string
          name: string
          isRequired: boolean
          referenceOptions?: Array<{ id: string; label: string }>
        }>
      }>
      items: Array<{ id: string; code: string; title: string }>
    }
  }>
  getAuthoringItem(params: { id: string }): Promise<{
    success: boolean
    data: {
      item: {
        id: string
        tableIdentifier: string
        code: string
        title: string
        attributes: Record<string, unknown>
      }
    }
  }>
  saveAuthoringItem(body: {
    id?: string
    tableIdentifier: string
    code?: string
    title: string
    summary?: string
    markdownBody: string
    attributes?: Record<string, unknown>
    writeMarkdown?: boolean
  }): Promise<{
    success: boolean
    data: {
      item: {
        id: string
        tableIdentifier: string
        code: string
        title: string
        attributes: Record<string, unknown>
      }
      autoAllocated: boolean
    }
  }>
  allocateAuthoringKey(body: {
    tableIdentifier: string
    attributes?: Record<string, unknown>
  }): Promise<{
    success: boolean
    data: { key: string; ruleCode: string }
  }>
  verifyAuthoringKey(body: { tableIdentifier: string; key: string }): Promise<{
    success: boolean
    data: {
      valid: boolean
      key: string
      ruleCode: string
      issues: Array<{ code: string; severity: string; message: string }>
    }
  }>
}

/**
 * Canonical interface descriptors mirroring `docs/specs/authoring-interface-spec.md`
 * and `docs/specs/protocol-transport-spec.md`.
 */
export const AUTHORING_INTERFACE_DESCRIPTORS: readonly InterfaceDescriptor[] = [
  {
    id: 'IF-001',
    operationId: 'getAuthoringCatalog',
    name: '작성 카탈로그 조회',
    protocol: 'hybrid',
    transportPolicy: 'swappable',
    slaMs: 300,
    errorContract: 'ApiEnvelope<500>',
    scenarios: ['happy-path', 'fault-503-failover'],
  },
  {
    id: 'IF-002',
    operationId: 'getAuthoringItem',
    name: '작성 항목 단건 조회',
    protocol: 'hybrid',
    transportPolicy: 'swappable',
    slaMs: 250,
    errorContract: 'ApiEnvelope<404|500>',
    scenarios: ['happy-path'],
  },
  {
    id: 'IF-003',
    operationId: 'saveAuthoringItem',
    name: '작성 항목 저장 및 자동 채번',
    protocol: 'hybrid',
    transportPolicy: 'swappable',
    slaMs: 500,
    errorContract: 'ValidationErrorEnvelope<422>',
    scenarios: ['happy-path', 'validation-422-recovery', 'fault-503-failover'],
  },
  {
    id: 'IF-004',
    operationId: 'allocateAuthoringKey',
    name: '규칙 기반 키 사전 채번',
    protocol: 'hybrid',
    transportPolicy: 'zero-socket-capable',
    slaMs: 200,
    errorContract: 'ApiEnvelope<400|404>',
    scenarios: ['happy-path'],
  },
  {
    id: 'IF-005',
    operationId: 'verifyAuthoringKey',
    name: '키 규칙 무결성 검증',
    protocol: 'hybrid',
    transportPolicy: 'zero-socket-capable',
    slaMs: 150,
    errorContract: 'KeyVerificationResult<200>',
    scenarios: ['happy-path'],
  },
  {
    id: 'IF-006',
    name: 'Fetch HTTP 프로토콜 어댑터',
    protocol: 'http-rest',
    transportPolicy: 'http-only',
    slaMs: 1000,
    errorContract: 'HttpTransportError<502|503|504>',
    scenarios: ['happy-path'],
  },
  {
    id: 'IF-007',
    name: 'In-Process 0-Socket 프로토콜 어댑터',
    protocol: 'in-process-fetch',
    transportPolicy: 'zero-socket-capable',
    slaMs: 100,
    errorContract: 'InProcessRequestDispatchError',
    scenarios: ['happy-path', 'fault-503-failover'],
  },
  {
    id: 'IF-008',
    name: 'In-Memory Mock & Scenario Matrix 어댑터',
    protocol: 'mock-fetch',
    transportPolicy: 'swappable',
    slaMs: 50,
    errorContract: 'ScenarioScriptedResponse<422|503>',
    scenarios: ['happy-path', 'validation-422-recovery', 'fault-503-failover'],
  },
]

const DEFAULT_AUTHORING_FIELD_RULES: readonly FeedbackFieldRule[] = [
  {
    field: 'title',
    label: '제목',
    kind: 'text',
    required: true,
  },
  {
    field: 'attributes.kind',
    attribute: 'kind',
    label: '메모 성격',
    kind: 'select',
    required: true,
  },
  {
    field: 'attributes.topic_id',
    attribute: 'topic_id',
    label: '연결된 주제',
    kind: 'reference',
    required: true,
  },
  {
    field: 'attributes.tags',
    attribute: 'tags',
    label: '태그',
    kind: 'text',
    required: true,
  },
]

export type SafeAuthoringResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false
      readonly status: number
      readonly feedback: FeedbackReport
      readonly rawError: unknown
    }

export interface CreateAuthoringInterfaceBridgeOptions<
  TClient extends GeneratedAuthoringClientLike = GeneratedAuthoringClientLike,
> {
  readonly createClient: (config: ClientConfig) => TClient
  readonly transportRegistry: ProtocolTransportRegistry
  readonly catalogRegistry?: InterfaceCatalogRegistry
  readonly fieldRules?: readonly FeedbackFieldRule[]
  readonly baseUrl?: string
}

function toFeedbackErrorPayload(error: unknown): {
  status: number
  payload: unknown
} {
  if (error !== null && typeof error === 'object') {
    const rec = error as {
      status?: unknown
      body?: unknown
      message?: unknown
    }
    const status = typeof rec.status === 'number' ? rec.status : 500
    if (rec.body !== undefined && rec.body !== null && typeof rec.body === 'object') {
      return {
        status,
        payload: {
          ...(rec.body as Record<string, unknown>),
          statusCode: status,
        },
      }
    }
    return { status, payload: error }
  }
  return { status: 500, payload: error }
}

/**
 * Operational facade over an `oa-sdk` generated client + hot-swappable
 * {@link ProtocolTransportRegistry} + `bun-graph-db/feedback` error normalizer.
 *
 * @doc [[AuthoringInterfaceSpec#IF-001]]
 * @doc [[AuthoringInterfaceSpec#IF-002]]
 * @doc [[AuthoringInterfaceSpec#IF-003]]
 * @doc [[AuthoringInterfaceSpec#IF-004]]
 * @doc [[AuthoringInterfaceSpec#IF-005]]
 * @id IF-003
 * @transportPolicy swappable
 * @errorContract ValidationErrorEnvelope<422> -> FeedbackReport
 * @designRationale Wraps one generated oa-sdk client instance so transport swaps preserve typed calls while normalizing HTTP 422 errors into localized FeedbackReport objects.
 * @implementsInterface InterfaceCatalogRegistry
 */
export class AuthoringInterfaceBridge<
  TClient extends GeneratedAuthoringClientLike = GeneratedAuthoringClientLike,
> {
  readonly catalogRegistry: InterfaceCatalogRegistry
  readonly transportRegistry: ProtocolTransportRegistry
  readonly client: TClient
  private readonly fieldRules: readonly FeedbackFieldRule[]

  constructor(options: CreateAuthoringInterfaceBridgeOptions<TClient>) {
    this.transportRegistry = options.transportRegistry
    this.catalogRegistry =
      options.catalogRegistry ??
      new InterfaceCatalogRegistry(AUTHORING_INTERFACE_DESCRIPTORS)
    this.fieldRules = options.fieldRules ?? DEFAULT_AUTHORING_FIELD_RULES

    const swappableTransport = this.transportRegistry.createSwappableTransport({
      catalog: this.catalogRegistry,
    })

    this.client = options.createClient({
      baseUrl: options.baseUrl ?? 'http://swappable.spec-ops.local',
      transport: swappableTransport,
    })
  }

  /** @swapsTransport ProtocolTransportRegistry */
  swapTransport(name: string): this {
    this.transportRegistry.use(name)
    return this
  }

  getActiveTransportName(): string | null {
    return this.transportRegistry.getActiveName()
  }

  getHealthSummary(): TransportHealthSummary {
    return this.transportRegistry.getHealthSummary()
  }

  getMetrics(): readonly OperationExecutionMetric[] {
    return this.transportRegistry.getMetrics()
  }

  /** @implementsInterface GeneratedAuthoringClientLike */
  async getCatalog(query?: { table?: string }) {
    return this.executeSafe(() => this.client.getAuthoringCatalog(query))
  }

  /** @implementsInterface GeneratedAuthoringClientLike */
  async getItem(id: string) {
    return this.executeSafe(() => this.client.getAuthoringItem({ id }))
  }

  /** @implementsInterface GeneratedAuthoringClientLike */
  async saveItem(body: Parameters<TClient['saveAuthoringItem']>[0]) {
    return this.executeSafe(() => this.client.saveAuthoringItem(body))
  }

  /** @implementsInterface GeneratedAuthoringClientLike */
  async allocateKey(body: Parameters<TClient['allocateAuthoringKey']>[0]) {
    return this.executeSafe(() => this.client.allocateAuthoringKey(body))
  }

  /** @implementsInterface GeneratedAuthoringClientLike */
  async verifyKey(body: Parameters<TClient['verifyAuthoringKey']>[0]) {
    return this.executeSafe(() => this.client.verifyAuthoringKey(body))
  }

  private async executeSafe<T>(
    run: () => Promise<T>,
  ): Promise<SafeAuthoringResult<T>> {
    try {
      const data = await run()
      return { ok: true, data }
    } catch (error) {
      const { status, payload } = toFeedbackErrorPayload(error)
      const feedback = normalizeErrorFeedback(payload, {
        fields: this.fieldRules,
        catalog: KO_DEFAULT_FEEDBACK_CATALOG,
        mode: 'form',
      })
      return {
        ok: false,
        status,
        feedback,
        rawError: error,
      }
    }
  }
}

/**
 * Operational factory creating {@link AuthoringInterfaceBridge} for typed API calls,
 * protocol hot-swapping, failover, and error normalization.
 *
 * @doc [[SpecPipelineOpsRunbook]]
 */
export function createAuthoringInterfaceBridge<
  TClient extends GeneratedAuthoringClientLike = GeneratedAuthoringClientLike,
>(
  options: CreateAuthoringInterfaceBridgeOptions<TClient>,
): AuthoringInterfaceBridge<TClient> {
  return new AuthoringInterfaceBridge(options)
}
