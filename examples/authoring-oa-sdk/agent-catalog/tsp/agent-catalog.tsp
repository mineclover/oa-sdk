// @md.domain id=agent-catalog name="Mastra + ACP v2 + MCP Professional Agent Catalog" version=1.0.0 owner="platform/agent-orchestration" sourceLabel="oa-sdk/examples/authoring-oa-sdk/agent-catalog/schemas" canonicalArtifacts="examples/authoring-oa-sdk/agent-catalog/schemas" defaultSchemaId=agent-profile consumerProfile=authoring updatedAt="2026-12-10T00:00:00.000Z" tags="mastra,acp-v2,mcp,agent-catalog,md-meta,tsp-ssot" description="TypeSpec (.tsp) SSOT-derived Professional Agent, Skill, Workflow Contract, and ACP v2/MCP Service Exposure recipes with section-ref/resource-path grounding and Axis A prose ownership." purpose="Mastra Runtime(AgentController/Workflows/Skills/Workspace)와 ACP v2 + MCP 외부 인터페이스를 md-meta 문서 포맷으로 선언·검증·버전 관리하기 위한 범용 전문 에이전트 카탈로그 SSOT입니다."
// Pure data-model TypeSpec SSOT (zero @service/@route). Compiled via `oa-authoring tsp compile`.

/** Lifecycle status for agent catalog declarations. */
alias CatalogStatus = "draft" | "review" | "active" | "deprecated";

/** Primary runtime execution backend for a professional agent. */
alias AgentRuntimeKind = "mastra-local" | "acp-v2-external" | "hybrid";

/** Session lifecycle mode mapped onto Mastra AgentController / ACP v2. */
alias AgentSessionMode = "ephemeral" | "persistent";

/** Workspace filesystem and execution isolation policy. */
alias AgentWorkspacePolicy = "read-only" | "isolated-write" | "workspace-write";

/** Model tier preference aligned with @oa-sdk/authoring-kit/routing. */
alias AgentModelTier = "cost-first" | "balanced" | "high-quality";

/** Execution strategy for a workflow contract. */
alias WorkflowExecutionKind = "mastra-workflow" | "procedure-dag" | "controller-session";

/** Approval gate policy for workflows and service exposures. */
alias ApprovalPolicy = "auto" | "hitl" | "permission-bridge";

/** MCP server transport protocol (MCP 2026-07-28). */
alias McpTransportKind = "streamable-http" | "stdio";

@doc("Document-level YAML frontmatter inherited by Agent Catalog sections")
model AgentCatalogFrontmatter {
  // @md.field column="Catalog Scope" role=category
  @doc("Logical catalog scope or organization domain (e.g. 'architecture-governance')")
  @minLength(1)
  catalogScope: string;

  // @md.field column="Default Schema" role=category
  @doc("Default section recipe ID applied when YAML blocks omit schema=<id>")
  defaultSectionSchema?: string;

  // @md.field column="Owner" role=category
  @doc("Owning engineering or platform team")
  @minLength(1)
  owner: string;
}

// @md.recipe id=skill-spec name="Professional Skill Spec Recipe" version=1.0.0 frontmatter=AgentCatalogFrontmatter
// @md.purpose 전문 에이전트가 장착하는 Skill(업무 수행 지식 및 방법)을 구조화 메타데이터와 Axis A 산문 절차로 고정합니다.
// @md.whenToUse 재사용 가능한 전문 업무 스킬(예: 계약 검토, 의존성 분석)을 정의하거나 개정할 때 사용합니다.
// @md.canonicalId https://spec-platform.org/schemas/md-meta-recipes/skill-spec.v1.json
// @md.tags agent-catalog, skill, mastra, tsp-ssot
// @md.discriminators id, name, domain
// @md.filePatterns *skill*.md
// @md.guideline Frontmatter에 catalogScope, defaultSectionSchema: skill-spec, owner를 선언하세요.
// @md.guideline #### 수행 방법(methodProse)과 #### 검증 기준(verificationProse)은 Axis A 산문 헤딩 소유이므로 YAML 안에 직접 쓰지 마세요.
// @md.prose id=methodProse labels="수행 방법|Execution Method" column="Execution Method" format=text required=true writable=true description="Step-by-step domain methodology collected from heading"
// @md.prose id=verificationProse labels="검증 기준|Verification Checklist" column="Verification Checklist" format=bullets required=true writable=true description="Bullet checklist confirming skill outputs meet domain standards"
// @md.connectivity identityUniqueness=workspace sectionRefPolicy=error resourcePathPolicy=error proseLinkSync=off
@doc("Declares reusable domain skills referenced by Professional Agents via section-ref.")
model SkillSpec {
  // @md.field column="Skill ID" role=identity
  @doc("Immutable skill identity (e.g. SKILL-CONTRACT-REVIEW)")
  @pattern("^SKILL-[A-Z0-9-]+$")
  id: string;

  // @md.field column="Skill Name" role=category
  @doc("Human-readable skill title")
  @minLength(1)
  name: string;

  // @md.field column="Domain" role=category
  @doc("Specialty domain tag")
  @minLength(1)
  domain: string;

  // @md.field column="Version" role=category
  @doc("Semantic version of the skill definition")
  @pattern("^[0-9]+\\.[0-9]+\\.[0-9]+$")
  version: string;

  // @md.field column="Status" role=status writable=true
  @doc("Lifecycle status")
  status: CatalogStatus;

  // @md.field column="Required Tools" role=category
  @doc("Deterministic tool IDs expected by this skill")
  requiredTools?: string[];
}

// @md.recipe id=workflow-contract name="Professional Workflow Contract Recipe" version=1.0.0 frontmatter=AgentCatalogFrontmatter
// @md.purpose 정형 업무 절차(Mastra Workflow / ProcedureBlueprint DAG)의 실행 모드, 승인 정책, 검증 게이트와 블루프린트 경로를 연결합니다.
// @md.whenToUse 에이전트가 준수해야 하는 정형 절차 또는 MCP Featured Workflow 계약을 정의할 때 사용합니다.
// @md.canonicalId https://spec-platform.org/schemas/md-meta-recipes/workflow-contract.v1.json
// @md.tags agent-catalog, workflow, blueprint, mastra, tsp-ssot
// @md.discriminators id, name, executionKind
// @md.filePatterns *workflow*.md
// @md.guideline blueprintPath는 실존하는 *.procedure.json 경로여야 합니다(resource-path 검증).
// @md.guideline #### 절차 요약(procedureSummary)은 Axis A 산문 헤딩 소유이므로 YAML 안에 직접 쓰지 마세요.
// @md.prose id=procedureSummary labels="절차 요약|Procedure Summary" column="Procedure Summary" format=text required=true writable=true description="Summary of deterministic stages, escalation, and HITL gates"
// @md.connectivity identityUniqueness=workspace sectionRefPolicy=error resourcePathPolicy=error proseLinkSync=off
@doc("Declares structured workflow contracts grounded to real ProcedureBlueprint artifacts.")
model WorkflowContract {
  // @md.field column="Workflow ID" role=identity
  @doc("Immutable workflow contract identity (e.g. WF-ARCHITECTURE-REVIEW)")
  @pattern("^WF-[A-Z0-9-]+$")
  id: string;

  // @md.field column="Workflow Name" role=category
  @doc("Human-readable workflow name")
  @minLength(1)
  name: string;

  // @md.field column="Status" role=status writable=true
  @doc("Lifecycle status")
  status: CatalogStatus;

  // @md.field column="Execution Kind" role=category
  @doc("Mastra execution topology")
  executionKind: WorkflowExecutionKind;

  // @md.field column="Blueprint Path" role=resource-path refKind=resource
  @doc("Relative path to the executable ProcedureBlueprint JSON artifact")
  @minLength(1)
  blueprintPath: string;

  // @md.field column="Approval Policy" role=category
  @doc("Human approval / permission policy")
  approvalPolicy: ApprovalPolicy;

  // @md.field column="Featured MCP Tool" role=category
  @doc("Optional MCP tool name exposed when published as a Featured Workflow")
  featuredMcpTool?: string;

  // @md.field column="Validation Gates" role=category
  @doc("Deterministic post-execution validation gate IDs")
  validationGates: string[];
}

// @md.recipe id=agent-profile name="Professional Agent Profile Recipe" version=1.0.0 frontmatter=AgentCatalogFrontmatter
// @md.purpose 전문 에이전트의 정체성·실행 자원·격리 정책·입출력 계약을 선언하고 Skill/Workflow/Subagent 참조 및 스키마 실존성을 검증합니다.
// @md.whenToUse 새로운 Mastra 전문 에이전트 또는 외부 ACP v2 위임 에이전트를 정의할 때 사용합니다.
// @md.canonicalId https://spec-platform.org/schemas/md-meta-recipes/agent-profile.v1.json
// @md.tags agent-catalog, agent, mastra, acp-v2, tsp-ssot
// @md.discriminators id, name, role, runtimeKind
// @md.filePatterns *agent*.md, *reviewer*.md
// @md.guideline skills(SKILL-*), workflows(WF-*), subagents(AGENT-*)는 실존 ID를 참조해야 하며 inputSchemaPath/outputSchemaPath는 실존 JSON Schema 파일이어야 합니다.
// @md.guideline #### 역할 및 판단 기준(instructionsProse)과 #### 금지 경계 및 승인 정책(policyNotes)은 Axis A 산문 헤딩 소유입니다.
// @md.prose id=instructionsProse labels="역할 및 판단 기준|Instructions & Judgment Criteria" column="Instructions" format=text required=true writable=true description="Role instructions and decision criteria compiled into Mastra Agent instructions"
// @md.prose id=policyNotes labels="금지 경계 및 승인 정책|Policy & Guardrails" column="Policy Notes" format=bullets required=true writable=true description="Explicit guardrails, permission rules, and completion criteria"
// @md.connectivity identityUniqueness=workspace sectionRefPolicy=error resourcePathPolicy=error proseLinkSync=off
@doc("Declares a Professional Agent contract independent of ACP v2/MCP transport internals.")
model AgentProfile {
  // @md.field column="Agent ID" role=identity
  @doc("Immutable professional agent identity (e.g. AGENT-ARCHITECTURE-REVIEWER)")
  @pattern("^AGENT-[A-Z0-9-]+$")
  id: string;

  // @md.field column="Agent Name" role=category
  @doc("Human-readable specialist name")
  @minLength(1)
  name: string;

  // @md.field column="Role" role=category
  @doc("Primary professional specialty role")
  @minLength(1)
  role: string;

  // @md.field column="Status" role=status writable=true
  @doc("Lifecycle status")
  status: CatalogStatus;

  // @md.field column="Runtime Kind" role=category
  @doc("Execution host backend (Mastra local, external ACP v2, or hybrid)")
  runtimeKind: AgentRuntimeKind;

  // @md.field column="Session Mode" role=category
  @doc("Whether this agent runs ephemerally or via persistent AgentController Session")
  sessionMode: AgentSessionMode;

  // @md.field column="Model Tier" role=category
  @doc("Default GPT-6 routing tier")
  modelTier: AgentModelTier;

  // @md.field column="Workspace Policy" role=category
  @doc("Enforced workspace isolation policy (separate from ACP capability claims)")
  workspacePolicy: AgentWorkspacePolicy;

  // @md.field column="Skills" role=section-ref refKind=section targetSchemas=skill-spec
  @doc("Grounded SKILL-* identifiers attached to this agent")
  skills: string[];

  // @md.field column="Workflows" role=section-ref refKind=section targetSchemas=workflow-contract
  @doc("Grounded WF-* identifiers executable by this agent")
  workflows: string[];

  // @md.field column="Subagents" role=section-ref refKind=section targetSchemas=agent-profile
  @doc("Optional delegated specialist AGENT-* identifiers (Mastra local or @mastra/acp)")
  subagents?: string[];

  // @md.field column="Tools" role=category
  @doc("Deterministic tool identifiers bound to this agent")
  tools?: string[];

  // @md.field column="MCP Servers" role=category
  @doc("External MCP server identifiers consumed via MCPClient")
  mcpServers?: string[];

  // @md.field column="Input Schema" role=resource-path refKind=resource
  @doc("Relative path to structured input JSON Schema")
  @minLength(1)
  inputSchemaPath: string;

  // @md.field column="Output Schema" role=resource-path refKind=resource
  @doc("Relative path to structured output JSON Schema")
  @minLength(1)
  outputSchemaPath: string;

  // @md.field column="Validation Gates" role=category
  @doc("Deterministic post-run validation gates (completion != correctness)")
  validationGates: string[];
}

// @md.recipe id=service-exposure name="ACP v2 & MCP Service Exposure Binding Recipe" version=1.0.0 frontmatter=AgentCatalogFrontmatter graphRole=root-observer
// @md.purpose MCP 발견(agentId/workflowId)과 ACP v2 지속형 세션/권한 브리지 노출 계약을 단일 매핑으로 고정합니다.
// @md.whenToUse 전문 에이전트와 워크플로를 외부 클라이언트(IDE, Orchestrator, UI)에 ACP v2 및 MCP로 공개할 때 사용합니다.
// @md.canonicalId https://spec-platform.org/schemas/md-meta-recipes/service-exposure.v1.json
// @md.tags agent-catalog, acp-v2, mcp, service-interface, tsp-ssot
// @md.discriminators id, targetAgent, acpEnabled, mcpEnabled
// @md.filePatterns *exposure*.md, *gateway*.md
// @md.guideline targetAgent(AGENT-*)와 targetWorkflows(WF-*)는 반드시 실존 ID여야 합니다.
// @md.guideline #### 노출 및 매핑 규약(exposureNotes)은 Axis A 산문 헤딩 소유입니다.
// @md.prose id=exposureNotes labels="노출 및 매핑 규약|Exposure & Binding Notes" column="Exposure Notes" format=text required=true writable=true description="Explicit MCP agentId -> ACP v2 Session mapping and semantic gap rules"
// @md.connectivity identityUniqueness=workspace sectionRefPolicy=error resourcePathPolicy=error proseLinkSync=off
@doc("Root-observer binding connecting MCP discovery contracts with ACP v2 session control.")
model ServiceExposure {
  // @md.field column="Exposure ID" role=identity
  @doc("Immutable exposure binding identity (e.g. EXP-ARCH-REVIEW-GATEWAY)")
  @pattern("^EXP-[A-Z0-9-]+$")
  id: string;

  // @md.field column="Exposure Name" role=category
  @doc("Human-readable gateway binding name")
  @minLength(1)
  name: string;

  // @md.field column="Status" role=status writable=true
  @doc("Lifecycle status")
  status: CatalogStatus;

  // @md.field column="Target Agent" role=section-ref refKind=section targetSchemas=agent-profile
  @doc("Exposed AGENT-* identity")
  @pattern("^AGENT-[A-Z0-9-]+$")
  targetAgent: string;

  // @md.field column="Target Workflows" role=section-ref refKind=section targetSchemas=workflow-contract
  @doc("Exposed WF-* identities callable directly via MCP")
  targetWorkflows: string[];

  // @md.field column="ACP Enabled" role=category
  @doc("Whether ACP v2 session control/observation is enabled")
  acpEnabled: boolean;

  // @md.field column="ACP Protocol Version" role=category
  @doc("Target ACP protocol revision (e.g. v2-preview)")
  @minLength(1)
  acpProtocolVersion: string;

  // @md.field column="ACP Capabilities" role=category
  @doc("Negotiated ACP v2 capability object keys (e.g. session.resume, signals.steer, permission.bridge)")
  acpCapabilities?: string[];

  // @md.field column="MCP Enabled" role=category
  @doc("Whether Mastra MCP server discovery/invocation is enabled")
  mcpEnabled: boolean;

  // @md.field column="MCP Transport" role=category
  @doc("MCP 2026-07-28 transport mode")
  mcpTransport: McpTransportKind;

  // @md.field column="MCP Exposed Tools" role=category
  @doc("MCP tool names published for discovery and direct invocation")
  mcpExposedTools?: string[];

  // @md.field column="Permission Bridge" role=category
  @doc("Approval policy bridging ACP session/request_permission to Mastra Tool Approval")
  permissionBridgeMode: ApprovalPolicy;
}
