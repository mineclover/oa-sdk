/**
 * T-07: Mastra Built-In MCP 2026-07-28 Gateway (`MCPServerBase`, Streamable HTTP + STDIO)
 * and Reusable `agentId <-> Session / Workflow` Binding Contracts (for T-08 ACP v2 Adapter & T-09).
 *
 * Dynamically discovers exposed professional agents (`AGENT-*`) and featured workflows (`WF-*`)
 * from `md-meta` `service-exposure` (`EXP-*`, `mcpEnabled: true`) records loaded by T-06
 * (`src/agent-catalog-loader.ts`), without hardcoding agent/workflow IDs or schemas.
 *
 * Transports (MCP 2026-07-28):
 *   - Streamable HTTP (`startHTTP` + `startMastraMcpHttpServer({ port: 0 })`)
 *   - STDIO (`startStdio` + `createMastraMcpStdioTransport`)
 *   - Deprecated standalone SSE (`startSSE` / `startHonoSSE`) is NEVER implemented and stays rejected.
 *
 * Guardrails:
 *   - Zero LangChain imports; no legacy domain routing bypass imports.
 *   - Never writes live session state or RPC entities back into `md-meta` Markdown files.
 *   - Enforces `completed && validationPassed && (foregroundState === undefined || foregroundState === 'idle')`.
 */

import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { ToolsInput } from '@mastra/core/agent'
import type { MastraModelConfig } from '@mastra/core/llm'
import {
  MCPServerBase,
  type MCPServerConfig,
  type MCPServerHTTPOptions,
  type MCPToolExecutionResultV2,
  type ServerDetailInfo,
  type ServerInfo,
} from '@mastra/core/mcp'
import type { RequestContext } from '@mastra/core/request-context'
import type { InternalCoreTool, MCPToolType } from '@mastra/core/tools'
import { jsonSchema, type JSONSchema7 } from 'ai'
import {
  createMastraLocalDelegationBridge,
  loadAgentCatalog,
  validateJsonSchema,
  type AgentModelTier,
  type AgentRuntimeKind,
  type ApprovalPolicy,
  type CatalogAgentProfileRecord,
  type CatalogAgentRuntime,
  type CatalogServiceExposureRecord,
  type CatalogWorkflowContractRecord,
  type JsonSchemaObject,
  type LoadAgentCatalogOptions,
  type LoadedAgentCatalog,
  type MastraLocalAgentExecutor,
  type MastraLocalDelegationBridge,
  type McpTransportKind,
  type ResolvedJsonSchemaRef,
  type WorkflowExecutionKind,
} from './agent-catalog-loader.js'
import {
  authorizeMcpJsonRpcRequest,
  DEFAULT_AUTH_ENV_VAR,
  extractCredentialFromEnv,
  extractCredentialFromHeaders,
  filterAuthorizedMcpResources,
  filterAuthorizedMcpTools,
  type AuthCredential,
  type AuthEngine,
  type AuthPrincipal,
} from './auth.js'
import {
  executeAgentDelegationTransport,
  type AgentDelegateProtocol,
  type AgentDelegationBridge,
  type AgentDelegationResult,
  type AgentSessionMode,
  type AgentWorkspacePolicy,
  type CorrelationEnvelope,
} from './transport-executors.js'

export const MCP_PROTOCOL_VERSION = '2026-07-28' as const

// ============================================================================
// Explicit `agentId <-> Session / Workflow` Binding Contracts (Reused by T-08 ACP v2 Adapter)
// ============================================================================

export interface AgentWorkflowBinding {
  readonly workflowId: string
  readonly name: string
  readonly status: CatalogWorkflowContractRecord['status']
  readonly executionKind: WorkflowExecutionKind
  readonly blueprintPath: string
  readonly resolvedBlueprintPath: string
  readonly approvalPolicy: ApprovalPolicy
  readonly featuredMcpTool?: string
  readonly validationGates: readonly string[]
  readonly procedureSummary: string
  readonly inputSchemaRef?: ResolvedJsonSchemaRef
  readonly outputSchemaRef?: ResolvedJsonSchemaRef
}

export interface AgentAcpSessionBindingSpec {
  readonly enabled: boolean
  readonly protocolVersion: string
  readonly capabilities: readonly string[]
  readonly sessionMode: AgentSessionMode
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly permissionBridgeMode: ApprovalPolicy
  readonly sessionKeyStrategy: 'by-agent-id'
  readonly defaultResourceId: string
}

export interface AgentMcpExposureSpec {
  readonly enabled: boolean
  readonly transport: McpTransportKind
  readonly protocolVersion: typeof MCP_PROTOCOL_VERSION
  readonly exposedTools: readonly string[]
}

/**
 * Canonical cross-plane binding connecting a `service-exposure` (`EXP-*`) declaration
 * to its target `agent-profile` (`AGENT-*`), `workflow-contract` (`WF-*`),
 * MCP discovery/invocation surface, and ACP v2 persistent session contract.
 *
 * Designed to be imported directly by T-08 (ACP v2 Server Adapter) and T-09 (`@mastra/acp` bridge).
 */
export interface AgentSessionWorkflowBindingContract {
  readonly exposureId: string
  readonly exposureName: string
  readonly status: CatalogServiceExposureRecord['status']
  readonly agentId: string
  readonly agentName: string
  readonly role: string
  readonly runtimeKind: AgentRuntimeKind
  readonly sessionMode: AgentSessionMode
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly modelTier: AgentModelTier
  readonly permissionBridgeMode: ApprovalPolicy
  readonly skills: readonly string[]
  readonly tools: readonly string[]
  readonly mcpServers: readonly string[]
  readonly inputSchemaRef: ResolvedJsonSchemaRef
  readonly outputSchemaRef: ResolvedJsonSchemaRef
  readonly validationGates: readonly string[]
  readonly acp: AgentAcpSessionBindingSpec
  readonly mcp: AgentMcpExposureSpec
  readonly workflows: readonly AgentWorkflowBinding[]
  readonly exposureNotes: string
}

export interface ResolvedAgentSessionTarget {
  readonly binding: AgentSessionWorkflowBindingContract
  readonly agentId: string
  readonly resourceId: string
  readonly sessionId: string
  readonly threadId?: string
  readonly workflow?: AgentWorkflowBinding
  readonly sessionMode: AgentSessionMode
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly permissionBridgeMode: ApprovalPolicy
  readonly validationGates: readonly string[]
  readonly inputSchemaRef: ResolvedJsonSchemaRef
  readonly outputSchemaRef: ResolvedJsonSchemaRef
}

export interface AgentBindingRegistry {
  readonly catalog: LoadedAgentCatalog
  readonly bindings: readonly AgentSessionWorkflowBindingContract[]
  listBindings(filter?: {
    readonly mcpEnabledOnly?: boolean
    readonly acpEnabledOnly?: boolean
    readonly includeDeprecated?: boolean
  }): readonly AgentSessionWorkflowBindingContract[]
  getBindingByAgentId(agentId: string): AgentSessionWorkflowBindingContract | undefined
  getBindingByExposureId(exposureId: string): AgentSessionWorkflowBindingContract | undefined
  getWorkflowBindingById(
    workflowId: string,
  ): {
    readonly binding: AgentSessionWorkflowBindingContract
    readonly workflow: AgentWorkflowBinding
  } | undefined
  getWorkflowBindingByMcpTool(
    toolName: string,
  ): {
    readonly binding: AgentSessionWorkflowBindingContract
    readonly workflow: AgentWorkflowBinding
  } | undefined
  /**
   * Resolves a concrete `agentId <-> Session / Workflow` runtime target without mutating `md-meta`.
   * Intended for both MCP (`call_agent` / featured workflows) and T-08 ACP v2 `session/new` / `session/resume`.
   */
  resolveSessionTarget(params: {
    readonly agentId: string
    readonly sessionId?: string
    readonly threadId?: string
    readonly workflowId?: string
  }): ResolvedAgentSessionTarget
}

/**
 * Builds the `AgentBindingRegistry` from a loaded `agent-catalog` (`LoadedAgentCatalog`).
 */
export function createAgentBindingRegistry(catalog: LoadedAgentCatalog): AgentBindingRegistry {
  const bindings: AgentSessionWorkflowBindingContract[] = []

  for (const exp of catalog.exposures) {
    const agent = catalog.agentsById.get(exp.targetAgent)
    if (!agent) {
      throw new Error(`ServiceExposure '${exp.id}' targets unknown agent '${exp.targetAgent}'`)
    }

    const workflows: AgentWorkflowBinding[] = exp.targetWorkflows.map((wfId) => {
      const wf = catalog.workflowsById.get(wfId)
      if (!wf) {
        throw new Error(`ServiceExposure '${exp.id}' targets unknown workflow '${wfId}'`)
      }
      return {
        workflowId: wf.id,
        name: wf.name,
        status: wf.status,
        executionKind: wf.executionKind,
        blueprintPath: wf.blueprintPath,
        resolvedBlueprintPath: wf.resolvedBlueprintPath,
        approvalPolicy: wf.approvalPolicy,
        ...(wf.featuredMcpTool ? { featuredMcpTool: wf.featuredMcpTool } : {}),
        validationGates: wf.validationGates,
        procedureSummary: wf.procedureSummary,
        inputSchemaRef: wf.inputSchemaRef ?? agent.inputSchemaRef,
        outputSchemaRef: wf.outputSchemaRef ?? agent.outputSchemaRef,
      }
    })

    bindings.push({
      exposureId: exp.id,
      exposureName: exp.name,
      status: exp.status,
      agentId: agent.id,
      agentName: agent.name,
      role: agent.role,
      runtimeKind: agent.runtimeKind,
      sessionMode: agent.sessionMode,
      workspacePolicy: agent.workspacePolicy,
      modelTier: agent.modelTier,
      permissionBridgeMode: exp.permissionBridgeMode,
      skills: agent.skills,
      tools: agent.tools,
      mcpServers: agent.mcpServers,
      inputSchemaRef: agent.inputSchemaRef,
      outputSchemaRef: agent.outputSchemaRef,
      validationGates: agent.validationGates,
      acp: {
        enabled: exp.acpEnabled,
        protocolVersion: exp.acpProtocolVersion,
        capabilities: exp.acpCapabilities,
        sessionMode: agent.sessionMode,
        workspacePolicy: agent.workspacePolicy,
        permissionBridgeMode: exp.permissionBridgeMode,
        sessionKeyStrategy: 'by-agent-id',
        defaultResourceId: agent.id,
      },
      mcp: {
        enabled: exp.mcpEnabled,
        transport: exp.mcpTransport,
        protocolVersion: MCP_PROTOCOL_VERSION,
        exposedTools: exp.mcpExposedTools,
      },
      workflows,
      exposureNotes: exp.exposureNotes,
    })
  }

  const byAgentId = new Map<string, AgentSessionWorkflowBindingContract>(
    bindings.map((b) => [b.agentId, b]),
  )
  const byExposureId = new Map<string, AgentSessionWorkflowBindingContract>(
    bindings.map((b) => [b.exposureId, b]),
  )

  return {
    catalog,
    bindings,
    listBindings(filter = {}) {
      return bindings.filter((b) => {
        if (!filter.includeDeprecated && b.status === 'deprecated') return false
        if (filter.mcpEnabledOnly && !b.mcp.enabled) return false
        if (filter.acpEnabledOnly && !b.acp.enabled) return false
        return true
      })
    },
    getBindingByAgentId(agentId) {
      return byAgentId.get(agentId)
    },
    getBindingByExposureId(exposureId) {
      return byExposureId.get(exposureId)
    },
    getWorkflowBindingById(workflowId) {
      for (const binding of bindings) {
        const wf = binding.workflows.find((w) => w.workflowId === workflowId)
        if (wf) return { binding, workflow: wf }
      }
      return undefined
    },
    getWorkflowBindingByMcpTool(toolName) {
      for (const binding of bindings) {
        if (!binding.mcp.enabled || binding.status === 'deprecated') continue
        const wf = binding.workflows.find((w) => w.featuredMcpTool === toolName)
        if (wf) return { binding, workflow: wf }
      }
      return undefined
    },
    resolveSessionTarget(params) {
      const binding = byAgentId.get(params.agentId)
      if (!binding) {
        throw new Error(
          `No service-exposure binding found for agentId '${params.agentId}'. Available: [${bindings.map((b) => b.agentId).join(', ')}]`,
        )
      }
      const workflow = params.workflowId
        ? binding.workflows.find((w) => w.workflowId === params.workflowId)
        : binding.workflows.length === 1
          ? binding.workflows[0]
          : undefined
      if (params.workflowId && !workflow) {
        throw new Error(
          `Workflow '${params.workflowId}' is not bound to agent '${params.agentId}' under exposure '${binding.exposureId}'.`,
        )
      }
      const sessionId =
        params.sessionId ??
        `${binding.agentId}:${binding.sessionMode === 'persistent' ? 'session' : 'ephemeral'}:${randomUUID().slice(0, 8)}`
      return {
        binding,
        agentId: binding.agentId,
        resourceId: binding.acp.defaultResourceId,
        sessionId,
        ...(params.threadId ? { threadId: params.threadId } : {}),
        ...(workflow ? { workflow } : {}),
        sessionMode: binding.sessionMode,
        workspacePolicy: binding.workspacePolicy,
        permissionBridgeMode: binding.permissionBridgeMode,
        validationGates: workflow?.validationGates ?? binding.validationGates,
        inputSchemaRef: workflow?.inputSchemaRef ?? binding.inputSchemaRef,
        outputSchemaRef: workflow?.outputSchemaRef ?? binding.outputSchemaRef,
      }
    },
  }
}

// ============================================================================
// MCP Tool Validation Error & Internal Tool Descriptor
// ============================================================================

export class McpToolValidationError extends Error {
  readonly jsonRpcCode = -32602
  readonly code = 'SCHEMA_VALIDATION_FAILED'
  readonly toolName: string
  readonly diagnostics: readonly string[]

  constructor(toolName: string, diagnostics: readonly string[], message?: string) {
    super(message ?? `Invalid arguments for MCP tool '${toolName}': ${diagnostics.join('; ')}`)
    this.name = 'McpToolValidationError'
    this.toolName = toolName
    this.diagnostics = diagnostics
  }
}

export class McpToolNotFoundError extends Error {
  readonly jsonRpcCode = -32602
  readonly code = 'TOOL_NOT_FOUND'
  readonly toolName: string

  constructor(toolName: string) {
    super(`Unknown MCP tool '${toolName}'`)
    this.name = 'McpToolNotFoundError'
    this.toolName = toolName
  }
}

interface GatewayToolDefinition {
  readonly name: string
  readonly description: string
  readonly toolType?: MCPToolType
  readonly inputSchema: JsonSchemaObject
  readonly outputSchema?: JsonSchemaObject
  readonly _meta?: Record<string, unknown>
  readonly execute: (args: Record<string, unknown>) => Promise<unknown>
}

// ============================================================================
// JSON-RPC 2.0 Types (MCP 2026-07-28)
// ============================================================================

interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

interface JsonRpcSuccessResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result: unknown
}

interface JsonRpcErrorResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly error: {
    readonly code: number
    readonly message: string
    readonly data?: unknown
  }
}

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse

// ============================================================================
// Mastra MCP 2026-07-28 Gateway Server (Extends `@mastra/core/mcp` `MCPServerBase`)
// ============================================================================

export interface CreateMastraMcpGatewayOptions {
  readonly catalog: LoadedAgentCatalog
  readonly registry?: AgentBindingRegistry
  readonly delegationBridge?: AgentDelegationBridge
  readonly runtimes?: ReadonlyMap<string, CatalogAgentRuntime>
  /** Used when constructing the default `createMastraLocalDelegationBridge`. */
  readonly model?: MastraModelConfig
  readonly modelByAgentId?: Readonly<Record<string, MastraModelConfig>>
  readonly executor?: MastraLocalAgentExecutor
  readonly workspaceBasePath?: string
  /** Optional custom protocol used when delegating via `delegationBridge` (defaults to `'mastra-local'`). */
  readonly delegationProtocol?: AgentDelegateProtocol
  readonly serverId?: string
  readonly serverName?: string
  readonly serverVersion?: string
  readonly description?: string
  /** Optional universal `AuthEngine` enforcing MCP 2026-07-28 auth, per-tool scopes, and `tools/list` filtering. */
  readonly auth?: AuthEngine
  /** Optional API-Key HTTP header name (default `'x-api-key'`). */
  readonly apiKeyHeader?: string
}

export interface MastraMcpStdioOptions {
  readonly input?: Readable
  readonly output?: Writable
  /** Optional STDIO session credential (defaults to `process.env.OA_AUTH_TOKEN` when `gateway.auth` is enabled). */
  readonly sessionCredential?: AuthCredential | string
}

const LIST_AGENTS_INPUT_SCHEMA: JsonSchemaObject = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['draft', 'review', 'active', 'deprecated'] },
    runtimeKind: { type: 'string', enum: ['mastra-local', 'acp-v2-external', 'hybrid'] },
    acpEnabled: { type: 'boolean' },
  },
  additionalProperties: false,
}

const GET_AGENT_INPUT_SCHEMA: JsonSchemaObject = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['agentId'],
  properties: {
    agentId: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
}

const CALL_AGENT_INPUT_SCHEMA: JsonSchemaObject = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['agentId', 'input'],
  properties: {
    agentId: { type: 'string', minLength: 1 },
    input: { type: 'object' },
    workflowId: { type: 'string', minLength: 1 },
    sessionId: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
}

function summarizeAgentBinding(
  binding: AgentSessionWorkflowBindingContract,
  profile: CatalogAgentProfileRecord,
) {
  return {
    agentId: binding.agentId,
    name: binding.agentName,
    role: binding.role,
    status: profile.status,
    runtimeKind: binding.runtimeKind,
    sessionMode: binding.sessionMode,
    workspacePolicy: binding.workspacePolicy,
    modelTier: binding.modelTier,
    exposureId: binding.exposureId,
    skills: binding.skills,
    workflows: binding.workflows.map((w) => ({
      workflowId: w.workflowId,
      name: w.name,
      executionKind: w.executionKind,
      approvalPolicy: w.approvalPolicy,
      ...(w.featuredMcpTool ? { featuredMcpTool: w.featuredMcpTool } : {}),
      validationGates: w.validationGates,
    })),
    inputSchemaId: binding.inputSchemaRef.schemaId ?? binding.inputSchemaRef.declaredPath,
    outputSchemaId: binding.outputSchemaRef.schemaId ?? binding.outputSchemaRef.declaredPath,
    validationGates: binding.validationGates,
    acp: binding.acp,
    mcp: binding.mcp,
  }
}

function toInternalCoreTool(def: GatewayToolDefinition): InternalCoreTool {
  const inputWrapper = jsonSchema(def.inputSchema as unknown as JSONSchema7)
  const outputWrapper = def.outputSchema
    ? jsonSchema(def.outputSchema as unknown as JSONSchema7)
    : undefined
  return {
    title: def.name,
    description: def.description,
    parameters: inputWrapper as unknown as InternalCoreTool['parameters'],
    ...(outputWrapper
      ? { outputSchema: outputWrapper as unknown as InternalCoreTool['outputSchema'] }
      : {}),
    execute: async (params: unknown) => {
      const argsObj =
        params !== null && typeof params === 'object' && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {}
      return await def.execute(argsObj)
    },
    mcp: {
      annotations: {
        title: def.name,
        readOnlyHint: def.name === 'list_agents' || def.name === 'get_agent',
      },
      ...(def._meta ? { _meta: def._meta } : {}),
    },
  }
}

const MAX_MCP_HTTP_BODY_BYTES = 4 * 1024 * 1024

class McpPayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`MCP HTTP request body exceeds ${limitBytes} bytes limit`)
    this.name = 'McpPayloadTooLargeError'
  }
}

function formatMcpUrlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

function readHttpRequestBody(
  req: IncomingMessage,
  maxBytes = MAX_MCP_HTTP_BODY_BYTES,
): Promise<string> {
  return new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let rejected = false
    req.on('data', (chunk: Buffer | string) => {
      if (rejected) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      total += buf.byteLength
      if (total > maxBytes) {
        rejected = true
        rejectBody(new McpPayloadTooLargeError(maxBytes))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (!rejected) resolveBody(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (!rejected) {
        rejected = true
        rejectBody(err)
      }
    })
  })
}

/**
 * Concrete Mastra MCP `2026-07-28` (`mcpVersion = 2`) Server extending `@mastra/core/mcp` `MCPServerBase`.
 * Supports Streamable HTTP (`startHTTP`) and STDIO (`startStdio`); deprecated SSE remains rejected.
 */
export class MastraAgentCatalogMcpServer extends MCPServerBase<string> {
  override readonly mcpVersion = 2 as const
  readonly protocolVersion = MCP_PROTOCOL_VERSION
  readonly catalog: LoadedAgentCatalog
  readonly registry: AgentBindingRegistry
  readonly delegationBridge: AgentDelegationBridge
  readonly auth?: AuthEngine
  private readonly apiKeyHeader?: string
  private readonly ownedBridge?: MastraLocalDelegationBridge
  private readonly delegationProtocol: AgentDelegateProtocol
  private readonly toolDefinitions = new Map<string, GatewayToolDefinition>()
  private readonly stdioCleanups: Array<() => Promise<void> | void> = []
  private closed = false

  constructor(options: CreateMastraMcpGatewayOptions) {
    const registry = options.registry ?? createAgentBindingRegistry(options.catalog)
    const mcpBindings = registry.listBindings({ mcpEnabledOnly: true })
    if (mcpBindings.length === 0) {
      throw new Error(
        `No active service-exposure records with mcpEnabled=true found in catalog '${options.catalog.catalogDir}'.`,
      )
    }

    const serverName =
      options.serverName ??
      (mcpBindings.length === 1
        ? mcpBindings[0]!.exposureId.toLowerCase()
        : 'agent-catalog-mcp-gateway')
    const serverConfig: MCPServerConfig<string> = {
      id: options.serverId ?? serverName,
      name: serverName,
      version: options.serverVersion ?? '1.0.0',
      title: 'Mastra Agent Catalog MCP 2026-07-28 Gateway',
      description:
        options.description ??
        'Dynamically exposes md-meta agent-catalog specialists, workflows, and ACP v2 session bindings over MCP 2026-07-28.',
      instructions: mcpBindings.map((b) => `[${b.exposureId}] ${b.exposureNotes}`).join('\n'),
      tools: {},
    }

    super(serverConfig)

    this.catalog = options.catalog
    this.registry = registry
    this.auth = options.auth
    this.apiKeyHeader = options.apiKeyHeader
    this.delegationProtocol = options.delegationProtocol ?? 'mastra-local'

    if (options.delegationBridge) {
      this.delegationBridge = options.delegationBridge
    } else {
      const localBridge = createMastraLocalDelegationBridge({
        catalog: options.catalog,
        ...(options.runtimes ? { runtimes: options.runtimes } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.modelByAgentId ? { modelByAgentId: options.modelByAgentId } : {}),
        ...(options.executor ? { executor: options.executor } : {}),
        ...(options.workspaceBasePath ? { workspaceBasePath: options.workspaceBasePath } : {}),
        acceptedProtocols: [this.delegationProtocol],
      })
      this.ownedBridge = localBridge
      this.delegationBridge = localBridge
    }

    this.registerCatalogTools()
    this.convertedTools = this.convertTools(this.originalTools, this.agents, this.workflows)
  }

  private registerCatalogTools(): void {
    const mcpBindings = this.registry.listBindings({ mcpEnabledOnly: true })
    const declaredToolNames = new Set<string>()
    for (const binding of mcpBindings) {
      for (const toolName of binding.mcp.exposedTools) {
        declaredToolNames.add(toolName)
      }
    }

    const shouldExpose = (toolName: string): boolean =>
      declaredToolNames.size === 0 || declaredToolNames.has(toolName)

    if (shouldExpose('list_agents')) {
      this.toolDefinitions.set('list_agents', {
        name: 'list_agents',
        description:
          'Discover MCP-exposed specialist agents, workflows, JSON Schema contracts, and ACP v2 session bindings from agent-catalog md-meta.',
        inputSchema: LIST_AGENTS_INPUT_SCHEMA,
        _meta: { protocolVersion: MCP_PROTOCOL_VERSION, surface: 'discovery' },
        execute: async (args) => {
          const bindings = this.registry.listBindings({ mcpEnabledOnly: true }).filter((b) => {
            const profile = this.catalog.agentsById.get(b.agentId)
            if (!profile) return false
            if (typeof args.status === 'string' && profile.status !== args.status) return false
            if (typeof args.runtimeKind === 'string' && b.runtimeKind !== args.runtimeKind) {
              return false
            }
            if (typeof args.acpEnabled === 'boolean' && b.acp.enabled !== args.acpEnabled) {
              return false
            }
            return true
          })

          return {
            protocolVersion: MCP_PROTOCOL_VERSION,
            catalogDir: this.catalog.catalogDir,
            agents: bindings.map((b) =>
              summarizeAgentBinding(b, this.catalog.agentsById.get(b.agentId)!),
            ),
          }
        },
      })
    }

    if (shouldExpose('get_agent')) {
      this.toolDefinitions.set('get_agent', {
        name: 'get_agent',
        description:
          'Retrieve full contract, Axis A instructions/policy notes, bound skills, workflow contracts, JSON Schemas, and ACP v2 session binding for an exposed agentId.',
        inputSchema: GET_AGENT_INPUT_SCHEMA,
        _meta: { protocolVersion: MCP_PROTOCOL_VERSION, surface: 'discovery' },
        execute: async (args) => {
          const agentId = String(args.agentId)
          const binding = this.registry.getBindingByAgentId(agentId)
          if (!binding || !binding.mcp.enabled || binding.status === 'deprecated') {
            throw new McpToolValidationError(
              'get_agent',
              [`$.agentId: agent '${agentId}' is not exposed via an active MCP service-exposure`],
            )
          }
          const profile = this.catalog.agentsById.get(agentId)!
          const skills = profile.skills
            .map((id) => this.catalog.skillsById.get(id))
            .filter((s): s is NonNullable<typeof s> => Boolean(s))

          return {
            protocolVersion: MCP_PROTOCOL_VERSION,
            agent: {
              ...summarizeAgentBinding(binding, profile),
              instructionsProse: profile.instructionsProse,
              policyNotes: profile.policyNotes,
              tools: profile.tools,
              mcpServers: profile.mcpServers,
              inputSchema: binding.inputSchemaRef.schema,
              outputSchema: binding.outputSchemaRef.schema,
            },
            skills: skills.map((s) => ({
              id: s.id,
              name: s.name,
              domain: s.domain,
              version: s.version,
              requiredTools: s.requiredTools,
              methodProse: s.methodProse,
              verificationProse: s.verificationProse,
            })),
            sessionWorkflowBinding: {
              exposureId: binding.exposureId,
              agentId: binding.agentId,
              acp: binding.acp,
              mcp: binding.mcp,
              workflows: binding.workflows,
              exposureNotes: binding.exposureNotes,
            },
          }
        },
      })
    }

    if (shouldExpose('call_agent')) {
      this.toolDefinitions.set('call_agent', {
        name: 'call_agent',
        description:
          'Invoke an MCP-exposed specialist agent with input/output JSON Schema validation and fail-closed deterministic validation gates.',
        toolType: 'agent',
        inputSchema: CALL_AGENT_INPUT_SCHEMA,
        _meta: { protocolVersion: MCP_PROTOCOL_VERSION, surface: 'agent-call' },
        execute: async (args) => {
          const agentId = String(args.agentId)
          const binding = this.registry.getBindingByAgentId(agentId)
          if (!binding || !binding.mcp.enabled || binding.status === 'deprecated') {
            throw new McpToolValidationError(
              'call_agent',
              [`$.agentId: agent '${agentId}' is not exposed via an active MCP service-exposure`],
            )
          }
          const workflowId = typeof args.workflowId === 'string' ? args.workflowId : undefined
          const target = this.registry.resolveSessionTarget({
            agentId,
            ...(typeof args.sessionId === 'string' ? { sessionId: args.sessionId } : {}),
            ...(workflowId ? { workflowId } : {}),
          })
          const payload = args.input as Record<string, unknown>

          const inputCheck = validateJsonSchema(target.inputSchemaRef.schema, payload)
          if (!inputCheck.valid) {
            throw new McpToolValidationError(
              'call_agent',
              inputCheck.diagnostics.map((d) => `$.input${d.slice(1)}`),
            )
          }

          return await this.runBoundDelegation({
            toolName: 'call_agent',
            binding,
            workflow: target.workflow,
            sessionId: target.sessionId,
            input: payload,
            outputSchema: target.outputSchemaRef.schema,
            validationGates: target.validationGates,
          })
        },
      })
    }

    // Dynamically register featured workflow tools declared on bound WF-* records (e.g. `run_architecture_review`)
    for (const binding of mcpBindings) {
      for (const wf of binding.workflows) {
        if (!wf.featuredMcpTool) continue
        if (!shouldExpose(wf.featuredMcpTool)) continue

        const toolName = wf.featuredMcpTool
        const inputSchema = wf.inputSchemaRef?.schema ?? binding.inputSchemaRef.schema
        const outputSchema = wf.outputSchemaRef?.schema ?? binding.outputSchemaRef.schema

        this.toolDefinitions.set(toolName, {
          name: toolName,
          description: `${wf.name} (${wf.workflowId} -> ${binding.agentId}): ${wf.procedureSummary}`,
          toolType: 'workflow',
          inputSchema,
          outputSchema,
          _meta: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            exposureId: binding.exposureId,
            agentId: binding.agentId,
            workflowId: wf.workflowId,
            approvalPolicy: wf.approvalPolicy,
            workspacePolicy: binding.workspacePolicy,
            inputSchemaId: wf.inputSchemaRef?.schemaId ?? binding.inputSchemaRef.schemaId,
            outputSchemaId: wf.outputSchemaRef?.schemaId ?? binding.outputSchemaRef.schemaId,
          },
          execute: async (args) => {
            const target = this.registry.resolveSessionTarget({
              agentId: binding.agentId,
              workflowId: wf.workflowId,
            })
            return await this.runBoundDelegation({
              toolName,
              binding,
              workflow: wf,
              sessionId: target.sessionId,
              input: args,
              outputSchema,
              validationGates: wf.validationGates,
            })
          },
        })
      }
    }
  }

  private async runBoundDelegation(params: {
    readonly toolName: string
    readonly binding: AgentSessionWorkflowBindingContract
    readonly workflow?: AgentWorkflowBinding
    readonly sessionId: string
    readonly input: Record<string, unknown>
    readonly outputSchema: JsonSchemaObject
    readonly validationGates: readonly string[]
  }): Promise<{
    readonly ok: boolean
    readonly protocolVersion: typeof MCP_PROTOCOL_VERSION
    readonly exposureId: string
    readonly agentId: string
    readonly workflowId?: string
    readonly sessionId: string
    readonly completed: boolean
    readonly validationPassed: boolean
    readonly passed: boolean
    readonly foregroundState?: AgentDelegationResult['foregroundState']
    readonly result: unknown
    readonly validationDiagnostics: readonly string[]
  }> {
    const runId = `mcp-${Date.now()}-${randomUUID().slice(0, 6)}`
    const correlation: CorrelationEnvelope = {
      runId,
      workflowId: params.workflow?.workflowId ?? params.binding.exposureId,
      processId: params.sessionId,
    }

    const delRes = await executeAgentDelegationTransport({
      bridge: this.delegationBridge,
      request: {
        agentId: params.binding.agentId,
        protocol: this.delegationProtocol,
        sessionMode: params.binding.sessionMode,
        workspacePolicy: params.binding.workspacePolicy,
        correlation,
        input: params.input,
        validationGates: params.validationGates,
      },
    })

    // Independent MCP boundary outputSchema verification (defense-in-depth for custom bridges)
    const outputCheck = delRes.completed
      ? validateJsonSchema(params.outputSchema, delRes.output)
      : { valid: false, diagnostics: [delRes.failureReason ?? 'Delegated execution failed'] }

    const combinedDiagnostics = [
      ...(delRes.validationDiagnostics ?? []),
      ...(outputCheck.valid
        ? []
        : outputCheck.diagnostics.map((d) => `[mcp-output-schema] ${d}`)),
    ]
    const settled = delRes.foregroundState === undefined || delRes.foregroundState === 'idle'
    const validationPassed = Boolean(delRes.validationPassed && outputCheck.valid)
    const passed = Boolean(delRes.completed && validationPassed && settled)

    if (!passed) {
      throw new McpToolValidationError(
        params.toolName,
        combinedDiagnostics.length > 0
          ? combinedDiagnostics
          : [delRes.failureReason ?? 'Execution failed validation gates (fail-closed)'],
        `Tool '${params.toolName}' failed closed: ${delRes.failureReason ?? combinedDiagnostics.join('; ')}`,
      )
    }

    return {
      ok: true,
      protocolVersion: MCP_PROTOCOL_VERSION,
      exposureId: params.binding.exposureId,
      agentId: delRes.agentId,
      ...(params.workflow ? { workflowId: params.workflow.workflowId } : {}),
      sessionId: delRes.sessionId ?? params.sessionId,
      completed: delRes.completed,
      validationPassed,
      passed,
      ...(delRes.foregroundState ? { foregroundState: delRes.foregroundState } : {}),
      result: delRes.output,
      validationDiagnostics: [],
    }
  }

  // --------------------------------------------------------------------------
  // `MCPServerBase` Abstract Method Implementations
  // --------------------------------------------------------------------------

  override convertTools(
    _tools: ToolsInput,
    _agents?: MCPServerConfig['agents'],
    _workflows?: MCPServerConfig['workflows'],
  ): Record<string, InternalCoreTool> {
    // Note: super() calls convertTools before subclass fields initialize.
    if (!this.toolDefinitions) {
      return {}
    }
    const out: Record<string, InternalCoreTool> = {}
    for (const [name, def] of this.toolDefinitions.entries()) {
      out[name] = toInternalCoreTool(def)
    }
    return out
  }

  override getServerInfo(): ServerInfo {
    return {
      id: this.id,
      name: this.name,
      ...(this.description ? { description: this.description } : {}),
      ...(this.repository ? { repository: this.repository } : {}),
      version_detail: {
        version: this.version,
        release_date: this.releaseDate,
        is_latest: this.isLatest,
      },
    }
  }

  override getServerDetail(): ServerDetailInfo {
    return {
      ...this.getServerInfo(),
      ...(this.packageCanonical ? { package_canonical: this.packageCanonical } : {}),
      ...(this.packages ? { packages: this.packages } : {}),
      ...(this.remotes ? { remotes: this.remotes } : {}),
    }
  }

  override getToolListInfo(_requestContext?: RequestContext) {
    return {
      tools: [...this.toolDefinitions.values()].map((def) => ({
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema,
        ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
        ...(def.toolType ? { toolType: def.toolType } : {}),
        ...(def._meta ? { _meta: def._meta } : {}),
      })),
    }
  }

  override getToolInfo(toolId: string) {
    const def = this.toolDefinitions.get(toolId)
    if (!def) return undefined
    return {
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema,
      ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
      ...(def.toolType ? { toolType: def.toolType } : {}),
      ...(def._meta ? { _meta: def._meta } : {}),
    }
  }

  override async executeTool(
    toolId: string,
    args: unknown,
    _executionContext?: {
      messages?: unknown[]
      toolCallId?: string
      requestContext?: RequestContext
      resumeData?: unknown
      suspendPayload?: unknown
    },
  ): Promise<MCPToolExecutionResultV2> {
    const def = this.toolDefinitions.get(toolId)
    if (!def) {
      throw new McpToolNotFoundError(toolId)
    }
    const normalizedArgs = args === undefined ? {} : args
    const validation = validateJsonSchema(def.inputSchema, normalizedArgs)
    if (!validation.valid) {
      throw new McpToolValidationError(toolId, validation.diagnostics)
    }
    const output = await def.execute(normalizedArgs as Record<string, unknown>)
    return {
      status: 'completed',
      output,
    }
  }

  override async listResources() {
    const resources: Array<{
      uri: string
      name: string
      description?: string
      mimeType?: string
      _meta?: Record<string, unknown>
    }> = []

    for (const binding of this.registry.listBindings({ mcpEnabledOnly: true })) {
      resources.push({
        uri: `agent-catalog://agents/${binding.agentId}`,
        name: `${binding.agentId} Binding Contract`,
        description: binding.exposureNotes,
        mimeType: 'application/json',
        _meta: { exposureId: binding.exposureId, agentId: binding.agentId },
      })
      resources.push({
        uri: `agent-catalog://schemas/${binding.agentId}/input`,
        name: `${binding.agentId} Input JSON Schema`,
        description: binding.inputSchemaRef.title ?? binding.inputSchemaRef.declaredPath,
        mimeType: 'application/schema+json',
      })
      resources.push({
        uri: `agent-catalog://schemas/${binding.agentId}/output`,
        name: `${binding.agentId} Output JSON Schema`,
        description: binding.outputSchemaRef.title ?? binding.outputSchemaRef.declaredPath,
        mimeType: 'application/schema+json',
      })
    }

    return { resources }
  }

  override async readResource(uri: string) {
    const agentMatch = /^agent-catalog:\/\/agents\/([^/]+)$/.exec(uri)
    if (agentMatch) {
      const binding = this.registry.getBindingByAgentId(agentMatch[1]!)
      if (!binding || !binding.mcp.enabled) {
        throw new Error(`Resource not found: ${uri}`)
      }
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(binding, null, 2),
          },
        ],
      }
    }

    const schemaMatch = /^agent-catalog:\/\/schemas\/([^/]+)\/(input|output)$/.exec(uri)
    if (schemaMatch) {
      const binding = this.registry.getBindingByAgentId(schemaMatch[1]!)
      if (!binding || !binding.mcp.enabled) {
        throw new Error(`Resource not found: ${uri}`)
      }
      const schemaRef = schemaMatch[2] === 'input' ? binding.inputSchemaRef : binding.outputSchemaRef
      return {
        contents: [
          {
            uri,
            mimeType: 'application/schema+json',
            text: JSON.stringify(schemaRef.schema, null, 2),
          },
        ],
      }
    }

    throw new Error(`Unknown MCP resource URI: ${uri}`)
  }

  // --------------------------------------------------------------------------
  // Unified MCP 2026-07-28 JSON-RPC 2.0 Dispatcher
  // --------------------------------------------------------------------------

  async handleJsonRpcMessage(
    rawMessage: unknown,
    rpcContext?: {
      readonly transportCredential?: AuthCredential | null
      readonly authenticatedPrincipal?: AuthPrincipal
      readonly tenant?: string
    },
  ): Promise<JsonRpcResponse | null> {
    if (rawMessage === null || typeof rawMessage !== 'object' || Array.isArray(rawMessage)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request object' },
      }
    }
    const msg = rawMessage as Partial<JsonRpcRequest>
    const isNotification = msg.id === undefined
    const id = msg.id ?? null

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 envelope' },
      }
    }

    if (msg.method === 'notifications/initialized' || msg.method.startsWith('notifications/')) {
      return null
    }

    let sanitizedParams: Record<string, unknown> =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {}
    let verifiedPrincipal: AuthPrincipal | undefined = rpcContext?.authenticatedPrincipal

    if (this.auth) {
      const authRes = await authorizeMcpJsonRpcRequest(this.auth, {
        method: msg.method,
        params: msg.params,
        serverId: this.name,
        tenant: rpcContext?.tenant,
        transportCredential: rpcContext?.transportCredential,
        authenticatedPrincipal: rpcContext?.authenticatedPrincipal,
      })
      sanitizedParams = authRes.sanitizedParams
      if (!authRes.decision.allowed) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: authRes.decision.jsonRpcCode ?? (authRes.decision.httpStatus === 401 ? -32001 : -32003),
            message: authRes.decision.reason ?? 'MCP request denied by auth policy.',
            data: {
              code: authRes.decision.code ?? 'FORBIDDEN',
              surface: 'mcp',
              ...(authRes.toolName ? { toolName: authRes.toolName } : {}),
              ...(authRes.resourceUri ? { resourceUri: authRes.resourceUri } : {}),
            },
          },
        }
      }
      verifiedPrincipal = authRes.decision.principal
    }

    try {
      switch (msg.method) {
        case 'initialize': {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
              },
              serverInfo: {
                name: this.name,
                version: this.version,
                ...(this.title ? { title: this.title } : {}),
                ...(this.description ? { description: this.description } : {}),
              },
              ...(this.instructions ? { instructions: this.instructions } : {}),
            },
          }
        }
        case 'ping': {
          return { jsonrpc: '2.0', id, result: {} }
        }
        case 'tools/list': {
          const listed = this.getToolListInfo()
          const visibleTools = verifiedPrincipal
            ? filterAuthorizedMcpTools(verifiedPrincipal, listed.tools, {
                serverId: this.name,
                tenant: rpcContext?.tenant,
              })
            : listed.tools
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: visibleTools.map((t) => ({
                name: t.name,
                ...(t.description ? { description: t.description } : {}),
                inputSchema: t.inputSchema,
                ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
                ...(t._meta ? { _meta: t._meta } : {}),
              })),
            },
          }
        }
        case 'tools/call': {
          const params = sanitizedParams as { name?: unknown; arguments?: unknown }
          if (typeof params.name !== 'string' || !params.name.trim()) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'tools/call requires a non-empty string tool name' },
            }
          }
          const execResult = await this.executeTool(params.name, params.arguments ?? {})
          if (execResult.status === 'suspended') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: false,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      status: 'suspended',
                      suspendPayload: execResult.suspendPayload,
                    }),
                  },
                ],
                structuredContent: {
                  status: 'suspended',
                  suspendPayload: execResult.suspendPayload,
                },
              },
            }
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: false,
              content: [{ type: 'text', text: JSON.stringify(execResult.output) }],
              structuredContent: execResult.output,
            },
          }
        }
        case 'resources/list': {
          const res = await this.listResources()
          const visibleResources = verifiedPrincipal
            ? filterAuthorizedMcpResources(verifiedPrincipal, res.resources, {
                serverId: this.name,
                tenant: rpcContext?.tenant,
              })
            : res.resources
          return { jsonrpc: '2.0', id, result: { resources: visibleResources } }
        }
        case 'resources/read': {
          const params = sanitizedParams as { uri?: unknown }
          if (typeof params.uri !== 'string' || !params.uri.trim()) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: 'resources/read requires a string uri' },
            }
          }
          const res = await this.readResource(params.uri)
          return { jsonrpc: '2.0', id, result: res }
        }
        default: {
          if (isNotification) return null
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          }
        }
      }
    } catch (err) {
      if (isNotification) return null
      if (err instanceof McpToolValidationError) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: err.jsonRpcCode,
            message: err.message,
            data: {
              code: err.code,
              toolName: err.toolName,
              diagnostics: err.diagnostics,
            },
          },
        }
      }
      if (err instanceof McpToolNotFoundError) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: err.jsonRpcCode,
            message: err.message,
            data: { code: err.code, toolName: err.toolName },
          },
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }

  // --------------------------------------------------------------------------
  // Web-Standard Fetch Handler (Zero-Copy Mount into `createAuthGateway`)
  // --------------------------------------------------------------------------

  createFetchHandler(options?: {
    readonly httpPath?: string
  }): (
    request: Request,
    context?: { readonly principal?: AuthPrincipal; readonly tenant?: string },
  ) => Promise<Response> {
    const expectedPath = (options?.httpPath ?? '/mcp').replace(/\/+$/, '') || '/mcp'
    return async (request, context) => {
      const url = new URL(request.url)
      const actualPath = url.pathname.replace(/\/+$/, '') || '/'
      if (actualPath !== expectedPath && expectedPath !== '/') {
        return new Response(JSON.stringify({ error: `Not found: ${url.pathname}` }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }

      const commonHeaders: Record<string, string> = {
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        'cache-control': 'no-store',
      }

      let transportCredential: AuthCredential | null = null
      let authenticatedPrincipal: AuthPrincipal | undefined = context?.principal
      const tenant = context?.tenant ?? request.headers.get('x-tenant-id')?.trim() ?? undefined

      if (this.auth && !authenticatedPrincipal) {
        transportCredential = extractCredentialFromHeaders(request.headers, {
          apiKeyHeader: this.apiKeyHeader,
        })
        const authCheck = await this.auth.authenticate(transportCredential, { surface: 'mcp' })
        if (!authCheck.allowed || !authCheck.principal) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: authCheck.jsonRpcCode ?? -32001,
                message: authCheck.reason ?? 'Authentication required.',
                data: { code: authCheck.code ?? 'UNAUTHENTICATED', surface: 'mcp' },
              },
            }),
            {
              status: authCheck.httpStatus === 200 ? 401 : authCheck.httpStatus,
              headers: {
                ...commonHeaders,
                'content-type': 'application/json',
                'www-authenticate': `Bearer realm="${this.name}"`,
              },
            },
          )
        }
        authenticatedPrincipal = authCheck.principal
      }

      if (request.method === 'DELETE') {
        return new Response(null, { status: 204, headers: commonHeaders })
      }
      if (request.method !== 'POST') {
        return new Response(
          JSON.stringify({
            error:
              'Method not allowed. MCP 2026-07-28 Streamable HTTP accepts POST JSON-RPC 2.0 requests (standalone SSE GET is unsupported).',
          }),
          {
            status: 405,
            headers: {
              ...commonHeaders,
              allow: 'POST, DELETE',
              'content-type': 'application/json',
            },
          },
        )
      }

      const bodyBytes = new Uint8Array(await request.arrayBuffer())
      if (bodyBytes.byteLength > MAX_MCP_HTTP_BODY_BYTES) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: `MCP HTTP request body exceeds ${MAX_MCP_HTTP_BODY_BYTES} bytes limit`,
            },
          }),
          {
            status: 413,
            headers: { ...commonHeaders, 'content-type': 'application/json' },
          },
        )
      }
      const rawBody = new TextDecoder('utf-8').decode(bodyBytes)
      let parsed: unknown
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON payload' },
          }),
          {
            status: 400,
            headers: { ...commonHeaders, 'content-type': 'application/json' },
          },
        )
      }

      const rpcCtx = {
        transportCredential,
        authenticatedPrincipal,
        ...(tenant ? { tenant } : {}),
      }

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch' },
            }),
            { status: 400, headers: { ...commonHeaders, 'content-type': 'application/json' } },
          )
        }
        const responses: JsonRpcResponse[] = []
        for (const item of parsed) {
          const reply = await this.handleJsonRpcMessage(item, rpcCtx)
          if (reply !== null) responses.push(reply)
        }
        if (responses.length === 0) {
          return new Response(null, { status: 202, headers: commonHeaders })
        }
        return new Response(JSON.stringify(responses), {
          status: 200,
          headers: { ...commonHeaders, 'content-type': 'application/json' },
        })
      }

      const reply = await this.handleJsonRpcMessage(parsed, rpcCtx)
      if (reply === null) {
        return new Response(null, { status: 202, headers: commonHeaders })
      }
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { ...commonHeaders, 'content-type': 'application/json' },
      })
    }
  }

  // --------------------------------------------------------------------------
  // Streamable HTTP Transport (MCP 2026-07-28 — NO deprecated SSE)
  // --------------------------------------------------------------------------

  override async startHTTP(options: MCPServerHTTPOptions): Promise<void> {
    const { url, httpPath, req, res } = options
    const normalizedExpected = httpPath.replace(/\/+$/, '') || '/mcp'
    const normalizedActual = url.pathname.replace(/\/+$/, '') || '/'

    if (normalizedActual !== normalizedExpected) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `Not found: ${url.pathname}` }))
      return
    }

    const commonHeaders = {
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      'cache-control': 'no-store',
    }

    let transportCredential: AuthCredential | null = null
    let authenticatedPrincipal: AuthPrincipal | undefined
    const rawTenant = req.headers['x-tenant-id']
    const tenant = typeof rawTenant === 'string' && rawTenant.trim() ? rawTenant.trim() : undefined

    if (this.auth) {
      transportCredential = extractCredentialFromHeaders(req.headers, {
        apiKeyHeader: this.apiKeyHeader,
      })
      const authCheck = await this.auth.authenticate(transportCredential, { surface: 'mcp' })
      if (!authCheck.allowed || !authCheck.principal) {
        const status = authCheck.httpStatus === 200 ? 401 : authCheck.httpStatus
        res.writeHead(status, {
          ...commonHeaders,
          'content-type': 'application/json',
          ...(status === 401 ? { 'www-authenticate': `Bearer realm="${this.name}"` } : {}),
        })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: authCheck.jsonRpcCode ?? -32001,
              message: authCheck.reason ?? 'Authentication required.',
              data: { code: authCheck.code ?? 'UNAUTHENTICATED', surface: 'mcp' },
            },
          }),
        )
        return
      }
      authenticatedPrincipal = authCheck.principal
    }

    if (req.method === 'DELETE') {
      res.writeHead(204, commonHeaders)
      res.end()
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, {
        ...commonHeaders,
        allow: 'POST, DELETE',
        'content-type': 'application/json',
      })
      res.end(
        JSON.stringify({
          error: 'Method not allowed. MCP 2026-07-28 Streamable HTTP accepts POST JSON-RPC 2.0 requests (standalone SSE GET is unsupported).',
        }),
      )
      return
    }

    let rawBody: string
    try {
      rawBody = await readHttpRequestBody(req)
    } catch (err) {
      if (err instanceof McpPayloadTooLargeError) {
        res.writeHead(413, { ...commonHeaders, 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: err.message },
          }),
        )
        return
      }
      throw err
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      res.writeHead(400, { ...commonHeaders, 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON payload' },
        }),
      )
      return
    }

    const rpcCtx = {
      transportCredential,
      authenticatedPrincipal,
      ...(tenant ? { tenant } : {}),
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        res.writeHead(400, { ...commonHeaders, 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch' },
          }),
        )
        return
      }
      const responses: JsonRpcResponse[] = []
      for (const item of parsed) {
        const reply = await this.handleJsonRpcMessage(item, rpcCtx)
        if (reply !== null) responses.push(reply)
      }
      if (responses.length === 0) {
        res.writeHead(202, commonHeaders)
        res.end()
        return
      }
      res.writeHead(200, { ...commonHeaders, 'content-type': 'application/json' })
      res.end(JSON.stringify(responses))
      return
    }

    const reply = await this.handleJsonRpcMessage(parsed, rpcCtx)
    if (reply === null) {
      res.writeHead(202, commonHeaders)
      res.end()
      return
    }
    res.writeHead(200, { ...commonHeaders, 'content-type': 'application/json' })
    res.end(JSON.stringify(reply))
  }

  // --------------------------------------------------------------------------
  // STDIO Transport (MCP 2026-07-28 — Newline-Delimited JSON-RPC 2.0)
  // --------------------------------------------------------------------------

  override async startStdio(options?: MastraMcpStdioOptions): Promise<void> {
    const input: Readable = options?.input ?? process.stdin
    const output: Writable = options?.output ?? process.stdout
    const rawSessionCred = options?.sessionCredential
    const stdioSessionCred: AuthCredential | null =
      typeof rawSessionCred === 'string'
        ? rawSessionCred.trim()
          ? {
              scheme: rawSessionCred.trim().startsWith('oa1.') ? 'signed-token' : 'env',
              token: rawSessionCred.trim(),
              source: 'stdio:session',
            }
          : null
        : rawSessionCred ?? extractCredentialFromEnv(process.env, DEFAULT_AUTH_ENV_VAR)

    let buffer = ''
    const decoder = new StringDecoder('utf8')
    let queue = Promise.resolve()

    const safeWrite = (payload: string) => {
      if (!output.writableEnded && !output.destroyed) {
        output.write(payload)
      }
    }

    const handleLine = async (rawLine: string) => {
      const line = rawLine.trim()
      if (!line) return
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        const errResp: JsonRpcErrorResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON line' },
        }
        safeWrite(`${JSON.stringify(errResp)}\n`)
        return
      }
      try {
        const reply = await this.handleJsonRpcMessage(parsed, {
          transportCredential: stdioSessionCred,
        })
        if (reply !== null) {
          safeWrite(`${JSON.stringify(reply)}\n`)
        }
      } catch (err) {
        const errResp: JsonRpcErrorResponse = {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        }
        safeWrite(`${JSON.stringify(errResp)}\n`)
      }
    }

    const enqueue = (line: string) => {
      queue = queue.then(() => handleLine(line)).catch(() => undefined)
    }

    const onData = (chunk: Buffer | string) => {
      buffer += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk)
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        enqueue(line)
      }
    }

    const onEnd = () => {
      buffer += decoder.end()
      if (buffer.trim()) {
        const trailing = buffer
        buffer = ''
        for (const line of trailing.split('\n')) {
          enqueue(line)
        }
      }
    }

    const onStreamError = () => {
      // Ignore EPIPE / stream close errors during shutdown
    }

    input.on('data', onData)
    input.on('end', onEnd)
    input.on('error', onStreamError)
    output.on('error', onStreamError)

    this.stdioCleanups.push(async () => {
      input.off('data', onData)
      input.off('end', onEnd)
      onEnd()
      await queue
      input.off('error', onStreamError)
      output.off('error', onStreamError)
    })
  }

  override async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    while (this.stdioCleanups.length > 0) {
      const cleanup = this.stdioCleanups.pop()!
      await cleanup()
    }
    if (this.ownedBridge) {
      await this.ownedBridge.dispose()
    }
  }
}

// ============================================================================
// Factory Helpers: Gateway, Streamable HTTP Server (`port: 0`), STDIO Transport
// ============================================================================

export function createMastraMcpGateway(
  options: CreateMastraMcpGatewayOptions,
): MastraAgentCatalogMcpServer {
  return new MastraAgentCatalogMcpServer(options)
}

export async function loadMastraMcpGateway(
  options: LoadAgentCatalogOptions & Omit<CreateMastraMcpGatewayOptions, 'catalog'> = {},
): Promise<MastraAgentCatalogMcpServer> {
  const catalog = await loadAgentCatalog(options)
  return createMastraMcpGateway({
    ...options,
    catalog,
  })
}

export interface RunningMastraMcpHttpServer {
  readonly gateway: MastraAgentCatalogMcpServer
  readonly httpServer: Server
  readonly host: string
  readonly port: number
  readonly httpPath: string
  readonly baseUrl: string
  readonly endpointUrl: string
  readonly close: () => Promise<void>
}

/**
 * Starts a Streamable HTTP server for a `MastraAgentCatalogMcpServer` bound to loopback
 * with `port: 0` (ephemeral port) by default.
 */
export async function startMastraMcpHttpServer(options: {
  readonly gateway: MastraAgentCatalogMcpServer
  readonly host?: string
  readonly port?: number
  readonly httpPath?: string
}): Promise<RunningMastraMcpHttpServer> {
  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 0
  const httpPath = options.httpPath ?? '/mcp'

  const httpServer = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${formatMcpUrlHost(host)}`)
    void options.gateway
      .startHTTP({
        url: reqUrl,
        httpPath,
        req,
        res,
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          )
        }
      })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen)
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', rejectListen)
      resolveListen()
    })
  })

  const addr = httpServer.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort
  const baseUrl = `http://${formatMcpUrlHost(host)}:${actualPort}`
  const endpointUrl = `${baseUrl}${httpPath}`

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await new Promise<void>((resolveClose) => {
      httpServer.closeIdleConnections?.()
      httpServer.close(() => resolveClose())
    })
    await options.gateway.close()
  }

  return {
    gateway: options.gateway,
    httpServer,
    host,
    port: actualPort,
    httpPath,
    baseUrl,
    endpointUrl,
    close,
  }
}

export interface RunningMastraMcpStdioTransport {
  readonly gateway: MastraAgentCatalogMcpServer
  readonly close: () => Promise<void>
}

/**
 * Connects a `MastraAgentCatalogMcpServer` to STDIO (or custom Node streams for isolated tests).
 */
export async function startMastraMcpStdioServer(options: {
  readonly gateway: MastraAgentCatalogMcpServer
  readonly input?: Readable
  readonly output?: Writable
  readonly sessionCredential?: AuthCredential | string
}): Promise<RunningMastraMcpStdioTransport> {
  await options.gateway.startStdio({
    ...(options.input ? { input: options.input } : {}),
    ...(options.output ? { output: options.output } : {}),
    ...(options.sessionCredential ? { sessionCredential: options.sessionCredential } : {}),
  })
  return {
    gateway: options.gateway,
    close: async () => {
      await options.gateway.close()
    },
  }
}
