// Canonical TypeSpec SSOT contract for DAG Procedure Blueprints (`md-meta-procedure-blueprint/v1`).

import "./prompt-pack.v1.tsp";

/** Canonical ProcedureBlueprint format discriminator literal. */
alias ProcedureBlueprintFormat = "md-meta-procedure-blueprint/v1";

/** Platform archetype classifying domain recipes and exporters. */
alias AuthoringPlatformKind =
  | "evidence-flow-graph"
  | "spec-ops"
  | "web-app"
  | "narrative-novel"
  | "character-bible"
  | "writing-suite"
  | "novel-studio"
  | "meeting-engine"
  | "video-workbench"
  | "agent-catalog"
  | "custom";

/** Whether slots are intended for manual UI filling, AI filling, or both. */
alias AuthoringMode = "form-and-prose" | "llm-guided" | "hybrid";

/** Execution transport adapter for a ProcedureBlueprint DAG node. */
alias StageKind =
  | "slot-fill"
  | "pm-dispatch-eval"
  | "cli-json-step"
  | "mcp-agent-step"
  | "md-hitl-ledger"
  | "agent-delegate";

/** Supported professional agent delegation protocols (`agent-delegate`). */
alias AgentDelegateProtocol = "mastra-local" | "acp-v2" | "mcp-agent";

/** Session lifecycle mode for professional agent delegation. */
alias AgentSessionMode = "ephemeral" | "persistent";

/** Workspace isolation policy enforced for delegated professional agents. */
alias AgentWorkspacePolicy = "read-only" | "isolated-write" | "workspace-write";

/** Whether stage completion suspends for human approval before finalization. */
alias ProcedureApprovalGate = "auto" | "hitl";

/** Model tier routing preference for automated slot-filling. */
alias ProcedureQualityTier = "cost-first" | "balanced" | "high-quality";

/** Classification of an open slot detected in Markdown Section-YAML documents. */
alias OpenSlotReason = "missing" | "placeholder" | "uncollected" | "broken-ref" | "schema-mismatch";

/** Surface location of an open slot. */
alias OpenSlotKind = "frontmatter" | "section" | "prose";

/** Prose slot patch application mode. */
alias ProsePatchMode = "replace" | "append";

@doc("Platform adapter metadata linking a ProcedureBlueprint to a workspace layout")
model AuthoringPlatformAdapterSpec {
  @doc("Logical authoring platform identifier")
  @minLength(1)
  platformId: string;

  @doc("Platform archetype classifying domain recipes and exporters")
  platformKind: AuthoringPlatformKind;

  @doc("Relative directory containing MD+YAML docs (defaults to 'docs')")
  @minLength(1)
  docsSubdir?: string;

  @doc("Relative path to md-meta domain profile JSON (defaults to 'config/profile.json')")
  @minLength(1)
  profileRelPath?: string;

  @doc("Relative directory containing compiled recipe JSON schemas (defaults to 'schemas')")
  @minLength(1)
  schemasRelPath?: string;

  @doc("Whether slots are intended for manual UI filling, AI filling, or both (defaults to 'hybrid')")
  authoringMode?: AuthoringMode;

  @doc("Optional downstream exporters/verifiers invoked after procedure completion")
  exportTargets?: string[];
}

@doc("Frontmatter, section YAML, and Axis A prose slots required for a DAG stage")
model StageRequiredSlotsSpec {
  @doc("Frontmatter YAML dot-paths required for entities in this stage")
  frontmatterPaths?: string[];

  @doc("Section YAML dot-paths required for entities in this stage")
  sectionPaths?: string[];

  @doc("Prose heading/slot IDs required for entities in this stage")
  proseSlots?: string[];
}

@doc("Context projection budget and field filter for upstream entity injection")
model StageContextSliceSpec {
  @doc("Include completed entities from topological ancestor stages (defaults to true)")
  includeUpstreamEntities?: boolean;

  @doc("Include compiled recipe field/slot contracts in stage prompts (defaults to true)")
  includeSchemaSummary?: boolean;

  @doc("Bounded cap on upstream entity summaries injected into context (1..100, default 24)")
  @minValue(1)
  @maxValue(100)
  maxUpstreamEntities?: int32;

  @doc("Projected YAML fields shown for upstream entities to keep prompts compact")
  upstreamFieldPaths?: string[];
}

@doc("Optional conditional branch specification compiled into Mastra .branch()")
model StageConditionSpec {
  @doc("When true, skips this stage cleanly if zero open slots remain")
  skipIfZeroOpenSlots?: boolean;

  @doc("Optional runtime tag gate matched via Mastra .branch()")
  @minLength(1)
  onlyWhenTagPresent?: string;
}

@doc("CLI JSON subprocess stage specification (`cli-json-step`)")
model CliStageSpec {
  @doc("Target engine CLI binary identifier or pluggable custom binary key")
  @minLength(1)
  binary: string;

  @doc("CLI arguments passed to the binary")
  args?: string[];

  @doc("Optional working directory override")
  cwd?: string;

  @doc("Pass pinned mode flags where supported (defaults to true)")
  pinnedMode?: boolean;

  @doc("Fail the stage if held/blocked records are reported (defaults to true)")
  failOnHeld?: boolean;
}

@doc("STDIO MCP tool invocation stage specification (`mcp-agent-step`)")
model McpStageSpec {
  @doc("Target STDIO MCP server identifier or pluggable custom server key")
  @minLength(1)
  server: string;

  @doc("MCP tool name to invoke")
  @minLength(1)
  toolName: string;

  @doc("Structured JSON tool arguments")
  arguments?: Record<unknown>;

  @doc("Optional working directory override")
  cwd?: string;
}

@doc("L2 opaque PM dispatch packet stage specification (`pm-dispatch-eval`)")
model PmStageSpec {
  @doc("PM dispatch domain identifier")
  @minLength(1)
  domain: string;

  @doc("Input template forwarded in TailoredWorkPacket")
  inputTemplate?: Record<unknown>;
}

@doc("Async Markdown HITL ledger loop stage specification (`md-hitl-ledger`)")
model LedgerHitlStageSpec {
  @doc("Isolated run directory containing meeting ledger markdown files")
  @minLength(1)
  ledgerDir: string;

  @doc("HITL feedback queue markdown filename (defaults to '05-feedback-queue.md')")
  @minLength(1)
  feedbackFileName?: string;

  @doc("Verify ledger integrity via md-meta-core (defaults to true)")
  verifyWithMdMetaCore?: boolean;

  @doc("Optional domain profile path override")
  profilePath?: string;
}

@doc("Protocol-agnostic professional agent delegation stage specification (`agent-delegate`)")
model AgentDelegateStageSpec {
  @doc("Registered professional agent identity (e.g. AGENT-ARCHITECTURE-REVIEWER)")
  @minLength(1)
  agentId: string;

  @doc("Delegation transport protocol (defaults to 'mastra-local')")
  protocol?: AgentDelegateProtocol;

  @doc("Session lifecycle mode (defaults to 'ephemeral')")
  sessionMode?: AgentSessionMode;

  @doc("Workspace isolation policy enforced during delegation (defaults to 'read-only')")
  workspacePolicy?: AgentWorkspacePolicy;

  @doc("Interpolated structured input payload passed to the delegated agent")
  inputTemplate?: Record<unknown>;

  @doc("Deterministic validation gate IDs required to pass after execution completes")
  validationGates?: string[];

  @doc("Optional timeout in milliseconds (1000..3600000)")
  @minValue(1000)
  @maxValue(3600000)
  timeoutMs?: int32;
}

@doc("Single DAG node inside a ProcedureBlueprint")
model ProcedureStageSpec {
  @doc("Unique stage identifier within the blueprint")
  @minLength(1)
  id: string;

  @doc("Execution transport adapter for this DAG node (defaults to 'slot-fill')")
  stageKind?: StageKind;

  @doc("Human-readable stage title")
  @minLength(1)
  title: string;

  @doc("What entities and blank slots this stage completes")
  @minLength(1)
  description: string;

  @doc("Display sort hint alongside topological ordering (>= 1)")
  @minValue(1)
  order: int32;

  @doc("Upstream stage IDs that must pass before this stage runs")
  dependsOn?: string[];

  @doc("Recipe IDs governed by this procedure stage (required for slot-fill stages)")
  targetRecipes?: string[];

  @doc("Required frontmatter, section YAML, and prose slots for this stage")
  requiredSlots?: StageRequiredSlotsSpec;

  @doc("Upstream entity context projection budget")
  contextSlice?: StageContextSliceSpec;

  @doc("Whether stage completion suspends for human approval (defaults to 'auto')")
  approvalGate?: ProcedureApprovalGate;

  @doc("Model tier routing preference for automated slot-filling (defaults to 'cost-first')")
  qualityTier?: ProcedureQualityTier;

  @doc("Maximum loop attempts inside .dountil() before stopping or escalating (1..4, default 2)")
  @minValue(1)
  @maxValue(4)
  maxEscalationAttempts?: int32;

  @doc("Stage-specific authoring instructions injected for slot-filling agents or UI tooltips")
  instructions?: string;

  @doc("Shared PromptPack/template reference overriding blueprint defaultPromptRef for this stage")
  promptRef?: PromptSetReference;

  @doc("Optional conditional branch specification compiled into Mastra .branch()")
  condition?: StageConditionSpec;

  @doc("Required when stageKind is 'cli-json-step'")
  cliSpec?: CliStageSpec;

  @doc("Required when stageKind is 'mcp-agent-step'")
  mcpSpec?: McpStageSpec;

  @doc("Required when stageKind is 'pm-dispatch-eval'")
  pmSpec?: PmStageSpec;

  @doc("Required when stageKind is 'md-hitl-ledger'")
  ledgerHitlSpec?: LedgerHitlStageSpec;

  @doc("Required when stageKind is 'agent-delegate'")
  agentDelegateSpec?: AgentDelegateStageSpec;
}

@doc("Canonical DAG Procedure Blueprint contract mapping authoring platforms onto md-meta slot-filling stages")
model ProcedureBlueprint {
  @doc("Contract format discriminator ('md-meta-procedure-blueprint/v1')")
  format: ProcedureBlueprintFormat;

  @doc("Unique blueprint identifier")
  @minLength(1)
  id: string;

  @doc("Semantic version string of the blueprint")
  @minLength(1)
  version: string;

  @doc("Human-readable procedure title")
  @minLength(1)
  title: string;

  @doc("Purpose and lifecycle scope of the procedure")
  @minLength(1)
  description: string;

  @doc("Platform workspace layout adapter")
  platform: AuthoringPlatformAdapterSpec;

  @doc("Optional consumer profile passed to missing-link / meta check gates")
  @minLength(1)
  defaultGateProfile?: string;

  @doc("Default PromptPack ID resolved across all stages in this blueprint")
  @minLength(1)
  promptPackId?: string;

  @doc("Default PromptPack template reference inherited by stages without an explicit promptRef")
  defaultPromptRef?: PromptSetReference;

  @doc("Topological stages forming an acyclic procedure DAG (at least 1 stage)")
  @minItems(1)
  stages: ProcedureStageSpec[];

  @doc("Arbitrary blueprint metadata key-value tags")
  metadata?: Record<string>;
}

@doc("Grounded candidate target entity for section-ref slots")
model CandidateTarget {
  @minLength(1)
  id: string;

  @minLength(1)
  recipeId: string;

  title?: string;
  filePath?: string;
}

@doc("Single open/missing/broken slot detected by OpenSlotScanner")
model OpenSlot {
  @minLength(1)
  slotKey: string;

  @minLength(1)
  entityId: string;

  @minLength(1)
  recipeId: string;

  @minLength(1)
  filePath: string;

  headingPath?: string;
  kind: OpenSlotKind;

  @minLength(1)
  pathOrSlotId: string;

  labels?: string[];

  @minLength(1)
  valueType: string;

  required: boolean;
  writable: boolean;
  reason: OpenSlotReason;
  currentValueSummary?: string;
  enumValues?: string[];
  candidateTargets?: CandidateTarget[];
  hint?: string;
}

@doc("Structured key-value patch targeting frontmatter or section YAML")
model SlotKeyValuePatch {
  @minLength(1)
  path: string;

  value: string | float64 | boolean | string[];
}

@doc("Structured Axis A prose section update targeting a #### heading")
model ProseSlotPatch {
  @minLength(1)
  headingOrSlotId: string;

  @minLength(1)
  content: string;

  mode?: ProsePatchMode;
}

@doc("Atomic entity patch proposal emitted by a slot-filling agent or human UI")
model SlotFillPatchProposal {
  @minLength(1)
  entityId: string;

  recipeId?: string;
  frontmatterSets?: SlotKeyValuePatch[];
  sectionSets?: SlotKeyValuePatch[];
  proseUpdates?: ProseSlotPatch[];
  rationale?: string;
}

@doc("Stage-scoped batch of entity slot-fill proposals")
model SlotFillBatchProposal {
  @minLength(1)
  stageId: string;

  @minItems(1)
  proposals: SlotFillPatchProposal[];

  summary?: string;
}
