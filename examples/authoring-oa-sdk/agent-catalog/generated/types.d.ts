/** Document-level YAML frontmatter inherited by Agent Catalog sections */
export type AgentCatalogFrontmatter = {
  /**
  * Logical catalog scope or organization domain (e.g. 'architecture-governance')
  * @minLength 1
  */
  catalogScope: string
  /** Default section recipe ID applied when YAML blocks omit schema=<id> */
  defaultSectionSchema?: string
  /**
  * Owning engineering or platform team
  * @minLength 1
  */
  owner: string
}

/** Declares a Professional Agent contract independent of ACP v2/MCP transport internals. */
export type AgentProfile = {
  /**
  * Immutable professional agent identity (e.g. AGENT-ARCHITECTURE-REVIEWER)
  * @pattern ^AGENT-[A-Z0-9-]+$
  */
  id: string
  /**
  * Relative path to structured input JSON Schema
  * @minLength 1
  */
  inputSchemaPath: string
  /** External MCP server identifiers consumed via MCPClient */
  mcpServers?: string[]
  /** Default GPT-6 routing tier */
  modelTier: 'cost-first' | 'balanced' | 'high-quality'
  /**
  * Human-readable specialist name
  * @minLength 1
  */
  name: string
  /**
  * Relative path to structured output JSON Schema
  * @minLength 1
  */
  outputSchemaPath: string
  /**
  * Primary professional specialty role
  * @minLength 1
  */
  role: string
  /** Execution host backend (Mastra local, external ACP v2, or hybrid) */
  runtimeKind: 'mastra-local' | 'acp-v2-external' | 'hybrid'
  /** Whether this agent runs ephemerally or via persistent AgentController Session */
  sessionMode: 'ephemeral' | 'persistent'
  /** Grounded SKILL-* identifiers attached to this agent */
  skills: string[]
  /** Lifecycle status */
  status: 'draft' | 'review' | 'active' | 'deprecated'
  /** Optional delegated specialist AGENT-* identifiers (Mastra local or @mastra/acp) */
  subagents?: string[]
  /** Deterministic tool identifiers bound to this agent */
  tools?: string[]
  /** Deterministic post-run validation gates (completion != correctness) */
  validationGates: string[]
  /** Grounded WF-* identifiers executable by this agent */
  workflows: string[]
  /** Enforced workspace isolation policy (separate from ACP capability claims) */
  workspacePolicy: 'read-only' | 'isolated-write' | 'workspace-write'
}

/** Root-observer binding connecting MCP discovery contracts with ACP v2 session control. */
export type ServiceExposure = {
  /** Negotiated ACP v2 capability object keys (e.g. session.resume, signals.steer, permission.bridge) */
  acpCapabilities?: string[]
  /** Whether ACP v2 session control/observation is enabled */
  acpEnabled: boolean
  /**
  * Target ACP protocol revision (e.g. v2-preview)
  * @minLength 1
  */
  acpProtocolVersion: string
  /**
  * Immutable exposure binding identity (e.g. EXP-ARCH-REVIEW-GATEWAY)
  * @pattern ^EXP-[A-Z0-9-]+$
  */
  id: string
  /** Whether Mastra MCP server discovery/invocation is enabled */
  mcpEnabled: boolean
  /** MCP tool names published for discovery and direct invocation */
  mcpExposedTools?: string[]
  /** MCP 2026-07-28 transport mode */
  mcpTransport: 'streamable-http' | 'stdio'
  /**
  * Human-readable gateway binding name
  * @minLength 1
  */
  name: string
  /** Approval policy bridging ACP session/request_permission to Mastra Tool Approval */
  permissionBridgeMode: 'auto' | 'hitl' | 'permission-bridge'
  /** Lifecycle status */
  status: 'draft' | 'review' | 'active' | 'deprecated'
  /**
  * Exposed AGENT-* identity
  * @pattern ^AGENT-[A-Z0-9-]+$
  */
  targetAgent: string
  /** Exposed WF-* identities callable directly via MCP */
  targetWorkflows: string[]
}

/** Declares reusable domain skills referenced by Professional Agents via section-ref. */
export type SkillSpec = {
  /**
  * Specialty domain tag
  * @minLength 1
  */
  domain: string
  /**
  * Immutable skill identity (e.g. SKILL-CONTRACT-REVIEW)
  * @pattern ^SKILL-[A-Z0-9-]+$
  */
  id: string
  /**
  * Human-readable skill title
  * @minLength 1
  */
  name: string
  /** Deterministic tool IDs expected by this skill */
  requiredTools?: string[]
  /** Lifecycle status */
  status: 'draft' | 'review' | 'active' | 'deprecated'
  /**
  * Semantic version of the skill definition
  * @pattern ^[0-9]+\.[0-9]+\.[0-9]+$
  */
  version: string
}

/** Declares structured workflow contracts grounded to real ProcedureBlueprint artifacts. */
export type WorkflowContract = {
  /** Human approval / permission policy */
  approvalPolicy: 'auto' | 'hitl' | 'permission-bridge'
  /**
  * Relative path to the executable ProcedureBlueprint JSON artifact
  * @minLength 1
  */
  blueprintPath: string
  /** Mastra execution topology */
  executionKind: 'mastra-workflow' | 'procedure-dag' | 'controller-session'
  /** Optional MCP tool name exposed when published as a Featured Workflow */
  featuredMcpTool?: string
  /**
  * Immutable workflow contract identity (e.g. WF-ARCHITECTURE-REVIEW)
  * @pattern ^WF-[A-Z0-9-]+$
  */
  id: string
  /**
  * Human-readable workflow name
  * @minLength 1
  */
  name: string
  /** Lifecycle status */
  status: 'draft' | 'review' | 'active' | 'deprecated'
  /** Deterministic post-execution validation gate IDs */
  validationGates: string[]
}

/** Model tier preference aligned with */
export type AgentModelTier = 'cost-first' | 'balanced' | 'high-quality'

/** Primary runtime execution backend for a professional agent. */
export type AgentRuntimeKind = 'mastra-local' | 'acp-v2-external' | 'hybrid'

/** Session lifecycle mode mapped onto Mastra AgentController / ACP v2. */
export type AgentSessionMode = 'ephemeral' | 'persistent'

/** Workspace filesystem and execution isolation policy. */
export type AgentWorkspacePolicy = 'read-only' | 'isolated-write' | 'workspace-write'

/** Approval gate policy for workflows and service exposures. */
export type ApprovalPolicy = 'auto' | 'hitl' | 'permission-bridge'

/** Lifecycle status for agent catalog declarations. */
export type CatalogStatus = 'draft' | 'review' | 'active' | 'deprecated'

/** MCP server transport protocol (MCP 2026-07-28). */
export type McpTransportKind = 'streamable-http' | 'stdio'

/** Execution strategy for a workflow contract. */
export type WorkflowExecutionKind = 'mastra-workflow' | 'procedure-dag' | 'controller-session'
